#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod book_ask;
mod book_parse;
mod books;
mod desktop;
mod events;
mod hearing;
mod llm;
mod memory;
mod mood;
mod observe;
mod screen;
mod secret;
mod tools;
mod voice;
mod window;

use std::{fs, path::PathBuf};

use llm::{Config, Message};
use tauri::{ipc::Channel, AppHandle, Manager, State, WebviewWindow};

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("config.json"))
}

/// config.json as written, with the key still encrypted.
fn stored_config(app: &AppHandle) -> Result<Config, String> {
    match fs::read_to_string(config_path(app)?) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("config.json hỏng: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
        Err(e) => Err(e.to_string()),
    }
}

/// The settings with a usable key, for Rust only.
fn load_config(app: &AppHandle) -> Result<Config, String> {
    let mut config = stored_config(app)?;
    config.api_key = secret::reveal(&config.api_key)?;
    Ok(config)
}

/// What the WebView sees: whether there is a key, never the key.
#[tauri::command]
fn get_config(app: AppHandle) -> Result<serde_json::Value, String> {
    let mut config = stored_config(&app)?;
    let has_key = !std::mem::take(&mut config.api_key).is_empty();
    let mut view = serde_json::to_value(config).map_err(|e| e.to_string())?;
    view["api_key_set"] = has_key.into();
    Ok(view)
}

#[tauri::command]
fn set_config(app: AppHandle, mut config: Config, clear: Vec<String>) -> Result<(), String> {
    let old = stored_config(&app)?;
    let clear = clear.iter().any(|name| name == "api_key");
    config.api_key = secret::update(&config.api_key, &old.api_key, clear, &old.base_url, &config.base_url)?;
    secret::write_json(&config_path(&app)?, &config)
}

/// The STT and chat addresses, so the window can say where heard audio and titles go.
#[tauri::command]
fn senses_targets(app: AppHandle) -> Result<(String, String), String> {
    let stt = voice::get_voice_config(app.clone())?["stt_url"].as_str().unwrap_or_default().to_string();
    Ok((stt, stored_config(&app)?.base_url))
}

#[tauri::command]
async fn chat(
    app: AppHandle,
    window: WebviewWindow,
    mut messages: Vec<Message>,
    see_screen: bool,
    use_tools: bool,
    // Sent by screen observation, not typed: keep it out of memory and give it no tools.
    automatic: bool,
    gate: State<'_, tools::Gate>,
    on_tool: Channel<tools::Request>,
    on_token: Channel<String>,
) -> Result<String, String> {
    let config = load_config(&app)?;
    let images = if see_screen {
        // Keep our own window out of the capture.
        window.set_content_protected(true).map_err(|e| e.to_string())?;
        let shots = tauri::async_runtime::spawn_blocking(|| {
            std::thread::sleep(std::time::Duration::from_millis(60));
            screen::capture_all()
        })
        .await;
        window.set_content_protected(false).map_err(|e| e.to_string())?;
        shots.map_err(|e| e.to_string())??
    } else {
        Vec::new()
    };
    let turn = (!automatic).then(|| memory::recall(&app, &mut messages));
    let reply = tools::converse(
        &config,
        &messages,
        &images,
        use_tools && !automatic,
        &gate,
        |request| {
            let _ = on_tool.send(request);
        },
        tools::open_in_browser,
        |token| {
            let _ = on_token.send(token.to_string());
        },
    )
    .await?;
    if let Some(turn) = turn {
        memory::remember(&app, turn, &mood::strip(&reply), &config);
    }
    Ok(reply)
}

fn main() {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() == Some(book_parse::PDF_ARG) {
        std::process::exit(book_parse::extract_pdf(&args.next().unwrap_or_default()));
    }
    tauri::Builder::default()
        .manage(books::Library::default())
        .manage(book_ask::Asking::default())
        .on_window_event(books::window_event)
        .manage(tools::Gate::default())
        .manage(memory::State::default())
        .setup(|app| {
            window::start(app);
            observe::start(app);
            // A failure leaves the old file as it was, and it still works.
            if let Ok(path) = config_path(app.handle()) {
                let _ = secret::migrate(&path, &["api_key"]);
                let _ = secret::migrate(&path.with_file_name("voice.json"), &["tts_key", "stt_key"]);
            }
            desktop::start(app)?;
            events::start(app);
            hearing::start(app);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_config,
            set_config,
            chat,
            tools::resolve_tool,
            voice::get_voice_config,
            voice::set_voice_config,
            voice::speak,
            voice::transcribe,
            memory::memory_history,
            memory::memory_list,
            memory::memory_delete,
            memory::memory_delete_summary,
            memory::memory_clear,
            window::set_layout,
            window::set_perch,
            observe::set_observe,
            hearing::set_hearing,
            events::set_desktop_events,
            senses_targets,
            books::open_reader,
            books::book_import,
            books::book_list,
            books::book_open,
            books::book_chapter,
            books::book_position,
            books::book_delete,
            book_ask::book_ask,
            book_ask::book_warm,
            book_ask::book_model,
            book_ask::book_prepare,
            book_ask::book_remember
        ])
        .run(tauri::generate_context!())
        .expect("không khởi động được ứng dụng");
}
