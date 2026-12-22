// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! A pseudo console (ConPTY) running one program, set up as node-pty does it (src/win/conpty.cc):
//! flags 0 (no inherited cursor, no win32-input-mode), no inherited handles, and with `conpty_dll`
//! the sideloaded conpty.dll/OpenConsole.exe (node-pty's `useConptyDll`; the app bundles
//! them) instead of kernel32's.
use std::ffi::{OsStr, c_void};
use std::fs::File;
use std::io::{Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
use windows::Win32::System::Console::COORD;
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::System::Pipes::CreatePipe;
use windows::Win32::System::Threading::{
    CREATE_UNICODE_ENVIRONMENT, CreateProcessW, DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT,
    GetExitCodeProcess, INFINITE, InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
    STARTF_USESTDHANDLES, STARTUPINFOEXW, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
};
use windows::core::{HRESULT, PCSTR, PCWSTR, PWSTR};

const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;

pub struct PtySpec {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    /// Added to (or replacing) this process's environment.
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
    /// A conpty.dll (with OpenConsole.exe next to it); None = kernel32's ConPTY.
    pub conpty_dll: Option<PathBuf>,
}

type CreateFn = unsafe extern "system" fn(COORD, HANDLE, HANDLE, u32, *mut *mut c_void) -> HRESULT;
type ResizeFn = unsafe extern "system" fn(*mut c_void, COORD) -> HRESULT;
type CloseFn = unsafe extern "system" fn(*mut c_void);
type ReleaseFn = unsafe extern "system" fn(*mut c_void) -> HRESULT;
/// What GetProcAddress returns, before it is cast to the function's real signature.
type FarProc = unsafe extern "system" fn() -> isize;

#[derive(Clone, Copy)]
struct ConptyApi {
    create: CreateFn,
    resize: ResizeFn,
    close: CloseFn,
    release: Option<ReleaseFn>,
}

impl ConptyApi {
    fn load(dll: Option<&Path>) -> Result<ConptyApi, String> {
        let (module, prefix) = match dll {
            Some(p) => (unsafe { LoadLibraryW(PCWSTR(wide(p.as_os_str()).as_ptr())) }, "Conpty"),
            None => (unsafe { LoadLibraryW(windows::core::w!("kernel32.dll")) }, ""),
        };
        let module = module.map_err(|e| format!("loading ConPTY ({}): {e}", dll.map(|p| p.display().to_string()).unwrap_or("kernel32".into())))?;
        let get = |name: &str| -> Option<FarProc> {
            let c = std::ffi::CString::new(format!("{prefix}{name}")).unwrap();
            unsafe { GetProcAddress(module, PCSTR(c.as_ptr() as *const u8)) }
        };
        let need = |name: &str| get(name).ok_or_else(|| format!("{prefix}{name} not found"));
        unsafe {
            Ok(ConptyApi {
                create: std::mem::transmute::<FarProc, CreateFn>(need("CreatePseudoConsole")?),
                resize: std::mem::transmute::<FarProc, ResizeFn>(need("ResizePseudoConsole")?),
                close: std::mem::transmute::<FarProc, CloseFn>(need("ClosePseudoConsole")?),
                // Only conpty.dll: the console host then ends with its last client.
                release: if dll.is_some() {
                    get("ReleasePseudoConsole").map(|f| std::mem::transmute::<FarProc, ReleaseFn>(f))
                } else {
                    None
                },
            })
        }
    }
}

/// The HPCON; closed when the Pty is dropped.
struct PseudoConsole {
    api: ConptyApi,
    hpc: *mut c_void,
}
unsafe impl Send for PseudoConsole {}

impl Drop for PseudoConsole {
    fn drop(&mut self) {
        unsafe { (self.api.close)(self.hpc) };
    }
}

pub struct Pty {
    console: Mutex<PseudoConsole>,
    input: Mutex<File>,
    process: Arc<OwnedHandle>,
    pid: u32,
}

impl Pty {
    /// Starts the program. `on_data` gets its output as text (UTF-8 split across reads is kept
    /// together), `on_exit` its exit code; both run on threads of their own.
    pub fn spawn(
        spec: PtySpec,
        mut on_data: impl FnMut(String) + Send + 'static,
        on_exit: impl FnOnce(u32) + Send + 'static,
    ) -> Result<Pty, String> {
        let api = ConptyApi::load(spec.conpty_dll.as_deref())?;
        let (in_read, in_write) = pipe()?;
        let (out_read, out_write) = pipe()?;
        let size = COORD { X: spec.cols as i16, Y: spec.rows as i16 };
        let mut hpc: *mut c_void = std::ptr::null_mut();
        let hr = unsafe { (api.create)(size, handle(&in_read), handle(&out_write), 0, &mut hpc) };
        if hr.is_err() {
            return Err(format!("CreatePseudoConsole: {hr:?}"));
        }
        let console = PseudoConsole { api, hpc };
        let (process, pid) = create_process(&spec, hpc)?;
        if let Some(release) = api.release {
            let _ = unsafe { release(hpc) };
        }
        // The console host has its own copies now.
        drop(in_read);
        drop(out_write);

        let mut output = File::from(out_read);
        std::thread::spawn(move || {
            let mut text = Utf8Stream::default();
            let mut buf = vec![0u8; 64 * 1024];
            // Ends when the console host closes its end (pwsh exited, or the console was closed).
            while let Ok(n) = output.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let s = text.push(&buf[..n]);
                if !s.is_empty() {
                    on_data(s);
                }
            }
        });
        let process = Arc::new(process);
        let waiter = process.clone();
        std::thread::spawn(move || {
            let h = handle(&*waiter);
            let mut code = 1u32;
            unsafe {
                WaitForSingleObject(h, INFINITE);
                let _ = GetExitCodeProcess(h, &mut code);
            }
            on_exit(code);
        });
        Ok(Pty { console: Mutex::new(console), input: Mutex::new(File::from(in_write)), process, pid })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn write(&self, data: &str) {
        let mut w = self.input.lock().unwrap();
        let _ = w.write_all(data.as_bytes());
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        if cols > 0 && rows > 0 {
            let c = self.console.lock().unwrap();
            let _ = unsafe { (c.api.resize)(c.hpc, COORD { X: cols as i16, Y: rows as i16 }) };
        }
    }

    pub fn kill(&self) {
        unsafe {
            let _ = TerminateProcess(handle(&*self.process), 1);
        }
    }

    /// Waits up to `ms` for the program to end; true once it has.
    pub fn wait_exit(&self, ms: u32) -> bool {
        // SAFETY: waits on our own process handle.
        unsafe { WaitForSingleObject(handle(&*self.process), ms) == WAIT_OBJECT_0 }
    }
}

fn handle(h: &impl AsRawHandle) -> HANDLE {
    HANDLE(h.as_raw_handle())
}

fn pipe() -> Result<(OwnedHandle, OwnedHandle), String> {
    let (mut r, mut w) = (HANDLE::default(), HANDLE::default());
    unsafe { CreatePipe(&mut r, &mut w, None, 0) }.map_err(|e| format!("CreatePipe: {e}"))?;
    unsafe { Ok((OwnedHandle::from_raw_handle(r.0), OwnedHandle::from_raw_handle(w.0))) }
}

fn create_process(spec: &PtySpec, hpc: *mut c_void) -> Result<(OwnedHandle, u32), String> {
    let mut size = 0usize;
    unsafe {
        let _ = InitializeProcThreadAttributeList(None, 1, None, &mut size);
    }
    let mut attrs = vec![0u8; size];
    let list = LPPROC_THREAD_ATTRIBUTE_LIST(attrs.as_mut_ptr() as *mut c_void);
    unsafe { InitializeProcThreadAttributeList(Some(list), 1, None, &mut size) }.map_err(|e| format!("InitializeProcThreadAttributeList: {e}"))?;
    let result = (|| {
        // The value is the HPCON itself, not a pointer to it.
        unsafe { UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, Some(hpc as *const c_void), size_of::<*mut c_void>(), None, None) }
            .map_err(|e| format!("UpdateProcThreadAttribute: {e}"))?;
        let mut si = STARTUPINFOEXW::default();
        si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        // No standard handles of ours: the child gets the pseudo console's.
        si.StartupInfo.dwFlags |= STARTF_USESTDHANDLES;
        si.lpAttributeList = list;
        let mut cmdline = wide(OsStr::new(&command_line(&spec.program, &spec.args)));
        let env = environment_block(&spec.env);
        let cwd = wide(spec.cwd.as_os_str());
        let mut pi = PROCESS_INFORMATION::default();
        unsafe {
            CreateProcessW(
                PCWSTR::null(),
                Some(PWSTR(cmdline.as_mut_ptr())),
                None,
                None,
                false, // never inherit our handles
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                Some(env.as_ptr() as *const c_void),
                PCWSTR(cwd.as_ptr()),
                &si.StartupInfo,
                &mut pi,
            )
        }
        .map_err(|e| format!("{}: {e}", spec.program))?;
        unsafe {
            let _ = CloseHandle(pi.hThread);
            Ok((OwnedHandle::from_raw_handle(pi.hProcess.0), pi.dwProcessId))
        }
    })();
    unsafe { DeleteProcThreadAttributeList(list) };
    result
}

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(Some(0)).collect()
}

