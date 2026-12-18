//! Pure-Rust RFB 3.8 + Apple Remote Desktop Security Type 30 (Diffie-Hellman + AES-128-ECB)
//! loopback client used strictly on `127.0.0.1:5900` to unlock macOS LoginWindow through
//! Apple's own `screensharingd` service.
//!
//! Why RFB ARD Type 30 on loopback:
//! - On modern macOS, `loginwindow` blocks synthetic `CGEventPost` input from normal user
//!   processes while locked, whereas Apple's built-in `screensharingd` holds Apple's private
//!   LoginWindow HID dispatch entitlement and authenticates strictly with the user's macOS
//!   credentials over ARD Type 30.
//! - Connecting strictly to `127.0.0.1:5900` keeps credentials on loopback and avoids custom
//!   root daemons or non-Apple entitlements.

use std::net::Ipv4Addr;
use std::time::Duration;

use aes::cipher::{BlockEncrypt, KeyInit};
use aes::Aes128;
use rand::RngCore;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const ARD_SECURITY_TYPE: u8 = 30;
const ARD_CRED_BLOCK_LEN: usize = 128;
const ARD_HALF_BLOCK_LEN: usize = 64;
const RFB_CLIENT_VERSION: &[u8; 12] = b"RFB 003.008\n";
const KEYSYM_SHIFT_L: u32 = 0xFFE1;
const KEYSYM_RETURN: u32 = 0xFF0D;

/// Connects to `127.0.0.1:5900`, authenticates via ARD Security Type 30, wakes the login
/// input, types `password`, and presses Return.
pub async fn unlock_via_loopback_ard(username: &str, password: &str) -> Result<(), String> {
    unlock_via_ard_addr(Ipv4Addr::LOCALHOST, 5900, username, password).await
}

