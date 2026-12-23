// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The agent's HTTP requests (the `fetch` of src/renderer/src/agent/providers, run in the page by platform/agent.ts).
//! The page never holds a key: a header value carries `{{pc-secret:<provider id>}}`, replaced here with the
//! stored key, and only for a request to that provider's own endpoint (its configured origin). The key is
//! masked as `***` in everything sent back. Endpoints must be https, or http on this computer; redirects are
//! refused, as Electron's `redirect: 'error'`.
use std::collections::HashMap;
use std::sync::Mutex;

use futures_util::StreamExt;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;
use tauri::ipc::Channel;
use tokio::sync::oneshot;

use super::secrets::Secrets;
use crate::applog;
use crate::files::Files;

const TOKEN_START: &str = "{{pc-secret:";
const TOKEN_END: &str = "}}";

pub struct AgentHttp {
    client: reqwest::Client,
    running: Mutex<HashMap<u32, oneshot::Sender<()>>>,
}

impl Default for AgentHttp {
    fn default() -> Self {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("pwshCommander")
            .build()
            .expect("HTTP client");
        AgentHttp {
            client,
            running: Mutex::new(HashMap::new()),
        }
    }
}

impl AgentHttp {
    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }
}

#[derive(Deserialize)]
pub struct HttpRequest {
    id: u32,
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum HttpEvent {
    #[serde(rename_all = "camelCase")]
    Head {
        status: u16,
        status_text: String,
    },
    Data {
        data: String,
    },
    End,
    Error {
        message: String,
    },
}

/// localhost, 127.0.0.0/8 or [::1] (src/shared/update.ts isLoopback).
pub fn is_loopback(u: &Url) -> bool {
    match u.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// src/shared/agent.ts checkEndpoint: https, or http on this computer only.
pub fn check_endpoint(url: &str) -> Result<Url, String> {
    let u = Url::parse(url).ok();
    match u {
        Some(u) if u.scheme() == "https" || (u.scheme() == "http" && is_loopback(&u)) => Ok(u),
        _ => Err("Endpoint must be https (http only on this computer)".into()),
    }
}

/// A provider from config.json's `agent.providers`: (name, baseUrl). The first of an id counts.
pub fn provider(files: &Files, id: &str) -> Option<(String, String)> {
    let cfg = files.config_raw();
    let list = cfg.get("agent")?.get("providers")?.as_array()?;
    list.iter()
        .find(|p| p.get("id").and_then(Value::as_str) == Some(id))
        .and_then(|p| {
            Some((
                p.get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(id)
                    .to_string(),
                p.get("baseUrl")?.as_str()?.to_string(),
            ))
        })
}

/// The kind of the provider an endpoint belongs to, for the log: its name and URL are the user's.
fn provider_kind(files: &Files, url: &Url) -> applog::Val {
    let cfg = files.config_raw();
    let list = cfg.get("agent").and_then(|a| a["providers"].as_array()).map(Vec::as_slice).unwrap_or_default();
    let of = |p: &&Value| p["baseUrl"].as_str().and_then(|b| Url::parse(b).ok()).is_some_and(|b| b.origin() == url.origin());
    applog::known(list.iter().find(of).and_then(|p| p["kind"].as_str()).unwrap_or(""), &["anthropic", "openai", "azure", "ollama", "openaiCompatible", "copilot"])
}

/// What went wrong with a request, without its URL.
fn error_kind(e: &reqwest::Error) -> &'static str {
    if e.is_timeout() {
        "timeout"
    } else if e.is_connect() {
        "connect"
    } else if e.is_body() || e.is_decode() {
        "body"
    } else {
        "request"
    }
}

/// The ids of every provider in config.json.
pub fn provider_ids(files: &Files) -> Vec<String> {
    let cfg = files.config_raw();
    let Some(list) = cfg
        .get("agent")
        .and_then(|a| a.get("providers"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|p| p.get("id").and_then(Value::as_str).map(str::to_string))
        .collect()
}

/// The provider id named by a header's secret token, if it carries one.
pub fn token_id(value: &str) -> Option<&str> {
    let start = value.find(TOKEN_START)? + TOKEN_START.len();
    let len = value[start..].find(TOKEN_END)?;
    Some(&value[start..start + len])
}

pub fn token(id: &str) -> String {
    format!("{TOKEN_START}{id}{TOKEN_END}")
}

/// A provider as resolve_headers needs it: (name, base URL, its stored key).
pub type ProviderKey = (String, String, Option<String>);
/// The headers to send and the key they carry (to mask in the response).
pub type Resolved = (Vec<(String, String)>, Option<String>);

/// Puts the key into the headers that ask for it. The key goes only to its provider's own origin.
pub fn resolve_headers(
    headers: &[(String, String)],
    url: &Url,
    lookup: impl Fn(&str) -> Option<ProviderKey>,
) -> Result<Resolved, String> {
    let mut secret = None;
    let mut out = Vec::with_capacity(headers.len());
    for (name, value) in headers {
        let Some(id) = token_id(value) else {
            out.push((name.clone(), value.clone()));
            continue;
        };
        let (pname, base, key) = lookup(id).ok_or_else(|| format!("Unknown provider: {id}"))?;
        let base = check_endpoint(&base)?;
        if base.origin() != url.origin() {
            return Err(format!(
                "The key of {pname} is sent only to its own endpoint ({})",
                base.origin().ascii_serialization()
            ));
        }
        let key = key
            .ok_or_else(|| format!("No API key stored for {pname}: add it in Settings → Agent"))?;
        out.push((name.clone(), value.replace(&token(id), &key)));
        secret = Some(key);
    }
    Ok((out, secret))
}

/// Splits off the complete lines of `buf` (up to its last newline) as text with the secret masked.
pub fn take_lines(buf: &mut Vec<u8>, secret: Option<&str>, all: bool) -> Option<String> {
    let end = if all {
        buf.len()
    } else {
        buf.iter().rposition(|&b| b == b'\n')? + 1
    };
    if end == 0 {
        return None;
    }
    let chunk: Vec<u8> = buf.drain(..end).collect();
    let text = String::from_utf8_lossy(&chunk).into_owned();
    Some(match secret {
        Some(s) if !s.is_empty() => text.replace(s, "***"),
        _ => text,
    })
}

#[tauri::command]
pub async fn agent_http(
    http: State<'_, AgentHttp>,
    files: State<'_, Files>,
    secrets: State<'_, Secrets>,
    request: HttpRequest,
    events: Channel<HttpEvent>,
) -> Result<(), String> {
    let url = applog::checked("agent_http", check_endpoint(&request.url))?;
    let kind = provider_kind(&files, &url);
    let failed = |error: &'static str, status: u16| {
        applog::log(applog::Level::Warn, "agent_http_failed", vec![("provider", kind.clone()), ("error", error.into()), ("status", status.into())]);
    };
    let (headers, secret) = resolve_headers(&request.headers, &url, |id| {
        provider(&files, id).map(|(name, base)| (name, base, secrets.get(id)))
    })?;
    let method = reqwest::Method::from_bytes(request.method.to_ascii_uppercase().as_bytes())
        .map_err(|_| "Unknown method".to_string())?;
    let mut req = http.client.request(method, url);
    for (n, v) in &headers {
        req = req.header(n, v);
    }
    if let Some(b) = request.body {
        req = req.body(b);
    }
    let (stop_tx, mut stop) = oneshot::channel();
    http.running.lock().unwrap().insert(request.id, stop_tx);
    let id = request.id;
    let mask = |e: reqwest::Error| {
        failed(error_kind(&e), 0);
        let m = e.to_string();
        match &secret {
            Some(s) if !s.is_empty() => m.replace(s.as_str(), "***"),
            _ => m,
        }
    };
    let result = async {
        let res = tokio::select! {
            r = req.send() => r.map_err(mask)?,
            _ = &mut stop => return Ok(()),
        };
        let status = res.status();
        if !status.is_success() {
            failed("status", status.as_u16());
        }
        if status.is_redirection() {
            return Err(format!(
                "{} {}: redirects are not followed",
                status.as_u16(),
                status.canonical_reason().unwrap_or("")
            ));
        }
        let head = HttpEvent::Head {
            status: status.as_u16(),
            status_text: status.canonical_reason().unwrap_or("").to_string(),
        };
        if events.send(head).is_err() {
            return Ok(());
        }
        let mut body = res.bytes_stream();
        let mut buf = Vec::new();
        loop {
            let next = tokio::select! {
                n = body.next() => n,
                _ = &mut stop => return Ok(()),
            };
            match next {
                Some(Ok(bytes)) => {
                    buf.extend_from_slice(&bytes);
                    if let Some(data) = take_lines(&mut buf, secret.as_deref(), false)
                        && events.send(HttpEvent::Data { data }).is_err()
                    {
                        return Ok(());
                    }
                }
                Some(Err(e)) => {
                    let _ = events.send(HttpEvent::Error { message: mask(e) });
                    return Ok(());
                }
                None => break,
            }
        }
        if let Some(data) = take_lines(&mut buf, secret.as_deref(), true) {
            let _ = events.send(HttpEvent::Data { data });
        }
        let _ = events.send(HttpEvent::End);
        Ok(())
    }
    .await;
    http.running.lock().unwrap().remove(&id);
    result
}

/// Stops a request (the page's AbortSignal).
#[tauri::command]
pub fn agent_http_abort(http: State<'_, AgentHttp>, id: u32) {
    if let Some(tx) = http.running.lock().unwrap().remove(&id) {
        let _ = tx.send(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lookup(id: &str) -> Option<ProviderKey> {
        match id {
            "p" => Some((
                "Local".into(),
                "http://127.0.0.1:9/v1".into(),
                Some("sk-1".into()),
            )),
            "nokey" => Some(("Nokey".into(), "http://127.0.0.1:9/v1".into(), None)),
            "plain" => Some((
                "Plain".into(),
                "http://example.com/v1".into(),
                Some("x".into()),
            )),
            _ => None,
        }
    }

    #[test]
    fn endpoints_are_https_or_loopback_http() {
        assert!(check_endpoint("https://api.openai.com/v1").is_ok());
        assert!(check_endpoint("http://127.0.0.1:11434/v1").is_ok());
        assert!(check_endpoint("http://localhost:1/").is_ok());
        assert!(check_endpoint("http://[::1]:1/").is_ok());
        assert!(check_endpoint("http://example.com/").is_err());
        assert!(check_endpoint("file:///c:/x").is_err());
        assert!(check_endpoint("not a url").is_err());
    }

    #[test]
    fn the_key_replaces_its_token_only_for_its_own_origin() {
        let url = Url::parse("http://127.0.0.1:9/v1/chat/completions").unwrap();
        let h = vec![
            (
                "authorization".to_string(),
                format!("Bearer {}", token("p")),
            ),
            ("x".to_string(), "y".to_string()),
        ];
        let (out, secret) = resolve_headers(&h, &url, lookup).unwrap();
        assert_eq!(out[0].1, "Bearer sk-1");
        assert_eq!(out[1].1, "y");
        assert_eq!(secret.as_deref(), Some("sk-1"));

        let other = Url::parse("http://127.0.0.1:10/v1/models").unwrap();
        let e = resolve_headers(&h, &other, lookup).unwrap_err();
        assert!(e.contains("only to its own endpoint"), "{e}");

        let nokey = vec![("authorization".to_string(), token("nokey"))];
        assert!(
            resolve_headers(&nokey, &url, lookup)
                .unwrap_err()
                .starts_with("No API key stored for Nokey")
        );
        let unknown = vec![("authorization".to_string(), token("zz"))];
        assert_eq!(
            resolve_headers(&unknown, &url, lookup).unwrap_err(),
            "Unknown provider: zz"
        );
        // A provider whose base URL is plain http elsewhere never gets its key sent.
        let plain = vec![("authorization".to_string(), token("plain"))];
        let u = Url::parse("http://example.com/v1/models").unwrap();
        assert!(resolve_headers(&plain, &u, lookup).is_err());
    }

    #[test]
    fn headers_without_a_token_pass_unchanged() {
        let url = Url::parse("https://example.com/").unwrap();
        let (out, secret) = resolve_headers(&[("a".into(), "b".into())], &url, lookup).unwrap();
        assert_eq!(out, vec![("a".to_string(), "b".to_string())]);
        assert_eq!(secret, None);
    }

    #[test]
    fn whole_lines_go_out_with_the_key_masked() {
        let mut buf = b"data: sk-1 one\ndata: par".to_vec();
        assert_eq!(
            take_lines(&mut buf, Some("sk-1"), false).as_deref(),
            Some("data: *** one\n")
        );
        assert_eq!(buf, b"data: par");
        assert_eq!(take_lines(&mut buf, Some("sk-1"), false), None);
        // A key split across reads is still masked: the line goes out only once it is whole.
        buf.extend_from_slice(b"t sk-");
        assert_eq!(take_lines(&mut buf, Some("sk-1"), false), None);
        buf.extend_from_slice(b"1\n");
        assert_eq!(
            take_lines(&mut buf, Some("sk-1"), false).as_deref(),
            Some("data: part ***\n")
        );
        buf.extend_from_slice("{\"x\":\"ü sk-1\"}".as_bytes());
        assert_eq!(
            take_lines(&mut buf, Some("sk-1"), true).as_deref(),
            Some("{\"x\":\"ü ***\"}")
        );
        assert!(buf.is_empty());
        assert_eq!(take_lines(&mut buf, None, true), None);
    }
}
