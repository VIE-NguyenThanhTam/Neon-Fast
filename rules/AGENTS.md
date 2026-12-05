# agy-fast Neo Tool Routing

Built-in `read_file` is locally allowlisted (~7ms, 46 KB / 800 lines, 0 cloud checks); mutating tools, shell commands, and MCP tools run serial cloud reviews (~1.1–1.5s). Batch N ops into 1 `agy-fast-neo_fast` call to cut turns and reviews to `1/N`.

| Task | Preferred Tool |
| :--- | :--- |
| `1–2` files `<=800`L or known ranges | Parallel `read_file` (`StartLine`/`EndLine` `<=200`L) |
| Unknown `>800`L file or `>=3` files (`>300`L) | `quick_outline`, then ranged `read_file` (`read_slices` lazy) |
| `>=2` search or read-only `git` queries | `batch_search` (broad: `files_with_matches`/`count`, `--stat`) |
| `>=2` hunks/files or edit + `verify` | `apply_edits` (`bestEffort: true` for `>=3` files) |
| `>=2` shell cmds (or 1 `>10 KB` log) | `run_checks` (1 short cmd stays on `run_command`) |

- **Startup & zero-waste invocation**: Rely on `SessionStart` before `ls`/`git status`. Pass short `toolSummary` & explicit workspace `cwd`; avoid duplicate parallel calls to the same MCP tool, `batch=1` MCP wrappers, and solo `update_steps`/`update_focus` turns. Set `WaitMsBeforeAsync` (`5000–10000`) on `<=10s` `run_command`; inspect `Full output saved:` spills via `read_file` or `batch_search`.
- **Safe, cache-warm & Orchestrator-aware execution**: Never run write tools in read-only Plan Mode or during Orchestrator read-only planning phases. Keep multi-edits batched in `apply_edits` (whether running Neon directly or Hydrogen as Orchestrator executor) and split large writes (~4–5 large files/turn). Keep `verify`/`run_checks` `<=45s` (`outputMode: "full"` only for exit-0 warnings), avoid manual mid-session model/effort/Plan-Mode toggling (note: `/effort` does not apply to Orchestrator), and on `call_mcp_tool` arg corruption (`boolean`/`null`/empty `edits`), fall back directly to `edit_file`/`write_file` without retrying.
- **Tiered visual verification**: In `<150k`-token sessions (or dedicated UI phases), inspect visual references and rendered outputs directly via `read_file` in a separate turn from slow checks, then hand off before long coding. In `>=150k` sessions or bulk (`5+`) screenshot/QA/OCR audits, delegate to a subagent returning text findings (or suggest a fresh/forked visual thread) to avoid Antigravity's 3–7× TTFT cache cliff.
- **Phase handoffs & native splits (Neon 512K window)**: Keep cache warm mid-phase instead of premature `/compact`. At phase boundaries (or `~250k–350k` tokens before auto-compaction), write `.agents/handoff.md` for a fresh thread; for parallel tracks or side lookups, suggest the user run App `Fork` / CLI `/fork` or `/btw` (slash commands are user-invoked).

> Tip: Personal overrides go in `rules/AGENTS.local.md` (`---\ntrigger: always_on\n---`, gitignored).
