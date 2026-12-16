//! GitHub sign-in for GitHub Models (src/main/agent/github.ts): the OAuth device flow. The user enters a code
//! on github.com while Rust polls for the token, which is stored as the provider's key with the account's
//! login. The page never sees the token. One sign-in at a time.
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tokio::sync::{oneshot, watch};

use super::http::{AgentHttp, is_loopback};
use super::secrets::Secrets;

/// The GitHub App behind the sign-in (zemires'; Device Flow on, "Models: read"). Its client ID is public.
pub const GITHUB_CLIENT_ID: &str = "Iv23lic0Zi4r4x0v7508";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Debug, PartialEq)]
pub struct Endpoints {
    /// github.com: the device code and token requests, and the page where the user enters the code.
    pub web: String,
    /// api.github.com: the signed-in user.
    pub api: String,
}

/// github.com, or for tests `PWSHCMD_GITHUB_URL` when it points at loopback (anything else is ignored).
pub fn endpoints(env: Option<String>) -> Endpoints {
    if let Some(u) = env
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| reqwest::Url::parse(s).ok())
        && (u.scheme() == "http" || u.scheme() == "https")
        && is_loopback(&u)
    {
        let o = u.origin().ascii_serialization();
        return Endpoints {
            web: o.clone(),
            api: o,
        };
    }
    Endpoints {
        web: "https://github.com".into(),
        api: "https://api.github.com".into(),
    }
}

pub fn client_id(env: Option<String>) -> String {
    env.map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| GITHUB_CLIENT_ID.to_string())
}

/// Where the login of the account a provider's token belongs to is kept, next to the token.
pub fn login_key(provider_id: &str) -> String {
    format!("{provider_id}#github-login")
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCode {
    #[serde(skip)]
    device_code: String,
    user_code: String,
    verification_uri: String,
    expires_in: u64,
    #[serde(skip)]
    interval: u64,
}

const CANCELLED: &str = "Sign-in cancelled";

/// Runs `f` unless the sign-in is cancelled first.
async fn or_cancel<T>(
    cancel: &mut watch::Receiver<bool>,
    f: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    if *cancel.borrow() {
        return Err(CANCELLED.into());
    }
    tokio::select! {
        r = f => r,
        _ = cancel.wait_for(|c| *c) => Err(CANCELLED.into()),
    }
}

async fn post(
    client: &reqwest::Client,
    url: &str,
    params: &[(&str, &str)],
) -> Result<Map<String, Value>, String> {
    let res = client
        .post(url)
        .header("accept", "application/json")
        .form(params)
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Could not reach GitHub: {e}"))?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(m)) if status.is_success() => Ok(m),
        _ => Err(format!(
            "GitHub answered {}: {}",
            status.as_u16(),
            text.chars().take(200).collect::<String>()
        )),
    }
}

