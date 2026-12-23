// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Drops on the window (#88): our own OLE drop target, in place of WebView2's.
//
// WebView2's own drop handling cannot take the new Outlook's attachments and mails: they come with CF_HDROP that the
// source writes only when the target asks for it after the drop (delayed rendering), and Chromium never asks. So, as
// wry does with its drop handler, WebView2 is told to refuse external drops (AllowExternalDrop false) and our target
// is registered on its host windows; OLE then walks up from WebView2's content window (in the browser process, now
// without a target) to ours. Every drag over the window comes here, our own panel drags (shell.rs start_drag) too.
//
// The page decides: each enter/over goes to it as `{pcDrag, x, y, shift, effects, kind}` (CSS pixels in the page,
// the source's allowed effects as DROPEFFECT bits), and it answers with the string message `pcDropEffect:<bits>`
// (the panel or terminal under the point, lib/drop.ts dropEffectFor), which the next DragOver returns. At the drop:
// - files (CF_HDROP): `GetData(CF_HDROP)` gives the paths. A Chromium source (the new Outlook) offers them in
//   async mode: refused until `StartOperation`, then written (downloaded) while a worker thread's GetData waits;
//   the drop reaches the page when they are there (`async_paths`);
// - virtual files (FileGroupDescriptorW, classic Outlook): the data object is kept as a drop of its own (`Held`),
//   marshaled for another process at once; the page later hands it to a session (`drop_share`), where it is the
//   folder `Drop:\<id>` and the copy is a typed `Copy-PcItem` (bridge Drops.cs); `drop_finish` ends it. A source
//   that supports asynchronous drops (IDataObjectAsyncCapability) is told the outcome then, so a move is safe.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::rc::Rc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

use base64::Engine as _;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, State};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2, ICoreWebView2Controller, ICoreWebView2Controller4, ICoreWebView2WebMessageReceivedEventArgs,
};
use webview2_com::{WebMessageReceivedEventHandler, take_pwstr};
use windows::Win32::Foundation::{E_ABORT, HGLOBAL, HWND, LPARAM, POINT, POINTL, S_OK};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::System::Com::Marshal::{CoMarshalInterface, CoReleaseMarshalData};
use windows::Win32::System::Com::StructuredStorage::{CreateStreamOnHGlobal, GetHGlobalFromStream};
use windows::Win32::System::Com::{DVASPECT_CONTENT, FORMATETC, IDataObject, IStream, MSHCTX_LOCAL, MSHLFLAGS_NORMAL, STREAM_SEEK_SET, TYMED_HGLOBAL};
use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
use windows::Win32::System::Ole::{
    CF_HDROP, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_LINK, DROPEFFECT_MOVE, DROPEFFECT_NONE, IDropTarget, IDropTarget_Impl,
    RegisterDragDrop, ReleaseStgMedium, RevokeDragDrop,
};
use windows::Win32::System::SystemServices::{MK_SHIFT, MODIFIERKEYS_FLAGS};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::Shell::{DragQueryFileW, HDROP, IDataObjectAsyncCapability};
use windows::Win32::UI::WindowsAndMessaging::EnumChildWindows;
use windows::core::{BOOL, HSTRING, Interface, PWSTR, Ref, implement, w};

use crate::applog;
use crate::permissions::is_app_page;
use crate::sessions::Sessions;

/// Drops kept at most while their copy has not finished; the oldest is ended (as cancelled) when another comes.
const KEEP: usize = 8;

// ------------------------------------------------------------------ pure parts (unit-tested)

/// The page's point (CSS pixels) of a point in the window's client area (physical pixels) at `dpi`.
pub fn page_point(client: (i32, i32), dpi: u32) -> (f64, f64) {
    let scale = if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 };
    (f64::from(client.0) / scale, f64::from(client.1) / scale)
}

/// The effect the page asked for (`pcDropEffect:<bits>`), limited to one the source allows, or none.
pub fn allowed_effect(answer: u32, allowed: u32) -> u32 {
    [DROPEFFECT_MOVE.0, DROPEFFECT_COPY.0, DROPEFFECT_LINK.0]
        .into_iter()
        .find(|e| answer & e != 0 && allowed & e != 0)
        .unwrap_or(DROPEFFECT_NONE.0)
}

