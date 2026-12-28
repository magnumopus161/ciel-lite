//! A small MCP client over stdio. The user lists the servers in mcp.json; the model is
//! offered their tools, and every call waits for the approval button (see tools.rs).
//! Servers are started directly, never through a shell, and only from that file.

use std::{
    collections::BTreeMap,
    fs,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        mpsc::{sync_channel, Receiver},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, State};

const PROTOCOL: &str = "2025-06-18";
/// `npx` servers download themselves on first use.
const START_TIMEOUT: Duration = Duration::from_secs(60);
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_TOOLS: usize = 64;
const MAX_DESCRIPTION_CHARS: usize = 1000;
const MAX_RESULT_CHARS: usize = 20_000;
const MAX_LINE_BYTES: usize = 256 * 1024;
const EXAMPLE: &str = "{\n  \"mcpServers\": {}\n}\n";

#[derive(Deserialize, Default)]
#[serde(default)]
struct Config {
    #[serde(rename = "mcpServers")]
    servers: BTreeMap<String, Server>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Server {
    command: String,
    args: Vec<String>,
    env: BTreeMap<String, String>,
}

#[cfg(windows)]
struct Job(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for Job {}

#[cfg(windows)]
impl Job {
    fn assign(child: &Child) -> Option<Job> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::{
            Foundation::CloseHandle,
            System::JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
        };
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of_val(&info) as u32,
            );
            if ok == 0 || AssignProcessToJobObject(handle, child.as_raw_handle() as _) == 0 {
                CloseHandle(handle);
                return None;
            }
            Some(Job(handle))
        }
    }
}

#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

struct KillHandle {
    child: Child,
    #[cfg(windows)]
    job: Option<Job>,
}

