// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The GitHub Copilot provider (#125; docs/design/plans/2026-12-17-copilot-provider.md).
//!
//! Copilot has no plain chat API for other apps: GitHub's runtime (Copilot SDK) runs the tool loop and keeps the
//! conversation. It runs here as a child process (`runtime.rs` downloads it on demand), in Empty mode, its
//! session limited to our tools (`availableTools`), each declared without a handler: a call arrives as
//! `external_tool.requested`, goes to the page as `{t:'tool'}` (the same approval cards) and its result comes
//! back through `agent_copilot_tool_result`. Every other tool is denied (no permission handler). Sign-in is the
//! runtime's own device flow; its credential stays in the runtime's folder, `%LOCALAPPDATA%\pwshCommander\copilot`,
//! which also holds each session's transcript until the conversation ends (New, /clear, quitting).
pub mod runtime;

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use copilot_sdk::session::Session;
use copilot_sdk::session_events::SessionEventType;
use copilot_sdk::types::{CreateSessionOptions, SystemMessageConfig};
use copilot_sdk::{CliProgram, Client, ClientMode, ClientOptions, RuntimeConnection, SpawnedProcessOptions};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tokio::sync::{Mutex as AsyncMutex, oneshot};

use crate::applog;
use runtime::{RuntimeStatus, RuntimeStore};

pub const NEEDS_RUNTIME: &str = "GitHub Copilot needs its runtime: download it in Settings → Agent";
pub const NEEDS_SIGN_IN: &str = "GitHub Copilot: sign in with GitHub in Settings → Agent";

const MAX_TEXT: usize = 1_000_000;
const MAX_TOOLS: usize = 64;

pub struct Copilot {
    pub runtime: RuntimeStore,
    download: reqwest::Client,
    /// The runtime's COPILOT_HOME: its saved sign-in, settings and session transcripts.
    home: PathBuf,
    client: AsyncMutex<Option<Client>>,
    chat: AsyncMutex<Option<Live>>,
    /// Tool calls waiting for the page: tool call id → (session id, request id).
    pending: Mutex<HashMap<String, (String, String)>>,
    /// Stops the running turn.
    stop: Mutex<Option<oneshot::Sender<()>>>,
    /// The sign-in flow in progress.
    flow: Mutex<Option<String>>,
}

/// The conversation's runtime session.
struct Live {
    conversation: String,
    model: String,
    session: Arc<Session>,
}

impl Copilot {
    pub fn from_env() -> Self {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        Self::new(local.join("pwshCommander").join("copilot"), RuntimeStore::from_env())
    }

    /// The runtime's home (sign-in, transcripts) and where its program is installed.
    pub fn new(home: PathBuf, runtime: RuntimeStore) -> Self {
        Copilot {
            runtime,
            download: runtime::client(),
            home,
            client: AsyncMutex::new(None),
            chat: AsyncMutex::new(None),
            pending: Mutex::new(HashMap::new()),
            stop: Mutex::new(None),
            flow: Mutex::new(None),
        }
    }

    /// The running runtime, started on first use.
    async fn client(&self) -> Result<Client, String> {
        let mut g = self.client.lock().await;
        if let Some(c) = g.as_ref() {
            return Ok(c.clone());
        }
        let program = self.runtime.program().ok_or(NEEDS_RUNTIME)?;
        std::fs::create_dir_all(&self.home).map_err(|e| format!("{}: {e}", self.home.display()))?;
        // Transcripts of conversations a crash left behind.
        let _ = std::fs::remove_dir_all(self.home.join("session-state"));
        let mut process = SpawnedProcessOptions::new().with_owned(|o| o.with_base_directory(self.home.clone()));
        process.program = CliProgram::Path(program);
        process.working_directory = self.home.clone();
        process.env = Some(runtime_env(&self.home));
        let opts = ClientOptions::new(ClientMode::Empty)
            .with_runtime(RuntimeConnection::for_spawned_stdio(process))
            .with_observability(|o| o.with_disable_client_telemetry(true));
        let c = Client::start(opts)
            .await
            .map_err(|e| format!("GitHub Copilot's runtime did not start: {e}"))?;
        *g = Some(c.clone());
        Ok(c)
    }