/// One argument quoted the way CommandLineToArgvW reads it back.
pub fn quote_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '"']) {
        return arg.to_string();
    }
    let mut s = String::from('"');
    let mut backslashes = 0;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                s.push_str(&"\\".repeat(backslashes * 2 + 1));
                s.push('"');
                backslashes = 0;
            }
            _ => {
                s.push_str(&"\\".repeat(backslashes));
                backslashes = 0;
                s.push(c);
            }
        }
    }
    s.push_str(&"\\".repeat(backslashes * 2));
    s.push('"');
    s
}

fn command_line(program: &str, args: &[String]) -> String {
    std::iter::once(quote_arg(program)).chain(args.iter().map(|a| quote_arg(a))).collect::<Vec<_>>().join(" ")
}

/// This process's environment with `extra` laid over it (names compare case-insensitively), sorted,
/// as CreateProcessW's Unicode block.
fn environment_block(extra: &[(String, String)]) -> Vec<u16> {
    let mut vars: Vec<(String, String)> = std::env::vars_os().map(|(k, v)| (k.to_string_lossy().into_owned(), v.to_string_lossy().into_owned())).collect();
    for (k, v) in extra {
        vars.retain(|(n, _)| !n.eq_ignore_ascii_case(k));
        vars.push((k.clone(), v.clone()));
    }
    vars.sort_by_key(|(k, _)| k.to_uppercase());
    let mut block: Vec<u16> = Vec::new();
    for (k, v) in vars {
        block.extend(OsStr::new(&format!("{k}={v}")).encode_wide());
        block.push(0);
    }
    block.push(0);
    block
}

