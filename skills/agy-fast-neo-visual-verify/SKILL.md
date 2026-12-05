---
name: agy-fast-neo-visual-verify
description: Inspect visual specs and rendered UI, SVG, chart, or browser outputs directly via read_file before finishing. Don't use for backend-only changes.
---

# Visual Guidance & Verification

Text logs never catch clipped labels, wrapped text, broken alignment, or contrast issues. Use visual inputs and direct rendered checks whenever layout, graphics, or UI fidelity matter.

## Workflow

1. **Read visual references directly**: When the user shares screenshots, mockups, or short recordings, inspect them directly via `read_file` rather than translating layouts into long CSS prose.
2. **Render and inspect your own output (`<150k` or dedicated UI phase)**:
   - Render the actual artifact (invoke the `browser` subagent — built-in browser on App `v2.30+` personal accounts, or local Chrome `v144+` via Chrome DevTools MCP on CLI & Business/Enterprise; users can also trigger `/browser` — or use Playwright capture, SVG-to-PNG rasterization, or clip frames).
   - Open the rendered PNG/clip directly via `read_file` and verify spacing, alignment, contrast, zero clipped/overlapping labels, and clean typography before reporting done.
3. **Protect prompt cache & TTFT (628-session telemetry)**:
   - Separate `read_file(image)` turns from slow `run_checks`/build commands so inter-turn gaps stay under 60s.
   - When transitioning from a visual-iteration phase into long multi-file backend coding, write `.agents/handoff.md` (`agy-fast-neo-handoff`) and start a clean thread instead of carrying image history forward.
   - In **`>=150k`-token** coding sessions or **bulk multi-image QA/OCR audits (`5+` screenshots)**, delegate visual inspection to a subagent returning concise text findings (or suggest App `Fork` / CLI `/fork` or a clean visual thread) to avoid Antigravity's 2× zero-cache miss rate and 40–97s TTFT cliff.
