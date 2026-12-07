use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::SystemTime;

use crate::json::{self, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionKind {
    Main,
    Subagent,
    Swarm,
}

#[derive(Debug, Clone)]
pub struct TurnRecord {
    pub model: String,
    pub input_tokens: u64,
    pub cache_read_tokens: u64,
    pub output_tokens: u64,
    pub created_ms: Option<i64>,
    pub completed_ms: Option<i64>,
    pub has_plan_switch_tool: bool,
    pub between_plan_notice: bool,
    pub between_sys_wakeup_after_idle: bool,
}

#[derive(Debug, Clone, Default)]
pub struct CtxBucket {
    pub label: &'static str,
    pub turns: u64,
    pub input_tokens: u64,
    pub cache_read_tokens: u64,
    pub ceiling_input_tokens: u64,
    pub align_cache_sum: u64,
    pub align_prev_sum: u64,
}

#[derive(Debug, Clone, Default)]
pub struct ModelStats {
    pub turns: u64,
    pub input_tokens: u64,
    pub cache_read_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, Default)]
pub struct BenchReport {
    pub sessions: u64,
    pub main_sessions: u64,
    pub subagent_sessions: u64,
    pub swarm_sessions: u64,
    pub turns: u64,
    pub total_input_tokens: u64,
    pub total_cache_read_tokens: u64,
    pub total_output_tokens: u64,
    pub weighted_cache_hit_pct: f64,
    pub avg_cache_hit_pct: f64,
    pub same_model_prefix_alignment_pct: f64,
    pub turn1_warm_hits: u64,
    pub physical_2049_ceiling_pct: f64,
    pub avoidable_cache_loss_pp: f64,
    pub t1_cold_tokens: u64,
    pub new_content_delta_tokens: u64,
    pub micro_turn_2049_surcharge_tokens: u64,
    pub micro_turn_2049_count: u64,
    pub model_switch_cold_tokens: u64,
    pub model_switch_count: u64,
    pub async_hydrogen_collapse_tokens: u64,
    pub async_hydrogen_collapse_count: u64,
    pub ttl_compaction_other_tokens: u64,
    pub ttl_compaction_other_count: u64,
    pub subagent_idle_wait_s: f64,
    pub buckets: [CtxBucket; 3],
    pub models: BTreeMap<String, ModelStats>,
}

/// Parses RFC-3339 / ISO-8601 UTC/offset timestamps into epoch milliseconds.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let bytes = s.trim().as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let year: i64 = std::str::from_utf8(&bytes[0..4]).ok()?.parse().ok()?;
    let month: i64 = std::str::from_utf8(&bytes[5..7]).ok()?.parse().ok()?;
    let day: i64 = std::str::from_utf8(&bytes[8..10]).ok()?.parse().ok()?;
    let hour: i64 = std::str::from_utf8(&bytes[11..13]).ok()?.parse().ok()?;
    let min: i64 = std::str::from_utf8(&bytes[14..16]).ok()?.parse().ok()?;
    let sec: i64 = std::str::from_utf8(&bytes[17..19]).ok()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    // Howard Hinnant civil-from-days inverse
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = month;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;

    let mut idx = 19usize;
    let mut millis = 0i64;
    if idx < bytes.len() && bytes[idx] == b'.' {
        idx += 1;
        let frac_start = idx;
        while idx < bytes.len() && bytes[idx].is_ascii_digit() {
            idx += 1;
        }
        let frac = &bytes[frac_start..idx];
        let mut mul = 100i64;
        for &d in frac.iter().take(3) {
            millis += ((d - b'0') as i64) * mul;
            mul /= 10;
        }
    }

    let mut tz_offset_sec = 0i64;
    if idx < bytes.len() {
        let sign = bytes[idx];
        if sign == b'+' || sign == b'-' {
            let rest = std::str::from_utf8(&bytes[idx + 1..]).ok()?;
            let mut parts = rest.split(':');
            let oh: i64 = parts.next()?.parse().ok()?;
            let om: i64 = parts.next().unwrap_or("0").parse().ok()?;
            let off = oh * 3600 + om * 60;
            tz_offset_sec = if sign == b'+' { off } else { -off };
        }
    }

    let secs = days * 86_400 + hour * 3600 + min * 60 + sec - tz_offset_sec;
    Some(secs * 1000 + millis)
}

