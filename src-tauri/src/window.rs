//! Click-through outside the avatar and UI, and perching on other windows.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use tauri::{App, Emitter, Manager, PhysicalPosition, State, WebviewWindow};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, RECT},
    Graphics::{
        Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS},
        Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST},
    },
    UI::{
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON},
        WindowsAndMessaging::*,
    },
};

const TICK: Duration = Duration::from_millis(50);
/// How close (CSS px) a drop must be to a top edge to perch.
const SNAP: f64 = 60.0;

#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }
}

/// The window to sit on for the anchor point (screen pixels); `windows` is front to back.
fn pick_target(windows: &[(isize, Rect)], x: f64, y: f64, snap: f64) -> Option<(isize, Rect)> {
    for &(id, rect) in windows {
        if (rect.y - y).abs() <= snap && x >= rect.x && x < rect.x + rect.width {
            return Some((id, rect));
        }
        if rect.contains(x, y) {
            return None;
        }
    }
    None
}

/// Before the UI reports its regions, the whole window takes the mouse.
fn hit(rects: &[Rect], x: f64, y: f64) -> bool {
    rects.is_empty() || rects.iter().any(|rect| rect.contains(x, y))
}

/// Our window position that keeps the anchor on the target's top edge, `dx` from its left.
fn follow(target: Rect, dx: f64, anchor: (f64, f64), screen_top: f64) -> Option<(f64, f64)> {
    let y = target.y - anchor.1;
    let x = (target.x + dx).clamp(target.x - anchor.0, target.x + target.width - anchor.0);
    (y >= screen_top).then_some((x, y))
}

#[derive(Default)]
struct Layout {
    /// Clickable areas in CSS pixels of our webview.
    regions: Vec<Rect>,
    /// The point that sits on another window's top edge, CSS pixels.
    anchor: (f64, f64),
    perch_off: bool,
}

#[derive(Default, Clone)]
pub struct Shared(Arc<Mutex<Layout>>);

#[tauri::command]
pub fn set_layout(shared: State<Shared>, regions: Vec<Rect>, anchor: (f64, f64)) {
    if let Ok(mut layout) = shared.0.lock() {
        layout.regions = regions;
        layout.anchor = anchor;
    }
}

#[tauri::command]
pub fn set_perch(shared: State<Shared>, enabled: bool) {
    if let Ok(mut layout) = shared.0.lock() {
        layout.perch_off = !enabled;
    }
}

fn attribute<T>(hwnd: HWND, attribute: i32, value: &mut T) -> bool {
    let size = size_of::<T>() as u32;
    // SAFETY: the pointer and size describe `value`.
    unsafe { DwmGetWindowAttribute(hwnd, attribute as u32, (value as *mut T).cast(), size) == 0 }
}

/// Visible frame of a window we may sit on; `None` for anything else.
fn frame_of(hwnd: HWND) -> Option<Rect> {
    // SAFETY: these calls only read window state and tolerate stale handles.
    unsafe {
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 || IsZoomed(hwnd) != 0 {
            return None;
        }
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if pid == std::process::id() || style & (WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT) != 0 {
            return None;
        }
    }
    let mut cloaked = 0u32;
    if attribute(hwnd, DWMWA_CLOAKED, &mut cloaked) && cloaked != 0 {
        return None;
    }
    let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    if !attribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &mut r) {
        return None;
    }
    let rect = Rect {
        x: r.left.into(),
        y: r.top.into(),
        width: (r.right - r.left).into(),
        height: (r.bottom - r.top).into(),
    };
    (rect.width >= 200.0 && rect.height >= 100.0).then_some(rect)
}

unsafe extern "system" fn collect(hwnd: HWND, list: LPARAM) -> windows_sys::core::BOOL {
    if let Some(rect) = frame_of(hwnd) {
        // SAFETY: `list` is the Vec passed to EnumWindows, alive for the whole call.
        unsafe { &mut *(list as *mut Vec<(isize, Rect)>) }.push((hwnd as isize, rect));
    }
    1
}

fn windows_front_to_back() -> Vec<(isize, Rect)> {
    let mut list: Vec<(isize, Rect)> = Vec::new();
    // SAFETY: `collect` only uses the pointer during this call.
    unsafe { EnumWindows(Some(collect), &mut list as *mut _ as LPARAM) };
    list
}

fn work_top(hwnd: HWND) -> f64 {
    let empty = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        rcMonitor: empty,
        rcWork: empty,
        dwFlags: 0,
    };
    // SAFETY: `info` is initialised with its size.
    unsafe { GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mut info) };
    info.rcWork.top.into()
}

fn mouse_down() -> bool {
    // SAFETY: plain reads of system input state.
    unsafe {
        let button = if GetSystemMetrics(SM_SWAPBUTTON) != 0 { VK_RBUTTON } else { VK_LBUTTON };
        GetAsyncKeyState(button.into()) < 0
    }
}

struct Driver {
    window: WebviewWindow,
    shared: Shared,
    ignoring: bool,
    was_down: bool,
    /// Our position when the button went down on us.
    press: Option<PhysicalPosition<i32>>,
    /// Target window and our horizontal offset from its left edge.
    perch: Option<(isize, f64)>,
    /// Last cursor position sent to the UI, CSS pixels.
    looked: (f64, f64),
}

