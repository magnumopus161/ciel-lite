//! Hearing the computer's own audio, to comment on a video or a game.
//! Captured with WASAPI process loopback that leaves out our own process tree,
//! so the companion never hears its own voice. Audio stays in memory only.

use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use tauri::{App, AppHandle, Emitter, Manager, State};
use wasapi::{AudioClient, Direction, SampleType, StreamMode, WaveFormat};

const RATE: usize = 16_000;
/// 100 ms of audio.
const BLOCK: usize = RATE / 10;
/// RMS (of full scale) below which a block counts as silence.
const QUIET: f32 = 0.01;
/// A window ends after this many quiet blocks in a row, or at this length.
const PAUSE_BLOCKS: usize = 8;
const MAX_BLOCKS: usize = 100;
/// Windows with less sound than this are dropped without calling any server.
const MIN_VOICED_BLOCKS: usize = 15;

/// What is gathered before the model is asked, and how rarely it is asked.
const PIECES: usize = 3;
const MAX_CHARS: usize = 600;
const GATHER: Duration = Duration::from_secs(30);
const COOLDOWN: Duration = Duration::from_secs(180);
const RETRY: Duration = Duration::from_secs(60);

fn loud(block: &[i16]) -> bool {
    let sum: f32 = block.iter().map(|&s| (f32::from(s) / 32768.0).powi(2)).sum();
    (sum / block.len().max(1) as f32).sqrt() >= QUIET
}

/// Cuts a stream of blocks into windows of sound.
#[derive(Default)]
struct Segmenter {
    samples: Vec<i16>,
    blocks: usize,
    voiced: usize,
    quiet_run: usize,
}

impl Segmenter {
    /// Returns a finished window worth transcribing.
    fn push(&mut self, block: &[i16]) -> Option<Vec<i16>> {
        let sound = loud(block);
        if !sound && self.voiced == 0 {
            return None;
        }
        self.samples.extend_from_slice(block);
        self.blocks += 1;
        self.voiced += usize::from(sound);
        self.quiet_run = if sound { 0 } else { self.quiet_run + 1 };
        if self.quiet_run < PAUSE_BLOCKS && self.blocks < MAX_BLOCKS {
            return None;
        }
        let done = std::mem::take(self);
        (done.voiced >= MIN_VOICED_BLOCKS).then_some(done.samples)
    }
}

/// Collects transcripts and releases them sparingly.
#[derive(Default)]
struct Collector {
    text: String,
    pieces: usize,
    since: Option<Instant>,
    resting_until: Option<Instant>,
}

impl Collector {
    /// While resting nothing is transcribed, which also spares the STT server.
    fn resting(&self, now: Instant) -> bool {
        self.resting_until.is_some_and(|until| now < until)
    }

    fn add(&mut self, now: Instant, heard: &str) {
        let heard = heard.trim();
        if heard.is_empty() {
            return;
        }
        if !self.text.is_empty() {
            self.text.push('\n');
        }
        self.text.push_str(heard);
        self.pieces += 1;
        self.since.get_or_insert(now);
    }

    fn take(&mut self, now: Instant) -> Option<String> {
        let since = self.since?;
        if self.pieces < PIECES && self.text.len() < MAX_CHARS && now.duration_since(since) < GATHER {
            return None;
        }
        let text: String = self.text.chars().take(MAX_CHARS).collect();
        *self = Collector { resting_until: Some(now + COOLDOWN), ..Default::default() };
        Some(text)
    }
}

/// Mono 16-bit PCM WAV.
fn wav(samples: &[i16]) -> Vec<u8> {
    let size = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + samples.len() * 2);
    out.extend(b"RIFF");
    out.extend((36 + size).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16u32.to_le_bytes());
    out.extend([1, 0, 1, 0]); // PCM, mono
    out.extend((RATE as u32).to_le_bytes());
    out.extend((RATE as u32 * 2).to_le_bytes());
    out.extend([2, 0, 16, 0]); // block size, bits
    out.extend(b"data");
    out.extend(size.to_le_bytes());
    out.extend(samples.iter().flat_map(|s| s.to_le_bytes()));
    out
}

#[derive(Default, Clone)]
pub struct Enabled(Arc<AtomicBool>);

