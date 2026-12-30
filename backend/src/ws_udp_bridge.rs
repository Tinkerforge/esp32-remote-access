/* esp32-remote-access
 * Copyright (C) 2024 Frederic Henrichs <frederic@tinkerforge.com>
 *
 * This library is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Lesser General Public
 * License as published by the Free Software Foundation; either
 * version 2 of the License, or (at your option) any later version.
 *
 * This library is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
 * Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public
 * License along with this library; if not, write to the
 * Free Software Foundation, Inc., 59 Temple Place - Suite 330,
 * Boston, MA 02111-1307, USA.
 */

use actix::clock::interval;
use actix::prelude::*;
use actix_web::rt::pin;
use actix_web::web::Bytes;
use actix_web::{get, rt, web, HttpRequest, HttpResponse};
use actix_web_validator::Query;
use actix_ws::{AggregatedMessage, AggregatedMessageStream, Closed, Session};
use db_connector::models::wg_keys::WgKey;
use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};
use diesel_async::RunQueryDsl as _;
use futures_util::future::Either;
use futures_util::lock::Mutex;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Notify};
use validator::{Validate, ValidationError};

use crate::udp_server::management::RemoteConnMeta;
use crate::udp_server::packet::{
    ManagementCommand, ManagementCommandId, ManagementCommandPacket, ManagementPacket,
    ManagementPacketHeader, ManagementResponseV2, PacketType,
};
use crate::udp_server::socket::ManagementSocket;
use crate::{error::Error, utils::get_connection, AppState, BridgeState};

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
const CLIENT_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Deserialize, Serialize, Validate, utoipa::IntoParams)]
struct WsQuery {
    #[validate(custom(function = validate_key_id))]
    pub key_id: String,
}

fn validate_key_id(key_id: &str) -> Result<(), ValidationError> {
    match uuid::Uuid::from_str(key_id) {
        Ok(_) => Ok(()),
        Err(_err) => Err(ValidationError::new("key_id is not a valid Uuid")),
    }
}

/// Fails if the client is gone or accepts no frame within `CLIENT_TIMEOUT`.
async fn send_frame(frame: impl Future<Output = Result<(), Closed>>) -> Result<(), Closed> {
    tokio::time::timeout(CLIENT_TIMEOUT, frame)
        .await
        .unwrap_or(Err(Closed))
}

/// Hands device packets to a client without ever waiting for it.
#[derive(Clone)]
pub struct WebClientQueue {
    packets: mpsc::Sender<Bytes>,
    reconnect: Arc<Notify>,
}

pub struct WebClientReceiver {
    packets: mpsc::Receiver<Bytes>,
    reconnect: Arc<Notify>,
}

impl WebClientQueue {
    pub fn new() -> (Self, WebClientReceiver) {
        let (sender, receiver) = mpsc::channel(64);
        let reconnect = Arc::new(Notify::new());
        (
            Self {
                packets: sender,
                reconnect: reconnect.clone(),
            },
            WebClientReceiver {
                packets: receiver,
                reconnect,
            },
        )
    }

    /// Drops the packet if the queue is full, WireGuard tolerates the loss.
    pub fn send_packet(&self, packet: Bytes) {
        let _ = self.packets.try_send(packet);
    }

    /// Kept outside of the packet queue so a full queue cannot lose it.
    pub fn request_reconnect(&self) {
        self.reconnect.notify_one();
    }
}

impl WebClientReceiver {
    /// Returns once the client is gone or stopped reading.
    pub async fn forward(mut self, mut session: Session) {
        loop {
            let sent = tokio::select! {
                biased;
                _ = self.reconnect.notified() => send_frame(session.text("reconnect")).await,
                Some(packet) = self.packets.recv() => send_frame(session.binary(packet)).await,
            };
            if sent.is_err() {
                return;
            }
        }
    }
}

