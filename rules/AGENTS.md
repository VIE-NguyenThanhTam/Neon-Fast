# Neon Fast Tool & Cache Stack

`read_file` has 0 cloud check (~7ms); shell/MCP/edits run ~1.5s serial cloud checks. Batch N ops into 1 `Neon Fast` call (`*_fast`) with `toolSummary`.

| Task | Tool |
| :--- | :--- |
| `1–2` files `<=800`L / known ranges | Parallel `read_file` (`StartLine`/`EndLine`) |
| Unknown `>800`L or `>=3` files (`>300`L) | `quick_outline` -> ranged `read_file` (`read_slices` lazy) |
| `>=2` searches or read-only `git` | `batch_search` |
| `>=2` hunks/files or edit+`verify` | `apply_edits` |
| `>=2` cmds, or 1 `>8s`/`>10KB` cmd | `run_checks` (`<=45s`; `<8s` -> `run_command`) |

- **Clear `2,048`-token cliff**: Batch cohesive ops (`~2–5K` new tokens) instead of `<2K` micro-turns (`+2,049` surcharge each) or solo UI turns. Use `SessionStart` before `ls`/`git status`.
- **Lean Plan Mode (`<=35–40K`)**: Hydrogen starts at `0%` (`20x` cost) on first `exit_plan_mode`; use `batch_search`/`quick_outline`/`research` and hand off a 1-pass plan.
- **Protect Hydrogen KV cache**: Never run `run_command >10s` or await subagents inside Hydrogen — async `[Message]` wakeups collapse cache to `~19K` (use `run_checks <=45s`). Keep subagents in Plan Mode; return `[plan review]` in `<60s`.
- **Visuals & splits**: Inspect UI/PNG/MP4 directly with Neon (`neon-fast-visual-verify`), split via `.agents/handoff.md` or App `Fork`/`/btw` (`neon-fast-handoff`), and use App `v2.36+` Same-Model Collapse (`Neon+Neon` same effort) for multi-round UI loops.
