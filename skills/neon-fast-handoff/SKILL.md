---
name: neon-fast-handoff
description: Write .agents/handoff.md at phase boundaries or suggest App Fork, CLI /fork, and /btw instead of mid-task /compact. Don't use for short single-phase tasks.
---

# Phase Handoff & Native Session Splitting (Antigravity 512K Window)

In Google Antigravity, Gemini 4 Neon runs with a **512K-token** context window (vs. 1M in general API docs). Mid-task `/compact` breaks prompt caches, drops line-level details, and triggers file re-reads. Keep the active session cache warm during an edit/verify phase, and split work deliberately using phase handoffs or Antigravity's native user shortcuts.

> Note: Slash commands (`/fork`, `/btw`, `/rewind`, `/context`, `/compact`) are **user-invoked chat shortcuts** — recommend the right command to the user rather than attempting to invoke it as a tool.

## Choose the Right Split

- **Phase boundary or `~250k–300k` tokens (hand off)**: Target `~250k–300k` (`~50–58%` of Antigravity's `512K` window, matching the proportional `~50%` sweet spot well before `~490–512K` auto-compaction). `neon-fast`'s `PreInvocation` context guard fires one-shot `[neon-fast context]` alerts at `280K` (`~55%`) and `410K` (`~80%`) strictly on Planner turns in any Orchestrator pairing (silencing Executor turns including `Hydrogen`, `Neon Low`, and `Sonnet`) and on standalone `Neon`/`Carbon`/`Hydrogen` sessions, while staying silent in `-tiered` subagents. **Orchestrator read-only Plan Mode rule**: Planner cannot write `.agents/handoff.md` directly — Planner must include writing `.agents/handoff.md` as the final atomic Executor step via `exit_plan_mode`, then stop and recommend a fresh thread (`+ New Conversation`; CLI users can inspect usage with `/context`). A concise handoff primes Orchestrator's planner on Turn 1 of the next session (`~25K` clean context).
- **Orchestrator model pairings & thinking levels**: On Google AI Pro/Ultra, `Settings > Models > Orchestrator Settings` defaults to `Gemini 4 Neon` (Planner) + `Gemini 4 Hydrogen` (Executor), and supports `Gemini 4 Neon`/`Gemini 4 Carbon`/`Claude Opus 5.5` planners paired with `Gemini 4 Hydrogen`/`Gemini 4 Neon`/`Claude Sonnet 5.5` executors. Both Neon and Hydrogen offer 4 thinking levels: `Low`, `Medium` (default), `High`, and `Extra` (CLI `xhigh`). Pairing `Neon` + `Neon` at different thinking levels hands off between planner and executor as usual; identical thinking levels run directly without hand-off. On Gemini Enterprise / ADC, Orchestrator (`gemini-pro-orchestrator`) is locked to `Gemini 4 Carbon (High)` + `Gemini 4 Hydrogen (High)`.
- **Parallel second track (suggest App `Fork` or CLI `/fork`)**: In Antigravity App, use **`Fork`** (or Software Engineering layout's worktree fork) to clone the conversation thread cleanly without polluting the main track; on CLI, `/fork` (alias `/branch`, or `/fork <project_id>` to continue in another project) clones the conversation without branching your local Git checkout.
- **Read-only side lookup (suggest App `Side Question` or `/btw <question>`)**: Answers workspace-aware side questions without adding to main history (Antigravity App `v2.32+` supports multi-turn `Side Question` tabs and `v2.33+` `Insert into main conversation`). Caveats: read-only is a model-level instruction (not a sandbox lock); on CLI, `/btw` has no follow-ups, auto-denies tools requiring approval, and is unavailable in headless `-p` or Remote Agents.
- **Dead-end rollback (suggest App `Undo` or CLI `/rewind`)**: Reverts failed turns cleanly instead of carrying broken error traces. Antigravity App `Undo` offers an optional `Revert file changes` checkbox; warning: **CLI `/rewind` (`/undo`) always reverts both conversation history AND file changes on disk**.

## Orchestrator >=95% Cache Hit Rate Rules

Per Google Antigravity's benchmarks (`antigravity.google/blog/autonomous-codebase-optimization-with-teamwork/`), uncached input costs **20x** more than cached reads (`$1.50` vs `$0.075` per 1M tokens on Hydrogen). Protect KV prefix reuse across both trajectories:
1. **Keep initial Plan Mode `<=35–40K` (`<=4` turns) before first `exit_plan_mode`**: `Hydrogen` starts cold at `cache=0` (`20x` uncached cost) and re-prefills every token loaded during initial planning (`PreInvocation` fires `[neon-fast cache]` once at `45K` as a safety rail). Use `quick_outline`/`batch_search` or `research` subagents before `read_file`.
2. **Clear the `2,048`-token serving floor**: Every Gemini 4 cached turn leaves `>=2,049` uncached tokens (`delta < 2,048` drops `2,049` from cache). Batch cohesive ops (`~2–5K` new tokens) and return from `[plan review]` in `<60s` (`100%` KV cache retention vs expiry past `60s`).
3. **Never background `run_command` (`>8s`) or `invoke_subagent` on `Hydrogen`**: Async `[Message]` task wakeups collapse `Hydrogen`'s cache back to `~19K` (`0%` on conversation turns) vs `97.9%` retention on synchronous `run_checks` (`<=45s`).
4. **Same-Model Collapse (`v2.36.0+`) for multi-round visual/interactive loops**: Setting `Gemini 4 Neon` + `Gemini 4 Neon` at identical thinking level in `Settings > Models > Orchestrator Settings` runs a single trajectory with zero hand-off cache misses.

## Compact `.agents/handoff.md` Template (<=80 lines)

```markdown
# Handoff: <short task title>

## Goal & Current Phase
- Goal: ...
- Completed phase: ... -> Next phase: ...

## Verified Decisions & Constraints
- ...

## Active Files & Exact Symbols / Line Ranges
- `path/to/file.ts#L10-L45`: why it matters

## Verification State
- Commands run + exact results (pass/fail)
- Git branch & dirty state

## Next Concrete Steps & Open Questions
1. ...
```

## Hygiene

- `neon-fast`'s `SessionStart` hook auto-detects fresh (<=14 days) `.agents/handoff.md` on Turn 1 of the next session (`[neon-fast handoff] ...`); files older than 14 days are automatically ignored.
- Keep `.agents/handoff.md` untracked in shared repos (or remove/archive it once consumed).