pub struct WebClient<'a> {
    key_id: uuid::Uuid,
    charger_id: uuid::Uuid,
    app_state: web::Data<AppState>,
    bridge_state: web::Data<BridgeState<'a>>,
    conn_no: i32,
    session: Session,
}

impl<'a> WebClient<'a> {
    pub async fn new(
        key_id: uuid::Uuid,
        charger_id: uuid::Uuid,
        app_state: web::Data<AppState>,
        bridge_state: web::Data<BridgeState<'a>>,
        conn_no: i32,
        session: Session,
        queue: WebClientQueue,
    ) -> Self {
        let meta = RemoteConnMeta {
            charger_id,
            conn_no,
        };

        {
            let map = bridge_state.device_remote_conn_map.lock().await;
            match map.get(&meta) {
                Some(addr) => {
                    let mut client_map = bridge_state.web_client_map.lock().await;
                    client_map.insert(*addr, queue);
                }
                None => {
                    drop(map);
                    let mut map = bridge_state.undiscovered_clients.lock().await;
                    map.insert(meta, queue);
                }
            }
        }

        Self {
            key_id,
            charger_id,
            app_state,
            bridge_state,
            conn_no,
            session,
        }
    }

    /// Relays packets until the client leaves or stops reading, then cleans up.
    pub async fn run(mut self, stream: AggregatedMessageStream, receiver: WebClientReceiver) {
        let forward = receiver.forward(self.session.clone());
        tokio::select! {
            _ = forward => {}
            _ = self.handle_client(stream) => {}
        }
        self.stop().await;
    }

    async fn handle_client(&mut self, mut stream: AggregatedMessageStream) {
        let mut last_heartbeat = Instant::now();
        let mut interval = interval(HEARTBEAT_INTERVAL);
        loop {
            let tick = interval.tick();
            pin!(tick);

            match futures_util::future::select(stream.next(), tick).await {
                Either::Left((Some(Ok(AggregatedMessage::Close(_))), _)) => break,
                Either::Left((Some(Ok(msg)), _)) => {
                    if self.handle_message(msg, &mut last_heartbeat).await.is_err() {
                        break;
                    }
                }
                Either::Left((Some(err), _)) => {
                    log::error!("Websocket Error during connection: {err:?}");
                    break;
                }
                Either::Left((None, _)) => break,
                Either::Right(_) => {
                    if Instant::now().duration_since(last_heartbeat) > CLIENT_TIMEOUT {
                        log::debug!("Client quietly quit.");
                        break;
                    }
                    if send_frame(self.session.ping(b"")).await.is_err() {
                        break;
                    }
                }
            }
        }
    }

    async fn handle_message(
        &mut self,
        msg: AggregatedMessage,
        last_heartbeat: &mut Instant,
    ) -> Result<(), Closed> {
        match msg {
            AggregatedMessage::Ping(msg) => {
                send_frame(self.session.pong(&msg)).await?;
                *last_heartbeat = Instant::now();
            }
            AggregatedMessage::Pong(_) => {
                *last_heartbeat = Instant::now();
            }
            AggregatedMessage::Binary(msg) => {
                let peer_sock_addr = {
                    let meta = RemoteConnMeta {
                        charger_id: self.charger_id,
                        conn_no: self.conn_no,
                    };
                    let map = self.bridge_state.device_remote_conn_map.lock().await;
                    match map.get(&meta) {
                        Some(addr) => addr.to_owned(),
                        None => {
                            return Ok(());
                        }
                    }
                };

                match self.bridge_state.socket.send_to(&msg, peer_sock_addr).await {
                    Ok(s) => {
                        if s < msg.len() {
                            log::error!("Sent incomplete message to charger '{}'", self.charger_id);
                        }
                    }
                    Err(_err) => {
                        log::error!(
                            "Failed to send message to charger '{}': {}",
                            self.charger_id,
                            _err
                        );
                    }
                }
            }
            msg => log::info!("/ws got other msg: {msg:?}"),
        }
        Ok(())
    }

