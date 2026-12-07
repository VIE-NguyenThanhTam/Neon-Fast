use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, SystemTime};

use crate::json::{self, Value};
use crate::stdin_json::{emit_empty_and_exit, emit_system_message_and_exit, read_stdin_json_object};

pub const MAX_SNAPSHOT_BYTES: usize = 1150;
const RULE_WARN_BYTES: u64 = 18_000;
const HANDOFF_MAX_AGE_SECS: u64 = 14 * 24 * 60 * 60;

const ALWAYS_SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".svelte-kit",
    "__pycache__",
    ".venv",
    "venv",
    ".pytest_cache",
    ".mypy_cache",
    ".turbo",
    ".cache",
    "coverage",
    ".tmp",
    ".idea",
    ".vscode",
];

fn home_dir() -> Option<PathBuf> {
    if let Ok(h) = std::env::var("HOME") {
        let t = h.trim();
        if !t.is_empty() {
            return Some(PathBuf::from(t));
        }
    }
    if let Ok(h) = std::env::var("USERPROFILE") {
        let t = h.trim();
        if !t.is_empty() {
            return Some(PathBuf::from(t));
        }
    }
    None
}

fn is_home_or_system_root(dir: &Path) -> bool {
    let canon = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    if canon.parent().is_none() {
        return true;
    }
    if let Some(h) = home_dir() {
        let ch = fs::canonicalize(&h).unwrap_or(h);
        if canon == ch {
            return true;
        }
    }
    let s = canon.to_string_lossy();
    matches!(
        s.as_ref(),
        "/" | "/Users" | "/home" | "/root" | "/tmp" | "/private/tmp" | "/var" | "/etc"
    )
}

fn is_installed_plugin_path(p: &Path) -> bool {
    let s = p.to_string_lossy().replace('\\', "/").to_lowercase();
    s.contains("/.gemini/config/plugins/")
        || s.contains("/.gemini/antigravity") && s.contains("/plugins/")
        || s.contains("/.agents/plugins/")
}

fn is_plugin_install_dir(candidate: &Path) -> bool {
    if is_installed_plugin_path(candidate) {
        return true;
    }
    let canon_cand = fs::canonicalize(candidate).unwrap_or_else(|_| candidate.to_path_buf());
    for var in ["PLUGIN_ROOT", "AGY_PLUGIN_ROOT"] {
        if let Ok(root) = std::env::var(var) {
            let trimmed = root.trim();
            if !trimmed.is_empty() {
                let rp = PathBuf::from(trimmed);
                let canon_root = fs::canonicalize(&rp).unwrap_or(rp);
                if canon_cand.starts_with(&canon_root) {
                    let is_dev = canon_root.join("src").join("mcp-server.ts").is_file();
                    if !is_dev || candidate.starts_with(trimmed) || is_installed_plugin_path(candidate)
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn expand_tilde(raw: &str) -> PathBuf {
    if raw == "~" {
        return home_dir().unwrap_or_else(|| PathBuf::from(raw));
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        if let Some(h) = home_dir() {
            return h.join(rest);
        }
    }
    PathBuf::from(raw)
}

fn resolve_workspace_dir(payload: &Value) -> Option<PathBuf> {
    let mut candidates: Vec<String> = Vec::new();
    for key in [
        "workspacePaths",
        "workspace_paths",
        "workspaceRoots",
        "workspace_roots",
    ] {
        if let Some(arr) = payload.get(key).and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    let t = s.trim();
                    if !t.is_empty() {
                        candidates.push(t.to_string());
                    }
                }
            }
        }
    }
    if let Some(cwd) = payload.get_str("cwd") {
        let t = cwd.trim();
        if !t.is_empty() {
            candidates.push(t.to_string());
        }
    }

    for raw in candidates {
        let p = expand_tilde(&raw);
        if !p.is_absolute() || !p.is_dir() {
            continue;
        }
        if is_home_or_system_root(&p) || is_plugin_install_dir(&p) {
            continue;
        }
        return Some(p);
    }
    None
}

fn read_git_head_branch(ws: &Path) -> Option<String> {
    let mut cur = Some(ws);
    let mut depth = 0;
    while let Some(dir) = cur {
        let git_entry = dir.join(".git");
        if git_entry.is_dir() {
            if let Ok(head) = fs::read_to_string(git_entry.join("HEAD")) {
                let h = head.trim();
                if let Some(r) = h.strip_prefix("ref: refs/heads/") {
                    return Some(r.to_string());
                }
                if let Some(r) = h.strip_prefix("ref: ") {
                    return Some(r.to_string());
                }
                if h.len() >= 7 {
                    return Some(format!("detached@{}", &h[..7]));
                }
            }
            return None;
        } else if git_entry.is_file() {
            if let Ok(content) = fs::read_to_string(&git_entry) {
                if let Some(gitdir) = content.trim().strip_prefix("gitdir:") {
                    let gd = gitdir.trim();
                    let head_path = Path::new(gd).join("HEAD");
                    if let Ok(head) = fs::read_to_string(head_path) {
                        let h = head.trim();
                        if let Some(r) = h.strip_prefix("ref: refs/heads/") {
                            return Some(r.to_string());
                        }
                        if h.len() >= 7 {
                            return Some(format!("detached@{}", &h[..7]));
                        }
                    }
                }
            }
            return None;
        }
        depth += 1;
        if depth >= 6 {
            break;
        }
        cur = dir.parent();
    }
    None
}

fn run_git_bounded(ws: &Path, args: &[&str], timeout_ms: u64) -> Option<String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(ws);
    for a in args {
        cmd.arg(a);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.env("GIT_OPTIONAL_LOCKS", "0");
    cmd.stdout(Stdio::piped()).stderr(Stdio::null()).stdin(Stdio::null());
    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        use std::io::Read;
        let mut s = String::new();
        let mut r = stdout;
        let _ = r.read_to_string(&mut s);
        let _ = tx.send(s);
    });
    match rx.recv_timeout(Duration::from_millis(timeout_ms)) {
        Ok(out) => {
            let _ = child.wait();
            Some(out)
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            None
        }
    }
}

