// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Web permissions the app's own page gets without a prompt. Electron grants them silently; WebView2 asks
// the user unless the host answers PermissionRequested. Only the Local Font Access API (Settings lists the
// installed fonts with queryLocalFonts), and only for the app's own page: everything else keeps WebView2's
// default handling.

use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_LOCAL_FONTS, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    ICoreWebView2Controller, ICoreWebView2PermissionRequestedEventArgs,
};
use webview2_com::{PermissionRequestedEventHandler, take_pwstr};
use windows::core::PWSTR;

/// The page's own origin: the bundled frontend, or the Vite dev server in a debug build.
pub fn is_app_page(uri: &str) -> bool {
    let origin = |o: &str| uri == o || uri.starts_with(&format!("{o}/"));
    origin("http://tauri.localhost") || (cfg!(debug_assertions) && origin("http://localhost:5174"))
}

pub fn allow_local_fonts(controller: ICoreWebView2Controller) -> windows::core::Result<()> {
    // SAFETY: COM calls on the WebView2 objects Tauri hands over, on its UI thread (with_webview).
    unsafe {
        let core = controller.CoreWebView2()?;
        let handler = PermissionRequestedEventHandler::create(Box::new(
            |_, args: Option<ICoreWebView2PermissionRequestedEventArgs>| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                if kind != COREWEBVIEW2_PERMISSION_KIND_LOCAL_FONTS {
                    return Ok(());
                }
                let mut uri = PWSTR::null();
                args.Uri(&mut uri)?;
                if is_app_page(&take_pwstr(uri)) {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                }
                Ok(())
            },
        ));
        let mut token = 0i64;
        core.add_PermissionRequested(&handler, &mut token)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_app_page() {
        assert!(is_app_page("http://tauri.localhost/"));
        assert!(is_app_page("http://tauri.localhost"));
        assert!(!is_app_page("http://tauri.localhost.evil.example/"));
        assert!(!is_app_page("https://example.com/"));
        assert!(!is_app_page("http://pcmedia.localhost/x"));
        // Tests build with debug assertions: the dev server counts there.
        assert!(is_app_page("http://localhost:5174/"));
        assert!(!is_app_page("http://localhost:51740/"));
    }
}
