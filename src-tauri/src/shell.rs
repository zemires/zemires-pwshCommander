// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! Windows integration (the Electron build's main process: icons, shellMenu, startDrag, browsePath, openUrl, openConfig/
//! openKeys/openPlugins, openNotices, about) and the clipboard text the page cannot read in WebView2.
//! The plugins are called from Rust, so the page gets no plugin permissions and every argument is checked
//! here, as Electron's ipcGuard does.
use std::path::PathBuf;

use serde::Serialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::applog::{self, Level};
use crate::files::Files;
use crate::sessions::{Sessions, plain_path};

/// A point in the page (CSS pixels) as physical screen pixels: the client area's screen position plus the
/// point scaled by the window's factor (Electron: getContentBounds + screen.dipToScreenPoint).
pub fn to_screen_px(css: (f64, f64), inner_pos: (i32, i32), scale: f64) -> (i32, i32) {
    (inner_pos.0 + (css.0 * scale).round() as i32, inner_pos.1 + (css.1 * scale).round() as i32)
}

/// ipcGuard's ABSOLUTE_PATH: `C:\…` / `C:/…`, or `\\server\share…`; no NUL.
pub fn is_absolute_path(p: &str) -> bool {
    if p.contains('\0') {
        return false;
    }
    let b = p.as_bytes();
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/') {
        return true;
    }
    let Some(rest) = p.strip_prefix(r"\\") else { return false };
    let Some((server, share)) = rest.split_once('\\') else { return false };
    let first_ok = server.chars().next().is_some_and(|c| !matches!(c, '\\' | '/' | '?' | '.'));
    first_ok && !server.contains('/') && share.chars().next().is_some_and(|c| c != '\\' && c != '/')
}

/// Only web links: the page must not be able to launch programs through openUrl.
/// The Microsoft Store's page of the Raw Image Extension (#167): the one non-web link the viewer may open, when a
/// raw's full resolution needs it (RAW_EXTENSION_URL in src/shared/media.ts).
pub const RAW_EXTENSION_STORE_URL: &str = "ms-windows-store://pdp/?ProductId=9NCTDW2W1BH8";

/// What open_url opens: web links and that one Store page.
fn may_open(url: &str) -> bool {
    is_web_url(url) || url == RAW_EXTENSION_STORE_URL
}

pub fn is_web_url(url: &str) -> bool {
    let l = url.get(..8).unwrap_or(url).to_ascii_lowercase();
    l.starts_with("http://") || l.starts_with("https://")
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn resource(app: &AppHandle, name: &str) -> PathBuf {
    plain_path(app.path().resource_dir().unwrap_or_default()).join(name)
}

/// The window's title from the page's `document.title` (Electron's BrowserWindow follows it by itself).
#[tauri::command]
pub fn set_title(window: WebviewWindow, title: String) -> Result<(), String> {
    let t: String = title.chars().filter(|c| !c.is_control()).take(260).collect();
    window.set_title(&t).map_err(|e| e.to_string())
}

/// The page's own title bar (the window has no native one, `decorations: false`): its buttons and its drag
/// area. `drag` hands the mouse to Windows' move loop, so Aero Snap works; `state` only asks. Answers whether
/// the window is maximized now, for the maximize/restore button.
#[tauri::command]
pub fn window_control(window: WebviewWindow, action: String) -> Result<bool, String> {
    match action.as_str() {
        "minimize" => window.minimize().map_err(err)?,
        "maximize" => {
            if window.is_maximized().map_err(err)? {
                window.unmaximize().map_err(err)?
            } else {
                window.maximize().map_err(err)?
            }
        }
        "close" => window.close().map_err(err)?,
        // Not Tauri's start_dragging (see start_move).
        "drag" => {
            let hwnd = window.hwnd().map_err(err)?.0 as isize;
            window.run_on_main_thread(move || start_move(hwnd)).map_err(err)?
        }
        // A right click on the title bar: Windows' own window menu (Restore, Move, Size, Minimize, Maximize, Close).
        "menu" => {
            let hwnd = window.hwnd().map_err(err)?.0 as isize;
            let maximized = window.is_maximized().map_err(err)?;
            window.run_on_main_thread(move || system_menu(hwnd, maximized)).map_err(err)?
        }
        "state" => {}
        _ => return Err(format!("unknown window action '{action}'")),
    }
    window.is_maximized().map_err(err)
}

/// Starts Windows' move loop at the mouse, as a press on a native title bar does, if the primary button is still
/// down. Tauri's `start_dragging` is not used: tao ignores every drag after one whose button was released before
/// the request arrived (its `dragging` flag is only cleared by WM_EXITSIZEMOVE, which such a drag never causes),
/// so one quick click or a short freeze left the window unmovable.
fn start_move(hwnd: isize) {
    use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, ReleaseCapture, VK_LBUTTON, VK_RBUTTON};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetCursorPos, GetSystemMetrics, HTCAPTION, PostMessageW, SM_SWAPBUTTON, WM_NCLBUTTONDOWN,
    };
    let hwnd = HWND(hwnd as *mut std::ffi::c_void);
    // SAFETY: plain Win32 calls on our own top-level window, on the thread that owns it (run_on_main_thread).
    unsafe {
        // GetAsyncKeyState reads the physical buttons, so swapped buttons are looked up.
        let primary = if GetSystemMetrics(SM_SWAPBUTTON) != 0 { VK_RBUTTON } else { VK_LBUTTON };
        if GetAsyncKeyState(i32::from(primary.0)) >= 0 {
            return;
        }
        let mut pt = POINT::default();
        if GetCursorPos(&mut pt).is_err() {
            return;
        }
        let _ = ReleaseCapture();
        let _ = PostMessageW(Some(hwnd), WM_NCLBUTTONDOWN, WPARAM(HTCAPTION as usize), LPARAM(point_lparam(pt.x, pt.y)));
    }
}