fn collect_git_summary(ws: &Path) -> Option<String> {
    let branch = read_git_head_branch(ws)?;
    let (status_out, log_out) = thread::scope(|s| {
        let h1 = s.spawn(|| run_git_bounded(ws, &["status", "--porcelain", "-unormal"], 550));
        let h2 = s.spawn(|| run_git_bounded(ws, &["log", "-n", "3", "--oneline"], 550));
        (h1.join().ok().flatten(), h2.join().ok().flatten())
    });

    let mut parts = vec![format!("Git: `{}`", branch)];
    if let Some(st) = status_out {
        let changed: Vec<&str> = st
            .lines()
            .filter(|l| !l.trim().is_empty())
            .collect();
        if changed.is_empty() {
            parts.push("clean".to_string());
        } else {
            let preview: Vec<String> = changed
                .iter()
                .take(6)
                .map(|l| l.trim().to_string())
                .collect();
            let extra = if changed.len() > 6 {
                format!(" (+{})", changed.len() - 6)
            } else {
                String::new()
            };
            parts.push(format!("dirty({}): {}{}", changed.len(), preview.join(", "), extra));
        }
    }

    let mut lines = vec![parts.join(" | ")];
    if let Some(lg) = log_out {
        let commits: Vec<String> = lg
            .lines()
            .filter(|l| !l.trim().is_empty())
            .take(3)
            .map(|l| {
                let trimmed = l.trim();
                if trimmed.len() > 72 {
                    format!("{}...", &trimmed[..69])
                } else {
                    trimmed.to_string()
                }
            })
            .collect();
        if !commits.is_empty() {
            lines.push(format!("Commits: {}", commits.join(" ; ")));
        }
    }
    Some(lines.join("\n"))
}

