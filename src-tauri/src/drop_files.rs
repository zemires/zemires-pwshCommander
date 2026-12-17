// Virtual files dropped on a panel (Outlook attachments) that WebView2 gives no path: the page streams their
// bytes here in chunks, they are written to a temp folder of their own, and the page then types Copy-PcItem
// from there. The port of the Electron build's dropFiles.ts, with src/shared/drop.ts (safeFileName, uniqueName).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::State;
use tauri::ipc::{InvokeBody, Request};

/** Largest chunk the page sends per call (DROP_CHUNK in src/shared/drop.ts). */
pub const DROP_CHUNK: usize = 4 * 1024 * 1024;
/// Marks a file as downloaded from the Internet, as Explorer does for an Outlook attachment it saves.
const MOTW: &str = "[ZoneTransfer]\r\nZoneId=3\r\n";
/// Temp folders older than this are removed when the app starts.
const MAX_AGE: Duration = Duration::from_secs(24 * 3600);

/// A file name Windows accepts, from whatever the source app gave (safeFileName in src/shared/drop.ts).
pub fn safe_file_name(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| {
            if (c as u32) < 0x20 || c == '\u{7f}' || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let mut n = replaced.trim_end_matches(['.', ' ']).trim().to_string();
    if n.is_empty() || n.chars().all(|c| c == '.') {
        n = "attachment".into();
    }
    let stem = n.split('.').next().unwrap_or("").to_lowercase();
    let reserved = matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || ((stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.chars().count() == 4
            && stem
                .chars()
                .nth(3)
                .is_some_and(|c| c.is_ascii_digit() || "¹²³".contains(c)));
    if reserved {
        n = format!("_{n}");
    }
    let chars: Vec<char> = n.chars().collect();
    if chars.len() > 200 {
        let dot = n.rfind('.').map(|b| n[..b].chars().count());
        let ext: String = match dot {
            Some(d) if d > 0 && chars.len() - d <= 20 => chars[d..].iter().collect(),
            _ => String::new(),
        };
        let keep: String = chars[..200 - ext.chars().count()].iter().collect();
        n = keep.trim_end_matches(['.', ' ']).to_string() + &ext;
    }
    n
}

/// `name`, or `name (2).ext`, `name (3).ext`… whichever is not in `taken` (lower-case names).
pub fn unique_name(name: &str, taken: &HashSet<String>) -> String {
    if !taken.contains(&name.to_lowercase()) {
        return name.to_string();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(d) if d > 0 => (&name[..d], &name[d..]),
        _ => (name, ""),
    };
    (2..)
        .map(|i| format!("{stem} ({i}){ext}"))
        .find(|n| !taken.contains(&n.to_lowercase()))
        .unwrap()
}

struct Drop {
    dir: PathBuf,
    /// Index of the dropped file → its full path, once its first chunk arrived.
    files: HashMap<u32, PathBuf>,
    taken: HashSet<String>,
}

pub struct DropFiles {
    root: PathBuf,
    drops: Mutex<(u64, HashMap<u64, Drop>)>,
}

impl DropFiles {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            drops: Mutex::new((0, HashMap::new())),
        }
    }

    /// `%TEMP%\pwshCommander\drop`, as Electron's.
    pub fn from_env() -> Self {
        Self::new(std::env::temp_dir().join("pwshCommander").join("drop"))
    }

    /// Removes the temp folders of earlier runs that are older than a day (best effort).
    pub fn sweep(&self) {
        let Ok(entries) = fs::read_dir(&self.root) else {
            return;
        };
        for e in entries.flatten() {
            let old = e
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age > MAX_AGE);
            if old {
                let _ = fs::remove_dir_all(e.path());
            }
        }
    }

    /// A new temp folder for one drop; returns its id.
    pub fn start(&self) -> Result<u64, String> {
        let mut g = self.drops.lock().unwrap();
        g.0 += 1;
        let id = g.0;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let dir = self.root.join(format!("{}-{now}-{id}", std::process::id()));
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        g.1.insert(
            id,
            Drop {
                dir,
                files: HashMap::new(),
                taken: HashSet::new(),
            },
        );
        Ok(id)
    }

    /// Writes a chunk of file `index` of drop `id`: the first chunk creates the file (its name made safe and
    /// unique in the folder, with a Mark of the Web), later ones append. Returns the file's full path.
    pub fn write(&self, id: u64, index: u32, name: &str, data: &[u8]) -> Result<PathBuf, String> {
        let mut g = self.drops.lock().unwrap();
        let drop = g.1.get_mut(&id).ok_or("Unknown drop")?;
        let err = |e: std::io::Error| e.to_string();
        if let Some(path) = drop.files.get(&index) {
            fs::OpenOptions::new()
                .append(true)
                .open(path)
                .and_then(|mut f| f.write_all(data))
                .map_err(err)?;
            return Ok(path.clone());
        }
        let n = unique_name(&safe_file_name(name), &drop.taken);
        drop.taken.insert(n.to_lowercase());
        let path = drop.dir.join(&n);
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .and_then(|mut f| f.write_all(data))
            .map_err(err)?;
        // Not NTFS: no alternate data streams, no mark.
        let _ = fs::write(motw_path(&path), MOTW);
        drop.files.insert(index, path.clone());
        Ok(path)
    }

    /// Forgets a drop (its files stay until the next start's sweep: the typed copy may still be reading them).
    pub fn end(&self, id: u64) {
        self.drops.lock().unwrap().1.remove(&id);
    }
}

