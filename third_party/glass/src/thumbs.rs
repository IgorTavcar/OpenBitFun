use crate::lossless::RawFrame;

/// The size `w`×`h` scaled down (never up) to fit `max`, at least 1×1.
pub fn fit(w: usize, h: usize, [mw, mh]: [u32; 2]) -> (usize, usize) {
    let scale = (mw as f64 / w as f64).min(mh as f64 / h as f64).min(1.0);
    (((w as f64 * scale).round() as usize).max(1), ((h as f64 * scale).round() as usize).max(1))
}

/// Scales a 4-byte-per-pixel picture (BGRx, or RGBx when `rgb`) down to fit `max`, averaging
/// each block of source pixels. Returns BGRA.
pub fn downscale(data: &[u8], w: usize, h: usize, stride: usize, rgb: bool, max: [u32; 2]) -> Option<RawFrame> {
    if w == 0 || h == 0 || stride < w * 4 || data.len() < stride * (h - 1) + w * 4 {
        return None;
    }
    let (tw, th) = fit(w, h, max);
    let mut bgra = Vec::with_capacity(tw * th * 4);
    for ty in 0..th {
        let (y0, y1) = (ty * h / th, ((ty + 1) * h / th).max(ty * h / th + 1));
        for tx in 0..tw {
            let (x0, x1) = (tx * w / tw, ((tx + 1) * w / tw).max(tx * w / tw + 1));
            let mut sum = [0u32; 3];
            for y in y0..y1 {
                let row = &data[y * stride..];
                for x in x0..x1 {
                    let p = &row[x * 4..x * 4 + 3];
                    for c in 0..3 {
                        sum[c] += p[c] as u32;
                    }
                }
            }
            let n = ((y1 - y0) * (x1 - x0)) as u32;
            let [a, b, c] = sum.map(|s| (s / n) as u8);
            bgra.extend_from_slice(&if rgb { [c, b, a, 255] } else { [a, b, c, 255] });
        }
    }
    Some(RawFrame { width: tw, height: th, bgra, capture_us: 0 })
}
