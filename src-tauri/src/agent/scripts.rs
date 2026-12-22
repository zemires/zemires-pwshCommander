// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The agent's script library (formerly src/main/agent/scripts.ts in the Electron build): scripts worth reusing, saved as <dir>\<name>.ps1
//! and listed in <dir>\scripts.md (name, description, full path), which the system prompt carries.
use std::path::{Path, PathBuf};

use crate::files::write_atomic;

const HEADER: &str = "# pwshCommander scripts\n<!-- Saved by the agent. Edit descriptions freely; one \"## Name\" section per script. -->\n";

/// src/shared/agent.ts validScriptName: a letter, then letters, digits, `_` or `-`, at most 64; no device name.
pub fn valid_script_name(name: &str) -> bool {
    let mut chars = name.chars();
    let first_ok = chars.next().is_some_and(|c| c.is_ascii_alphabetic());
    let rest_ok = name.chars().count() <= 64
        && name
            .chars()
            .skip(1)
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    let l = name.to_ascii_lowercase();
    let device = |p: &str| {
        l.strip_prefix(p)
            .is_some_and(|d| d.len() == 1 && d.as_bytes()[0].is_ascii_digit())
    };
    let reserved =
        matches!(l.as_str(), "con" | "prn" | "aux" | "nul") || device("com") || device("lpt");
    first_ok && rest_ok && !reserved
}

/// The configured folder, else `scripts` next to config.json.
pub fn scripts_dir(configured: &str, app_dir: &Path) -> PathBuf {
    let c = configured.trim();
    if c.is_empty() {
        app_dir.join("scripts")
    } else {
        PathBuf::from(c)
    }
}