fn motw_path(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(":Zone.Identifier");
    PathBuf::from(s)
}

#[tauri::command]
pub fn drop_start(drops: State<'_, DropFiles>) -> Result<u64, String> {
    drops.start()
}

/// The chunk is the raw request body; id, index and the (URI-encoded) name come as headers.
#[tauri::command]
pub fn drop_write(drops: State<'_, DropFiles>, request: Request<'_>) -> Result<String, String> {
    let header = |k: &str| {
        request
            .headers()
            .get(k)
            .and_then(|v| v.to_str().ok())
            .ok_or(format!("Missing {k}"))
    };
    let id: u64 = header("x-drop-id")?.parse().map_err(|_| "Bad x-drop-id")?;
    let index: u32 = header("x-drop-index")?
        .parse()
        .ok()
        .filter(|i| *i <= 10_000)
        .ok_or("Bad x-drop-index")?;
    let name = urlencoding_decode(header("x-drop-name")?).ok_or("Bad x-drop-name")?;
    if name.is_empty() || name.chars().count() > 1000 {
        return Err("Expected a name of 1 to 1000 characters".into());
    }
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Expected the chunk as raw bytes".into());
    };
    if data.len() > DROP_CHUNK {
        return Err(format!("Expected at most {DROP_CHUNK} bytes"));
    }
    Ok(drops
        .write(id, index, &name, data)?
        .to_string_lossy()
        .into_owned())
}

#[tauri::command]
pub fn drop_end(drops: State<'_, DropFiles>, id: u64) {
    drops.end(id);
}

/// encodeURIComponent's inverse; None for bad escapes or bytes that are not UTF-8.
fn urlencoding_decode(s: &str) -> Option<String> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_names_as_electron() {
        assert_eq!(safe_file_name("Report Q4.pdf"), "Report Q4.pdf");
        assert_eq!(safe_file_name("Re: Meeting.msg"), "Re_ Meeting.msg");
        assert_eq!(safe_file_name("..\\..\\evil.exe"), ".._.._evil.exe");
        assert_eq!(safe_file_name("a/b<c>d|e?f*g\"h"), "a_b_c_d_e_f_g_h");
        assert_eq!(safe_file_name("tab\there\n"), "tab_here_");
        assert_eq!(safe_file_name("name. . "), "name");
        assert_eq!(safe_file_name(""), "attachment");
        assert_eq!(safe_file_name("..."), "attachment");
        assert_eq!(safe_file_name("CON"), "_CON");
        assert_eq!(safe_file_name("nul.txt"), "_nul.txt");
        assert_eq!(safe_file_name("COM1.log"), "_COM1.log");
        assert_eq!(safe_file_name("console.txt"), "console.txt");
        let n = safe_file_name(&format!("{}.docx", "x".repeat(300)));
        assert_eq!(n.chars().count(), 200);
        assert!(n.ends_with(".docx"));
    }

    #[test]
    fn unique_names() {
        let taken: HashSet<String> = ["a.txt", "a (2).txt", "readme"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(unique_name("b.txt", &taken), "b.txt");
        assert_eq!(unique_name("A.txt", &taken), "A (3).txt");
        assert_eq!(unique_name("README", &taken), "README (2)");
    }

    #[test]
    fn writes_chunks_with_a_mark_and_sweeps_old_folders() {
        let root = std::env::temp_dir().join(format!("pwshcmd-drop-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let drops = DropFiles::new(root.clone());
        let id = drops.start().unwrap();
        let p = drops.write(id, 0, "Re: a.txt", b"ab").unwrap();
        assert_eq!(drops.write(id, 0, "ignored", b"cd").unwrap(), p);
        let q = drops.write(id, 1, "re_ A.TXT", b"").unwrap();
        assert_eq!(p.file_name().unwrap(), "Re_ a.txt");
        assert_eq!(q.file_name().unwrap(), "re_ A (2).TXT");
        assert_eq!(fs::read(&p).unwrap(), b"abcd");
        assert_eq!(fs::read(&q).unwrap(), b"");
        assert_eq!(fs::read_to_string(motw_path(&p)).unwrap(), MOTW);
        drops.end(id);
        assert_eq!(drops.write(id, 2, "x", b"x").unwrap_err(), "Unknown drop");
        // A fresh folder stays.
        drops.sweep();
        assert!(p.exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn decodes_uri_components() {
        assert_eq!(
            urlencoding_decode("Re%3A%20%C3%BC.pdf").as_deref(),
            Some("Re: ü.pdf")
        );
        assert_eq!(urlencoding_decode("%ZZ"), None);
        assert_eq!(urlencoding_decode("%C3"), None);
        assert_eq!(urlencoding_decode("%"), None);
    }
}