impl KillHandle {
    fn kill(&mut self) {
        #[cfg(windows)]
        drop(self.job.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    fn has_exited(&mut self) -> bool {
        self.child.try_wait().ok().flatten().is_some()
    }
}

fn read_bounded_json_line(reader: &mut impl BufRead) -> Option<String> {
    let mut line = Vec::new();
    let mut oversized = false;
    loop {
        let buf = reader.fill_buf().ok()?;
        if buf.is_empty() {
            if oversized || line.is_empty() {
                return None;
            }
            let text = String::from_utf8_lossy(&line);
            let trimmed = text.trim();
            return trimmed.starts_with('{').then(|| trimmed.to_string());
        }
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            if !oversized && line.len() + pos <= MAX_LINE_BYTES {
                line.extend_from_slice(&buf[..pos]);
            } else {
                oversized = true;
            }
            reader.consume(pos + 1);
            if !oversized {
                let text = String::from_utf8_lossy(&line);
                let trimmed = text.trim();
                if trimmed.starts_with('{') {
                    return Some(trimmed.to_string());
                }
            }
            line.clear();
            oversized = false;
        } else {
            let n = buf.len();
            if !oversized && line.len() + n <= MAX_LINE_BYTES {
                line.extend_from_slice(buf);
            } else {
                oversized = true;
                line.clear();
            }
            reader.consume(n);
        }
    }
}

/// One server, spoken to in newline-delimited JSON-RPC.
struct Connection {
    input: Box<dyn Write + Send>,
    output: Receiver<String>,
    next: u64,
    kill: Arc<Mutex<Option<KillHandle>>>,
}

impl Drop for Connection {
    fn drop(&mut self) {
        if let Some(mut handle) = self.kill.lock().unwrap_or_else(|e| e.into_inner()).take() {
            handle.kill();
        }
    }
}

impl Connection {
    fn new(input: impl Write + Send + 'static, mut output: impl BufRead + Send + 'static) -> Connection {
        let (sender, receiver) = sync_channel(256);
        std::thread::spawn(move || {
            loop {
                match read_bounded_json_line(&mut output) {
                    Some(line) => {
                        if sender.send(line).is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
        });
        Connection {
            input: Box::new(input),
            output: receiver,
            next: 0,
            kill: Arc::new(Mutex::new(None)),
        }
    }

    fn spawn(server: &Server) -> Result<Connection, String> {
        let start = |program: &str| {
            let mut command = Command::new(program);
            command.args(&server.args).envs(&server.env);
            command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
            }
            command.spawn()
        };
        let mut child = match start(&server.command) {
            // `npx` and friends are batch files on Windows.
            Err(e) if cfg!(windows) && e.kind() == std::io::ErrorKind::NotFound => {
                start(&format!("{}.cmd", server.command))
            }
            other => other,
        }
        .map_err(|e| format!("cannot run {:?}: {e}", server.command))?;
        #[cfg(windows)]
        let job = Job::assign(&child);
        let input = child.stdin.take().ok_or("no stdin")?;
        let output = child.stdout.take().ok_or("no stdout")?;
        let connection = Connection::new(input, BufReader::new(output));
        *connection.kill.lock().unwrap_or_else(|e| e.into_inner()) = Some(KillHandle {
            child,
            #[cfg(windows)]
            job,
        });
        Ok(connection)
    }

    fn send(&mut self, message: Value) -> Result<(), String> {
        writeln!(self.input, "{message}")
            .and_then(|()| self.input.flush())
            .map_err(|e| format!("the server closed: {e}"))
    }

    fn request(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        self.next += 1;
        let id = self.next;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        let deadline = Instant::now() + timeout;
        loop {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                return Err(format!("no answer to {method}"));
            };
            let line = self.output.recv_timeout(left).map_err(|_| format!("no answer to {method}"))?;
            // Servers sometimes print plain text to stdout; skip it.
            let Ok(mut reply) = serde_json::from_str::<Value>(&line) else { continue };
            if reply.get("method").is_some() {
                // We offer the server nothing: refuse its requests, ignore its notifications.
                if let Some(their_id) = reply.get("id") {
                    let refusal = json!({ "jsonrpc": "2.0", "id": their_id,
                        "error": { "code": -32601, "message": "not supported" } });
                    self.send(refusal)?;
                }
                continue;
            }
            if reply["id"] != json!(id) {
                continue;
            }
            if let Some(error) = reply.get("error").filter(|v| !v.is_null()) {
                return Err(format!("{method}: {error}"));
            }
            return Ok(reply["result"].take());
        }
    }

    /// The handshake, then every tool the server has.
    fn open(&mut self) -> Result<Vec<Value>, String> {
        let hello = json!({ "protocolVersion": PROTOCOL, "capabilities": {},
            "clientInfo": { "name": "ciel-lite", "version": env!("CARGO_PKG_VERSION") } });
        self.request("initialize", hello, START_TIMEOUT)?;
        self.send(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))?;
        let mut tools = Vec::new();
        let mut cursor = Value::Null;
        for _page in 0..10 {
            let params = if cursor.is_null() { json!({}) } else { json!({ "cursor": cursor }) };
            let mut result = self.request("tools/list", params, START_TIMEOUT)?;
            tools.extend(result["tools"].as_array().into_iter().flatten().cloned());
            cursor = result["nextCursor"].take();
            if cursor.is_null() || cursor.as_str().is_some_and(str::is_empty) {
                break;
            }
        }
        Ok(tools)
    }

