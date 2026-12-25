// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! F3 viewers in windows of their own (#84, Alt+F3), as Electron main's openViewerWindow: the app's page with
//! `#viewer`, which renders only the viewer (ViewerWindow.tsx). A viewer window holds no session: its
//! capability (capabilities/viewer.json) allows only its content, reading its own file again through the
//! active session (`read` and `media` of that one path), closing itself and its title. A folder's gallery (#163)
//! reads its listed files and their thumbnails (`thumbs`) instead. A Markdown document may also show images and open
//! other Markdown files, on its own drive or share only (`document_may_reach`). Viewer windows close with the app window.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Map, Value};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::applog;
use crate::sessions::Sessions;

const WIDTH: f64 = 1000.0;
const HEIGHT: f64 = 760.0;
/// Labels of viewer windows start with this (capabilities/viewer.json matches `viewer-*`).
pub const LABEL_PREFIX: &str = "viewer-";
/// What the page's mediaUrl gives (platform/media.ts): nothing else may load in a viewer.
const MEDIA_URL: &str = "http://pcmedia.localhost/";
const MEDIA_KINDS: [&str; 5] = ["image", "video", "audio", "font", "document"];
const PS_COLOR_TOKENS: [&str; 10] =
    ["command", "comment", "keyword", "string", "operator", "variable", "parameter", "type", "number", "member"];
const APP_THEMES: [&str; 3] = ["system", "light", "dark"];
const SYNTAX_THEMES: [&str; 3] = ["powershell", "vs-dark", "vs"];
/// The viewer reads at most 4 MB of a file; UTF-16 text of that size and some room (ipcGuard's VIEWER_TEXT_MAX).
const TEXT_MAX: usize = 16 * 1024 * 1024;
/// What a viewer reads of a file at most (VIEWER_READ_MAX in src/shared/media.ts).
const READ_MAX: u64 = 4 * 1024 * 1024;
/// What one hex-mode read returns at most (RangeRead.MaxLength in the bridge, RANGE_MAX in src/renderer/src/lib/hex.ts).
const RANGE_MAX: u64 = 256 * 1024;
/// Offsets beyond this are not exact in the page's numbers.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
/// The most one part of an explanation handed to the agent chat holds (ASK_MORE_MAX in src/renderer/src/lib/explain.ts).
const ASK_MORE_MAX: usize = 200_000;
/// How a viewer window shows a file that is not media (#164): its text or its bytes.
const VIEW_MODES: [&str; 2] = ["text", "hex"];
/// The longest anchor of a link into a Markdown document.
const ANCHOR_MAX: usize = 4096;

/// What each viewer window shows, by its label.
#[derive(Default)]
pub struct Viewers {
    inner: Mutex<(u64, HashMap<String, Value>)>,
    /// The main window's "Ask more in agent chat" listeners (`viewer_ask_more_subscribe`, #174).
    ask_more: Mutex<Vec<Channel<Value>>>,
}

impl Viewers {
    fn add(&self, content: Value) -> (String, usize) {
        let mut i = self.inner.lock().unwrap();
        i.0 += 1;
        let open = i.1.len();
        let label = format!("{LABEL_PREFIX}{}", i.0);
        i.1.insert(label.clone(), content);
        (label, open)
    }

    fn get(&self, label: &str) -> Option<Value> {
        self.inner.lock().unwrap().1.get(label).cloned()
    }

    pub fn remove(&self, label: &str) {
        self.inner.lock().unwrap().1.remove(label);
    }
}

fn bounded(v: Option<&Value>, max: usize, what: &str) -> Result<String, String> {
    match v {
        Some(Value::String(s)) if s.len() <= max => Ok(s.clone()),
        Some(Value::String(_)) => Err(format!("{what} is too long")),
        _ => Err(format!("{what} must be a string")),
    }
}

fn number(v: Option<&Value>, what: &str) -> Result<f64, String> {
    v.and_then(Value::as_f64).filter(|n| n.is_finite()).ok_or_else(|| format!("{what} must be a number"))
}

/// A number, kept as it came (an integer stays one).
fn number_value(v: Option<&Value>, what: &str) -> Result<Value, String> {
    number(v, what)?;
    Ok(v.cloned().unwrap_or(Value::Null))
}

fn boolean(v: Option<&Value>, what: &str) -> Result<bool, String> {
    v.and_then(Value::as_bool).ok_or_else(|| format!("{what} must be a boolean"))
}