/// The effect returned at the drop of virtual files. A move is reported now only where it cannot cost data: the source
/// waits for the outcome (asynchronous), or allows nothing else. Otherwise a move is a copy: the source would delete its
/// item now, before the copy, which runs once the user confirmed it.
pub fn virtual_drop_effect(effect: u32, allowed: u32, asynchronous: bool) -> u32 {
    if effect != DROPEFFECT_MOVE.0 || asynchronous || allowed & DROPEFFECT_COPY.0 == 0 {
        effect
    } else {
        DROPEFFECT_COPY.0
    }
}

/// The (top-level) names of a FILEGROUPDESCRIPTORW, for the page's confirmation; items inside folders are left out.
pub fn descriptor_names(bytes: &[u8]) -> Vec<String> {
    const ITEM: usize = 592;
    let Some(count) = bytes.get(..4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize) else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    for i in 0..count.min(10_000) {
        let o = 4 + i * ITEM;
        let Some(raw) = bytes.get(o + 72..o + ITEM) else { break };
        let wide: Vec<u16> = raw.as_chunks::<2>().0.iter().map(|c| u16::from_le_bytes(*c)).take_while(|c| *c != 0).collect();
        let name = String::from_utf16_lossy(&wide);
        let top = name.split(['\\', '/']).find(|s| !s.is_empty()).unwrap_or("").to_string();
        if !top.is_empty() && !out.iter().any(|n| n.eq_ignore_ascii_case(&top)) {
            out.push(top);
        }
    }
    out
}

/// The page's answer, `"pcDropEffect:<bits>"` as WebMessageAsJson gives it, or None for any other message.
pub fn effect_answer(json: &str) -> Option<u32> {
    serde_json::from_str::<String>(json).ok()?.strip_prefix("pcDropEffect:")?.parse().ok().filter(|b| *b <= 7)
}

// ------------------------------------------------------------------ drops kept for a session (UI thread)

struct Held {
    data: IDataObject,
    asynchronous: bool,
    /// The marshal data, until a session takes it (one unmarshal).
    objref: Option<Vec<u8>>,
}

thread_local! {
    static HELD: RefCell<Vec<(u64, Held)>> = const { RefCell::new(Vec::new()) };
}

/// The session each drop was shared with (any thread), so its proxy can be released there.
#[derive(Default)]
pub struct DropShares {
    sessions: Mutex<HashMap<u64, u32>>,
    next: AtomicU32,
}

fn end_held(held: Held, effect: u32) {
    // SAFETY: COM calls on the UI thread, where the data object was received.
    unsafe {
        if let Some(bytes) = held.objref
            && let Ok(stream) = stream_of(&bytes)
        {
            let _ = CoReleaseMarshalData(&stream);
        }
        if held.asynchronous
            && let Ok(cap) = held.data.cast::<IDataObjectAsyncCapability>()
        {
            let hr = if effect == DROPEFFECT_NONE.0 { E_ABORT } else { S_OK };
            let _ = cap.EndOperation(hr, None, effect);
        }
    }
}

fn hold(id: u64, held: Held) {
    let old = HELD.with(|h| {
        let mut h = h.borrow_mut();
        h.push((id, held));
        if h.len() > KEEP { Some(h.remove(0).1) } else { None }
    });
    if let Some(old) = old {
        end_held(old, DROPEFFECT_NONE.0);
    }
}

/// A stream holding `bytes`, at its start.
unsafe fn stream_of(bytes: &[u8]) -> windows::core::Result<IStream> {
    unsafe {
        let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
        stream.Write(bytes.as_ptr().cast(), bytes.len() as u32, None).ok()?;
        stream.Seek(0, STREAM_SEEK_SET, None)?;
        Ok(stream)
    }
}

/// Marshals the data object for another process of this machine (normal: one unmarshal).
unsafe fn marshal(data: &IDataObject) -> windows::core::Result<Vec<u8>> {
    unsafe {
        let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
        CoMarshalInterface(&stream, &IDataObject::IID, data, MSHCTX_LOCAL.0 as u32, None, MSHLFLAGS_NORMAL.0 as u32)?;
        let mut end = 0u64;
        stream.Seek(0, windows::Win32::System::Com::STREAM_SEEK_CUR, Some(&mut end))?;
        let h = GetHGlobalFromStream(&stream)?;
        let bytes = hglobal_bytes(h).unwrap_or_default();
        Ok(bytes[..(end as usize).min(bytes.len())].to_vec())
    }
}

