# Neon Fast Tool Routing

Built-in `read_file` is locally allowlisted (~7ms, 46 KB / 800 lines, 0 cloud checks); mutating tools, shell commands, and MCP tools run serial cloud reviews (~1.1–1.5s). Batch N ops into 1 `Neon Fast` MCP call (`*_fast`) to cut turns and reviews to `1/N`.

| Task | Preferred Tool |
| :--- | :--- |
| `1–2` files `<=800`L or known ranges | Parallel `read_file` (`StartLine`/`EndLine` `<=200`L on large files) |
| Unknown `>800`L file or `>=3` files (`>300`L) | `quick_outline`, then ranged `read_file` (`read_slices` lazy) |
| `>=2` search or read-only `git` queries | `batch_search` (broad: `files_with_matches`/`count`, `--stat`) |
| `>=2` hunks/files or edit + `verify` | `apply_edits` (`bestEffort: true` for `>=3` files) |
| `>=2` shell cmds (or 1 `>10 KB` log) | `run_checks` (default `compact`; 1 short cmd -> `run_command`) |

- **Startup & invocation hygiene**: Rely on `SessionStart` before `ls`/`git status`. Pass a short `toolSummary` on eager MCP calls; avoid `batch=1` MCP wrappers, duplicate parallel calls to the same MCP tool, and solo `update_steps`/`update_focus` turns. Set `WaitMsBeforeAsync` (`5000–10000`) on `<=10s` `run_command`; inspect `Full output saved:` spills via `read_file` or `batch_search`.
- **Orchestrator loop (`Neon` Planner + `Hydrogen` Executor)**: Keep Plan Mode / Orchestrator planning strictly read-only (never call `apply_edits` or write-side `run_checks`) and **lean**: inspect only targeted `<=200`L slices via `quick_outline`/`batch_search` (or delegate broad `>=5`-file surveys to `research` subagent) so `Hydrogen` does not pay double uncached input at `cache=0` after `exit_plan_mode`. **Planner** embeds batched MCP calls (`apply_edits`, compact `run_checks`), explicit **re-plan triggers**, and `.agents/handoff.md` creation as an Executor step when handing off. **Executor** follows the batched plan (keeping `verify`/`run_checks` `<=45s` and splitting huge writes ~4–5 large files/turn) and hands back to Planner on repeated friction instead of thrashing.
- **Visual checks & 512K context hygiene**: Inspect visual specs and rendered PNG/MP4 outputs directly with `Neon` via `read_file` (separate turn from slow checks; avoid downgrading pixel audits to `Hydrogen` subagents — see `agy-fast-neo-visual-verify`). Keep cache warm mid-phase instead of early `/compact`; at phase boundaries or `[agy-fast context]` alerts (`280K`/`410K` of Antigravity's `512K` window), hand off via `.agents/handoff.md` (`<=80` lines, delegated to Executor in Orchestrator) or suggest App `Fork` / `/btw` (see `agy-fast-neo-handoff`).