/// The content a viewer window may show, as ipcGuard's viewerContent: text (a read op's FileHead) or media
/// from the pcmedia scheme, the app theme and syntax colours; unknown fields are dropped.
pub fn parse_content(v: &Value) -> Result<Value, String> {
    let o = v.as_object().ok_or("The viewer content must be an object")?;
    let title = bounded(o.get("title"), 32768, "The title")?;
    let head = match o.get("head") {
        None | Some(Value::Null) => Value::Null,
        Some(h) => {
            let h = h.as_object().ok_or("The text must be an object")?;
            let text = match h.get("text") {
                None | Some(Value::Null) => Value::Null,
                t => Value::String(bounded(t, TEXT_MAX, "The text")?),
            };
            let mut head = json!({
                "path": bounded(h.get("path"), 32768, "The path")?,
                "size": number_value(h.get("size"), "The size")?,
                "truncated": boolean(h.get("truncated"), "truncated")?,
                "binary": boolean(h.get("binary"), "binary")?,
                "text": text,
            });
            // A plugin drive's -Read language hint (json, yaml…): a short id, else dropped.
            if let Some(lang) = h.get("language").and_then(Value::as_str).filter(|l| valid_language(l)) {
                head["language"] = Value::String(lang.to_string());
            }
            head
        }
    };
    let media = match o.get("media") {
        None | Some(Value::Null) => Value::Null,
        Some(m) => {
            let m = m.as_object().ok_or("The media must be an object")?;
            let kind = m
                .get("kind")
                .and_then(Value::as_str)
                .filter(|k| MEDIA_KINDS.contains(k))
                .ok_or("Unknown media kind")?;
            let url = bounded(m.get("url"), 65536, "The media URL")?;
            if !url.starts_with(MEDIA_URL) {
                return Err("Media must come from the pcmedia scheme".into());
            }
            let mut out = json!({ "kind": kind, "url": url, "size": number_value(m.get("size"), "The media size")? });
            // A camera raw's preview: whether Windows can decode the raw itself (#167).
            if let Some(full) = m.get("fullAvailable").and_then(Value::as_bool) {
                out["fullAvailable"] = json!(full);
            }
            out
        }
    };
    let gallery = match o.get("gallery") {
        None | Some(Value::Null) => Value::Null,
        Some(g) => parse_gallery(g)?,
    };
    if head.is_null() && media.is_null() && gallery.is_null() {
        return Err("The viewer has nothing to show".into());
    }
    let ps_colors = match o.get("psColors") {
        None | Some(Value::Null) => Value::Null,
        Some(c) => {
            let mut out = Map::new();
            for (k, x) in c.as_object().ok_or("The colours must be an object")? {
                if PS_COLOR_TOKENS.contains(&k.as_str()) {
                    out.insert(k.clone(), Value::String(bounded(Some(x), 64, "A colour")?));
                }
            }
            Value::Object(out)
        }
    };
    let syntax = o.get("syntax").and_then(Value::as_str).filter(|s| SYNTAX_THEMES.contains(s)).unwrap_or("powershell");
    let theme = o.get("theme").and_then(Value::as_str).filter(|t| APP_THEMES.contains(t)).unwrap_or("system");
    let mut out = json!({
        "title": title,
        "provider": match o.get("provider") { None | Some(Value::Null) => String::new(), p => bounded(p, 256, "The provider")? },
        "head": head,
        "media": media,
        "find": match o.get("find") { None | Some(Value::Null) => String::new(), f => bounded(f, 4096, "The find text")? },
        "theme": theme,
        "syntax": syntax,
        "psColors": ps_colors,
    });
    if let Some(mode) = o.get("mode").and_then(Value::as_str).filter(|m| VIEW_MODES.contains(m)) {
        out["mode"] = Value::String(mode.to_string());
    }
    if let Some(a) = o.get("anchor").filter(|a| !a.is_null()) {
        out["anchor"] = Value::String(bounded(Some(a), ANCHOR_MAX, "The anchor")?);
    }
    // The line a search found (Go to file).
    if let Some(l) = o.get("line").and_then(Value::as_u64).filter(|l| *l > 0) {
        out["line"] = json!(l);
    }
    if o.get("content") == Some(&Value::Bool(true)) {
        out["content"] = Value::Bool(true);
    }
    if !gallery.is_null() {
        out["gallery"] = gallery;
    }
    // A detached explanation (#174): what "Ask more in agent chat" hands to the conversation.
    if let Some(a) = o.get("askMore").filter(|a| !a.is_null()) {
        out["askMore"] = parse_ask_more(a)?;
    }
    Ok(out)
}

/// An explanation for the agent chat: the transcript's line and the two messages, each bounded.
fn parse_ask_more(v: &Value) -> Result<Value, String> {
    let a = v.as_object().ok_or("askMore must be an object")?;
    Ok(json!({
        "shown": bounded(a.get("shown"), 1024, "askMore.shown")?,
        "user": bounded(a.get("user"), ASK_MORE_MAX * 4, "askMore.user")?,
        "assistant": bounded(a.get("assistant"), ASK_MORE_MAX * 4, "askMore.assistant")?,
    }))
}

