use super::socket::ManagementSocket;
use futures_util::lock::Mutex;
use std::{collections::HashMap, net::SocketAddr, sync::Arc, time::Duration};

type Socket<'a> = Arc<Mutex<ManagementSocket<'a>>>;
type AddressMap<'a> = Mutex<HashMap<SocketAddr, Socket<'a>>>;
type IdMap<'a> = Mutex<HashMap<uuid::Uuid, Socket<'a>>>;

/// Forget a cached tunnel when its firmware crosses the IPv6 version cutoff.
pub(crate) async fn remove<'a>(by_addr: &AddressMap<'a>, by_id: &IdMap<'a>, id: uuid::Uuid) {
    let mut by_addr = by_addr.lock().await;
    let mut by_id = by_id.lock().await;
    if let Some(socket) = by_id.remove(&id) {
        by_addr.retain(|_, entry| !Arc::ptr_eq(entry, &socket));
    }
}

/// Forget `socket` if it is still registered. Newer tunnels for the same
/// charger are kept.
pub(super) async fn remove_socket<'a>(
    by_addr: &AddressMap<'a>,
    by_id: &IdMap<'a>,
    id: uuid::Uuid,
    socket: &Socket<'a>,
) {
    let mut by_addr = by_addr.lock().await;
    let mut by_id = by_id.lock().await;
    if by_id
        .get(&id)
        .is_some_and(|current| Arc::ptr_eq(current, socket))
    {
        by_id.remove(&id);
    }
    by_addr.retain(|_, entry| !Arc::ptr_eq(entry, socket));
}

/// Writers always acquire address -> ID. Socket locks are only tried while
/// holding these maps, never awaited. Updating both indices has no yield point.
pub(super) async fn publish<'a>(
    by_addr: &AddressMap<'a>,
    by_id: &IdMap<'a>,
    id: uuid::Uuid,
    addr: SocketAddr,
    mut socket: ManagementSocket<'a>,
    generation: u64,
) -> Option<Socket<'a>> {
    socket.discovery_generation = generation;
    let mut by_addr = by_addr.lock().await;
    let mut by_id = by_id.lock().await;
    if by_addr.contains_key(&addr) {
        return None;
    }
    if let Some(current) = by_id.get(&id) {
        let current_guard = current.try_lock()?;
        if current_guard.discovery_generation >= generation {
            return None;
        }
        socket.continue_out_sequence_of(&current_guard);
        let old_addr = current_guard.get_remote_address();
        if by_addr
            .get(&old_addr)
            .is_some_and(|entry| Arc::ptr_eq(entry, current))
        {
            by_addr.remove(&old_addr);
        }
    }
    let socket = Arc::new(Mutex::new(socket));
    by_addr.insert(addr, socket.clone());
    by_id.insert(id, socket.clone());
    Some(socket)
}

/// Make a single expiry decision for each current tunnel, preserving both
/// indices when the socket is busy. Old address aliases cannot remove a newer
/// tunnel's ID entry.
pub(super) async fn prune<'a>(by_addr: &AddressMap<'a>, by_id: &IdMap<'a>) -> Vec<uuid::Uuid> {
    let mut by_addr = by_addr.lock().await;
    let mut by_id = by_id.lock().await;
    let mut expired = Vec::new();
    by_id.retain(|id, socket| {
        let Some(guard) = socket.try_lock() else {
            return true;
        };
        if guard.last_seen() <= Duration::from_secs(30) {
            guard.reset_rate_limiter();
            return true;
        }
        let addr = guard.get_remote_address();
        if by_addr
            .get(&addr)
            .is_some_and(|entry| Arc::ptr_eq(entry, socket))
        {
            by_addr.remove(&addr);
        }
        expired.push(*id);
        false
    });
    by_addr.retain(|_, socket| {
        let Some(guard) = socket.try_lock() else {
            return true;
        };
        by_id
            .get(&guard.id())
            .is_some_and(|entry| Arc::ptr_eq(entry, socket))
    });
    by_addr.shrink_to_fit();
    by_id.shrink_to_fit();
    expired
}

#[cfg(test)]
mod tests {
    use super::*;

