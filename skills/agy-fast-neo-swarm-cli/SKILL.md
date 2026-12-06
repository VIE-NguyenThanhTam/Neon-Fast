---
name: agy-fast-neo-swarm-cli
description: Brief /swarm or /run-workflow workers, run agy-fast-neo via --cli in scripts/subagents, or call lazy agy-fast-neo_fast tools (incl. read_slices). Don't use for normal eager MCP calls.
---

# Swarm / Workflow Worker Briefs, Direct `--cli` & Lazy MCP Mode

Antigravity does not mount MCP tools, `rules/AGENTS.md`, or `SessionStart` snapshots into `/swarm` workers (note: idle `/swarm` workers consume 0 tokens while waiting on the board). Local `--cli` paths work for local `/swarm`, `/run-workflow`, and SSH host sessions; in isolated **Remote Agents** (`agy --remote-agent`), install per-project (`--project`) or wire into `.agents/environment.json` instead of relying on `~/.gemini/config/plugins/`.

## Briefing `/swarm` & `/run-workflow` Workers

Include these cues in codebase/QA worker briefs (`<plugin>` is the parent directory of this skill's `skills/agy-fast-neo-swarm-cli/SKILL.md` path):
1. Use parallel `read_file` (`<=800` lines/call; use `StartLine`/`EndLine` on large files) for small files and known ranges.
2. Batch multi-query searches, outlines, multi-file edits, and concurrent checks via direct `--cli` using `node "<plugin>/dist/mcp-server.mjs" --cli ...` (or `agy-fast-neo-mcp` if bin shims are installed).
3. Inspect rendered previews directly with `Neon` via `read_file` in clean contexts (or pin `@verifier` to `Gemini 4 Neon` in `/swarm`); avoid downgrading pixel/UI parity audits via `invoke_subagent` from Execution or `Model: "pro"`.

## Direct `--cli` Quick Reference

Run `--cli --help` for all flags. Per-query modifiers (`--path`, `--file-type`, `--output-mode`, etc.) precede their query:

```bash
node "<plugin>/dist/mcp-server.mjs" --cli search --path src --text "foo" --git "status --short"
node "<plugin>/dist/mcp-server.mjs" --cli outline src/a.ts src/b.ts
node "<plugin>/dist/mcp-server.mjs" --cli slice src/a.ts:1-60,90-120
node "<plugin>/dist/mcp-server.mjs" --cli edit --best-effort --verify "npm run typecheck" --from-file edits.json
node "<plugin>/dist/mcp-server.mjs" --cli check --compact "npm run typecheck" "npm test"
```

(`edit` also accepts `--json '<payload>'` and `--stdin <<'EOF'`.)

## Lazy `call_mcp_tool` Quick Schemas (use active `*_fast` `ServerName` from `<mcp_servers>`, e.g. `agy-fast-neo_fast` / `Neon_Fast_fast`)

Call `call_mcp_tool` directly without extra discovery turns (full cached schemas and `instructions.md` also live in `<appDataDir>/mcp/agy-fast-neo_fast/`):
- `read_slices`: `{ cwd?, outlines?: string[], slices?: [{ path, ranges: [[startLine, endLine]] }], lineRanges?: ["path:s-e,s2-e2"], maxChars?: 1000..8800 }` (`outlines` <=40; `slices`/`lineRanges` <=30; prefer `read_file` for >150 known lines)
- `batch_search`: `{ cwd?, queries: [{ type: "text"|"regex"|"glob"|"fuzzy"|"git", pattern, path?, glob?, fileType?, multiline?, outputMode?: "content"|"files_with_matches"|"count", sortBy?: "path"|"mtime", caseSensitive?, contextLines?: 0..10, maxResults?: 1..200 }], maxChars?: 500..8800 }`
- `apply_edits`: `{ cwd?, edits: [{ path, hunks?: [{ target, replacement, startLine?, endLine?, replaceAll? }], create?: string, overwrite?: boolean }], dryRun?, bestEffort?, diff?, verify?, verifyTimeoutSec?: 1..150, maxVerifyChars?: 300..7500 }`
- `quick_outline`: `{ cwd?, paths: string[], maxChars?: 1000..8800 }` (<=40)
- `run_checks`: `{ cwd?, commands: [{ name?, command, cwd?, timeoutSec? }], concurrency?: 1..8, timeoutSec?: 1..150, outputMode?: "compact"|"full", maxChars?: 500..8800 }`

- If `SessionStart` emits `[agy-fast compat] ... pass as JSON array string`, pass `apply_edits.edits` as a JSON array string.
- On nested-arg serialization corruption (`boolean`/`null`/empty `edits`), do not retry — fall back immediately to parallel `edit_file`/`write_file`.
