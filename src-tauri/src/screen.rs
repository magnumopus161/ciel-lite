use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, DynamicImage, RgbaImage};
use xcap::Monitor;

const MAX_SIDE: u32 = 1280;
const JPEG_QUALITY: u8 = 75;

/// One JPEG data URL per monitor. Nothing is written to disk.
pub fn capture_all() -> Result<Vec<String>, String> {
    let monitors = Monitor::all().map_err(|e| format!("không liệt kê được màn hình: {e}"))?;
    monitors
        .iter()
        .map(|monitor| {
            let shot = monitor
                .capture_image()
                .map_err(|e| format!("không chụp được màn hình: {e}"))?;
            to_data_url(shot)
        })
        .collect()
}

fn to_data_url(shot: RgbaImage) -> Result<String, String> {
    let mut image = DynamicImage::ImageRgba8(shot);
    if image.width().max(image.height()) > MAX_SIDE {
        image = image.resize(MAX_SIDE, MAX_SIDE, FilterType::Triangle);
    }
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, JPEG_QUALITY)
        .encode_image(&image.to_rgb8())
        .map_err(|e| format!("không nén được ảnh: {e}"))?;
    Ok(format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_shots_are_downscaled_to_jpeg() {
        let url = to_data_url(RgbaImage::new(2560, 1440)).unwrap();
        let bytes = STANDARD.decode(url.strip_prefix("data:image/jpeg;base64,").unwrap()).unwrap();
        let image = image::load_from_memory(&bytes).unwrap();
        assert_eq!((image.width(), image.height()), (1280, 720));
    }
}
