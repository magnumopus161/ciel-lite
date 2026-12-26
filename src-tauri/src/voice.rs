//! Voice: settings, text-to-speech and speech-to-text over OpenAI-compatible endpoints.
//! Settings live in voice.json next to config.json.

use std::{fs, path::PathBuf, time::Duration};

use reqwest::{multipart, Client, RequestBuilder, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{ipc, AppHandle};

/// OpenAI's limit for one speech request.
const MAX_SPEECH_CHARS: usize = 4096;
/// OpenAI's limit for one upload; a minute of 16 kHz WAV is about 2 MB.
const MAX_AUDIO_BYTES: usize = 25 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct VoiceConfig {
    pub tts_enabled: bool,
    /// Empty means the WebView's speechSynthesis.
    pub tts_url: String,
    pub tts_model: String,
    pub tts_voice: String,
    pub tts_key: String,
    pub stt_enabled: bool,
    pub stt_url: String,
    pub stt_model: String,
    pub stt_key: String,
    /// Empty leaves the choice to the server.
    pub stt_language: String,
}

fn or<'a>(value: &'a str, fallback: &'a str) -> &'a str {
    if value.trim().is_empty() {
        fallback
    } else {
        value.trim()
    }
}

fn voice_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::config_path(app)?.with_file_name("voice.json"))
}

#[tauri::command]
pub fn get_voice_config(app: AppHandle) -> Result<VoiceConfig, String> {
    match fs::read_to_string(voice_path(&app)?) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("voice.json hỏng: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(VoiceConfig::default()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn set_voice_config(app: AppHandle, config: VoiceConfig) -> Result<(), String> {
    let path = voice_path(&app)?;
    let temp = path.with_extension("voice-tmp");
    let text = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    fs::write(&temp, text).map_err(|e| e.to_string())?;
    fs::rename(&temp, &path).map_err(|e| e.to_string())
}

fn client() -> Result<Client, String> {
    Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())
}

fn endpoint(base: &str, path: &str) -> String {
    format!("{}/{path}", base.trim().trim_end_matches('/'))
}

async fn send(mut request: RequestBuilder, key: &str, what: &str) -> Result<Response, String> {
    if !key.is_empty() {
        request = request.bearer_auth(key);
    }
    let response = request.send().await.map_err(|e| format!("không gọi được {what}: {e}"))?;
    if !response.status().is_success() {
        let status = response.status();
        let body: String = response.text().await.unwrap_or_default().chars().take(400).collect();
        return Err(format!("{what} trả {status}: {body}"));
    }
    Ok(response)
}

async fn synthesize(config: &VoiceConfig, text: &str) -> Result<Vec<u8>, String> {
    let input: String = text.chars().take(MAX_SPEECH_CHARS).collect();
    let body = json!({
        "model": or(&config.tts_model, "tts-1"),
        "voice": or(&config.tts_voice, "alloy"),
        "input": input,
        "response_format": "wav",
    });
    let request = client()?.post(endpoint(&config.tts_url, "audio/speech")).json(&body);
    let response = send(request, &config.tts_key, "TTS").await?;
    let audio = response.bytes().await.map_err(|e| format!("mất kết nối TTS: {e}"))?;
    Ok(audio.to_vec())
}

async fn recognize(config: &VoiceConfig, wav: Vec<u8>) -> Result<String, String> {
    if config.stt_url.trim().is_empty() {
        return Err("chưa cấu hình địa chỉ STT trong Cài đặt".into());
    }
    if wav.len() > MAX_AUDIO_BYTES {
        return Err("đoạn ghi âm quá dài".into());
    }
    let file = multipart::Part::bytes(wav)
        .file_name("speech.wav")
        .mime_str("audio/wav")
        .map_err(|e| e.to_string())?;
    let mut form = multipart::Form::new()
        .part("file", file)
        .text("model", or(&config.stt_model, "whisper-1").to_string())
        .text("response_format", "json");
    if !config.stt_language.trim().is_empty() {
        form = form.text("language", config.stt_language.trim().to_string());
    }
    let request = client()?.post(endpoint(&config.stt_url, "audio/transcriptions")).multipart(form);
    let response = send(request, &config.stt_key, "STT").await?;
    let reply: Value = response.json().await.map_err(|e| format!("STT trả dữ liệu lạ: {e}"))?;
    let text = reply["text"].as_str().ok_or_else(|| format!("STT không trả text: {reply}"))?;
    Ok(text.trim().to_string())
}

