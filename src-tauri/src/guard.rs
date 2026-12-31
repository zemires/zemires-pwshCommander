// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! Argument checks for what the page sends (the Electron build had them in ipcGuard.ts; config patches follow src/shared/configPatch.ts). Tauri's ACL decides which window may call
//! a command; these decide what its arguments may be, because the page can type into a pwsh session and
//! must not be trusted with the user's files or the bridge beyond that. The shim sends the right shapes, so
//! a refusal here means a page that is not ours, or a bug.
use std::sync::LazyLock;

use serde_json::{Map, Value, json};

/// DEFAULT_CONFIG, the values its choice settings allow, the agent's provider kinds and limits
/// (src/shared/config.ts, agent.ts). tauri.test.ts keeps this file equal to them.
static CONFIG: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../config-defaults.json")).expect("config-defaults.json")
});

/// DEFAULT_CONFIG, in its order: written as a new config.json.
pub fn default_config() -> &'static Map<String, Value> {
    CONFIG["defaults"].as_object().expect("defaults")
}

/// A config patch keeps only known settings whose value has the default's type, a choice setting only one of
/// its values, `agent` as parseAgentConfig gives it and `columns` as parseColumnLayouts does (ipcGuard.configPatch). mergeConfig clamps the ranges
/// when the file is read.
pub fn config_patch(patch: &Map<String, Value>) -> Result<Map<String, Value>, String> {
    let mut out = Map::new();
    for (k, def) in default_config() {
        let Some(x) = patch.get(k) else { continue };
        let bad = || format!("Invalid value for {k}");
        let v = if k == "agent" {
            agent_config(x.as_object().ok_or_else(bad)?)
        } else if k == "columns" || k == "formatColumns" {
            column_layouts(x.as_object().ok_or_else(bad)?)
        } else if let Some(choices) = CONFIG["choices"].get(k).and_then(Value::as_array) {
            choices.contains(x).then(|| x.clone()).ok_or_else(bad)?
        } else {
            let ok = match def {
                Value::Array(_) => x.as_array().is_some_and(|a| a.iter().all(Value::is_string)),
                Value::Bool(_) => x.is_boolean(),
                Value::Number(_) => x.is_number(),
                Value::String(_) => x.is_string(),
                _ => false,
            };
            ok.then(|| x.clone()).ok_or_else(bad)?
        };
        out.insert(k.clone(), v);
    }
    Ok(out)
}

/// parseColumnLayouts (src/shared/columns.ts): invalid parts dropped, widths clamped, the first of an id wins.
fn column_layouts(o: &Map<String, Value>) -> Value {
    let limits = &CONFIG["columnLimits"];
    let count = |k: &str| limits[k].as_u64().unwrap_or(0) as usize;
    let (lo, hi) = (&limits["width"][0], &limits["width"][1]);
    // Lengths as JavaScript counts them (UTF-16).
    let is_text = |s: &str| {
        !s.is_empty() && s.encode_utf16().count() <= count("text") && !s.chars().any(|c| c < ' ')
    };
    let is_id = |s: &str| {
        matches!(s, "name" | "ext" | "size" | "time" | "attr")
            || ["plugin:", "fmt:"]
                .iter()
                .any(|p| s.strip_prefix(p).is_some_and(|n| !n.is_empty()))
                && is_text(s)
    };
    let layout = |a: &Vec<Value>| -> Value {
        let mut out: Vec<Value> = Vec::new();
        for x in a {
            if out.len() == count("columns") {
                break;
            }
            let Some(id) = x.get("id").and_then(Value::as_str).filter(|s| is_id(s)) else {
                continue;
            };
            if out.iter().any(|c| c["id"] == id) {
                continue;
            }
            let mut c = json!({ "id": id });
            // Name takes the rest of the width and always shows.
            if id != "name" {
                if let Some(n) = x.get("width").and_then(Value::as_f64) {
                    // A number in range keeps its JSON form (9 stays 9, not 9.0).
                    c["width"] = if lo.as_f64().is_some_and(|l| n < l) {
                        lo.clone()
                    } else if hi.as_f64().is_some_and(|h| n > h) {
                        hi.clone()
                    } else {
                        x["width"].clone()
                    };
                }
                if x.get("hidden") == Some(&Value::Bool(true)) {
                    c["hidden"] = json!(true);
                }
            }
            out.push(c);
        }
        Value::Array(out)
    };
    Value::Object(
        o.iter()
            .filter(|(k, _)| is_text(k))
            .filter_map(|(k, v)| Some((k, v.as_array()?)))
            .take(count("layouts"))
            .map(|(k, a)| (k.clone(), layout(a)))
            .collect(),
    )
}

