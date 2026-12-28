#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod book_ask;
mod book_parse;
mod books;
mod desktop;
mod events;
mod hearing;
mod live_chat;
mod llm;
mod mcp;
mod memory;
mod mood;
mod observe;
mod persona;
mod recall;
mod screen;
mod secret;
mod stop;
mod tools;
#[cfg(windows)]
mod computer;
mod translate;
mod voice;
mod window;

use std::{fs, path::PathBuf};

use llm::{Config, Message};
use tauri::{ipc::Channel, AppHandle, Emitter, Manager, State, WebviewWindow};

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("config.json"))
}

/// config.json as written, with the key still encrypted.
fn stored_config(app: &AppHandle) -> Result<Config, String> {
    match fs::read_to_string(config_path(app)?) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("config.json is broken: {e}")),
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

pub(crate) fn validate_base_url(raw: &str, allow_empty: bool) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return if allow_empty {
            Ok(String::new())
        } else {
            Err("Enter a valid API address.".into())
        };
    }
    let url = reqwest::Url::parse(trimmed).map_err(|_| "Enter a valid API address.")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Use an HTTP or HTTPS base address without credentials, query or fragment.".into());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
fn set_config(app: AppHandle, mut config: Config, clear: Vec<String>) -> Result<(), String> {
    config.base_url = validate_base_url(&config.base_url, false)?;
    config.model = config.model.trim().to_string();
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
    chat_id: i64,
    see_screen: bool,
    // One still from the camera, taken by the UI while its camera switch is on.
    camera: Option<String>,
    use_tools: bool,
    // Sent by screen observation, not typed: keep it out of memory and give it no tools.
    automatic: bool,
    planner: Option<bool>,
    gate: State<'_, tools::Gate>,
    capture_guard: State<'_, screen::CaptureGuard>,
    on_tool: Channel<tools::Request>,
    on_token: Channel<String>,
    stopper: State<'_, stop::Stopper>,
    servers: State<'_, mcp::Mcp>,
) -> Result<String, String> {
    // Armed first, so a press during the screen capture still counts.
    let mut stop = stopper.arm();
    let mut config = load_config(&app)?;
    let planner = planner.unwrap_or(false);
    config.persona = if planner {
        config.raw_system = true;
        "Follow the requested JSON format exactly. No commentary.".into()
    } else {
        persona::active(&app).prompt
    };
    let mut images = if see_screen {
        // Keep our own window out of the capture.
        let _lease = capture_guard.acquire(&window)?;
        let shots = tauri::async_runtime::spawn_blocking(|| {
            std::thread::sleep(std::time::Duration::from_millis(60));
            screen::capture_all()
        })
        .await;
        drop(_lease);
        shots.map_err(|e| e.to_string())??
    } else {
        Vec::new()
    };
    let turn = (!automatic && !planner).then(|| memory::recall(&app, chat_id, &mut messages, &config.base_url));
    // After `recall`, so the note is not remembered as something the user said.
    if let (Some(still), Some(last)) = (camera, messages.last_mut()) {
        images.push(camera_still(still)?);
        last.content.push_str("\n(The last attached image is from the user's camera, not the screen.)");
    }
    let use_tools = use_tools && !automatic;
    // MCP servers start only once tools are switched on.
    let offered = if use_tools {
        let (servers, source) = (servers.inner().clone(), mcp::read_source(&app)?);
        let (offered, problems) = tauri::async_runtime::spawn_blocking(move || servers.load(&source))
            .await
            .map_err(|e| e.to_string())?;
        for problem in problems {
            let _ = app.emit("mcp-error", problem);
        }
        offered
    } else {
        Vec::new()
    };
    let partial = std::sync::Mutex::new(String::new());
    let talk = tools::converse(
        &config,
        &messages,
        &images,
        use_tools,
        &gate,
        &servers,
        offered,
        |request| {
            let _ = on_tool.send(request);
        },
        tools::open_in_browser,
        |token| {
            partial.lock().unwrap_or_else(|e| e.into_inner()).push_str(token);
            let _ = on_token.send(token.to_string());
        },
    );
    // A stopped reply is kept as far as it got.
    let finished = stop::until_stopped(&mut stop, talk).await;
    let reply = match finished {
        Some(reply) => reply?,
        None => std::mem::take(&mut *partial.lock().unwrap_or_else(|e| e.into_inner())),
    };
    if let Some(turn) = turn {
        // Summaries are written in a neutral voice.
        config.persona.clear();
        memory::remember(&app, turn, &mood::strip(&reply), &config);
    }
    if planner {
        return Ok(mood::strip(reply.rsplit("</think>").next().unwrap_or_default()).trim().to_string());
    }
    Ok(reply)
}

