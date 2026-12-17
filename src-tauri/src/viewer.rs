//! F3 viewers in windows of their own (#84, Alt+F3), as Electron main's openViewerWindow: the app's page with
//! `#viewer`, which renders only the viewer (ViewerWindow.tsx). A viewer window holds no session: its
//! capability (capabilities/viewer.json) allows only its content, reading its own file again through the
//! active session (`read` and `media` of that one path), closing itself and its title. Viewer windows close
//! with the app window.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::sessions::Sessions;

const WIDTH: f64 = 1000.0;
const HEIGHT: f64 = 760.0;
/// Labels of viewer windows start with this (capabilities/viewer.json matches `viewer-*`).
pub const LABEL_PREFIX: &str = "viewer-";
/// What the page's mediaUrl gives (platform/media.ts): nothing else may load in a viewer.
const MEDIA_URL: &str = "http://pcmedia.localhost/";
const MEDIA_KINDS: [&str; 3] = ["image", "video", "audio"];
const PS_COLOR_TOKENS: [&str; 10] =
    ["command", "comment", "keyword", "string", "operator", "variable", "parameter", "type", "number", "member"];
const SYNTAX_THEMES: [&str; 3] = ["powershell", "vs-dark", "vs"];
/// The viewer reads at most 4 MB of a file; UTF-16 text of that size and some room (ipcGuard's VIEWER_TEXT_MAX).
const TEXT_MAX: usize = 16 * 1024 * 1024;
/// What a viewer reads of a file at most (VIEWER_READ_MAX in src/shared/media.ts).
const READ_MAX: u64 = 4 * 1024 * 1024;

/// What each viewer window shows, by its label.
#[derive(Default)]
pub struct Viewers {
    inner: Mutex<(u64, HashMap<String, Value>)>,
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
/// from the pcmedia scheme, the syntax colours; unknown fields are dropped.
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
            json!({ "kind": kind, "url": url, "size": number_value(m.get("size"), "The media size")? })
        }
    };
    if head.is_null() && media.is_null() {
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
    let mut out = json!({
        "title": title,
        "provider": match o.get("provider") { None | Some(Value::Null) => String::new(), p => bounded(p, 256, "The provider")? },
        "head": head,
        "media": media,
        "find": match o.get("find") { None | Some(Value::Null) => String::new(), f => bounded(f, 4096, "The find text")? },
        "syntax": syntax,
        "psColors": ps_colors,
    });
    if o.get("content") == Some(&Value::Bool(true)) {
        out["content"] = Value::Bool(true);
    }
    Ok(out)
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
    let content = parse_content(&content)?;
    let title = window_title(content["title"].as_str().unwrap_or(""));
    let (label, open) = viewers.add(content);
    let mut b = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("index.html#viewer".into()))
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
/// for, through the active session. The page builds the new content with the shared loadViewer.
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
    let path = content["title"].as_str().unwrap_or("");
    let args = request_args(&op, &args, path)?;
    let s = sessions.active().ok_or("No PowerShell session")?;
    s.request(&op, args).await
}

/// The arguments of a viewer's own request, rebuilt from the allowed fields only.
fn request_args(op: &str, args: &Value, path: &str) -> Result<Value, String> {
    if args.get("path").and_then(Value::as_str) != Some(path) {
        return Err("A viewer reads only its own file".into());
    }
    match op {
        "read" => {
            Ok(json!({ "path": path, "max": number(args.get("max"), "max")?.clamp(0.0, READ_MAX as f64) as u64 }))
        }
        "media" => Ok(json!({ "path": path, "decode": args.get("decode").and_then(Value::as_bool).unwrap_or(false) })),
        _ => Err(format!("Bridge op not allowed in a viewer: {op}")),
    }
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
    fn keeps_text_or_pcmedia_and_known_colour_tokens_only() {
        let c = parse_content(&json!({
            "title": "C:\\a.ps1", "provider": "FileSystem", "head": head(), "media": null, "find": "b", "syntax": "vs",
            "psColors": { "command": "\u{1b}[93m", "evil": "x" }, "extra": 1
        }))
        .unwrap();
        assert_eq!(
            c,
            json!({ "title": "C:\\a.ps1", "provider": "FileSystem", "head": head(), "media": null, "find": "b",
                    "syntax": "vs", "psColors": { "command": "\u{1b}[93m" } })
        );
        // A plugin drive's language hint is kept when it is a plain id, dropped otherwise.
        let mut h = head();
        h["language"] = json!("json");
        assert_eq!(parse_content(&json!({ "title": "x", "head": h })).unwrap()["head"]["language"], "json");
        h["language"] = json!("<script>");
        assert!(parse_content(&json!({ "title": "x", "head": h })).unwrap()["head"].get("language").is_none());
        let media = json!({ "kind": "image", "url": "http://pcmedia.localhost/C%3A%5Ca.png?v=1", "size": 9 });
        let c = parse_content(&json!({ "title": "a.png", "media": media, "syntax": "nope", "content": true })).unwrap();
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
        assert!(parse_content(&json!({ "title": "a" })).unwrap_err().contains("nothing to show"));
        assert!(parse_content(&json!({ "title": "a", "provider": 1, "head": head() })).is_err());
        let mut h = head();
        h["binary"] = json!("no");
        assert!(parse_content(&json!({ "title": "a", "head": h })).is_err());
    }

    #[test]
    fn a_viewer_reads_only_its_own_file() {
        assert_eq!(
            request_args("read", &json!({ "path": "C:\\a.txt", "max": 1e12, "x": 1 }), "C:\\a.txt").unwrap(),
            json!({ "path": "C:\\a.txt", "max": 4194304 })
        );
        assert_eq!(
            request_args("media", &json!({ "path": "C:\\a.heic", "decode": true }), "C:\\a.heic").unwrap(),
            json!({ "path": "C:\\a.heic", "decode": true })
        );
        assert!(request_args("read", &json!({ "path": "C:\\other.txt", "max": 0 }), "C:\\a.txt").is_err());
        assert!(request_args("run", &json!({ "path": "C:\\a.txt" }), "C:\\a.txt").is_err());
    }

    #[test]
    fn titles_are_file_names() {
        assert_eq!(window_title("C:\\dir\\a.ps1"), "a.ps1");
        assert_eq!(window_title("C:\\dir\\b.zip\\x/y.txt"), "y.txt");
        assert_eq!(window_title("C:\\dir\\"), "dir");
        assert_eq!(window_title("\\"), "\\");
    }
}
