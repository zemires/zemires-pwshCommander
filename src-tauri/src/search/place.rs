// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! What a folder may be indexed as. The first kind that applies counts: a cloud folder (names only, nothing may be
//! downloaded), a network share or a drive root (ask, it may take long), a git work tree (no question), any other
//! folder (ask).
use std::os::windows::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf, Prefix};

use serde::Serialize;
use windows::Win32::Storage::FileSystem::{GetDriveTypeW, GetVolumeInformationW};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::core::{PCWSTR, s, w};

const DRIVE_FIXED: u32 = 3;
const DRIVE_REMOTE: u32 = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Cloud,
    Network,
    Drive,
    Git,
    Folder,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Place {
    /// What is indexed: the git work tree's root, else the folder itself.
    pub root: String,
    pub kind: Kind,
    /// The root is a git work tree (a repository on a share or in a cloud folder has another kind).
    pub git: bool,
}

/// The folder at `path`, or the work tree it is in.
pub fn place(path: &str) -> Result<Place, String> {
    let folder = folder(path)?;
    let tree = work_tree(&folder);
    // A work tree that starts above the cloud folder is not the cloud folder's.
    let cloud = is_cloud(&folder);
    let tree = tree.filter(|t| !cloud || is_cloud(t));
    let git = tree.is_some();
    let root = tree.unwrap_or(folder);
    let kind = classify(cloud, is_network(&root), root.parent().is_none(), git);
    Ok(Place { root: root.display().to_string(), kind, git })
}

/// An existing folder with a full path. "C:" alone would be the drive's current folder.
pub fn folder(path: &str) -> Result<PathBuf, String> {
    let p = if path.len() == 2 && path.ends_with(':') { PathBuf::from(format!("{path}\\")) } else { PathBuf::from(path) };
    if !p.is_absolute() || !p.is_dir() {
        return Err("Not a folder on disk".into());
    }
    Ok(p)
}

fn classify(cloud: bool, network: bool, drive_root: bool, git: bool) -> Kind {
    match () {
        _ if cloud => Kind::Cloud,
        _ if network => Kind::Network,
        _ if drive_root => Kind::Drive,
        _ if git => Kind::Git,
        _ => Kind::Folder,
    }
}

/// The nearest folder with a `.git`: a folder, or a file in linked work trees and submodules.
pub(super) fn work_tree(folder: &Path) -> Option<PathBuf> {
    folder.ancestors().find(|a| a.join(".git").exists()).map(Path::to_path_buf)
}

fn wide(p: &Path) -> Vec<u16> {
    p.as_os_str().encode_wide().chain([0]).collect()
}

/// `C:\` of a path on a drive; None for a share.
fn drive_of(p: &Path) -> Option<PathBuf> {
    match p.components().next()? {
        Component::Prefix(x) => match x.kind() {
            Prefix::Disk(d) | Prefix::VerbatimDisk(d) => Some(PathBuf::from(format!("{}:\\", d as char))),
            _ => None,
        },
        _ => None,
    }
}

fn drive_type(drive: &Path) -> u32 {
    let d = wide(drive);
    // SAFETY: a null-terminated string that outlives the call.
    unsafe { GetDriveTypeW(PCWSTR(d.as_ptr())) }
}

/// A share, or a drive letter mapped to one.
fn is_network(p: &Path) -> bool {
    drive_of(p).is_none_or(|d| drive_type(&d) == DRIVE_REMOTE)
}

/// In a folder whose files may be online only: a Cloud Files sync root (OneDrive, Dropbox, iCloud…) or Google Drive's
/// own drive, which has none. A folder that only mirrors a cloud's files on disk is an ordinary one.
pub fn is_cloud(p: &Path) -> bool {
    in_sync_root(p) || drive_of(p).is_some_and(|d| drive_type(&d) == DRIVE_FIXED && volume_label(&d).eq_ignore_ascii_case("Google Drive"))
}

fn volume_label(drive: &Path) -> String {
    let d = wide(drive);
    let mut name = [0u16; 261];
    // SAFETY: a null-terminated string and a buffer whose length the call gets.
    let ok = unsafe { GetVolumeInformationW(PCWSTR(d.as_ptr()), Some(&mut name), None, None, None, None) };
    if ok.is_err() {
        return String::new();
    }
    let end = name.iter().position(|c| *c == 0).unwrap_or(name.len());
    String::from_utf16_lossy(&name[..end])
}

/// CfGetSyncRootInfoByPath, loaded at run time: the app also starts on a Windows without cldapi.dll.
fn in_sync_root(p: &Path) -> bool {
    type GetInfo = unsafe extern "system" fn(PCWSTR, i32, *mut u8, u32, *mut u32) -> i32;
    const CF_SYNC_ROOT_INFO_BASIC: i32 = 0;
    let path = wide(p);
    // SAFETY: the function's documented signature; the buffer holds CF_SYNC_ROOT_BASIC_INFO, one 64-bit id.
    unsafe {
        let Ok(dll) = LoadLibraryW(w!("cldapi.dll")) else { return false };
        let Some(f) = GetProcAddress(dll, s!("CfGetSyncRootInfoByPath")) else { return false };
        let f: GetInfo = std::mem::transmute(f);
        let mut id = 0u64;
        let mut got = 0u32;
        f(PCWSTR(path.as_ptr()), CF_SYNC_ROOT_INFO_BASIC, (&raw mut id).cast(), 8, &mut got) >= 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_kind_that_applies_counts() {
        // A repository in OneDrive, on a share, at a drive's root.
        assert_eq!(classify(true, false, false, true), Kind::Cloud);
        assert_eq!(classify(false, true, false, true), Kind::Network);
        assert_eq!(classify(false, true, true, false), Kind::Network);
        assert_eq!(classify(false, false, true, true), Kind::Drive);
        assert_eq!(classify(false, false, false, true), Kind::Git);
        assert_eq!(classify(false, false, false, false), Kind::Folder);
    }

    #[test]
    fn a_folder_in_a_work_tree_gives_its_root() {
        let t = tempdir("place");
        std::fs::create_dir_all(t.join("repo/.git")).unwrap();
        std::fs::create_dir_all(t.join("repo/src/a")).unwrap();
        std::fs::create_dir_all(t.join("linked/b")).unwrap();
        std::fs::write(t.join("linked/.git"), "gitdir: elsewhere").unwrap();
        assert_eq!(work_tree(&t.join("repo/src/a")), Some(t.join("repo")));
        assert_eq!(work_tree(&t.join("linked/b")), Some(t.join("linked")));
        let p = place(&t.join("repo/src/a").display().to_string()).unwrap();
        assert_eq!((p.git, p.kind), (true, Kind::Git));
        let _ = std::fs::remove_dir_all(&t);
    }

    #[test]
    fn drives_and_shares() {
        assert_eq!(drive_of(Path::new(r"C:\x\y")), Some(PathBuf::from(r"C:\")));
        assert_eq!(drive_of(Path::new(r"\\server\share\x")), None);
        assert!(is_network(Path::new(r"\\server\share\x")));
        assert!(!is_network(&std::env::temp_dir()));
        assert!(!is_cloud(Path::new(r"C:\")));
        assert_eq!(folder("C:").unwrap(), PathBuf::from(r"C:\"));
        assert_eq!(place("C:").unwrap().kind, Kind::Drive);
    }

    #[test]
    fn only_existing_folders_with_a_full_path() {
        assert!(place("src").is_err());
        assert!(place(r"HKCU:\Software").is_err());
        assert!(place(&std::env::current_exe().unwrap().display().to_string()).is_err());
    }

    pub fn tempdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pwshcmd-search-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
}
