//! OpenBitFun: the viewer selects one monitor per media process. Scale that
//! monitor before either hardware or software encoding, keeping desktop geometry
//! and input coordinates in the original display's coordinate system.
use std::sync::atomic::{AtomicU32, Ordering};

use fast_image_resize::{
    images::{CroppedImage, Image, ImageRef},
    FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer,
};

use crate::soft_encode::Frame;

static WIDTH: AtomicU32 = AtomicU32::new(0);

pub fn set_widths(widths: &[Option<u32>]) {
    WIDTH.store(widths.first().copied().flatten().unwrap_or(0), Ordering::Relaxed);
}

#[derive(Default)]
pub struct Scaler {
    resizer: Resizer,
    frame: Option<Frame>,
}

impl Scaler {
    pub fn scale<'a>(&'a mut self, src: &'a Frame) -> Option<&'a Frame> {
        self.fit(src, WIDTH.load(Ordering::Relaxed) as usize)
    }

    fn fit<'a>(&'a mut self, src: &'a Frame, width: usize) -> Option<&'a Frame> {
        if width == 0 || width >= src.width {
            return Some(src);
        }
        if src.stride % 4 != 0 || src.stride < src.width * 4 {
            return None;
        }
        let width = width.max(2) & !1;
        let height = ((width * src.height + src.width / 2) / src.width).max(2) & !1;
        let dest = self.frame.get_or_insert_with(|| Frame {
            width, height, format: src.format, stride: width * 4, data: Vec::new(),
        });
        (dest.width, dest.height, dest.stride, dest.format) = (width, height, width * 4, src.format);
        dest.data.resize(width * height * 4, 0);
        // DXGI RowPitch and PipeWire strides can be padded. The fourth byte
        // is unused (BGRx/RGBx), not a premultiplied alpha channel.
        let input = ImageRef::new((src.stride / 4) as u32, src.height as u32, &src.data, PixelType::U8x4).ok()?;
        // Cropping through the resize options still lets the convolution's
        // outer taps sample past the last visible column into pitch padding.
        let input = CroppedImage::new(&input, 0, 0, src.width as u32, src.height as u32).ok()?;
        let mut output = Image::from_slice_u8(width as u32, height as u32, &mut dest.data, PixelType::U8x4).ok()?;
        let options = ResizeOptions::new()
            .use_alpha(false)
            .resize_alg(ResizeAlg::Convolution(FilterType::Bilinear));
        let resizer = &mut self.resizer;
        crate::soft_encode::with_pixel_workers(|| resizer.resize(&input, &mut output, &options)).ok()?;
        Some(dest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::soft_encode::PixelFormat;

    #[test]
    fn scale_uses_pixels_not_stride_or_alpha() {
        let mut data = Vec::new();
        for _ in 0..8 {
            data.extend_from_slice(&[42, 14, 93, 0].repeat(12));
            data.extend([255; 16]);
        }
        let src = Frame { width: 12, height: 8, stride: 64, format: PixelFormat::Rgbx, data };
        let mut scaler = Scaler::default();
        let out = scaler.fit(&src, 7).unwrap();
        assert_eq!((out.width, out.height, out.stride), (6, 4, 24));
        assert!(out.data.chunks_exact(4).all(|p| p[..3] == [42, 14, 93]));
        assert!(std::ptr::eq(scaler.fit(&src, 12).unwrap(), &src));
        assert!(std::ptr::eq(scaler.fit(&src, 0).unwrap(), &src));
    }
}
