//! Run separately with cargo test sample_window -- --ignored.
use super::*;
use std::{
    io::{BufRead, BufReader},
    os::windows::process::CommandExt,
    process::{Child, Command, Stdio},
    time::Duration,
};

struct Fixture(Child);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
        let _ = select(None);
    }
}

#[test]
#[ignore = "opens a local WinForms sample on the interactive desktop"]
fn sample_window() {
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/windows-sample.ps1");
    let mut fixture = Fixture(
        Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-File"])
            .arg(script)
            .creation_flags(0x08000000)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut line = String::new();
    BufReader::new(fixture.0.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let hwnd: isize = line.trim().parse().unwrap();
    let pid = fixture.0.id();
    let target = Target {
        hwnd,
        pid,
        title: "Ciel UIA sample".into(),
        exe: "powershell.exe".into(),
    };
    select(Some(target)).unwrap();
    let running = Arc::new(());
    let run = |args: Value| {
        let (mut request, _) = prepare(&args.to_string(), "mock").unwrap();
        request.running = Arc::downgrade(&running);
        native::run(request).unwrap_or_else(|e| panic!("action {args} failed: {e}"))
    };
    let inspect = || -> Value { serde_json::from_str(&run(json!({"action":"inspect"}))).unwrap() };
    let find = |v: &Value, name: &str| {
        v.as_array()
            .unwrap()
            .iter()
            .find(|x| x["name"] == name)
            .unwrap_or_else(|| panic!("control {name:?} not found in {v}"))["id"]
            .clone()
    };

    // 1. Inspect exposes harmless controls and blocks both password fields.
    let ui = inspect();
    let ui_text = ui.to_string();
    for expected in [
        "Sample note",
        "Sample click",
        "Sample toggle",
        "Sample list",
        "Rename title",
    ] {
        assert!(ui_text.contains(expected), "missing {expected}: {ui_text}");
    }
    assert!(!ui_text.contains("Blocked field"), "{ui_text}");
    assert!(!ui_text.contains("Blocked custom"), "{ui_text}");

    // 2. Type replaces the edit value.
    run(json!({"action":"type","id":find(&ui,"Sample note"),"text":"demo"}));
    let ui = inspect();
    assert!(ui.to_string().contains("Note:demo"), "{ui}");

    // 3. Key sends End then Backspace to the native edit control.
    run(json!({"action":"key","id":find(&ui,"Sample note"),"key":"End"}));
    let ui = inspect();
    run(json!({"action":"key","id":find(&ui,"Sample note"),"key":"Backspace"}));
    let ui = inspect();
    assert!(ui.to_string().contains("Note:dem"), "{ui}");

    // 4. Scroll down moves the ListBox, scroll up brings it back to Top:0.
    run(json!({"action":"scroll","id":find(&ui,"Sample list"),"direction":"down"}));
    std::thread::sleep(Duration::from_millis(250));
    let ui = inspect();
    let top_after_down = ui
        .as_array()
        .unwrap()
        .iter()
        .find_map(|x| x["name"].as_str()?.strip_prefix("Top:"))
        .unwrap()
        .parse::<i32>()
        .unwrap();
    assert!(top_after_down > 0, "expected scroll down > 0, got {ui}");

    run(json!({"action":"scroll","id":find(&ui,"Sample list"),"direction":"up"}));
    std::thread::sleep(Duration::from_millis(250));
    let ui = inspect();
    assert!(ui.to_string().contains("Top:0"), "{ui}");

    // 5. Click toggles CheckBox via TogglePattern.
    run(json!({"action":"click","id":find(&ui,"Sample toggle")}));
    let ui = inspect();
    assert!(ui.to_string().contains("Toggled on"), "{ui}");

    // 6. Click invokes Button via InvokePattern.
    run(json!({"action":"click","id":find(&ui,"Sample click")}));
    let ui = inspect();
    assert!(ui.to_string().contains("Clicked"), "{ui}");

    // 7. Re-verification rejects stale title after Rename title button changes it.
    run(json!({"action":"click","id":find(&ui,"Rename title")}));
    std::thread::sleep(Duration::from_millis(250));
    assert!(prepare(r#"{"action":"inspect"}"#, "mock").is_err());

    // 8. Clearing active session revokes an already-prepared request.
    let renamed = Target {
        hwnd,
        pid,
        title: "Ciel UIA sample (changed)".into(),
        exe: "powershell.exe".into(),
    };
    select(Some(renamed)).unwrap();
    let (mut stale, _) = prepare(r#"{"action":"inspect"}"#, "mock").unwrap();
    stale.running = Arc::downgrade(&running);
    select(None).unwrap();
    assert!(native::run(stale).is_err());
}