/// Decodes a byte stream as UTF-8, keeping an incomplete character for the next chunk.
#[derive(Default)]
pub struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(s) => {
                    out.push_str(s);
                    self.pending.clear();
                    return out;
                }
                Err(e) => {
                    let good = e.valid_up_to();
                    out.push_str(std::str::from_utf8(&self.pending[..good]).unwrap());
                    match e.error_len() {
                        // An incomplete character at the end: wait for the rest.
                        None => {
                            self.pending.drain(..good);
                            return out;
                        }
                        Some(n) => {
                            out.push('\u{FFFD}');
                            self.pending.drain(..good + n);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Utf8Stream, quote_arg};

    #[test]
    fn keeps_a_character_split_across_chunks() {
        let bytes = "aü😀b".as_bytes();
        for split in 0..=bytes.len() {
            let mut s = Utf8Stream::default();
            let text = s.push(&bytes[..split]) + &s.push(&bytes[split..]);
            assert_eq!(text, "aü😀b", "split at {split}");
        }
    }

    #[test]
    fn replaces_invalid_bytes() {
        let mut s = Utf8Stream::default();
        assert_eq!(s.push(&[b'a', 0xFF, b'b']), "a\u{FFFD}b");
    }

    #[test]
    fn quotes_arguments_like_command_line_to_argv() {
        assert_eq!(quote_arg("-NoLogo"), "-NoLogo");
        assert_eq!(quote_arg(""), "\"\"");
        assert_eq!(quote_arg(r". 'C:\Program Files\x\init.ps1'"), r#"". 'C:\Program Files\x\init.ps1'""#);
        assert_eq!(quote_arg(r#"a "b""#), r#""a \"b\"""#);
        assert_eq!(quote_arg(r"C:\dir with space\"), r#""C:\dir with space\\""#);
    }
}