unsafe fn hglobal_bytes(h: HGLOBAL) -> Option<Vec<u8>> {
    unsafe {
        let size = GlobalSize(h);
        let p = GlobalLock(h) as *const u8;
        if p.is_null() {
            return None;
        }
        let v = std::slice::from_raw_parts(p, size).to_vec();
        let _ = GlobalUnlock(h);
        Some(v)
    }
}

// ------------------------------------------------------------------ the drop target

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    None,
    Files,
    Virtual,
}

thread_local! {
    /// The page's WebView2, for messages posted after a drop (async_paths), on the UI thread.
    static CORE: RefCell<Option<ICoreWebView2>> = const { RefCell::new(None) };
}

/// A Chromium source (the new Outlook) in async mode renders CF_HDROP only once the operation has started, and
/// then writes the files (it downloads them) while GetData waits. So, as the shell does: StartOperation, then
/// GetData on a thread of its own (the UI thread stays free), EndOperation with the effect, then the drop goes to
/// the page with the paths. Returns false when the source does not do async drops.
fn async_paths(app: &AppHandle, data: &IDataObject, effect: u32, message: Value) -> bool {
    use windows::Win32::System::Com::Marshal::CoMarshalInterThreadInterfaceInStream;
    use windows::Win32::System::Com::StructuredStorage::CoGetInterfaceAndReleaseStream;
    use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};
    // SAFETY: COM calls on the data object during the Drop callback, on the UI thread; the stream carries it to the
    // worker's apartment, where it is unmarshaled once.
    let stream = unsafe {
        let Ok(cap) = data.cast::<IDataObjectAsyncCapability>() else { return false };
        if !cap.GetAsyncMode().is_ok_and(|b| b.as_bool()) || cap.StartOperation(None).is_err() {
            return false;
        }
        match CoMarshalInterThreadInterfaceInStream(&IDataObject::IID, data) {
            Ok(s) => s.into_raw() as usize,
            Err(e) => {
                applog::log(applog::Level::Warn, "drop_failed", vec![("step", "marshal".into()), ("code", applog::code(e.code().0.into()))]);
                eprintln!("drop: could not pass the drop to a worker: {e}");
                let _ = cap.EndOperation(E_ABORT, None, DROPEFFECT_NONE.0);
                return false;
            }
        }
    };
    let app = app.clone();
    std::thread::spawn(move || {
        // SAFETY: a COM apartment of this thread's own; the stream was made for it above.
        let paths = unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let stream = IStream::from_raw(stream as *mut std::ffi::c_void);
            let paths = match CoGetInterfaceAndReleaseStream::<_, IDataObject>(&stream) {
                Ok(data) => {
                    let paths = Target::paths(&data);
                    if let Ok(cap) = data.cast::<IDataObjectAsyncCapability>() {
                        let (hr, done) = if paths.is_empty() { (E_ABORT, DROPEFFECT_NONE.0) } else { (S_OK, effect) };
                        let _ = cap.EndOperation(hr, None, done);
                    }
                    paths
                }
                Err(e) => {
                    applog::log(applog::Level::Warn, "drop_failed", vec![("step", "unmarshal".into()), ("code", applog::code(e.code().0.into()))]);
                    eprintln!("drop: the worker could not take the drop: {e}");
                    Vec::new()
                }
            };
            std::mem::forget(stream); // released by CoGetInterfaceAndReleaseStream
            CoUninitialize();
            paths
        };
        let mut message = message;
        message["effect"] = json!(if paths.is_empty() { DROPEFFECT_NONE.0 } else { effect });
        message["paths"] = json!(paths);
        let _ = app.run_on_main_thread(move || {
            CORE.with(|c| {
                if let Some(core) = &*c.borrow() {
                    // SAFETY: on the UI thread, which owns the WebView2 objects.
                    let _ = unsafe { core.PostWebMessageAsJson(&HSTRING::from(message.to_string())) };
                }
            })
        });
    });
    true
}

