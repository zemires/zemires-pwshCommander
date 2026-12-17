// Paths of files dropped on the page. With `dragDropEnabled: false` wry registers no drop target, so
// WebView2 handles drops itself, as Chromium does in Electron: HTML drag events with the source's allowed
// effects and Shift, hover feedback, and virtual files (Outlook attachments) written to temp files. Only a
// File's path is not visible to the page: it sends the Files with
// `chrome.webview.postMessageWithAdditionalObjects('pcPaths:<id>', files)`, and this answers with
// `{pcPaths: id, paths}` ("" for a File without one), as Electron's webUtils.getPathForFile.
//
// The request is a string, not an object: wry's WebMessageReceived handler, registered before this one,
// fails on an object message, and WebView2 then calls no later handler. Tauri's IPC gets the string too,
// cannot parse it as an invoke and only logs a console error.

use serde_json::json;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Controller, ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs,
    ICoreWebView2WebMessageReceivedEventArgs2,
};
use webview2_com::{WebMessageReceivedEventHandler, take_pwstr};
use windows::core::{HSTRING, Interface, PWSTR};

use crate::permissions::is_app_page;

/// The request id of a `"pcPaths:<id>"` message (as WebMessageAsJson gives it), or None for any other.
pub fn request_id(json: &str) -> Option<u64> {
    serde_json::from_str::<String>(json)
        .ok()?
        .strip_prefix("pcPaths:")?
        .parse()
        .ok()
}

pub fn answer(id: u64, paths: &[String]) -> String {
    json!({ "pcPaths": id, "paths": paths }).to_string()
}

/// The path of each additional object: a File's, else "".
fn paths_of(args: &ICoreWebView2WebMessageReceivedEventArgs) -> windows::core::Result<Vec<String>> {
    let args: ICoreWebView2WebMessageReceivedEventArgs2 = args.cast()?;
    // SAFETY: COM calls on the event's own arguments, during the event.
    unsafe {
        let objects = args.AdditionalObjects()?;
        let mut count = 0u32;
        objects.Count(&mut count)?;
        let mut out = Vec::with_capacity(count as usize);
        for i in 0..count {
            let path = objects
                .GetValueAtIndex(i)
                .and_then(|o| o.cast::<ICoreWebView2File>())
                .and_then(|f| {
                    let mut p = PWSTR::null();
                    f.Path(&mut p)?;
                    Ok(take_pwstr(p))
                })
                .unwrap_or_default();
            out.push(path);
        }
        Ok(out)
    }
}

pub fn answer_paths(controller: ICoreWebView2Controller) -> windows::core::Result<()> {
    // SAFETY: COM calls on the WebView2 objects Tauri hands over, on its UI thread (with_webview).
    unsafe {
        let core = controller.CoreWebView2()?;
        let reply = core.clone();
        let handler = WebMessageReceivedEventHandler::create(Box::new(
            move |_, args: Option<ICoreWebView2WebMessageReceivedEventArgs>| {
                let Some(args) = args else { return Ok(()) };
                let mut source = PWSTR::null();
                args.Source(&mut source)?;
                if !is_app_page(&take_pwstr(source)) {
                    return Ok(());
                }
                let mut json = PWSTR::null();
                args.WebMessageAsJson(&mut json)?;
                let Some(id) = request_id(&take_pwstr(json)) else {
                    return Ok(());
                };
                let paths = paths_of(&args).unwrap_or_default();
                reply.PostWebMessageAsJson(&HSTRING::from(answer(id, &paths)))
            },
        ));
        let mut token = 0i64;
        core.add_WebMessageReceived(&handler, &mut token)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_path_requests() {
        assert_eq!(request_id(r#""pcPaths:7""#), Some(7));
        assert_eq!(request_id(r#"{"pcPaths":7}"#), None);
        assert_eq!(request_id(r#""pcPaths:x""#), None);
        assert_eq!(request_id(r#""{\"cmd\":\"x\"}""#), None);
        assert_eq!(request_id("not json"), None);
        assert_eq!(
            answer(3, &["C:\\a b.txt".into(), String::new()]),
            r#"{"pcPaths":3,"paths":["C:\\a b.txt",""]}"#
        );
    }
}