impl Enabled {
    fn get(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

#[tauri::command]
pub fn set_hearing(state: State<Enabled>, enabled: bool) {
    state.0.store(enabled, Ordering::Relaxed);
}

fn window_visible(app: &AppHandle) -> bool {
    app.get_webview_window("main")
        .is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
}

fn should_inject_silence(idle: bool, drained: bool, buffered_bytes: usize) -> bool {
    idle && !drained && buffered_bytes < BLOCK * 2
}

/// Captures until switched off. Everything but our own process tree is heard.
fn listen(app: &AppHandle, enabled: &Enabled, collector: &mut Collector) -> Result<(), String> {
    let failed = |e: wasapi::WasapiError| format!("cannot hear the computer's audio: {e}");
    let format = WaveFormat::new(16, 16, SampleType::Int, RATE, 1, None);
    let mut client = AudioClient::new_application_loopback_client(std::process::id(), false).map_err(failed)?;
    let mode = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 };
    client.initialize_client(&format, Direction::Capture, mode, None).map_err(failed)?;
    let event = client.set_get_eventhandle().map_err(failed)?;
    let capture = client.get_audiocaptureclient().map_err(failed)?;
    client.start_stream().map_err(failed)?;

    let mut bytes = VecDeque::new();
    let mut segmenter = Segmenter::default();
    let mut in_flight: Option<(
        tokio::sync::oneshot::Receiver<Result<String, String>>,
        tauri::async_runtime::JoinHandle<()>,
    )> = None;
    let poll_done = |in_flight: &mut Option<(
        tokio::sync::oneshot::Receiver<Result<String, String>>,
        tauri::async_runtime::JoinHandle<()>,
    )>,
                         collector: &mut Collector|
     -> Result<(), String> {
        let outcome = if let Some((rx, _)) = in_flight.as_mut() {
            match rx.try_recv() {
                Ok(res) => Some(Ok(res)),
                Err(tokio::sync::oneshot::error::TryRecvError::Closed) => Some(Err(())),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty) => None,
            }
        } else {
            None
        };
        if let Some(outcome) = outcome {
            in_flight.take();
            match outcome {
                Ok(Ok(text)) => {
                    if enabled.get() && window_visible(app) {
                        collector.add(Instant::now(), &text);
                    }
                }
                Ok(Err(err)) => return Err(err),
                Err(()) => {}
            }
        }
        if let Some(text) = collector.take(Instant::now()) {
            if enabled.get() && window_visible(app) {
                let _ = app.emit("heard", text);
            }
        }
        Ok(())
    };
    let result = (|| {
        while enabled.get() && window_visible(app) {
            poll_done(&mut in_flight, collector)?;
            // Nothing playing means no events; that counts as silence.
            let idle = event.wait_for_event(500).is_err();
            let mut drained = false;
            while capture.get_next_packet_size().map_err(failed)?.unwrap_or(0) > 0 {
                capture.read_from_device_to_deque(&mut bytes).map_err(failed)?;
                drained = true;
            }
            if should_inject_silence(idle, drained, bytes.len()) {
                bytes.extend(std::iter::repeat_n(0u8, BLOCK * 2 * 5));
            }
            while bytes.len() >= BLOCK * 2 {
                if !enabled.get() || !window_visible(app) {
                    break;
                }
                let raw: Vec<u8> = bytes.drain(..BLOCK * 2).collect();
                let block: Vec<i16> = raw.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
                if collector.resting(Instant::now()) || in_flight.is_some() {
                    segmenter = Segmenter::default();
                    continue;
                }
                let Some(window) = segmenter.push(&block) else { continue };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let app_handle = app.clone();
                let audio = wav(&window);
                let handle = tauri::async_runtime::spawn(async move {
                    let _ = tx.send(crate::voice::hear(app_handle, audio).await);
                });
                in_flight = Some((rx, handle));
            }
            poll_done(&mut in_flight, collector)?;
        }
        Ok(())
    })();
    if let Some((_, handle)) = in_flight.take() {
        handle.abort();
    }
    let _ = client.stop_stream();
    result
}