fn error_text(r: &Map<String, Value>) -> String {
    let s = |k: &str| {
        r.get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    s("error_description")
        .or_else(|| s("error"))
        .unwrap_or_default()
}

/// Checks GitHub's answer to the device code request; the verification page must be GitHub's own.
pub fn parse_device_code(r: &Map<String, Value>, ep: &Endpoints) -> Result<DeviceCode, String> {
    if r.get("error").is_some_and(|e| !e.is_null()) {
        return Err(format!("GitHub refused the sign-in: {}", error_text(r)));
    }
    let s = |k: &str| r.get(k).and_then(Value::as_str).map(str::to_string);
    let (Some(device_code), Some(user_code), Some(verification_uri), Some(expires_in)) = (
        s("device_code"),
        s("user_code"),
        s("verification_uri"),
        r.get("expires_in").and_then(Value::as_u64),
    ) else {
        return Err("GitHub sent an unexpected answer to the sign-in request".into());
    };
    let origin = reqwest::Url::parse(&verification_uri)
        .map(|u| u.origin().ascii_serialization())
        .unwrap_or_default();
    if origin != ep.web {
        return Err(format!(
            "GitHub sent a verification page on another site: {verification_uri}"
        ));
    }
    let interval = r.get("interval").and_then(Value::as_u64).unwrap_or(5);
    Ok(DeviceCode {
        device_code,
        user_code,
        verification_uri,
        expires_in,
        interval,
    })
}

/// What one poll answer means: the token, wait (with a new interval), or a final error.
#[derive(Debug, PartialEq)]
pub enum Poll {
    Token(String),
    Wait(u64),
    Fail(String),
}

pub fn poll_answer(r: &Map<String, Value>, interval: u64) -> Poll {
    if let Some(t) = r
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
    {
        return Poll::Token(t.to_string());
    }
    match r.get("error").and_then(Value::as_str) {
        Some("authorization_pending") => Poll::Wait(interval),
        Some("slow_down") => Poll::Wait(
            r.get("interval")
                .and_then(Value::as_u64)
                .unwrap_or(interval + 5),
        ),
        Some("expired_token") => Poll::Fail("The code expired: sign in again.".into()),
        Some("access_denied") => Poll::Fail("Sign-in was cancelled on GitHub.".into()),
        _ => Poll::Fail(format!("GitHub refused the sign-in: {}", error_text(r))),
    }
}

async fn poll_token(
    client: &reqwest::Client,
    id: &str,
    code: &DeviceCode,
    ep: &Endpoints,
    cancel: &mut watch::Receiver<bool>,
) -> Result<String, String> {
    let deadline = Instant::now() + Duration::from_secs(code.expires_in);
    let mut interval = code.interval;
    loop {
        or_cancel(cancel, async {
            tokio::time::sleep(Duration::from_secs(interval)).await;
            Ok(())
        })
        .await?;
        let url = format!("{}/login/oauth/access_token", ep.web);
        let params = [
            ("client_id", id),
            ("device_code", code.device_code.as_str()),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ];
        let r = or_cancel(cancel, post(client, &url, &params)).await?;
        match poll_answer(&r, interval) {
            Poll::Token(t) => return Ok(t),
            Poll::Wait(i) => interval = i,
            Poll::Fail(e) => return Err(e),
        }
        if Instant::now() > deadline {
            return Err("The code expired: sign in again.".into());
        }
    }
}

async fn login_of(client: &reqwest::Client, token: &str, ep: &Endpoints) -> Result<String, String> {
    let res = client
        .get(format!("{}/user", ep.api))
        .header("accept", "application/vnd.github+json")
        .header("authorization", format!("Bearer {token}"))
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Could not reach GitHub: {e}"))?;
    let status = res.status();
    let v: Value =
        serde_json::from_str(&res.text().await.unwrap_or_default()).unwrap_or(Value::Null);
    match v.get("login").and_then(Value::as_str) {
        Some(l) if status.is_success() => Ok(l.to_string()),
        _ => Err(format!(
            "GitHub answered {} for the signed-in user",
            status.as_u16()
        )),
    }
}

struct Flow {
    id: String,
    cancel: watch::Sender<bool>,
    done: Option<oneshot::Receiver<Result<String, String>>>,
}

#[derive(Default)]
pub struct GithubSignIn {
    flow: Mutex<Option<Flow>>,
}

impl GithubSignIn {
    fn cancel(&self) {
        if let Some(f) = self.flow.lock().unwrap().take() {
            let _ = f.cancel.send(true);
        }
    }
}

#[tauri::command]
pub async fn agent_github_start(
    app: AppHandle,
    signin: State<'_, GithubSignIn>,
    http: State<'_, AgentHttp>,
    id: String,
) -> Result<DeviceCode, String> {
    signin.cancel();
    let ep = endpoints(std::env::var("PWSHCMD_GITHUB_URL").ok());
    let cid = client_id(std::env::var("PWSHCMD_GITHUB_CLIENT_ID").ok());
    let client = http.client().clone();
    let (cancel_tx, mut cancel) = watch::channel(false);
    let (done_tx, done_rx) = oneshot::channel();
    *signin.flow.lock().unwrap() = Some(Flow {
        id: id.clone(),
        cancel: cancel_tx,
        done: Some(done_rx),
    });
    let url = format!("{}/login/device/code", ep.web);
    let r = or_cancel(
        &mut cancel,
        post(&client, &url, &[("client_id", cid.as_str()), ("scope", "")]),
    )
    .await;
    let code = match r.and_then(|r| parse_device_code(&r, &ep)) {
        Ok(c) => c,
        Err(e) => {
            let mut f = signin.flow.lock().unwrap();
            if f.as_ref().is_some_and(|f| f.id == id) {
                *f = None;
            }
            return Err(e);
        }
    };
    let _ = app.clipboard().write_text(code.user_code.clone());
    let poll = code.clone();
    tauri::async_runtime::spawn(async move {
        let result = async {
            let token = poll_token(&client, &cid, &poll, &ep, &mut cancel).await?;
            let login = or_cancel(&mut cancel, login_of(&client, &token, &ep)).await?;
            let secrets = app.state::<Secrets>();
            secrets.set(&id, &token)?;
            secrets.set(&login_key(&id), &login)?;
            Ok(login)
        }
        .await;
        let _ = done_tx.send(result);
    });
    Ok(code)
}

/// Resolves with the login once the token is stored; fails when refused, expired or cancelled.
#[tauri::command]
pub async fn agent_github_wait(
    signin: State<'_, GithubSignIn>,
    id: String,
) -> Result<String, String> {
    let rx = {
        let mut f = signin.flow.lock().unwrap();
        match f.as_mut() {
            Some(flow) if flow.id == id => flow.done.take(),
            _ => None,
        }
    }
    .ok_or("No sign-in is in progress")?;
    let r = rx.await.unwrap_or_else(|_| Err(CANCELLED.into()));
    let mut f = signin.flow.lock().unwrap();
    if f.as_ref()
        .is_some_and(|flow| flow.id == id && flow.done.is_none())
    {
        *f = None;
    }
    r
}

#[tauri::command]
pub fn agent_github_cancel(signin: State<'_, GithubSignIn>) {
    signin.cancel();
}

/// The login of each provider signed in with GitHub (any id in secrets.json).
#[tauri::command]
pub fn agent_github_logins(secrets: State<'_, Secrets>) -> Map<String, Value> {
    secrets
        .ids()
        .into_iter()
        .filter_map(|id| secrets.get(&login_key(&id)).map(|l| (id, Value::String(l))))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn obj(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn only_loopback_replaces_github() {
        let gh = Endpoints {
            web: "https://github.com".into(),
            api: "https://api.github.com".into(),
        };
        assert_eq!(endpoints(None), gh);
        assert_eq!(endpoints(Some("https://evil.example".into())), gh);
        assert_eq!(endpoints(Some("nonsense".into())), gh);
        let local = endpoints(Some(" http://127.0.0.1:4567/x ".into()));
        assert_eq!(
            local,
            Endpoints {
                web: "http://127.0.0.1:4567".into(),
                api: "http://127.0.0.1:4567".into()
            }
        );
        assert_eq!(client_id(None), GITHUB_CLIENT_ID);
        assert_eq!(client_id(Some(" abc ".into())), "abc");
        assert_eq!(login_key("p"), "p#github-login");
    }

    #[test]
    fn the_verification_page_must_be_githubs() {
        let ep = endpoints(None);
        let good = obj(
            json!({"device_code":"d","user_code":"ABCD-1234","verification_uri":"https://github.com/login/device","expires_in":900}),
        );
        let c = parse_device_code(&good, &ep).unwrap();
        assert_eq!((c.user_code.as_str(), c.interval), ("ABCD-1234", 5));
        let mut bad = good.clone();
        bad.insert(
            "verification_uri".into(),
            json!("https://github.com.evil.example/login/device"),
        );
        assert!(
            parse_device_code(&bad, &ep)
                .unwrap_err()
                .contains("another site")
        );
        assert!(
            parse_device_code(
                &obj(json!({"error":"unsupported","error_description":"no"})),
                &ep
            )
            .unwrap_err()
            .ends_with(": no")
        );
        assert!(
            parse_device_code(&obj(json!({"user_code":"x"})), &ep)
                .unwrap_err()
                .contains("unexpected")
        );
    }

    #[test]
    fn poll_answers() {
        assert_eq!(
            poll_answer(&obj(json!({"access_token":"t"})), 5),
            Poll::Token("t".into())
        );
        assert_eq!(
            poll_answer(&obj(json!({"error":"authorization_pending"})), 5),
            Poll::Wait(5)
        );
        assert_eq!(
            poll_answer(&obj(json!({"error":"slow_down","interval":12})), 5),
            Poll::Wait(12)
        );
        assert_eq!(
            poll_answer(&obj(json!({"error":"slow_down"})), 5),
            Poll::Wait(10)
        );
        assert_eq!(
            poll_answer(&obj(json!({"error":"expired_token"})), 5),
            Poll::Fail("The code expired: sign in again.".into())
        );
        assert_eq!(
            poll_answer(&obj(json!({"error":"access_denied"})), 5),
            Poll::Fail("Sign-in was cancelled on GitHub.".into())
        );
    }
}