fn is_plan_notice(content: &str) -> bool {
    let lower = content.to_ascii_lowercase();
    lower.contains("[plan review]")
        || lower.contains("[plan review due]")
        || lower.contains("plan mode is on:")
        || lower.contains("plan mode is off:")
}

pub struct ParsedSession {
    pub kind: SessionKind,
    pub turns: Vec<TurnRecord>,
}

pub fn parse_transcript_file(path: &Path) -> Option<ParsedSession> {
    let file = File::open(path).ok()?;
    let reader = BufReader::with_capacity(64 * 1024, file);
    let mut turns: Vec<TurnRecord> = Vec::new();
    let mut saw_user_input = false;
    let mut saw_tiered = false;
    let mut saw_swarm = false;

    let mut between_plan_notice = false;
    let mut prev_idle = false;
    let mut between_sys_wakeup = false;

    for line_res in reader.lines() {
        let Ok(line) = line_res else { continue };
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        let Ok(step) = json::parse(trimmed) else {
            continue;
        };
        let stype = step.get_str("type").unwrap_or("");
        match stype {
            "USER_INPUT" => {
                saw_user_input = true;
            }
            "SYSTEM_MESSAGE" => {
                let c = step.get_str("content").unwrap_or("");
                if is_plan_notice(c) {
                    between_plan_notice = true;
                }
                if c.contains("swarm") && c.contains("@") {
                    saw_swarm = true;
                }
                if prev_idle {
                    between_sys_wakeup = true;
                }
            }
            "PLANNER_RESPONSE" => {
                let inp = step.get_f64("input_tokens").unwrap_or(0.0).max(0.0) as u64;
                let ca = step.get_f64("cache_read_tokens").unwrap_or(0.0).max(0.0) as u64;
                let out = step.get_f64("output_tokens").unwrap_or(0.0).max(0.0) as u64;
                let model = step.get_str("model").unwrap_or("").trim().to_string();
                if model.to_ascii_lowercase().contains("-tiered") {
                    saw_tiered = true;
                }
                let mut tool_names = Vec::new();
                let mut has_plan_switch_tool = false;
                if let Some(calls) = step.get("tool_calls").and_then(|v| v.as_array()) {
                    for tc in calls {
                        if let Some(name) = tc.get_str("name") {
                            if name == "enter_plan_mode" || name == "exit_plan_mode" {
                                has_plan_switch_tool = true;
                            }
                            if name == "swarm" {
                                saw_swarm = true;
                            }
                            tool_names.push(name.to_string());
                        }
                    }
                }

                let created_ms = step.get_str("created_at").and_then(parse_iso_ms);
                let completed_ms = step.get_str("completed_at").and_then(parse_iso_ms);

                if inp + ca > 0 {
                    turns.push(TurnRecord {
                        model,
                        input_tokens: inp,
                        cache_read_tokens: ca,
                        output_tokens: out,
                        created_ms,
                        completed_ms,
                        has_plan_switch_tool,
                        between_plan_notice,
                        between_sys_wakeup_after_idle: between_sys_wakeup,
                    });
                }
                prev_idle = tool_names.is_empty();
                between_plan_notice = false;
                between_sys_wakeup = false;
            }
            _ => {}
        }
    }

    if turns.is_empty() {
        return None;
    }

    let kind = if saw_swarm && !saw_user_input {
        SessionKind::Swarm
    } else if saw_tiered || !saw_user_input {
        SessionKind::Subagent
    } else {
        SessionKind::Main
    };

    Some(ParsedSession { kind, turns })
}

