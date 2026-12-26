//! Session-only window capability. No model-supplied HWND, scripts or global input.
mod native;
#[cfg(test)]
mod sample;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Target {
    hwnd: isize,
    pid: u32,
    title: String,
    exe: String,
}
#[derive(Clone, Debug, PartialEq, Serialize)]
struct Control {
    id: usize,
    role: String,
    name: String,
    automation: String,
    handle: isize,
}
struct Session {
    target: Target,
    controls: Mutex<Vec<Control>>,
}
static ACTIVE: Mutex<Option<Arc<Session>>> = Mutex::new(None);

#[tauri::command]
pub fn computer_windows() -> Vec<Target> {
    native::windows()
}

#[tauri::command]
pub fn computer_select(target: Option<Target>) -> Result<(), String> {
    let mut active = ACTIVE.lock().unwrap();
    *active = None;
    if let Some(target) = target {
        if !native::valid(&target) {
            return Err("Window unavailable or protected".into());
        }
        *active = Some(Arc::new(Session {
            target,
            controls: Mutex::default(),
        }));
    }
    Ok(())
}

pub fn definition() -> Option<Value> {
    ACTIVE.lock().unwrap().as_ref()?;
    Some(json!({"type":"function","function":{
        "name":"windows_ui",
        "description":"Inspect the user-selected window first. Use the returned control id for one approved action. Click invokes a control, type replaces an edit value, scroll moves one step, key targets a native edit. Inspect again after changes.",
        "parameters":{"type":"object","additionalProperties":false,"required":["action"],"properties":{
            "action":{"type":"string","enum":["inspect","click","type","scroll","key"]},
            "id":{"type":"integer","minimum":1},
            "text":{"type":"string","maxLength":500},
            "direction":{"type":"string","enum":["up","down"]},
            "key":{"type":"string","enum":["Left","Right","Up","Down","Home","End","Delete","Backspace","Enter"]}
        }}
    }}))
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
enum Action {
    Inspect {},
    Click { id: usize },
    Type { id: usize, text: String },
    Scroll { id: usize, direction: Direction },
    Key { id: usize, key: Key },
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Up,
    Down,
}
#[derive(Debug, Deserialize)]
enum Key {
    Left,
    Right,
    Up,
    Down,
    Home,
    End,
    Delete,
    Backspace,
    Enter,
}

pub struct Request {
    running: std::sync::Weak<()>,
    session: Arc<Session>,
    action: Action,
    control: Option<Control>,
}
impl Request {
    fn live(&self) -> bool {
        self.running.strong_count() > 0
            && ACTIVE
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|s| Arc::ptr_eq(s, &self.session))
    }
}
pub fn prepare(args: &str, endpoint: &str) -> Result<(Request, String), String> {
    let session = ACTIVE
        .lock()
        .unwrap()
        .clone()
        .ok_or("Window control is off")?;
    preview(session, args, endpoint)
}
fn preview(session: Arc<Session>, args: &str, endpoint: &str) -> Result<(Request, String), String> {
    let action: Action = serde_json::from_str(args).map_err(|_| "Invalid Windows action")?;
    let (id, summary) = match &action {
        Action::Inspect {} => (
            None,
            format!("Send visible UI labels and control IDs to {endpoint}"),
        ),
        Action::Click { id } => (Some(*id), "Click".into()),
        Action::Type { id, text } => {
            if text.chars().count() > 500 || text.chars().any(char::is_control) {
                return Err("Invalid text".into());
            }
            (Some(*id), format!("Replace text with {text:?}"))
        }
        Action::Scroll { id, direction } => (Some(*id), format!("Scroll {direction:?}")),
        Action::Key { id, key } => (Some(*id), format!("Press {key:?}")),
    };
    let mut detail = format!(
        "{} (PID {})\n{:?}\n{summary}",
        session.target.exe, session.target.pid, session.target.title
    );
    let control = if let Some(id) = id {
        let item = session
            .controls
            .lock()
            .unwrap()
            .iter()
            .find(|c| c.id == id)
            .cloned()
            .ok_or("Inspect first")?;
        detail.push_str(&format!("\n#{id} {:?} {:?}", item.role, item.name));
        Some(item)
    } else {
        None
    };
    Ok((
        Request {
            running: std::sync::Weak::new(),
            session,
            action,
            control,
        },
        detail,
    ))
}

pub async fn execute(mut request: Request) -> Result<String, String> {
    // Dropping the chat future also revokes queued blocking work.
    let running = Arc::new(());
    request.running = Arc::downgrade(&running);
    let result = tauri::async_runtime::spawn_blocking(move || native::run(request))
        .await
        .map_err(|e| e.to_string())?;
    drop(running);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mock_preview_is_bound_to_inspected_controls() {
        let session = Arc::new(Session {
            target: Target {
                hwnd: 1,
                pid: 2,
                title: "Sample".into(),
                exe: "demo.exe".into(),
            },
            controls: Mutex::new(vec![Control {
                id: 1,
                role: "edit".into(),
                name: "Note".into(),
                automation: String::new(),
                handle: 3,
            }]),
        });
        for args in [
            r#"{"action":"click","id":2}"#,
            r#"{"action":"inspect","approved":true}"#,
            r#"{"action":"key","id":1,"key":"Alt+F4"}"#,
            r#"{"action":"type","id":1,"text":"a\nb"}"#,
        ] {
            assert!(preview(session.clone(), args, "mock").is_err());
        }
        let (req, detail) = preview(
            session,
            r#"{"action":"type","id":1,"text":"sample"}"#,
            "mock",
        )
        .unwrap();
        assert!(detail.contains("Note") && detail.contains("sample") && detail.contains("Sample"));
        assert!(!req.live());
    }
}
