//! Bounded transport copies of static user images after a size rejection.
use super::{MAX_BYTES, MAX_EDGE, dimensions};
use image::{
    DynamicImage, ImageDecoder, ImageFormat, Limits,
    codecs::{
        jpeg::{JpegDecoder, JpegEncoder},
        png::PngDecoder,
        webp::WebPDecoder,
    },
};
use std::io::Cursor;

fn limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_EDGE);
    limits.max_image_height = Some(MAX_EDGE);
    limits.max_alloc = Some(64 * 1024 * 1024);
    limits
}

fn decode(mut decoder: impl ImageDecoder) -> Option<DynamicImage> {
    let (w, h) = decoder.dimensions();
    dimensions(w, h).ok()?;
    if decoder.total_bytes() > 64 * 1024 * 1024 {
        return None;
    }
    decoder.set_limits(limits()).ok()?;
    let orientation = decoder.orientation().ok()?;
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    Some(image)
}

/// Keep the entire frame, including transparency. Animated and unknown formats
/// are ineligible: silently selecting one frame would change the user's input.
pub fn smaller_static_copy(
    bytes: &[u8],
    mime: &str,
    target_bytes: usize,
) -> Option<(&'static str, Vec<u8>)> {
    if bytes.len() > MAX_BYTES || bytes.is_empty() || target_bytes == 0 {
        return None;
    }
    let format = image::guess_format(bytes).ok()?;
    if format.to_mime_type() != mime {
        return None;
    }
    let input = Cursor::new(bytes);
    let mut image = match format {
        ImageFormat::Png => {
            let decoder = PngDecoder::with_limits(input, limits()).ok()?;
            if decoder.is_apng().ok()? {
                return None;
            }
            decode(decoder)?
        }
        ImageFormat::Jpeg => decode(JpegDecoder::new(input).ok()?)?,
        ImageFormat::WebP => {
            let decoder = WebPDecoder::new(input).ok()?;
            if decoder.has_animation() {
                return None;
            }
            decode(decoder)?
        }
        _ => return None,
    };
    let transparent = image.has_alpha()
        && image
            .as_rgba8()
            .is_none_or(|rgba| rgba.pixels().any(|pixel| pixel.0[3] != 255));
    let edge = image.width().max(image.height());
    let target = target_bytes.min(bytes.len() * 3 / 4);
    let mut width_limit = edge.min(1568);
    for quality in [88, 78, 68] {
        if image.width().max(image.height()) > width_limit {
            image = image.thumbnail(width_limit, width_limit);
        }
        let mut output = Vec::new();
        let mime = if transparent {
            image
                .write_to(&mut Cursor::new(&mut output), ImageFormat::Png)
                .ok()?;
            "image/png"
        } else {
            let rgb = image.to_rgb8();
            JpegEncoder::new_with_quality(&mut output, quality)
                .encode_image(&rgb)
                .ok()?;
            "image/jpeg"
        };
        if output.len() <= target {
            return Some((mime, output));
        }
        let scale = ((target as f64 / output.len() as f64).sqrt() * 0.91).min(0.85);
        let next = ((f64::from(width_limit) * scale) as u32).max(640);
        if next >= width_limit && transparent {
            break;
        }
        width_limit = next.min(width_limit);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    fn encode(image: &DynamicImage, format: ImageFormat) -> Vec<u8> {
        let mut output = Cursor::new(Vec::new());
        image.write_to(&mut output, format).unwrap();
        output.into_inner()
    }

    #[test]
    fn transport_copy_preserves_alpha_and_aspect_ratio() {
        let original = DynamicImage::ImageRgba8(image::RgbaImage::from_fn(3200, 400, |x, y| {
            image::Rgba([
                x as u8,
                y as u8,
                (x * y) as u8,
                if x < 1600 { 0 } else { 255 },
            ])
        }));
        let bytes = encode(&original, ImageFormat::Png);
        let (mime, data) = smaller_static_copy(&bytes, "image/png", 512 * 1024).unwrap();
        assert_eq!(mime, "image/png");
        assert!(data.len() < bytes.len());
        let decoded = image::load_from_memory(&data).unwrap().into_rgba8();
        assert!(decoded.width().abs_diff(decoded.height() * 8) <= 4);
        assert_eq!(decoded.get_pixel(0, 0).0[3], 0);
        assert_eq!(decoded.get_pixel(decoded.width() - 1, 0).0[3], 255);
    }

    #[test]
    fn transport_copy_declines_unusable_or_incompatible_sources() {
        let img = DynamicImage::new_rgb8(32, 32);
        let png = encode(&img, ImageFormat::Png);
        assert!(smaller_static_copy(&png, "image/png", 2048).is_none());
        assert!(smaller_static_copy(&png, "image/jpeg", 2048).is_none());
        assert!(smaller_static_copy(&png[..12], "image/png", 2048).is_none());
        assert!(smaller_static_copy(&encode(&img, ImageFormat::Gif), "image/gif", 2048).is_none());
    }
}