pub fn analyze_sessions(sessions: &[ParsedSession], main_only: bool) -> BenchReport {
    let mut rep = BenchReport {
        buckets: [
            CtxBucket {
                label: "<41K",
                ..Default::default()
            },
            CtxBucket {
                label: "41K-100K",
                ..Default::default()
            },
            CtxBucket {
                label: ">=100K",
                ..Default::default()
            },
        ],
        ..Default::default()
    };

    let mut cache_hit_sum = 0.0f64;
    let mut cache_hit_count = 0u64;
    let mut align_cache_sum = 0u64;
    let mut align_prev_sum = 0u64;
    let mut total_ceiling_in = 0u64;

    for sess in sessions {
        if main_only && sess.kind != SessionKind::Main {
            continue;
        }
        rep.sessions += 1;
        match sess.kind {
            SessionKind::Main => rep.main_sessions += 1,
            SessionKind::Subagent => rep.subagent_sessions += 1,
            SessionKind::Swarm => rep.swarm_sessions += 1,
        }

        if sess.turns[0].cache_read_tokens > 0 {
            rep.turn1_warm_hits += 1;
        }

        for (i, t) in sess.turns.iter().enumerate() {
            let tot = t.input_tokens + t.cache_read_tokens;
            rep.turns += 1;
            rep.total_input_tokens += t.input_tokens;
            rep.total_cache_read_tokens += t.cache_read_tokens;
            rep.total_output_tokens += t.output_tokens;

            if !t.model.is_empty() {
                let entry = rep.models.entry(t.model.clone()).or_default();
                entry.turns += 1;
                entry.input_tokens += t.input_tokens;
                entry.cache_read_tokens += t.cache_read_tokens;
                entry.output_tokens += t.output_tokens;
            }

            if tot >= 10_000 {
                cache_hit_sum += (t.cache_read_tokens as f64) / (tot as f64);
                cache_hit_count += 1;
            }

            let ceiling_in_t = if i == 0 {
                if t.cache_read_tokens > 0 {
                    t.input_tokens
                } else {
                    tot
                }
            } else {
                let prev_tot = sess.turns[i - 1].input_tokens + sess.turns[i - 1].cache_read_tokens;
                let delta = tot.saturating_sub(prev_tot);
                delta.max(2049).min(tot)
            };
            total_ceiling_in += ceiling_in_t;

            let bidx = if tot < 41_000 {
                0
            } else if tot < 100_000 {
                1
            } else {
                2
            };
            rep.buckets[bidx].turns += 1;
            rep.buckets[bidx].input_tokens += t.input_tokens;
            rep.buckets[bidx].cache_read_tokens += t.cache_read_tokens;
            rep.buckets[bidx].ceiling_input_tokens += ceiling_in_t;

            if i == 0 {
                rep.t1_cold_tokens += t.input_tokens;
            } else {
                let prev = &sess.turns[i - 1];
                let prev_tot = prev.input_tokens + prev.cache_read_tokens;

                // Track subagent idle-wait exclusion
                if sess.kind == SessionKind::Subagent && t.between_sys_wakeup_after_idle {
                    if let (Some(pt), Some(ct)) = (prev.completed_ms.or(prev.created_ms), t.created_ms) {
                        if ct > pt {
                            rep.subagent_idle_wait_s += ((ct - pt) as f64) / 1000.0;
                        }
                    }
                }

                // Prefix alignment (<=60s, same-model, non-compacted, >=10k)
                let is_compacted = prev_tot >= 30_000 && (tot as f64) < (prev_tot as f64) * 0.78;
                if !is_compacted
                    && prev_tot >= 10_000
                    && tot >= 10_000
                    && !prev.model.is_empty()
                    && prev.model == t.model
                    && !prev.has_plan_switch_tool
                    && !t.between_plan_notice
                {
                    let gap_ok = match (prev.created_ms, t.created_ms) {
                        (Some(pt), Some(ct)) => {
                            let g = ((ct - pt) as f64) / 1000.0;
                            (0.0..=60.0).contains(&g)
                        }
                        _ => true,
                    };
                    if gap_ok {
                        let aligned = t.cache_read_tokens.min(prev_tot);
                        align_cache_sum += aligned;
                        align_prev_sum += prev_tot;
                        rep.buckets[bidx].align_cache_sum += aligned;
                        rep.buckets[bidx].align_prev_sum += prev_tot;
                    }
                }

                // Exact 6-way mutually exclusive uncached token decomposition
                let expected_ca = prev_tot.min(tot);
                let prefix_loss = expected_ca.saturating_sub(t.cache_read_tokens);
                let new_tok = t.input_tokens.saturating_sub(prefix_loss);
                rep.new_content_delta_tokens += new_tok;

                if prefix_loss > 0 {
                    let delta = tot.saturating_sub(prev_tot);
                    let m_lower = t.model.to_ascii_lowercase();
                    if t.model != prev.model {
                        rep.model_switch_cold_tokens += prefix_loss;
                        rep.model_switch_count += 1;
                    } else if delta < 2048 && (2000..=2100).contains(&prefix_loss) {
                        rep.micro_turn_2049_surcharge_tokens += prefix_loss;
                        rep.micro_turn_2049_count += 1;
                    } else if m_lower.contains("hydrogen")
                        && !m_lower.contains("tiered")
                        && prev_tot >= 25_000
                        && (14_000..=23_000).contains(&t.cache_read_tokens)
                        && prefix_loss >= 10_000
                    {
                        rep.async_hydrogen_collapse_tokens += prefix_loss;
                        rep.async_hydrogen_collapse_count += 1;
                    } else {
                        rep.ttl_compaction_other_tokens += prefix_loss;
                        if prefix_loss >= 10_000 {
                            rep.ttl_compaction_other_count += 1;
                        }
                    }
                }
            }
        }
    }

    let total_prompt = rep.total_input_tokens + rep.total_cache_read_tokens;
    if total_prompt > 0 {
        rep.weighted_cache_hit_pct = 100.0 * (rep.total_cache_read_tokens as f64) / (total_prompt as f64);
        rep.physical_2049_ceiling_pct =
            100.0 * (total_prompt.saturating_sub(total_ceiling_in) as f64) / (total_prompt as f64);
        rep.avoidable_cache_loss_pp = rep.physical_2049_ceiling_pct - rep.weighted_cache_hit_pct;
    }
    if cache_hit_count > 0 {
        rep.avg_cache_hit_pct = 100.0 * cache_hit_sum / (cache_hit_count as f64);
    }
    if align_prev_sum > 0 {
        rep.same_model_prefix_alignment_pct =
            100.0 * (align_cache_sum as f64) / (align_prev_sum as f64);
    }

    // Strict token conservation invariant
    let decomp_sum = rep.t1_cold_tokens
        + rep.new_content_delta_tokens
        + rep.micro_turn_2049_surcharge_tokens
        + rep.model_switch_cold_tokens
        + rep.async_hydrogen_collapse_tokens
        + rep.ttl_compaction_other_tokens;
    debug_assert_eq!(decomp_sum, rep.total_input_tokens);

    rep
}

