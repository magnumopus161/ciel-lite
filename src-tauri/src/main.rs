#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod llm;
mod mcp;
mod memory;
mod observe;
mod persona;
mod screen;
mod stop;
mod tools;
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

#[tauri::command]
fn get_config(app: AppHandle) -> Result<Config, String> {
    match fs::read_to_string(config_path(&app)?) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("config.json hỏng: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn set_config(app: AppHandle, config: Config) -> Result<(), String> {
    let path = config_path(&app)?;
    let temp = path.with_extension("tmp");
    let text = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    fs::write(&temp, text).map_err(|e| e.to_string())?;
    fs::rename(&temp, &path).map_err(|e| e.to_string())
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
    gate: State<'_, tools::Gate>,
    on_tool: Channel<tools::Request>,
    on_token: Channel<String>,
    stopper: State<'_, stop::Stopper>,
    servers: State<'_, mcp::Mcp>,
) -> Result<String, String> {
    // Armed first, so a press during the screen capture still counts.
    let mut stop = stopper.arm();
    let mut config = get_config(app.clone())?;
    config.persona = persona::active(&app).prompt;
    let mut images = if see_screen {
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
    let turn = (!automatic).then(|| memory::recall(&app, chat_id, &mut messages));
    // After `recall`, so the note is not remembered as something the user said.
    if let (Some(still), Some(last)) = (camera, messages.last_mut()) {
        images.push(camera_still(still)?);
        last.content.push_str("\n(Ảnh cuối cùng gửi kèm là từ camera của người dùng, không phải màn hình.)");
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
        memory::remember(&app, turn, &reply, &config);
    }
    Ok(reply)
}

/// Only a small inline JPEG, never an address for the model's server to fetch.
fn camera_still(url: String) -> Result<String, String> {
    if url.starts_with("data:image/jpeg;base64,") && url.len() < 2_000_000 {
        Ok(url)
    } else {
        Err("ảnh camera không hợp lệ".into())
    }
}

fn main() {
    tauri::Builder::default()
        .manage(tools::Gate::default())
        .manage(stop::Stopper::default())
        .manage(mcp::Mcp::default())
        .manage(memory::State::default())
        .setup(|app| {
            window::start(app);
            observe::start(app);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_config,
            set_config,
            chat,
            tools::resolve_tool,
            stop::stop_chat,
            translate::translate,
            mcp::get_mcp_config,
            mcp::set_mcp_config,
            persona::get_personas,
            persona::set_personas,
            voice::get_voice_config,
            voice::set_voice_config,
            voice::speak,
            voice::transcribe,
            memory::memory_history,
            memory::memory_chats,
            memory::memory_delete_chat,
            memory::memory_list,
            memory::memory_delete,
            memory::memory_delete_summary,
            memory::memory_clear,
            window::set_layout,
            window::set_perch,
            observe::set_observe
        ])
        .run(tauri::generate_context!())
        .expect("không khởi động được ứng dụng");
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
}
