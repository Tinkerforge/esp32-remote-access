/* esp32-remote-access
 * Copyright (C) 2026 Frederic Henrichs <frederic@tinkerforge.com>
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

use std::{
    net::SocketAddr,
    sync::{atomic::AtomicUsize, Arc},
    time::Duration,
};
use tokio::{net::UdpSocket, sync::Semaphore};

use actix_web::web::{self, Bytes};
use base64::prelude::*;
use boringtun::noise::{rate_limiter::RateLimiter, TunnResult};
use db_connector::models::chargers::Charger;
use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};
use diesel_async::RunQueryDsl as _;
use futures_util::lock::Mutex;
use ipnetwork::{IpNetwork, Ipv4Network};
use rand::rngs::SysRng;
use rand_core::TryRng;

use crate::{
    firmware::supports_ipv6_tunnel,
    rate_limit::GlobalSearchRateLimiter,
    routes::{
        charger::user_is_allowed,
        send_chargelog_to_user::{send_charge_log_to_user, MAX_CHARGE_LOG_SIZE},
    },
    udp_server::packet::{
        extract_management_packet_header, AckPacket, ChargeLogSendMetadata,
        ChargeLogSendMetadataPacket, ManagementPacket, NackPacket, NackReason, PacketType,
        RequestChargeLogSendPacket,
    },
    utils::{
        get_last_charge_log_upload_hash, set_last_charge_log_upload_hash,
        update_charger_state_change,
    },
    AppState, BridgeState,
};

use super::{
    admission::{DiscoveryAdmission, DiscoveryPermit},
    management::{reconnect_lost_clients, try_port_discovery},
    peer_discovery::ALL_NODES_ADDRESS,
    socket::{ManagementSocket, ManagementSocketTCPReceiver, TCPRecvResult},
};

static CURRENT_CHARGE_LOG_SENDS: AtomicUsize = AtomicUsize::new(0);

struct CurrentChargeLogSendsRAII;

impl CurrentChargeLogSendsRAII {
    fn new() -> anyhow::Result<Self> {
        match CURRENT_CHARGE_LOG_SENDS.try_update(
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
            |x| {
                if x < 250 {
                    Some(x + 1)
                } else {
                    None
                }
            },
        ) {
            Ok(_) => Ok(Self),
            Err(_) => Err(anyhow::Error::msg("Too many concurrent charge log sends")),
        }
    }
}

impl Drop for CurrentChargeLogSendsRAII {
    fn drop(&mut self) {
        let _ = CURRENT_CHARGE_LOG_SENDS.try_update(
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
            |x| {
                if x > 0 {
                    Some(x - 1)
                } else {
                    None
                }
            },
        );
    }
}

static CHARGE_LOGS_IN_FLIGHT: std::sync::Mutex<Vec<(uuid::Uuid, [u8; 32])>> =
    std::sync::Mutex::new(Vec::new());

/// Reserves a charge log hash until its delivery and hash record finished, so
/// a retry cannot pass the duplicate check in the meantime.
struct ChargeLogInFlight {
    charger_id: uuid::Uuid,
    hash: [u8; 32],
}

impl ChargeLogInFlight {
    fn reserve(charger_id: uuid::Uuid, hash: [u8; 32]) -> Option<Self> {
        let mut in_flight = CHARGE_LOGS_IN_FLIGHT.lock().unwrap();
        if in_flight.contains(&(charger_id, hash)) {
            return None;
        }
        in_flight.push((charger_id, hash));
        Some(Self { charger_id, hash })
    }
}

impl Drop for ChargeLogInFlight {
    fn drop(&mut self) {
        CHARGE_LOGS_IN_FLIGHT
            .lock()
            .unwrap()
            .retain(|entry| *entry != (self.charger_id, self.hash));
    }
}

#[derive(Debug)]
enum Error {
    UnknownPeer,
}

impl std::fmt::Display for Error {
    fn fmt(&self, _: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        Ok(())
    }
}

impl std::error::Error for Error {}

async fn create_tunn(
    state: &web::Data<BridgeState<'_>>,
    addr: SocketAddr,
    data: &[u8],
    rate_limiter: Arc<GlobalSearchRateLimiter>,
    permit: Arc<DiscoveryPermit>,
) -> anyhow::Result<(uuid::Uuid, ManagementSocket<'static>, Vec<u8>)> {
    use db_connector::schema::chargers::dsl as chargers;

    if !is_handshake_initiation(data) {
        return Err(anyhow::Error::new(Error::UnknownPeer));
    }
    let ip = IpNetwork::new(addr.ip(), 32)?;

    // Decide which chargers to load based on the in-memory
    // `undiscovered_devices` map. We collect the IDs (or note that we
    // want *all* chargers for an unknown peer) while holding the map's
    // lock, then release the lock before touching the DB pool so we
    // don't hold the mutex across `.await`.
    enum ChargerSelector {
        Ids(Vec<uuid::Uuid>),
        All,
    }

    let selector: ChargerSelector = {
        let map = state.undiscovered_devices.lock().await;
        if let Some(set) = map.get(&ip) {
            ChargerSelector::Ids(set.iter().map(|c| c.id).collect())
        } else {
            let IpNetwork::V4(ip) = ip else {
                return Err(anyhow::Error::msg(Error::UnknownPeer));
            };
            let subnet = Ipv4Network::new(ip.ip(), 24)?;
            let matching_entries = map
                .iter()
                .filter(|(network, _)| {
                    let ipv4_network = match *network {
                        IpNetwork::V4(ipv4) => ipv4,
                        _ => return false,
                    };
                    subnet.contains(ipv4_network.ip())
                })
                .collect::<Vec<_>>();
            if !matching_entries.is_empty() {
                let device_ids: Vec<uuid::Uuid> = matching_entries
                    .iter()
                    .flat_map(|(_, devices)| devices.iter().map(|d| d.id))
                    .collect();
                log::info!("Found possible matches for ip '{subnet}: {device_ids:?}'");
                ChargerSelector::Ids(device_ids)
            } else if Ipv4Network::new(std::env::var("FORWARD_HOST")?.parse()?, 32)? == ip {
                log::info!("Found forwarded management connection");
                let mut device_ids: Vec<uuid::Uuid> = Vec::new();
                for devices in map.iter() {
                    for device in devices.1.iter() {
                        device_ids.push(device.id);
                    }
                }
                ChargerSelector::Ids(device_ids)
            } else {
                if rate_limiter.check(addr).is_err() {
                    return Err(anyhow::Error::msg(Error::UnknownPeer));
                }
                ChargerSelector::All
            }
        }
    };

    // Load the candidate chargers and immediately release the pool slot.
    // Everything below this point is CPU-heavy noise key work that has
    // nothing to do with the database.
    let devices: Vec<Charger> = tokio::time::timeout(Duration::from_secs(10), async {
        let mut conn = state.pool.get().await?;
        let devices = match &selector {
            ChargerSelector::Ids(ids) => {
                chargers::chargers
                    .filter(chargers::id.eq_any(ids))
                    .select(Charger::as_select())
                    .load(&mut conn)
                    .await?
            }
            ChargerSelector::All => {
                chargers::chargers
                    .select(Charger::as_select())
                    .load(&mut conn)
                    .await?
            }
        };
        Ok::<Vec<Charger>, anyhow::Error>(devices)
    })
    .await??;

    let data = data.to_vec();
    let udp_socket = state.socket.clone();
    tokio::task::spawn_blocking(move || {
        // Keep admission reserved even if the async caller is cancelled.
        let _permit = permit;
        match_tunnel(devices, addr, &data, udp_socket)
    })
    .await?
}

fn is_handshake_initiation(data: &[u8]) -> bool {
    matches!(
        boringtun::noise::Tunn::parse_incoming_packet(data),
        Ok(boringtun::noise::Packet::HandshakeInit(_))
    )
}

/// Database errors count as existing so a transient failure does not drop a
/// valid tunnel.
async fn charger_exists(app_state: &web::Data<AppState>, charger_id: uuid::Uuid) -> bool {
    use db_connector::schema::chargers::dsl as chargers;

    let Ok(mut conn) = app_state.pool.get().await else {
        return true;
    };
    !matches!(
        chargers::chargers
            .find(charger_id)
            .select(chargers::id)
            .first::<uuid::Uuid>(&mut conn)
            .await,
        Err(diesel::result::Error::NotFound)
    )
}

fn decode_key(key: &str) -> Option<[u8; 32]> {
    BASE64_STANDARD.decode(key).ok()?.try_into().ok()
}

fn match_tunnel(
    devices: Vec<Charger>,
    addr: SocketAddr,
    data: &[u8],
    udp_socket: Arc<UdpSocket>,
) -> anyhow::Result<(uuid::Uuid, ManagementSocket<'static>, Vec<u8>)> {
    let mut dst = vec![0u8; data.len()];
    for device in devices.into_iter() {
        let (Some(static_private), Some(peer_static_public), Some(psk)) = (
            decode_key(&device.management_private),
            decode_key(&device.charger_pub),
            decode_key(&device.psk),
        ) else {
            log::warn!(
                "Skipping charger {} with invalid management keys",
                device.id
            );
            continue;
        };

        let static_private = boringtun::x25519::StaticSecret::from(static_private);
        let peer_static_public = boringtun::x25519::PublicKey::from(peer_static_public);

        let rate_limiter = Arc::new(RateLimiter::new(
            &boringtun::x25519::PublicKey::from(&static_private),
            10,
        ));

        let mut tunn = boringtun::noise::Tunn::new(
            static_private,
            peer_static_public,
            Some(psk),
            Some(15),
            SysRng.try_next_u32()?,
            Some(rate_limiter.clone()),
        );

        let response = match tunn.decapsulate(None, data, &mut dst) {
            TunnResult::WriteToNetwork(data) => data.to_vec(),
            _ => continue,
        };

        let mut local = device.wg_server_ip;
        let mut peer = device.wg_charger_ip;
        let constructor =
            if supports_ipv6_tunnel(device.device_type.as_deref(), &device.firmware_version) {
                ManagementSocket::new_preferred_ipv6
            } else {
                match (local, peer) {
                    (IpNetwork::V4(_), IpNetwork::V4(_)) => {}
                    (IpNetwork::V6(_), IpNetwork::V6(peer_network))
                        if peer_network.ip() == ALL_NODES_ADDRESS =>
                    {
                        // IPv4 firmware uses this fixed management pair after a
                        // downgrade from a firmware that registered for discovery.
                        local = "10.123.123.3/32".parse().unwrap();
                        peer = "10.123.123.2/32".parse().unwrap();
                    }
                    _ => {
                        log::warn!(
                            "Skipping charger {}: firmware does not support IPv6",
                            device.id
                        );
                        continue;
                    }
                }
                ManagementSocket::new
            };
        let mut socket = match constructor(
            local,
            peer,
            addr,
            tunn,
            rate_limiter,
            udp_socket.clone(),
            device.id,
        ) {
            Ok(socket) => socket,
            Err(err) => {
                log::warn!("Skipping charger {}: {err}", device.id);
                continue;
            }
        };
        socket.wait_for_handshake_confirmation(&response);

        #[cfg(feature = "pcap-logging")]
        {
            let pcap_path = std::path::PathBuf::from(format!("pcap/device_{}.pcapng", device.id));
            if let Err(e) = socket.enable_pcap_logging(pcap_path.clone()) {
                log::error!(
                    "Failed to enable pcap logging for device {}: {}",
                    device.id,
                    e
                );
            } else {
                log::error!(
                    "Enabled pcap logging for device {} at {:?}",
                    device.id,
                    pcap_path
                );
            }
        }

        return Ok((device.id, socket, response));
    }

    Err(anyhow::Error::new(Error::UnknownPeer))
}

pub fn send_data(socket: &UdpSocket, addr: SocketAddr, data: &[u8]) {
    match socket.try_send_to(data, addr) {
        Ok(s) => {
            if s < data.len() {
                log::error!("Sent incomplete datagram to charger with ip '{addr}'");
            }
        }
        Err(err) => {
            log::error!("Failed to send datagram to charger with ip '{addr}': {err}");
        }
    }
}

async fn wait_for_charge_log_metadata(
    tunn_sock: &Arc<Mutex<ManagementSocket<'_>>>,
) -> anyhow::Result<ChargeLogSendMetadata> {
    let receiver = {
        let mut tun_sock = tunn_sock.lock().await;
        if tun_sock.has_sender() || tun_sock.get_tcp_socket().is_some() {
            tun_sock.send_packet(ManagementPacket::NackPacket(NackPacket::new(
                NackReason::OngoingRequest,
            )));
            anyhow::bail!("Another charge log send is still in progress");
        }
        let (sender, receiver) = tokio::sync::oneshot::channel();
        tun_sock.set_sender(sender);
        tun_sock.send_packet(ManagementPacket::AckPacket(AckPacket::new()));
        receiver
    };

    tokio::select! {
        res = receiver => Ok(res?),
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            let mut tun_sock = tunn_sock.lock().await;
            // Release the request slot so the charger can retry after a timeout.
            tun_sock.take_sender();
            tun_sock.send_packet(ManagementPacket::NackPacket(NackPacket::new(NackReason::Timeout)));
            anyhow::bail!("Timeout while waiting for charge log metadata");
        }
    }
}

async fn receive_charge_log(
    tunn_sock: &Arc<Mutex<ManagementSocket<'_>>>,
    max_size: usize,
) -> anyhow::Result<Vec<u8>> {
    let tcp_receiver = ManagementSocketTCPReceiver::new(tunn_sock.clone()).await;
    let ack_packet = ManagementPacket::AckPacket(AckPacket::new());
    {
        let mut tun_sock = tunn_sock.lock().await;
        tun_sock.send_packet(ack_packet);
    }

    let result = async {
        let mut buf = Vec::new();
        loop {
            let handle_tcp_fut = tcp_receiver.handle_tcp_recv();
            tokio::select! {
                res = handle_tcp_fut => {
                    match res {
                        TCPRecvResult::Ok(data) => {
                            if buf.len() + data.len() > max_size {
                                return Err(anyhow::Error::new(crate::error::Error::InvalidPayload)
                                    .context(format!("Charge log is larger than {max_size} bytes")));
                            }
                            buf.extend_from_slice(&data);
                        },
                        TCPRecvResult::Finished => break,
                        TCPRecvResult::Err(e) => {
                            return Err(anyhow::Error::msg(format!("Error receiving from TCP socket: {}", e)));
                        }
                    }
                },
                _ = tokio::time::sleep(std::time::Duration::from_secs(60)) => {
                    return Err(anyhow::Error::msg("Timeout while waiting for charge log data"));
                }
            }
        }

        Ok(buf)
    }
    .await;

    let mut tun_sock = tunn_sock.lock().await;
    // Send the closing FIN before removing a successfully completed socket.
    // Release the transfer slot on errors and timeouts as well.
    tun_sock.poll();
    tun_sock.remove_tcp_socket();
    result
}

fn charge_log_nack_reason(err: &anyhow::Error) -> NackReason {
    use crate::error::Error;

    match err.downcast_ref() {
        Some(Error::UserDoesNotExist | Error::NotVerified) => NackReason::Unauthorized,
        Some(_) => NackReason::InternalError,
        None => NackReason::Timeout,
    }
}

async fn handle_charge_log<'a>(
    meta_data: ChargeLogSendMetadata,
    tunn_sock: Arc<Mutex<ManagementSocket<'a>>>,
    app_state: web::Data<AppState>,
) -> anyhow::Result<()> {
    let charge_log = receive_charge_log(&tunn_sock, MAX_CHARGE_LOG_SIZE).await?;

    // Send the charge log to the user
    let device_uuid = {
        let tunn_sock_lock = tunn_sock.lock().await;
        tunn_sock_lock.id()
    };
    send_charge_log_to_user(device_uuid, &meta_data, charge_log, &app_state).await?;

    Ok(())
}

pub async fn run_server(
    bridge_state: web::Data<BridgeState<'static>>,
    app_state: web::Data<AppState>,
    rate_limiter: Arc<GlobalSearchRateLimiter>,
) {
    // Acquire before spawning: waiting tasks must not become an unbounded queue.
    let packet_slots = Arc::new(Semaphore::new(1024));
    let discovery = Arc::new(DiscoveryAdmission::new(
        (num_cpus::get_physical() / 2).clamp(1, 4),
    ));
    let mut buf = vec![0u8; 65535];
    loop {
        let rate_limiter = Arc::clone(&rate_limiter);
        if let Ok((s, addr)) = bridge_state.socket.recv_from(&mut buf).await {
            let bridge_state = bridge_state.clone();
            let app_state = app_state.clone();
            let Ok(packet_slot) = packet_slots.clone().try_acquire_owned() else {
                continue;
            };
            let discovery = discovery.clone();
            let buf = buf[..s].to_vec();

            tokio::spawn(async move {
                let _packet_slot = packet_slot;
                // Check if the packet is for port discovery
                if try_port_discovery(&bridge_state, &buf[..s], addr)
                    .await
                    .is_ok()
                {
                    return;
                }

                if let Some(client) = bridge_state.web_client_map.lock().await.get(&addr) {
                    client.send_packet(Bytes::from(buf));
                    return;
                }

                let existing = bridge_state
                    .device_management_map
                    .lock()
                    .await
                    .get(&addr)
                    .cloned();
                let tunn_sock = if let Some(socket) = existing {
                    socket
                } else {
                    if !is_handshake_initiation(&buf) {
                        return;
                    }
                    let Some(permit) = discovery.try_acquire(addr) else {
                        return;
                    };
                    let (id, socket, response) =
                        match create_tunn(&bridge_state, addr, &buf, rate_limiter, permit.clone())
                            .await
                        {
                            Ok(tunnel) => tunnel,
                            Err(err) => {
                                log::debug!("Tunnel discovery failed for {addr}: {err}");
                                return;
                            }
                        };
                    let Some(published) = super::registry::publish(
                        &bridge_state.device_management_map,
                        &bridge_state.device_management_map_with_id,
                        id,
                        addr,
                        socket,
                        permit.generation,
                    )
                    .await
                    else {
                        // A newer handshake won, or the current tunnel is busy.
                        // Do not send a response for an unpublished tunnel.
                        return;
                    };
                    // The charger was loaded before publishing. A deletion that
                    // committed in between already ran its state cleanup, so
                    // recheck and drop the tunnel ourselves. A stalled check
                    // must not hold the discovery slot, the charger retries.
                    let exists = tokio::time::timeout(
                        Duration::from_secs(10),
                        charger_exists(&app_state, id),
                    )
                    .await
                    .unwrap_or(false);
                    if !exists {
                        super::registry::remove_socket(
                            &bridge_state.device_management_map,
                            &bridge_state.device_management_map_with_id,
                            id,
                            &published,
                        )
                        .await;
                        return;
                    }
                    send_data(&bridge_state.socket, addr, &response);
                    // Keep discovery admission through reconnection bookkeeping
                    // so slow notifications cannot accumulate packet tasks.
                    reconnect_lost_clients(&bridge_state, id).await;
                    let _ = tokio::time::timeout(
                        Duration::from_secs(5),
                        update_charger_state_change(id, app_state.clone(), bridge_state.clone()),
                    )
                    .await;
                    // create_tunn has already consumed the initiation packet.
                    return;
                };

                let (data, id) = {
                    let mut tun_sock = tunn_sock.lock().await;

                    // Decrypts wireguard packet, returning udp payload directly and pushing tcp payloads
                    // into the tcp socket inside the tunn object.
                    match tun_sock.decrypt(&buf[..s]) {
                        Ok(data) => (data, tun_sock.id()),
                        Err(_) => {
                            return;
                        }
                    }
                };

                let Ok(header) = extract_management_packet_header(&data, id) else {
                    return;
                };

                match header.p_type {
                    // Charge log send metadata packet
                    PacketType::MetadataForChargeLog => {
                        if let Ok(meta_data) =
                            ChargeLogSendMetadataPacket::try_from(data.as_slice())
                        {
                            let user_uuid = uuid::Uuid::from_u128(meta_data.data.user_uuid);
                            let sender = {
                                let mut tun_sock = tunn_sock.lock().await;
                                tun_sock.take_sender()
                            };

                            // Check if the user is allowed to access this charger
                            if let Err(e) = user_is_allowed(&app_state, user_uuid, id).await {
                                log::error!(
                                    "Failed to check if user '{}' is allowed to access charger '{}': {:?}",
                                    user_uuid,
                                    id,
                                    e
                                );
                                tokio::spawn(async move {
                                    let mut tun_sock = tunn_sock.lock().await;
                                    let nack_packet = ManagementPacket::NackPacket(
                                        NackPacket::new(NackReason::Unauthorized),
                                    );
                                    tun_sock.send_packet(nack_packet);
                                });
                                return;
                            }

                            let mut tun_sock = tunn_sock.lock().await;
                            let reply = if let Some(sender) = sender {
                                if sender.send(meta_data.data).is_err() {
                                    log::error!(
                                        "Failed to send charge log send trigger for charger '{}' to TCP socket",
                                        id
                                    );
                                    ManagementPacket::NackPacket(NackPacket::new(
                                        NackReason::InternalError,
                                    ))
                                } else {
                                    ManagementPacket::AckPacket(AckPacket::new())
                                }
                            } else {
                                log::error!(
                                    "Failed to get sender for charge log send request for charger '{}'",
                                    id
                                );
                                ManagementPacket::NackPacket(NackPacket::new(
                                    NackReason::InternalError,
                                ))
                            };
                            tun_sock.send_packet(reply);
                        }
                    }
                    // Charge log send request
                    PacketType::RequestChargeLogSend => {
                        // Check rate limit first
                        let device_id_str = id.to_string();
                        let ip_str = addr.ip().to_string();
                        if !bridge_state
                            .device_ratelimiter
                            .check_key(device_id_str, ip_str)
                        {
                            let mut tun_sock = tunn_sock.lock().await;
                            log::error!("Rate limit exceeded for charge log send request from charger with id '{}'", id);
                            let nack_packet = ManagementPacket::NackPacket(NackPacket::new(
                                NackReason::ToManyRequests,
                            ));
                            tun_sock.send_packet(nack_packet);
                            return;
                        }

                        let Ok(packet) = RequestChargeLogSendPacket::try_from(data.as_slice())
                        else {
                            log::error!("Failed to parse charge log send request packet from charger with id '{}'", id);
                            return;
                        };

                        let Ok(_guard) = CurrentChargeLogSendsRAII::new() else {
                            log::error!("Too many concurrent charge log sends, rejecting new request for charger with id '{}'", id);
                            let mut tun_sock = tunn_sock.lock().await;
                            let nack_packet =
                                ManagementPacket::NackPacket(NackPacket::new(NackReason::Busy));
                            tun_sock.send_packet(nack_packet);
                            return;
                        };
                        let Some(_in_flight) = ChargeLogInFlight::reserve(id, packet.hash) else {
                            log::error!("Charge log with the same hash from charger with id '{}' is still being sent, rejecting request", id);
                            let mut tun_sock = tunn_sock.lock().await;
                            let nack_packet = ManagementPacket::NackPacket(NackPacket::new(
                                NackReason::OngoingRequest,
                            ));
                            tun_sock.send_packet(nack_packet);
                            return;
                        };
                        let Ok(last_charge_log_upload_hashes) =
                            get_last_charge_log_upload_hash(id, &app_state).await
                        else {
                            log::error!("Failed to get last charge log upload hash for charger with id '{}'", id);
                            let mut tun_sock = tunn_sock.lock().await;
                            let nack_packet = ManagementPacket::NackPacket(NackPacket::new(
                                NackReason::InternalError,
                            ));
                            tun_sock.send_packet(nack_packet);
                            return;
                        };

                        // last_charge_log_upload_hashes is now Vec<Option<Vec<u8>>>
                        let hash_exists = last_charge_log_upload_hashes.iter().any(|opt| {
                            if let Some(ref h) = opt {
                                h == &packet.hash.to_vec()
                            } else {
                                false
                            }
                        });
                        if hash_exists {
                            log::error!("Received charge log send request from charger with id '{}' with hash that matches a previously uploaded charge log, rejecting request", id);
                            let mut tun_sock = tunn_sock.lock().await;
                            let nack_packet = ManagementPacket::NackPacket(NackPacket::new(
                                NackReason::AlreadySent,
                            ));
                            tun_sock.send_packet(nack_packet);
                            return;
                        }

                        let meta_data = match wait_for_charge_log_metadata(&tunn_sock).await {
                            Ok(meta_data) => meta_data,
                            Err(e) => {
                                log::error!(
                                    "Failed to receive charge log metadata from charger '{}': {}",
                                    id,
                                    e
                                );
                                return;
                            }
                        };

                        let is_monthly_email = meta_data.is_monthly_email;
                        match handle_charge_log(meta_data, tunn_sock.clone(), app_state.clone())
                            .await
                        {
                            Ok(_) => {
                                if is_monthly_email {
                                    if let Err(e) = set_last_charge_log_upload_hash(
                                        id,
                                        packet.hash.to_vec(),
                                        &app_state,
                                    )
                                    .await
                                    {
                                        log::error!("Failed to set last charge log upload hash for charger with id '{}': {:?}", id, e);
                                    }
                                }
                                let mut tunn_sock = tunn_sock.lock().await;
                                let ack_packet = ManagementPacket::AckPacket(AckPacket::new());
                                tunn_sock.send_packet(ack_packet);
                            }
                            Err(e) => {
                                log::error!(
                                    "Failed to handle charge log from charger with id '{}': {:?}",
                                    id,
                                    e
                                );
                                let mut tunn_sock = tunn_sock.lock().await;
                                let nack_packet = ManagementPacket::NackPacket(NackPacket::new(
                                    charge_log_nack_reason(&e),
                                ));
                                tunn_sock.send_packet(nack_packet);
                            }
                        }
                    }
                    _ => {
                        log::error!("Received unknown management packet type {:02x} from charger with id '{}'", header.p_type as u8, id);
                    }
                }
            });
        } else {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use boringtun::{
        noise::Tunn,
        x25519::{PublicKey, StaticSecret},
    };
    use std::{
        collections::{HashMap, HashSet},
        net::IpAddr,
        sync::atomic::Ordering,
        time::Instant,
    };

    fn peer_and_charger() -> (Tunn, Charger, Vec<u8>) {
        let server_private = StaticSecret::from([11u8; 32]);
        let peer_private = StaticSecret::from([22u8; 32]);
        let server_public = PublicKey::from(&server_private);
        let peer_public = PublicKey::from(&peer_private);
        let psk = [33u8; 32];
        let mut peer = Tunn::new(peer_private, server_public, Some(psk), None, 1, None);
        let mut output = [0u8; 2048];
        let TunnResult::WriteToNetwork(init) = peer.format_handshake_initiation(&mut output, false)
        else {
            panic!("expected handshake initiation");
        };
        let init = init.to_vec();
        let charger = Charger {
            id: uuid::Uuid::new_v4(),
            uid: 1,
            password: String::new(),
            name: None,
            management_private: BASE64_STANDARD.encode(server_private.to_bytes()),
            charger_pub: BASE64_STANDARD.encode(peer_public.as_bytes()),
            wg_charger_ip: "10.0.0.2/24".parse().unwrap(),
            psk: BASE64_STANDARD.encode(psk),
            wg_server_ip: "10.0.0.1/24".parse().unwrap(),
            webinterface_port: 80,
            firmware_version: "2.13.6+6afda49d".to_string(),
            last_state_change: None,
            device_type: Some("Tinkerforge-WARP3_Charger/2.13.6+6afda49d".to_string()),
            mtu: None,
            last_charge_log_upload_hash: vec![],
        };
        (peer, charger, init)
    }

    // Use a real WireGuard peer and smoltcp TCP connection, without a database
    // or mail server. Paused Tokio time exercises the production deadlines.
    struct ChargeLogPeer {
        server: Arc<Mutex<ManagementSocket<'static>>>,
        server_udp: Arc<UdpSocket>,
        peer_udp: Arc<UdpSocket>,
        device: super::super::device::ManagementDevice,
        iface: smoltcp::iface::Interface,
        sockets: smoltcp::iface::SocketSet<'static>,
        tcp: Option<smoltcp::iface::SocketHandle>,
        port: u16,
        packets: Arc<std::sync::Mutex<Vec<Vec<u8>>>>,
    }

    impl ChargeLogPeer {
        async fn new() -> Self {
            use smoltcp::{iface, wire};

            let server_udp = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
            let peer_udp = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
            let (mut peer, mut charger, init) = peer_and_charger();
            // This peer implements only the registered IPv4 profile. Advertise
            // legacy firmware so matching does not start IPv6 discovery before
            // the charge-log ACKs and TCP connection can reach it.
            charger.firmware_version = "2.13.6".to_owned();
            charger.device_type = Some("Tinkerforge-WARP3_Charger/2.13.6".to_owned());
            let (_, mut server, response) = match_tunnel(
                vec![charger],
                peer_udp.local_addr().unwrap(),
                &init,
                server_udp.clone(),
            )
            .unwrap();
            assert!(
                !server.is_discovering_peer(),
                "charge-log fixture requires IPv4"
            );
            let mut output = [0u8; 2048];
            let TunnResult::WriteToNetwork(keepalive) =
                peer.decapsulate(None, &response, &mut output)
            else {
                panic!("peer could not complete handshake");
            };
            server_udp.writable().await.unwrap();
            peer_udp.writable().await.unwrap();
            server.decrypt(keepalive).unwrap();
            let packets = Arc::new(std::sync::Mutex::new(Vec::new()));
            server.enable_packet_capture(packets.clone());

            let mut device = super::super::device::ManagementDevice::new(
                peer_udp.clone(),
                peer,
                server_udp.local_addr().unwrap(),
                super::super::pcap_logger::PcapLogger::new(),
            );
            let mut config = iface::Config::new(wire::HardwareAddress::Ip);
            config.random_seed = 1;
            let mut iface =
                iface::Interface::new(config, &mut device, smoltcp::time::Instant::now());
            iface.update_ip_addrs(|ips| {
                ips.push(wire::IpCidr::new("10.0.0.2".parse().unwrap(), 24))
                    .unwrap();
            });
            Self {
                server: Arc::new(Mutex::new(server)),
                server_udp,
                peer_udp,
                device,
                iface,
                sockets: iface::SocketSet::new(vec![]),
                tcp: None,
                port: 40000,
                packets,
            }
        }

        async fn pump(&mut self) {
            let mut input = vec![0u8; 65535];
            let mut output = vec![0u8; 65535];
            // Bounded polling also makes a stalled transfer fail an assertion
            // instead of hanging the test. No wall-clock sleeps are needed.
            for _ in 0..32 {
                self.iface.poll(
                    smoltcp::time::Instant::now(),
                    &mut self.device,
                    &mut self.sockets,
                );
                while let Ok(size) = self.server_udp.try_recv(&mut input) {
                    self.server.lock().await.decrypt(&input[..size]).unwrap();
                }
                while let Ok(size) = self.peer_udp.try_recv(&mut input) {
                    match self.device.decapsulate(&input[..size], &mut output) {
                        TunnResult::WriteToTunnelV4(data, _) => {
                            self.device.push_packet(data.to_vec())
                        }
                        TunnResult::Done => {}
                        other => panic!("unexpected WireGuard result: {other:?}"),
                    }
                }
                tokio::task::yield_now().await;
            }
        }

        async fn request(&mut self) -> tokio::task::JoinHandle<anyhow::Result<Vec<u8>>> {
            self.packets.lock().unwrap().clear();
            let server = self.server.clone();
            let transfer = tokio::spawn(async move {
                wait_for_charge_log_metadata(&server).await?;
                receive_charge_log(&server, TEST_CHARGE_LOG_SIZE).await
            });
            self.pump().await;
            assert!(
                self.server.lock().await.has_sender(),
                "request was rejected"
            );
            self.assert_packets(&[PacketType::Ack]);
            transfer
        }

        async fn metadata(&mut self) {
            self.server
                .lock()
                .await
                .take_sender()
                .unwrap()
                .send(ChargeLogSendMetadata {
                    user_uuid: uuid::Uuid::new_v4().as_u128(),
                    lang: "en".into(),
                    is_monthly_email: false,
                    filename: "charge-log.csv".into(),
                    display_name: "Test charger".into(),
                })
                .unwrap();
            self.pump().await;
            assert!(self.server.lock().await.get_tcp_socket().is_some());
            self.assert_packets(&[PacketType::Ack, PacketType::Ack]);
        }

        async fn connect(&mut self) {
            use smoltcp::socket::tcp;

            if let Some(handle) = self.tcp.take() {
                self.sockets.remove(handle);
            }
            let mut socket = tcp::Socket::new(
                tcp::SocketBuffer::new(vec![0; 65535]),
                tcp::SocketBuffer::new(vec![0; 65535]),
            );
            socket.set_nagle_enabled(false);
            self.port += 1;
            socket
                .connect(
                    self.iface.context(),
                    ("10.0.0.1".parse::<std::net::Ipv4Addr>().unwrap(), 8080),
                    self.port,
                )
                .unwrap();
            let handle = self.sockets.add(socket);
            self.tcp = Some(handle);
            self.pump().await;
            assert_eq!(
                self.sockets.get::<tcp::Socket>(handle).state(),
                tcp::State::Established
            );
            assert_eq!(
                self.server.lock().await.get_tcp_socket().unwrap().state(),
                tcp::State::Established
            );
        }

        async fn send(&mut self, data: &[u8]) {
            let sent = self
                .sockets
                .get_mut::<smoltcp::socket::tcp::Socket>(self.tcp.unwrap())
                .send_slice(data)
                .unwrap();
            assert_eq!(sent, data.len());
            self.pump().await;
            assert_eq!(
                self.server
                    .lock()
                    .await
                    .get_tcp_socket()
                    .unwrap()
                    .recv_queue(),
                0,
                "receiver did not consume the TCP data"
            );
        }

        fn assert_packets(&self, expected: &[PacketType]) {
            let packets = self.packets.lock().unwrap();
            let types: Vec<_> = packets
                .iter()
                .map(|p| PacketType::try_from(p[7]).unwrap())
                .collect();
            assert_eq!(types, expected);
            if matches!(expected.last(), Some(PacketType::Nack)) {
                assert_eq!(packets.last().unwrap()[8], NackReason::Timeout as u8);
            }
        }

        async fn successful_retry(&mut self) {
            let transfer = self.request().await;
            self.metadata().await;
            self.connect().await;
            let data = b"fresh charge log after timeout\n";
            self.send(data).await;
            self.sockets
                .get_mut::<smoltcp::socket::tcp::Socket>(self.tcp.unwrap())
                .close();
            self.pump().await;
            assert!(transfer.is_finished(), "retry did not finish after TCP FIN");
            assert_eq!(transfer.await.unwrap().unwrap(), data);
            let mut server = self.server.lock().await;
            assert!(!server.has_sender());
            assert!(
                server.get_tcp_socket().is_none(),
                "completed TCP socket was not removed"
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn charge_log_completed_transfer_allows_another_transfer() {
        let mut peer = ChargeLogPeer::new().await;
        peer.successful_retry().await;
        peer.successful_retry().await;
    }

    const TEST_CHARGE_LOG_SIZE: usize = 1024;

    #[derive(Clone, Copy)]
    enum ChargeLogTimeout {
        Metadata,
        TcpConnect,
        FirstData,
        MidTransfer,
        TcpFin,
    }

    #[tokio::test(start_paused = true)]
    async fn oversized_charge_log_is_rejected_and_allows_retry() {
        let mut peer = ChargeLogPeer::new().await;
        let transfer = peer.request().await;
        peer.metadata().await;
        peer.connect().await;
        peer.send(&[0; TEST_CHARGE_LOG_SIZE]).await;
        assert!(!transfer.is_finished(), "maximum size was rejected");

        peer.sockets
            .get_mut::<smoltcp::socket::tcp::Socket>(peer.tcp.unwrap())
            .send_slice(&[0])
            .unwrap();
        peer.pump().await;
        assert!(transfer.is_finished(), "oversized transfer was not ended");
        let err = transfer.await.unwrap().unwrap_err();
        assert_eq!(
            charge_log_nack_reason(&err) as u8,
            NackReason::InternalError as u8
        );
        assert!(peer.server.lock().await.get_tcp_socket().is_none());

        peer.successful_retry().await;
    }

    async fn charge_log_timeout_allows_retry(stage: ChargeLogTimeout) {
        let mut peer = ChargeLogPeer::new().await;
        let transfer = peer.request().await;
        if !matches!(stage, ChargeLogTimeout::Metadata) {
            peer.metadata().await;
            if !matches!(stage, ChargeLogTimeout::TcpConnect) {
                peer.connect().await;
            }
            if matches!(
                stage,
                ChargeLogTimeout::MidTransfer | ChargeLogTimeout::TcpFin
            ) {
                // Receiving data resets the idle deadline, even after most of
                // the original 60 seconds have elapsed.
                tokio::time::advance(Duration::from_secs(59)).await;
                peer.send(b"partial old charge log\n").await;
                if matches!(stage, ChargeLogTimeout::TcpFin) {
                    peer.send(b"last row, but no FIN\n").await;
                }
            }
        }
        let timeout = if matches!(stage, ChargeLogTimeout::Metadata) {
            30
        } else {
            60
        };
        tokio::time::advance(Duration::from_secs(timeout - 1)).await;
        peer.pump().await;
        assert!(
            !transfer.is_finished(),
            "transfer timed out before its idle deadline"
        );
        tokio::time::advance(Duration::from_secs(1)).await;
        peer.pump().await;
        assert!(transfer.is_finished(), "transfer did not time out");
        let error = transfer.await.unwrap().unwrap_err();
        if matches!(stage, ChargeLogTimeout::Metadata) {
            assert_eq!(
                error.to_string(),
                "Timeout while waiting for charge log metadata"
            );
            peer.assert_packets(&[PacketType::Ack, PacketType::Nack]);
        } else {
            assert_eq!(
                error.to_string(),
                "Timeout while waiting for charge log data"
            );
        }
        {
            let mut server = peer.server.lock().await;
            assert!(
                !server.has_sender(),
                "timed-out request still occupies the sender slot"
            );
            assert!(
                server.get_tcp_socket().is_none(),
                "timed-out TCP socket was not removed"
            );
        }
        peer.successful_retry().await;
    }

    #[tokio::test(start_paused = true)]
    async fn charge_log_metadata_timeout_allows_retry() {
        charge_log_timeout_allows_retry(ChargeLogTimeout::Metadata).await;
    }

    #[tokio::test(start_paused = true)]
    async fn charge_log_tcp_connect_timeout_allows_retry() {
        charge_log_timeout_allows_retry(ChargeLogTimeout::TcpConnect).await;
    }

    #[tokio::test(start_paused = true)]
    async fn charge_log_first_data_timeout_allows_retry() {
        charge_log_timeout_allows_retry(ChargeLogTimeout::FirstData).await;
    }

    #[tokio::test(start_paused = true)]
    async fn charge_log_mid_transfer_timeout_allows_retry() {
        charge_log_timeout_allows_retry(ChargeLogTimeout::MidTransfer).await;
    }

    #[tokio::test(start_paused = true)]
    async fn charge_log_tcp_fin_timeout_allows_retry() {
        charge_log_timeout_allows_retry(ChargeLogTimeout::TcpFin).await;
    }

    // A new request must be rejected while the previous transfer waits for TCP
    // data. After that transfer times out, a normal transfer must work again.
    #[tokio::test(start_paused = true)]
    async fn charge_log_request_during_tcp_phase_is_rejected_and_allows_later_transfers() {
        let mut peer = ChargeLogPeer::new().await;
        let first = peer.request().await;
        peer.metadata().await;
        peer.packets.lock().unwrap().clear();

        let server = peer.server.clone();
        let second = tokio::spawn(async move {
            wait_for_charge_log_metadata(&server).await?;
            receive_charge_log(&server, TEST_CHARGE_LOG_SIZE).await
        });
        peer.pump().await;
        assert!(second.is_finished(), "second request was not rejected");
        assert_eq!(
            second.await.unwrap().unwrap_err().to_string(),
            "Another charge log send is still in progress"
        );
        assert!(!peer.server.lock().await.has_sender());
        {
            let packets = peer.packets.lock().unwrap();
            assert_eq!(packets.len(), 1, "expected a single rejection packet");
            assert_eq!(
                PacketType::try_from(packets[0][7]).unwrap(),
                PacketType::Nack
            );
            assert_eq!(packets[0][8], NackReason::OngoingRequest as u8);
        }
        assert!(!first.is_finished(), "rejection ended the first transfer");

        // The charger never connects for the first request.
        tokio::time::advance(Duration::from_secs(61)).await;
        peer.pump().await;
        assert!(first.is_finished(), "first transfer did not time out");
        assert!(first.await.unwrap().is_err());

        peer.successful_retry().await;
    }

    #[test]
    fn only_handshake_initiations_admit_unknown_peers() {
        let (_, _, init) = peer_and_charger();
        assert!(is_handshake_initiation(&init));
        assert!(!is_handshake_initiation(&init[..init.len() - 1]));
        let mut reserved_bits = init.clone();
        reserved_bits[1] = 1;
        assert!(!is_handshake_initiation(&reserved_bits));
        let mut transport = [0u8; 32];
        transport[0] = 4;
        assert!(!is_handshake_initiation(&transport));
        assert!(!is_handshake_initiation(&[]));
    }

    #[test]
    fn charge_log_errors_map_to_nack_reasons() {
        use crate::error::Error;

        for (err, reason) in [
            (Error::UserDoesNotExist.into(), NackReason::Unauthorized),
            (Error::NotVerified.into(), NackReason::Unauthorized),
            (Error::InternalError.into(), NackReason::InternalError),
            (anyhow::anyhow!("tcp timeout"), NackReason::Timeout),
        ] {
            assert_eq!(charge_log_nack_reason(&err) as u8, reason as u8);
        }
    }

    #[actix_web::test]
    async fn unusable_devices_do_not_block_later_candidates() {
        let (_, charger, init) = peer_and_charger();
        let udp = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let addr = "127.0.0.1:12345".parse().unwrap();
        let short_key = BASE64_STANDARD.encode([33u8; 31]);

        let mut unusable = Vec::new();
        for key in ["", "no base64!", &short_key] {
            let mut psk = charger.clone();
            psk.psk = key.to_owned();
            let mut public = charger.clone();
            public.charger_pub = key.to_owned();
            let mut private = charger.clone();
            private.management_private = key.to_owned();
            unusable.extend([psk, public, private]);
        }
        let mut mixed_addresses = charger.clone();
        mixed_addresses.wg_server_ip = "fd00::1/64".parse().unwrap();
        let mut legacy_ipv6 = mixed_addresses.clone();
        legacy_ipv6.wg_charger_ip = "fd00::2/64".parse().unwrap();
        legacy_ipv6.firmware_version = "2.13.6".to_owned();
        legacy_ipv6.device_type = None;
        unusable.extend([mixed_addresses, legacy_ipv6]);

        for mut device in unusable {
            device.id = uuid::Uuid::new_v4();
            assert!(match_tunnel(vec![device.clone()], addr, &init, udp.clone()).is_err());
            let (matched, _, _) =
                match_tunnel(vec![device, charger.clone()], addr, &init, udp.clone()).unwrap();
            assert_eq!(matched, charger.id);
        }
    }

    #[actix_web::test]
    async fn candidate_matching_establishes_a_working_wireguard_session() {
        let (mut peer, charger, init) = peer_and_charger();
        let mut wrong = charger.clone();
        wrong.management_private = BASE64_STANDARD.encode([99u8; 32]);
        let udp = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let id = charger.id;
        let (matched_id, mut socket, response) = tokio::task::spawn_blocking(move || {
            match_tunnel(
                vec![wrong, charger],
                "127.0.0.1:12345".parse().unwrap(),
                &init,
                udp,
            )
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(id, matched_id);
        let mut output = [0u8; 2048];
        let TunnResult::WriteToNetwork(keepalive) = peer.decapsulate(None, &response, &mut output)
        else {
            panic!("peer could not complete handshake");
        };
        assert!(socket.decrypt(keepalive).unwrap().is_empty());
    }

    #[actix_web::test]
    async fn older_or_unknown_firmware_sends_ipv4_commands_without_discovery() {
        for (version, device_type) in [
            ("2.13.6", Some("Tinkerforge-WARP3_Charger/2.13.6")),
            (
                "2.13.6+6afda49c",
                Some("Tinkerforge-WARP3_Charger/2.13.6+6afda49c"),
            ),
            (
                "2.13.7-beta.1",
                Some("Tinkerforge-WARP3_Charger/2.13.7-beta.1"),
            ),
            ("", Some("Tinkerforge-WARP3_Charger")),
            ("invalid", Some("Tinkerforge-WARP3_Charger")),
            ("2.13.7", None),
            ("99.0.0", Some("unknown")),
        ] {
            let (peer, mut charger, init) = peer_and_charger();
            charger.firmware_version = version.to_owned();
            charger.device_type = device_type.map(str::to_owned);
            let local = charger.wg_server_ip.ip();
            let remote = charger.wg_charger_ip.ip();
            assert_immediate_ipv4_command(peer, charger, &init, local, remote).await;
        }
    }

    #[actix_web::test]
    async fn firmware_downgrade_uses_legacy_management_pair_for_discovery_registration() {
        let (peer, mut charger, init) = peer_and_charger();
        charger.wg_server_ip = "fe80::1234/128".parse().unwrap();
        charger.wg_charger_ip = "ff02::1/128".parse().unwrap();

        // The downgraded device identifies itself before starting WireGuard.
        charger.firmware_version = "2.13.6+6afda49b".to_owned();
        charger.device_type = Some("Tinkerforge-WARP3_Charger/2.13.6+6afda49b".to_owned());
        assert_immediate_ipv4_command(
            peer,
            charger,
            &init,
            "10.123.123.3".parse().unwrap(),
            "10.123.123.2".parse().unwrap(),
        )
        .await;
    }

    async fn assert_immediate_ipv4_command(
        mut peer: Tunn,
        charger: Charger,
        init: &[u8],
        local: IpAddr,
        remote: IpAddr,
    ) {
        use smoltcp::wire::{Ipv4Packet, UdpPacket};

        let udp = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        udp.writable().await.unwrap();
        let (_, mut socket, response) =
            match_tunnel(vec![charger], client.local_addr().unwrap(), init, udp).unwrap();
        assert!(!socket.is_discovering_peer());
        let mut output = [0; 2048];
        let TunnResult::WriteToNetwork(keepalive) = peer.decapsulate(None, &response, &mut output)
        else {
            panic!("peer could not complete handshake");
        };
        socket.decrypt(keepalive).unwrap();
        socket.encrypt_and_send_slice(b"immediate IPv4 command");
        let mut network = [0; 2048];
        let packet = loop {
            let size = tokio::time::timeout(Duration::from_secs(1), client.recv(&mut network))
                .await
                .unwrap()
                .unwrap();
            match peer.decapsulate(None, &network[..size], &mut output) {
                TunnResult::Done => continue,
                TunnResult::WriteToTunnelV4(data, _) => break data.to_vec(),
                other => panic!("expected IPv4 without a discovery probe: {other:?}"),
            }
        };
        let packet = Ipv4Packet::new_checked(&packet).unwrap();
        assert_eq!(IpAddr::from(packet.src_addr()), local);
        assert_eq!(IpAddr::from(packet.dst_addr()), remote);
        assert_eq!(
            UdpPacket::new_checked(packet.payload()).unwrap().payload(),
            b"immediate IPv4 command"
        );
    }

    #[actix_web::test]
    async fn candidate_matching_discovers_random_ipv6_despite_stale_ipv4_registration() {
        use crate::udp_server::peer_discovery::random_management_address;
        use smoltcp::wire::{
            Icmpv6Packet, Icmpv6Repr, IpProtocol, Ipv6Packet, Ipv6Repr, UdpPacket,
        };
        let (mut peer, charger, init) = peer_and_charger();
        assert!(charger.wg_server_ip.is_ipv4());
        let udp = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        udp.writable().await.unwrap();
        let (_, mut socket, response) =
            match_tunnel(vec![charger], client.local_addr().unwrap(), &init, udp).unwrap();
        let mut output = [0; 2048];
        let TunnResult::WriteToNetwork(keepalive) = peer.decapsulate(None, &response, &mut output)
        else {
            panic!()
        };
        socket.decrypt(keepalive).unwrap();
        socket.encrypt_and_send_slice(b"management command through preferred IPv6");
        let mut network = [0; 2048];
        let request = loop {
            let size = tokio::time::timeout(Duration::from_secs(1), client.recv(&mut network))
                .await
                .unwrap()
                .unwrap();
            match peer.decapsulate(None, &network[..size], &mut output) {
                TunnResult::Done => continue,
                TunnResult::WriteToTunnelV6(data, _) => break data.to_vec(),
                other => panic!("expected an IPv6 probe instead of registered IPv4: {other:?}"),
            }
        };
        let packet = Ipv6Packet::new_checked(&request).unwrap();
        let server_address = packet.src_addr();
        let charger_address = random_management_address();
        assert!(server_address.is_unicast_link_local());
        assert_eq!(packet.dst_addr(), ALL_NODES_ADDRESS);
        let icmp = Icmpv6Packet::new_checked(packet.payload()).unwrap();
        let Icmpv6Repr::EchoRequest {
            ident,
            seq_no,
            data,
        } = Icmpv6Repr::parse(
            &server_address,
            &ALL_NODES_ADDRESS,
            &icmp,
            &Default::default(),
        )
        .unwrap()
        else {
            panic!("expected echo request")
        };
        let reply = Icmpv6Repr::EchoReply {
            ident,
            seq_no,
            data,
        };
        let mut bytes = vec![0; 40 + reply.buffer_len()];
        let mut packet = Ipv6Packet::new_unchecked(&mut bytes);
        Ipv6Repr {
            src_addr: charger_address,
            dst_addr: server_address,
            next_header: IpProtocol::Icmpv6,
            payload_len: reply.buffer_len(),
            hop_limit: 64,
        }
        .emit(&mut packet);
        reply.emit(
            &charger_address,
            &server_address,
            &mut Icmpv6Packet::new_unchecked(packet.payload_mut()),
            &Default::default(),
        );
        let TunnResult::WriteToNetwork(encrypted) = peer.encapsulate(&bytes, &mut output) else {
            panic!()
        };
        assert!(socket.decrypt(encrypted).unwrap().is_empty());
        let size = tokio::time::timeout(Duration::from_secs(1), client.recv(&mut network))
            .await
            .unwrap()
            .unwrap();
        let TunnResult::WriteToTunnelV6(bytes, _) =
            peer.decapsulate(None, &network[..size], &mut output)
        else {
            panic!("command did not use IPv6")
        };
        let packet = Ipv6Packet::new_checked(&*bytes).unwrap();
        assert_eq!(packet.src_addr(), server_address);
        assert_eq!(packet.dst_addr(), charger_address);
        let udp = UdpPacket::new_checked(packet.payload()).unwrap();
        assert_eq!(udp.dst_port(), 12345);
        assert_eq!(udp.payload(), b"management command through preferred IPv6");
    }

    #[actix_web::test]
    async fn candidate_matching_starts_discovery_for_saved_ipv6_addresses() {
        for prefix in [64, 128] {
            let (mut peer, mut charger, init) = peer_and_charger();
            charger.wg_charger_ip = format!("fd00:123:ffff::2/{prefix}").parse().unwrap();
            charger.wg_server_ip = format!("fd00:123:ffff::3/{prefix}").parse().unwrap();
            let udp = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
            let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            udp.writable().await.unwrap();
            let id = charger.id;
            let (matched, mut socket, response) =
                match_tunnel(vec![charger], client.local_addr().unwrap(), &init, udp).unwrap();
            assert_eq!(matched, id);
            let mut output = [0; 2048];
            let TunnResult::WriteToNetwork(keepalive) =
                peer.decapsulate(None, &response, &mut output)
            else {
                panic!()
            };
            assert!(socket.decrypt(keepalive).unwrap().is_empty());
            assert!(socket.is_discovering_peer());
        }
    }

    #[actix_web::test]
    async fn server_replies_to_authenticated_wireguard_keepalives() {
        let server_udp = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let client_udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let client_addr = client_udp.local_addr().unwrap();
        let (mut peer, charger, init) = peer_and_charger();
        let (_, mut socket, response) =
            match_tunnel(vec![charger], client_addr, &init, server_udp.clone()).unwrap();

        let mut output = [0u8; 2048];
        let TunnResult::WriteToNetwork(keepalive) = peer.decapsulate(None, &response, &mut output)
        else {
            panic!("peer could not complete handshake");
        };
        server_udp.writable().await.unwrap();
        socket.decrypt(keepalive).unwrap();

        let mut received = [0u8; 2048];
        let size = tokio::time::timeout(Duration::from_secs(1), client_udp.recv(&mut received))
            .await
            .expect("server did not reply to keepalive")
            .unwrap();
        assert!(matches!(
            peer.decapsulate(None, &received[..size], &mut output),
            TunnResult::Done
        ));
    }

    #[actix_web::test]
    async fn stalled_browser_does_not_block_packets_of_other_browsers() {
        use crate::{
            tests::{browser_session, create_test_bridge_state, create_test_state},
            ws_udp_bridge::WebClientQueue,
        };
        use actix_web::body::MessageBody;

        let bridge = create_test_bridge_state(None);
        let server_addr =
            SocketAddr::from(([127, 0, 0, 1], bridge.socket.local_addr().unwrap().port()));
        let stalled_device = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let device = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let mut responses = Vec::new();
        for udp in [&stalled_device, &device] {
            let (session, _, response) = browser_session(b"");
            let (queue, receiver) = WebClientQueue::new();
            bridge
                .web_client_map
                .lock()
                .await
                .insert(udp.local_addr().unwrap(), queue);
            actix_web::rt::spawn(receiver.forward(session));
            responses.push(response);
        }
        let server = actix_web::rt::spawn(run_server(
            bridge.clone(),
            create_test_state(None),
            Arc::new(GlobalSearchRateLimiter::new()),
        ));

        // More packets than the relay has slots.
        for _ in 0..1500 {
            stalled_device
                .send_to(b"stalled", server_addr)
                .await
                .unwrap();
            tokio::task::yield_now().await;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        device.send_to(b"delivered", server_addr).await.unwrap();

        let mut body = Box::pin(responses.pop().unwrap().into_body());
        let frame = tokio::time::timeout(
            Duration::from_secs(1),
            futures_util::future::poll_fn(|cx| body.as_mut().poll_next(cx)),
        )
        .await
        .expect("packet was not delivered")
        .unwrap()
        .unwrap();
        assert_eq!(frame, &b"\x82\x09delivered"[..]);
        server.abort();
    }

    #[actix_web::test]
    async fn established_traffic_progresses_while_new_peer_database_lookups_stall() {
        use diesel_async::{
            pooled_connection::{AsyncDieselConnectionManager, ManagerConfig},
            AsyncPgConnection,
        };
        let lookups = Arc::new(AtomicUsize::new(0));
        let observed = lookups.clone();
        let mut config = ManagerConfig::<AsyncPgConnection>::default();
        config.custom_setup = Box::new(move |_| {
            observed.fetch_add(1, Ordering::SeqCst);
            Box::pin(std::future::pending())
        });
        let pool = db_connector::Pool::builder(AsyncDieselConnectionManager::new_with_config(
            "postgres://unused",
            config,
        ))
        .max_size(1)
        .build()
        .unwrap();
        let server_udp = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let server_addr = server_udp.local_addr().unwrap();
        let client_udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let client_addr = client_udp.local_addr().unwrap();
        let (mut peer, charger, init) = peer_and_charger();
        let id = charger.id;
        let (_, socket, response) =
            match_tunnel(vec![charger], client_addr, &init, server_udp.clone()).unwrap();
        let socket = Arc::new(Mutex::new(socket));
        let bridge = web::Data::new(BridgeState {
            pool: pool.clone(),
            socket: server_udp,
            web_client_map: Mutex::new(HashMap::new()),
            undiscovered_clients: Mutex::new(HashMap::new()),
            device_management_map: Arc::new(Mutex::new(HashMap::from([(
                client_addr,
                socket.clone(),
            )]))),
            device_management_map_with_id: Arc::new(Mutex::new(HashMap::from([(
                id,
                socket.clone(),
            )]))),
            port_discovery: Arc::new(Mutex::new(HashMap::new())),
            device_remote_conn_map: Mutex::new(HashMap::new()),
            undiscovered_devices: Arc::new(Mutex::new(HashMap::from([(
                "127.0.0.1/32".parse().unwrap(),
                HashSet::from([crate::DiscoveryCharger {
                    id,
                    last_request: Instant::now(),
                }]),
            )]))),
            lost_connections: Mutex::new(HashMap::new()),
            state_update_clients: Default::default(),
            device_ratelimiter: Arc::new(crate::rate_limit::ChargerRateLimiter::new()),
        });
        let state = web::Data::new(AppState {
            pool,
            jwt_secret: String::new(),
            mailer: None,
            frontend_url: String::new(),
            sender_email: String::new(),
            sender_name: String::new(),
            brand: Default::default(),
            keys_in_use: Mutex::new(HashSet::new()),
            hasher: Default::default(),
            mail_queue: Default::default(),
        });
        let server = actix_web::rt::spawn(run_server(
            bridge.clone(),
            state,
            Arc::new(GlobalSearchRateLimiter::new()),
        ));
        let mut reconnecting = Vec::new();
        for _ in 0..8 {
            let udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            udp.send_to(&init, server_addr).await.unwrap();
            reconnecting.push(udp);
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while lookups.as_ref().load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("new peer did not reach the stalled database");

        let mut output = [0u8; 2048];
        let TunnResult::WriteToNetwork(keepalive) = peer.decapsulate(None, &response, &mut output)
        else {
            panic!("peer could not complete handshake");
        };
        let sent_at = Instant::now();
        client_udp.send_to(keepalive, server_addr).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if socket.lock().await.last_seen() < sent_at.elapsed() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("established device was blocked by new-peer discovery");
        assert!(bridge.device_management_map.try_lock().is_some());
        server.abort();
        let _ = server.await;
    }
}