fn discover_local_brain_dirs() -> Vec<PathBuf> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_default();
    let mut dirs = Vec::new();
    if !home.is_empty() {
        let hp = PathBuf::from(&home);
        for sub in [
            ".gemini/antigravity/brain",
            ".gemini/antigravity-cli/brain",
            ".gemini/antigravity-ide/brain",
        ] {
            let p = hp.join(sub);
            if p.is_dir() {
                dirs.push(p);
            }
        }
        let t3 = hp.join(".t3/userdata/providers/antigravity");
        if let Ok(rd) = fs::read_dir(t3) {
            for e in rd.flatten() {
                let p = e.path().join("antigravity-acp/brain");
                if p.is_dir() {
                    dirs.push(p);
                }
            }
        }
    }
    if let Ok(gh) = std::env::var("GEMINI_HOME") {
        let gp = PathBuf::from(gh.trim());
        for sub in [
            "antigravity/brain",
            "antigravity-acp/brain",
            "antigravity-cli/brain",
            "antigravity-ide/brain",
        ] {
            let p = gp.join(sub);
            if p.is_dir() {
                dirs.push(p);
            }
        }
    }
    if let Ok(app) = std::env::var("ANTIGRAVITY_APP_DATA_DIR") {
        let p = PathBuf::from(app.trim()).join("brain");
        if p.is_dir() {
            dirs.push(p);
        }
    }
    dirs
}