/// Inner helper parameterized by `(ip, port)` so unit tests can run against a mock loopback
/// RFB/ARD server on an ephemeral port.
pub(crate) async fn unlock_via_ard_addr(
    ip: Ipv4Addr,
    port: u16,
    username: &str,
    password: &str,
) -> Result<(), String> {
    let mut stream = tokio::time::timeout(Duration::from_secs(3), TcpStream::connect((ip, port)))
        .await
        .map_err(|_| {
            "unlock_macos_screen_sharing_required: timed out connecting to macOS Screen Sharing on 127.0.0.1:5900"
                .to_string()
        })?
        .map_err(|e| {
            format!(
                "unlock_macos_screen_sharing_required: macOS Screen Sharing is not reachable on 127.0.0.1:{port} ({e})"
            )
        })?;
    let _ = stream.set_nodelay(true);

    // 1. RFB ProtocolVersion handshake.
    let mut server_ver = [0u8; 12];
    read_exact_timeout(&mut stream, &mut server_ver, Duration::from_secs(3)).await?;
    if !server_ver.starts_with(b"RFB ") {
        return Err("unlock_protocol_error: unexpected RFB server greeting".to_string());
    }
    write_all_timeout(&mut stream, RFB_CLIENT_VERSION, Duration::from_secs(3)).await?;

    // 2. Security types negotiation.
    let mut count_buf = [0u8; 1];
    read_exact_timeout(&mut stream, &mut count_buf, Duration::from_secs(3)).await?;
    let type_count = count_buf[0] as usize;
    if type_count == 0 {
        let reason = read_rfb_string(&mut stream).await.unwrap_or_default();
        return Err(format!(
            "unlock_protocol_error: RFB server rejected connection: {reason}"
        ));
    }
    let mut sec_types = vec![0u8; type_count];
    read_exact_timeout(&mut stream, &mut sec_types, Duration::from_secs(3)).await?;
    if !sec_types.contains(&ARD_SECURITY_TYPE) {
        return Err(
            "unlock_macos_screen_sharing_required: Screen Sharing did not offer Apple Remote Desktop authentication (type 30)"
                .to_string(),
        );
    }
    write_all_timeout(&mut stream, &[ARD_SECURITY_TYPE], Duration::from_secs(3)).await?;

    // 3. ARD Diffie-Hellman challenge: u16 generator, u16 key_len, [u8; key_len] prime, [u8; key_len] server_pub.
    let mut hdr = [0u8; 4];
    read_exact_timeout(&mut stream, &mut hdr, Duration::from_secs(3)).await?;
    let generator = u16::from_be_bytes([hdr[0], hdr[1]]);
    let key_len = u16::from_be_bytes([hdr[2], hdr[3]]) as usize;
    if !(16..=512).contains(&key_len) {
        return Err(format!(
            "unlock_protocol_error: unsupported ARD DH key length {key_len}"
        ));
    }
    let mut prime = vec![0u8; key_len];
    let mut server_pub = vec![0u8; key_len];
    read_exact_timeout(&mut stream, &mut prime, Duration::from_secs(3)).await?;
    read_exact_timeout(&mut stream, &mut server_pub, Duration::from_secs(3)).await?;

    // 4. Generate ephemeral client DH private exponent and build encrypted credentials.
    let mut priv_exp = vec![0u8; key_len];
    rand::rngs::OsRng.fill_bytes(&mut priv_exp);
    priv_exp[0] &= 0x7F;
    if priv_exp.iter().all(|&b| b == 0) {
        priv_exp[key_len - 1] = 3;
    }

    let (client_pub, shared_secret) = compute_ard_dh(generator, &prime, &server_pub, &priv_exp);
    let encrypted_creds = encrypt_ard_credentials(&shared_secret, username, password);

    let mut payload = Vec::with_capacity(ARD_CRED_BLOCK_LEN + key_len);
    payload.extend_from_slice(&encrypted_creds);
    payload.extend_from_slice(&client_pub);
    write_all_timeout(&mut stream, &payload, Duration::from_secs(3)).await?;

    // 5. SecurityResult (0 == OK).
    let mut result_buf = [0u8; 4];
    read_exact_timeout(&mut stream, &mut result_buf, Duration::from_secs(5)).await?;
    let sec_result = u32::from_be_bytes(result_buf);
    if sec_result != 0 {
        let reason = read_rfb_string(&mut stream).await.unwrap_or_default();
        return Err(format!(
            "unlock_auth_failed: macOS Screen Sharing rejected the saved device password{}",
            if reason.is_empty() {
                String::new()
            } else {
                format!(" ({reason})")
            }
        ));
    }

    // 6. ClientInit (shared = 1) + consume ServerInit.
    write_all_timeout(&mut stream, &[1u8], Duration::from_secs(3)).await?;
    let mut init_hdr = [0u8; 24];
    read_exact_timeout(&mut stream, &mut init_hdr, Duration::from_secs(3)).await?;
    let name_len =
        u32::from_be_bytes([init_hdr[20], init_hdr[21], init_hdr[22], init_hdr[23]]) as usize;
    if name_len > 0 && name_len <= 4096 {
        let mut name_buf = vec![0u8; name_len];
        read_exact_timeout(&mut stream, &mut name_buf, Duration::from_secs(3)).await?;
    }

    // 7. Wake login input with a harmless Shift tap, pause briefly, then type password + Return.
    send_key_tap(&mut stream, KEYSYM_SHIFT_L).await?;
    tokio::time::sleep(Duration::from_millis(250)).await;

    for ch in password.chars() {
        if let Some(keysym) = char_to_rfb_keysym(ch) {
            send_key_tap(&mut stream, keysym).await?;
            tokio::time::sleep(Duration::from_millis(18)).await;
        }
    }
    tokio::time::sleep(Duration::from_millis(40)).await;
    send_key_tap(&mut stream, KEYSYM_RETURN).await?;
    let _ = stream.flush().await;
    // Allow screensharingd to flush the HID queue before closing the RFB session.
    tokio::time::sleep(Duration::from_millis(250)).await;
    Ok(())
}