    #[actix_web::test]
    async fn firmware_policy_change_removes_only_the_devices_cached_tunnel() {
        let addresses = Mutex::new(HashMap::new());
        let ids = Mutex::new(HashMap::new());
        let id = uuid::Uuid::new_v4();
        let other_id = uuid::Uuid::new_v4();
        let addr = "127.0.0.1:1000".parse().unwrap();
        let other_addr = "127.0.0.1:2000".parse().unwrap();
        let socket = ManagementSocket::new_for_test(id, addr).await;
        let current = publish(&addresses, &ids, id, addr, socket, 1)
            .await
            .unwrap();
        let other = ManagementSocket::new_for_test(other_id, other_addr).await;
        publish(&addresses, &ids, other_id, other_addr, other, 2)
            .await
            .unwrap();
        // Removing an index must not await a busy socket.
        let _busy = current.lock().await;
        remove(&addresses, &ids, id).await;
        assert!(!addresses.lock().await.contains_key(&addr));
        assert!(!ids.lock().await.contains_key(&id));
        assert!(addresses.lock().await.contains_key(&other_addr));
        assert!(ids.lock().await.contains_key(&other_id));
    }

    #[actix_web::test]
    async fn older_search_finishing_last_cannot_replace_newer_tunnel() {
        let addresses = Mutex::new(HashMap::new());
        let ids = Mutex::new(HashMap::new());
        let id = uuid::Uuid::new_v4();
        let old_addr = "127.0.0.1:1000".parse().unwrap();
        let new_addr = "127.0.0.1:2000".parse().unwrap();
        let old = ManagementSocket::new_for_test(id, old_addr).await;
        let new = ManagementSocket::new_for_test(id, new_addr).await;
        let current = publish(&addresses, &ids, id, new_addr, new, 2)
            .await
            .unwrap();
        assert!(publish(&addresses, &ids, id, old_addr, old, 1)
            .await
            .is_none());
        assert!(Arc::ptr_eq(ids.lock().await.get(&id).unwrap(), &current));
        assert!(!addresses.lock().await.contains_key(&old_addr));
    }

    #[actix_web::test]
    async fn replacement_removes_old_address_and_busy_expiry_preserves_both_indices() {
        let addresses = Mutex::new(HashMap::new());
        let ids = Mutex::new(HashMap::new());
        let id = uuid::Uuid::new_v4();
        let old_addr = "127.0.0.1:1000".parse().unwrap();
        let new_addr = "127.0.0.1:2000".parse().unwrap();
        let old = ManagementSocket::new_for_test(id, old_addr).await;
        publish(&addresses, &ids, id, old_addr, old, 1)
            .await
            .unwrap();
        let new = ManagementSocket::new_for_test(id, new_addr).await;
        let current = publish(&addresses, &ids, id, new_addr, new, 2)
            .await
            .unwrap();
        assert!(!addresses.lock().await.contains_key(&old_addr));
        let mut busy = current.lock().await;
        busy.expire_for_test();
        assert!(prune(&addresses, &ids).await.is_empty());
        assert!(addresses.lock().await.contains_key(&new_addr));
        assert!(ids.lock().await.contains_key(&id));
        drop(busy);
        assert_eq!(prune(&addresses, &ids).await, vec![id]);
        assert!(addresses.lock().await.is_empty());
        assert!(ids.lock().await.is_empty());
    }

    #[actix_web::test]
    async fn replacement_continues_sequence_numbers_of_old_tunnel() {
        use crate::udp_server::packet::{AckPacket, ManagementPacket};

        let addresses = Mutex::new(HashMap::new());
        let ids = Mutex::new(HashMap::new());
        let id = uuid::Uuid::new_v4();
        let old_addr = "127.0.0.1:1000".parse().unwrap();
        let new_addr = "127.0.0.1:2000".parse().unwrap();
        let old = ManagementSocket::new_for_test(id, old_addr).await;
        let old = publish(&addresses, &ids, id, old_addr, old, 1)
            .await
            .unwrap();
        for _ in 0..5 {
            old.lock()
                .await
                .send_packet(ManagementPacket::AckPacket(AckPacket::new()));
        }

        let mut new = ManagementSocket::new_for_test(id, new_addr).await;
        let capture = Arc::new(std::sync::Mutex::new(Vec::new()));
        new.enable_packet_capture(capture.clone());
        let new = publish(&addresses, &ids, id, new_addr, new, 2)
            .await
            .unwrap();
        new.lock()
            .await
            .send_packet(ManagementPacket::AckPacket(AckPacket::new()));

        let captured = capture.lock().unwrap();
        // Header layout: magic (u16), length (u16), seq_number (u16), ...
        let seq_num = u16::from_le_bytes([captured[0][4], captured[0][5]]);
        assert_eq!(seq_num, 6);
    }
}