    pub async fn stop(self) {
        log::debug!("Closed connection to charger '{}'", self.charger_id);

        // Stop resending Connect commands the charger never answered. Besides the
        // initial one, the charger may have gotten others when its management tunnel
        // was reestablished in the meantime. Otherwise the charger may open the
        // connection after we already sent the Disconnect, blocking the slot for the
        // next client. This must happen before the key is released, so that it
        // can't affect a new client.
        remove_pending_connects(
            &self.bridge_state.port_discovery,
            self.charger_id,
            self.conn_no,
        )
        .await;

        let meta = RemoteConnMeta {
            charger_id: self.charger_id,
            conn_no: self.conn_no,
        };
        {
            let mut map = self.bridge_state.device_remote_conn_map.lock().await;
            if let Some(addr) = map.get(&meta) {
                let mut map = self.bridge_state.web_client_map.lock().await;
                map.remove(addr);
            }

            map.remove(&meta);
        }

        {
            let mut lost_map = self.bridge_state.lost_connections.lock().await;
            if let Some(clients) = lost_map.get_mut(&self.charger_id) {
                clients.retain(|(conn_no, _)| *conn_no != self.conn_no);
                if clients.is_empty() {
                    lost_map.remove(&self.charger_id);
                }
            }
        }
        {
            let mut map = self.bridge_state.undiscovered_clients.lock().await;
            let _ = map.remove(&meta);
        }
        {
            let command = ManagementCommand {
                command_id: ManagementCommandId::Disconnect,
                connection_no: self.conn_no,
                connection_uuid: uuid::Uuid::new_v4().as_u128(),
            };
            let header = ManagementPacketHeader {
                magic: 0x1234,
                length: std::mem::size_of::<ManagementCommand>() as u16,
                seq_number: 0,
                version: 1,
                p_type: PacketType::ManagementCommand,
            };

            let packet = ManagementCommandPacket { header, command };
            let sock = self
                .bridge_state
                .device_management_map_with_id
                .lock()
                .await
                .get(&self.charger_id)
                .cloned();
            if let Some(sock) = sock {
                let mut sock = sock.lock().await;
                sock.send_packet(ManagementPacket::CommandPacket(packet));
            }
        }

        // Release the key only after the old route and Disconnect command are
        // gone, so a reconnect cannot reuse it while cleanup is still running.
        self.app_state.keys_in_use.lock().await.remove(&self.key_id);
        let _ = tokio::time::timeout(Duration::from_secs(2), self.session.close(None)).await;
    }
}

#[derive(Message)]
#[rtype(result = "()")]
pub struct Message(pub Bytes);

pub async fn open_connection(
    conn_no: i32,
    charger_id: uuid::Uuid,
    management_sock: Arc<Mutex<ManagementSocket<'_>>>,
    port_discovery: Arc<Mutex<HashMap<ManagementResponseV2, Instant>>>,
) -> Result<(), Error> {
    let conn_uuid = uuid::Uuid::new_v4();
    let command = ManagementCommand {
        command_id: ManagementCommandId::Connect,
        connection_no: conn_no,
        connection_uuid: conn_uuid.as_u128(),
    };
    let response = ManagementResponseV2 {
        charger_id: charger_id.as_u128(),
        connection_no: conn_no,
        connection_uuid: conn_uuid.as_u128(),
    };

    let header = ManagementPacketHeader {
        magic: 0x1234,
        length: std::mem::size_of::<ManagementCommand>() as u16,
        seq_number: 0,
        version: 1,
        p_type: PacketType::ManagementCommand,
    };

    let packet = ManagementCommandPacket { header, command };
    // Both initial sends and resends use socket -> discovery. Registration and
    // sending have no await between them, so cancellation cannot leave a
    // command registered before its initial send.
    let mut sock = management_sock.lock().await;
    let mut discovery = port_discovery.lock().await;
    discovery.insert(response, Instant::now());
    sock.send_packet(ManagementPacket::CommandPacket(packet));

    Ok(())
}