    /// Ends the runtime (and the conversation); the next use starts it again.
    pub async fn restart(&self) {
        self.end_chat().await;
        if let Some(c) = self.client.lock().await.take() {
            let _ = c.stop().await;
        }
    }

    /// Quitting: the child process ends with the app, and no transcript stays behind.
    pub fn shutdown(&self) {
        if let Ok(mut g) = self.client.try_lock()
            && let Some(c) = g.take()
        {
            c.force_stop();
        }
        let _ = std::fs::remove_dir_all(self.home.join("session-state"));
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let c = self.client().await?;
        match c.call(method, Some(params)).await {
            Ok(v) => Ok(v),
            Err(e) => {
                let text = e.to_string();
                // A runtime that is gone is started again next time.
                if text.contains("closed") || text.contains("exited") || text.contains("broken pipe") {
                    self.client.lock().await.take();
                }
                Err(friendly_error(&text))
            }
        }
    }

    async fn auth(&self) -> Result<(bool, Option<String>), String> {
        let c = self.client().await?;
        let a = c.get_auth_status().await.map_err(|e| friendly_error(&e.to_string()))?;
        Ok((a.is_authenticated, a.login))
    }

    pub async fn status(&self) -> CopilotStatus {
        let runtime = self.runtime.status();
        let mut s = CopilotStatus {
            runtime: runtime.clone(),
            signed_in: false,
            login: None,
            quota: None,
            error: None,
        };
        if !matches!(runtime, RuntimeStatus::Ready { .. }) {
            return s;
        }
        match self.auth().await {
            Ok((signed_in, login)) => {
                s.signed_in = signed_in;
                s.login = login;
                if signed_in && let Ok(q) = self.call("account.getQuota", json!({})).await {
                    s.quota = quota_text(&q);
                }
            }
            Err(e) => s.error = Some(e),
        }
        s
    }

    pub async fn models(&self) -> Result<Vec<String>, String> {
        if !self.auth().await?.0 {
            return Err(NEEDS_SIGN_IN.into());
        }
        let v = self.call("models.list", json!({})).await?;
        Ok(model_ids(&v))
    }

    /// The runtime's device flow: the code goes to the page (and the clipboard), then this waits for the user.
    pub async fn sign_in(&self, on_code: impl Fn(SignInEvent)) -> Result<String, String> {
        let begin = self
            .call("account.authenticate.begin", json!({"kind": "gitHub", "method": "device-code"}))
            .await?;
        let flow = begin["flowId"].as_str().ok_or("GitHub Copilot: the sign-in did not start")?.to_string();
        *self.flow.lock().unwrap() = Some(flow.clone());
        let mut params = json!({"flowId": flow});
        let result = loop {
            let step = match self.call("account.authenticate.advance", params.clone()).await {
                Ok(s) => s,
                Err(e) => break Err(e),
            };
            match step["kind"].as_str() {
                Some("device-code") => {
                    on_code(SignInEvent::Code {
                        user_code: step["userCode"].as_str().unwrap_or_default().to_string(),
                        verification_uri: step["verificationUri"].as_str().unwrap_or("https://github.com/login/device").to_string(),
                        expires_in: step["expiresIn"].as_i64().unwrap_or(0),
                    });
                }
                // Without Windows' credential store (Empty mode), the runtime keeps the sign-in in its own folder.
                Some("plaintext-consent-required") => params["allowPlaintext"] = Value::Bool(true),
                Some("completed") => {
                    break Ok(step["account"]["login"].as_str().unwrap_or_default().to_string());
                }
                Some("failed") => {
                    break Err(format!(
                        "GitHub sign-in failed: {}",
                        step["message"].as_str().unwrap_or("unknown reason")
                    ));
                }
                other => break Err(format!("GitHub sign-in: unexpected step {other:?}")),
            }
        };
        *self.flow.lock().unwrap() = None;
        let login = result?;
        // The saved account becomes the runtime's on its next start.
        self.restart().await;
        let (signed_in, current) = self.auth().await?;
        if !signed_in {
            return Err("GitHub Copilot: the sign-in was saved but is not active; try Test again".into());
        }
        Ok(current.unwrap_or(login))
    }