/// Only a small inline JPEG, never an address for the model's server to fetch.
fn camera_still(url: String) -> Result<String, String> {
    if url.starts_with("data:image/jpeg;base64,") && url.len() < 2_000_000 {
        Ok(url)
    } else {
        Err("invalid camera image".into())
    }
}

fn main() {
    tauri::Builder::default()
        .manage(books::Library::default())
        .manage(book_ask::Asking::default())
        .on_window_event(books::window_event)
        .manage(tools::Gate::default())
        .manage(screen::CaptureGuard::default())
        .manage(stop::Stopper::default())
        .manage(mcp::Mcp::default())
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
        .manage(live_chat::Chat::default())
        .invoke_handler(tauri::generate_handler![
            live_chat::live_connect, live_chat::live_stop, live_chat::live_status, live_chat::live_approve,
            get_config,
            list_models,
            set_config,
            chat,
            tools::resolve_tool,
            #[cfg(windows)]
            computer::computer_windows,
            #[cfg(windows)]
            computer::computer_select,
            stop::stop_chat,
            translate::translate,
            mcp::get_mcp_config,
            mcp::set_mcp_config,
            persona::get_personas,
            persona::set_personas,
            voice::get_voice_config,
            voice::set_voice_config,
            voice::speak,
            voice::hush,
            voice::clone_voice,
            voice::transcribe,
            memory::memory_history,
            memory::memory_chats,
            memory::memory_delete_chat,
            memory::memory_list,
            memory::memory_delete,
            memory::memory_delete_summary,
            memory::memory_clear,
            recall::recall_read,
            memory::memory_profile,
            memory::memory_save_profile,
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
        .build(tauri::generate_context!())
        .expect("the app could not start")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<mcp::Mcp>().shutdown();
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn camera_takes_only_an_inline_jpeg() {
        assert!(super::camera_still("data:image/jpeg;base64,AAAA".into()).is_ok());
        assert!(super::camera_still("https://a.vn/x.jpg".into()).is_err());
        let huge = format!("data:image/jpeg;base64,{}", "A".repeat(2_000_000));
        assert!(super::camera_still(huge).is_err());
    }

    #[test]
    fn validate_base_url_trims_and_rejects_bad_urls() {
        assert_eq!(super::validate_base_url("  http://127.0.0.1:8080/v1  ", false).unwrap(), "http://127.0.0.1:8080/v1");
        assert_eq!(super::validate_base_url("   ", true).unwrap(), "");
        for bad in ["", "ftp://example.com/v1", "https://u:p@example.com/v1", "https://example.com/v1?x=1", "https://example.com/v1#f"] {
            assert!(super::validate_base_url(bad, false).is_err(), "should reject {bad:?}");
        }
    }
}

/// Probe the draft settings without saving them or sending conversation content.
#[tauri::command]
async fn list_models(app: AppHandle, base_url: String, api_key: String, clear: bool) -> Result<Vec<String>, String> {
    let base_url = validate_base_url(&base_url, false)?;
    let mut url = reqwest::Url::parse(&base_url).map_err(|_| "Enter a valid API address.")?;
    let old = stored_config(&app)?;
    let key = if api_key.trim().is_empty() && !clear && old.base_url.trim().trim_end_matches('/') == base_url.trim_end_matches('/') {
        secret::reveal(&old.api_key)?
    } else {
        api_key.trim().to_owned()
    };
    url.set_path(&format!("{}/models", url.path().trim_end_matches('/')));
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(8))
        .build().map_err(|_| "Could not initialize the connection.")?;
    let mut request = client.get(url);
    if !key.is_empty() {
        request = request.bearer_auth(key);
    }
    let response = request.send().await.map_err(|e| {
        if e.is_timeout() { "Connection timed out. Check the server." }
        else { "Could not connect. Check the address and start the API server." }
    })?;
    match response.status().as_u16() {
        200..=299 => (),
        401 | 403 => return Err("Access denied. Check the API key.".into()),
        code => return Err(format!("HTTP {code} from /models. Check the API base address.")),
    }
    #[derive(serde::Deserialize)]
    struct Model { id: String }
    #[derive(serde::Deserialize)]
    struct Catalog { data: Vec<Model> }
    let catalog = response.json::<Catalog>().await.map_err(|_| "Invalid model list. Check the OpenAI-compatible address.")?;
    let mut ids: Vec<_> = catalog.data.into_iter().map(|m| m.id).filter(|id| !id.trim().is_empty()).collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}
