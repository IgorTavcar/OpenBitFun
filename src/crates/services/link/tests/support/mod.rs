/// DeviceNodeConfig binds the same port on TCP and UDP, on all interfaces.
/// TCP's ephemeral port allocator does not account for existing UDP sockets.
pub fn free_port() -> u16 {
    use std::net::{Ipv4Addr, TcpListener, UdpSocket};
    loop {
        let tcp = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
        let addr = tcp.local_addr().unwrap();
        match UdpSocket::bind(addr) {
            Ok(_) => return addr.port(),
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => continue,
            Err(e) => panic!("failed to probe a UDP test port: {e}"),
        }
    }
}