fn collect_transcript_files(targets: &[PathBuf]) -> Vec<(PathBuf, SystemTime)> {
    let mut out = Vec::new();
    for target in targets {
        if target.is_file() {
            if let Ok(m) = target.metadata().and_then(|md| md.modified()) {
                out.push((target.clone(), m));
            }
            continue;
        }
        let Ok(rd) = fs::read_dir(target) else {
            continue;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let cand = p.join(".system_generated/logs/transcript.jsonl");
                if cand.is_file() {
                    if let Ok(m) = cand.metadata().and_then(|md| md.modified()) {
                        out.push((cand, m));
                    }
                }
            } else if p.file_name().and_then(|n| n.to_str()) == Some("transcript.jsonl") {
                if let Ok(m) = p.metadata().and_then(|md| md.modified()) {
                    out.push((p, m));
                }
            }
        }
    }
    out
}

fn report_to_json(rep: &BenchReport) -> Value {
    let decomp_sum = rep.t1_cold_tokens
        + rep.new_content_delta_tokens
        + rep.micro_turn_2049_surcharge_tokens
        + rep.model_switch_cold_tokens
        + rep.async_hydrogen_collapse_tokens
        + rep.ttl_compaction_other_tokens;
    let buckets_val: Vec<Value> = rep
        .buckets
        .iter()
        .map(|b| {
            let tot = b.input_tokens + b.cache_read_tokens;
            let hit = if tot > 0 {
                100.0 * (b.cache_read_tokens as f64) / (tot as f64)
            } else {
                0.0
            };
            let ceil = if tot > 0 {
                100.0 * (tot.saturating_sub(b.ceiling_input_tokens) as f64) / (tot as f64)
            } else {
                0.0
            };
            let align = if b.align_prev_sum > 0 {
                100.0 * (b.align_cache_sum as f64) / (b.align_prev_sum as f64)
            } else {
                0.0
            };
            Value::Object(vec![
                ("label".to_string(), Value::Str(b.label.to_string())),
                ("turns".to_string(), Value::Number(b.turns as f64)),
                ("inputTokens".to_string(), Value::Number(b.input_tokens as f64)),
                ("cacheReadTokens".to_string(), Value::Number(b.cache_read_tokens as f64)),
                ("weightedHitPct".to_string(), Value::Number((hit * 100.0).round() / 100.0)),
                ("ceiling2049Pct".to_string(), Value::Number((ceil * 100.0).round() / 100.0)),
                ("prefixAlignmentPct".to_string(), Value::Number((align * 100.0).round() / 100.0)),
            ])
        })
        .collect();

    let models_val: Vec<(String, Value)> = rep
        .models
        .iter()
        .map(|(k, m)| {
            (
                k.clone(),
                Value::Object(vec![
                    ("turns".to_string(), Value::Number(m.turns as f64)),
                    ("inputTokens".to_string(), Value::Number(m.input_tokens as f64)),
                    ("cacheReadTokens".to_string(), Value::Number(m.cache_read_tokens as f64)),
                    ("outputTokens".to_string(), Value::Number(m.output_tokens as f64)),
                ]),
            )
        })
        .collect();

    Value::Object(vec![
        ("sessions".to_string(), Value::Number(rep.sessions as f64)),
        ("mainSessions".to_string(), Value::Number(rep.main_sessions as f64)),
        ("subagentSessions".to_string(), Value::Number(rep.subagent_sessions as f64)),
        ("swarmSessions".to_string(), Value::Number(rep.swarm_sessions as f64)),
        ("llmTurns".to_string(), Value::Number(rep.turns as f64)),
        ("totalInputTokens".to_string(), Value::Number(rep.total_input_tokens as f64)),
        ("totalCacheReadTokens".to_string(), Value::Number(rep.total_cache_read_tokens as f64)),
        ("totalOutputTokens".to_string(), Value::Number(rep.total_output_tokens as f64)),
        (
            "weightedCacheHitPct".to_string(),
            Value::Number((rep.weighted_cache_hit_pct * 100.0).round() / 100.0),
        ),
        (
            "avgCacheHitPct".to_string(),
            Value::Number((rep.avg_cache_hit_pct * 100.0).round() / 100.0),
        ),
        (
            "sameModelPrefixAlignmentPct".to_string(),
            Value::Number((rep.same_model_prefix_alignment_pct * 100.0).round() / 100.0),
        ),
        ("turn1WarmHits".to_string(), Value::Number(rep.turn1_warm_hits as f64)),
        (
            "physical2049CeilingPct".to_string(),
            Value::Number((rep.physical_2049_ceiling_pct * 100.0).round() / 100.0),
        ),
        (
            "avoidableCacheLossPp".to_string(),
            Value::Number((rep.avoidable_cache_loss_pp * 100.0).round() / 100.0),
        ),
        (
            "uncachedDecomposition".to_string(),
            Value::Object(vec![
                ("t1ColdTokens".to_string(), Value::Number(rep.t1_cold_tokens as f64)),
                ("newContentDeltaTokens".to_string(), Value::Number(rep.new_content_delta_tokens as f64)),
                ("microTurn2049SurchargeTokens".to_string(), Value::Number(rep.micro_turn_2049_surcharge_tokens as f64)),
                ("microTurn2049Count".to_string(), Value::Number(rep.micro_turn_2049_count as f64)),
                ("modelSwitchColdTokens".to_string(), Value::Number(rep.model_switch_cold_tokens as f64)),
                ("modelSwitchCount".to_string(), Value::Number(rep.model_switch_count as f64)),
                ("asyncHydrogenCollapseTokens".to_string(), Value::Number(rep.async_hydrogen_collapse_tokens as f64)),
                ("asyncHydrogenCollapseCount".to_string(), Value::Number(rep.async_hydrogen_collapse_count as f64)),
                ("ttlCompactionOtherTokens".to_string(), Value::Number(rep.ttl_compaction_other_tokens as f64)),
                ("ttlCompactionOtherCount".to_string(), Value::Number(rep.ttl_compaction_other_count as f64)),
                ("conservationExactMatch".to_string(), Value::Bool(decomp_sum == rep.total_input_tokens)),
            ]),
        ),
        ("subagentIdleWaitSec".to_string(), Value::Number((rep.subagent_idle_wait_s * 10.0).round() / 10.0)),
        ("contextBuckets".to_string(), Value::Array(buckets_val)),
        ("modelTokenBreakdown".to_string(), Value::Object(models_val)),
    ])
}