struct Shared {
    app: AppHandle,
    core: ICoreWebView2,
    /// The app window, for its client area and DPI.
    window: HWND,
    /// The page's last answer (DROPEFFECT bits).
    answer: AtomicU32,
    shares: Rc<dyn Fn() -> u64>,
}

#[implement(IDropTarget)]
struct Target {
    shared: Rc<Shared>,
    kind: Cell<Kind>,
    allowed: Cell<u32>,
    last: Cell<(i32, i32, bool)>,
}

fn format(cf: u16) -> FORMATETC {
    FORMATETC { cfFormat: cf, ptd: std::ptr::null_mut(), dwAspect: DVASPECT_CONTENT.0, lindex: -1, tymed: TYMED_HGLOBAL.0 as u32 }
}

fn descriptor_format() -> u16 {
    // SAFETY: a constant null-terminated name.
    unsafe { RegisterClipboardFormatW(w!("FileGroupDescriptorW")) as u16 }
}

impl Target {
    fn kind_of(data: &IDataObject) -> Kind {
        // SAFETY: COM calls on the data object OLE handed over, during the callback.
        unsafe {
            if data.QueryGetData(&format(CF_HDROP.0)) == S_OK {
                Kind::Files
            } else if data.QueryGetData(&format(descriptor_format())) == S_OK {
                Kind::Virtual
            } else {
                Kind::None
            }
        }
    }

    fn point(&self, pt: &POINTL) -> (f64, f64) {
        let mut p = POINT { x: pt.x, y: pt.y };
        // SAFETY: plain Win32 calls on the app window.
        unsafe {
            let _ = ScreenToClient(self.shared.window, &mut p);
            page_point((p.x, p.y), GetDpiForWindow(self.shared.window))
        }
    }

    fn post(&self, message: Value) {
        // SAFETY: on the UI thread, which owns the WebView2 objects.
        let _ = unsafe { self.shared.core.PostWebMessageAsJson(&HSTRING::from(message.to_string())) };
    }

    fn hover(&self, what: &str, keys: MODIFIERKEYS_FLAGS, pt: &POINTL) {
        let shift = keys.0 & MK_SHIFT.0 != 0;
        let key = (pt.x, pt.y, shift);
        if what == "over" && self.last.get() == key {
            return;
        }
        self.last.set(key);
        let (x, y) = self.point(pt);
        let kind = if self.kind.get() == Kind::Virtual { "virtual" } else { "files" };
        self.post(json!({ "pcDrag": what, "x": x, "y": y, "shift": shift, "effects": self.allowed.get(), "kind": kind }));
    }

    fn effect(&self) -> u32 {
        allowed_effect(self.shared.answer.load(Ordering::Relaxed), self.allowed.get())
    }

    /// The dropped paths (CF_HDROP); asking for them makes a delayed source write its files.
    unsafe fn paths(data: &IDataObject) -> Vec<String> {
        unsafe {
            // A Chromium source in async mode refuses this (DV_E_FORMATETC) until StartOperation: async_paths.
            let Ok(mut medium) = data.GetData(&format(CF_HDROP.0)) else { return Vec::new() };
            let hdrop = HDROP(medium.u.hGlobal.0);
            let mut out = Vec::new();
            for i in 0..DragQueryFileW(hdrop, u32::MAX, None) {
                let n = DragQueryFileW(hdrop, i, None) as usize;
                let mut buf = vec![0u16; n + 1];
                DragQueryFileW(hdrop, i, Some(&mut buf));
                out.push(OsString::from_wide(&buf[..n]).to_string_lossy().into_owned());
            }
            ReleaseStgMedium(&mut medium);
            out
        }
    }

    unsafe fn names(data: &IDataObject) -> Vec<String> {
        unsafe {
            let Ok(mut medium) = data.GetData(&format(descriptor_format())) else { return Vec::new() };
            let names = hglobal_bytes(medium.u.hGlobal).map(|b| descriptor_names(&b)).unwrap_or_default();
            ReleaseStgMedium(&mut medium);
            names
        }
    }
}

