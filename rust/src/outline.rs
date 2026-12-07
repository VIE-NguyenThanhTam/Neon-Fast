use std::fs;
use std::path::Path;
use std::thread;

fn extract_symbols(path: &Path) -> Result<(usize, Vec<String>), String> {
    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let lines: Vec<&str> = content.lines().collect();
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut out = Vec::new();

    for (idx, raw) in lines.iter().enumerate() {
        let line_no = idx + 1;
        let t = raw.trim();
        if t.is_empty() || t.starts_with("//") || t.starts_with("/*") || t.starts_with('*') {
            continue;
        }
        let tag: Option<String> = match ext.as_str() {
            "rs" => {
                let s = t.strip_prefix("pub(crate) ").or_else(|| t.strip_prefix("pub ")).unwrap_or(t);
                if s.starts_with("fn ") || s.starts_with("async fn ") {
                    Some(format!("L{} [fn] {}", line_no, s.split('{').next().unwrap_or(s).trim()))
                } else if s.starts_with("struct ") || s.starts_with("enum ") || s.starts_with("trait ") || s.starts_with("impl ") {
                    Some(format!("L{} [type] {}", line_no, s.split('{').next().unwrap_or(s).trim()))
                } else {
                    None
                }
            }
            "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" => {
                let s = t.strip_prefix("export default ").or_else(|| t.strip_prefix("export ")).unwrap_or(t);
                if s.starts_with("async function ")
                    || s.starts_with("function ")
                    || s.starts_with("class ")
                    || s.starts_with("interface ")
                    || s.starts_with("type ")
                {
                    Some(format!("L{} {}", line_no, s.split('{').next().unwrap_or(s).trim()))
                } else {
                    None
                }
            }
            "py" => {
                if t.starts_with("def ") || t.starts_with("async def ") || t.starts_with("class ") {
                    Some(format!("L{} {}", line_no, t.trim_end_matches(':')))
                } else {
                    None
                }
            }
            "go" => {
                if t.starts_with("func ") || t.starts_with("type ") {
                    Some(format!("L{} {}", line_no, t.split('{').next().unwrap_or(t).trim()))
                } else {
                    None
                }
            }
            "md" | "mdx" => {
                if t.starts_with('#') {
                    Some(format!("L{} {}", line_no, t))
                } else {
                    None
                }
            }
            _ => None,
        };
        if let Some(sym) = tag {
            out.push(sym);
        }
    }

    Ok((lines.len(), out))
}

pub fn run_outline_cli(args: &[String]) -> i32 {
    let mut max_chars = 8500usize;
    let mut paths: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--max-chars" {
            i += 1;
            if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                max_chars = v.clamp(500, 32000);
            }
        } else if a == "-h" || a == "--help" {
            println!("Usage: neon-fast-rs outline [--max-chars N] <paths...>");
            return 0;
        } else if !a.starts_with('-') {
            paths.push(a.to_string());
        }
        i += 1;
    }

    if paths.is_empty() {
        eprintln!("Error: provide at least one path");
        return 1;
    }

    let results: Vec<(String, Result<(usize, Vec<String>), String>)> = thread::scope(|s| {
        let handles: Vec<_> = paths
            .iter()
            .map(|p| {
                let p_ref = p.as_str();
                s.spawn(move || (p_ref.to_string(), extract_symbols(Path::new(p_ref))))
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });

    let mut out = String::new();
    for (p, res) in results {
        match res {
            Ok((total_lines, syms)) => {
                out.push_str(&format!("## Outline: {} ({} lines)\n", p, total_lines));
                for sym in syms.iter().take(120) {
                    out.push_str(sym);
                    out.push('\n');
                }
            }
            Err(e) => {
                out.push_str(&format!("## Outline: {} (error: {})\n", p, e));
            }
        }
        if out.len() >= max_chars {
            out.truncate(max_chars);
            break;
        }
    }
    print!("{}", out);
    0
}