async fn remove_pending_connects(
    port_discovery: &Mutex<HashMap<ManagementResponseV2, Instant>>,
    charger_id: uuid::Uuid,
    conn_no: i32,
) {
    let charger_id = charger_id.as_u128();
    let mut discovery = port_discovery.lock().await;
    discovery.retain(|pending, _| {
        // Copy out of the packed struct instead of taking references.
        let (pending_charger_id, pending_conn_no) = (pending.charger_id, pending.connection_no);
        pending_charger_id != charger_id || pending_conn_no != conn_no
    });
}

/// Relay end-to-end encrypted WireGuard packets as binary WebSocket frames.
#[utoipa::path(
    params(WsQuery),
    responses(
        (status = 101, description = "WebSocket established; one encrypted WireGuard packet per binary frame"),
        (status = 400, description = "Invalid key ID or key does not exist"),
        (status = 401, description = "Access JWT is missing/invalid or the key belongs to another user"),
        (status = 409, description = "Key is already in use"),
        (status = 502, description = "Device has no active management connection")
    ),
    security(
        ("jwt" = [])
    )
)]
#[get("/ws")]
async fn start_ws(
    req: HttpRequest,
    stream: web::Payload,
    state: web::Data<AppState>,
    uid: crate::models::uuid::Uuid,
    key_id: Query<WsQuery>,
    bridge_state: web::Data<BridgeState<'static>>,
) -> Result<HttpResponse, actix_web::Error> {
    use db_connector::schema::wg_keys::dsl as wg_keys;

    let key_uuid = uuid::Uuid::from_str(&key_id.key_id).map_err(|_| Error::WgKeysDoNotExist)?;

    let mut keys_in_use = state.keys_in_use.lock().await;
    if keys_in_use.contains(&key_uuid) {
        return Err(Error::WgKeyAlreadyInUse.into());
    }

    let keys: WgKey = {
        let mut conn = get_connection(&state).await?;
        match wg_keys::wg_keys
            .filter(wg_keys::id.eq(&key_uuid))
            .select(WgKey::as_select())
            .get_result::<WgKey>(&mut conn)
            .await
        {
            Ok(keys) => keys,
            Err(_err) => return Err(Error::WgKeysDoNotExist.into()),
        }
    };

    let user_id: uuid::Uuid = uid.into();
    if !keys.user_id.eq(&user_id) {
        return Err(Error::Unauthorized.into());
    }

    let management_sock = {
        let map = bridge_state.device_management_map_with_id.lock().await;
        let management_sock = match map.get(&keys.charger_id) {
            Some(sock) => sock.clone(),
            None => return Err(Error::ChargerDisconnected.into()),
        };
        management_sock
    };

    open_connection(
        keys.connection_no,
        keys.charger_id,
        management_sock,
        bridge_state.port_discovery.clone(),
    )
    .await?;

    let (resp, session, stream) = actix_ws::handle(&req, stream)?;
    let stream = stream
        .aggregate_continuations()
        .max_continuation_size(2_usize.pow(20));

    if resp.status() == 101 {
        keys_in_use.insert(keys.id);
    }
    drop(keys_in_use);

    rt::spawn(async move {
        let (queue, receiver) = WebClientQueue::new();
        let client = WebClient::new(
            keys.id,
            keys.charger_id,
            state,
            bridge_state,
            keys.connection_no,
            session,
            queue,
        )
        .await;
        client.run(stream, receiver).await;
    });

    Ok(resp)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{browser_session, create_test_bridge_state, create_test_state};
    use uuid::Uuid;

    impl WebClientReceiver {
        pub(crate) fn is_idle(&mut self) -> bool {
            use futures_util::FutureExt;
            self.packets.is_empty() && self.reconnect.notified().now_or_never().is_none()
        }
    }

    /// Runs a client whose connection accepts only `free_slots` more frames and
    /// checks that it is closed and cleaned up. With `packets_then_resume` it gets
    /// packets after 1 s and reads again after 18 s, otherwise it never reads.
    async fn assert_stalled_client_is_closed(
        incoming: &'static [u8],
        free_slots: usize,
        packets_then_resume: bool,
    ) {
        let app = create_test_state(None);
        let bridge = create_test_bridge_state(None);
        let (key, charger_id) = (Uuid::new_v4(), Uuid::new_v4());
        let meta = RemoteConnMeta {
            charger_id,
            conn_no: 1,
        };
        let addr = "127.0.0.1:12345".parse().unwrap();
        app.keys_in_use.lock().await.insert(key);
        bridge
            .device_remote_conn_map
            .lock()
            .await
            .insert(meta, addr);

        let (mut session, stream, response) = browser_session(incoming);
        for _ in 0..32 - free_slots {
            session.ping(b"").await.unwrap();
        }
        let (queue, receiver) = WebClientQueue::new();
        let packets = queue.clone();
        let client = WebClient::new(
            key,
            charger_id,
            app.clone(),
            bridge.clone(),
            1,
            session,
            queue,
        )
        .await;
        assert!(bridge.web_client_map.lock().await.contains_key(&addr));

        let browser = async move {
            let body = response.into_body();
            if packets_then_resume {
                tokio::time::sleep(Duration::from_secs(1)).await;
                for _ in 0..64 {
                    packets.send_packet(Bytes::from_static(b"packet"));
                }
                tokio::time::sleep(Duration::from_secs(17)).await;
                let _ = actix_web::body::to_bytes(body).await;
            }
            std::future::pending::<()>().await
        };
        let stream = stream.aggregate_continuations();
        let run = tokio::time::timeout(
            CLIENT_TIMEOUT + HEARTBEAT_INTERVAL + Duration::from_secs(5),
            client.run(stream, receiver),
        );
        tokio::select! {
            result = run => result.expect("stalled client was not closed"),
            _ = browser => unreachable!(),
        }

        assert!(app.keys_in_use.lock().await.is_empty());
        assert!(bridge.web_client_map.lock().await.is_empty());
        assert!(bridge.device_remote_conn_map.lock().await.is_empty());
    }

    #[actix_web::test]
    async fn client_that_stops_reading_is_closed() {
        tokio::time::pause();
        // The first pong takes the free slot, so the second one stalls.
        const TWO_MASKED_PINGS: &[u8] = &[0x89, 0x80, 0, 0, 0, 0, 0x89, 0x80, 0, 0, 0, 0];

        assert_stalled_client_is_closed(b"", 1, false).await;
        assert_stalled_client_is_closed(TWO_MASKED_PINGS, 1, false).await;
        // The first ping and packet take the free slots. The next packet times
        // out after 16 s, the ping sent after 5 s only would after 20 s. Reading
        // resumes in between, so only the stalled packet can close the client.
        assert_stalled_client_is_closed(b"", 2, true).await;
    }

    #[tokio::test(start_paused = true)]
    async fn forwarding_ends_when_the_client_stops_reading() {
        let (session, _stream, _response) = browser_session(b"");
        let (queue, receiver) = WebClientQueue::new();
        for _ in 0..64 {
            queue.send_packet(Bytes::from_static(b"packet"));
        }
        let start = tokio::time::Instant::now();
        tokio::time::timeout(CLIENT_TIMEOUT * 2, receiver.forward(session))
            .await
            .expect("forwarding did not end");
        assert_eq!(start.elapsed().as_secs(), CLIENT_TIMEOUT.as_secs());
    }

    #[actix_web::test]
    async fn full_packet_queue_does_not_lose_the_reconnect_request() {
        let (session, _stream, response) = browser_session(b"");
        let (queue, receiver) = WebClientQueue::new();
        for _ in 0..1000 {
            queue.send_packet(Bytes::from_static(b"packet"));
        }
        queue.request_reconnect();

        let close = session.clone();
        let forward = rt::spawn(receiver.forward(session));
        let body = rt::spawn(actix_web::body::to_bytes(response.into_body()));
        tokio::time::sleep(Duration::from_millis(100)).await;
        close.close(None).await.unwrap();
        let frames = body.await.unwrap().unwrap();
        forward.abort();

        assert!(frames.starts_with(b"\x81\x09reconnect"));
        let packets = frames.windows(6).filter(|frame| *frame == b"packet");
        assert_eq!(packets.count(), 64);
    }

    #[actix_web::test]
    async fn cancelling_open_during_discovery_wait_releases_socket_without_registration() {
        use std::{
            future::Future,
            task::{Context, Poll},
        };
        let id = Uuid::new_v4();
        let socket = Arc::new(Mutex::new(
            ManagementSocket::new_for_test(id, "127.0.0.1:12345".parse().unwrap()).await,
        ));
        let discovery = Arc::new(Mutex::new(HashMap::new()));
        let discovery_guard = discovery.lock().await;
        let mut open = Box::pin(open_connection(1, id, socket.clone(), discovery.clone()));
        let mut cx = Context::from_waker(futures_util::task::noop_waker_ref());
        assert!(matches!(open.as_mut().poll(&mut cx), Poll::Pending));
        drop(open);
        assert!(
            socket.try_lock().is_some(),
            "cancelled open retained socket lock"
        );
        assert!(
            discovery_guard.is_empty(),
            "cancelled open registered a command"
        );
    }

    #[actix_web::test]
    async fn opening_connection_does_not_register_before_acquiring_socket() {
        use std::{
            future::Future,
            task::{Context, Poll},
        };
        let id = Uuid::new_v4();
        let socket = Arc::new(Mutex::new(
            ManagementSocket::new_for_test(id, "127.0.0.1:12345".parse().unwrap()).await,
        ));
        let discovery = Arc::new(Mutex::new(HashMap::new()));
        let socket_guard = socket.lock().await;
        let mut open = Box::pin(open_connection(1, id, socket.clone(), discovery.clone()));
        let mut cx = Context::from_waker(futures_util::task::noop_waker_ref());
        assert!(matches!(open.as_mut().poll(&mut cx), Poll::Pending));
        assert_eq!(
            discovery
                .try_lock()
                .expect("discovery locked during socket wait")
                .len(),
            0
        );
        drop(socket_guard);
        tokio::time::timeout(Duration::from_secs(1), open)
            .await
            .unwrap()
            .unwrap();
    }

    #[actix_web::test]
    async fn removing_pending_connects_only_affects_the_given_connection() {
        let charger = Uuid::new_v4();
        let other_charger = Uuid::new_v4();
        let pending = |charger_id: Uuid, connection_no: i32| ManagementResponseV2 {
            charger_id: charger_id.as_u128(),
            connection_no,
            connection_uuid: Uuid::new_v4().as_u128(),
        };
        // Initial Connect and one sent again after the management tunnel was reestablished.
        let initial = pending(charger, 1);
        let reattached = pending(charger, 1);
        let other_conn = pending(charger, 2);
        let other_charger_same_conn = pending(other_charger, 1);
        let discovery = Mutex::new(HashMap::from([
            (initial, Instant::now()),
            (reattached, Instant::now()),
            (other_conn, Instant::now()),
            (other_charger_same_conn, Instant::now()),
        ]));

        remove_pending_connects(&discovery, charger, 1).await;

        let discovery = discovery.lock().await;
        assert_eq!(discovery.len(), 2);
        assert!(discovery.contains_key(&other_conn));
        assert!(discovery.contains_key(&other_charger_same_conn));
    }

    #[test]
    fn test_validate_key_id_valid() {
        let valid_uuid = Uuid::new_v4().to_string();
        assert!(validate_key_id(&valid_uuid).is_ok());
    }

    #[test]
    fn test_validate_key_id_invalid() {
        let invalid_uuid = "not-a-uuid";
        assert!(validate_key_id(invalid_uuid).is_err());
    }
}
