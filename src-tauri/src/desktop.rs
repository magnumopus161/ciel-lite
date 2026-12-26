//! Living in the background: tray icon, show/hide hotkey and start-with-Windows.

use std::ptr;

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Manager,
};
use windows_sys::Win32::{
    System::Registry::{RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ},
    UI::{
        Input::KeyboardAndMouse::{RegisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT},
        WindowsAndMessaging::{GetMessageW, MSG, WM_HOTKEY},
    },
};

const HOTKEY: u8 = b'H';
const HOTKEY_NAME: &str = "Ctrl+Alt+H";
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "ciel-lite";

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// The command stored under `key`, if any.
fn startup_command(key: &str) -> Option<String> {
    let (key, value) = (wide(key), wide(RUN_VALUE));
    let mut buffer = [0u16; 1024];
    let mut bytes = size_of_val(&buffer) as u32;
    // SAFETY: the strings are null-terminated and `bytes` is the size of `buffer`.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_SZ,
            ptr::null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    (status == 0).then(|| String::from_utf16_lossy(&buffer[..(bytes as usize / 2).saturating_sub(1)]))
}

/// Writes the command under `key`, or removes it for `None`.
fn set_startup_command(key: &str, command: Option<&str>) -> bool {
    let (key, value) = (wide(key), wide(RUN_VALUE));
    // SAFETY: the strings are null-terminated and the size matches `data`.
    unsafe {
        match command {
            Some(command) => {
                let data = wide(command);
                let bytes = size_of_val(data.as_slice()) as u32;
                RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), value.as_ptr(), REG_SZ, data.as_ptr().cast(), bytes) == 0
            }
            None => RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), value.as_ptr()) == 0,
        }
    }
}

fn own_command() -> Option<String> {
    Some(format!("\"{}\"", std::env::current_exe().ok()?.display()))
}

/// On only when Windows would start this very executable.
fn starts_with_windows() -> bool {
    let own = own_command();
    own.is_some() && startup_command(RUN_KEY) == own
}

fn toggle(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
        let _ = window.hide();
    } else {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn start(app: &mut App) -> tauri::Result<()> {
    let label = format!("Hiện / ẩn ({HOTKEY_NAME})");
    let show = MenuItem::with_id(app, "toggle", &label, true, None::<&str>)?;
    // A debug build needs the dev server, so starting it with Windows would show nothing.
    let startup_label = if cfg!(debug_assertions) {
        "Khởi động cùng Windows (chỉ bản release)"
    } else {
        "Khởi động cùng Windows"
    };
    let startup = CheckMenuItem::with_id(
        app,
        "startup",
        startup_label,
        !cfg!(debug_assertions),
        starts_with_windows(),
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Thoát", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &startup, &separator, &quit])?;

    let mut tray = TrayIconBuilder::new()
        .tooltip("ciel-lite")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "toggle" => toggle(app),
            "startup" => {
                // The click has already flipped the tick; show what the registry really says.
                let wanted = startup.is_checked().unwrap_or(false);
                set_startup_command(RUN_KEY, own_command().filter(|_| wanted).as_deref());
                let _ = startup.set_checked(starts_with_windows());
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                toggle(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;

    // Hotkeys arrive on the thread that registered them, so it gets its own loop.
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        let modifiers = MOD_CONTROL | MOD_ALT | MOD_NOREPEAT;
        // SAFETY: a thread hotkey needs no window.
        if unsafe { RegisterHotKey(ptr::null_mut(), 1, modifiers, HOTKEY.into()) } == 0 {
            let _ = show.set_text(format!("Hiện / ẩn ({HOTKEY_NAME} đang bị app khác dùng)"));
            return;
        }
        // SAFETY: MSG is plain data that GetMessageW fills in.
        let mut message: MSG = unsafe { std::mem::zeroed() };
        while unsafe { GetMessageW(&mut message, ptr::null_mut(), 0, 0) } > 0 {
            if message.message == WM_HOTKEY {
                toggle(&handle);
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::System::Registry::RegDeleteKeyW;

    #[test]
    fn startup_command_is_off_until_written_and_off_again_when_removed() {
        // A throwaway key, never the real Run key.
        let key = format!(r"Software\ciel-lite-test-{}", std::process::id());
        assert_eq!(startup_command(&key), None);
        assert!(set_startup_command(&key, Some(r#""C:\a b\ciel-lite.exe""#)));
        assert_eq!(startup_command(&key).as_deref(), Some(r#""C:\a b\ciel-lite.exe""#));
        assert!(set_startup_command(&key, None));
        assert_eq!(startup_command(&key), None);
        // SAFETY: a null-terminated name of the key created above.
        assert_eq!(unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, wide(&key).as_ptr()) }, 0);
    }
}