    pub async fn sign_in_cancel(&self) {
        let flow = self.flow.lock().unwrap().take();
        if let Some(flow) = flow {
            let _ = self.call("account.authenticate.cancel", json!({"flowId": flow})).await;
        }
    }

    pub async fn sign_out(&self) -> Result<(), String> {
        self.end_chat().await;
        self.call("account.logoutCurrent", json!({})).await?;
        self.restart().await;
        Ok(())
    }

    /// The conversation's session: kept while the conversation and model stay, else replaced.
    async fn session(&self, client: &Client, req: &TurnRequest) -> Result<Arc<Session>, String> {
        let mut chat = self.chat.lock().await;
        if let Some(l) = chat.as_ref()
            && l.conversation == req.conversation
            && l.model == req.model
        {
            return Ok(l.session.clone());
        }
        if let Some(old) = chat.take() {
            close(client, old).await;
        }
        let tools: Vec<copilot_sdk::Tool> = req
            .tools
            .iter()
            .map(|t| {
                copilot_sdk::Tool::new(t.name.clone())
                    .with_description(t.description.clone())
                    .with_parameters(t.parameters.clone())
                    // The page asks first for every change (its cards); the runtime must not ask again.
                    .with_skip_permission(true)
            })
            .collect();
        let names = req.tools.iter().map(|t| t.name.clone()).collect();
        let mut cfg = CreateSessionOptions::default().with_tools(|g| g.with_definitions(tools));
        cfg.model = Some(req.model.clone());
        cfg.client_name = Some("pwshCommander".into());
        cfg.system_message = Some(SystemMessageConfig::new().with_mode("replace").with_content(req.system.clone()));
        cfg.working_directory = Some(self.home.clone());
        cfg.tools.available_tools = Some(names);
        cfg.events.streaming = Some(true);
        cfg.execution.max_tool_turns = Some(req.max_steps.max(1));
        cfg.inference.allow_multiple_tool_calls = Some(false);
        cfg.agents.included_builtin_agents = Some(vec![]);
        cfg.github.telemetry_enabled = Some(false);
        let session = Arc::new(client.create_session(cfg).await.map_err(|e| friendly_error(&e.to_string()))?);
        *chat = Some(Live {
            conversation: req.conversation.clone(),
            model: req.model.clone(),
            session: session.clone(),
        });
        Ok(session)
    }