fn collect_manifest_summary(ws: &Path) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    let pkg_path = ws.join("package.json");
    if pkg_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&pkg_path) {
            if let Ok(val) = json::parse(&raw) {
                let name = val.get_str("name").unwrap_or("pkg");
                let mut scripts = Vec::new();
                if let Some(Value::Object(sc)) = val.get("scripts") {
                    for (k, _) in sc.iter().take(12) {
                        scripts.push(k.as_str());
                    }
                }
                if scripts.is_empty() {
                    parts.push(format!("package.json({})", name));
                } else {
                    parts.push(format!("package.json({}): scripts=[{}]", name, scripts.join(", ")));
                }
            }
        }
    }
    if ws.join("Cargo.toml").is_file() {
        parts.push("Cargo.toml".to_string());
    }
    if ws.join("pyproject.toml").is_file() {
        parts.push("pyproject.toml".to_string());
    }
    if ws.join("go.mod").is_file() {
        parts.push("go.mod".to_string());
    }
    if ws.join("Makefile").is_file() {
        parts.push("Makefile".to_string());
    }
    if parts.is_empty() {
        None
    } else {
        Some(format!("Project: {}", parts.join(" | ")))
    }
}

fn collect_layout_summary(ws: &Path) -> Option<String> {
    let rd = fs::read_dir(ws).ok()?;
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".DS_Store" || ALWAYS_SKIP_DIRS.contains(&name.as_str()) {
            continue;
        }
        let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
        if is_dir {
            dirs.push(name);
        } else {
            files.push(name);
        }
    }
    dirs.sort();
    files.sort();

    let mut items = Vec::new();
    for d in dirs.iter().take(10) {
        let mut children = Vec::new();
        if let Ok(sub) = fs::read_dir(ws.join(d)) {
            for e in sub.flatten() {
                let n = e.file_name().to_string_lossy().to_string();
                if n == ".DS_Store" || ALWAYS_SKIP_DIRS.contains(&n.as_str()) {
                    continue;
                }
                let suff = if e.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
                    "/"
                } else {
                    ""
                };
                children.push(format!("{}{}", n, suff));
            }
        }
        children.sort();
        if children.is_empty() {
            items.push(format!("{}/", d));
        } else {
            let shown: Vec<&str> = children.iter().take(5).map(|s| s.as_str()).collect();
            let extra = if children.len() > 5 {
                format!(", +{}", children.len() - 5)
            } else {
                String::new()
            };
            items.push(format!("{}/ ({}{})", d, shown.join(", "), extra));
        }
    }
    if dirs.len() > 10 {
        items.push(format!("+{} dirs", dirs.len() - 10));
    }
    for f in files.iter().take(10) {
        items.push(f.clone());
    }
    if files.len() > 10 {
        items.push(format!("+{} files", files.len() - 10));
    }
    if items.is_empty() {
        None
    } else {
        Some(format!("Layout: {}", items.join("; ")))
    }
}

fn detect_oversized_rules(ws: &Path) -> Option<String> {
    let mut candidates: Vec<(String, PathBuf)> = vec![
        ("AGENTS.md".to_string(), ws.join("AGENTS.md")),
        ("GEMINI.md".to_string(), ws.join("GEMINI.md")),
        ("CLAUDE.md".to_string(), ws.join("CLAUDE.md")),
    ];
    for rel_dir in [".agent/rules", ".agents/rules", ".gemini/rules"] {
        if let Ok(rd) = fs::read_dir(ws.join(rel_dir)) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.to_lowercase().ends_with(".md") {
                    candidates.push((format!("{}/{}", rel_dir, name), entry.path()));
                }
            }
        }
    }
    let mut biggest: Option<(String, u64)> = None;
    for (rel, path) in candidates {
        if let Ok(meta) = fs::metadata(&path) {
            if meta.is_file() && meta.len() > RULE_WARN_BYTES {
                if biggest.as_ref().map(|b| meta.len() > b.1).unwrap_or(true) {
                    biggest = Some((rel, meta.len()));
                }
            }
        }
    }
    biggest.map(|(rel, bytes)| {
        format!(
            "[neon-fast rule-limit] {} is {:.1}KB (>18KB; split/trim to protect Turn-1 prefix & 20K budget).",
            rel,
            bytes as f64 / 1024.0
        )
    })
}