fn print_markdown(rep: &BenchReport) {
    println!("# neon-fast-rs Gemini 4 Cache Physics Benchmark\n");
    println!("| Metric | Value |");
    println!("| :--- | ---: |");
    println!("| Sessions (main / subagent / swarm) | {} ({} / {} / {}) |", rep.sessions, rep.main_sessions, rep.subagent_sessions, rep.swarm_sessions);
    println!("| LLM turns | {} |", rep.turns);
    println!("| Weighted Cache Hit Rate | {:.2}% (in: {}, cache: {}, out: {}) |", rep.weighted_cache_hit_pct, rep.total_input_tokens, rep.total_cache_read_tokens, rep.total_output_tokens);
    println!("| Physical 2,049-Floor Ceiling | {:.2}% (avoidable gap: {:.2} pp) |", rep.physical_2049_ceiling_pct, rep.avoidable_cache_loss_pp);
    println!("| Same-Model Prefix Alignment (<=60s) | {:.2}% |", rep.same_model_prefix_alignment_pct);
    println!("| Turn-1 Cross-Session Warm Hits | {} / {} |", rep.turn1_warm_hits, rep.sessions);
    println!("| Decomp: Turn-1 Cold | {} tok |", rep.t1_cold_tokens);
    println!("| Decomp: New Content Delta | {} tok |", rep.new_content_delta_tokens);
    println!("| Decomp: <2,048 Micro-Turn Surcharge | {} tok ({} turns) |", rep.micro_turn_2049_surcharge_tokens, rep.micro_turn_2049_count);
    println!("| Decomp: Model Switch Cold | {} tok ({} switches) |", rep.model_switch_cold_tokens, rep.model_switch_count);
    println!("| Decomp: Hydrogen ~19K Async Collapse | {} tok ({} events) |", rep.async_hydrogen_collapse_tokens, rep.async_hydrogen_collapse_count);
    println!("| Decomp: TTL / Compaction / Other | {} tok ({} >=10k misses) |", rep.ttl_compaction_other_tokens, rep.ttl_compaction_other_count);
    if rep.subagent_idle_wait_s > 0.0 {
        println!("| Subagent Idle Wait Excluded | {:.1}s |", rep.subagent_idle_wait_s);
    }
    println!("\n| Context Bucket | Turns | Weighted Hit | 2,049-Floor Ceiling | Prefix Align |");
    println!("| :--- | ---: | ---: | ---: | ---: |");
    for b in &rep.buckets {
        let tot = b.input_tokens + b.cache_read_tokens;
        let hit = if tot > 0 { 100.0 * b.cache_read_tokens as f64 / tot as f64 } else { 0.0 };
        let ceil = if tot > 0 { 100.0 * (tot.saturating_sub(b.ceiling_input_tokens) as f64) / tot as f64 } else { 0.0 };
        let align = if b.align_prev_sum > 0 { 100.0 * b.align_cache_sum as f64 / b.align_prev_sum as f64 } else { 0.0 };
        println!("| {} | {} | {:.1}% | {:.1}% | {:.1}% |", b.label, b.turns, hit, ceil, align);
    }
}