    fn call(&mut self, name: &str, arguments: Value) -> Result<String, String> {
        let result = self.request("tools/call", json!({ "name": name, "arguments": arguments }), CALL_TIMEOUT)?;
        let text: Vec<&str> = result["content"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|part| part["text"].as_str().unwrap_or("[non-text part]"))
            .collect();
        let text: String = text.join("\n").chars().take(MAX_RESULT_CHARS).collect();
        if result["isError"].as_bool() == Some(true) {
            return Err(text);
        }
        Ok(text)
    }
}

struct Tool {
    /// The name the model sees.
    name: String,
    server: String,
    remote: String,
    definition: Value,
}

#[derive(Default)]
struct Hub {
    /// The mcp.json text the servers were started from.
    source: String,
    servers: BTreeMap<String, Arc<Mutex<Connection>>>,
    kills: Vec<Arc<Mutex<Option<KillHandle>>>>,
    tools: Vec<Tool>,
    problems: Vec<String>,
}

fn plain(text: &str) -> String {
    text.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect()
}

impl Hub {
    fn add(&mut self, server: &str, mut connection: Connection) {
        match connection.open() {
            Ok(tools) => {
                for tool in tools {
                    let Some(remote) = tool["name"].as_str() else { continue };
                    if self.tools.len() >= MAX_TOOLS {
                        self.problems.push(format!("{server}: only the first {MAX_TOOLS} tools are used"));
                        break;
                    }
                    let mut name: String = format!("{}__{}", plain(server), plain(remote)).chars().take(60).collect();
                    if self.tools.iter().any(|t| t.name == name) {
                        name = format!("{name}_{}", self.tools.len());
                    }
                    let mut parameters = tool["inputSchema"].clone();
                    match parameters.as_object_mut() {
                        // Some providers reject the schema marker.
                        Some(schema) => drop(schema.remove("$schema")),
                        None => parameters = json!({ "type": "object", "properties": {} }),
                    }
                    let description: String = tool["description"]
                        .as_str()
                        .unwrap_or_default()
                        .chars()
                        .take(MAX_DESCRIPTION_CHARS)
                        .collect();
                    let definition = json!({ "type": "function", "function": {
                        "name": name, "description": description, "parameters": parameters } });
                    self.tools.push(Tool { name, server: server.into(), remote: remote.into(), definition });
                }
                self.kills.push(connection.kill.clone());
                self.servers.insert(server.into(), Arc::new(Mutex::new(connection)));
            }
            Err(error) => self.problems.push(format!("{server}: {error}")),
        }
    }

    fn start(source: &str) -> Hub {
        let mut hub = Hub { source: source.into(), ..Default::default() };
        match parse(source) {
            Ok(config) => {
                for (name, server) in config.servers {
                    match Connection::spawn(&server) {
                        Ok(connection) => hub.add(&name, connection),
                        Err(error) => hub.problems.push(format!("{name}: {error}")),
                    }
                }
            }
            Err(error) => hub.problems.push(error),
        }
        hub
    }

    /// What each server came up with, for the settings dialog.
    fn summary(&self) -> Vec<String> {
        let mut lines: Vec<String> = self
            .servers
            .keys()
            .map(|server| {
                let names: Vec<&str> =
                    self.tools.iter().filter(|t| t.server == *server).map(|t| t.remote.as_str()).collect();
                format!("{server}: {} tools ({})", names.len(), names.join(", "))
            })
            .collect();
        lines.extend(self.problems.iter().cloned());
        lines
    }
}

fn parse(source: &str) -> Result<Config, String> {
    let config: Config = serde_json::from_str(source).map_err(|e| format!("mcp.json is invalid: {e}"))?;
    if let Some((name, _)) = config.servers.iter().find(|(_, s)| s.command.trim().is_empty()) {
        return Err(format!("mcp.json: server {name} has no \"command\""));
    }
    Ok(config)
}

/// Managed by Tauri. Servers start on first use and stay until the file changes.
/// Its methods block, so call them off the async runtime.
#[derive(Default, Clone)]
pub struct Mcp {
    hub: Arc<Mutex<Hub>>,
    reload_lock: Arc<Mutex<()>>,
}

impl Mcp {
    fn hub(&self) -> std::sync::MutexGuard<'_, Hub> {
        self.hub.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn snapshot_if_fresh(&self, source: &str) -> Option<Vec<Value>> {
        let hub = self.hub();
        if hub.source != source {
            return None;
        }
        for kill in &hub.kills {
            if let Ok(mut guard) = kill.try_lock() {
                if let Some(handle) = guard.as_mut() {
                    if handle.has_exited() {
                        return None;
                    }
                } else {
                    return None;
                }
            }
        }
        Some(hub.tools.iter().map(|t| t.definition.clone()).collect())
    }

