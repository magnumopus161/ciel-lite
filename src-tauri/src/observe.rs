//! Cheap screen-change detection. Nothing is written to disk.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use tauri::{App, Emitter, Manager, State, WebviewWindow};
use xcap::Monitor;

const INTERVAL: Duration = Duration::from_secs(15);

const COLUMNS: u32 = 64;
const ROWS: u32 = 36;

const THRESHOLD: f64 = 0.12;
const COOLDOWN: Duration = Duration::from_secs(300);

/// Grayscale cells; `None` marks cells covered by our own window.
type Thumb = Vec<Option<u8>>;

/// Averages 4x4 sample points per cell; `skip` is (left, top, right, bottom) in image pixels.
fn thumbnail(width: u32, height: u32, skip: Option<(i64, i64, i64, i64)>, luma: impl Fn(u32, u32) -> u8) -> Thumb {
    if width == 0 || height == 0 {
        return Vec::new();
    }
    let mut cells = Vec::with_capacity((COLUMNS * ROWS) as usize);
    for row in 0..ROWS {
        for column in 0..COLUMNS {
            let (x0, x1) = (column * width / COLUMNS, (column + 1) * width / COLUMNS);
            let (y0, y1) = (row * height / ROWS, (row + 1) * height / ROWS);
            let covered = skip.is_some_and(|(left, top, right, bottom)| {
                i64::from(x0) < right && i64::from(x1) > left && i64::from(y0) < bottom && i64::from(y1) > top
            });
            cells.push((!covered).then(|| {
                let sum: u32 = (0..16)
                    .map(|i| {
                        let x = x0 + (x1 - x0) * (i % 4 * 2 + 1) / 8;
                        let y = y0 + (y1 - y0) * (i / 4 * 2 + 1) / 8;
                        u32::from(luma(x.min(width - 1), y.min(height - 1)))
                    })
                    .sum();
                (sum / 16) as u8
            }));
        }
    }
    cells
}

/// Largest share of visibly different cells on any one monitor.
fn changed(a: &[Thumb], b: &[Thumb]) -> f64 {
    if a.len() != b.len() {
        return 1.0;
    }
    a.iter()
        .zip(b)
        .map(|(a, b)| {
            let pairs = a.iter().zip(b).filter_map(|(a, b)| Some(((*a)?, (*b)?)));
            let (different, total) = pairs.fold((0u32, 0u32), |(different, total), (a, b)| {
                (different + u32::from(a.abs_diff(b) > 24), total + 1)
            });
            f64::from(different) / f64::from(total.max(1))
        })
        .fold(0.0, f64::max)
}

#[derive(Default)]
struct Observer {
    reference: Option<Vec<Thumb>>,
    previous: Vec<Thumb>,
    last_call: Option<Instant>,
}

impl Observer {
    /// True when the model should look: the screen settled on something new and the cooldown is over.
    fn step(&mut self, now: Instant, sample: Vec<Thumb>) -> bool {
        let Some(reference) = &self.reference else {
            self.reference = Some(sample.clone());
            self.previous = sample;
            return false;
        };
        let call = changed(&self.previous, &sample) < THRESHOLD
            && changed(reference, &sample) >= THRESHOLD
            && self.last_call.is_none_or(|last| now.duration_since(last) >= COOLDOWN);
        if call {
            self.reference = Some(sample.clone());
            self.last_call = Some(now);
        }
        self.previous = sample;
        call
    }
}

#[derive(Default, Clone)]
pub struct Enabled(Arc<AtomicBool>);

#[tauri::command]
pub fn set_observe(state: State<Enabled>, enabled: bool) {
    state.0.store(enabled, Ordering::Relaxed);
}

/// Thumbnails of every monitor, leaving out the area under our own window.
fn sample(window: &WebviewWindow) -> Result<Vec<Thumb>, String> {
    let position = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let failed = |e: xcap::XCapError| format!("cannot capture the screen: {e}");
    Monitor::all()
        .map_err(failed)?
        .iter()
        .map(|monitor| {
            let shot = monitor.capture_image().map_err(failed)?;
            if shot.width() == 0 || shot.height() == 0 {
                return Err("cannot capture the screen: empty frame".into());
            }
            let left = i64::from(position.x) - i64::from(monitor.x().map_err(failed)?);
            let top = i64::from(position.y) - i64::from(monitor.y().map_err(failed)?);
            let own = (left, top, left + i64::from(size.width), top + i64::from(size.height));
            Ok(thumbnail(shot.width(), shot.height(), Some(own), |x, y| {
                let [r, g, b, _] = shot.get_pixel(x, y).0;
                ((u32::from(r) * 3 + u32::from(g) * 6 + u32::from(b)) / 10) as u8
            }))
        })
        .collect()
}

pub fn start(app: &mut App) {
    let enabled = Enabled::default();
    app.manage(enabled.clone());
    let Some(window) = app.get_webview_window("main") else { return };
    std::thread::spawn(move || {
        let mut observer = Observer::default();
        let mut next = Instant::now();
        loop {
            std::thread::sleep(Duration::from_secs(1));
            if !enabled.0.load(Ordering::Relaxed) {
                // Forget the baseline and cooldown while off.
                observer = Observer::default();
                next = Instant::now();
                continue;
            }
            // Nobody to talk to while hidden in the tray.
            if Instant::now() < next || !window.is_visible().unwrap_or(true) {
                continue;
            }
            next = Instant::now() + INTERVAL;
            match sample(&window) {
                Ok(thumbs) => {
                    if observer.step(Instant::now(), thumbs) && enabled.0.load(Ordering::Relaxed) {
                        let _ = window.emit("screen-changed", ());
                    }
                }
                Err(error) => {
                    let _ = window.emit("observe-error", error);
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flat(value: u8) -> Vec<Thumb> {
        vec![thumbnail(640, 360, None, |_, _| value)]
    }

    #[test]
    fn small_edits_are_not_a_change_but_a_new_page_is() {
        let typed = vec![thumbnail(640, 360, None, |x, y| if x < 100 && y < 30 { 255 } else { 0 })];
        assert!(changed(&flat(0), &typed) < THRESHOLD);
        assert_eq!(changed(&flat(0), &flat(200)), 1.0);
    }

    #[test]
    fn our_own_window_is_ignored() {
        let skip = Some((0, 0, 320, 360));
        let a = vec![thumbnail(640, 360, skip, |_, _| 0)];
        let b = vec![thumbnail(640, 360, skip, |x, _| if x < 320 { 255 } else { 0 })];
        assert_eq!(changed(&a, &b), 0.0);
    }

    #[test]
    fn a_different_monitor_count_is_a_change() {
        assert_eq!(changed(&flat(0), &[flat(0), flat(0)].concat()), 1.0);
    }

    #[test]
    fn zero_sized_frame_does_not_panic() {
        assert!(thumbnail(0, 100, None, |_, _| 0).is_empty());
        assert!(thumbnail(100, 0, None, |_, _| 0).is_empty());
    }

    #[test]
    fn calls_only_on_a_settled_change_after_cooldown() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let mut observer = Observer::default();
        assert!(!observer.step(at(0), flat(0)), "first sample is the baseline");
        assert!(!observer.step(at(15), flat(0)), "nothing changed");
        assert!(!observer.step(at(30), flat(100)), "still moving");
        assert!(observer.step(at(45), flat(100)), "settled");
        assert!(!observer.step(at(60), flat(200)));
        assert!(!observer.step(at(75), flat(200)), "cooling down");
        assert!(observer.step(at(45) + COOLDOWN, flat(200)), "cooldown over");
    }
}
