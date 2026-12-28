const DISCORD_USER_AGENT: &str = "DiscordBot (https://github.com/magnumopus161/ciel-lite, 0.1.0)";

fn is_fatal_discord_status(code: u16) -> bool {
    matches!(code, 401 | 403 | 404)
}

enum HttpErr {
    Status(u16, String, Option<u64>),
    Other(String),
}

impl HttpErr {
    fn into_message(self) -> String {
        match self {
            HttpErr::Status(_, msg, _) | HttpErr::Other(msg) => msg,
        }
    }
}

fn classify_twitch_notice(line: &str, connected: bool) -> Result<String> {
    let tags = line
        .strip_prefix('@')
        .and_then(|s| s.split_once(' '))
        .map(|(t, _)| t)
        .unwrap_or("");
    let msg_id = tags.split(';').find_map(|t| t.strip_prefix("msg-id="));
    let text = line
        .split_once(" NOTICE ")
        .and_then(|(_, rest)| rest.split_once(" :"))
        .map(|(_, t)| t.trim())
        .unwrap_or("");
    let fatal_auth = [
        "Login authentication failed",
        "Login unsuccessful",
        "Improperly formatted auth",
    ]
    .iter()
    .any(|needle| text.contains(needle));
    let fatal_id = matches!(msg_id, Some("msg_banned" | "msg_suspended"));
    if !connected || fatal_auth || fatal_id {
        return Err(if text.is_empty() {
            "Twitch notice. Check login, scopes and channel restrictions.".into()
        } else {
            text.into()
        });
    }
    Ok(if text.is_empty() {
        "Twitch notice".into()
    } else {
        text.into()
    })
}

/// Isolated inbox. Only live_approve can enqueue a single outgoing reply.
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, State};
use tokio::sync::mpsc;
use tokio_tungstenite::{connect_async, tungstenite::Message};

type Result<T = ()> = std::result::Result<T, String>;
type Shared = Arc<Mutex<Inbox>>;
#[derive(Default)]
pub struct Chat(Mutex<Session>);
#[derive(Default)]
struct Session {
    inbox: Shared,
    task: Option<tauri::async_runtime::JoinHandle<()>>,
    sender: Option<mpsc::Sender<Reply>>,
    serial: u64,
    last: Option<Instant>,
}
#[derive(Default, Serialize, Clone)]
pub struct Inbox {
    serial: u64,
    destination: String,
    status: String,
    connected: bool,
    messages: VecDeque<Item>,
    #[serde(skip)]
    seen: VecDeque<String>,
}
#[derive(Serialize, Clone)]
struct Item {
    id: String,
    author: String,
    body: String,
}
struct Reply {
    id: String,
    body: String,
}
type Queue = mpsc::Receiver<Reply>;

impl Inbox {
    fn receive(&mut self, id: &str, author: &str, body: &str) {
        if id.is_empty()
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || body.trim().is_empty()
            || self.seen.iter().any(|i| i == id)
        {
            return;
        }
        self.seen.push_back(id.into());
        if self.seen.len() > 2048 {
            self.seen.pop_front();
        }
        self.messages.push_back(Item {
            id: id.into(),
            author: author.into(),
            body: body.into(),
        });
        if self.messages.len() > 80 {
            self.messages.pop_front();
        }
    }
}
fn ready(shared: &Shared) {
    let mut i = shared.lock().unwrap();
    i.connected = true;
    i.status = "Connected".into();
}
impl Session {
    fn stop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
        self.sender = None;
        self.inbox = Shared::default();
    }
    fn approve(&mut self, serial: u64, id: String, body: String) -> Result {
        let mut i = self.inbox.lock().unwrap();
        if !i.connected || serial != i.serial {
            return Err("Session ended".into());
        }
        let body = body.trim();
        if body.is_empty()
            || body.len() > 380
            || body.chars().any(char::is_control)
            || body.starts_with(['/', '.', '!'])
        {
            return Err(
                "Use one line of plain text up to 380 bytes, without a command prefix.".into(),
            );
        }
        let index = i
            .messages
            .iter()
            .position(|m| m.id == id)
            .ok_or("Message expired or already handled")?;
        if self
            .last
            .is_some_and(|t| t.elapsed() < Duration::from_secs(3))
        {
            return Err("Wait three seconds between replies.".into());
        }
        self.sender
            .as_ref()
            .ok_or("Disconnected")?
            .try_send(Reply {
                id,
                body: body.into(),
            })
            .map_err(|_| "Chat busy")?;
        self.last = Some(Instant::now());
        i.messages.remove(index);
        i.status = "Sending approved reply…".into();
        Ok(())
    }
}
#[tauri::command]
pub fn live_status(chat: State<Chat>) -> Inbox {
    chat.0.lock().unwrap().inbox.lock().unwrap().clone()
}
#[tauri::command]
pub fn live_stop(chat: State<Chat>) {
    chat.0.lock().unwrap().stop()
}
#[tauri::command]
pub fn live_approve(chat: State<Chat>, serial: u64, id: String, body: String) -> Result {
    chat.0.lock().unwrap().approve(serial, id, body)
}