    /// Starts the servers of `source` unless they are already running. Returns their tool
    /// definitions, and the problems met while starting.
    pub fn load(&self, source: &str) -> (Vec<Value>, Vec<String>) {
        if let Some(tools) = self.snapshot_if_fresh(source) {
            return (tools, Vec::new());
        }
        let _reloading = self.reload_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tools) = self.snapshot_if_fresh(source) {
            return (tools, Vec::new());
        }
        let old = std::mem::take(&mut *self.hub());
        drop(old);
        let new_hub = Hub::start(source);
        let tools = new_hub.tools.iter().map(|t| t.definition.clone()).collect();
        let problems = new_hub.problems.clone();
        *self.hub() = new_hub;
        (tools, problems)
    }

    /// Atomically stops previous servers, starts `source`, and returns the status summary.
    pub fn reload(&self, source: &str) -> Vec<String> {
        let _reloading = self.reload_lock.lock().unwrap_or_else(|e| e.into_inner());
        let old = std::mem::take(&mut *self.hub());
        drop(old);
        let new_hub = Hub::start(source);
        let summary = new_hub.summary();
        *self.hub() = new_hub;
        summary
    }

    /// Server and tool behind a name the model used.
    pub fn find(&self, name: &str) -> Option<(String, String)> {
        let hub = self.hub();
        hub.tools.iter().find(|t| t.name == name).map(|t| (t.server.clone(), t.remote.clone()))
    }

    pub fn call(&self, server: &str, tool: &str, arguments: Value) -> Result<String, String> {
        let connection = {
            let hub = self.hub();
            hub.servers.get(server).cloned().ok_or("the server is no longer running")?
        };
        let mut guard = connection.lock().unwrap_or_else(|e| e.into_inner());
        guard.call(tool, arguments)
    }

    pub fn shutdown(&self) {
        let old = std::mem::take(&mut *self.hub());
        for kill in old.kills {
            if let Some(mut handle) = kill.lock().unwrap_or_else(|e| e.into_inner()).take() {
                handle.kill();
            }
        }
    }

    #[cfg(test)]
    pub fn connected(server: &str, input: impl Write + Send + 'static, output: impl BufRead + Send + 'static) -> Mcp {
        let mut hub = Hub::default();
        hub.add(server, Connection::new(input, output));
        Mcp { hub: Arc::new(Mutex::new(hub)), reload_lock: Arc::new(Mutex::new(())) }
    }
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::config_path(app)?.with_file_name("mcp.json"))
}