/// Audio for `text` from the configured endpoint; the WebView plays and lip-syncs it.
#[tauri::command]
pub async fn speak(app: AppHandle, text: String) -> Result<ipc::Response, String> {
    let config = get_voice_config(app)?;
    Ok(ipc::Response::new(synthesize(&config, &text).await?))
}

/// The raw IPC body is one WAV recording.
#[tauri::command]
pub async fn transcribe(app: AppHandle, request: ipc::Request<'_>) -> Result<String, String> {
    let ipc::InvokeBody::Raw(wav) = request.body() else {
        return Err("thiếu dữ liệu âm thanh".into());
    };
    let wav = wav.clone();
    let config = get_voice_config(app)?;
    if !config.stt_enabled {
        return Err("STT đang tắt".into());
    }
    recognize(&config, wav).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// One-shot HTTP server: returns its base URL and the request it received.
    fn serve(status: &str, reply: &'static [u8]) -> (String, std::thread::JoinHandle<Vec<u8>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/", listener.local_addr().unwrap());
        let head = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", reply.len());
        let handle = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let n = socket.read(&mut chunk).unwrap();
                request.extend_from_slice(&chunk[..n]);
                let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
                let headers = String::from_utf8_lossy(&request[..end]).to_lowercase();
                let length = headers
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length:"))
                    .map_or(0, |v| v.trim().parse::<usize>().unwrap());
                if n == 0 || request.len() >= end + 4 + length {
                    break;
                }
            }
            socket.write_all(head.as_bytes()).unwrap();
            socket.write_all(reply).unwrap();
            request
        });
        (url, handle)
    }

    #[test]
    fn voice_is_off_by_default_and_old_files_still_load() {
        let config: VoiceConfig = serde_json::from_str("{}").unwrap();
        assert!(!config.tts_enabled && !config.stt_enabled);
        assert!(config.tts_url.is_empty() && config.stt_url.is_empty());
    }

    #[test]
    fn synthesize_posts_the_text_and_returns_the_audio() {
        let (url, server) = serve("200 OK", b"RIFFaudio");
        let config = VoiceConfig { tts_url: url, tts_key: "k".into(), ..Default::default() };
        let audio = tauri::async_runtime::block_on(synthesize(&config, "xin chào")).unwrap();
        assert_eq!(audio, b"RIFFaudio");
        let request = String::from_utf8(server.join().unwrap()).unwrap();
        assert!(request.starts_with("POST /v1/audio/speech "), "{request}");
        assert!(request.to_lowercase().contains("authorization: bearer k"));
        let body: serde_json::Value = serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "model": "tts-1", "voice": "alloy", "input": "xin chào", "response_format": "wav" })
        );
    }

    #[test]
    fn transcribe_uploads_the_wav_and_returns_the_text() {
        let (url, server) = serve("200 OK", " {\"text\":\" chào bạn \"}".as_bytes());
        let config = VoiceConfig { stt_url: url, stt_language: "vi".into(), ..Default::default() };
        let text = tauri::async_runtime::block_on(recognize(&config, b"RIFFdata".to_vec())).unwrap();
        assert_eq!(text, "chào bạn");
        let request = String::from_utf8_lossy(&server.join().unwrap()).into_owned();
        assert!(request.starts_with("POST /v1/audio/transcriptions "), "{request}");
        for part in ["filename=\"speech.wav\"", "RIFFdata", "name=\"model\"\r\n\r\nwhisper-1", "name=\"language\"\r\n\r\nvi"] {
            assert!(request.contains(part), "missing {part}: {request}");
        }
        assert!(!request.to_lowercase().contains("authorization"));
    }

    #[test]
    fn transcribe_without_an_address_is_an_error() {
        let result = tauri::async_runtime::block_on(recognize(&VoiceConfig::default(), vec![1]));
        assert!(result.unwrap_err().contains("chưa cấu hình"));
    }

    #[test]
    fn server_errors_are_reported_with_status_and_body() {
        let (url, server) = serve("500 Internal Server Error", b"boom");
        let config = VoiceConfig { tts_url: url, ..Default::default() };
        let error = tauri::async_runtime::block_on(synthesize(&config, "a")).unwrap_err();
        assert!(error.contains("500") && error.contains("boom"), "{error}");
        server.join().unwrap();
    }
}