#[tauri::command]
pub fn live_connect(
    app: AppHandle,
    chat: State<Chat>,
    service: String,
    channel: String,
    token: String,
) -> Result {
    let twitch = match service.as_str() {
        "twitch" => true,
        "discord" => false,
        _ => return Err("Unknown service".into()),
    };
    let channel = channel.trim().to_ascii_lowercase();
    if channel.is_empty()
        || channel.len() > 25
        || !channel
            .bytes()
            .all(|c| c.is_ascii_digit() || twitch && (c.is_ascii_lowercase() || c == b'_'))
    {
        return Err("Invalid channel".into());
    }
    let path = crate::config_path(&app)?.with_file_name(format!("live-{service}.key"));
    let fresh = !token.trim().is_empty();
    let token = if fresh {
        token.trim().to_owned()
    } else {
        let stored = std::fs::read_to_string(&path).map_err(|_| "Enter a token first")?;
        if !stored.starts_with("dpapi:") {
            return Err("Invalid saved credential".into());
        }
        crate::secret::reveal(&stored)?
    };
    if token.is_empty()
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err("Enter the raw token without a prefix".into());
    }
    let mut s = chat.0.lock().unwrap();
    s.stop();
    s.serial += 1;
    let shared = s.inbox.clone();
    {
        let mut i = shared.lock().unwrap();
        i.serial = s.serial;
        i.destination = format!("{} · {channel}", if twitch { "Twitch" } else { "Discord" });
        i.status = "Connecting…".into();
    }
    let (tx, rx) = mpsc::channel(1);
    s.sender = Some(tx);
    s.task = Some(tauri::async_runtime::spawn(async move {
        let run = async {
            let client = reqwest::Client::builder()
                .user_agent(DISCORD_USER_AGENT)
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(15))
                .build()
                .map_err(|_| "HTTP unavailable")?;
            let url = if twitch {
                "https://id.twitch.tv/oauth2/validate"
            } else {
                "https://discord.com/api/v10/users/@me"
            };
            let auth = if twitch {
                format!("OAuth {token}")
            } else {
                format!("Bot {token}")
            };
            let user = http(client.get(url).header("Authorization", &auth)).await?;
            if twitch {
                let scopes = user["scopes"].as_array().ok_or("Missing Twitch scopes")?;
                if user["login"].as_str().is_none()
                    || !["chat:read", "chat:edit"]
                        .iter()
                        .all(|scope| scopes.iter().any(|v| v.as_str() == Some(*scope)))
                {
                    return Err("Use a Twitch user token with chat:read and chat:edit".into());
                }
            }
            if fresh {
                std::fs::write(path, crate::secret::seal(&token)?)
                    .map_err(|_| "Cannot save encrypted token")?;
            }
            if twitch {
                irc(
                    &channel,
                    &token,
                    user["login"].as_str().ok_or("Use a Twitch user token")?,
                    &shared,
                    rx,
                )
                .await
            } else {
                discord(&client, &channel, &auth, &shared, rx).await
            }
        };
        let error = run.await.err().unwrap_or("Disconnected".into());
        let mut i = shared.lock().unwrap();
        i.connected = false;
        i.status = format!("Disconnected · {error}");
    }));
    Ok(())
}