/// The most files a gallery window lists.
const GALLERY_MAX: usize = 50_000;
/// Thumbnail sizes in a gallery (THUMB_MIN/THUMB_MAX in src/renderer/src/lib/thumbs.ts).
const THUMB_MIN: f64 = 48.0;
const THUMB_MAX: f64 = 512.0;

/// A folder's gallery (#163, F3/Alt+F3 on a folder): its path and provider, its files (name, size, time; a name is
/// one path segment) and the thumbnail size. The window may read only these files and their thumbnails.
fn parse_gallery(v: &Value) -> Result<Value, String> {
    let g = v.as_object().ok_or("The gallery must be an object")?;
    let path = bounded(g.get("path"), 32768, "The gallery's folder")?;
    if path.is_empty() {
        return Err("The gallery needs a folder".into());
    }
    let items = g.get("items").and_then(Value::as_array).ok_or("The gallery's files must be an array")?;
    if items.len() > GALLERY_MAX {
        return Err("The gallery has too many files".into());
    }
    let mut out = Vec::with_capacity(items.len());
    for i in items {
        let n = bounded(i.get("n"), 1024, "A file name")?;
        if n.is_empty() || n == "." || n == ".." || n.chars().any(|c| c == '\\' || c == '/' || c.is_control()) {
            return Err("A gallery file name must be one path segment".into());
        }
        out.push(json!({ "n": n, "s": number_value(i.get("s"), "A file size")?, "m": number_value(i.get("m"), "A file time")? }));
    }
    Ok(json!({
        "path": path,
        "provider": bounded(g.get("provider"), 256, "The gallery's provider")?,
        "items": out,
        "size": number(g.get("size"), "The thumbnail size")?.clamp(THUMB_MIN, THUMB_MAX),
    }))
}

/// A path in a folder, as the page's joinPath (lib/entries.ts).
fn join_path(dir: &str, name: &str) -> String {
    if dir.ends_with('\\') || dir.ends_with('/') { format!("{dir}{name}") } else { format!("{dir}\\{name}") }
}

/// A file name with no folder, drive or stream: what an `ext` thumbnail (a type's icon) is asked for by.
fn plain_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 260 && !name.chars().any(|c| matches!(c, '\\' | '/' | ':') || c.is_control())
}

/// Whether path is one of the gallery's files.
fn gallery_file(gallery: &Value, path: &str) -> bool {
    let dir = gallery["path"].as_str().unwrap_or("");
    gallery["items"]
        .as_array()
        .is_some_and(|items| items.iter().any(|i| i["n"].as_str().is_some_and(|n| join_path(dir, n) == path)))
}

