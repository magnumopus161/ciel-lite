/// One local read requested by the main window's opt-in session.
#[tauri::command]
pub async fn recall_read(
    window: tauri::WebviewWindow,
    capture_guard: tauri::State<'_, crate::screen::CaptureGuard>,
) -> Result<String, String> {
    if window.label() != "main" {
        return Err("Recall is available in the main window only.".into());
    }
    let _lease = capture_guard.acquire(&window)?;
    let result = tauri::async_runtime::spawn_blocking(|| {
        std::thread::sleep(std::time::Duration::from_millis(60));
        read_screens()
    })
    .await;
    drop(_lease);
    result.map_err(|_| "Screen reader stopped.".to_string())?
}

#[cfg(not(windows))]
fn read_screens() -> Result<String, String> {
    Err("Recall requires Windows OCR.".into())
}

#[cfg(windows)]
fn read_screens() -> Result<String, String> {
    use windows::{
        Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap},
        Media::Ocr::OcrEngine,
        Security::Cryptography::CryptographicBuffer,
    };

    let failed = |_| "Windows OCR could not read the screen.".to_string();
    let engine = OcrEngine::TryCreateFromUserProfileLanguages()
        .map_err(|_| "Install OCR for a Windows preferred language to use Recall.")?;
    let max = OcrEngine::MaxImageDimension().map_err(failed)?;
    let monitors = xcap::Monitor::all().map_err(|_| "Cannot list screens.")?;
    let mut lines = Vec::new();
    for monitor in monitors {
        let mut pixels = monitor
            .capture_image()
            .map_err(|_| "Cannot capture screen.")?;
        if pixels.width().max(pixels.height()) > max {
            pixels = image::DynamicImage::ImageRgba8(pixels)
                .thumbnail(max, max)
                .into_rgba8();
        }
        for pixel in pixels.pixels_mut() {
            pixel.0.swap(0, 2);
            pixel.0[3] = 255;
        }
        let buffer = CryptographicBuffer::CreateFromByteArray(pixels.as_raw()).map_err(failed)?;
        let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
            &buffer,
            BitmapPixelFormat::Bgra8,
            pixels.width() as i32,
            pixels.height() as i32,
        )
        .map_err(failed)?;
        let result = engine
            .RecognizeAsync(&bitmap)
            .map_err(failed)?
            .join()
            .map_err(failed)?;
        lines.push(result.Text().map_err(failed)?.to_string());
    }
    Ok(lines.join("\n"))
}