/// A screen point as a mouse message's LPARAM: x in the low word, y in the high word, both signed 16 bits
/// (negative on a monitor left of or above the primary one).
fn point_lparam(x: i32, y: i32) -> isize {
    (((y as u16 as u32) << 16) | x as u16 as u32) as i32 as isize
}

/// Shows the window's system menu at the mouse and runs the chosen command, as a right click on a native title
/// bar does. The menu's items are enabled by hand: DefWindowProc does that only for a menu it opens itself.
fn system_menu(hwnd: isize, maximized: bool) {
    use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnableMenuItem, GetCursorPos, GetSystemMenu, MENU_ITEM_FLAGS, MF_BYCOMMAND, MF_ENABLED, MF_GRAYED, PostMessageW, SC_MAXIMIZE,
        SC_MOVE, SC_RESTORE, SC_SIZE, SetForegroundWindow, TPM_RETURNCMD, TPM_RIGHTBUTTON, TrackPopupMenu, WM_SYSCOMMAND,
    };
    let hwnd = HWND(hwnd as *mut std::ffi::c_void);
    // SAFETY: plain Win32 calls on our own top-level window, on the thread that owns it (run_on_main_thread).
    unsafe {
        let menu = GetSystemMenu(hwnd, false);
        if menu.is_invalid() {
            return;
        }
        let state = |on: bool| MF_BYCOMMAND | if on { MF_ENABLED } else { MF_GRAYED };
        let set = |cmd: u32, on: bool| {
            let _ = EnableMenuItem(menu, cmd, MENU_ITEM_FLAGS(state(on).0));
        };
        set(SC_RESTORE, maximized);
        set(SC_MOVE, !maximized);
        set(SC_SIZE, !maximized);
        set(SC_MAXIMIZE, !maximized);
        let mut pt = POINT::default();
        if GetCursorPos(&mut pt).is_err() {
            return;
        }
        let _ = SetForegroundWindow(hwnd);
        let cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, pt.x, pt.y, Some(0), hwnd, None);
        if cmd.0 != 0 {
            let _ = PostMessageW(Some(hwnd), WM_SYSCOMMAND, WPARAM(cmd.0 as usize), LPARAM(0));
        }
    }
}

/// Shell icons from the bridge (SHGetFileInfo inside pwsh), on the active session.
#[tauri::command]
pub async fn icons(sessions: State<'_, Sessions>, items: Value) -> Result<Value, String> {
    let items = applog::checked("icons", crate::guard::icon_requests(&items))?;
    let Some(s) = sessions.active() else { return Ok(json!({})) };
    s.request("icons", json!({ "items": items })).await
}

/// The Explorer context menu (or one verb, e.g. properties) for paths, at a point of the page.
#[tauri::command]
pub async fn shell_menu(
    window: WebviewWindow,
    sessions: State<'_, Sessions>,
    paths: Vec<String>,
    x: f64,
    y: f64,
    extended: Option<bool>,
    verb: Option<String>,
) -> Result<Value, String> {
    let s = sessions.active().ok_or("No session")?;
    let inner = window.inner_position().map_err(err)?;
    let (sx, sy) = to_screen_px((x, y), (inner.x, inner.y), window.scale_factor().map_err(err)?);
    let owner = (window.hwnd().map_err(err)?.0 as usize).to_string();
    s.request(
        "shellMenu",
        json!({ "paths": paths, "x": sx, "y": sy, "owner": owner, "extended": extended.unwrap_or(false), "verb": verb.unwrap_or_default() }),
    )
    .await
}

