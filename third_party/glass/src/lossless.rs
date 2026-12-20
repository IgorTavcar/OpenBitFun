/// A captured picture, 4 bytes per pixel (B, G, R, X), rows packed.
pub struct RawFrame {
    pub width: usize,
    pub height: usize,
    pub bgra: Vec<u8>,
    /// Host clock when it was captured (as video `capture_us`).
    pub capture_us: u64,
}

pub fn to_bgra(data: &[u8], width: usize, height: usize, stride: usize, rgb: bool) -> Option<Vec<u8>> {
    if stride < width * 4 || data.len() < stride * height.saturating_sub(1) + width * 4 {
        return None;
    }
    let mut out = Vec::with_capacity(width * height * 4);
    for row in data.chunks(stride).take(height) {
        for px in row[..width * 4].chunks_exact(4) {
            let (b, r) = if rgb { (px[2], px[0]) } else { (px[0], px[2]) };
            out.extend_from_slice(&[b, px[1], r, 255]);
        }
    }
    Some(out)
}