    /// One user message: streams text, tool calls and usage until the runtime is idle again.
    /// `emit` returns false when nobody listens any more (the page is gone): the turn is then stopped.
    pub async fn turn(&self, req: TurnRequest, emit: impl Fn(TurnEvent) -> bool) -> Result<(), String> {
        req.check()?;
        let client = self.client().await?;
        if !self.auth().await?.0 {
            return Err(NEEDS_SIGN_IN.into());
        }
        let session = self.session(&client, &req).await?;
        let sid = session.id().to_string();
        let mut sub = session.subscribe();
        let (tx, mut stop) = oneshot::channel();
        *self.stop.lock().unwrap() = Some(tx);
        let sent = session.send(req.prompt.clone()).await;
        let mut error: Option<String> = None;
        let mut aborted = false;
        if let Err(e) = sent {
            error = Some(friendly_error(&e.to_string()));
        } else {
            loop {
                let ev = tokio::select! {
                    ev = sub.recv() => ev,
                    _ = &mut stop, if !aborted => {
                        aborted = true;
                        let _ = session.abort().await;
                        continue;
                    }
                };
                let Ok(ev) = ev else {
                    error.get_or_insert_with(|| "GitHub Copilot's runtime stopped".into());
                    self.client.lock().await.take();
                    break;
                };
                let out = match ev.parsed_type() {
                    SessionEventType::AssistantMessageDelta => ev.data["deltaContent"]
                        .as_str()
                        .filter(|t| !t.is_empty())
                        .map(|t| TurnEvent::Text { delta: t.to_string() }),
                    SessionEventType::ExternalToolRequested => {
                        let call = ev.data["toolCallId"].as_str().unwrap_or_default().to_string();
                        let request = ev.data["requestId"].as_str().unwrap_or_default().to_string();
                        self.pending.lock().unwrap().insert(call.clone(), (sid.clone(), request));
                        Some(TurnEvent::Tool {
                            id: call,
                            name: ev.data["toolName"].as_str().unwrap_or_default().to_string(),
                            args: ev.data.get("arguments").map(Value::to_string).unwrap_or_else(|| "{}".into()),
                        })
                    }
                    SessionEventType::AssistantUsage => Some(TurnEvent::Usage {
                        input: ev.data["inputTokens"].as_u64().unwrap_or(0),
                        output: ev.data["outputTokens"].as_u64().unwrap_or(0),
                        model: ev.data["modelDisplayName"]
                            .as_str()
                            .or_else(|| ev.data["model"].as_str())
                            .map(str::to_string),
                    }),
                    SessionEventType::SessionError => {
                        error = Some(friendly_error(&error_text(&ev.data)));
                        None
                    }
                    SessionEventType::SessionIdle => break,
                    _ => None,
                };
                if let Some(out) = out
                    && !emit(out)
                    && !aborted
                {
                    // The page is gone: end the turn.
                    aborted = true;
                    let _ = session.abort().await;
                }
            }
        }
        self.stop.lock().unwrap().take();
        self.pending.lock().unwrap().retain(|_, (s, _)| s != &sid);
        if aborted {
            return Ok(());
        }
        match error {
            Some(e) => Err(e),
            None => {
                emit(TurnEvent::Done);
                Ok(())
            }
        }
    }

    pub async fn tool_result(&self, call_id: &str, result: &str) -> Result<(), String> {
        let (session, request) = self
            .pending
            .lock()
            .unwrap()
            .remove(call_id)
            .ok_or("This tool call is no longer waiting")?;
        self.call(
            "session.tools.handlePendingToolCall",
            json!({"sessionId": session, "requestId": request, "result": result}),
        )
        .await
        .map(|_| ())
    }

    pub fn abort(&self) {
        if let Some(tx) = self.stop.lock().unwrap().take() {
            let _ = tx.send(());
        }
    }

    /// Ends the conversation: its session and transcript are deleted.
    pub async fn end_chat(&self) {
        self.abort();
        let old = self.chat.lock().await.take();
        if let Some(old) = old
            && let Some(c) = self.client.lock().await.clone()
        {
            close(&c, old).await;
        }
    }
}

async fn close(client: &Client, l: Live) {
    let id = l.session.id().clone();
    let _ = l.session.disconnect().await;
    let _ = client.delete_session(&id).await;
}

/// The runtime's environment: Windows' basics, the proxy settings, its home and no telemetry; nothing else of ours.
fn runtime_env(home: &std::path::Path) -> Vec<(OsString, OsString)> {
    const PASS: &[&str] = &[
        "SystemRoot",
        "SystemDrive",
        "windir",
        "ComSpec",
        "PATHEXT",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "USERNAME",
        "USERDOMAIN",
        "COMPUTERNAME",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "ProgramData",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "CommonProgramFiles",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "OS",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "no_proxy",
        "NODE_EXTRA_CA_CERTS",
    ];
    let mut env: Vec<(OsString, OsString)> = PASS
        .iter()
        .filter_map(|k| std::env::var_os(k).map(|v| (OsString::from(k), v)))
        .collect();
    let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let path = std::env::join_paths([root.join("System32"), root.clone(), root.join("System32").join("Wbem")]).unwrap_or_default();
    env.push(("PATH".into(), path));
    env.push(("COPILOT_HOME".into(), home.as_os_str().to_owned()));
    env.push(("COPILOT_TELEMETRY_DISABLED".into(), "true".into()));
    env.push(("COPILOT_GITHUB_TELEMETRY_DISABLED".into(), "true".into()));
    env
}