/// parseAgentConfig (src/shared/agent.ts): invalid parts replaced by defaults, providers of a known kind with
/// an id, a name and a base URL (the first of an id wins), the numbers clamped.
fn agent_config(o: &Map<String, Value>) -> Value {
    let d = &CONFIG["defaults"]["agent"];
    let kinds = CONFIG["providerKinds"].as_array().expect("providerKinds");
    let mut providers: Vec<Value> = Vec::new();
    for x in o
        .get("providers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(p) = provider(x, kinds)
            && !providers.iter().any(|q| q["id"] == p["id"])
        {
            providers.push(p);
        }
    }
    let typed = |k: &str, ok: fn(&Value) -> bool| {
        o.get(k)
            .filter(|x| ok(x))
            .cloned()
            .unwrap_or_else(|| d[k].clone())
    };
    // A number in range keeps its JSON form (1 stays 1, not 1.0).
    let clamp = |k: &str| -> Option<Value> {
        let x = o.get(k)?;
        let n = x.as_f64()?;
        let limits = &CONFIG["agentLimits"][k];
        let (lo, hi) = (&limits[0], &limits[1]);
        Some(if n < lo.as_f64()? {
            lo.clone()
        } else if n > hi.as_f64()? {
            hi.clone()
        } else {
            x.clone()
        })
    };
    let max_steps = clamp("maxSteps")
        .map(|v| json!(v.as_f64().unwrap_or(0.0).round() as i64))
        .unwrap_or_else(|| d["maxSteps"].clone());
    let scripts = o
        .get("scriptsPath")
        .and_then(Value::as_str)
        .map(|s| json!(s.trim()))
        .unwrap_or_else(|| d["scriptsPath"].clone());
    let explain_bytes = clamp("explainMaxBytes")
        .map(|v| json!(v.as_f64().unwrap_or(0.0).round() as i64))
        .unwrap_or_else(|| d["explainMaxBytes"].clone());
    let explain_calls = clamp("explainMaxCalls")
        .map(|v| json!(v.as_f64().unwrap_or(0.0).round() as i64))
        .unwrap_or_else(|| d["explainMaxCalls"].clone());
    let explain_files = clamp("explainMaxFiles")
        .map(|v| json!(v.as_f64().unwrap_or(0.0).round() as i64))
        .unwrap_or_else(|| d["explainMaxFiles"].clone());
    // A list of strings, trimmed, empty ones dropped; anything else: the default.
    let strings = |k: &str| -> Value {
        match o.get(k).and_then(Value::as_array) {
            Some(a) if a.iter().all(Value::is_string) => Value::Array(
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| json!(s))
                    .collect(),
            ),
            _ => d[k].clone(),
        }
    };
    json!({
        "providers": providers,
        "provider": typed("provider", Value::is_string),
        "model": typed("model", Value::is_string),
        "maxSteps": max_steps,
        "temperature": clamp("temperature").unwrap_or(Value::Null),
        "errorHint": typed("errorHint", Value::is_boolean),
        "showOnStartup": typed("showOnStartup", Value::is_boolean),
        "scriptsPath": scripts,
        "explainMaxBytes": explain_bytes,
        "explainMaxCalls": explain_calls,
        "explainMaxFiles": explain_files,
        "explainVision": typed("explainVision", Value::is_boolean),
        "explainExclude": strings("explainExclude"),
        "explainConsent": strings("explainConsent"),
    })
}

