use super::*;
use std::{
    ptr::null_mut,
    sync::{mpsc::sync_channel, Mutex},
    thread::JoinHandle,
};
use tauri::Emitter;
use windows::{
    core::BSTR,
    Win32::{System::Com::*, UI::Accessibility::*},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HWND},
    Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
    Security::*,
    System::Threading::*,
    UI::{
        Input::KeyboardAndMouse::{
            RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, VK_BACK,
        },
        WindowsAndMessaging::*,
    },
};

const EM_GETPASSWORDCHAR: u32 = 0x00D2;
const STOP_HOTKEY_ID: i32 = 0x4349;

static HOTKEY: Mutex<Option<(u32, JoinHandle<()>)>> = Mutex::new(None);

pub(super) fn is_blocked_exe(exe: &str) -> bool {
    matches!(
        exe.to_ascii_lowercase().as_str(),
        "consent.exe" | "credentialuibroker.exe" | "logonui.exe" | "winlogon.exe" | "lockapp.exe"
    )
}

pub(super) fn is_native_edit_class(class: &str) -> bool {
    let lower = class.to_ascii_lowercase();
    lower == "edit" || lower.starts_with("windowsforms10.edit.") || lower.starts_with("richedit")
}

pub(super) fn disarm_stop_hotkey() {
    let entry = HOTKEY.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some((tid, handle)) = entry {
        unsafe {
            PostThreadMessageW(tid, WM_QUIT, 0, 0);
        }
        let _ = handle.join();
    }
}

pub(super) fn arm_stop_hotkey(app: tauri::AppHandle) -> bool {
    let (tx, rx) = sync_channel(1);
    let handle = std::thread::spawn(move || unsafe {
        let tid = GetCurrentThreadId();
        let registered = RegisterHotKey(
            null_mut(),
            STOP_HOTKEY_ID,
            MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
            VK_BACK.into(),
        ) != 0;
        let _ = tx.send((tid, registered));
        if !registered {
            return;
        }
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            if msg.message == WM_HOTKEY && msg.wParam == STOP_HOTKEY_ID as usize {
                super::clear_active();
                let _ = app.emit("computer-stopped", "Ctrl+Alt+Backspace");
                break;
            }
        }
        UnregisterHotKey(null_mut(), STOP_HOTKEY_ID);
    });
    match rx.recv() {
        Ok((tid, true)) => {
            *HOTKEY.lock().unwrap_or_else(|e| e.into_inner()) = Some((tid, handle));
            true
        }
        _ => {
            let _ = handle.join();
            false
        }
    }
}

pub(super) fn windows() -> Vec<Target> {
    unsafe extern "system" fn visit(h: HWND, data: isize) -> i32 {
        if let Some(t) = identify(h) {
            (*(data as *mut Vec<Target>)).push(t);
        }
        1
    }
    let mut out = Vec::<Target>::new();
    unsafe {
        EnumWindows(Some(visit), &mut out as *mut _ as isize);
    }
    out
}

unsafe fn process_exe(pid: u32) -> Option<String> {
    let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if process.is_null() {
        return None;
    }
    let mut path = [0; 1024];
    let mut len = 1024;
    let ok = QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut len) != 0;
    CloseHandle(process);
    if !ok {
        return None;
    }
    Some(
        String::from_utf16_lossy(&path[..len as usize])
            .rsplit('\\')
            .next()?
            .to_lowercase(),
    )
}

pub(super) fn foreground_blocked(exe: Option<&str>) -> bool {
    match exe {
        None => true,
        Some(name) => is_blocked_exe(name),
    }
}

unsafe fn foreground_is_blocked() -> bool {
    let fg = GetForegroundWindow();
    if fg.is_null() {
        return true;
    }
    let mut pid = 0;
    if GetWindowThreadProcessId(fg, &mut pid) == 0 {
        return true;
    }
    if pid == std::process::id() {
        return false;
    }
    foreground_blocked(process_exe(pid).as_deref())
}