#[allow(non_snake_case)]
impl IDropTarget_Impl for Target_Impl {
    fn DragEnter(&self, data: Ref<'_, IDataObject>, keys: MODIFIERKEYS_FLAGS, pt: &POINTL, effect: *mut DROPEFFECT) -> windows::core::Result<()> {
        // SAFETY: OLE passes a valid effect pointer; in: the source's allowed effects.
        let allowed = unsafe { (*effect).0 };
        let kind = data.as_ref().map(Target::kind_of).unwrap_or(Kind::None);
        self.kind.set(kind);
        self.allowed.set(allowed);
        self.shared.answer.store(DROPEFFECT_NONE.0, Ordering::Relaxed);
        if kind != Kind::None {
            self.hover("enter", keys, pt);
        }
        unsafe { *effect = DROPEFFECT_NONE };
        Ok(())
    }

    fn DragOver(&self, keys: MODIFIERKEYS_FLAGS, pt: &POINTL, effect: *mut DROPEFFECT) -> windows::core::Result<()> {
        if self.kind.get() == Kind::None {
            unsafe { *effect = DROPEFFECT_NONE };
            return Ok(());
        }
        self.allowed.set(unsafe { (*effect).0 });
        self.hover("over", keys, pt);
        unsafe { *effect = DROPEFFECT(self.effect()) };
        Ok(())
    }

    fn DragLeave(&self) -> windows::core::Result<()> {
        if self.kind.replace(Kind::None) != Kind::None {
            self.post(json!({ "pcDrag": "leave" }));
        }
        self.last.set((i32::MIN, i32::MIN, false));
        Ok(())
    }

    fn Drop(&self, data: Ref<'_, IDataObject>, keys: MODIFIERKEYS_FLAGS, pt: &POINTL, effect: *mut DROPEFFECT) -> windows::core::Result<()> {
        let kind = self.kind.replace(Kind::None);
        self.last.set((i32::MIN, i32::MIN, false));
        let allowed = unsafe { (*effect).0 };
        self.allowed.set(allowed);
        let mut chosen = self.effect();
        let (x, y) = self.point(pt);
        let shift = keys.0 & MK_SHIFT.0 != 0;
        let mut message = json!({ "pcDrag": "drop", "x": x, "y": y, "shift": shift, "effects": allowed });        match (kind, data.as_ref()) {
            (Kind::None, _) | (_, None) => chosen = DROPEFFECT_NONE.0,
            _ if chosen == DROPEFFECT_NONE.0 => {}
            (Kind::Files, Some(d)) => {
                // SAFETY: COM calls on the dropped data object, during the callback.
                let paths = unsafe { Target::paths(d) };
                if paths.is_empty() {
                    // A source that renders its files only in an async operation (the new Outlook): the drop
                    // goes to the page once they are there; meanwhile the hover ends.
                    message["effect"] = json!(chosen);
                    if async_paths(&self.shared.app, d, chosen, message.clone()) {
                        self.post(json!({ "pcDrag": "leave" }));
                        unsafe { *effect = DROPEFFECT(chosen) };
                        return Ok(());
                    }
                    chosen = DROPEFFECT_NONE.0;
                }
                message["paths"] = json!(paths);
            }
            (Kind::Virtual, Some(d)) => {
                // SAFETY: as above; the data object is kept (AddRef) for the copy that follows.
                let names = unsafe { Target::names(d) };
                let asynchronous = d
                    .cast::<IDataObjectAsyncCapability>()
                    .ok()
                    .filter(|c| unsafe { c.GetAsyncMode() }.is_ok_and(|b| b.as_bool()))
                    .is_some_and(|c| unsafe { c.StartOperation(None) }.is_ok());
                match unsafe { marshal(d) } {
                    Ok(objref) if !names.is_empty() => {
                        chosen = virtual_drop_effect(chosen, allowed, asynchronous);
                        let id = (self.shared.shares)();
                        hold(id, Held { data: d.clone(), asynchronous, objref: Some(objref) });
                        message["drop"] = json!({ "id": id, "names": names, "move": chosen == DROPEFFECT_MOVE.0 });
                    }
                    other => {
                        if let Err(e) = other {
                            applog::log(applog::Level::Warn, "drop_failed", vec![("step", "hold".into()), ("code", applog::code(e.code().0.into()))]);
                            eprintln!("drop: could not keep the dropped files: {e}");
                        }
                        if asynchronous && let Ok(c) = d.cast::<IDataObjectAsyncCapability>() {
                            let _ = unsafe { c.EndOperation(E_ABORT, None, DROPEFFECT_NONE.0) };
                        }
                        chosen = DROPEFFECT_NONE.0;
                    }
                }
            }
        }
        message["effect"] = json!(chosen);
        self.post(message);
        unsafe { *effect = DROPEFFECT(chosen) };
        Ok(())
    }
}

