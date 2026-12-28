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

pub(super) fn clear_active() {
    *ACTIVE.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

pub(crate) fn select(target: Option<Target>) -> Result<(), String> {
    let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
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

#[tauri::command]
pub fn computer_select(app: tauri::AppHandle, target: Option<Target>) -> Result<bool, String> {
    native::disarm_stop_hotkey();
    let arm = target.is_some();
    select(target)?;
    if arm {
        Ok(native::arm_stop_hotkey(app))
    } else {
        Ok(false)
    }
}

pub fn definition() -> Option<Value> {
    ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).as_ref()?;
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
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .is_some_and(|s| Arc::ptr_eq(s, &self.session))
    }
}
pub fn prepare(args: &str, endpoint: &str) -> Result<(Request, String), String> {
    let session = ACTIVE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .ok_or("Window control is off")?;
    if !native::valid(&session.target) {
        return Err("Target window changed or closed. Select it again.".into());
    }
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
            .unwrap_or_else(|e| e.into_inner())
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
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("ciel-uia".into())
        .spawn(move || {
            let _ = tx.send(native::run(request));
        })
        .map_err(|e| e.to_string())?;
    let result = rx.await.map_err(|_| "UI automation thread stopped".to_string())?;
    drop(running);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mock_session() -> Arc<Session> {
        Arc::new(Session {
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
        })
    }

    #[test]
    fn mock_preview_is_bound_to_inspected_controls() {
        let session = mock_session();
        let too_long = format!(r#"{{"action":"type","id":1,"text":"{}"}}"#, "a".repeat(501));
        for args in [
            r#"{"action":"click","id":2}"#,
            r#"{"action":"inspect","approved":true}"#,
            r#"{"action":"key","id":1,"key":"Alt+F4"}"#,
            r#"{"action":"type","id":1,"text":"a\nb"}"#,
            too_long.as_str(),
            r#"{}"#,
        ] {
            assert!(preview(session.clone(), args, "mock").is_err(), "{args}");
        }

        let (_, inspect) =
            preview(session.clone(), r#"{"action":"inspect"}"#, "http://llm").unwrap();
        assert!(
            inspect.contains("demo.exe")
                && inspect.contains("PID 2")
                && inspect.contains("Sample")
                && inspect.contains("http://llm"),
            "{inspect}"
        );

        let (_, click) = preview(session.clone(), r#"{"action":"click","id":1}"#, "mock").unwrap();
        assert!(
            click.contains("Click") && click.contains("#1") && click.contains("Note"),
            "{click}"
        );

        let (req, typed) = preview(
            session.clone(),
            r#"{"action":"type","id":1,"text":"sample"}"#,
            "mock",
        )
        .unwrap();
        assert!(
            typed.contains("demo.exe")
                && typed.contains("PID 2")
                && typed.contains("Sample")
                && typed.contains("Note")
                && typed.contains("sample"),
            "{typed}"
        );
        assert!(!req.live());

        let (_, scroll) = preview(
            session.clone(),
            r#"{"action":"scroll","id":1,"direction":"down"}"#,
            "mock",
        )
        .unwrap();
        assert!(
            scroll.contains("Scroll Down") && scroll.contains("Note"),
            "{scroll}"
        );

        let (_, key) =
            preview(session, r#"{"action":"key","id":1,"key":"Enter"}"#, "mock").unwrap();
        assert!(key.contains("Press Enter") && key.contains("Note"), "{key}");
    }

    #[test]
    fn select_none_clears_active_and_hides_definition() {
        select(None).unwrap();
        assert!(definition().is_none());
    }

    #[test]
    fn policy_helpers_filter_blocked_exes_and_edit_classes() {
        for exe in [
            "consent.exe",
            "CONSENT.EXE",
            "CredentialUIBroker.exe",
            "LogonUI.exe",
            "winlogon.exe",
            "LockApp.exe",
        ] {
            assert!(native::is_blocked_exe(exe), "expected blocked: {exe}");
        }
        assert!(!native::is_blocked_exe("notepad.exe"));
        assert!(native::foreground_blocked(None));
        assert!(native::foreground_blocked(Some("consent.exe")));
        assert!(!native::foreground_blocked(Some("notepad.exe")));

        for class in [
            "Edit",
            "edit",
            "WindowsForms10.EDIT.app.0.1234",
            "RichEditD2DPT",
            "RICHEDIT50W",
        ] {
            assert!(
                native::is_native_edit_class(class),
                "expected edit: {class}"
            );
        }
        for class in ["Button", "Static", ""] {
            assert!(
                !native::is_native_edit_class(class),
                "expected rejected: {class}"
            );
        }
    }
}