/// Computes `(client_pub, shared_secret)` big-endian padded to `prime.len()`.
pub(crate) fn compute_ard_dh(
    generator: u16,
    prime: &[u8],
    server_pub: &[u8],
    client_priv: &[u8],
) -> (Vec<u8>, Vec<u8>) {
    let key_len = prime.len();
    let gen_bytes = generator.to_be_bytes();
    let client_pub = pad_be(mod_pow_be(&gen_bytes, client_priv, prime), key_len);
    let shared_secret = pad_be(mod_pow_be(server_pub, client_priv, prime), key_len);
    (client_pub, shared_secret)
}

/// Encrypts `username[64] || password[64]` using AES-128-ECB with `MD5(shared_secret)`.
pub(crate) fn encrypt_ard_credentials(
    shared_secret: &[u8],
    username: &str,
    password: &str,
) -> [u8; ARD_CRED_BLOCK_LEN] {
    let mut block = [0u8; ARD_CRED_BLOCK_LEN];
    rand::rngs::OsRng.fill_bytes(&mut block);

    let write_cstr = |slot: &mut [u8], text: &str| {
        let bytes = text.as_bytes();
        let copy_len = bytes.len().min(slot.len().saturating_sub(1));
        slot[..copy_len].copy_from_slice(&bytes[..copy_len]);
        slot[copy_len] = 0;
    };
    write_cstr(&mut block[..ARD_HALF_BLOCK_LEN], username);
    write_cstr(&mut block[ARD_HALF_BLOCK_LEN..], password);

    let key = md5::compute(shared_secret).0;
    let cipher = Aes128::new_from_slice(&key).expect("MD5 digest is 16 bytes");
    for chunk in block.chunks_exact_mut(16) {
        cipher.encrypt_block(chunk.into());
    }
    block
}

/// Maps a Unicode scalar to an X11/RFB KeySym (RFC 6143 §7.5.4).
pub(crate) fn char_to_rfb_keysym(ch: char) -> Option<u32> {
    let code = ch as u32;
    if (0x20..=0x7E).contains(&code) || (0xA0..=0xFF).contains(&code) {
        Some(code)
    } else if code >= 0x100 {
        Some(0x0100_0000 | code)
    } else {
        None
    }
}

pub(crate) fn encode_rfb_key_event(down: bool, keysym: u32) -> [u8; 8] {
    let ks = keysym.to_be_bytes();
    [4, u8::from(down), 0, 0, ks[0], ks[1], ks[2], ks[3]]
}

async fn send_key_tap(stream: &mut TcpStream, keysym: u32) -> Result<(), String> {
    let down = encode_rfb_key_event(true, keysym);
    let up = encode_rfb_key_event(false, keysym);
    write_all_timeout(stream, &down, Duration::from_secs(2)).await?;
    write_all_timeout(stream, &up, Duration::from_secs(2)).await?;
    Ok(())
}

async fn read_rfb_string(stream: &mut TcpStream) -> Result<String, String> {
    let mut len_buf = [0u8; 4];
    read_exact_timeout(stream, &mut len_buf, Duration::from_secs(2)).await?;
    let len = (u32::from_be_bytes(len_buf) as usize).min(512);
    let mut msg = vec![0u8; len];
    if len > 0 {
        read_exact_timeout(stream, &mut msg, Duration::from_secs(2)).await?;
    }
    Ok(String::from_utf8_lossy(&msg).trim().to_string())
}

async fn read_exact_timeout(
    stream: &mut TcpStream,
    buf: &mut [u8],
    timeout: Duration,
) -> Result<(), String> {
    tokio::time::timeout(timeout, stream.read_exact(buf))
        .await
        .map_err(|_| "unlock_protocol_error: RFB read timed out".to_string())?
        .map_err(|e| format!("unlock_protocol_error: RFB read failed ({e})"))?;
    Ok(())
}