/// Registers our drop target on WebView2's host windows (wry's `inject_in_hwnd`) and listens for the page's
/// answers. On the UI thread (with_webview).
pub fn install(app: &AppHandle, controller: ICoreWebView2Controller, window: HWND) -> windows::core::Result<()> {
    // SAFETY: COM and Win32 calls on the WebView2 objects Tauri hands over, on its UI thread.
    unsafe {
        controller.cast::<ICoreWebView2Controller4>()?.SetAllowExternalDrop(false)?;
        let core = controller.CoreWebView2()?;
        CORE.with(|c| *c.borrow_mut() = Some(core.clone()));
        let app = app.clone();
        let shares = app.clone();
        let shared = Rc::new(Shared {
            app: app.clone(),
            core: core.clone(),
            window,
            answer: AtomicU32::new(0),
            shares: Rc::new(move || u64::from(shares.state::<DropShares>().next.fetch_add(1, Ordering::Relaxed)) + 1),
        });

        let answers = shared.clone();
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args: Option<ICoreWebView2WebMessageReceivedEventArgs>| {
            let Some(args) = args else { return Ok(()) };
            let mut source = PWSTR::null();
            args.Source(&mut source)?;
            if !is_app_page(&take_pwstr(source)) {
                return Ok(());
            }
            let mut json = PWSTR::null();
            args.WebMessageAsJson(&mut json)?;
            if let Some(bits) = effect_answer(&take_pwstr(json)) {
                answers.answer.store(bits, Ordering::Relaxed);
            }
            Ok(())
        }));
        let mut token = 0i64;
        core.add_WebMessageReceived(&handler, &mut token)?;

        let mut container = HWND::default();
        controller.ParentWindow(&mut container)?;
        let mut hosts: Vec<HWND> = Vec::new();
        unsafe extern "system" fn each(hwnd: HWND, list: LPARAM) -> BOOL {
            unsafe { (*(list.0 as *mut Vec<HWND>)).push(hwnd) };
            true.into()
        }
        let _ = EnumChildWindows(Some(container), Some(each), LPARAM(&mut hosts as *mut _ as isize));
        let mut registered = 0;
        for hwnd in hosts {
            let target: IDropTarget = Target {
                shared: shared.clone(),
                kind: Cell::new(Kind::None),
                allowed: Cell::new(0),
                last: Cell::new((i32::MIN, i32::MIN, false)),
            }
            .into();
            // Windows of the WebView2 browser process refuse both calls; ours take the target.
            let _ = RevokeDragDrop(hwnd);
            if RegisterDragDrop(hwnd, &target).is_ok() {
                registered += 1;
            }
        }
        if registered == 0 {
            applog::log(applog::Level::Warn, "drop_failed", vec![("step", "register".into())]);
            eprintln!("drop: no WebView2 host window took the drop target");
        }
        Ok(())
    }
}

// ------------------------------------------------------------------ commands

async fn on_ui<T: Send + 'static>(app: &AppHandle, f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())
}

/// Hands drop `id` (virtual files) to the active session, where it is `Drop:\<id>`; returns the safe names of its
/// top-level items there (bridge Drops.cs), which the typed command names.
#[tauri::command]
pub async fn drop_share(app: AppHandle, sessions: State<'_, Sessions>, shares: State<'_, DropShares>, id: u64) -> Result<Value, String> {
    let (session_id, session) = sessions.active_with_id().ok_or("No session")?;
    let objref = on_ui(&app, move || HELD.with(|h| h.borrow_mut().iter_mut().find(|(i, _)| *i == id).and_then(|(_, d)| d.objref.take())))
        .await?
        .ok_or("The dropped files are no longer available: drop them again")?;
    let objref = base64::engine::general_purpose::STANDARD.encode(objref);
    let reply = session.request("dropShare", json!({ "drop": id, "objref": objref })).await?;
    shares.sessions.lock().unwrap().insert(id, session_id);
    Ok(reply)
}

