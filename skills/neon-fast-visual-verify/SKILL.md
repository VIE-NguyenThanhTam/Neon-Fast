---
name: neon-fast-visual-verify
description: Inspect visual specs and rendered UI, SVG, chart, or browser PNG/MP4 outputs directly with Neon via read_file before finishing. Don't use for backend-only changes.
---

# Visual Guidance & Verification (Orchestrator & Neon)

Text logs never catch clipped labels, broken alignment, janky motion, or dead controls. Match verification to what the task actually requires whenever layout, interactions, graphics, or motion matter.

## Workflow

1. **Read visual references directly**: When the user shares screenshots, mockups, or short recordings, inspect them directly via `read_file` rather than translating layouts into long CSS prose.
2. **Match verification to the failure mode (`<150k` or dedicated UI phase)**:
   - **Interactive flows & state** (clicks, forms, navigation, controls): static screenshots are never sufficient — run real end-to-end interaction checks (Playwright E2E assertions via `run_checks` `<=45s` verifying real DOM/state + `0` console/network errors, or the `browser` subagent from `Neon` Plan Mode / phase boundaries — never mid-execution on `Hydrogen` where async `[Message]` wakeups wipe KV cache).
   - **Motion, 3D & animations**: record actual video (`.webm`/`.mp4`) via Playwright/`capture.mjs` in `run_checks` `<=45s` rather than relying on static frames alone.
   - **Static layout & styling**: capture crisp `.png` screenshots.
   - **Always inspect with `Gemini 4 Neon`**: open every rendered PNG/WebM/MP4 directly on **`Gemini 4 Neon`** via `read_file` to verify layout, contrast, alignment, and smooth motion before reporting done. Never let `Hydrogen` self-sign-off on visual/motion checks (hand back via `enter_plan_mode` or `.agents/handoff.md`), and never delegate pixel/UI audits to `invoke_subagent` during Execution or with `Model: "pro"` (both run on `Hydrogen`).
3. **Orchestrator 2-Phase Visual Audit (protect cache & keep full Neon vision)**:
   - Separate `read_file(media)` turns from slow `run_checks`/build commands so inter-turn gaps stay under 60s.
   - **Phase 1 (Build + Capture):** `Neon` plans (including E2E assertions + PNG/WebM/MP4 capture via `run_checks` `<=45s` + writing `.agents/handoff.md` with exact media paths as the final step) → `Hydrogen` implements code, runs tests/captures, writes `.agents/handoff.md`, and stops cleanly without self-signing-off on visuals.
   - **Phase 2 (Clean-Context `Neon` Audit + Fix):** In a fresh thread (`+ New Conversation`) or App `Fork`, `SessionStart` surfaces `.agents/handoff.md` at `~25K` → **Turn 1 (`Neon` read-only Plan Mode)** inspects every PNG/WebM/MP4 directly with full `Neon` vision and hands an exact fix plan to `Hydrogen`.
   - For heavy multi-round UI/3D polish loops needing zero `Neon <-> Hydrogen` hand-off misses, Antigravity App `v2.36.0+` Same-Model Collapse (`Gemini 4 Neon` + `Gemini 4 Neon` at identical thinking level) runs as a single trajectory, or use `/swarm` with `@verifier` pinned to `Gemini 4 Neon`.
