use std::io::Read;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use crate::json::{self, Value};

const MAX_STDIN_BYTES: usize = 256 * 1024;

fn ends_with_close_brace(buf: &[u8]) -> bool {
    for &b in buf.iter().rev() {
        match b {
            b' ' | b'\t' | b'\n' | b'\r' => continue,
            b'}' => return true,
            _ => return false,
        }
    }
    false
}

fn try_parse_json_object(buf: &[u8]) -> Option<Value> {
    let text = std::str::from_utf8(buf).ok()?.trim();
    if !text.starts_with('{') || !text.ends_with('}') {
        return None;
    }
    let val = json::parse(text).ok()?;
    if val.is_object() {
        Some(val)
    } else {
        None
    }
}

/// Reads a single JSON object from stdin, returning immediately once a valid
/// JSON object arrives even if the host leaves the stdin pipe open without EOF.
pub fn read_stdin_json_object(timeout_ms: u64) -> Option<Value> {
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let mut chunk = [0u8; 4096];
        let mut total = 0usize;
        while total < MAX_STDIN_BYTES {
            match stdin.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let take = n.min(MAX_STDIN_BYTES - total);
                    total += take;
                    if tx.send(chunk[..take].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut buf = Vec::with_capacity(2048);

    loop {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let rem = deadline.saturating_duration_since(now);
        match rx.recv_timeout(rem) {
            Ok(chunk) => {
                let remaining = MAX_STDIN_BYTES.saturating_sub(buf.len());
                if remaining == 0 {
                    break;
                }
                let take = chunk.len().min(remaining);
                buf.extend_from_slice(&chunk[..take]);
                if ends_with_close_brace(&chunk[..take]) {
                    if let Some(obj) = try_parse_json_object(&buf) {
                        return Some(obj);
                    }
                }
                if buf.len() >= MAX_STDIN_BYTES {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => break,
        }
    }

    try_parse_json_object(&buf)
}

pub fn emit_system_message_and_exit(msg: &str) -> ! {
    let payload = Value::Object(vec![(
        "injectSteps".to_string(),
        Value::Array(vec![Value::Object(vec![(
            "systemMessage".to_string(),
            Value::Object(vec![("systemMessage".to_string(), Value::Str(msg.to_string()))]),
        )])]),
    )]);
    println!("{}", payload.to_json_string());
    std::process::exit(0);
}

pub fn emit_empty_and_exit() -> ! {
    println!("{{}}");
    std::process::exit(0);
}
