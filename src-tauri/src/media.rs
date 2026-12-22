// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// pcmedia: serves local files to the media viewer (F3 on images, video, audio), as the Electron build
// did. WebView2 reaches a custom scheme at http://pcmedia.localhost/<encodeURIComponent(path)>;
// the query (?v=…, a new one per open) is ignored. Range requests answer 206, so video and audio seek.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use tauri::http::{header, Request, Response, StatusCode};

pub const SCHEME: &str = "pcmedia";

/// At most this much per answer to an open range (`bytes=N-`): the player asks again for the rest.
const CHUNK: u64 = 8 * 1024 * 1024;

/// The byte range a `Range` header asks for in a file of `len` bytes, inclusive, clamped to the file;
/// None when it is not one satisfiable `bytes=` range.
pub fn parse_range(header: &str, len: u64) -> Option<(u64, u64)> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let (a, b) = spec.split_once('-')?;
    let (a, b) = (a.trim(), b.trim());
    if len == 0 {
        return None;
    }
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        if n == 0 {
            return None;
        }
        (len.saturating_sub(n), len - 1)
    } else {
        let s: u64 = a.parse().ok()?;
        let e: u64 = if b.is_empty() { len - 1 } else { b.parse().ok()? };
        (s, e.min(len - 1))
    };
    (start <= end && start < len).then_some((start, end))
}

/// The MIME type by extension, as `mimeFor` in src/shared/media.ts.
pub fn mime_for(path: &str) -> &'static str {
    let ext = path.rsplit(['\\', '/']).next().unwrap_or("").rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("apng") => "image/apng",
        Some("jpg" | "jpeg" | "jfif") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("bmp") => "image/bmp",
        Some("ico" | "cur") => "image/x-icon",
        Some("svg") => "image/svg+xml",
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("ogv") => "video/ogg",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg" | "oga" | "opus") => "audio/ogg",
        Some("flac") => "audio/flac",
        Some("m4a") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("pdf") => "application/pdf",
        Some("jxl") => "image/jxl",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("weba") => "audio/webm",
        _ => "application/octet-stream",
    }
}

/// Decodes %XX escapes (encodeURIComponent's output) as UTF-8; None for a broken escape or bytes.
pub fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// A gallery thumbnail of the bridge (Thumbs.cs, `%TEMP%\pwshCommander\thumbs\<hash>.png`): its name changes with
/// the source's size and time, so it may be cached, and scrolling back does not read it again.
fn is_thumbnail(path: &str) -> bool {
    let p = path.to_ascii_lowercase();
    p.contains("\\pwshcommander\\thumbs\\") && p.ends_with(".png")
}

fn status(code: StatusCode, len: Option<u64>) -> Response<Vec<u8>> {
    let mut r = Response::builder().status(code).header(header::CACHE_CONTROL, "no-store");
    if let Some(len) = len {
        r = r.header(header::CONTENT_RANGE, format!("bytes */{len}"));
    }
    r.body(Vec::new()).unwrap()
}

/// Answers one request (blocking file I/O: call it off the UI thread).
pub fn respond(req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let Some(path) = percent_decode(req.uri().path().trim_start_matches('/')) else {
        return status(StatusCode::BAD_REQUEST, None);
    };
    let Ok(mut file) = File::open(&path) else { return status(StatusCode::NOT_FOUND, None) };
    let len = match file.metadata() {
        Ok(m) if m.is_file() => m.len(),
        _ => return status(StatusCode::NOT_FOUND, None),
    };
    let range = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok());
    let (code, start, end) = match range {
        Some(h) => match parse_range(h, len) {
            Some((s, e)) => {
                // An open range gets a chunk; a closed one what it asked for.
                let open = h.trim_end().ends_with('-');
                (StatusCode::PARTIAL_CONTENT, s, if open { e.min(s + CHUNK - 1) } else { e })
            }
            None => return status(StatusCode::RANGE_NOT_SATISFIABLE, Some(len)),
        },
        None => (StatusCode::OK, 0, len.saturating_sub(1)),
    };
    let count = if len == 0 { 0 } else { end - start + 1 };
    let mut body = vec![0u8; count as usize];
    if count > 0 && (file.seek(SeekFrom::Start(start)).is_err() || file.read_exact(&mut body).is_err()) {
        return status(StatusCode::INTERNAL_SERVER_ERROR, None);
    }
    let mut r = Response::builder()
        .status(code)
        .header(header::CONTENT_TYPE, mime_for(&path))
        .header(header::CONTENT_LENGTH, count.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, if is_thumbnail(&path) { "max-age=86400, immutable" } else { "no-store" });
    if code == StatusCode::PARTIAL_CONTENT {
        r = r.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"));
    }
    // Fonts load in CORS mode (images and media do not): the app's page, another origin, may read them.
    if let Some(origin) = font_origin(req, &path) {
        r = r.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin).header(header::VARY, "Origin");
    }
    r.body(body).unwrap()
}

