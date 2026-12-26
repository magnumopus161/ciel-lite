use super::*;
use std::ptr::null_mut;
use windows::{
    core::BSTR,
    Win32::{System::Com::*, UI::Accessibility::*},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HWND},
    Security::*,
    System::Threading::*,
    UI::WindowsAndMessaging::*,
};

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

unsafe fn identify(h: HWND) -> Option<Target> {
    let mut pid = 0;
    if h.is_null()
        || IsWindowVisible(h) == 0
        || GetAncestor(h, GA_ROOT) != h
        || GetWindowThreadProcessId(h, &mut pid) == 0
        || pid == std::process::id()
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
    if matches!(
        exe.as_str(),
        "consent.exe" | "credentialuibroker.exe" | "logonui.exe" | "winlogon.exe"
    ) {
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

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

fn guard(req: &Request) -> Result<(), String> {
    if req.live() && valid(&req.session.target) {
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
                        let p: IUIAutomationInvokePattern =
                            e.GetCurrentPatternAs(UIA_InvokePatternId)?;
                        check()?;
                        p.Invoke()?;
                    }
                    Action::Type { text, .. }
                        if e.CurrentControlType()? == UIA_EditControlTypeId =>
                    {
                        let p: IUIAutomationValuePattern =
                            e.GetCurrentPatternAs(UIA_ValuePatternId)?;
                        check()?;
                        p.SetValue(&BSTR::from(text.as_str()))?;
                    }
                    Action::Scroll { direction, .. } => {
                        let p: IUIAutomationScrollPattern =
                            e.GetCurrentPatternAs(UIA_ScrollPatternId)?;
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
                        let mut pid = 0;
                        let mut class = [0; 32];
                        let n = GetClassNameW(h, class.as_mut_ptr(), 32);
                        if n != 4
                            || !String::from_utf16_lossy(&class[..4]).eq_ignore_ascii_case("edit")
                            || GetWindowThreadProcessId(h, &mut pid) == 0
                            || pid != target.pid
                            || GetAncestor(h, GA_ROOT) != target.hwnd as HWND
                            || GetWindowLongW(h, GWL_STYLE) & 0x20 != 0
                        {
                            return Err(windows::core::Error::empty());
                        }
                        let (msg, code) = match key {
                            Key::Enter => (WM_CHAR, 13),
                            Key::Backspace => (WM_CHAR, 8),
                            Key::Left => (WM_KEYDOWN, 37),
                            Key::Up => (WM_KEYDOWN, 38),
                            Key::Right => (WM_KEYDOWN, 39),
                            Key::Down => (WM_KEYDOWN, 40),
                            Key::Home => (WM_KEYDOWN, 36),
                            Key::End => (WM_KEYDOWN, 35),
                            Key::Delete => (WM_KEYDOWN, 46),
                        };
                        check()?;
                        if SendMessageTimeoutW(h, msg, code, 1, SMTO_ABORTIFHUNG, 500, null_mut())
                            == 0
                        {
                            return Err(windows::core::Error::empty());
                        }
                    }
                    _ => return Err(windows::core::Error::empty()),
                }
                req.session.controls.lock().unwrap().clear();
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
    *req.session.controls.lock().unwrap() = controls;
    Ok(Value::Array(data).to_string())
}