unsafe fn identify(h: HWND) -> Option<Target> {
    let mut pid = 0;
    if h.is_null()
        || IsWindowVisible(h) == 0
        || IsIconic(h) != 0
        || GetAncestor(h, GA_ROOT) != h
        || GetWindowThreadProcessId(h, &mut pid) == 0
        || pid == std::process::id()
    {
        return None;
    }
    let mut cloaked = 0u32;
    if DwmGetWindowAttribute(
        h,
        DWMWA_CLOAKED as u32,
        (&mut cloaked as *mut u32).cast(),
        std::mem::size_of::<u32>() as u32,
    ) == 0
        && cloaked != 0
    {
        return None;
    }
    let mut title = [0; 257];
    let n = GetWindowTextW(h, title.as_mut_ptr(), 257);
    if n <= 0 || n >= 256 {
        return None;
    }
    let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if process.is_null() {
        return None;
    }
    let mut token = null_mut();
    let mut path = [0; 1024];
    let mut len = 1024;
    let ok = QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut len) != 0
        && OpenProcessToken(process, TOKEN_QUERY, &mut token) != 0;
    CloseHandle(process);
    if !ok {
        return None;
    }
    let mut elevation = TOKEN_ELEVATION { TokenIsElevated: 1 };
    let mut size = 0;
    let ok = GetTokenInformation(
        token,
        TokenElevation,
        (&mut elevation as *mut TOKEN_ELEVATION).cast(),
        std::mem::size_of_val(&elevation) as u32,
        &mut size,
    );
    CloseHandle(token);
    if ok == 0 || elevation.TokenIsElevated != 0 {
        return None;
    }
    let exe = String::from_utf16_lossy(&path[..len as usize])
        .rsplit('\\')
        .next()?
        .to_lowercase();
    if is_blocked_exe(&exe) {
        return None;
    }
    Some(Target {
        hwnd: h as isize,
        pid,
        title: String::from_utf16_lossy(&title[..n as usize]),
        exe,
    })
}

pub(super) fn valid(t: &Target) -> bool {
    unsafe { identify(t.hwnd as HWND).as_ref() == Some(t) }
}

unsafe fn is_safe_native_edit(h: HWND, target: &Target) -> bool {
    if h.is_null() {
        return false;
    }
    let mut class = [0u16; 128];
    let n = GetClassNameW(h, class.as_mut_ptr(), class.len() as i32);
    if n <= 0 || n >= class.len() as i32 {
        return false;
    }
    let class_name = String::from_utf16_lossy(&class[..n as usize]);
    if !is_native_edit_class(&class_name) {
        return false;
    }
    let mut pid = 0;
    if GetWindowThreadProcessId(h, &mut pid) == 0
        || pid != target.pid
        || GetAncestor(h, GA_ROOT) != target.hwnd as HWND
        || GetWindowLongW(h, GWL_STYLE) & ES_PASSWORD != 0
    {
        return false;
    }
    let mut pw_char: usize = 0;
    SendMessageTimeoutW(
        h,
        EM_GETPASSWORDCHAR,
        0,
        0,
        SMTO_ABORTIFHUNG,
        500,
        &mut pw_char,
    ) != 0
        && pw_char == 0
}

unsafe fn is_password_native_edit(h: HWND, target: &Target) -> bool {
    if h.is_null() {
        return false;
    }
    let mut class = [0u16; 128];
    let n = GetClassNameW(h, class.as_mut_ptr(), class.len() as i32);
    if n <= 0 || n >= class.len() as i32 {
        return false;
    }
    let class_name = String::from_utf16_lossy(&class[..n as usize]);
    is_native_edit_class(&class_name) && !is_safe_native_edit(h, target)
}

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

fn guard(req: &Request) -> Result<(), String> {
    if req.live() && valid(&req.session.target) && !unsafe { foreground_is_blocked() } {
        Ok(())
    } else {
        Err("Stopped or window changed".into())
    }
}

unsafe fn describe(
    e: &IUIAutomationElement,
    id: usize,
    pid: u32,
) -> windows::core::Result<Control> {
    if e.CurrentProcessId()? as u32 != pid
        || e.CurrentIsPassword()?.as_bool()
        || e.CurrentIsOffscreen()?.as_bool()
    {
        return Err(windows::core::Error::empty());
    }
    Ok(Control {
        id,
        role: e.CurrentLocalizedControlType()?.to_string(),
        name: e.CurrentName()?.to_string().chars().take(120).collect(),
        automation: e
            .CurrentAutomationId()?
            .to_string()
            .chars()
            .take(100)
            .collect(),
        handle: e.CurrentNativeWindowHandle()?.0 as isize,
    })
}

pub(super) fn run(req: Request) -> Result<String, String> {
    guard(&req)?;
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED)
            .ok()
            .map_err(|e| e.to_string())?;
        let _apartment = Apartment;
        walk(&req)
            .map_err(|_| "Unavailable, changed or protected control. Inspect again.".to_string())
    }
}