fn detect_active_handoff(ws: &Path) -> Option<String> {
    let now = SystemTime::now();
    let mut best: Option<(String, SystemTime, u64)> = None;
    for rel in [".agents/handoff.md", ".gemini/handoff.md", "handoff.md", "HANDOFF.md"] {
        let p = ws.join(rel);
        let Ok(lmeta) = fs::symlink_metadata(&p) else {
            continue;
        };
        if lmeta.file_type().is_symlink() || !lmeta.is_file() || lmeta.len() == 0 || lmeta.len() > 512 * 1024 {
            continue;
        }
        let Ok(mtime) = lmeta.modified() else {
            continue;
        };
        let Ok(age) = now.duration_since(mtime) else {
            continue;
        };
        if age.as_secs() > HANDOFF_MAX_AGE_SECS {
            continue;
        }
        if best.as_ref().map(|b| mtime > b.1).unwrap_or(true) {
            best = Some((rel.to_string(), mtime, lmeta.len()));
        }
    }
    best.map(|(rel, _, bytes)| {
        format!(
            "[neon-fast handoff] Active handoff: {} ({:.1}KB) — read it first via read_file before exploring.",
            rel,
            bytes as f64 / 1024.0
        )
    })
}

pub fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    if max_bytes <= 16 {
        return String::new();
    }
    let suffix = "\n... [truncated]";
    let budget = max_bytes.saturating_sub(suffix.len());
    let mut end = budget.min(s.len());
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{}", &s[..end], suffix)
}

pub fn build_snapshot(ws: &Path, max_bytes: usize) -> String {
    let mut sections = vec![format!(
        "[neon-fast startup snapshot] Workspace: {}",
        ws.display()
    )];
    if let Some(g) = collect_git_summary(ws) {
        sections.push(g);
    }
    if let Some(m) = collect_manifest_summary(ws) {
        sections.push(m);
    }
    if let Some(l) = collect_layout_summary(ws) {
        sections.push(l);
    }
    let body = sections.join("\n");

    let mut trailing = Vec::new();
    if let Some(r) = detect_oversized_rules(ws) {
        trailing.push(r);
    }
    if let Some(h) = detect_active_handoff(ws) {
        trailing.push(h);
    }
    if trailing.is_empty() {
        return truncate_utf8_bytes(&body, max_bytes);
    }
    let suffix = trailing.join("\n");
    let combined = format!("{}\n{}", body, suffix);
    if combined.len() <= max_bytes {
        return combined;
    }
    let budget = max_bytes.saturating_sub(suffix.len() + 1);
    if budget >= 64 {
        format!("{}\n{}", truncate_utf8_bytes(&body, budget), suffix)
    } else {
        truncate_utf8_bytes(&combined, max_bytes)
    }
}

pub fn run_session_start() -> ! {
    let Some(payload) = read_stdin_json_object(1200) else {
        emit_empty_and_exit();
    };
    let Some(ws) = resolve_workspace_dir(&payload) else {
        emit_empty_and_exit();
    };
    let snapshot = build_snapshot(&ws, MAX_SNAPSHOT_BYTES);
    if snapshot.is_empty() {
        emit_empty_and_exit();
    }
    emit_system_message_and_exit(&snapshot);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn snapshot_respects_1150_byte_cap_and_detects_handoff() {
        let uniq = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("neon-fast-rs-snap-{}", uniq));
        fs::create_dir_all(dir.join(".agents")).unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{"name":"sample-app","scripts":{"build":"tsc","test":"node --test"}}"#,
        )
        .unwrap();
        fs::write(dir.join(".agents/handoff.md"), "# Handoff\nStep 1\n").unwrap();

        let snap = build_snapshot(&dir, MAX_SNAPSHOT_BYTES);
        assert!(snap.len() <= MAX_SNAPSHOT_BYTES, "len={}", snap.len());
        assert!(snap.contains("[neon-fast startup snapshot]"));
        assert!(snap.contains("sample-app"));
        assert!(snap.contains("[neon-fast handoff] Active handoff: .agents/handoff.md"));

        let _ = fs::remove_dir_all(&dir);
    }
}