/// Today as YYYY-MM-DD in UTC (as `new Date().toISOString().slice(0, 10)`).
pub fn utc_date(unix_secs: u64) -> String {
    // Howard Hinnant's civil_from_days.
    let z = (unix_secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

fn lf(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\r', "\n")
}

/// scripts.md with the section of `name` replaced (case-insensitive), or appended.
pub fn upsert_index(md: &str, name: &str, section: &str) -> String {
    let lines: Vec<&str> = md.split_inclusive('\n').collect();
    let heading = format!("## {name}");
    let is_start = |l: &str| {
        l.ends_with('\n')
            && l.trim_end_matches('\n')
                .trim_end_matches([' ', '\t'])
                .eq_ignore_ascii_case(&heading)
    };
    let out = match lines.iter().position(|l| is_start(l)) {
        Some(i) => {
            let end = lines
                .iter()
                .skip(i + 1)
                .position(|l| l.starts_with("## "))
                .map_or(lines.len(), |j| i + 1 + j);
            format!(
                "{}{section}\n{}",
                lines[..i].concat(),
                lines[end..].concat()
            )
        }
        None => format!("{}\n\n{section}", md.trim_end_matches('\n')),
    };
    format!("{}\n", out.trim_end_matches('\n'))
}

pub struct ScriptLibrary {
    pub dir: PathBuf,
}

impl ScriptLibrary {
    pub fn index_path(&self) -> PathBuf {
        self.dir.join("scripts.md")
    }

    pub fn path_of(&self, name: &str) -> PathBuf {
        self.dir.join(format!("{name}.ps1"))
    }

    /// The script's text (without the BOM), or None.
    pub fn read(&self, name: &str) -> Option<String> {
        if !valid_script_name(name) {
            return None;
        }
        let t = std::fs::read_to_string(self.path_of(name)).ok()?;
        Some(t.strip_prefix('\u{feff}').unwrap_or(&t).to_string())
    }

    /// Writes the script (UTF-8 with BOM, CRLF, so Windows PowerShell reads it too) and its scripts.md entry.
    pub fn save(
        &self,
        name: &str,
        description: &str,
        script: &str,
        today: &str,
    ) -> Result<PathBuf, String> {
        if !valid_script_name(name) {
            return Err(format!(
                "Not a valid script name: \"{name}\" (use Verb-Noun: letters, digits, - and _)"
            ));
        }
        if script.trim().is_empty() {
            return Err("The script is empty".into());
        }
        let path = self.path_of(name);
        let body = format!("{}\n", lf(script).trim_end_matches('\n')).replace('\n', "\r\n");
        write_atomic(&path, &format!("\u{feff}{body}")).map_err(|e| e.to_string())?;
        let desc = lf(description).trim().to_string();
        let desc = if desc.is_empty() {
            "(no description)".to_string()
        } else {
            desc
        };
        let section = format!(
            "## {name}\n{desc}\nPath: `{}` · saved {today}\n",
            path.display()
        );
        let md = std::fs::read_to_string(self.index_path())
            .map(|t| lf(&t))
            .unwrap_or_else(|_| HEADER.to_string());
        write_atomic(&self.index_path(), &upsert_index(&md, name, &section))
            .map_err(|e| e.to_string())?;
        Ok(path)
    }

    /// scripts.md for the system prompt ("" when none), cut at `max` characters with a note.
    pub fn index(&self, max: usize) -> String {
        let Ok(text) = std::fs::read_to_string(self.index_path()) else {
            return String::new();
        };
        let text = lf(&text);
        if text.chars().count() <= max {
            return text;
        }
        let cut: String = text.chars().take(max).collect();
        format!(
            "{cut}\n\n… scripts.md is longer: read the rest with read_file at {}",
            self.index_path().display()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lib(name: &str) -> ScriptLibrary {
        let d = std::env::temp_dir().join(format!("pwshcmd-scripts-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        ScriptLibrary { dir: d }
    }

    #[test]
    fn names() {
        for ok in [
            "Get-Big",
            "a",
            "Copy_Logs-2",
            &format!("A{}", "b".repeat(63)),
        ] {
            assert!(valid_script_name(ok), "{ok}");
        }
        for bad in [
            "",
            "1abc",
            "-x",
            "a b",
            "a.ps1",
            "con",
            "LPT1",
            "com9",
            &format!("A{}", "b".repeat(64)),
            "Ä",
        ] {
            assert!(!valid_script_name(bad), "{bad}");
        }
        assert!(valid_script_name("Console") && valid_script_name("com10"));
    }

    #[test]
    fn dates() {
        assert_eq!(utc_date(0), "1970-01-01");
        assert_eq!(utc_date(951_782_400), "2000-02-29");
        assert_eq!(utc_date(1_797_379_200), "2026-12-16");
        assert_eq!(utc_date(1_797_379_199), "2026-12-15");
    }

    #[test]
    fn saves_with_bom_and_crlf_and_replaces_its_section() {
        let l = lib("save");
        let p = l
            .save(
                "Get-Big",
                "Lists big files.",
                "gci -r\n| ? Length -gt 1GB\n\n",
                "2026-12-16",
            )
            .unwrap();
        let bytes = std::fs::read(&p).unwrap();
        assert_eq!(bytes, "\u{feff}gci -r\r\n| ? Length -gt 1GB\r\n".as_bytes());
        assert_eq!(
            l.read("Get-Big").as_deref(),
            Some("gci -r\r\n| ? Length -gt 1GB\r\n")
        );
        l.save("Other-One", "", "x", "2026-12-16").unwrap();
        // The user's own edits elsewhere stay; saving a name again replaces only its section.
        let edited = std::fs::read_to_string(l.index_path())
            .unwrap()
            .replace("(no description)", "Mine.");
        std::fs::write(l.index_path(), edited).unwrap();
        l.save("get-big", "Big files, v2.", "gci", "2026-12-17")
            .unwrap();
        let md = std::fs::read_to_string(l.index_path()).unwrap();
        assert!(md.starts_with("# pwshCommander scripts\n"));
        assert!(!md.contains("Lists big files."));
        assert!(
            md.contains("## get-big\nBig files, v2.\nPath: `") && md.contains("saved 2026-12-17\n")
        );
        assert!(md.contains("## Other-One\nMine.\n"));
        assert!(md.find("## get-big").unwrap() < md.find("## Other-One").unwrap());
        assert!(md.ends_with("2026-12-16\n"));
        assert_eq!(l.index(10_000), md);
        assert!(l.index(20).contains("… scripts.md is longer"));
        assert!(l.save("bad name", "", "x", "d").is_err());
        assert_eq!(
            l.save("Empty-One", "", "  \n", "d").unwrap_err(),
            "The script is empty"
        );
        assert_eq!(l.read("Missing-One"), None);
    }

    #[test]
    fn upsert_matches_the_typescript_regex() {
        let md = "# h\n\n## A\nx\n\n## B\ny\n";
        assert_eq!(
            upsert_index(md, "a", "## a\nnew\n"),
            "# h\n\n## a\nnew\n\n## B\ny\n"
        );
        assert_eq!(
            upsert_index(md, "B", "## B\nz\n"),
            "# h\n\n## A\nx\n\n## B\nz\n"
        );
        assert_eq!(
            upsert_index(md, "C", "## C\nc\n"),
            "# h\n\n## A\nx\n\n## B\ny\n\n## C\nc\n"
        );
        // "## AB" is another script.
        assert_eq!(
            upsert_index("## AB\nq\n", "A", "## A\nn\n"),
            "## AB\nq\n\n## A\nn\n"
        );
    }
}
