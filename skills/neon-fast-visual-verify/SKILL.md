---
name: neon-fast-visual-verify
description: Inspect visual specs and rendered UI, SVG, chart, or browser PNG/MP4 outputs directly with Neon via read_file before finishing. Don't use for backend-only changes.
---

# Visual Guidance & Verification (Orchestrator & Neon)

Text logs never catch clipped labels, wrapped text, broken alignment, or contrast issues. Use visual inputs and direct rendered checks whenever layout, graphics, or UI fidelity matter.

## Workflow

1. **Read visual references directly**: When the user shares screenshots, mockups, or short recordings, inspect them directly via `read_file` rather than translating layouts into long CSS prose.
2. **Render and inspect your own output (`<150k` or dedicated UI phase)**:
   - Render the actual artifact (invoke the `browser` subagent from `Neon` Plan Mode or phase boundaries — never mid-execution on `Hydrogen` where async `[Message]` wakeups wipe KV cache — or run Playwright/`capture.mjs`/SVG-to-PNG scripts synchronously via `run_checks` `<=45s` rather than `run_command`).
   - Open the rendered PNG/MP4 directly with **`Gemini 4 Neon`** via `read_file` and verify spacing, alignment, contrast, zero clipped/overlapping labels, and clean typography before reporting done.
   - **Never delegate pixel/UI parity audits to `invoke_subagent` during Execution or with `Model: "pro"`**: Executor `inherit` runs on `Hydrogen` and `Model: "pro"` maps to `Hydrogen-tiered`, degrading visual inspection accuracy.
3. **Orchestrator 2-Phase Visual Audit (protect cache & keep full Neon vision)**:
   - Separate `read_file(image)` turns from slow `run_checks`/build commands so inter-turn gaps stay under 60s.
   - **Phase 1 (Build + Capture):** `Neon` plans (including capture via `run_checks` `<=45s` + writing `.agents/handoff.md` with exact PNG/MP4 paths as the final step) → `Hydrogen` implements code, runs tests, captures crisp 1:1 Gallery PNG/MP4 outputs, writes `.agents/handoff.md`, and stops cleanly.
   - **Phase 2 (Clean-Context `Neon` Audit + Fix):** In a fresh thread (`+ New Conversation`) or App `Fork`, `SessionStart` surfaces `.agents/handoff.md` at `~25K` → **Turn 1 (`Neon` read-only Plan Mode)** inspects every PNG/MP4 directly with full `Neon` vision and hands an exact pixel-fix plan to `Hydrogen`.
   - For heavy multi-round UI/3D polish loops needing zero `Neon <-> Hydrogen` hand-off misses, Antigravity App `v2.36.0+` Same-Model Collapse (`Gemini 4 Neon` + `Gemini 4 Neon` at identical thinking level) runs as a single trajectory, or use `/swarm` with `@verifier` pinned to `Gemini 4 Neon`.