/// The image under the pointer while dragging files out: the app mark at 32×32, as Electron's getDragIcon;
/// a missing or unreadable icon.png gives a transparent pixel. PNG bytes, made once.
pub fn drag_icon(icon_png: &std::path::Path) -> Vec<u8> {
    static ICON: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    ICON.get_or_init(|| {
        let img = image::open(icon_png)
            .map(|i| i.resize_exact(32, 32, image::imageops::FilterType::Lanczos3))
            .unwrap_or_else(|_| image::DynamicImage::new_rgba8(1, 1));
        let mut png = std::io::Cursor::new(Vec::new());
        let _ = img.write_to(&mut png, image::ImageFormat::Png);
        png.into_inner()
    })
    .clone()
}

/// Drags files out of the window (OLE DoDragDrop on the main thread, copy only, as Electron's startDrag).
#[tauri::command]
pub async fn start_drag(app: AppHandle, window: WebviewWindow, paths: Vec<String>) -> Result<(), String> {
    if paths.is_empty() || paths.len() > 10_000 {
        return Err("Expected 1..10000 paths".into());
    }
    if let Some(p) = paths.iter().find(|p| !is_absolute_path(p)) {
        return Err(format!("Not an absolute path: {p}"));
    }
    let icon = drag_icon(&resource(&app, "icon.png"));
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let r = drag::start_drag(
            &window,
            drag::DragItem::Files(paths.into_iter().map(PathBuf::from).collect()),
            drag::Image::Raw(icon),
            |_, _| {},
            drag::Options::default(),
        );
        if r.is_err() {
            applog::log(Level::Warn, "drag_failed", vec![]);
        }
        let _ = tx.send(r.map_err(err));
    })
    .map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || rx.recv().map_err(err)?).await.map_err(err)?
}

/// The browse button of a plugin form's Path field.
#[tauri::command]
pub async fn browse_path(window: WebviewWindow, folder: bool, start: String) -> Result<Option<String>, String> {
    let mut d = window.dialog().file().set_parent(&window);
    if !start.is_empty() {
        d = d.set_directory(&start);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || if folder { d.blocking_pick_folder() } else { d.blocking_pick_file() })
        .await
        .map_err(err)?;
    Ok(picked.and_then(|p| p.into_path().ok()).map(|p| p.display().to_string()))
}

/// `new_window` (links clicked in the terminal): a web link opens in a new window of the default browser when
/// that browser is one whose command line takes `--new-window`; otherwise as the shell opens it (a new tab).
#[tauri::command]
pub fn open_url(app: AppHandle, url: String, new_window: Option<bool>) -> Result<(), String> {
    if !may_open(&url) {
        return Err("Only http(s) links can be opened".into());
    }
    if new_window == Some(true) && is_web_url(&url) && open_in_new_window(&url) {
        return Ok(());
    }
    app.opener().open_url(url, None::<&str>).map_err(err)
}

fn open_in_new_window(url: &str) -> bool {
    let Some(exe) = default_browser() else { return false };
    let Some(flag) = new_window_flag(&exe) else { return false };
    std::process::Command::new(&exe).arg(flag).arg(url).spawn().is_ok()
}

/// The program of the default browser: what `https` links open with.
fn default_browser() -> Option<PathBuf> {
    use windows::Win32::UI::Shell::{ASSOCF_NONE, ASSOCSTR_EXECUTABLE, AssocQueryStringW};
    use windows::core::{PWSTR, w};
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    unsafe { AssocQueryStringW(ASSOCF_NONE, ASSOCSTR_EXECUTABLE, w!("https"), w!("open"), Some(PWSTR(buf.as_mut_ptr())), &mut len) }
        .ok()
        .ok()?;
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let exe = PathBuf::from(String::from_utf16_lossy(&buf[..end]));
    exe.is_absolute().then_some(exe)
}

/// The switch that opens a new window, for browsers known to take one (Chromium's and Firefox's families).
fn new_window_flag(exe: &std::path::Path) -> Option<&'static str> {
    let stem = exe.file_stem()?.to_str()?.to_ascii_lowercase();
    const KNOWN: &[&str] =
        &["msedge", "chrome", "chromium", "brave", "vivaldi", "thorium", "firefox", "librewolf", "waterfox", "floorp", "zen"];
    KNOWN.contains(&stem.as_str()).then_some("--new-window")
}

