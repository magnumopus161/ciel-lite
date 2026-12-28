use base64::{engine::general_purpose::STANDARD, Engine};
use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer};
use image::{DynamicImage, RgbaImage};
use jpeg_encoder::{ColorType, Encoder};
use xcap::Monitor;

const MAX_SIDE: u32 = 1280;
const JPEG_QUALITY: u8 = 75;

/// Refcounted screen-capture protection so overlapping chat screenshots and Recall OCR keep Ciel hidden.
#[derive(Default)]
pub struct CaptureGuard(std::sync::Mutex<usize>);

pub struct CaptureLease<'a> {
    guard: &'a CaptureGuard,
    window: tauri::WebviewWindow,
}

fn begin_capture(count: &mut usize) -> bool {
    let enable = *count == 0;
    *count += 1;
    enable
}

fn end_capture(count: &mut usize) -> bool {
    *count = count.saturating_sub(1);
    *count == 0
}

impl CaptureGuard {
    pub fn acquire(&self, window: &tauri::WebviewWindow) -> Result<CaptureLease<'_>, String> {
        let mut count = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if *count == 0 {
            window.set_content_protected(true).map_err(|e| e.to_string())?;
        }
        begin_capture(&mut count);
        Ok(CaptureLease { guard: self, window: window.clone() })
    }
}

impl Drop for CaptureLease<'_> {
    fn drop(&mut self) {
        let mut count = self.guard.0.lock().unwrap_or_else(|e| e.into_inner());
        if end_capture(&mut count) {
            let _ = self.window.set_content_protected(false);
        }
    }
}

/// One JPEG data URL per monitor. Nothing is written to disk.
pub fn capture_all() -> Result<Vec<String>, String> {
    let monitors = Monitor::all().map_err(|e| format!("cannot list the screens: {e}"))?;
    monitors
        .iter()
        .map(|monitor| {
            let shot = monitor
                .capture_image()
                .map_err(|e| format!("cannot capture the screen: {e}"))?;
            to_data_url(shot)
        })
        .collect()
}

fn to_data_url(shot: RgbaImage) -> Result<String, String> {
    let failed = |e: &dyn std::fmt::Display| format!("cannot compress the image: {e}");
    let image = if shot.width().max(shot.height()) > MAX_SIDE {
        let scale = f64::from(MAX_SIDE) / f64::from(shot.width().max(shot.height()));
        let side = |length: u32| ((f64::from(length) * scale).round() as u32).max(1);
        let source = DynamicImage::ImageRgba8(shot);
        let mut small = DynamicImage::new_rgba8(side(source.width()), side(source.height()));
        // Alpha is opaque in a screenshot, so skip the premultiply pass.
        let options = ResizeOptions::new()
            .resize_alg(ResizeAlg::Convolution(FilterType::Bilinear))
            .use_alpha(false);
        Resizer::new().resize(&source, &mut small, &options).map_err(|e| failed(&e))?;
        small.into_rgba8()
    } else {
        shot
    };
    let mut jpeg = Vec::new();
    Encoder::new(&mut jpeg, JPEG_QUALITY)
        .encode(image.as_raw(), image.width() as u16, image.height() as u16, ColorType::Rgba)
        .map_err(|e| failed(&e))?;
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

    #[test]
    fn capture_guard_refcounts_protection() {
        let mut count = 0;
        assert!(begin_capture(&mut count));
        assert!(!begin_capture(&mut count));
        assert!(!end_capture(&mut count));
        assert!(end_capture(&mut count));
    }
}