fn provider(v: &Value, kinds: &[Value]) -> Option<Value> {
    let o = v.as_object()?;
    let id = o.get("id")?.as_str().filter(|s| !s.is_empty())?;
    let (name, base) = (o.get("name")?.as_str()?, o.get("baseUrl")?.as_str()?);
    let kind = o.get("kind").filter(|k| kinds.contains(k))?;
    let mut p = json!({ "id": id, "kind": kind, "name": name, "baseUrl": base });
    for k in ["deployment", "apiVersion"] {
        if let Some(s) = o.get(k).filter(|x| x.is_string()) {
            p[k] = s.clone();
        }
    }
    if let Some(n) = o.get("contextLength").and_then(Value::as_f64) {
        let limits = &CONFIG["agentLimits"]["contextLength"];
        let (lo, hi) = (limits[0].as_f64()?, limits[1].as_f64()?);
        p["contextLength"] = json!(n.clamp(lo, hi).round() as i64);
    }
    Some(p)
}

/// Terminal size in character cells.
pub fn cells(n: u16) -> Result<u16, String> {
    if (1..=10_000).contains(&n) {
        Ok(n)
    } else {
        Err("Expected an integer in 1..10000".into())
    }
}

/// The id of an overwrite question: the bridge's guid ("N" format, 32 hex digits).
pub fn ask_id(s: &str) -> Result<&str, String> {
    if s.len() == 32
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        Ok(s)
    } else {
        Err("Not a question id".into())
    }
}

/// A pasted licence key (licence.rs): a real one is a few hundred characters.
pub fn licence_text(s: &str) -> Result<&str, String> {
    if s.len() <= 4096 { Ok(s) } else { Err("This is not a pwshCommander licence key.".into()) }
}

/// OVERWRITE_ANSWERS (src/shared/protocol.ts).
pub fn overwrite_answer(s: &str) -> Result<&str, String> {
    const ANSWERS: [&str; 5] = ["overwrite", "skip", "overwriteAll", "skipAll", "cancel"];
    if ANSWERS.contains(&s) {
        Ok(s)
    } else {
        Err(format!("Not an overwrite answer: {s}"))
    }
}

/// A dialog op's arguments: the dialog's id, values of plain strings, finite numbers and booleans, and
/// asJob; nothing else is passed on.
pub fn dialog_args(v: &Value) -> Result<Value, String> {
    let o = v.as_object().ok_or("Expected an object")?;
    let dialog = o
        .get("dialog")
        .and_then(Value::as_str)
        .ok_or("Not a dialog id")?;
    if dialog.is_empty()
        || dialog.len() > 64
        || !dialog
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("Not a dialog id".into());
    }
    let mut values = Map::new();
    if let Some(x) = o.get("values") {
        for (k, x) in x.as_object().ok_or("Expected an object")? {
            if !(x.is_string() || x.is_boolean() || x.is_number()) {
                return Err(format!("Bad value for {k}"));
            }
            values.insert(k.clone(), x.clone());
        }
    }
    let as_job = match o.get("asJob") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err("Expected a boolean".into()),
    };
    let mut args = Map::new();
    args.insert("dialog".into(), dialog.into());
    args.insert("values".into(), values.into());
    args.insert("asJob".into(), as_job.into());
    start_state(o, &mut args)?;
    Ok(Value::Object(args))
}

/// What an action was started with, when it has them: both panels' snapshots (`sel`) and its folder (`dir`).
fn start_state(o: &Map<String, Value>, to: &mut Map<String, Value>) -> Result<(), String> {
    if let Some(sel) = o.get("sel") {
        let half = |k: &str| panel_snapshot(sel.get(k).unwrap_or(&Value::Null)).map_err(|e| format!("sel.{k}: {e}"));
        to.insert("sel".into(), json!({ "active": half("active")?, "other": half("other")? }));
    }
    if o.contains_key("dir") {
        to.insert("dir".into(), string(o, "dir")?);
    }
    Ok(())
}

/// A `run` request: the script, its kind, and what the action was started with.
pub fn run_args(v: &Value) -> Result<Value, String> {
    let o = v.as_object().ok_or("Expected an object")?;
    let kind = o.get("kind").and_then(Value::as_str).filter(|k| ["typed", "silent"].contains(k)).ok_or("Unknown run kind")?;
    let mut args = Map::new();
    args.insert("script".into(), string(o, "script")?);
    args.insert("kind".into(), kind.into());
    start_state(o, &mut args)?;
    Ok(Value::Object(args))
}