/// config.json (written with the defaults when missing, as ensureConfigFile), the user's keys.ps1 (created
/// as ensureKeysFile does), the plugins folder or the log folder (created), opened with their default program.
#[tauri::command]
pub fn open_user_path(app: AppHandle, files: State<'_, Files>, kind: String) -> Result<(), String> {
    let path = match kind.as_str() {
        "config" => files.ensure_config().map_err(err)?,
        "keys" => files.ensure_keys(),
        "plugins" => {
            let p = files.plugins_dir();
            std::fs::create_dir_all(&p).map_err(err)?;
            p
        }
        "logs" => {
            let p = applog::dir();
            std::fs::create_dir_all(&p).map_err(err)?;
            p
        }
        _ => return Err(format!("Unknown file: {kind}")),
    };
    app.opener().open_path(path.display().to_string(), None::<&str>).map_err(err)
}

/// Our third-party notices. WebView2 is part of Windows, so it has none of ours.
#[tauri::command]
pub fn open_notices(app: AppHandle, which: String) -> Result<(), String> {
    match which.as_str() {
        "app" => app.opener().open_path(resource(&app, "THIRD_PARTY_NOTICES.txt").display().to_string(), None::<&str>).map_err(err),
        "chromium" => Err("WebView2's notices come with Windows (Microsoft Edge WebView2 Runtime)".into()),
        _ => Err("Unknown notices".into()),
    }
}

#[derive(Serialize)]
pub struct About {
    version: String,
    tauri: &'static str,
}

#[tauri::command]
pub fn about(app: AppHandle) -> About {
    About { version: app.package_info().version.to_string(), tauri: tauri::VERSION }
}

/// Clipboard text: WebView2 refuses navigator.clipboard.readText to the page.
#[tauri::command]
pub fn clipboard_read_text(app: AppHandle) -> String {
    app.clipboard().read_text().unwrap_or_default()
}

#[tauri::command]
pub fn clipboard_write_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard().write_text(text).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn to_screen_px_scales_the_page_point_and_adds_the_client_origin() {
        assert_eq!(to_screen_px((100.0, 50.0), (200, 300), 1.5), (350, 375));
        assert_eq!(to_screen_px((10.4, 0.0), (-1920, 0), 1.0), (-1910, 0));
    }

    #[test]
    fn point_lparam_packs_signed_screen_coordinates() {
        assert_eq!(point_lparam(3, 2), 0x0002_0003);
        let l = point_lparam(-1920, -5);
        assert_eq!((l as i16, (l >> 16) as i16), (-1920, -5));
    }

    #[test]
    fn absolute_paths_follow_ipc_guard() {
        for ok in [r"C:\x", "c:/x", r"\\srv\share", r"\\srv\share\a b\ü.txt"] {
            assert!(is_absolute_path(ok), "{ok}");
        }
        for bad in ["x.txt", r"\x", "C:x", r"\\", r"\\srv", r"\\.\pipe\x", r"\\?\C:\x", "C:\\x\0y", r"\\srv\\share"] {
            assert!(!is_absolute_path(bad), "{bad}");
        }
    }

    #[test]
    fn the_drag_icon_is_the_app_mark_at_32_px() {
        let icon = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources/icon.png");
        let png = drag_icon(&icon);
        let img = image::load_from_memory(&png).unwrap();
        assert_eq!((img.width(), img.height()), (32, 32));
    }

    #[test]
    fn only_web_urls_open() {
        assert!(is_web_url("https://zemires.io"));
        assert!(is_web_url("HTTP://x"));
        for bad in ["file:///C:/Windows/notepad.exe", "C:\\x.exe", "javascript:alert(1)", "ms-settings:", ""] {
            assert!(!is_web_url(bad), "{bad}");
        }
        // The Raw Image Extension's Store page (#167) and nothing else of that scheme.
        assert!(may_open("ms-windows-store://pdp/?ProductId=9NCTDW2W1BH8"));
        assert!(!may_open("ms-windows-store://pdp/?ProductId=9NBLGGH4NNS1"));
        assert!(!may_open("ms-windows-store://pdp/?ProductId=9NCTDW2W1BH8&x=1"));
        assert!(!may_open("file:///C:/x.exe"));
    }

    #[test]
    fn known_browsers_open_a_new_window() {
        use std::path::Path;
        assert_eq!(new_window_flag(Path::new(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")), Some("--new-window"));
        assert_eq!(new_window_flag(Path::new(r"C:\Program Files\Mozilla Firefox\FIREFOX.EXE")), Some("--new-window"));
        assert_eq!(new_window_flag(Path::new(r"C:\Program Files\Opera\launcher.exe")), None);
        assert_eq!(new_window_flag(Path::new(r"C:\Windows\explorer.exe")), None);
    }
}