pub fn run_bench_cli(args: &[String]) -> i32 {
    let mut use_local = false;
    let mut main_only = false;
    let mut as_json = false;
    let mut recent: Option<usize> = None;
    let mut targets: Vec<PathBuf> = Vec::new();

    let mut i = 0usize;
    if args.first().map(|s| s.as_str()) == Some("analyze") {
        i = 1;
    }
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "--local" => use_local = true,
            "--main-only" => main_only = true,
            "--json" => as_json = true,
            "--recent" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|v| v.parse::<usize>().ok()).filter(|&n| n > 0) else {
                    eprintln!("Error: --recent requires a positive integer");
                    return 1;
                };
                recent = Some(val);
            }
            _ if a.starts_with("--recent=") => {
                let raw = &a["--recent=".len()..];
                let Some(val) = raw.parse::<usize>().ok().filter(|&n| n > 0) else {
                    eprintln!("Error: --recent requires a positive integer");
                    return 1;
                };
                recent = Some(val);
            }
            "-h" | "--help" => {
                println!("Usage: neon-fast-rs bench analyze [--local] [--recent N] [--main-only] [--json] [paths...]");
                return 0;
            }
            _ if a.starts_with('-') => {
                eprintln!("Error: unknown option: {}", a);
                return 1;
            }
            _ => targets.push(PathBuf::from(a)),
        }
        i += 1;
    }

    if use_local {
        targets.extend(discover_local_brain_dirs());
    }
    if targets.is_empty() {
        eprintln!("Error: provide paths or --local");
        return 1;
    }

    let mut files = collect_transcript_files(&targets);
    files.sort_by(|a, b| b.1.cmp(&a.1));
    if let Some(n) = recent {
        files.truncate(n);
    }

    let workers = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(files.len().max(1));

    let chunk_size = (files.len() + workers - 1) / workers.max(1);
    let mut parsed_sessions: Vec<ParsedSession> = Vec::with_capacity(files.len());
    thread::scope(|s| {
        let mut handles = Vec::new();
        for chunk in files.chunks(chunk_size.max(1)) {
            handles.push(s.spawn(move || {
                chunk
                    .iter()
                    .filter_map(|(p, _)| parse_transcript_file(p))
                    .collect::<Vec<_>>()
            }));
        }
        for h in handles {
            if let Ok(mut list) = h.join() {
                parsed_sessions.append(&mut list);
            }
        }
    });

    let rep = analyze_sessions(&parsed_sessions, main_only);
    if as_json {
        println!("{}", report_to_json(&rep).to_json_pretty(2));
    } else {
        print_markdown(&rep);
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_6way_token_conservation_and_2049_physics() {
        let s = ParsedSession {
            kind: SessionKind::Main,
            turns: vec![
                TurnRecord {
                    model: "gemini-4-neon-high".into(),
                    input_tokens: 20_000,
                    cache_read_tokens: 0,
                    output_tokens: 500,
                    created_ms: Some(1000),
                    completed_ms: Some(5000),
                    has_plan_switch_tool: false,
                    between_plan_notice: false,
                    between_sys_wakeup_after_idle: false,
                },
                // Micro-turn <2048 triggers 2049 drop
                TurnRecord {
                    model: "gemini-4-neon-high".into(),
                    input_tokens: 3_049,
                    cache_read_tokens: 17_951,
                    output_tokens: 200,
                    created_ms: Some(10_000),
                    completed_ms: Some(12_000),
                    has_plan_switch_tool: true,
                    between_plan_notice: false,
                    between_sys_wakeup_after_idle: false,
                },
                // Cold switch to Hydrogen
                TurnRecord {
                    model: "gemini-4-hydrogen-high".into(),
                    input_tokens: 22_000,
                    cache_read_tokens: 0,
                    output_tokens: 300,
                    created_ms: Some(15_000),
                    completed_ms: Some(20_000),
                    has_plan_switch_tool: false,
                    between_plan_notice: true,
                    between_sys_wakeup_after_idle: false,
                },
                // Normal Hydrogen turn >=2048 delta
                TurnRecord {
                    model: "gemini-4-hydrogen-high".into(),
                    input_tokens: 12_000,
                    cache_read_tokens: 22_000,
                    output_tokens: 300,
                    created_ms: Some(25_000),
                    completed_ms: Some(30_000),
                    has_plan_switch_tool: false,
                    between_plan_notice: false,
                    between_sys_wakeup_after_idle: false,
                },
                // Hydrogen async [Message] collapse to ~19K
                TurnRecord {
                    model: "gemini-4-hydrogen-high".into(),
                    input_tokens: 21_000,
                    cache_read_tokens: 19_000,
                    output_tokens: 250,
                    created_ms: Some(40_000),
                    completed_ms: Some(45_000),
                    has_plan_switch_tool: false,
                    between_plan_notice: false,
                    between_sys_wakeup_after_idle: false,
                },
            ],
        };

        let rep = analyze_sessions(&[s], false);
        assert_eq!(rep.t1_cold_tokens, 20_000);
        assert_eq!(rep.micro_turn_2049_count, 1);
        assert_eq!(rep.micro_turn_2049_surcharge_tokens, 2_049);
        assert_eq!(rep.model_switch_count, 1);
        assert_eq!(rep.model_switch_cold_tokens, 21_000);
        assert_eq!(rep.async_hydrogen_collapse_count, 1);
        assert_eq!(rep.async_hydrogen_collapse_tokens, 15_000);
        let sum = rep.t1_cold_tokens
            + rep.new_content_delta_tokens
            + rep.micro_turn_2049_surcharge_tokens
            + rep.model_switch_cold_tokens
            + rep.async_hydrogen_collapse_tokens
            + rep.ttl_compaction_other_tokens;
        assert_eq!(sum, rep.total_input_tokens);
    }
}