/// Whether a path names a Markdown file (docKind in src/renderer/src/lib/docView.ts).
fn is_markdown(path: &str) -> bool {
    let name = path.rsplit(['\\', '/']).next().unwrap_or("");
    name.rsplit_once('.').is_some_and(|(_, e)| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
}

/// A path's drive (`c:`) or share (`\\server\share`), lower case; None for anything else.
fn root_of(path: &str) -> Option<String> {
    let p = path.replace('/', "\\").to_lowercase();
    if let Some(rest) = p.strip_prefix("\\\\") {
        let mut parts = rest.split('\\');
        let (server, share) = (parts.next()?, parts.next()?);
        return (!server.is_empty() && !share.is_empty()).then(|| format!("\\\\{server}\\{share}"));
    }
    let (root, _) = p.split_once('\\')?;
    (root.len() > 1 && root.ends_with(':')).then(|| root.to_string())
}

/// Whether a document of this window (its Markdown file, or one of its gallery's folder) may name `path`: a file on the
/// same drive or share, so that a document cannot make Windows connect to another server.
fn document_may_reach(content: &Value, path: &str) -> bool {
    let own = content["title"].as_str().unwrap_or("");
    let document = is_markdown(own) || content.get("gallery").is_some_and(|g| !g.is_null());
    let plain = !path.split(['\\', '/']).any(|s| s == "..") && !path.chars().any(char::is_control);
    document && plain && root_of(own).is_some_and(|r| root_of(path) == Some(r))
}

/// The window's title: the file's name (Electron: basename of the title without trailing separators).
fn window_title(path: &str) -> String {
    let trimmed = path.trim_end_matches(['\\', '/']);
    let name = trimmed.rsplit(['\\', '/']).next().unwrap_or("");
    let t = if name.is_empty() { path } else { name };
    t.chars().filter(|c| !c.is_control()).take(260).collect()
}

/// Opens a viewer window over the app window, a little offset per open viewer. Async: building a window in a
/// synchronous command deadlocks on Windows (it runs on the event loop's thread).
#[tauri::command]
pub async fn viewer_open(app: AppHandle, viewers: State<'_, Viewers>, content: Value) -> Result<(), String> {
    open_window(&app, &viewers, applog::checked("viewer_open", parse_content(&content))?)
}

/// A Markdown document's link to another Markdown file: reads it through the active session and opens it in a window of
/// its own, in the colours of the calling one, at `anchor`.
#[tauri::command]
pub async fn viewer_open_link(
    app: AppHandle,
    window: WebviewWindow,
    viewers: State<'_, Viewers>,
    sessions: State<'_, Sessions>,
    path: String,
    anchor: String,
) -> Result<(), String> {
    let own = viewers.get(window.label()).ok_or("Not a viewer window")?;
    applog::checked("viewer_open_link", may_link(&own, &path))?;
    let s = sessions.active().ok_or("No PowerShell session")?;
    let head = s.request("read", json!({ "path": path, "max": READ_MAX })).await?;
    if head["binary"] == true {
        return Err("not a text file".into());
    }
    open_window(&app, &viewers, applog::checked("viewer_open_link", parse_content(&linked_content(&own, &path, &anchor, head)))?)
}

fn may_link(own: &Value, path: &str) -> Result<(), String> {
    if own["provider"].as_str().unwrap_or("").is_empty() || !is_markdown(path) || !document_may_reach(own, path) {
        return Err("A viewer opens only Markdown files on its document's drive".into());
    }
    Ok(())
}

/// What the linked file's window shows: like the calling window, with that file.
fn linked_content(own: &Value, path: &str, anchor: &str, head: Value) -> Value {
    json!({
        "title": path, "provider": own["provider"], "content": own["content"], "head": head, "anchor": anchor,
        "theme": own["theme"], "syntax": own["syntax"], "psColors": own["psColors"],
    })
}

fn open_window(app: &AppHandle, viewers: &Viewers, content: Value) -> Result<(), String> {
    let title = window_title(content["title"].as_str().unwrap_or(""));
    let (label, open) = viewers.add(content);
    let mut b = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html#viewer".into()))
        .title(title)
        .inner_size(WIDTH, HEIGHT)
        .min_inner_size(360.0, 240.0)
        .background_color(tauri::window::Color(0x14, 0x12, 0x10, 0xff))
        .visible(true);
    if let Some(main) = app.get_webview_window("main")
        && let (Ok(pos), Ok(size), Ok(scale)) = (main.outer_position(), main.outer_size(), main.scale_factor())
    {
        let (x, y) = (pos.x as f64 / scale, pos.y as f64 / scale);
        let (w, h) = (size.width as f64 / scale, size.height as f64 / scale);
        let offset = 24.0 * (open % 8) as f64;
        b = b.position((x + (w - WIDTH) / 2.0 + offset).round(), (y + (h - HEIGHT) / 2.0 + offset).round());
    }
    if let Err(e) = b.build() {
        applog::log(applog::Level::Warn, "viewer_failed", vec![("error", applog::variant(&e))]);
        viewers.remove(&label);
        return Err(e.to_string());
    }
    Ok(())
}

/// The calling viewer window's content.
#[tauri::command]
pub fn viewer_content(window: WebviewWindow, viewers: State<'_, Viewers>) -> Result<Value, String> {
    viewers.get(window.label()).ok_or_else(|| "Not a viewer window".into())
}

/// Reads the viewer's own file again (the refresh button): only `read` and `media` of the path it was opened
/// for (and `media` of a Markdown document's images), through the active session. The page builds the new content with the shared loadViewer.
#[tauri::command]
pub async fn viewer_request(
    window: WebviewWindow,
    viewers: State<'_, Viewers>,
    sessions: State<'_, Sessions>,
    op: String,
    args: Value,
) -> Result<Value, String> {
    let content = viewers.get(window.label()).ok_or("Not a viewer window")?;
    if content["provider"].as_str().unwrap_or("").is_empty() {
        return Err("This view cannot be read again".into());
    }
    // A document's image in an archive or a content store, or one Windows has to decode.
    let image = |p: &str| op == "media" && document_may_reach(&content, p);
    let args = match content.get("gallery").filter(|g| !g.is_null()) {
        // A folder's gallery reads its files and their thumbnails, nothing else.
        Some(g) => request_args(&op, &args, &|p| gallery_file(g, p) || image(p))?,
        None => {
            let path = content["title"].as_str().unwrap_or("");
            request_args(&op, &args, &|p| p == path || image(p))?
        }
    };
    let s = sessions.active().ok_or("No PowerShell session")?;
    s.request(&op, args).await
}

/// The arguments of a viewer's own request, rebuilt from the allowed fields only; `allowed` says which paths
/// the viewer may read (its own file, or its gallery's files).
fn request_args(op: &str, args: &Value, allowed: &dyn Fn(&str) -> bool) -> Result<Value, String> {
    if op == "thumbs" {
        let items = args.get("items").and_then(Value::as_array).ok_or("The thumbnails must be an array")?;
        if items.len() > 64 {
            return Err("At most 64 thumbnails per request".into());
        }
        let mut out = Vec::with_capacity(items.len());
        for i in items {
            let path = i.get("path").and_then(Value::as_str).unwrap_or("");
            let kind = i.get("kind").and_then(Value::as_str).filter(|k| ["file", "ext"].contains(k)).ok_or("Unknown thumbnail kind")?;
            // A type's icon reads no file (the bridge takes only the extension): a plain name is enough.
            let ok = if kind == "ext" { plain_name(path) } else { allowed(path) };
            if !ok {
                return Err("A viewer reads only its own files".into());
            }
            out.push(json!({ "path": path, "kind": kind }));
        }
        return Ok(json!({ "items": out, "size": number(args.get("size"), "The size")?.clamp(THUMB_MIN, THUMB_MAX) as u64 }));
    }
    let Some(path) = args.get("path").and_then(Value::as_str).filter(|p| allowed(p)) else {
        return Err("A viewer reads only its own file".into());
    };
    match op {
        "read" => {
            Ok(json!({ "path": path, "max": number(args.get("max"), "max")?.clamp(0.0, READ_MAX as f64) as u64 }))
        }
        "media" => {
            let decode = args.get("decode").and_then(Value::as_bool).unwrap_or(false);
            // A camera raw's preview (#166) or its full resolution (#167); nothing else.
            match args.get("raw").and_then(Value::as_str) {
                Some(raw @ ("preview" | "full")) => Ok(json!({ "path": path, "decode": decode, "raw": raw })),
                Some(_) => Err("Unknown raw mode".into()),
                None => Ok(json!({ "path": path, "decode": decode })),
            }
        }
        // The info panel (#167): the photo's EXIF.
        "imageInfo" => Ok(json!({ "path": path })),
        // The hex mode (#164): bytes at an offset, at most RANGE_MAX per request.
        "readRange" => {
            let offset = number(args.get("offset"), "offset")?;
            if offset < 0.0 || offset > MAX_SAFE_INTEGER || offset.fract() != 0.0 {
                return Err("offset must be a whole number of bytes".into());
            }
            let length = number(args.get("length"), "length")?.clamp(0.0, RANGE_MAX as f64) as u64;
            Ok(json!({ "path": path, "offset": offset as u64, "length": length }))
        }
        // The hex mode's find (#165): up to 4 patterns of at most 256 bytes (base64), from a whole offset.
        "findBytes" => {
            let from = number(args.get("from"), "from")?;
            if from < 0.0 || from > MAX_SAFE_INTEGER || from.fract() != 0.0 {
                return Err("from must be a whole number of bytes".into());
            }
            let patterns = args.get("patterns").and_then(Value::as_array).ok_or("patterns must be an array")?;
            if patterns.is_empty() || patterns.len() > 4 {
                return Err("1 to 4 patterns".into());
            }
            let mut out = Vec::new();
            for p in patterns {
                // 256 bytes are 344 base64 characters.
                let p = p.as_str().filter(|p| !p.is_empty() && p.len() <= 344).ok_or("A pattern must be base64 of 1 to 256 bytes")?;
                out.push(json!(p));
            }
            let flag = |k: &str| args.get(k).and_then(Value::as_bool).unwrap_or(false);
            Ok(json!({ "path": path, "patterns": out, "from": from as u64, "back": flag("back"), "ignoreCase": flag("ignoreCase") }))
        }
        _ => Err(format!("Bridge op not allowed in a viewer: {op}")),
    }
}

/// The main window listens for explanations a viewer window hands to the agent chat (#174 §6).
#[tauri::command]
pub fn viewer_ask_more_subscribe(viewers: State<'_, Viewers>, events: Channel<Value>) {
    viewers.ask_more.lock().unwrap().push(events);
}

/// "Ask more in agent chat" in a viewer window: its own explanation (from its stored content, not from the window)
/// goes to the main window, which gets the focus.
#[tauri::command]
pub fn viewer_ask_more(app: AppHandle, window: WebviewWindow, viewers: State<'_, Viewers>) -> Result<(), String> {
    let content = viewers.get(window.label()).ok_or("Not a viewer window")?;
    let a = content.get("askMore").filter(|a| !a.is_null()).ok_or("This window has no explanation")?;
    let mut listeners = viewers.ask_more.lock().unwrap();
    listeners.retain(|c| c.send(a.clone()).is_ok());
    if listeners.is_empty() {
        return Err("The app window is not listening".into());
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.set_focus();
    }
    Ok(())
}

/// Closes the calling viewer window (the page's window.close() does nothing in WebView2 here).
#[tauri::command]
pub fn viewer_close(window: WebviewWindow) -> Result<(), String> {
    if !window.label().starts_with(LABEL_PREFIX) {
        return Err("Not a viewer window".into());
    }
    window.close().map_err(|e| e.to_string())
}

/// A viewer language id from a plugin's -Read: lower-case letters, digits, `+`, `#`, `-`; at most 32.
fn valid_language(l: &str) -> bool {
    !l.is_empty() && l.len() <= 32 && l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"+#-".contains(&b))
}