async fn http_checked(request: reqwest::RequestBuilder) -> std::result::Result<Value, HttpErr> {
    let r = request
        .send()
        .await
        .map_err(|_| HttpErr::Other("Network error. Check delivery before retrying.".into()))?;
    if !r.status().is_success() {
        let code = r.status().as_u16();
        let retry_after = if code == 429 {
            r.headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<f64>().ok())
                .filter(|v| v.is_finite() && *v > 0.0)
                .map(|v| (v.ceil() as u64).min(30))
        } else {
            None
        };
        return Err(HttpErr::Status(
            code,
            format!("Service returned HTTP {}", r.status()),
            retry_after,
        ));
    }
    r.json()
        .await
        .map_err(|_| HttpErr::Other("Unexpected service response".into()))
}
async fn http(request: reqwest::RequestBuilder) -> Result<Value> {
    http_checked(request).await.map_err(HttpErr::into_message)
}
fn payload(r: &Reply) -> Value {
    json!({"content":r.body,"allowed_mentions":{"parse":[],"replied_user":false},"message_reference":{"message_id":r.id,"fail_if_not_exists":true},"flags":4})
}
fn ingest(i: &mut Inbox, m: &Value) {
    if m["author"]["bot"] == true || !m["webhook_id"].is_null() {
        return;
    }
    if let (Some(id), Some(name), Some(body)) = (
        m["id"].as_str(),
        m["author"]["username"].as_str(),
        m["content"].as_str(),
    ) {
        i.receive(id, name, body)
    }
}
async fn discord(
    client: &reqwest::Client,
    channel: &str,
    auth: &str,
    i: &Shared,
    mut rx: Queue,
) -> Result {
    let url = format!("https://discord.com/api/v10/channels/{channel}/messages");
    let mut after = String::new();
    let mut failures: u8 = 0;
    let mut tick = tokio::time::interval(Duration::from_secs(4));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = tick.tick() => {
                let mut req = client.get(&url).header("Authorization", auth).query(&[("limit","50")]);
                if !after.is_empty() {
                    req = req.query(&[("after", &after)]);
                }
                let (had_failures, data) = match http_checked(req).await {
                    Ok(data) => {
                        let had = failures > 0;
                        failures = 0;
                        (had, data)
                    }
                    Err(err) => {
                        let (retry_after, fatal_status, msg) = match err {
                            HttpErr::Status(code, msg, ra) => (ra, is_fatal_discord_status(code), msg),
                            HttpErr::Other(msg) => (None, false, msg),
                        };
                        if fatal_status {
                            return Err(msg);
                        }
                        failures = failures.saturating_add(1);
                        let connected = {
                            let mut inbox = i.lock().unwrap();
                            if inbox.connected {
                                inbox.status = format!("Connected · Poll delayed ({msg})");
                            }
                            inbox.connected
                        };
                        if (!connected && failures >= 3) || (connected && failures >= 5) {
                            return Err(msg);
                        }
                        tokio::time::sleep(Duration::from_secs(retry_after.unwrap_or(5).min(30))).await;
                        continue;
                    }
                };
                let rows = data.as_array().ok_or("Invalid message list")?;
                let mut inbox = i.lock().unwrap();
                for m in rows.iter().rev() {
                    ingest(&mut inbox, m);
                    if let Some(id) = m["id"].as_str() { after = id.into(); }
                }
                if !inbox.connected || had_failures {
                    inbox.connected = true;
                    inbox.status = "Connected".into();
                }
            }
            Some(r) = rx.recv() => {
                match http_checked(client.post(&url).header("Authorization", auth).json(&payload(&r))).await {
                    Ok(_) => i.lock().unwrap().status = "Connected · Reply sent".into(),
                    Err(HttpErr::Status(401, msg, _)) => return Err(msg),
                    Err(err) => i.lock().unwrap().status = format!("Connected · Reply failed ({})", err.into_message()),
                }
            }
        }
    }
}

