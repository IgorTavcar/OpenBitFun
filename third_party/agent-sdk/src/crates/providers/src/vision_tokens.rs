//! Geometry-based estimates and resizing for inline vision inputs.

use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::codecs::{gif::GifDecoder, jpeg::JpegEncoder, png::PngDecoder, webp::WebPDecoder};
use image::{
    imageops::FilterType, AnimationDecoder, DynamicImage, GenericImageView, ImageDecoder,
    ImageFormat, ImageReader, Limits,
};
use obf_agent_core::types::tool_image_attachment::{MAX_IMAGE_BASE64_BYTES, MAX_IMAGE_EDGE};
use std::io::Cursor;

pub use obf_agent_core::types::token_estimate::{
    estimate_image_tokens, inline_image_dimensions, UNKNOWN_IMAGE_DIMENSIONS,
};

pub(crate) struct ResizedInlineImage {
    pub mime_type: String,
    pub data_base64: String,
}

/// Avoid silently substituting one animation frame for an entire visual input.
fn decode_still(
    bytes: &[u8],
    format: ImageFormat,
) -> Result<(DynamicImage, image::metadata::Orientation)> {
    let input = Cursor::new(bytes);
    let mut decoder: Box<dyn ImageDecoder + '_> = match format {
        ImageFormat::Png => {
            let png = PngDecoder::with_limits(input, Limits::default())?;
            ensure!(
                !png.is_apng()?,
                "Cannot resize an animated PNG as a still image"
            );
            Box::new(png)
        }
        ImageFormat::WebP => {
            let webp = WebPDecoder::new(input)?;
            ensure!(
                !webp.has_animation(),
                "Cannot resize an animated WebP as a still image"
            );
            Box::new(webp)
        }
        ImageFormat::Gif => {
            let mut gif = GifDecoder::new(input)?;
            gif.set_limits(Limits::default())?;
            let mut frames = gif.into_frames();
            let first = frames.next().context("GIF has no frames")??;
            ensure!(
                frames.next().transpose()?.is_none(),
                "Cannot resize an animated GIF as a still image"
            );
            return Ok((
                first.into_buffer().into(),
                image::metadata::Orientation::NoTransforms,
            ));
        }
        ImageFormat::Jpeg | ImageFormat::Bmp => {
            Box::new(ImageReader::with_format(input, format).into_decoder()?)
        }
        _ => anyhow::bail!("Unsupported inline image format {format:?}"),
    };
    let orientation = decoder.orientation()?;
    let mut limits = Limits::default();
    limits.reserve(decoder.total_bytes())?;
    decoder.set_limits(limits)?;
    Ok((DynamicImage::from_decoder(decoder)?, orientation))
}

/// Coordinate-bound observations keep the pixel grid used by the input tool.
pub(crate) fn normalize_inline(
    mime: &str,
    data: &str,
    resizable: bool,
) -> Result<Option<ResizedInlineImage>> {
    let dimensions = inline_image_dimensions(mime, data);
    let fits = data.len() <= MAX_IMAGE_BASE64_BYTES
        && dimensions.is_none_or(|(w, h)| !resizable || w.max(h) <= MAX_IMAGE_EDGE);
    let optimize_png = mime == "image/png"
        && data.len() > 384 * 1024
        && dimensions.is_some_and(|(w, h)| u64::from(w) * u64::from(h) > 256 * 256);
    if fits && !optimize_png {
        return Ok(None);
    }
    let format = ImageFormat::from_mime_type(mime).context("Unsupported inline image format")?;
    let decoded = STANDARD.decode(data)?;
    let (mut source, orientation) = match decode_still(&decoded, format) {
        Ok(decoded) => decoded,
        // An already admissible animation can be replayed intact.
        Err(_) if fits => return Ok(None),
        Err(error) => return Err(error),
    };
    if resizable {
        source.apply_orientation(orientation);
        if source.width().max(source.height()) > MAX_IMAGE_EDGE {
            source = source.resize(MAX_IMAGE_EDGE, MAX_IMAGE_EDGE, FilterType::Lanczos3);
        }
    }
    let transparent = source.color().has_alpha() && source.pixels().any(|(_, _, p)| p[3] != 255);
    if fits && transparent {
        return Ok(None);
    }
    loop {
        if transparent || (!fits && source.width() as u64 * source.height() as u64 <= 256 * 256) {
            let mut png = Cursor::new(Vec::new());
            source.write_to(&mut png, ImageFormat::Png)?;
            if png.get_ref().len().div_ceil(3) * 4 <= MAX_IMAGE_BASE64_BYTES {
                return Ok(Some(ResizedInlineImage {
                    mime_type: "image/png".into(),
                    data_base64: STANDARD.encode(png.into_inner()),
                }));
            }
        }
        if !transparent {
            for quality in [80, 70, 55, 40] {
                let mut jpeg = Vec::new();
                JpegEncoder::new_with_quality(&mut jpeg, quality).encode_image(&source)?;
                let encoded_len = jpeg.len().div_ceil(3) * 4;
                if fits && encoded_len >= data.len() {
                    return Ok(None);
                }
                if encoded_len <= MAX_IMAGE_BASE64_BYTES {
                    return Ok(Some(ResizedInlineImage {
                        mime_type: "image/jpeg".into(),
                        data_base64: STANDARD.encode(jpeg),
                    }));
                }
            }
        }
        ensure!(resizable, "Coordinate-bound image exceeds the 5 MiB encoded image limit. Capture a smaller region.");
        let (w, h) = source.dimensions();
        source = source.resize_exact((w * 3 / 4).max(1), (h * 3 / 4).max(1), FilterType::Lanczos3);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32, padded_bytes: usize) -> String {
        let mut encoded = Cursor::new(Vec::new());
        DynamicImage::new_rgba8(width, height)
            .write_to(&mut encoded, ImageFormat::Png)
            .unwrap();
        let mut bytes = encoded.into_inner();
        bytes.resize(bytes.len().max(padded_bytes), 0);
        STANDARD.encode(bytes)
    }

    #[test]
    fn normalized_image_preserves_aspect_ratio_and_interactive_coordinate_grids() {
        let image = png(2500, 100, 0);
        let preview = normalize_inline("image/png", &image, true)
            .unwrap()
            .unwrap();
        assert_eq!(
            inline_image_dimensions(&preview.mime_type, &preview.data_base64),
            Some((2000, 80))
        );
        assert_eq!(preview.mime_type, "image/png");
        assert!(normalize_inline("image/png", &image, false)
            .unwrap()
            .is_none());
    }

    #[test]
    fn oversized_encoded_payload_is_reduced_even_when_dimensions_fit() {
        let image = png(32, 16, MAX_IMAGE_BASE64_BYTES / 4 * 3 + 1);
        assert!(image.len() > MAX_IMAGE_BASE64_BYTES);
        let preview = normalize_inline("image/png", &image, true)
            .unwrap()
            .unwrap();
        assert!(preview.data_base64.len() <= MAX_IMAGE_BASE64_BYTES);
        assert_eq!(
            inline_image_dimensions(&preview.mime_type, &preview.data_base64),
            Some((32, 16))
        );
    }
}