/// Viewer windows belong to the app window: they go with it.
pub fn close_all(app: &AppHandle) {
    for (label, w) in app.webview_windows() {
        if label.starts_with(LABEL_PREFIX) {
            let _ = w.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn head() -> Value {
        json!({ "path": "C:\\a.ps1", "size": 3, "truncated": false, "binary": false, "text": "abc" })
    }

    #[test]
    fn keeps_a_detached_explanations_hand_over_bounded() {
        let c = parse_content(&json!({ "title": "a", "head": head(), "askMore": { "shown": "Explain a", "user": "u", "assistant": "x", "evil": 1 } })).unwrap();
        assert_eq!(c["askMore"], json!({ "shown": "Explain a", "user": "u", "assistant": "x" }));
        assert!(parse_content(&json!({ "title": "a", "head": head() })).unwrap().get("askMore").is_none());
        assert!(parse_content(&json!({ "title": "a", "head": head(), "askMore": { "shown": "s", "user": 1, "assistant": "" } })).is_err());
        let long = "x".repeat(ASK_MORE_MAX * 4 + 1);
        assert!(parse_content(&json!({ "title": "a", "head": head(), "askMore": { "shown": "s", "user": "u", "assistant": long } })).is_err());
    }

    #[test]
    fn keeps_text_or_pcmedia_and_known_colour_tokens_only() {
        let c = parse_content(&json!({
            "title": "C:\\a.ps1", "provider": "FileSystem", "head": head(), "media": null, "find": "b", "theme": "light", "syntax": "vs",
            "psColors": { "command": "\u{1b}[93m", "evil": "x" }, "extra": 1
        }))
        .unwrap();
        assert_eq!(
            c,
            json!({ "title": "C:\\a.ps1", "provider": "FileSystem", "head": head(), "media": null, "find": "b",
                    "theme": "light", "syntax": "vs", "psColors": { "command": "\u{1b}[93m" } })
        );
        // A plugin drive's language hint is kept when it is a plain id, dropped otherwise.
        let mut h = head();
        h["language"] = json!("json");
        assert_eq!(parse_content(&json!({ "title": "x", "head": h })).unwrap()["head"]["language"], "json");
        h["language"] = json!("<script>");
        assert!(parse_content(&json!({ "title": "x", "head": h })).unwrap()["head"].get("language").is_none());
        let media = json!({ "kind": "image", "url": "http://pcmedia.localhost/C%3A%5Ca.png?v=1", "size": 9 });
        let c = parse_content(&json!({ "title": "a.png", "media": media, "theme": "nope", "syntax": "nope", "content": true })).unwrap();
        assert_eq!(c["theme"], "system");
        assert_eq!(c["syntax"], "powershell");
        assert_eq!(c["provider"], "");
        assert_eq!(c["content"], true);
    }

    #[test]
    fn refuses_other_media_and_bad_shapes() {
        let media =
            |url: &str, kind: &str| json!({ "title": "a.png", "media": { "kind": kind, "url": url, "size": 1 } });
        assert!(parse_content(&media("file:///C:/a.png", "image")).unwrap_err().contains("pcmedia"));
        assert!(parse_content(&media("http://pcmedia.localhost.evil/x", "image")).is_err());
        assert!(parse_content(&media("http://pcmedia.localhost/x", "pdf")).is_err());
        // A raw's "Windows can decode it" (#167) stays; anything but a bool is dropped.
        let raw = |v: Value| json!({ "title": "a.raf", "media": { "kind": "image", "url": "http://pcmedia.localhost/a.jpg", "size": 1, "fullAvailable": v } });
        assert_eq!(parse_content(&raw(json!(true))).unwrap()["media"]["fullAvailable"], true);
        assert_eq!(parse_content(&raw(json!(false))).unwrap()["media"]["fullAvailable"], false);
        assert!(parse_content(&raw(json!("yes"))).unwrap()["media"].get("fullAvailable").is_none());
        assert!(parse_content(&json!({ "title": "a" })).unwrap_err().contains("nothing to show"));
        assert!(parse_content(&json!({ "title": "a", "provider": 1, "head": head() })).is_err());
        let mut h = head();
        h["binary"] = json!("no");
        assert!(parse_content(&json!({ "title": "a", "head": h })).is_err());
    }

    #[test]
    fn a_viewer_reads_only_its_own_file() {
        let own = |p: &str| p == "C:\\a.txt";
        assert_eq!(
            request_args("read", &json!({ "path": "C:\\a.txt", "max": 1e12, "x": 1 }), &own).unwrap(),
            json!({ "path": "C:\\a.txt", "max": 4194304 })
        );
        assert_eq!(
            request_args("media", &json!({ "path": "C:\\a.heic", "decode": true }), &|p| p == "C:\\a.heic").unwrap(),
            json!({ "path": "C:\\a.heic", "decode": true })
        );
        assert_eq!(
            request_args("media", &json!({ "path": "C:\\a.raf", "raw": "preview" }), &|p| p == "C:\\a.raf").unwrap(),
            json!({ "path": "C:\\a.raf", "decode": false, "raw": "preview" })
        );
        assert!(request_args("media", &json!({ "path": "C:\\a.raf", "raw": "full!" }), &|p| p == "C:\\a.raf").is_err());
        assert_eq!(
            request_args("media", &json!({ "path": "C:\\a.raf", "raw": "full" }), &|p| p == "C:\\a.raf").unwrap()["raw"],
            "full"
        );
        assert_eq!(
            request_args("imageInfo", &json!({ "path": "C:\\a.raf", "x": 1 }), &|p| p == "C:\\a.raf").unwrap(),
            json!({ "path": "C:\\a.raf" })
        );
        assert!(request_args("imageInfo", &json!({ "path": "C:\\b.raf" }), &|p| p == "C:\\a.raf").is_err());
        assert!(request_args("read", &json!({ "path": "C:\\other.txt", "max": 0 }), &own).is_err());
        assert!(request_args("run", &json!({ "path": "C:\\a.txt" }), &own).is_err());
        assert!(request_args("thumbs", &json!({ "items": [{ "path": "C:\\b.txt", "kind": "file" }], "size": 128 }), &own).is_err());
    }

    #[test]
    fn a_hex_view_reads_ranges_of_its_own_file() {
        let own = |p: &str| p == "C:\\a.bin";
        assert_eq!(
            request_args("readRange", &json!({ "path": "C:\\a.bin", "offset": 65536, "length": 1e9, "x": 1 }), &own).unwrap(),
            json!({ "path": "C:\\a.bin", "offset": 65536, "length": 262144 })
        );
        for bad in [json!(-1), json!(1.5), json!("0"), json!(1e300)] {
            assert!(request_args("readRange", &json!({ "path": "C:\\a.bin", "offset": bad, "length": 1 }), &own).is_err(), "{bad}");
        }
        assert!(request_args("readRange", &json!({ "path": "C:\\b.bin", "offset": 0, "length": 1 }), &own).is_err());

        // Finding bytes (#165): own path, bounded patterns, whole offsets; unknown fields dropped.
        assert_eq!(
            request_args("findBytes", &json!({ "path": "C:\\a.bin", "patterns": ["TVo="], "from": 10, "back": true, "x": 1 }), &own).unwrap(),
            json!({ "path": "C:\\a.bin", "patterns": ["TVo="], "from": 10, "back": true, "ignoreCase": false })
        );
        let find = |patterns: Value, from: Value| request_args("findBytes", &json!({ "path": "C:\\a.bin", "patterns": patterns, "from": from }), &own);
        assert!(find(json!([]), json!(0)).is_err());
        assert!(find(json!(["a", "b", "c", "d", "e"]), json!(0)).is_err());
        assert!(find(json!([""]), json!(0)).is_err());
        assert!(find(json!(["A".repeat(345)]), json!(0)).is_err());
        assert!(find(json!([1]), json!(0)).is_err());
        assert!(find(json!(["TVo="]), json!(-1)).is_err());
        assert!(find(json!(["TVo="]), json!(0.5)).is_err());
        assert!(request_args("findBytes", &json!({ "path": "C:\\b.bin", "patterns": ["TVo="], "from": 0 }), &own).is_err());
    }

    #[test]
    fn keeps_a_known_view_mode_only() {
        let c = |mode: Value| parse_content(&json!({ "title": "a.bin", "head": head(), "mode": mode })).unwrap();
        assert_eq!(c(json!("hex"))["mode"], "hex");
        assert!(c(json!("raw")).get("mode").is_none());
        assert!(c(json!(1)).get("mode").is_none());
    }

    fn gallery() -> Value {
        json!({ "path": "C:\\pics", "provider": "FileSystem", "size": 1000,
                "items": [{ "n": "a.jpg", "s": 3, "m": 1, "x": 1 }, { "n": "b.mp4", "s": 4, "m": 2 }] })
    }

    #[test]
    fn a_gallery_keeps_its_files_and_clamps_the_size() {
        let c = parse_content(&json!({ "title": "C:\\pics", "provider": "FileSystem", "gallery": gallery() })).unwrap();
        assert_eq!(c["gallery"]["size"], 512.0);
        assert_eq!(c["gallery"]["items"][0], json!({ "n": "a.jpg", "s": 3, "m": 1 }));
        for bad in ["..", "x\\y", "a/b", "", "a\u{7}"] {
            let mut g = gallery();
            g["items"][0]["n"] = json!(bad);
            assert!(parse_content(&json!({ "title": "t", "gallery": g })).is_err(), "{bad:?}");
        }
        assert!(parse_content(&json!({ "title": "t", "gallery": { "path": "", "items": [], "size": 128 } })).is_err());
    }

    #[test]
    fn a_gallery_reads_only_its_files_and_their_thumbnails() {
        let g = parse_gallery(&gallery()).unwrap();
        let allowed = |p: &str| gallery_file(&g, p);
        assert_eq!(
            request_args(
                "thumbs",
                &json!({ "items": [{ "path": "C:\\pics\\a.jpg", "kind": "file", "x": 1 }, { "path": "b.mp4", "kind": "ext" }], "size": 9000 }),
                &allowed
            )
            .unwrap(),
            json!({ "items": [{ "path": "C:\\pics\\a.jpg", "kind": "file" }, { "path": "b.mp4", "kind": "ext" }], "size": 512 })
        );
        // A type's icon is asked for by a plain name only.
        for bad in ["C:\\other\\x.png", "..\\x.png", "x:stream", ""] {
            assert!(request_args("thumbs", &json!({ "items": [{ "path": bad, "kind": "ext" }], "size": 64 }), &allowed).is_err(), "{bad}");
        }
        assert!(request_args("thumbs", &json!({ "items": [{ "path": "C:\\pics\\c.jpg", "kind": "file" }], "size": 1 }), &allowed).is_err());
        assert!(request_args("thumbs", &json!({ "items": [{ "path": "C:\\pics\\a.jpg", "kind": "dir" }], "size": 1 }), &allowed).is_err());
        assert!(request_args("read", &json!({ "path": "C:\\pics\\b.mp4", "max": 0 }), &allowed).is_ok());
        assert!(request_args("read", &json!({ "path": "C:\\pics", "max": 0 }), &allowed).is_err());
        assert!(request_args("media", &json!({ "path": "C:\\pics\\..\\x.jpg" }), &allowed).is_err());
    }

    #[test]
    fn a_document_reaches_markdown_and_images_on_its_drive_or_share_only() {
        let doc = |title: &str| json!({ "title": title, "provider": "FileSystem", "theme": "dark", "syntax": "vs", "psColors": null });
        let c = doc("C:\\docs\\a.md");
        assert!(document_may_reach(&c, "c:\\img\\x.heic"));
        for bad in ["D:\\x.md", "\\\\evil\\s\\x.md", "//evil/s/x.md", "C:\\docs\\..\\x.md", "x.md", "C:", ""] {
            assert!(!document_may_reach(&c, bad), "{bad}");
        }
        assert!(!document_may_reach(&doc("C:\\docs\\a.txt"), "C:\\docs\\x.png"));
        let share = doc("\\\\srv\\share\\a.md");
        assert!(document_may_reach(&share, "\\\\SRV\\share\\d\\b.md"));
        assert!(!document_may_reach(&share, "\\\\srv\\other\\b.md"));

        assert!(may_link(&c, "C:\\docs\\b.MD").is_ok());
        assert!(may_link(&c, "C:\\docs\\b.txt").is_err());
        let mut text = c.clone();
        text["provider"] = json!("");
        assert!(may_link(&text, "C:\\docs\\b.md").is_err());

        let l = parse_content(&linked_content(&c, "C:\\docs\\b.md", "set-up", head())).unwrap();
        assert_eq!((&l["title"], &l["anchor"], &l["theme"], &l["syntax"]), (&json!("C:\\docs\\b.md"), &json!("set-up"), &json!("dark"), &json!("vs")));
        assert!(parse_content(&json!({ "title": "a", "head": head(), "anchor": "x".repeat(ANCHOR_MAX + 1) })).is_err());
    }

    #[test]
    fn titles_are_file_names() {
        assert_eq!(window_title("C:\\dir\\a.ps1"), "a.ps1");
        assert_eq!(window_title("C:\\dir\\b.zip\\x/y.txt"), "y.txt");
        assert_eq!(window_title("C:\\dir\\"), "dir");
        assert_eq!(window_title("\\"), "\\");
    }
}