impl Driver {
    fn tick(&mut self) -> Option<()> {
        if !self.window.is_visible().unwrap_or(false) || self.window.is_minimized().unwrap_or(false) {
            self.was_down = false;
            self.press = None;
            return None;
        }
        let cursor = self.window.cursor_position().ok()?;
        let position = self.window.outer_position().ok()?;
        let scale = self.window.scale_factor().ok()?;
        let looked = ((cursor.x - f64::from(position.x)) / scale, (cursor.y - f64::from(position.y)) / scale);
        // The webview hears nothing from outside the window, so tell the avatar where to look.
        if looked != self.looked {
            self.looked = looked;
            let _ = self.window.emit("cursor", looked);
        }
        let (over, anchor, perch_off) = {
            let layout = self.shared.0.lock().ok()?;
            let (x, y) = looked;
            let anchor = (layout.anchor.0 * scale, layout.anchor.1 * scale);
            (hit(&layout.regions, x, y), anchor, layout.perch_off)
        };
        let down = mouse_down();
        // Never switch in the middle of a click or drag.
        if !down && self.ignoring == over {
            self.window.set_ignore_cursor_events(!over).ok()?;
            self.ignoring = !over;
        }

        let was_perched = self.perch.is_some();
        if down && !self.was_down && over {
            self.press = Some(position);
        }
        self.was_down = down;
        let dragged = self.press.is_some_and(|start| start != position);
        if !down {
            self.press = None;
        }
        if perch_off || anchor == (0.0, 0.0) || (down && dragged) {
            self.perch = None;
        } else if dragged {
            // Just dropped: sit on whatever edge is under the anchor.
            let (x, y) = (f64::from(position.x) + anchor.0, f64::from(position.y) + anchor.1);
            self.perch = pick_target(&windows_front_to_back(), x, y, SNAP * scale)
                .map(|(id, rect)| (id, f64::from(position.x) - rect.x));
        }

        // Follow the target, unless the user is holding us.
        if let Some((id, dx)) = self.perch.filter(|_| self.press.is_none()) {
            let hwnd = id as HWND;
            match frame_of(hwnd).and_then(|rect| follow(rect, dx, anchor, work_top(hwnd))) {
                Some((x, y)) => {
                    let next = PhysicalPosition::new(x.round() as i32, y.round() as i32);
                    if next != position {
                        self.window.set_position(next).ok()?;
                    }
                }
                None => self.perch = None,
            }
        }
        if self.perch.is_some() != was_perched {
            let _ = self.window.emit("perch", !was_perched);
        }
        Some(())
    }
}

pub fn start(app: &mut App) {
    let shared = Shared::default();
    app.manage(shared.clone());
    let Some(window) = app.get_webview_window("main") else { return };
    let mut driver = Driver {
        window,
        shared,
        ignoring: false,
        was_down: false,
        press: None,
        perch: None,
        looked: (0.0, 0.0),
    };
    std::thread::spawn(move || loop {
        std::thread::sleep(TICK);
        driver.tick();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect { x, y, width, height }
    }

    #[test]
    fn only_points_inside_a_rect_are_hit() {
        let rects = [rect(0.0, 0.0, 10.0, 10.0), rect(20.0, 20.0, 5.0, 5.0)];
        assert!(hit(&rects, 22.0, 22.0));
        assert!(!hit(&rects, 15.0, 15.0));
    }

    #[test]
    fn nothing_reported_yet_counts_as_hit_so_the_window_stays_clickable() {
        assert!(hit(&[], 1.0, 1.0));
    }

    #[test]
    fn drops_near_a_top_edge_attach_to_that_window() {
        let windows = [(1, rect(100.0, 500.0, 800.0, 400.0))];
        assert_eq!(pick_target(&windows, 300.0, 540.0, 60.0).map(|w| w.0), Some(1));
        assert_eq!(pick_target(&windows, 300.0, 600.0, 60.0), None);
        assert_eq!(pick_target(&windows, 50.0, 500.0, 60.0), None);
    }

    #[test]
    fn a_window_in_front_hides_the_edge_behind_it() {
        let windows = [(1, rect(0.0, 200.0, 800.0, 600.0)), (2, rect(100.0, 500.0, 400.0, 300.0))];
        assert_eq!(pick_target(&windows, 300.0, 500.0, 60.0), None);
    }

    #[test]
    fn perched_window_follows_the_target_and_stays_over_it() {
        let anchor = (190.0, 400.0);
        assert_eq!(follow(rect(100.0, 500.0, 800.0, 300.0), 50.0, anchor, 0.0), Some((150.0, 100.0)));
        // Target narrowed: keep the anchor above it.
        assert_eq!(follow(rect(100.0, 500.0, 200.0, 300.0), 600.0, anchor, 0.0), Some((110.0, 100.0)));
    }

    #[test]
    fn no_perch_without_room_above_the_target() {
        assert_eq!(follow(rect(0.0, 100.0, 800.0, 300.0), 0.0, (190.0, 400.0), 0.0), None);
    }
}