async fn write_all_timeout(
    stream: &mut TcpStream,
    buf: &[u8],
    timeout: Duration,
) -> Result<(), String> {
    tokio::time::timeout(timeout, stream.write_all(buf))
        .await
        .map_err(|_| "unlock_protocol_error: RFB write timed out".to_string())?
        .map_err(|e| format!("unlock_protocol_error: RFB write failed ({e})"))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Zero-dependency big-endian unsigned modular exponentiation for ARD DH
// ---------------------------------------------------------------------------

/// Little-endian 32-bit limbs big unsigned integer, used strictly for 128..4096-bit ARD DH.
#[derive(Clone, PartialEq, Eq)]
struct BigUint {
    /// Little-endian base-2^32 limbs, trimmed so the top limb is non-zero (empty == 0).
    limbs: Vec<u32>,
}

impl BigUint {
    fn zero() -> Self {
        Self { limbs: Vec::new() }
    }

    fn one() -> Self {
        Self { limbs: vec![1] }
    }

    fn trim(&mut self) {
        while self.limbs.last() == Some(&0) {
            self.limbs.pop();
        }
    }

    fn is_zero(&self) -> bool {
        self.limbs.is_empty()
    }

    fn from_be_bytes(bytes: &[u8]) -> Self {
        let mut limbs = Vec::with_capacity(bytes.len().div_ceil(4));
        for chunk in bytes.rchunks(4) {
            let mut v = 0u32;
            for &b in chunk {
                v = (v << 8) | u32::from(b);
            }
            limbs.push(v);
        }
        let mut out = Self { limbs };
        out.trim();
        out
    }

    fn to_be_bytes(&self) -> Vec<u8> {
        if self.is_zero() {
            return vec![0];
        }
        let mut out = Vec::with_capacity(self.limbs.len() * 4);
        for &limb in self.limbs.iter().rev() {
            out.extend_from_slice(&limb.to_be_bytes());
        }
        let first_nz = out.iter().position(|&b| b != 0).unwrap_or(out.len() - 1);
        out[first_nz..].to_vec()
    }

    fn bit_len(&self) -> usize {
        match self.limbs.last() {
            None => 0,
            Some(&top) => (self.limbs.len() - 1) * 32 + (32 - top.leading_zeros() as usize),
        }
    }

    fn bit(&self, idx: usize) -> bool {
        let limb_idx = idx / 32;
        if limb_idx >= self.limbs.len() {
            return false;
        }
        ((self.limbs[limb_idx] >> (idx % 32)) & 1) != 0
    }

    fn cmp_val(&self, other: &Self) -> std::cmp::Ordering {
        if self.limbs.len() != other.limbs.len() {
            return self.limbs.len().cmp(&other.limbs.len());
        }
        for (&a, &b) in self.limbs.iter().rev().zip(other.limbs.iter().rev()) {
            if a != b {
                return a.cmp(&b);
            }
        }
        std::cmp::Ordering::Equal
    }

    fn shl1_with_bit(&mut self, low_bit: bool) {
        let mut carry = u32::from(low_bit);
        for limb in &mut self.limbs {
            let next_carry = *limb >> 31;
            *limb = (*limb << 1) | carry;
            carry = next_carry;
        }
        if carry != 0 {
            self.limbs.push(carry);
        }
    }

    fn sub_assign(&mut self, rhs: &Self) {
        let mut borrow = 0u64;
        for i in 0..self.limbs.len() {
            let a = u64::from(self.limbs[i]);
            let b = u64::from(*rhs.limbs.get(i).unwrap_or(&0)) + borrow;
            if a >= b {
                self.limbs[i] = (a - b) as u32;
                borrow = 0;
            } else {
                self.limbs[i] = ((1u64 << 32) + a - b) as u32;
                borrow = 1;
            }
        }
        self.trim();
    }

    fn mul(&self, rhs: &Self) -> Self {
        if self.is_zero() || rhs.is_zero() {
            return Self::zero();
        }
        let mut out = vec![0u32; self.limbs.len() + rhs.limbs.len()];
        for (i, &a) in self.limbs.iter().enumerate() {
            let mut carry = 0u64;
            for (j, &b) in rhs.limbs.iter().enumerate() {
                let prod = u64::from(a) * u64::from(b) + u64::from(out[i + j]) + carry;
                out[i + j] = prod as u32;
                carry = prod >> 32;
            }
            out[i + rhs.limbs.len()] = carry as u32;
        }
        let mut res = Self { limbs: out };
        res.trim();
        res
    }

    fn rem(&self, modulus: &Self) -> Self {
        if modulus.is_zero() || self.cmp_val(modulus) == std::cmp::Ordering::Less {
            return self.clone();
        }
        let mut rem = Self::zero();
        for bit_idx in (0..self.bit_len()).rev() {
            rem.shl1_with_bit(self.bit(bit_idx));
            if rem.cmp_val(modulus) != std::cmp::Ordering::Less {
                rem.sub_assign(modulus);
            }
        }
        rem
    }
}

pub(crate) fn mod_pow_be(base: &[u8], exp: &[u8], modulus: &[u8]) -> Vec<u8> {
    let m = BigUint::from_be_bytes(modulus);
    if m.is_zero() || m == BigUint::one() {
        return vec![0];
    }
    let mut b = BigUint::from_be_bytes(base).rem(&m);
    let e = BigUint::from_be_bytes(exp);
    let mut result = BigUint::one();
    for bit_idx in 0..e.bit_len() {
        if e.bit(bit_idx) {
            result = result.mul(&b).rem(&m);
        }
        b = b.mul(&b).rem(&m);
    }
    result.to_be_bytes()
}

fn pad_be(bytes: Vec<u8>, target_len: usize) -> Vec<u8> {
    if bytes.len() >= target_len {
        return bytes[bytes.len() - target_len..].to_vec();
    }
    let mut out = vec![0u8; target_len - bytes.len()];
    out.extend_from_slice(&bytes);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes::cipher::BlockDecrypt;
    use tokio::net::TcpListener;

    #[test]
    fn mod_pow_matches_small_and_dh_symmetry() {
        // 5^117 mod 19 = 1
        assert_eq!(mod_pow_be(&[5], &[117], &[19]), vec![1]);
        // 2^10 mod 1000 = 24
        assert_eq!(mod_pow_be(&[2], &[10], &1000u16.to_be_bytes()), vec![24]);

        // 256-bit safe-prime DH symmetry test: (g^a)^b mod p == (g^b)^a mod p.
        let prime: [u8; 32] = [
            0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xC9, 0x0F, 0xDA, 0xA2, 0x21, 0x68,
            0xC2, 0x34, 0xC4, 0xC6, 0x62, 0x8B, 0x80, 0xDC, 0x1C, 0xD1, 0x29, 0x02, 0x4E, 0x08,
            0x8A, 0x67, 0xCC, 0x74,
        ];
        let a = [0x12u8; 32];
        let b = [0x37u8; 32];
        let pub_a = pad_be(mod_pow_be(&[0, 5], &a, &prime), 32);
        let pub_b = pad_be(mod_pow_be(&[0, 5], &b, &prime), 32);
        let (pub_a_check, secret_ab) = compute_ard_dh(5, &prime, &pub_b, &a);
        let (pub_b_check, secret_ba) = compute_ard_dh(5, &prime, &pub_a, &b);
        assert_eq!(pub_a_check, pub_a);
        assert_eq!(pub_b_check, pub_b);
        assert_eq!(secret_ab, secret_ba);
    }

    #[test]
    fn ard_credential_encryption_round_trips_username_and_password() {
        let secret = [0x42u8; 32];
        let mut encrypted = encrypt_ard_credentials(&secret, "alice", "P@ssw0rd!");
        let key = md5::compute(secret).0;
        let cipher = Aes128::new_from_slice(&key).unwrap();
        for chunk in encrypted.chunks_exact_mut(16) {
            cipher.decrypt_block(chunk.into());
        }
        let user_end = encrypted[..64].iter().position(|&b| b == 0).unwrap();
        let pass_end = encrypted[64..].iter().position(|&b| b == 0).unwrap();
        assert_eq!(&encrypted[..user_end], b"alice");
        assert_eq!(&encrypted[64..64 + pass_end], b"P@ssw0rd!");
    }

    #[tokio::test]
    async fn mock_ard_server_receives_valid_credentials_and_password_keystrokes() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let prime: [u8; 32] = [
            0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xC9, 0x0F, 0xDA, 0xA2, 0x21, 0x68,
            0xC2, 0x34, 0xC4, 0xC6, 0x62, 0x8B, 0x80, 0xDC, 0x1C, 0xD1, 0x29, 0x02, 0x4E, 0x08,
            0x8A, 0x67, 0xCC, 0x74,
        ];
        let server_priv = [0x29u8; 32];
        let server_pub = pad_be(mod_pow_be(&[0, 5], &server_priv, &prime), 32);

        let server_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            // 1. Version
            sock.write_all(b"RFB 003.889\n").await.unwrap();
            let mut client_ver = [0u8; 12];
            sock.read_exact(&mut client_ver).await.unwrap();
            assert_eq!(&client_ver, b"RFB 003.008\n");

            // 2. Security types: offer [30]
            sock.write_all(&[1u8, 30u8]).await.unwrap();
            let mut chosen = [0u8; 1];
            sock.read_exact(&mut chosen).await.unwrap();
            assert_eq!(chosen[0], 30);

            // 3. ARD DH challenge
            let mut chal = Vec::new();
            chal.extend_from_slice(&5u16.to_be_bytes());
            chal.extend_from_slice(&(prime.len() as u16).to_be_bytes());
            chal.extend_from_slice(&prime);
            chal.extend_from_slice(&server_pub);
            sock.write_all(&chal).await.unwrap();

            // 4. Read encrypted creds + client_pub
            let mut enc = [0u8; 128];
            let mut cpub = vec![0u8; prime.len()];
            sock.read_exact(&mut enc).await.unwrap();
            sock.read_exact(&mut cpub).await.unwrap();

            let shared = pad_be(mod_pow_be(&cpub, &server_priv, &prime), prime.len());
            let key = md5::compute(&shared).0;
            let cipher = Aes128::new_from_slice(&key).unwrap();
            for chunk in enc.chunks_exact_mut(16) {
                cipher.decrypt_block(chunk.into());
            }
            let ulen = enc[..64].iter().position(|&b| b == 0).unwrap();
            let plen = enc[64..].iter().position(|&b| b == 0).unwrap();
            assert_eq!(&enc[..ulen], b"liwenbo");
            assert_eq!(&enc[64..64 + plen], b"Ab1!");

            // 5. SecurityResult OK
            sock.write_all(&0u32.to_be_bytes()).await.unwrap();

            // 6. ClientInit + ServerInit
            let mut shared_flag = [0u8; 1];
            sock.read_exact(&mut shared_flag).await.unwrap();
            assert_eq!(shared_flag[0], 1);
            let mut init = [0u8; 24];
            init[0..2].copy_from_slice(&1920u16.to_be_bytes());
            init[2..4].copy_from_slice(&1080u16.to_be_bytes());
            sock.write_all(&init).await.unwrap();

            // 7. Read KeyEvents (Shift + 'A','b','1','!' + Return = 6 keys * 2 down/up = 12 events)
            let mut pressed = Vec::new();
            for _ in 0..12 {
                let mut ev = [0u8; 8];
                sock.read_exact(&mut ev).await.unwrap();
                assert_eq!(ev[0], 4);
                if ev[1] == 1 {
                    pressed.push(u32::from_be_bytes([ev[4], ev[5], ev[6], ev[7]]));
                }
            }
            pressed
        });

        unlock_via_ard_addr(Ipv4Addr::LOCALHOST, port, "liwenbo", "Ab1!")
            .await
            .unwrap();
        let pressed = server_task.await.unwrap();
        assert_eq!(
            pressed,
            vec![
                KEYSYM_SHIFT_L,
                b'A' as u32,
                b'b' as u32,
                b'1' as u32,
                b'!' as u32,
                KEYSYM_RETURN
            ]
        );
    }
}