pub fn start(app: &mut App) {
    let enabled = Enabled::default();
    app.manage(enabled.clone());
    let app = app.handle().clone();
    std::thread::spawn(move || {
        let _ = wasapi::initialize_mta();
        // Kept across off/on, so toggling does not skip the cooldown.
        let mut collector = Collector::default();
        loop {
            std::thread::sleep(Duration::from_secs(1));
            if !enabled.get() || !window_visible(&app) {
                collector = Collector { resting_until: collector.resting_until, ..Default::default() };
                continue;
            }
            if let Err(error) = listen(&app, &enabled, &mut collector) {
                let _ = app.emit("hearing-error", error);
                let retry = Instant::now() + RETRY;
                while enabled.get() && window_visible(&app) && Instant::now() < retry {
                    std::thread::sleep(Duration::from_secs(1));
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const TONE: [i16; BLOCK] = [3000; BLOCK];
    const HUSH: [i16; BLOCK] = [0; BLOCK];

    fn feed(segmenter: &mut Segmenter, block: &[i16], times: usize) -> Vec<Vec<i16>> {
        (0..times).filter_map(|_| segmenter.push(block)).collect()
    }

    #[test]
    fn silence_and_short_blips_never_become_a_window() {
        let mut segmenter = Segmenter::default();
        assert!(feed(&mut segmenter, &HUSH, 500).is_empty());
        assert!(segmenter.samples.is_empty(), "silence is not even buffered");
        assert!(feed(&mut segmenter, &TONE, 5).is_empty());
        assert!(feed(&mut segmenter, &HUSH, 20).is_empty());
    }

    #[test]
    fn a_window_ends_at_a_pause_or_at_the_length_limit() {
        let mut segmenter = Segmenter::default();
        assert!(feed(&mut segmenter, &TONE, 20).is_empty());
        let windows = feed(&mut segmenter, &HUSH, 20);
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].len(), 28 * BLOCK);
        assert_eq!(feed(&mut segmenter, &TONE, 250).len(), 2);
    }

    #[test]
    fn transcripts_are_gathered_then_the_collector_rests() {
        let start = Instant::now();
        let mut collector = Collector::default();
        assert_eq!(collector.take(start), None);
        collector.add(start, "  ");
        collector.add(start, "một");
        collector.add(start, "hai");
        assert_eq!(collector.take(start), None);
        collector.add(start, "ba");
        assert_eq!(collector.take(start).as_deref(), Some("một\nhai\nba"));
        assert!(collector.resting(start + Duration::from_secs(1)));
        assert!(!collector.resting(start + COOLDOWN));
        collector.add(start + COOLDOWN, "một mình");
        assert_eq!(collector.take(start + COOLDOWN), None);
        assert!(collector.take(start + COOLDOWN + GATHER).is_some(), "one line is enough after a while");
    }

    #[test]
    fn wav_header_matches_the_data() {
        let out = wav(&[1, -1]);
        assert_eq!((&out[..4], out.len()), (&b"RIFF"[..], 48));
        assert_eq!(u32::from_le_bytes(out[24..28].try_into().unwrap()), 16_000);
        assert_eq!(u32::from_le_bytes(out[40..44].try_into().unwrap()), 4);
    }

    #[test]
    fn residual_partial_bytes_still_inject_silence() {
        assert!(should_inject_silence(true, false, 0));
        assert!(should_inject_silence(true, false, 1600));
        assert!(!should_inject_silence(true, true, 1600));
        assert!(!should_inject_silence(true, false, BLOCK * 2));
        assert!(!should_inject_silence(false, false, 0));
    }

    /// Opens the real loopback stream; run by hand with `cargo test -- --ignored`.
    #[test]
    #[ignore = "needs an audio device"]
    fn process_loopback_opens_on_this_machine() {
        let _ = wasapi::initialize_mta();
        let format = WaveFormat::new(16, 16, SampleType::Int, RATE, 1, None);
        let mut client = AudioClient::new_application_loopback_client(std::process::id(), false).unwrap();
        let mode = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 };
        client.initialize_client(&format, Direction::Capture, mode, None).unwrap();
        client.set_get_eventhandle().unwrap();
        client.get_audiocaptureclient().unwrap();
        client.start_stream().unwrap();
        client.stop_stream().unwrap();
    }
}