pub fn read_source(app: &AppHandle) -> Result<String, String> {
    match fs::read_to_string(path(app)?) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(EXAMPLE.into()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn get_mcp_config(app: AppHandle) -> Result<String, String> {
    read_source(&app)
}

/// Saves the server list, starts the servers and reports what each one offers.
#[tauri::command]
pub async fn set_mcp_config(app: AppHandle, mcp: State<'_, Mcp>, source: String) -> Result<Vec<String>, String> {
    parse(&source)?;
    fs::write(path(&app)?, &source).map_err(|e| e.to_string())?;
    let mcp = mcp.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mcp.reload(&source))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
pub mod tests {
    use std::io::{self, Read};
    use std::sync::mpsc::Sender;

    use super::*;

    struct Pipe(Receiver<Vec<u8>>, Vec<u8>);

    impl Read for Pipe {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if self.1.is_empty() {
                self.1 = self.0.recv().unwrap_or_default();
            }
            let n = buffer.len().min(self.1.len());
            buffer[..n].copy_from_slice(&self.1[..n]);
            self.1.drain(..n);
            Ok(n)
        }
    }

    struct Fake {
        line: Vec<u8>,
        replies: Sender<Vec<u8>>,
    }

    impl Write for Fake {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.line.extend_from_slice(bytes);
            while let Some(end) = self.line.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = self.line.drain(..=end).collect();
                let request: Value = serde_json::from_slice(&line)?;
                let result = match request["method"].as_str() {
                    Some("initialize") => json!({ "protocolVersion": PROTOCOL }),
                    Some("tools/list") if request["params"]["cursor"].is_null() => json!({ "nextCursor": "2",
                        "tools": [{ "name": "echo", "description": "d",
                            "inputSchema": { "$schema": "x", "type": "object" } }] }),
                    Some("tools/list") => json!({ "tools": [{ "name": "fail.now" }] }),
                    Some("tools/call") if request["params"]["name"] == "echo" => {
                        json!({ "content": [{ "type": "text", "text": request["params"]["arguments"].to_string() }] })
                    }
                    Some("tools/call") => json!({ "isError": true, "content": [{ "type": "text", "text": "hỏng" }] }),
                    _ => continue,
                };
                // A log line and a request of its own, both of which we must get past.
                let noise = "starting…\n{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"roots/list\"}\n";
                let reply = json!({ "jsonrpc": "2.0", "id": request["id"], "result": result });
                let _ = self.replies.send(format!("{noise}{reply}\n").into_bytes());
            }
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    /// An MCP server living in this process, with the tools `echo` and `fail.now`.
    pub fn fake(server: &str) -> Mcp {
        let (replies, receiver) = std::sync::mpsc::channel();
        Mcp::connected(server, Fake { line: Vec::new(), replies }, BufReader::new(Pipe(receiver, Vec::new())))
    }

    #[test]
    fn null_error_and_empty_cursor_are_handled_and_shutdown_clears_state() {
        struct NullErrFake {
            line: Vec<u8>,
            replies: Sender<Vec<u8>>,
        }
        impl Write for NullErrFake {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                self.line.extend_from_slice(bytes);
                while let Some(end) = self.line.iter().position(|&b| b == b'\n') {
                    let line: Vec<u8> = self.line.drain(..=end).collect();
                    let request: Value = serde_json::from_slice(&line)?;
                    let result = match request["method"].as_str() {
                        Some("initialize") => json!({ "protocolVersion": PROTOCOL }),
                        Some("tools/list") => json!({ "nextCursor": "", "tools": [{ "name": "ping" }] }),
                        _ => continue,
                    };
                    let reply = json!({ "jsonrpc": "2.0", "id": request["id"], "error": null, "result": result });
                    let _ = self.replies.send(format!("{reply}\n").into_bytes());
                }
                Ok(bytes.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let (replies, receiver) = std::sync::mpsc::channel();
        let mcp = Mcp::connected("s", NullErrFake { line: Vec::new(), replies }, BufReader::new(Pipe(receiver, Vec::new())));
        assert_eq!(mcp.hub().tools.len(), 1);
        mcp.shutdown();
        assert!(mcp.hub().tools.is_empty() && mcp.hub().servers.is_empty());
    }

    #[test]
    fn tools_are_listed_across_pages_and_called_under_a_safe_name() {
        let mcp = fake("my server");
        let names: Vec<String> =
            mcp.hub().tools.iter().map(|t| t.name.clone()).collect();
        assert_eq!(names, ["my_server__echo", "my_server__fail_now"]);
        assert!(mcp.hub().tools[0].definition["function"]["parameters"].get("$schema").is_none());
        let (server, tool) = mcp.find("my_server__echo").unwrap();
        assert_eq!(mcp.call(&server, &tool, json!({ "a": 1 })).unwrap(), r#"{"a":1}"#);
        assert_eq!(mcp.call(&server, "fail.now", json!({})).unwrap_err(), "hỏng");
        assert!(mcp.find("echo").is_none());
    }

    #[test]
    fn the_file_is_checked_before_anything_runs() {
        assert!(parse(EXAMPLE).unwrap().servers.is_empty());
        assert!(parse("{").is_err());
        assert!(parse(r#"{"mcpServers":{"a":{}}}"#).is_err());
        let problems = Mcp::default().load(r#"{"mcpServers":{"a":{"command":"ciel-no-such-program"}}}"#).1;
        assert!(problems[0].starts_with("a: "), "{problems:?}");
    }
}
