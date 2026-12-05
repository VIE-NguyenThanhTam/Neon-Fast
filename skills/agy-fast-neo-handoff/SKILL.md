---
name: agy-fast-neo-handoff
description: Write .agents/handoff.md at phase boundaries or suggest App Fork, CLI /fork, and /btw instead of mid-task /compact. Don't use for short single-phase tasks.
---

# Phase Handoff & Native Session Splitting (Neon 512K Window)

Gemini 4 Neon on Antigravity has a **512K-token** context window. Mid-task `/compact` drops line-level details and triggers re-reads. Keep the active session cache warm during an edit/verify phase, and split work deliberately using phase handoffs or Antigravity's native user shortcuts.

> Note: Slash commands (`/fork`, `/btw`, `/rewind`, `/context`, `/compact`) are **user-invoked chat shortcuts** — recommend the right command to the user rather than attempting to invoke it as a tool.

## Choose the Right Split

- **Phase boundary or `~250k–350k` tokens (hand off)**: Write `.agents/handoff.md`, stop, and recommend starting a fresh session before auto-compaction kicks in (on CLI, users can inspect window usage with `/context`). A concise handoff also primes Orchestrator's `Gemini 4 Neon` planner immediately on Turn 1 of the next session.
- **Parallel second track (suggest App `Fork` or CLI `/fork`)**: Recommend forking the conversation from the App (`Fork`) or CLI (`/fork`, alias `/branch`, or `/fork <project_id>` to continue in another project) so the new thread inherits current working state without polluting the main track (note: `/fork` clones conversation history, not Git checkout).
- **Read-only side lookup (suggest `/btw <question>`)**: Available on App, CLI, and IDE extensions — answers workspace-aware side questions in a read-only fork without interrupting the main thread or writing back to history.
- **Dead-end rollback (suggest CLI `/rewind` or App `Undo`)**: CLI `/rewind` (alias `/undo`) or App `Undo` reverts failed experimental turns cleanly instead of carrying broken error traces forward.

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

- `agy-fast-neo`'s `SessionStart` hook auto-detects fresh (<=14 days) `.agents/handoff.md` on Turn 1 of the next session (`[agy-fast handoff] ...`); files older than 14 days are automatically ignored.
- Keep `.agents/handoff.md` untracked in shared repos (or remove/archive it once consumed).