fn string(o: &Map<String, Value>, k: &str) -> Result<Value, String> {
    o.get(k)
        .filter(|x| x.is_string())
        .cloned()
        .ok_or_else(|| format!("{k}: expected a string"))
}

/// A panel's selection snapshot (PanelSnapshot): only its four fields.
pub fn panel_snapshot(v: &Value) -> Result<Value, String> {
    let o = v.as_object().ok_or("Expected an object")?;
    let selected = o
        .get("selected")
        .and_then(Value::as_array)
        .filter(|a| a.iter().all(Value::is_string))
        .ok_or("selected: expected an array of strings")?;
    let cursor = match o.get("cursor") {
        Some(Value::Null) => Value::Null,
        Some(c @ Value::String(_)) => c.clone(),
        _ => return Err("cursor: expected a string or null".into()),
    };
    Ok(
        json!({ "dir": string(o, "dir")?, "provider": string(o, "provider")?, "selected": selected, "cursor": cursor }),
    )
}

/// Icon requests: key, path and a known kind each.
pub fn icon_requests(v: &Value) -> Result<Value, String> {
    let a = v.as_array().ok_or("Expected an array of icon requests")?;
    let checked: Result<Vec<Value>, String> = a
        .iter()
        .map(|x| {
            let o = x.as_object().ok_or("Expected an object")?;
            let kind = o
                .get("kind")
                .and_then(Value::as_str)
                .filter(|k| ["ext", "dir", "path"].contains(k));
            let kind = kind.ok_or_else(|| {
                format!(
                    "Unknown icon kind: {}",
                    o.get("kind").unwrap_or(&Value::Null)
                )
            })?;
            Ok(json!({ "key": string(o, "key")?, "path": string(o, "path")?, "kind": kind }))
        })
        .collect();
    Ok(Value::Array(checked?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patch(v: Value) -> Result<Map<String, Value>, String> {
        config_patch(v.as_object().unwrap())
    }

    #[test]
    fn config_patch_keeps_known_settings_of_the_defaults_type() {
        let out = patch(json!({ "listFontSize": 14, "bogus": 1, "hotlist": ["C:\\a"], "editor": "code {path}" })).unwrap();
        assert_eq!(
            Value::Object(out),
            json!({ "editor": "code {path}", "listFontSize": 14, "hotlist": ["C:\\a"] })
        );
        assert!(patch(json!({ "listFontSize": "14" })).is_err());
        assert!(patch(json!({ "showHidden": 1 })).is_err());
        assert!(patch(json!({ "hotlist": ["C:\\a", 3] })).is_err());
        assert!(patch(json!({ "editor": null })).is_err());
    }

    #[test]
    fn choice_settings_take_only_their_values() {
        assert!(
            patch(
                json!({ "agentDock": "bottom", "toolbarStyle": "text", "appTheme": "light", "syntaxTheme": "vs-dark" })
            )
            .is_ok()
        );
        for bad in [
            json!({ "agentDock": "left" }),
            json!({ "toolbarStyle": 1 }),
            json!({ "syntaxTheme": "monokai" }),
            json!({ "appTheme": "sepia" }),
        ] {
            assert!(patch(bad).is_err());
        }
    }

    #[test]
    fn the_agent_is_parsed_as_parse_agent_config() {
        assert!(patch(json!({ "agent": [] })).is_err());
        let out = patch(json!({ "agent": {
            "providers": [
                { "id": "a", "kind": "openai", "name": "A", "baseUrl": "https://x", "apiVersion": "1", "secret": "dropped" },
                { "id": "a", "kind": "openai", "name": "again", "baseUrl": "https://y" },
                { "id": "b", "kind": "github", "name": "B", "baseUrl": "https://z" },
                { "id": "", "kind": "openai", "name": "C", "baseUrl": "https://z" },
            ],
            "provider": "a", "model": 3, "maxSteps": 99.4, "temperature": 1, "errorHint": "yes", "scriptsPath": "  D:\\s  ", "extra": 1,
            "explainMaxBytes": 10, "explainMaxCalls": 99, "explainMaxFiles": 0, "explainVision": "on", "explainExclude": [" *.x ", ""], "explainConsent": ["a", 1],
        } }))
        .unwrap();
        assert_eq!(
            out["agent"],
            json!({
                "providers": [{ "id": "a", "kind": "openai", "name": "A", "baseUrl": "https://x", "apiVersion": "1" }],
                "provider": "a", "model": "", "maxSteps": 50, "temperature": 1, "errorHint": true, "showOnStartup": false, "scriptsPath": "D:\\s",
                "explainMaxBytes": 4096, "explainMaxCalls": 50, "explainMaxFiles": 1, "explainVision": false, "explainExclude": ["*.x"], "explainConsent": [],
            })
        );
        let low = patch(json!({ "agent": { "maxSteps": 2.5, "temperature": -1 } })).unwrap();
        assert_eq!(
            (
                low["agent"]["maxSteps"].clone(),
                low["agent"]["temperature"].clone()
            ),
            (json!(3), json!(0))
        );
    }

    #[test]
    fn column_layouts_are_parsed_as_parse_column_layouts() {
        assert!(patch(json!({ "columns": [] })).is_err());
        // The same cases as src/shared/columns.test.ts.
        let out = patch(json!({ "columns": {
            "FileSystem": [
                { "id": "name", "width": 20, "hidden": true },
                { "id": "ext", "hidden": true, "extra": 1 },
                { "id": "size", "width": 500 },
                { "id": "time", "width": 1 },
                { "id": "attr", "width": "9", "hidden": "no" },
                { "id": "size", "width": 9 },
                { "id": "plugin:Git", "width": 8.5 },
                { "id": "plugin:" },
                { "id": "plugin:a\nb" },
                { "id": "owner" },
                "ext",
                null,
            ],
            "Registry": "wide",
            "": [{ "id": "ext" }],
        } }))
        .unwrap();
        assert_eq!(
            out["columns"],
            json!({ "FileSystem": [
                { "id": "name" },
                { "id": "ext", "hidden": true },
                { "id": "size", "width": 120 },
                { "id": "time", "width": 2 },
                { "id": "attr" },
                { "id": "plugin:Git", "width": 8.5 },
            ] })
        );
        let out = patch(json!({ "formatColumns": { "FileSystem|T": [
            { "id": "fmt:Length", "width": 9 }, { "id": "fmt:" }, { "id": "fmt" },
        ] } }))
        .unwrap();
        assert_eq!(
            out["formatColumns"],
            json!({ "FileSystem|T": [{ "id": "fmt:Length", "width": 9 }] })
        );
        assert!(patch(json!({ "formatColumns": 1 })).is_err());
        let cols: Vec<Value> = (0..80).map(|i| json!({ "id": format!("plugin:{i}") })).collect();
        let many: Map<String, Value> = (0..150).map(|i| (format!("p{i}"), json!(cols))).collect();
        let out = patch(json!({ "columns": many })).unwrap();
        assert_eq!(out["columns"].as_object().unwrap().len(), 100);
        assert_eq!(out["columns"]["p0"].as_array().unwrap().len(), 64);
    }

    #[test]
    fn a_providers_context_length_is_a_number_in_range() {
        let length = |v: Value| {
            let p = json!({ "id": "o", "kind": "ollama", "name": "O", "baseUrl": "http://127.0.0.1:11434/v1", "contextLength": v });
            patch(json!({ "agent": { "providers": [p] } })).unwrap()["agent"]["providers"][0]
                .get("contextLength")
                .cloned()
        };
        assert_eq!(length(json!(16384)), Some(json!(16384)));
        assert_eq!(length(json!(1)), Some(json!(2048)));
        assert_eq!(length(json!(1e9)), Some(json!(1_048_576)));
        assert_eq!(length(json!("16384")), None);
    }

    #[test]
    fn the_defaults_are_a_whole_config() {
        let d = default_config();
        assert_eq!(
            d["editor"],
            "Start-Process notepad.exe -ArgumentList {path}"
        );
        assert_eq!(
            Value::Object(patch(Value::Object(d.clone())).unwrap()),
            Value::Object(d.clone())
        );
    }

    #[test]
    fn small_arguments() {
        assert!(cells(0).is_err() && cells(10_001).is_err() && cells(80).is_ok());
        assert!(ask_id("0123456789abcdef0123456789abcdef").is_ok());
        assert!(ask_id("0123456789ABCDEF0123456789abcdef").is_err() && ask_id("a1").is_err());
        assert!(overwrite_answer("skipAll").is_ok() && overwrite_answer("delete").is_err());
    }

    #[test]
    fn dialog_args_keep_plain_values_only() {
        let a = dialog_args(&json!({ "dialog": "1f", "values": { "n": 2, "s": "x", "b": true }, "asJob": true, "more": 1 })).unwrap();
        assert_eq!(
            a,
            json!({ "dialog": "1f", "values": { "n": 2, "s": "x", "b": true }, "asJob": true })
        );
        assert_eq!(
            dialog_args(&json!({ "dialog": "d1" })).unwrap(),
            json!({ "dialog": "d1", "values": {}, "asJob": false })
        );
        for bad in [
            json!({ "dialog": "x" }),
            json!({ "dialog": "" }),
            json!({ "dialog": "1", "values": { "o": {} } }),
            json!({ "dialog": "1", "asJob": 1 }),
        ] {
            assert!(dialog_args(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn run_args_keep_known_fields() {
        let p = |dir: &str| json!({ "dir": dir, "provider": "FileSystem", "selected": ["a"], "cursor": null });
        let pair = json!({ "active": p("C:\\"), "other": p("D:\\") });
        assert_eq!(
            run_args(&json!({ "script": "ls", "kind": "typed", "sel": pair, "dir": "C:\\x", "more": 1 })).unwrap(),
            json!({ "script": "ls", "kind": "typed", "sel": pair, "dir": "C:\\x" })
        );
        assert_eq!(run_args(&json!({ "script": "ls", "kind": "silent" })).unwrap(), json!({ "script": "ls", "kind": "silent" }));
        for bad in [
            json!({ "script": "ls", "kind": "x" }),
            json!({ "script": "ls" }),
            json!({ "script": 1, "kind": "typed" }),
            json!({ "script": "ls", "kind": "typed", "dir": 1 }),
            json!({ "script": "ls", "kind": "typed", "sel": { "active": p("C:\\") } }),
            json!({ "script": "ls", "kind": "typed", "sel": "x" }),
        ] {
            assert!(run_args(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn dialog_args_take_a_selection_and_a_folder() {
        let p = json!({ "dir": "C:\\", "provider": "FileSystem", "selected": [], "cursor": "C:\\a" });
        let pair = json!({ "active": p, "other": p });
        assert_eq!(
            dialog_args(&json!({ "dialog": "1f", "sel": pair, "dir": "C:\\" })).unwrap(),
            json!({ "dialog": "1f", "values": {}, "asJob": false, "sel": pair, "dir": "C:\\" })
        );
        assert!(dialog_args(&json!({ "dialog": "1f", "dir": 1 })).is_err());
    }

    #[test]
    fn snapshots_and_icon_requests_keep_their_fields() {
        let s = panel_snapshot(&json!({ "dir": "C:\\", "provider": "FileSystem", "selected": ["a"], "cursor": null, "x": 1 })).unwrap();
        assert_eq!(
            s,
            json!({ "dir": "C:\\", "provider": "FileSystem", "selected": ["a"], "cursor": null })
        );
        assert!(
            panel_snapshot(
                &json!({ "dir": "C:\\", "provider": "F", "selected": [1], "cursor": null })
            )
            .is_err()
        );
        assert!(
            panel_snapshot(&json!({ "dir": "C:\\", "provider": "F", "selected": [] })).is_err()
        );
        let i = icon_requests(&json!([{ "key": ".txt", "path": "a.txt", "kind": "ext", "x": 1 }]))
            .unwrap();
        assert_eq!(
            i,
            json!([{ "key": ".txt", "path": "a.txt", "kind": "ext" }])
        );
        assert!(icon_requests(&json!([{ "key": "k", "path": "p", "kind": "url" }])).is_err());
        assert!(icon_requests(&json!({})).is_err());
    }
}
