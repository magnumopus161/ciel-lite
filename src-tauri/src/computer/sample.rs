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
        let _ = computer_select(None);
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
    let target = Target {
        hwnd: line.trim().parse().unwrap(),
        pid: fixture.0.id(),
        title: "Ciel UIA sample".into(),
        exe: "powershell.exe".into(),
    };
    computer_select(Some(target)).unwrap();
    let running = Arc::new(());
    let run = |args: Value| {
        let (mut request, _) = prepare(&args.to_string(), "mock").unwrap();
        request.running = Arc::downgrade(&running);
        native::run(request).unwrap()
    };
    let inspect = || -> Value { serde_json::from_str(&run(json!({"action":"inspect"}))).unwrap() };
    let find = |v: &Value, name: &str| {
        v.as_array()
            .unwrap()
            .iter()
            .find(|x| x["name"] == name)
            .unwrap()["id"]
            .clone()
    };
    let ui = inspect();
    assert!(!ui.to_string().contains("Blocked field"));
    run(json!({"action":"type","id":find(&ui,"Sample note"),"text":"demo"}));
    run(json!({"action":"click","id":find(&inspect(),"Sample click")}));
    std::thread::sleep(Duration::from_millis(500));
    assert!(inspect().to_string().contains("Clicked"));
    let (mut stale, _) = prepare(r#"{"action":"inspect"}"#, "mock").unwrap();
    stale.running = Arc::downgrade(&running);
    computer_select(None).unwrap();
    assert!(native::run(stale).is_err());
}