/// Ends drop `id`: tells an asynchronous source the outcome (`copy`, `move`; `none` = cancelled or failed) and lets
/// go of the data object here and in the session it was shared with.
#[tauri::command]
pub async fn drop_finish(app: AppHandle, sessions: State<'_, Sessions>, shares: State<'_, DropShares>, id: u64, effect: String) -> Result<(), String> {
    let bits = match effect.as_str() {
        "copy" => DROPEFFECT_COPY.0,
        "move" => DROPEFFECT_MOVE.0,
        "none" => DROPEFFECT_NONE.0,
        _ => return Err("Expected copy, move or none".into()),
    };
    on_ui(&app, move || {
        let held = HELD.with(|h| {
            let mut h = h.borrow_mut();
            h.iter().position(|(i, _)| *i == id).map(|p| h.remove(p).1)
        });
        if let Some(held) = held {
            end_held(held, bits);
        }
    })
    .await?;
    let session = shares.sessions.lock().unwrap().remove(&id);
    if let Some(s) = session.and_then(|s| sessions.get(s)) {
        let _ = s.request("dropRelease", json!({ "drop": id })).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_points_scale_with_the_dpi() {
        assert_eq!(page_point((150, 300), 144), (100.0, 200.0));
        assert_eq!(page_point((10, 20), 96), (10.0, 20.0));
        assert_eq!(page_point((10, 20), 0), (10.0, 20.0));
    }

    #[test]
    fn effects_the_source_allows() {
        let (copy, mv, link) = (DROPEFFECT_COPY.0, DROPEFFECT_MOVE.0, DROPEFFECT_LINK.0);
        assert_eq!(allowed_effect(copy, copy | mv), copy);
        assert_eq!(allowed_effect(mv, copy | mv), mv);
        assert_eq!(allowed_effect(mv, copy | link), 0);
        assert_eq!(allowed_effect(0, 7), 0);
        assert_eq!(allowed_effect(link, 7), link);
    }

    #[test]
    fn a_virtual_move_waits_for_the_copy() {
        let (copy, mv) = (DROPEFFECT_COPY.0, DROPEFFECT_MOVE.0);
        // Asynchronous source: told at the end, so the move stays.
        assert_eq!(virtual_drop_effect(mv, copy | mv, true), mv);
        // Otherwise a copy, unless the source allows nothing but a move.
        assert_eq!(virtual_drop_effect(mv, copy | mv, false), copy);
        assert_eq!(virtual_drop_effect(mv, mv, false), mv);
        assert_eq!(virtual_drop_effect(copy, copy | mv, false), copy);
    }

    fn descriptor(names: &[&str]) -> Vec<u8> {
        let mut b = vec![0u8; 4 + names.len() * 592];
        b[..4].copy_from_slice(&(names.len() as u32).to_le_bytes());
        for (i, n) in names.iter().enumerate() {
            let o = 4 + i * 592 + 72;
            for (j, c) in n.encode_utf16().enumerate() {
                b[o + 2 * j..o + 2 * j + 2].copy_from_slice(&c.to_le_bytes());
            }
        }
        b
    }

    #[test]
    fn names_of_a_descriptor() {
        let b = descriptor(&["Invoice.pdf", "docs", "docs\\a.txt", "Re: x.msg", "DOCS\\b.txt"]);
        assert_eq!(descriptor_names(&b), ["Invoice.pdf", "docs", "Re: x.msg"]);
        assert!(descriptor_names(&[1, 0]).is_empty());
        // A count past the end stops at the data there is.
        let mut short = descriptor(&["a.txt"]);
        short[0] = 5;
        assert_eq!(descriptor_names(&short), ["a.txt"]);
    }

    #[test]
    fn only_effect_answers() {
        assert_eq!(effect_answer(r#""pcDropEffect:2""#), Some(2));
        assert_eq!(effect_answer(r#""pcDropEffect:9""#), None);
        assert_eq!(effect_answer(r#"{"pcDropEffect":1}"#), None);
        assert_eq!(effect_answer(r#""pcPaths:1""#), None);
        assert_eq!(effect_answer("nope"), None);
    }
}
