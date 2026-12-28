//! Noticing what happens on the desktop: the app or window in front, and what
//! media is playing. Titles are kept in memory only.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::{App, AppHandle, Emitter, Manager, State};
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSessionManager as MediaSessions,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as Playback,
};

const TICK: Duration = Duration::from_secs(3);
/// How long something must stay before it counts.
const DEBOUNCE: Duration = Duration::from_secs(8);
const COOLDOWN: Duration = Duration::from_secs(180);
const MAX_TITLE: usize = 200;

#[derive(Default)]
struct Tracked {
    candidate: Option<(String, Instant)>,
    /// The last settled value, whether or not it was reported.
    known: Option<String>,
}

impl Tracked {
    /// A new value that has settled. The first one seen is only the baseline.
    fn settle(&mut self, now: Instant, value: Option<String>) -> Option<String> {
        let Some(value) = value else {
            self.candidate = None;
            return None;
        };
        match &self.candidate {
            Some((candidate, since)) if *candidate == value => {
                if now.duration_since(*since) < DEBOUNCE || self.known.as_ref() == Some(&value) {
                    return None;
                }
                let first = self.known.is_none();
                self.known = Some(value.clone());
                (!first).then_some(value)
            }
            _ => {
                self.candidate = Some((value, now));
                None
            }
        }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Event {
    kind: &'static str,
    text: String,
}

#[derive(Default)]
struct Watcher {
    window: Tracked,
    media: Tracked,
    last: Option<Instant>,
}

impl Watcher {
    /// Changes during the cooldown are noted and dropped, never queued up.
    fn step(&mut self, now: Instant, window: Option<String>, media: Option<String>) -> Option<Event> {
        let window = self.window.settle(now, window).map(|text| Event { kind: "window", text });
        let media = self.media.settle(now, media).map(|text| Event { kind: "media", text });
        let event = media.or(window)?;
        if self.last.is_some_and(|last| now.duration_since(last) < COOLDOWN) {
            return None;
        }
        self.last = Some(now);
        Some(event)
    }
}

fn clip(text: &str) -> String {
    text.trim().chars().take(MAX_TITLE).collect()
}

/// "app.exe: window title" of the window in front, unless it is our own.
fn front_window() -> Option<String> {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION},
        UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId},
    };
    // SAFETY: plain Win32 queries with buffers whose lengths are passed along.
    unsafe {
        let window = GetForegroundWindow();
        if window.is_null() {
            return None;
        }
        let mut pid = 0;
        GetWindowThreadProcessId(window, &mut pid);
        if pid == 0 || pid == std::process::id() {
            return None;
        }
        let mut title = [0u16; 512];
        let length = GetWindowTextW(window, title.as_mut_ptr(), title.len() as i32).max(0) as usize;
        let title = String::from_utf16_lossy(&title[..length]);
        let mut name = String::new();
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if !process.is_null() {
            let mut path = [0u16; 1024];
            let mut size = path.len() as u32;
            if QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut size) != 0 {
                let path = String::from_utf16_lossy(&path[..size as usize]);
                name = path.rsplit('\\').next().unwrap_or_default().to_string();
            }
            CloseHandle(process);
        }
        let text = match (name.is_empty(), title.trim().is_empty()) {
            (true, true) => return None,
            (true, false) => title,
            (false, true) => name,
            (false, false) => format!("{name}: {title}"),
        };
        Some(clip(&text))
    }
}

/// "artist - title" of what is playing now.
fn now_playing(sessions: &MediaSessions) -> Option<String> {
    let session = sessions.GetCurrentSession().ok()?;
    if session.GetPlaybackInfo().ok()?.PlaybackStatus().ok()? != Playback::Playing {
        return None;
    }
    let media = session.TryGetMediaPropertiesAsync().ok()?.join().ok()?;
    let title = media.Title().ok()?.to_string();
    if title.trim().is_empty() {
        return None;
    }
    let artist = media.Artist().map(|a| a.to_string()).unwrap_or_default();
    Some(clip(&if artist.trim().is_empty() { title } else { format!("{artist} - {title}") }))
}

fn media_sessions() -> Option<MediaSessions> {
    MediaSessions::RequestAsync().ok()?.join().ok()
}

#[derive(Default, Clone)]
pub struct Enabled(Arc<AtomicBool>);

#[tauri::command]
pub fn set_desktop_events(state: State<Enabled>, enabled: bool) {
    state.0.store(enabled, Ordering::Relaxed);
}

fn watch(app: AppHandle, enabled: Enabled) {
    let mut watcher = Watcher::default();
    let mut sessions: Option<MediaSessions> = None;
    loop {
        std::thread::sleep(TICK);
        let visible = app
            .get_webview_window("main")
            .is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false));
        if !enabled.0.load(Ordering::Relaxed) || !visible {
            // Forget what was seen while off or hidden, but keep the cooldown.
            watcher = Watcher { last: watcher.last, ..Default::default() };
            continue;
        }
        if sessions.as_ref().is_some_and(|s| s.GetSessions().is_err()) {
            sessions = None;
        }
        if sessions.is_none() {
            sessions = media_sessions();
        }
        let media = sessions.as_ref().and_then(now_playing);
        if let Some(event) = watcher.step(Instant::now(), front_window(), media) {
            if enabled.0.load(Ordering::Relaxed) {
                let _ = app.emit("desktop-event", event);
            }
        }
    }
}

pub fn start(app: &mut App) {
    let enabled = Enabled::default();
    app.manage(enabled.clone());
    let app = app.handle().clone();
    std::thread::spawn(move || watch(app, enabled));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_settled_changes_are_reported_and_not_the_first() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let mut tracked = Tracked::default();
        let mut see = |seconds, value: &str| tracked.settle(at(seconds), Some(value.into()));
        assert_eq!(see(0, "a"), None);
        assert_eq!(see(9, "a"), None, "baseline");
        assert_eq!(see(12, "b"), None);
        assert_eq!(see(15, "c"), None, "still flicking through");
        assert_eq!(see(18, "c"), None, "not long enough");
        assert_eq!(see(24, "c").as_deref(), Some("c"));
        assert_eq!(see(60, "c"), None, "said once");
    }

    #[test]
    fn events_share_a_cooldown_and_are_not_queued() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let mut watcher = Watcher::default();
        let mut see = |seconds, window: &str| watcher.step(at(seconds), Some(window.into()), None);
        see(0, "a");
        see(9, "a");
        see(12, "b");
        assert_eq!(see(21, "b"), Some(Event { kind: "window", text: "b".into() }));
        see(24, "c");
        assert_eq!(see(33, "c"), None, "cooling down");
        assert_eq!(see(300, "c"), None, "not replayed later");
        see(303, "d");
        assert!(see(312, "d").is_some());
    }

    /// Reads the real foreground window and media session; run by hand.
    #[test]
    #[ignore = "needs a desktop"]
    fn windows_answers_the_queries() {
        assert!(media_sessions().is_some());
        let _ = front_window();
    }
}
