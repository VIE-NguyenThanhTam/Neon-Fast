use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::json::{self, Value};
use crate::sha256::sha256_hex;
use crate::stdin_json::{emit_empty_and_exit, emit_system_message_and_exit, read_stdin_json_object};

pub const DEFAULT_CONTEXT_WINDOW: u64 = 512_000;
pub const DEFAULT_PLAN_WARN_TOKENS: u64 = 45_000;
pub const DEFAULT_WARN_TOKENS: u64 = 280_000;
pub const DEFAULT_CRIT_TOKENS: u64 = 410_000;
pub const TAIL_READ_BYTES: u64 = 65_536;
pub const HEAD_PROBE_BYTES: usize = 262_144;
pub const MAX_TAIL_EXPAND_BYTES: u64 = 524_288;
pub const MAX_STATE_FILES: usize = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanState {
    None,
    PlanMode,
    ExecMode,
}

impl PlanState {
    fn as_str(self) -> Option<&'static str> {
        match self {
            PlanState::None => None,
            PlanState::PlanMode => Some("plan_mode"),
            PlanState::ExecMode => Some("exec_mode"),
        }
    }

    fn from_str(s: &str) -> PlanState {
        match s {
            "plan_mode" => PlanState::PlanMode,
            "exec_mode" => PlanState::ExecMode,
            _ => PlanState::None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct GuardConfig {
    pub enabled: bool,
    pub window_tokens: u64,
    pub plan_warn_tokens: u64,
    pub warn_tokens: u64,
    pub crit_tokens: u64,
}

#[derive(Debug, Clone)]
pub struct TailInfo {
    pub latest_ctx_tokens: u64,
    pub is_orchestrator: bool,
    pub has_exited_plan_mode: bool,
    pub has_mutating_tool: bool,
    pub plan_state: PlanState,
    pub last_model: String,
}

#[derive(Debug, Clone, Default)]
pub struct GuardState {
    pub last_tier: u8,
    pub last_ctx: u64,
    pub plan_budget_warned: bool,
    pub is_orchestrator: bool,
    pub has_exited_plan_mode: bool,
    pub last_plan_state: Option<PlanState>,
    pub updated_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardEvaluation {
    pub tier: u8,
    pub ctx_tokens: u64,
    pub message: String,
}

fn read_env_neo_first(neo_key: &str, legacy_key: &str) -> Option<String> {
    if let Ok(v) = std::env::var(neo_key) {
        let t = v.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Ok(v) = std::env::var(legacy_key) {
        let t = v.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    None
}

fn is_disabled_toggle(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "0" | "off" | "false" | "no" | "disabled"
    )
}

pub fn resolve_config() -> GuardConfig {
    let enabled = read_env_neo_first("NEON_FAST_CONTEXT_GUARD", "AGY_FAST_CONTEXT_GUARD")
        .map(|v| !is_disabled_toggle(&v))
        .unwrap_or(true);

    let window_tokens = read_env_neo_first("NEON_FAST_CONTEXT_WINDOW", "AGY_FAST_CONTEXT_WINDOW")
        .and_then(|v| v.parse::<u64>().ok().filter(|&n| n > 0))
        .unwrap_or(DEFAULT_CONTEXT_WINDOW);

    let plan_warn_tokens =
        match read_env_neo_first("NEON_FAST_PLAN_WARN_TOKENS", "AGY_FAST_PLAN_WARN_TOKENS") {
            Some(v) if is_disabled_toggle(&v) => 0,
            Some(v) => v.parse::<u64>().ok().filter(|&n| n > 0).unwrap_or(DEFAULT_PLAN_WARN_TOKENS),
            None => DEFAULT_PLAN_WARN_TOKENS,
        };

    let warn_tokens = read_env_neo_first("NEON_FAST_HANDOFF_WARN_TOKENS", "AGY_FAST_HANDOFF_WARN_TOKENS")
        .and_then(|v| v.parse::<u64>().ok().filter(|&n| n > 0))
        .unwrap_or(DEFAULT_WARN_TOKENS);

    let crit_tokens = read_env_neo_first("NEON_FAST_HANDOFF_CRIT_TOKENS", "AGY_FAST_HANDOFF_CRIT_TOKENS")
        .and_then(|v| v.parse::<u64>().ok().filter(|&n| n > 0))
        .unwrap_or(DEFAULT_CRIT_TOKENS)
        .max(warn_tokens);

    GuardConfig {
        enabled,
        window_tokens,
        plan_warn_tokens,
        warn_tokens,
        crit_tokens,
    }
}

pub fn is_orchestrator_mode_payload(model: &str) -> bool {
    let m = model.trim().to_ascii_lowercase();
    m == "auto" || m.contains("orchestrator")
}

pub fn is_executor_model(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    m.contains("hydrogen") || m.contains("sonnet") || is_neon_low(&m)
}

fn is_neon_low(lower_model: &str) -> bool {
    let Some(idx) = lower_model.find("neon") else {
        return false;
    };
    let rest = &lower_model[idx + 4..];
    let rest = rest.trim_start_matches(['-', '_', ' ']);
    rest.starts_with("low")
        && rest
            .as_bytes()
            .get(3)
            .map(|b| !b.is_ascii_alphanumeric())
            .unwrap_or(true)
}

pub fn is_explicit_planner_model(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    if is_neon_low(&m) {
        return false;
    }
    m.contains("neon") || m.contains("carbon") || m.contains("opus")
}

pub fn is_tiered_subagent_model(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    m.contains("-tiered")
}

fn is_plan_review_notice(content: &str) -> bool {
    let lower = content.to_ascii_lowercase();
    if lower.contains("[plan review due]") || lower.contains("[plan review]") {
        return true;
    }
    lower.contains("plan mode is on: this turn runs on the planning model")
}

fn is_mutating_tool_name(name: &str) -> bool {
    matches!(
        name,
        "edit_file"
            | "write_file"
            | "apply_edits"
            | "exit_plan_mode"
            | "mcp_neon-fast_fast_apply_edits"
            | "mcp_agy-fast-neo_fast_apply_edits"
            | "mcp_agy-fast_fast_apply_edits"
    )
}

/// Strictly parses structured JSON transcript steps — NEVER scans raw lines for
/// `"exit_plan_mode"` or `"[plan review]"` so user prompts or tool output discussing
/// those strings never suppress the Plan-Mode cache guard.
pub fn parse_tail_text(text: &str) -> TailInfo {
    let mut latest_ctx_tokens = 0u64;
    let mut saw_plan_switch = false;
    let mut has_exited_plan_mode = false;
    let mut has_mutating_tool = false;
    let mut saw_executor = false;
    let mut saw_planner = false;
    let mut plan_state = PlanState::None;
    let mut last_model = String::new();

    for raw in text.lines().rev() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(step) = json::parse(trimmed) else {
            continue;
        };
        let step_type = step.get_str("type").unwrap_or("");
        match step_type {
            "USER_INPUT" => {
                if plan_state == PlanState::None {
                    plan_state = PlanState::PlanMode;
                }
            }
            "SYSTEM_MESSAGE" => {
                let c = step.get_str("content").unwrap_or("");
                if c.contains("Plan mode is off: this turn runs on the execution model") {
                    saw_plan_switch = true;
                    has_exited_plan_mode = true;
                    if plan_state == PlanState::None {
                        plan_state = PlanState::ExecMode;
                    }
                } else if is_plan_review_notice(c) {
                    saw_plan_switch = true;
                    if plan_state == PlanState::None {
                        plan_state = PlanState::PlanMode;
                    }
                }
            }
            "PLANNER_RESPONSE" => {
                let model = step.get_str("model").unwrap_or("").to_ascii_lowercase();
                if !model.is_empty() {
                    if last_model.is_empty() {
                        last_model = model.clone();
                    }
                    if is_executor_model(&model) {
                        saw_executor = true;
                        has_exited_plan_mode = true;
                    } else if is_explicit_planner_model(&model) {
                        saw_planner = true;
                    }
                }
                if let Some(calls) = step.get("tool_calls").and_then(|v| v.as_array()) {
                    for tc in calls {
                        let name = tc.get_str("name").unwrap_or("");
                        if is_mutating_tool_name(name) {
                            has_mutating_tool = true;
                        }
                        if name == "exit_plan_mode" {
                            saw_plan_switch = true;
                            has_exited_plan_mode = true;
                            if plan_state == PlanState::None {
                                plan_state = PlanState::ExecMode;
                            }
                        } else if name == "enter_plan_mode" {
                            saw_plan_switch = true;
                            if plan_state == PlanState::None {
                                plan_state = PlanState::PlanMode;
                            }
                        }
                    }
                }
                if latest_ctx_tokens == 0 {
                    let in_tok = step.get_f64("input_tokens").unwrap_or(0.0).max(0.0) as u64;
                    let ca_tok = step.get_f64("cache_read_tokens").unwrap_or(0.0).max(0.0) as u64;
                    let out_tok = step.get_f64("output_tokens").unwrap_or(0.0).max(0.0) as u64;
                    let total = in_tok.saturating_add(ca_tok).saturating_add(out_tok);
                    if total > 0 {
                        latest_ctx_tokens = total;
                    }
                }
            }
            _ => {}
        }
    }

    TailInfo {
        latest_ctx_tokens,
        is_orchestrator: saw_plan_switch || (saw_executor && saw_planner),
        has_exited_plan_mode,
        has_mutating_tool,
        plan_state,
        last_model,
    }
}

fn read_tail_chunk(file: &mut File, file_size: u64, max_bytes: u64) -> Option<String> {
    let read_size = file_size.min(max_bytes.max(1024)) as usize;
    let offset = file_size.saturating_sub(read_size as u64);
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = vec![0u8; read_size];
    let n = file.read(&mut buf).ok()?;
    let mut text = String::from_utf8_lossy(&buf[..n]).into_owned();
    if offset > 0 {
        let first_nl = text.find('\n')?;
        text = text[first_nl + 1..].to_string();
    }
    Some(text)
}

fn probe_head_structured(file: &mut File, file_size: u64) -> (bool, bool, bool) {
    let read_size = (file_size as usize).min(HEAD_PROBE_BYTES);
    if read_size == 0 {
        return (false, false, false);
    }
    if file.seek(SeekFrom::Start(0)).is_err() {
        return (false, false, false);
    }
    let mut buf = vec![0u8; read_size];
    let Ok(n) = file.read(&mut buf) else {
        return (false, false, false);
    };
    let text = String::from_utf8_lossy(&buf[..n]);
    let mut saw_switch = false;
    let mut has_exited = false;
    let mut has_mutating = false;
    let mut saw_planner = false;
    let mut saw_executor = false;

    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() || !t.starts_with('{') || !t.ends_with('}') {
            continue;
        }
        let Ok(step) = json::parse(t) else {
            continue;
        };
        match step.get_str("type").unwrap_or("") {
            "SYSTEM_MESSAGE" => {
                let c = step.get_str("content").unwrap_or("");
                if c.contains("Plan mode is off: this turn runs on the execution model") {
                    saw_switch = true;
                    has_exited = true;
                } else if is_plan_review_notice(c) {
                    saw_switch = true;
                }
            }
            "PLANNER_RESPONSE" => {
                let m = step.get_str("model").unwrap_or("").to_ascii_lowercase();
                if !m.is_empty() {
                    if is_executor_model(&m) {
                        saw_executor = true;
                        has_exited = true;
                    } else if is_explicit_planner_model(&m) {
                        saw_planner = true;
                    }
                }
                if let Some(calls) = step.get("tool_calls").and_then(|v| v.as_array()) {
                    for tc in calls {
                        let name = tc.get_str("name").unwrap_or("");
                        if is_mutating_tool_name(name) {
                            has_mutating = true;
                        }
                        if name == "exit_plan_mode" {
                            saw_switch = true;
                            has_exited = true;
                        } else if name == "enter_plan_mode" {
                            saw_switch = true;
                        }
                    }
                }
            }
            _ => {}
        }
    }

    (
        saw_switch || (saw_planner && saw_executor),
        has_exited,
        has_mutating,
    )
}

pub fn inspect_transcript_tail(path: &Path, max_tail_bytes: u64) -> TailInfo {
    let Ok(mut file) = File::open(path) else {
        return TailInfo {
            latest_ctx_tokens: 0,
            is_orchestrator: false,
            has_exited_plan_mode: false,
            has_mutating_tool: false,
            plan_state: PlanState::None,
            last_model: String::new(),
        };
    };
    let Ok(meta) = file.metadata() else {
        return TailInfo {
            latest_ctx_tokens: 0,
            is_orchestrator: false,
            has_exited_plan_mode: false,
            has_mutating_tool: false,
            plan_state: PlanState::None,
            last_model: String::new(),
        };
    };
    let file_size = meta.len();
    if !meta.is_file() || file_size == 0 {
        return TailInfo {
            latest_ctx_tokens: 0,
            is_orchestrator: false,
            has_exited_plan_mode: false,
            has_mutating_tool: false,
            plan_state: PlanState::None,
            last_model: String::new(),
        };
    }

    let mut read_size = file_size.min(max_tail_bytes.max(1024));
    let mut text = read_tail_chunk(&mut file, file_size, read_size);
    let mut info = text
        .as_deref()
        .map(parse_tail_text)
        .unwrap_or(TailInfo {
            latest_ctx_tokens: 0,
            is_orchestrator: false,
            has_exited_plan_mode: false,
            has_mutating_tool: false,
            plan_state: PlanState::None,
            last_model: String::new(),
        });

    for target in [262_144u64, MAX_TAIL_EXPAND_BYTES] {
        let needs_more = text.is_none()
            || info.latest_ctx_tokens == 0
            || info.plan_state == PlanState::None
            || info.last_model.is_empty();
        if file_size <= read_size || !needs_more || read_size >= target {
            continue;
        }
        read_size = file_size.min(target);
        if let Some(expanded) = read_tail_chunk(&mut file, file_size, read_size) {
            info = parse_tail_text(&expanded);
            text = Some(expanded);
        }
    }

    if file_size > read_size && (!info.is_orchestrator || !info.has_exited_plan_mode || !info.has_mutating_tool) {
        let (head_orch, head_exited, head_mut) = probe_head_structured(&mut file, file_size);
        if head_orch {
            info.is_orchestrator = true;
        }
        if head_exited {
            info.has_exited_plan_mode = true;
        }
        if head_mut {
            info.has_mutating_tool = true;
        }
    }

    info
}

fn cache_base_dir() -> PathBuf {
    if let Some(custom) = read_env_neo_first("NEON_FAST_CACHE_DIR", "AGY_FAST_CACHE_DIR") {
        return PathBuf::from(custom);
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home)
        .join(".gemini")
        .join("cache")
        .join("neon-fast")
}

fn read_state(path: &Path) -> GuardState {
    let Ok(raw) = fs::read_to_string(path) else {
        return GuardState::default();
    };
    let Ok(val) = json::parse(&raw) else {
        return GuardState::default();
    };
    let tier = val.get_i64("lastTier").unwrap_or(0);
    let last_tier = if tier == 1 || tier == 2 { tier as u8 } else { 0 };
    let last_ctx = val.get_u64("lastCtx").unwrap_or(0);
    let plan_budget_warned = val
        .get("planBudgetWarned")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let is_orchestrator = val
        .get("isOrchestrator")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let has_exited_plan_mode = val
        .get("hasExitedPlanMode")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let last_plan_state = val
        .get_str("lastPlanState")
        .map(PlanState::from_str)
        .filter(|&ps| ps != PlanState::None);
    let updated_at = val.get_u64("updatedAt").unwrap_or(0);

    GuardState {
        last_tier,
        last_ctx,
        plan_budget_warned,
        is_orchestrator,
        has_exited_plan_mode,
        last_plan_state,
        updated_at,
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn write_state(state_dir: &Path, state_path: &Path, state: &GuardState) {
    let _ = fs::create_dir_all(state_dir);
    let mut entries = vec![
        ("lastTier".to_string(), Value::Number(state.last_tier as f64)),
        ("lastCtx".to_string(), Value::Number(state.last_ctx as f64)),
    ];
    if state.plan_budget_warned {
        entries.push(("planBudgetWarned".to_string(), Value::Bool(true)));
    }
    if state.is_orchestrator {
        entries.push(("isOrchestrator".to_string(), Value::Bool(true)));
    }
    if state.has_exited_plan_mode {
        entries.push(("hasExitedPlanMode".to_string(), Value::Bool(true)));
    }
    if let Some(ps) = state.last_plan_state.and_then(|p| p.as_str()) {
        entries.push(("lastPlanState".to_string(), Value::Str(ps.to_string())));
    }
    entries.push(("updatedAt".to_string(), Value::Number(state.updated_at as f64)));

    let body = format!("{}\n", Value::Object(entries).to_json_string());
    let tmp = state_path.with_extension(format!("json.tmp.{}", std::process::id()));
    if fs::write(&tmp, body).is_ok() {
        if fs::rename(&tmp, state_path).is_err() {
            let _ = fs::copy(&tmp, state_path);
            let _ = fs::remove_file(&tmp);
        }
    }
    prune_old_state_files(state_dir);
}

fn prune_old_state_files(state_dir: &Path) {
    let Ok(rd) = fs::read_dir(state_dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, SystemTime)> = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                if let Ok(mt) = meta.modified() {
                    files.push((p, mt));
                }
            }
        }
    }
    if files.len() <= MAX_STATE_FILES {
        return;
    }
    files.sort_by(|a, b| b.1.cmp(&a.1));
    for (stale, _) in files.into_iter().skip(MAX_STATE_FILES) {
        let _ = fs::remove_file(stale);
    }
}

pub fn evaluate_context_guard(payload: &Value, max_tail_bytes: u64) -> Option<GuardEvaluation> {
    let cfg = resolve_config();
    if !cfg.enabled {
        return None;
    }

    let initial_steps = payload
        .get_i64("initialNumSteps")
        .or_else(|| payload.get_i64("initial_num_steps"));
    if let Some(n) = initial_steps {
        if n <= 1 {
            return None;
        }
    }

    let model_name = payload
        .get_str("modelName")
        .or_else(|| payload.get_str("model_name"))
        .or_else(|| payload.get_str("model"))
        .unwrap_or("")
        .trim();
    if is_tiered_subagent_model(model_name) {
        return None;
    }

    let transcript_path = payload
        .get_str("transcriptPath")
        .or_else(|| payload.get_str("transcript_path"))
        .unwrap_or("")
        .trim();
    if transcript_path.is_empty() {
        return None;
    }

    let tail = inspect_transcript_tail(Path::new(transcript_path), max_tail_bytes);
    if tail.latest_ctx_tokens == 0 || is_tiered_subagent_model(&tail.last_model) {
        return None;
    }

    let conv_key = payload
        .get_str("conversationId")
        .or_else(|| payload.get_str("conversation_id"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(transcript_path);
    let key_hash = &sha256_hex(conv_key.as_bytes())[..16];
    let state_dir = cache_base_dir().join("context-guard");
    let state_path = state_dir.join(format!("{}.json", key_hash));

    let mut state = read_state(&state_path);
    let is_orchestrator = state.is_orchestrator || tail.is_orchestrator;
    let has_exited_plan_mode = state.has_exited_plan_mode || tail.has_exited_plan_mode;
    let effective_plan_state = if tail.plan_state != PlanState::None {
        tail.plan_state
    } else {
        state.last_plan_state.unwrap_or(PlanState::None)
    };
    let next_persisted_plan_state = if tail.plan_state != PlanState::None {
        Some(tail.plan_state)
    } else {
        state.last_plan_state
    };

    if (is_orchestrator && !state.is_orchestrator)
        || (has_exited_plan_mode && !state.has_exited_plan_mode)
        || (is_orchestrator
            && tail.plan_state != PlanState::None
            && Some(tail.plan_state) != state.last_plan_state)
    {
        write_state(
            &state_dir,
            &state_path,
            &GuardState {
                last_tier: state.last_tier,
                last_ctx: state.last_ctx.max(tail.latest_ctx_tokens),
                plan_budget_warned: state.plan_budget_warned,
                is_orchestrator,
                has_exited_plan_mode,
                last_plan_state: next_persisted_plan_state,
                updated_at: now_epoch_ms(),
            },
        );
    }

    // Universal Orchestrator Executor Gate: silence ALL executor turns
    if is_orchestrator {
        if effective_plan_state == PlanState::ExecMode {
            return None;
        }
        if is_executor_model(model_name) && effective_plan_state != PlanState::PlanMode {
            return None;
        }
        if effective_plan_state == PlanState::None
            && !is_explicit_planner_model(model_name)
            && is_executor_model(&tail.last_model)
        {
            return None;
        }
    }

    // Post-compaction watermark reset (initial planning is already past once compacted)
    if state.last_ctx >= 150_000
        && (tail.latest_ctx_tokens as f64) < (state.last_ctx as f64) * 0.65
        && (tail.latest_ctx_tokens as f64) < (cfg.warn_tokens as f64) * 0.85
    {
        state.last_tier = 0;
        state.last_ctx = tail.latest_ctx_tokens;
        state.plan_budget_warned = true;
        write_state(
            &state_dir,
            &state_path,
            &GuardState {
                last_tier: 0,
                last_ctx: tail.latest_ctx_tokens,
                plan_budget_warned: true,
                is_orchestrator,
                has_exited_plan_mode,
                last_plan_state: next_persisted_plan_state,
                updated_at: now_epoch_ms(),
            },
        );
    }

    let ctx_k = ((tail.latest_ctx_tokens as f64) / 1000.0).round() as u64;
    let win_k = ((cfg.window_tokens as f64) / 1000.0).round() as u64;
    let pct = (((tail.latest_ctx_tokens as f64) / (cfg.window_tokens as f64)) * 100.0)
        .round()
        .min(100.0) as u64;

    let (selected_tier, message) = if tail.latest_ctx_tokens >= cfg.crit_tokens && state.last_tier < 2
    {
        let msg = if is_orchestrator {
            format!(
                "[neon-fast context] CRITICAL {}K/{}K ({}%) — auto-compaction imminent. Plan mode is read-only: include writing .agents/handoff.md (<=80 lines: goal, verified decisions, active files/PNG/MP4 paths, verification state, next steps) as the final Executor step via exit_plan_mode, then stop for a fresh thread.",
                ctx_k, win_k, pct
            )
        } else {
            format!(
                "[neon-fast context] CRITICAL {}K/{}K ({}%) — auto-compaction imminent. Wrap up only the current atomic step, write .agents/handoff.md (<=80 lines with active files, PNG/MP4 paths, and verification state), and stop for a fresh thread.",
                ctx_k, win_k, pct
            )
        };
        (2u8, msg)
    } else if tail.latest_ctx_tokens >= cfg.warn_tokens && state.last_tier < 1 {
        let msg = if is_orchestrator {
            format!(
                "[neon-fast context] {}K/{}K ({}%). Finish the current milestone cleanly; since Plan mode is read-only, include writing .agents/handoff.md (<=80 lines) as the final Executor step via exit_plan_mode for a fresh thread instead of auto-compacting.",
                ctx_k, win_k, pct
            )
        } else {
            format!(
                "[neon-fast context] {}K/{}K ({}%). Finish the current milestone cleanly and end with .agents/handoff.md (<=80 lines) for a fresh thread instead of auto-compacting.",
                ctx_k, win_k, pct
            )
        };
        (1u8, msg)
    } else if cfg.plan_warn_tokens > 0
        && !has_exited_plan_mode
        && !state.plan_budget_warned
        && !tail.has_mutating_tool
        && effective_plan_state != PlanState::ExecMode
        && !is_executor_model(&tail.last_model)
        && !is_executor_model(model_name)
        && tail.latest_ctx_tokens >= cfg.plan_warn_tokens
        && tail.latest_ctx_tokens < 200_000
        && (is_orchestrator_mode_payload(model_name)
            || is_explicit_planner_model(model_name)
            || is_explicit_planner_model(&tail.last_model))
    {
        let msg = format!(
            "[neon-fast cache] Initial Plan Mode reached {}K tokens before first exit_plan_mode — Executor will start cold at cache=0 (20x uncached cost) and re-prefill every token here. Use quick_outline/batch_search or a research subagent for any remaining discovery, and hand off a complete 1-pass plan via exit_plan_mode soon.",
            ctx_k
        );
        (0u8, msg)
    } else {
        return None;
    };

    let next_last_tier = if selected_tier == 0 {
        state.last_tier
    } else {
        selected_tier
    };
    let next_plan_warned = state.plan_budget_warned || selected_tier == 0 || selected_tier >= 1;

    write_state(
        &state_dir,
        &state_path,
        &GuardState {
            last_tier: next_last_tier,
            last_ctx: tail.latest_ctx_tokens,
            plan_budget_warned: next_plan_warned,
            is_orchestrator,
            has_exited_plan_mode,
            last_plan_state: next_persisted_plan_state,
            updated_at: now_epoch_ms(),
        },
    );

    Some(GuardEvaluation {
        tier: selected_tier,
        ctx_tokens: tail.latest_ctx_tokens,
        message,
    })
}

pub fn run_pre_invocation() -> ! {
    let Some(payload) = read_stdin_json_object(800) else {
        emit_empty_and_exit();
    };
    match evaluate_context_guard(&payload, TAIL_READ_BYTES) {
        Some(eval) => emit_system_message_and_exit(&eval.message),
        None => emit_empty_and_exit(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bug1_raw_exit_plan_mode_text_in_user_input_does_not_suppress_guard() {
        let tx = [
            r#"{"type":"USER_INPUT","content":"Check why exit_plan_mode and [plan review] drop cache"}"#,
            r#"{"type":"PLANNER_RESPONSE","model":"gemini-4-neon-xhigh","input_tokens":15000,"cache_read_tokens":35000,"tool_calls":[{"name":"read_file"}]}"#,
        ]
        .join("\n");
        let tail = parse_tail_text(&tx);
        assert!(!tail.has_exited_plan_mode);
        assert!(!tail.is_orchestrator);
        assert!(!tail.has_mutating_tool);
        assert_eq!(tail.latest_ctx_tokens, 50_000);
        assert_eq!(tail.plan_state, PlanState::PlanMode);
    }

    #[test]
    fn bug2_resolved_neon_model_fires_once_at_45k_while_mutated_and_hydrogen_stay_silent() {
        let uniq = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp = std::env::temp_dir().join(format!("neon-fast-rs-guard-{}", uniq));
        fs::create_dir_all(&tmp).unwrap();
        let cache_dir = tmp.join("cache");
        std::env::set_var("NEON_FAST_CACHE_DIR", &cache_dir);

        let tx_path = tmp.join("tx.jsonl");
        fs::write(
            &tx_path,
            [
                r#"{"type":"USER_INPUT","content":"Mention exit_plan_mode in prompt"}"#,
                r#"{"type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":18000,"cache_read_tokens":30000,"tool_calls":[{"name":"read_file"}]}"#,
            ]
            .join("\n")
                + "\n",
        )
        .unwrap();

        let p1 = Value::Object(vec![
            ("conversationId".to_string(), Value::Str(format!("conv-{}", uniq))),
            (
                "transcriptPath".to_string(),
                Value::Str(tx_path.to_string_lossy().into_owned()),
            ),
            ("modelName".to_string(), Value::Str("gemini-4-neon-high".to_string())),
            ("invocationNum".to_string(), Value::Number(2.0)),
        ]);
        let ev1 = evaluate_context_guard(&p1, TAIL_READ_BYTES).expect("must fire once at 48K");
        assert_eq!(ev1.tier, 0);
        assert!(ev1.message.contains("48K"));

        // Second call stays silent (one-shot)
        assert!(evaluate_context_guard(&p1, TAIL_READ_BYTES).is_none());

        // Standalone session with edit_file stays silent even on first turn >=45K
        let tx_edit = tmp.join("tx_edit.jsonl");
        fs::write(
            &tx_edit,
            [
                r#"{"type":"USER_INPUT","content":"Edit file"}"#,
                r#"{"type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","input_tokens":20000,"cache_read_tokens":40000,"tool_calls":[{"name":"edit_file"}]}"#,
            ]
            .join("\n")
                + "\n",
        )
        .unwrap();
        let p_edit = Value::Object(vec![
            (
                "conversationId".to_string(),
                Value::Str(format!("conv-edit-{}", uniq)),
            ),
            (
                "transcriptPath".to_string(),
                Value::Str(tx_edit.to_string_lossy().into_owned()),
            ),
            ("modelName".to_string(), Value::Str("gemini-4-neon-high".to_string())),
            ("invocationNum".to_string(), Value::Number(3.0)),
        ]);
        assert!(evaluate_context_guard(&p_edit, TAIL_READ_BYTES).is_none());

        // Hydrogen executor stays silent
        let p_h = Value::Object(vec![
            (
                "conversationId".to_string(),
                Value::Str(format!("conv-h-{}", uniq)),
            ),
            (
                "transcriptPath".to_string(),
                Value::Str(tx_path.to_string_lossy().into_owned()),
            ),
            ("modelName".to_string(), Value::Str("gemini-4-hydrogen-high".to_string())),
            ("invocationNum".to_string(), Value::Number(3.0)),
        ]);
        assert!(evaluate_context_guard(&p_h, TAIL_READ_BYTES).is_none());

        let _ = fs::remove_dir_all(&tmp);
    }
}