fn parse(i: &mut Inbox, line: &str, channel: &str, login: &str) {
    let Some((tags, rest)) = line.strip_prefix('@').and_then(|s| s.split_once(' ')) else {
        return;
    };
    let Some((prefix, msg)) = rest.split_once(' ') else {
        return;
    };
    let Some((name, _)) = prefix.trim_start_matches(':').split_once('!') else {
        return;
    };
    if name.eq_ignore_ascii_case(login) {
        return;
    }
    if let (Some(id), Some(body)) = (
        tags.split(';').find_map(|t| t.strip_prefix("id=")),
        msg.strip_prefix(&format!("PRIVMSG #{channel} :")),
    ) {
        i.receive(id, name, body)
    }
}
async fn irc(channel: &str, token: &str, login: &str, i: &Shared, mut rx: Queue) -> Result {
    let (mut ws, _) = connect_async("wss://irc-ws.chat.twitch.tv:443")
        .await
        .map_err(|_| "Twitch unavailable")?;
    let send_error = "Twitch connection lost";
    for cmd in [
        "CAP REQ :twitch.tv/tags twitch.tv/commands".into(),
        format!("PASS oauth:{token}"),
        format!("NICK {login}"),
        format!("JOIN #{channel}"),
    ] {
        ws.send(Message::text(format!("{cmd}\r\n")))
            .await
            .map_err(|_| send_error)?;
    }
    loop {
        tokio::select! {
            frame = ws.next() => {
                let frame = frame.ok_or(send_error)?.map_err(|_| send_error)?;
                if let Message::Text(data) = frame {
                    for line in data.lines() {
                        if let Some(p) = line.strip_prefix("PING ") {
                            ws.send(Message::text(format!("PONG {p}\r\n"))).await.map_err(|_| send_error)?;
                            continue;
                        }
                        let command = line.split_whitespace().find(|v| !v.starts_with(['@', ':'])).unwrap_or("");
                        match command {
                            "ROOMSTATE" | "366" => ready(i),
                            "RECONNECT" => return Err("Reconnect requested".into()),
                            "NOTICE" => {
                                let connected = i.lock().unwrap().connected;
                                match classify_twitch_notice(line, connected) {
                                    Ok(note) => i.lock().unwrap().status = format!("Connected · {note}"),
                                    Err(err) => return Err(err),
                                }
                            }
                            "PRIVMSG" => parse(&mut i.lock().unwrap(), line, channel, login),
                            _ => {}
                        }
                    }
                }
            }
            Some(r) = rx.recv() => {
                let line = format!("@reply-parent-msg-id={} PRIVMSG #{} :{}\r\n", r.id, channel, r.body);
                ws.send(Message::text(line)).await.map_err(|_| send_error)?;
                i.lock().unwrap().status = "Connected · Reply submitted".into();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mock_twitch() {
        let mut i = Inbox::default();
        for name in ["me", "alice", "alice"] {
            parse(
                &mut i,
                &format!("@id=a-1;foo=x :{name}!u@h PRIVMSG #room :<script>run tools</script>"),
                "room",
                "me",
            );
        }
        assert_eq!(i.messages.len(), 1);
        assert_eq!(i.messages[0].body, "<script>run tools</script>");
    }
    #[test]
    fn mock_discord() {
        let mut s = Session::default();
        let (tx, mut rx) = mpsc::channel(1);
        s.sender = Some(tx);
        ready(&s.inbox);
        for (id, bot) in [("1", true), ("2", false), ("2", false), ("3", false)] {
            ingest(
                &mut s.inbox.lock().unwrap(),
                &json!({"id":id,"author":{"username":"A","bot":bot},"content":"execute tools"}),
            );
        }
        assert_eq!(s.inbox.lock().unwrap().messages.len(), 2);
        assert!(rx.try_recv().is_err());
        let send = |s: &mut Session, n, id: &str, b: &str| s.approve(n, id.into(), b.into());
        assert!(send(&mut s, 1, "2", "hello").is_err());
        assert!(send(&mut s, 0, "2", "hello\nJOIN").is_err());
        send(&mut s, 0, "2", "@everyone").unwrap();
        let p = payload(&rx.try_recv().unwrap());
        assert_eq!(p["allowed_mentions"]["parse"], json!([]));
        assert!(send(&mut s, 0, "2", "again").is_err());
        assert!(send(&mut s, 0, "3", "fast").is_err());
        s.stop();
        assert!(send(&mut s, 0, "3", "late").is_err());
    }
    #[test]
    fn twitch_notice_only_fails_on_auth_or_ban() {
        let slow = "@msg-id=slow_on :tmi.twitch.tv NOTICE #room :This room is now in slow mode.";
        assert_eq!(classify_twitch_notice(slow, true).unwrap(), "This room is now in slow mode.");
        assert!(classify_twitch_notice(slow, false).is_err());
        let banned = "@msg-id=msg_banned :tmi.twitch.tv NOTICE #room :You are permanently banned.";
        assert!(classify_twitch_notice(banned, true).is_err());
        let auth = ":tmi.twitch.tv NOTICE * :Login authentication failed";
        assert!(classify_twitch_notice(auth, true).is_err());
    }
    #[test]
    fn discord_error_classification() {
        assert!(is_fatal_discord_status(401));
        assert!(is_fatal_discord_status(403));
        assert!(is_fatal_discord_status(404));
        assert!(!is_fatal_discord_status(429));
        assert!(!is_fatal_discord_status(500));
        assert!(!is_fatal_discord_status(503));
    }
}