unsafe fn walk(req: &Request) -> windows::core::Result<String> {
    let target = &req.session.target;
    let ui: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
    let walker = ui.ControlViewWalker()?;
    let root = ui.ElementFromHandle(windows::Win32::Foundation::HWND(target.hwnd as HWND))?;
    let mut stack = vec![(root, 0)];
    let mut controls = Vec::new();
    let mut visited = 0;
    while let Some((e, depth)) = stack.pop() {
        if !req.live() || visited >= 150 {
            break;
        }
        visited += 1;
        if depth > 0 {
            if let Ok(next) = walker.GetNextSiblingElement(&e) {
                stack.push((next, depth));
            }
        }
        // Skip the whole subtree on unknown password status or foreign process.
        let Ok(item) = describe(&e, visited, target.pid) else {
            continue;
        };
        if let Some(expected) = &req.control {
            if item.id == expected.id {
                if item != *expected || !e.CurrentIsEnabled()?.as_bool() {
                    return Err(windows::core::Error::empty());
                }
                let check = || -> windows::core::Result<()> {
                    if describe(&e, visited, target.pid)? != *expected || guard(req).is_err() {
                        return Err(windows::core::Error::empty());
                    }
                    Ok(())
                };
                match &req.action {
                    Action::Click { .. } => {
                        if let Ok(p) =
                            e.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                        {
                            check()?;
                            p.Invoke()?;
                        } else if let Ok(p) =
                            e.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                        {
                            check()?;
                            p.Toggle()?;
                        } else if let Ok(p) = e
                            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                                UIA_SelectionItemPatternId,
                            )
                        {
                            check()?;
                            p.Select()?;
                        } else {
                            return Err(windows::core::Error::empty());
                        }
                    }
                    Action::Type { text, .. }
                        if e.CurrentControlType()? == UIA_EditControlTypeId =>
                    {
                        let p: IUIAutomationValuePattern =
                            e.GetCurrentPatternAs(UIA_ValuePatternId)?;
                        if p.CurrentIsReadOnly()?.as_bool()
                            || is_password_native_edit(item.handle as HWND, target)
                        {
                            return Err(windows::core::Error::empty());
                        }
                        check()?;
                        p.SetValue(&BSTR::from(text.as_str()))?;
                    }
                    Action::Scroll { direction, .. } => {
                        let p: IUIAutomationScrollPattern =
                            e.GetCurrentPatternAs(UIA_ScrollPatternId)?;
                        if !p.CurrentVerticallyScrollable()?.as_bool() {
                            return Err(windows::core::Error::empty());
                        }
                        check()?;
                        p.Scroll(
                            ScrollAmount_NoAmount,
                            match direction {
                                Direction::Up => ScrollAmount_SmallDecrement,
                                Direction::Down => ScrollAmount_SmallIncrement,
                            },
                        )?;
                    }
                    Action::Key { key, .. } if e.CurrentControlType()? == UIA_EditControlTypeId => {
                        let h = item.handle as HWND;
                        if !is_safe_native_edit(h, target) {
                            return Err(windows::core::Error::empty());
                        }
                        check()?;
                        match key {
                            Key::Enter => {
                                if SendMessageTimeoutW(
                                    h,
                                    WM_CHAR,
                                    13,
                                    1,
                                    SMTO_ABORTIFHUNG,
                                    500,
                                    null_mut(),
                                ) == 0
                                {
                                    return Err(windows::core::Error::empty());
                                }
                            }
                            Key::Backspace => {
                                if SendMessageTimeoutW(
                                    h,
                                    WM_CHAR,
                                    8,
                                    1,
                                    SMTO_ABORTIFHUNG,
                                    500,
                                    null_mut(),
                                ) == 0
                                {
                                    return Err(windows::core::Error::empty());
                                }
                            }
                            _ => {
                                let code = match key {
                                    Key::Left => 37,
                                    Key::Up => 38,
                                    Key::Right => 39,
                                    Key::Down => 40,
                                    Key::Home => 36,
                                    Key::End => 35,
                                    Key::Delete => 46,
                                    Key::Enter | Key::Backspace => unreachable!(),
                                };
                                let up_lparam =
                                    ((1u32 << 31) | (1u32 << 30) | 1u32) as usize as isize;
                                if SendMessageTimeoutW(
                                    h,
                                    WM_KEYDOWN,
                                    code,
                                    1,
                                    SMTO_ABORTIFHUNG,
                                    500,
                                    null_mut(),
                                ) == 0
                                    || SendMessageTimeoutW(
                                        h,
                                        WM_KEYUP,
                                        code,
                                        up_lparam,
                                        SMTO_ABORTIFHUNG,
                                        500,
                                        null_mut(),
                                    ) == 0
                                {
                                    return Err(windows::core::Error::empty());
                                }
                            }
                        }
                    }
                    _ => return Err(windows::core::Error::empty()),
                }
                req.session
                    .controls
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clear();
                return Ok("Action dispatched. Inspect again before another action.".into());
            }
        }
        controls.push(item);
        if depth < 12 {
            if let Ok(child) = walker.GetFirstChildElement(&e) {
                stack.push((child, depth + 1));
            }
        }
    }
    if req.control.is_some() || guard(req).is_err() || controls.is_empty() {
        return Err(windows::core::Error::empty());
    }
    let data: Vec<_> = controls
        .iter()
        .map(|c| json!({"id":c.id,"role":c.role,"name":c.name}))
        .collect();
    *req.session
        .controls
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = controls;
    Ok(Value::Array(data).to_string())
}
