// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The WebView2 Runtime check at start. Without the runtime Tauri panics while it creates the window, which a
//! user sees as an app that does not start; so the app asks for it first and says what is missing.
use crate::applog::{self, Level};
use windows::Win32::UI::WindowsAndMessaging::{IDYES, MB_ICONERROR, MB_SETFOREGROUND, MB_YESNO, MessageBoxW};
use windows::core::{HSTRING, w};

const DOWNLOAD_URL: &str = "https://developer.microsoft.com/microsoft-edge/webview2/";

/// Whether WebView2's loader finds a runtime. If not (none installed, or its registration names a version that
/// is not on disk), shows a message that offers the download page, and the app should end.
pub fn available() -> bool {
    let Err(e) = tauri::webview_version() else { return true };
    // Only the code goes to the log; which of the two texts has it depends on the error's type.
    let code = applog::code_in(&format!("{e} {e:?}"));
    applog::log(Level::Error, "webview2_missing", code.map(|c| ("code", c)).into_iter().collect());
    applog::flush();
    let text = HSTRING::from(format!(
        "pwshCommander cannot start: the Microsoft Edge WebView2 Runtime is missing or damaged on this computer.\n\n\
         Install or repair it, then start pwshCommander again.\n\n\
         Open the download page?\n{DOWNLOAD_URL}"
    ));
    // SAFETY: null-terminated wide strings that outlive the call; no owner window exists yet.
    let answer = unsafe { MessageBoxW(None, &text, w!("pwshCommander"), MB_YESNO | MB_ICONERROR | MB_SETFOREGROUND) };
    if answer == IDYES
        && let Err(e) = tauri_plugin_opener::open_url(DOWNLOAD_URL, None::<&str>)
    {
        eprintln!("webview2: could not open the download page: {e}");
    }
    false
}