/// The origins of the app's own page: the built app's and the dev server's (`devUrl` in tauri.conf.json).
const APP_ORIGINS: [&str; 3] = ["http://tauri.localhost", "tauri://localhost", "http://localhost:5174"];

/// The Origin to allow for a font file (#169), when the request comes from the app's page; none otherwise.
fn font_origin<'a>(req: &'a Request<Vec<u8>>, path: &str) -> Option<&'a str> {
    if !mime_for(path).starts_with("font/") {
        return None;
    }
    let origin = req.headers().get(header::ORIGIN)?.to_str().ok()?;
    APP_ORIGINS.contains(&origin).then_some(origin)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 10), Some((0, 9)));
        assert_eq!(parse_range("bytes=5-7", 10), Some((5, 7)));
        assert_eq!(parse_range("bytes=-3", 10), Some((7, 9)));
        assert_eq!(parse_range("bytes=9-20", 10), Some((9, 9)));
        assert_eq!(parse_range("bytes=10-", 10), None);
        assert_eq!(parse_range("bytes=-30", 10), Some((0, 9)));
        assert_eq!(parse_range("bytes=7-5", 10), None);
        assert_eq!(parse_range("bytes=0-1,4-5", 10), None);
        assert_eq!(parse_range("items=0-", 10), None);
        assert_eq!(parse_range("bytes=0-", 0), None);
    }

    #[test]
    fn decodes_encode_uri_component() {
        assert_eq!(percent_decode("C%3A%5Ca%20b%5C%231%20%C3%BC.jpg").as_deref(), Some("C:\\a b\\#1 ü.jpg"));
        assert_eq!(percent_decode("bad%2"), None);
        assert_eq!(percent_decode("%FF"), None);
    }

    #[test]
    fn only_thumbnails_are_cached() {
        assert!(is_thumbnail("C:\\Users\\u\\AppData\\Local\\Temp\\pwshCommander\\thumbs\\ABC.png"));
        assert!(!is_thumbnail("C:\\Users\\u\\AppData\\Local\\Temp\\pwshCommander\\decoded\\ABC.png"));
        assert!(!is_thumbnail("C:\\pics\\pwshCommander\\thumbs\\a.jpg"));
    }

    #[test]
    fn mime_types() {
        assert_eq!(mime_for("C:\\x\\A.JPG"), "image/jpeg");
        assert_eq!(mime_for("C:\\x.y\\noext"), "application/octet-stream");
        assert_eq!(mime_for("v.mp4"), "video/mp4");
        assert_eq!(mime_for("C:\\Fonts\\Inter.WOFF2"), "font/woff2");
        assert_eq!(mime_for("C:\\docs\\Manual.PDF"), "application/pdf");
    }

    fn get(path: &str, range: Option<&str>) -> Response<Vec<u8>> {
        let uri = format!("http://pcmedia.localhost/{}?v=1", path.bytes().map(|b| format!("%{b:02X}")).collect::<String>());
        let mut b = Request::builder().uri(uri);
        if let Some(r) = range {
            b = b.header(header::RANGE, r);
        }
        respond(&b.body(Vec::new()).unwrap())
    }

    #[test]
    fn serves_files_whole_and_in_ranges() {
        let dir = std::env::temp_dir().join(format!("pcmedia-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a #b ü.mp4");
        std::fs::write(&file, b"0123456789").unwrap();
        let p = file.to_str().unwrap();

        let r = get(p, None);
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.body(), b"0123456789");
        assert_eq!(r.headers()[header::CONTENT_TYPE], "video/mp4");
        assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");

        let r = get(p, Some("bytes=2-4"));
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.body(), b"234");
        assert_eq!(r.headers()[header::CONTENT_RANGE], "bytes 2-4/10");

        assert_eq!(get(p, Some("bytes=10-")).status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert!(r.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        // A font may be read by the app's page (CORS), by no other origin.
        let font = dir.join("f.ttf");
        std::fs::write(&font, b"font").unwrap();
        let from = |origin: &str| {
            let uri = format!("http://pcmedia.localhost/{}", font.to_str().unwrap().bytes().map(|b| format!("%{b:02X}")).collect::<String>());
            respond(&Request::builder().uri(uri).header(header::ORIGIN, origin).body(Vec::new()).unwrap())
        };
        assert_eq!(from("http://tauri.localhost").headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "http://tauri.localhost");
        assert!(from("https://evil.example").headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        assert_eq!(get(dir.to_str().unwrap(), None).status(), StatusCode::NOT_FOUND);
        assert_eq!(get(&format!("{p}.missing"), None).status(), StatusCode::NOT_FOUND);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