/// "auto" (Copilot picks), then the plan's models.
pub fn model_ids(v: &Value) -> Vec<String> {
    let mut ids: Vec<String> = v["models"]
        .as_array()
        .map(|a| a.iter().filter_map(|m| m["id"].as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    ids.sort();
    ids.dedup();
    ids.retain(|m| m != "auto");
    ids.insert(0, "auto".into());
    ids
}

/// The chat allowance as a line, from account.getQuota.
pub fn quota_text(v: &Value) -> Option<String> {
    let chat = &v["quotaSnapshots"]["chat"];
    if chat.is_null() {
        return None;
    }
    if chat["isUnlimitedEntitlement"].as_bool() == Some(true) {
        return Some("Chat: unlimited".into());
    }
    let left = chat["remainingPercentage"].as_f64()?;
    let mut s = format!("Chat: {}% left", (left * 10.0).round() / 10.0);
    if let Some(n) = chat["entitlementRequests"].as_u64() {
        s.push_str(&format!(" of {n} a month"));
    }
    if let Some(d) = chat["resetDate"].as_str().and_then(|d| d.get(..10)) {
        s.push_str(&format!(", resets {d}"));
    }
    Some(s)
}

fn error_text(data: &Value) -> String {
    let msg = data["message"].as_str().unwrap_or("unknown error");
    match data["statusCode"].as_u64() {
        Some(code) => format!("{code} {msg}"),
        None => msg.to_string(),
    }
}

/// One line for what the runtime reports, the usual causes named.
pub fn friendly_error(text: &str) -> String {
    let t = text.to_lowercase();
    let line = text.lines().next().unwrap_or(text).trim();
    if t.contains("not authenticated") || t.contains("bad credentials") || t.contains("401") || t.contains("unauthorized") {
        return NEEDS_SIGN_IN.into();
    }
    if t.contains("model") && t.contains("not available") {
        return format!("GitHub Copilot: {line} Choose \"auto\" or a model of your plan in Settings → Agent.");
    }
    if t.contains("quota") || t.contains("exhausted") || t.contains("limit reached") || t.contains("allowance") {
        return "GitHub Copilot: your allowance for this month is used up".into();
    }
    if t.contains("429") || t.contains("rate limit") {
        return "GitHub Copilot: too many requests; wait a moment and try again".into();
    }
    if t.contains("policy") || t.contains("disabled by") || t.contains("not enabled") || t.contains("access denied") {
        return format!("GitHub Copilot: your plan or organization does not allow this ({line})");
    }
    if t.contains("no copilot") || t.contains("not entitled") || t.contains("subscription") {
        return format!("GitHub Copilot: this GitHub account has no Copilot access ({line})");
    }
    if line.starts_with("GitHub Copilot") {
        return line.to_string();
    }
    format!("GitHub Copilot: {line}")
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CopilotStatus {
    runtime: RuntimeStatus,
    signed_in: bool,
    login: Option<String>,
    quota: Option<String>,
    error: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct ToolDef {
    name: String,
    description: String,
    parameters: Value,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TurnRequest {
    /// Changes with each new conversation (the page's New, /clear): a new runtime session.
    conversation: String,
    model: String,
    system: String,
    prompt: String,
    tools: Vec<ToolDef>,
    max_steps: u32,
}

impl TurnRequest {
    fn check(&self) -> Result<(), String> {
        let long = |s: &str, max: usize| s.chars().count() > max;
        if long(&self.prompt, MAX_TEXT) || long(&self.system, MAX_TEXT) {
            return Err("Text is too long".into());
        }
        if long(&self.conversation, 100) || long(&self.model, 200) || self.model.trim().is_empty() {
            return Err("Choose a model for GitHub Copilot in Settings → Agent".into());
        }
        if self.tools.len() > MAX_TOOLS || self.tools.iter().any(|t| long(&t.name, 64) || long(&t.description, 10_000)) {
            return Err("Too many or too long tools".into());
        }
        Ok(())
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum TurnEvent {
    Text { delta: String },
    Tool { id: String, name: String, args: String },
    Usage { input: u64, output: u64, model: Option<String> },
    Done,
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum SignInEvent {
    #[serde(rename_all = "camelCase")]
    Code {
        user_code: String,
        verification_uri: String,
        expires_in: i64,
    },
}

/// Logs a failed command by the kind of its error: the text may name files, accounts or hold the model's words.
fn logged<T>(command: &'static str, r: Result<T, String>) -> Result<T, String> {
    if let Err(e) = &r
        && e != "Cancelled"
    {
        applog::log(applog::Level::Warn, "copilot_failed", vec![("command", command.into()), ("error", error_kind(e).into())]);
    }
    r
}

/// The kinds of errors this module and runtime.rs give, by their fixed parts.
fn error_kind(e: &str) -> &'static str {
    const KINDS: [(&str, &str); 11] = [
        (NEEDS_RUNTIME, "needs-runtime"),
        (NEEDS_SIGN_IN, "needs-sign-in"),
        ("allowance for this month", "quota"),
        ("too many requests", "rate-limit"),
        ("does not allow this", "policy"),
        ("has no Copilot access", "no-access"),
        ("runtime did not start", "runtime-start"),
        ("runtime stopped", "runtime-stopped"),
        ("Download failed", "download"),
        ("valid signature", "signature"),
        ("is signed by", "signature"),
    ];
    KINDS.iter().find(|(text, _)| e.contains(text)).map_or("other", |(_, kind)| kind)
}

// ---- Commands ----

#[tauri::command]
pub async fn agent_copilot_status(copilot: State<'_, Copilot>) -> Result<CopilotStatus, String> {
    Ok(copilot.status().await)
}

#[tauri::command]
pub async fn agent_copilot_runtime_install(
    copilot: State<'_, Copilot>,
    events: Channel<RuntimeStatus>,
) -> Result<RuntimeStatus, String> {
    let c = copilot.inner();
    c.restart().await;
    let r = c
        .runtime
        .install(&c.download, |s| {
            let _ = events.send(s.clone());
        })
        .await;
    logged("runtime_install", r)
}

#[tauri::command]
pub fn agent_copilot_runtime_cancel(copilot: State<'_, Copilot>) {
    copilot.runtime.cancel();
}

#[tauri::command]
pub async fn agent_copilot_runtime_remove(copilot: State<'_, Copilot>) -> Result<(), String> {
    copilot.restart().await;
    copilot.runtime.remove()
}

#[tauri::command]
pub async fn agent_copilot_sign_in(
    app: AppHandle,
    copilot: State<'_, Copilot>,
    events: Channel<SignInEvent>,
) -> Result<String, String> {
    let r = copilot
        .sign_in(|e| {
            let SignInEvent::Code { user_code, .. } = &e;
            let _ = app.clipboard().write_text(user_code.clone());
            let _ = events.send(e);
        })
        .await;
    logged("sign_in", r)
}

#[tauri::command]
pub async fn agent_copilot_sign_in_cancel(copilot: State<'_, Copilot>) -> Result<(), String> {
    copilot.sign_in_cancel().await;
    Ok(())
}

#[tauri::command]
pub async fn agent_copilot_sign_out(copilot: State<'_, Copilot>) -> Result<(), String> {
    copilot.sign_out().await
}

#[tauri::command]
pub async fn agent_copilot_models(copilot: State<'_, Copilot>) -> Result<Vec<String>, String> {
    logged("models", copilot.models().await)
}

#[tauri::command]
pub async fn agent_copilot_turn(
    copilot: State<'_, Copilot>,
    request: TurnRequest,
    events: Channel<TurnEvent>,
) -> Result<(), String> {
    logged("turn", copilot.turn(request, |e| events.send(e).is_ok()).await)
}

#[tauri::command]
pub async fn agent_copilot_tool_result(copilot: State<'_, Copilot>, call_id: String, result: String) -> Result<(), String> {
    if result.chars().count() > MAX_TEXT || call_id.len() > 200 {
        return Err("Text is too long".into());
    }
    copilot.tool_result(&call_id, &result).await
}

#[tauri::command]
pub fn agent_copilot_abort(copilot: State<'_, Copilot>) {
    copilot.abort();
}

#[tauri::command]
pub async fn agent_copilot_reset(copilot: State<'_, Copilot>) -> Result<(), String> {
    copilot.end_chat().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_comes_first_then_the_plans_models() {
        let v = json!({"models": [{"id": "gpt-5"}, {"id": "claude-sonnet-4"}, {"id": "gpt-5"}], "auto": {}});
        assert_eq!(model_ids(&v), vec!["auto", "claude-sonnet-4", "gpt-5"]);
        assert_eq!(model_ids(&json!({"models": []})), vec!["auto"]);
    }

    #[test]
    fn quota_as_a_line() {
        let free = json!({"quotaSnapshots": {"chat": {"isUnlimitedEntitlement": false, "entitlementRequests": 200,
            "remainingPercentage": 99.94, "resetDate": "2027-01-01T00:00:00.000Z"}}});
        assert_eq!(quota_text(&free).as_deref(), Some("Chat: 99.9% left of 200 a month, resets 2027-01-01"));
        let pro = json!({"quotaSnapshots": {"chat": {"isUnlimitedEntitlement": true}}});
        assert_eq!(quota_text(&pro).as_deref(), Some("Chat: unlimited"));
        assert_eq!(quota_text(&json!({})), None);
    }

    #[test]
    fn errors_name_the_cause() {
        assert_eq!(friendly_error("Not authenticated"), NEEDS_SIGN_IN);
        assert_eq!(friendly_error("401 Bad credentials"), NEEDS_SIGN_IN);
        assert!(friendly_error("Execution failed: Model \"gpt-5-mini\" is not available.").contains("Choose \"auto\""));
        assert_eq!(friendly_error("monthly quota exhausted"), "GitHub Copilot: your allowance for this month is used up");
        assert!(friendly_error("429 Too Many Requests").contains("too many requests"));
        assert!(friendly_error("Copilot is disabled by your organization's policy").contains("organization"));
        assert_eq!(friendly_error("boom\nstack"), "GitHub Copilot: boom");
        assert_eq!(friendly_error(NEEDS_RUNTIME), NEEDS_RUNTIME);
    }

    #[test]
    fn requests_are_bounded() {
        let ok = TurnRequest {
            conversation: "c1".into(),
            model: "auto".into(),
            system: "s".into(),
            prompt: "p".into(),
            tools: vec![],
            max_steps: 20,
        };
        assert!(ok.check().is_ok());
        assert!(TurnRequest { model: " ".into(), ..ok.clone() }.check().is_err());
        assert!(TurnRequest { prompt: "x".repeat(MAX_TEXT + 1), ..ok.clone() }.check().is_err());
        let tool = ToolDef {
            name: "t".into(),
            description: "d".into(),
            parameters: json!({}),
        };
        assert!(TurnRequest { tools: vec![tool; MAX_TOOLS + 1], ..ok }.check().is_err());
    }

    /// Against real GitHub Copilot, through the host the app uses: the runtime installed by Settings
    /// (%LOCALAPPDATA%\pwshCommander\copilot-runtime), a home of its own (`PWSHCMD_TEST_COPILOT_HOME`, kept so a
    /// sign-in is reused). Signs in first when needed: the device code is printed, enter it on GitHub.
    /// Then a turn whose model must call list_dir, answered here; then a second turn in the same conversation.
    #[tokio::test]
    #[ignore = "real GitHub Copilot: needs the runtime and a GitHub account"]
    async fn end_to_end_with_real_copilot() {
        let home = PathBuf::from(std::env::var("PWSHCMD_TEST_COPILOT_HOME").expect("PWSHCMD_TEST_COPILOT_HOME"));
        let store = RuntimeStore::new(home.with_extension("runtime"), runtime::pin(), runtime::verify_signatures);
        if store.program().is_none() {
            // PWSHCMD_TEST_COPILOT_TGZ: the downloaded release archive, served on loopback (else GitHub's).
            if let Ok(tgz) = std::env::var("PWSHCMD_TEST_COPILOT_TGZ") {
                let bytes = std::fs::read(tgz).unwrap();
                let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let url = format!("http://{}/rt.tgz", l.local_addr().unwrap());
                tokio::spawn(async move {
                    use tokio::io::AsyncWriteExt;
                    let (mut s, _) = l.accept().await.unwrap();
                    let mut buf = [0u8; 2048];
                    let _ = tokio::io::AsyncReadExt::read(&mut s, &mut buf).await;
                    let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len());
                    s.write_all(head.as_bytes()).await.unwrap();
                    s.write_all(&bytes).await.unwrap();
                });
                // SAFETY (env): this ignored test runs alone.
                unsafe { std::env::set_var(runtime::URL_VAR, url) };
            }
            store.install(&runtime::client(), |_| {}).await.unwrap();
        }
        let c = Arc::new(Copilot::new(home, store));
        let s = c.status().await;
        eprintln!("status: {}", serde_json::to_string(&s).unwrap());
        assert!(matches!(s.runtime, RuntimeStatus::Ready { .. }), "install the runtime first");
        if !s.signed_in {
            let login = c
                .sign_in(|SignInEvent::Code { user_code, verification_uri, .. }| {
                    eprintln!("\n>>> Enter {user_code} at {verification_uri}\n")
                })
                .await
                .unwrap();
            eprintln!("signed in as {login}");
        }
        let s = c.status().await;
        eprintln!("status: {}", serde_json::to_string(&s).unwrap());
        assert!(s.signed_in);
        eprintln!("models: {:?}", c.models().await.unwrap());

        let tool = ToolDef {
            name: "list_dir".into(),
            description: "Lists the files of a folder of the user's computer.".into(),
            parameters: json!({"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}),
        };
        let request = |prompt: &str| TurnRequest {
            conversation: "e2e".into(),
            model: "auto".into(),
            system: "You are a file manager's assistant. Use list_dir to look at folders; answer in one short sentence.".into(),
            prompt: prompt.into(),
            tools: vec![tool.clone()],
            max_steps: 5,
        };
        let events = Arc::new(Mutex::new(Vec::new()));
        let (c2, ev) = (c.clone(), events.clone());
        let result = c
            .turn(request("Which files are in C:\\pc-e2e? Use list_dir."), move |e| {
                if let TurnEvent::Tool { id, name, args } = &e {
                    eprintln!("tool {name} {args}");
                    let (c3, id) = (c2.clone(), id.clone());
                    tokio::spawn(async move { c3.tool_result(&id, "alpha.txt\nbeta.ps1").await.unwrap() });
                }
                ev.lock().unwrap().push(e);
                true
            })
            .await;
        let got = events.lock().unwrap().clone();
        let text: String = got.iter().filter_map(|e| if let TurnEvent::Text { delta } = e { Some(delta.as_str()) } else { None }).collect();
        eprintln!("reply: {text}\nusage: {:?}", got.iter().filter(|e| matches!(e, TurnEvent::Usage { .. })).collect::<Vec<_>>());
        result.unwrap();
        assert!(got.iter().any(|e| matches!(e, TurnEvent::Tool { name, .. } if name == "list_dir")));
        assert!(text.contains("alpha"), "{text}");
        assert_eq!(got.last(), Some(&TurnEvent::Done));

        // The same session remembers the first turn.
        let events2 = Arc::new(Mutex::new(String::new()));
        let ev2 = events2.clone();
        c.turn(request("And what was the second file's name? No tools."), move |e| {
            if let TurnEvent::Text { delta } = e {
                ev2.lock().unwrap().push_str(&delta);
            }
            true
        })
        .await
        .unwrap();
        let reply2 = events2.lock().unwrap().clone();
        eprintln!("reply 2: {reply2}");
        assert!(reply2.contains("beta"), "{reply2}");
        c.end_chat().await;
        c.restart().await;
    }

    #[test]
    fn the_runtime_gets_no_secrets_of_ours() {
        let env = runtime_env(std::path::Path::new(r"C:\h"));
        let names: Vec<String> = env.iter().map(|(k, _)| k.to_string_lossy().into_owned()).collect();
        assert!(names.contains(&"COPILOT_HOME".to_string()));
        assert!(names.contains(&"PATH".to_string()));
        assert!(!names.iter().any(|n| n.starts_with("PWSHCMD") || n.contains("TOKEN") || n.contains("KEY")));
    }
}
