import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { evaluateContextGuard } from "../src/utils/context-guard.js";

const PRE_INVOCATION_DIST = path.resolve(process.cwd(), "dist", "pre-invocation.mjs");

function runPreInvocationCli(
  stdinJson: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PRE_INVOCATION_DIST], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("pre-invocation hook timed out"));
    }, 5000);
    timer.unref();
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(stdinJson);
  });
}

describe("PreInvocation context guard", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "neon-fast-ctxguard-"));
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("stays silent below 280K, silences Hydrogen at 285K in Orchestrator, warns Neon once, rescues at 415K, and resets post-compaction", async () => {
    const cacheDir = path.join(tmpDir, "cache");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NEON_FAST_CACHE_DIR: cacheDir,
    };
    const transcriptPath = path.join(tmpDir, "transcript.jsonl");
    const convId = "conv-orchestrator-1";

    // 1. Under 280K -> silent
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 20_000,
          cache_read_tokens: 200_000,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: convId, transcriptPath, modelName: "gemini-4-neon-high", invocationNum: 2 },
        { env },
      ),
      null,
    );

    // 2. Orchestrator crosses 285K on Hydrogen Executor -> silenced (waits for Neon Planner)
    await fs.appendFile(
      transcriptPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 10_000,
          cache_read_tokens: 210_000,
          tool_calls: [{ name: "exit_plan_mode", args: {} }],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-hydrogen-high",
          input_tokens: 15_000,
          cache_read_tokens: 270_000,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: convId, transcriptPath, modelName: "gemini-4-hydrogen-high", invocationNum: 5 },
        { env },
      ),
      null,
    );

    // 3. Control returns to Neon Planner at 285K via [plan review] -> fires Tier 1 once
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        content: "[plan review] Plan mode is on: this turn runs on the planning model.",
      }) + "\n",
      "utf8",
    );
    const warnEval = await evaluateContextGuard(
      { conversationId: convId, transcriptPath, modelName: "gemini-4-neon-high", invocationNum: 6 },
      { env },
    );
    assert.ok(warnEval);
    assert.equal(warnEval.tier, 1);
    assert.match(warnEval.message, /\[neon-fast context\] 285K\/512K \(56%\)/);
    assert.match(warnEval.message, /exit_plan_mode/);
    assert.match(warnEval.message, /Plan mode is read-only/i);

    // 4. Subsequent turn at 310K stays silent (no repeated prefix bloat)
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 10_000,
        cache_read_tokens: 300_000,
      }) + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: convId, transcriptPath, modelName: "gemini-4-neon-high", invocationNum: 7 },
        { env },
      ),
      null,
    );

    // 5. Critical 415K stays strict Planner-Only: Hydrogen Executor returns null, Neon Planner fires once
    await fs.appendFile(
      transcriptPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 10_000,
          cache_read_tokens: 310_000,
          tool_calls: [{ name: "exit_plan_mode", args: {} }],
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "Plan mode is off: this turn runs on the execution model.",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-hydrogen-high",
          input_tokens: 15_000,
          cache_read_tokens: 400_000,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: convId, transcriptPath, modelName: "gemini-4-hydrogen-high", invocationNum: 8 },
        { env },
      ),
      null,
    );
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        content: "[plan review] Plan mode is on: this turn runs on the planning model.",
      }) + "\n",
      "utf8",
    );
    const critEval = await evaluateContextGuard(
      { conversationId: convId, transcriptPath, modelName: "gemini-4-neon-high", invocationNum: 9 },
      { env },
    );
    assert.ok(critEval);
    assert.equal(critEval.tier, 2);
    assert.match(critEval.message, /\[neon-fast context\] CRITICAL 415K\/512K \(81%\)/);
    assert.match(critEval.message, /exit_plan_mode/);
    assert.match(critEval.message, /Plan mode is read-only/i);
    assert.equal(
      await evaluateContextGuard(
        { conversationId: convId, transcriptPath, modelName: "gemini-4-neon-high", invocationNum: 10 },
        { env },
      ),
      null,
    );

    // 6. Post-compaction drop resets watermark epoch so 290K warns again
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 28_000,
        cache_read_tokens: 0,
      }) + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: convId, transcriptPath, modelName: "gemini-4-neon-high", invocationNum: 10 },
        { env },
      ),
      null,
    );
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 10_000,
        cache_read_tokens: 280_000,
      }) + "\n",
      "utf8",
    );
    const postCompactWarn = await evaluateContextGuard(
      { conversationId: convId, transcriptPath, modelName: "gemini-4-neon-high", invocationNum: 11 },
      { env },
    );
    assert.ok(postCompactWarn);
    assert.equal(postCompactWarn.tier, 1);

    // 7. Disabled via NEON_FAST_CONTEXT_GUARD=0
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-disabled", transcriptPath, modelName: "gemini-4-neon-high", invocationNum: 11 },
        { env: { ...env, NEON_FAST_CONTEXT_GUARD: "0" } },
      ),
      null,
    );

    // 8. Fails open on missing transcript or initialNumSteps <= 1; fires on multi-turn invocationNum === 0 at >=280K
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-missing", transcriptPath: path.join(tmpDir, "missing.jsonl"), modelName: "gemini-4-neon-high", invocationNum: 2 },
        { env },
      ),
      null,
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-empty-turn0", transcriptPath: path.join(tmpDir, "empty.jsonl"), modelName: "gemini-4-neon-high", invocationNum: 0 },
        { env },
      ),
      null,
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-step1", transcriptPath, modelName: "gemini-4-neon-high", invocationNum: 0, initialNumSteps: 1 },
        { env },
      ),
      null,
    );
    const turn0Followup = await evaluateContextGuard(
      { conversationId: "conv-turn0-followup", transcriptPath, modelName: "gemini-4-neon-high", invocationNum: 0, initialNumSteps: 12 },
      { env },
    );
    assert.ok(turn0Followup);
    assert.equal(turn0Followup.tier, 1);
  });

  it("runs compiled dist/pre-invocation.mjs end-to-end and fails open on malformed input", async () => {
    const badRes = await runPreInvocationCli("not-json");
    assert.equal(badRes.code, 0);
    assert.deepEqual(JSON.parse(badRes.stdout.trim()), {});

    const transcriptPath = path.join(tmpDir, "live-transcript.jsonl");
    await fs.writeFile(
      transcriptPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 20_000,
        cache_read_tokens: 270_000,
      }) + "\n",
      "utf8",
    );
    const env = { ...process.env, NEON_FAST_CACHE_DIR: path.join(tmpDir, "cli-cache") };
    const hitRes = await runPreInvocationCli(
      JSON.stringify({
        conversationId: "cli-smoke-1",
        transcriptPath,
        modelName: "gemini-4-neon-high",
        invocationNum: 3,
        hookEventName: "PreInvocation",
      }),
      env,
    );
    assert.equal(hitRes.code, 0);
    const parsed = JSON.parse(hitRes.stdout.trim()) as {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
    };
    assert.match(
      parsed.injectSteps?.[0]?.systemMessage?.systemMessage || "",
      /\[neon-fast context\] 290K\/512K \(57%\)/,
    );
    assert.doesNotMatch(
      parsed.injectSteps?.[0]?.systemMessage?.systemMessage || "",
      /exit_plan_mode/,
    );
  });

  it("enforces strict Planner-Only gating across >64KB Hydrogen tool logs and modelName='auto'", async () => {
    const cacheDir = path.join(tmpDir, "cache-auto");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NEON_FAST_CACHE_DIR: cacheDir,
    };
    const transcriptPath = path.join(tmpDir, "long-hydrogen-transcript.jsonl");
    const convId = "conv-long-hydrogen-auto";
    const genericFiller = JSON.stringify({
      type: "GENERIC",
      source: "MODEL",
      content: "x".repeat(4000),
    });

    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 20_000,
          cache_read_tokens: 200_000,
          tool_calls: [{ name: "exit_plan_mode", args: {} }],
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "Plan mode is off: this turn runs on the execution model.",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-hydrogen-high",
          input_tokens: 15_000,
          cache_read_tokens: 270_000,
        }),
        // Push exit_plan_mode & Neon completely outside the last 64 KB tail
        ...Array.from({ length: 20 }, () => genericFiller),
      ].join("\n") + "\n",
      "utf8",
    );

    // Explicitly Hydrogen and "auto" both stay silent during long Hydrogen streak at 285K
    assert.equal(
      await evaluateContextGuard(
        { conversationId: convId, transcriptPath, modelName: "gemini-4-hydrogen-high", invocationNum: 25 },
        { env },
      ),
      null,
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: convId, transcriptPath, modelName: "auto", invocationNum: 26 },
        { env },
      ),
      null,
    );

    // Same streak raised to 415K: both Hydrogen and "auto" remain silent
    await fs.appendFile(
      transcriptPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-hydrogen-high",
          input_tokens: 15_000,
          cache_read_tokens: 400_000,
        }),
        ...Array.from({ length: 20 }, () => genericFiller),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: convId, transcriptPath, modelName: "gemini-4-hydrogen-high", invocationNum: 45 },
        { env },
      ),
      null,
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: convId, transcriptPath, modelName: "auto", invocationNum: 46 },
        { env },
      ),
      null,
    );

    // Lower back to 285K and simulate [plan review] returning control to Neon Planner with modelName="auto"
    const warnTranscriptPath = path.join(tmpDir, "plan-review-auto.jsonl");
    await fs.writeFile(
      warnTranscriptPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-hydrogen-high",
          input_tokens: 15_000,
          cache_read_tokens: 270_000,
          tool_calls: [{ name: "enter_plan_mode", args: {} }],
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "[plan review] Plan mode is on: this turn runs on the planning model.",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const reviewConvId = "conv-plan-review-auto";
    const tier1Auto = await evaluateContextGuard(
      { conversationId: reviewConvId, transcriptPath: warnTranscriptPath, modelName: "auto", invocationNum: 47 },
      { env },
    );
    assert.ok(tier1Auto);
    assert.equal(tier1Auto.tier, 1);
    assert.match(tier1Auto.message, /\[neon-fast context\] 285K\/512K \(56%\)/);
    assert.equal(
      await evaluateContextGuard(
        { conversationId: reviewConvId, transcriptPath: warnTranscriptPath, modelName: "auto", invocationNum: 48 },
        { env },
      ),
      null,
    );

    // After exit_plan_mode back to Executor at 415K, "auto" is silenced again
    await fs.appendFile(
      warnTranscriptPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 15_000,
          cache_read_tokens: 400_000,
          tool_calls: [{ name: "exit_plan_mode", args: {} }],
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "Plan mode is off: this turn runs on the execution model.",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: reviewConvId, transcriptPath: warnTranscriptPath, modelName: "auto", invocationNum: 49 },
        { env },
      ),
      null,
    );

    // New USER_INPUT always starts on Planner: "auto" triggers Tier 2 CRITICAL once
    await fs.appendFile(
      warnTranscriptPath,
      JSON.stringify({
        type: "USER_INPUT",
        content: "continue",
      }) + "\n",
      "utf8",
    );
    const tier2Auto = await evaluateContextGuard(
      { conversationId: reviewConvId, transcriptPath: warnTranscriptPath, modelName: "auto", invocationNum: 50 },
      { env },
    );
    assert.ok(tier2Auto);
    assert.equal(tier2Auto.tier, 2);
    assert.match(tier2Auto.message, /\[neon-fast context\] CRITICAL 415K\/512K \(81%\)/);
  });

  it("handles >64KB single trailing lines, Neon High + Neon Low Orchestrator, standalone Hydrogen, -tiered exclusion, and >300KB streaks", async () => {
    const cacheDir = path.join(tmpDir, "cache-edge-cases");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NEON_FAST_CACHE_DIR: cacheDir,
    };

    // 1. Single trailing line > 64 KB at tail of transcript.jsonl
    const bigLineTranscript = path.join(tmpDir, "big-last-line.jsonl");
    const hugeLine = JSON.stringify({
      type: "GENERIC",
      source: "MODEL",
      content: "y".repeat(80_000),
    });
    await fs.writeFile(
      bigLineTranscript,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 20_000,
          cache_read_tokens: 270_000,
        }),
        hugeLine,
      ].join("\n") + "\n",
      "utf8",
    );
    const bigLineRes = await evaluateContextGuard(
      { conversationId: "conv-big-line", transcriptPath: bigLineTranscript, modelName: "gemini-4-neon-high", invocationNum: 4 },
      { env },
    );
    assert.ok(bigLineRes);
    assert.equal(bigLineRes.tier, 1);

    // 2. Orchestrator (Neon High + Neon Low): Neon Low in exec_mode is silenced; [plan review] Neon High fires once
    const neonLowTranscript = path.join(tmpDir, "neon-low-orch.jsonl");
    await fs.writeFile(
      neonLowTranscript,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 20_000,
          cache_read_tokens: 260_000,
          tool_calls: [{ name: "exit_plan_mode", args: {} }],
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "Plan mode is off: this turn runs on the execution model.",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-low",
          input_tokens: 15_000,
          cache_read_tokens: 275_000,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-neon-low", transcriptPath: neonLowTranscript, modelName: "gemini-4-neon-low", invocationNum: 5 },
        { env },
      ),
      null,
    );
    await fs.appendFile(
      neonLowTranscript,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        content: "[plan review] Plan mode is on: this turn runs on the planning model.",
      }) + "\n",
      "utf8",
    );
    const neonHighReview = await evaluateContextGuard(
      { conversationId: "conv-neon-low", transcriptPath: neonLowTranscript, modelName: "gemini-4-neon-high", invocationNum: 6 },
      { env },
    );
    assert.ok(neonHighReview);
    assert.equal(neonHighReview.tier, 1);
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-neon-low", transcriptPath: neonLowTranscript, modelName: "gemini-4-neon-high", invocationNum: 7 },
        { env },
      ),
      null,
    );

    // 3. Standalone gemini-4-hydrogen-high (no Orchestrator markers) fires Tier 1 cleanly
    const standaloneHydroTranscript = path.join(tmpDir, "standalone-hydro.jsonl");
    await fs.writeFile(
      standaloneHydroTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "implement feature" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-hydrogen-high",
          input_tokens: 20_000,
          cache_read_tokens: 270_000,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const hydroRes = await evaluateContextGuard(
      { conversationId: "conv-standalone-hydro", transcriptPath: standaloneHydroTranscript, modelName: "gemini-4-hydrogen-high", invocationNum: 8 },
      { env },
    );
    assert.ok(hydroRes);
    assert.equal(hydroRes.tier, 1);

    // 4. -tiered subagent exclusion (explicit and auto)
    const tieredTranscript = path.join(tmpDir, "tiered-subagent.jsonl");
    await fs.writeFile(
      tieredTranscript,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 20_000,
        cache_read_tokens: 270_000,
      }) + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-tiered-explicit", transcriptPath: tieredTranscript, modelName: "gemini-4-hydrogen-tiered-high", invocationNum: 3 },
        { env },
      ),
      null,
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-tiered-auto", transcriptPath: tieredTranscript, modelName: "auto", invocationNum: 4 },
        { env },
      ),
      null,
    );

    // 5. Long >300 KB Hydrogen streak past tail buffer in Orchestrator (cold state, head probe detects Orchestrator)
    const hugeStreakTranscript = path.join(tmpDir, "huge-streak-orch.jsonl");
    const streakFiller = JSON.stringify({
      type: "GENERIC",
      source: "MODEL",
      content: "z".repeat(4000),
    });
    await fs.writeFile(
      hugeStreakTranscript,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 10_000,
          cache_read_tokens: 30_000,
          tool_calls: [{ name: "exit_plan_mode", args: {} }],
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "Plan mode is off: this turn runs on the execution model.",
        }),
        ...Array.from({ length: 85 }, () => streakFiller),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-hydrogen-high",
          input_tokens: 15_000,
          cache_read_tokens: 280_000,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-huge-streak", transcriptPath: hugeStreakTranscript, modelName: "gemini-4-hydrogen-high", invocationNum: 30 },
        { env },
      ),
      null,
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-huge-streak-auto", transcriptPath: hugeStreakTranscript, modelName: "auto", invocationNum: 31 },
        { env },
      ),
      null,
    );
  });

  it("handles [plan review due], persisted >512KB exec_mode streaks (Neon Low & Sonnet), and 415K->175K post-compaction resets", async () => {
    const cacheDir = path.join(tmpDir, "cache-regression-neo");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NEON_FAST_CACHE_DIR: cacheDir,
    };

    // 1. [plan review due] switches planState to plan_mode and fires Tier 1 on Planner
    const reviewDuePath = path.join(tmpDir, "plan-review-due.jsonl");
    await fs.writeFile(
      reviewDuePath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 15_000,
          cache_read_tokens: 200_000,
          tool_calls: [{ name: "exit_plan_mode", args: {} }],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-hydrogen-high",
          input_tokens: 15_000,
          cache_read_tokens: 270_000,
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "[plan review due] Please hand back to the planning model.",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const reviewDueRes = await evaluateContextGuard(
      { conversationId: "conv-review-due", transcriptPath: reviewDuePath, modelName: "gemini-4-neon-high", invocationNum: 12 },
      { env },
    );
    assert.ok(reviewDueRes);
    assert.equal(reviewDueRes.tier, 1);
    assert.match(reviewDueRes.message, /exit_plan_mode/);

    // 2. Persisted lastPlanState="exec_mode" silences Neon Low & Sonnet past >512KB tail buffer
    const over512Path = path.join(tmpDir, "over-512kb-exec.jsonl");
    const bigGeneric = JSON.stringify({
      type: "GENERIC",
      source: "MODEL",
      content: "a".repeat(8000),
    });
    await fs.writeFile(
      over512Path,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 15_000,
          cache_read_tokens: 270_000,
          tool_calls: [{ name: "exit_plan_mode", args: {} }],
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "Plan mode is off: this turn runs on the execution model.",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    // Warm persisted state while exit_plan_mode is still in tail
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-over-512", transcriptPath: over512Path, modelName: "gemini-4-neon-low", invocationNum: 5 },
        { env },
      ),
      null,
    );
    // Append >560 KB of filler + Sonnet / Neon Low steps so exit_plan_mode is outside MAX_TAIL_EXPAND_BYTES
    await fs.appendFile(
      over512Path,
      [
        ...Array.from({ length: 72 }, () => bigGeneric),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "claude-sonnet-5.5",
          input_tokens: 20_000,
          cache_read_tokens: 280_000,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-over-512", transcriptPath: over512Path, modelName: "claude-sonnet-5.5", invocationNum: 40 },
        { env },
      ),
      null,
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-over-512", transcriptPath: over512Path, modelName: "gemini-4-neon-low", invocationNum: 41 },
        { env },
      ),
      null,
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-over-512", transcriptPath: over512Path, modelName: "auto", invocationNum: 42 },
        { env },
      ),
      null,
    );

    // 3. Post-compaction reset works when 415K compacts down to 175K (above old 150K cap)
    const compactResetPath = path.join(tmpDir, "compact-175k.jsonl");
    await fs.writeFile(
      compactResetPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 15_000,
        cache_read_tokens: 400_000,
      }) + "\n",
      "utf8",
    );
    const critBeforeCompact = await evaluateContextGuard(
      { conversationId: "conv-compact-175k", transcriptPath: compactResetPath, modelName: "gemini-4-neon-high", invocationNum: 10 },
      { env },
    );
    assert.ok(critBeforeCompact);
    assert.equal(critBeforeCompact.tier, 2);

    await fs.appendFile(
      compactResetPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 25_000,
        cache_read_tokens: 150_000,
      }) + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-compact-175k", transcriptPath: compactResetPath, modelName: "gemini-4-neon-high", invocationNum: 11 },
        { env },
      ),
      null,
    );
    await fs.appendFile(
      compactResetPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 15_000,
        cache_read_tokens: 270_000,
      }) + "\n",
      "utf8",
    );
    const rewarnAfter175kCompact = await evaluateContextGuard(
      { conversationId: "conv-compact-175k", transcriptPath: compactResetPath, modelName: "gemini-4-neon-high", invocationNum: 12 },
      { env },
    );
    assert.ok(rewarnAfter175kCompact);
    assert.equal(rewarnAfter175kCompact.tier, 1);

    // 4. Includes output_tokens in context window total (matching Antigravity UI)
    const withOutputPath = path.join(tmpDir, "with-output-tokens.jsonl");
    await fs.writeFile(
      withOutputPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-xhigh",
        input_tokens: 15_000,
        cache_read_tokens: 263_000,
        output_tokens: 2_500,
      }) + "\n",
      "utf8",
    );
    const withOutputEval = await evaluateContextGuard(
      { conversationId: "conv-with-output", transcriptPath: withOutputPath, modelName: "gemini-4-neon-xhigh", invocationNum: 4 },
      { env },
    );
    assert.ok(withOutputEval);
    assert.equal(withOutputEval.tier, 1);
    assert.equal(withOutputEval.ctxTokens, 280_500);
    assert.match(withOutputEval.message, /\[neon-fast context\] 281K\/512K \(55%\)/);
  });

  it("fires initial Plan-Mode 45K cache guard once on auto or resolved Neon planner before exit_plan_mode, ignores raw exit_plan_mode text, and stays silent after mutating tools or exit", async () => {
    const cacheDir = path.join(tmpDir, "cache-plan-warn");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NEON_FAST_CACHE_DIR: cacheDir,
    };

    const planWarnPath = path.join(tmpDir, "plan-warn.jsonl");
    await fs.writeFile(
      planWarnPath,
      [
        JSON.stringify({ type: "USER_INPUT", content: "Inspect exit_plan_mode and [plan review] behavior" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 18_000,
          cache_read_tokens: 32_000,
          tool_calls: [{ name: "read_file", args: {} }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // 1. Standalone / already-mutating Neon session (has edit_file) at 50K stays silent (no false positives)
    const standaloneEditedPath = path.join(tmpDir, "standalone-edited.jsonl");
    await fs.writeFile(
      standaloneEditedPath,
      [
        JSON.stringify({ type: "USER_INPUT", content: "Edit file" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 18_000,
          cache_read_tokens: 32_000,
          tool_calls: [{ name: "edit_file", args: {} }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-standalone-edited", transcriptPath: standaloneEditedPath, modelName: "gemini-4-neon-high", invocationNum: 3 },
        { env },
      ),
      null,
    );

    // 1b. Resolved Neon planner model in read-only Plan Mode at 50K (even with "exit_plan_mode" in USER_INPUT) fires tier 0 once
    const resolvedNeonEval = await evaluateContextGuard(
      { conversationId: "conv-resolved-neon-50k", transcriptPath: planWarnPath, modelName: "gemini-4-neon-high", invocationNum: 3 },
      { env },
    );
    assert.ok(resolvedNeonEval);
    assert.equal(resolvedNeonEval.tier, 0);
    assert.match(resolvedNeonEval.message, /\[neon-fast cache\] Initial Plan Mode reached 50K/);
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-resolved-neon-50k", transcriptPath: planWarnPath, modelName: "gemini-4-neon-high", invocationNum: 4 },
        { env },
      ),
      null,
    );

    // 2. Disabled via NEON_FAST_PLAN_WARN_TOKENS=0
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-plan-disabled", transcriptPath: planWarnPath, modelName: "auto", invocationNum: 3 },
        { env: { ...env, NEON_FAST_PLAN_WARN_TOKENS: "0" } },
      ),
      null,
    );

    // 3. Orchestrator ("auto") at 50K before exit_plan_mode fires tier 0 once
    const planWarnEval = await evaluateContextGuard(
      { conversationId: "conv-orch-plan-50k", transcriptPath: planWarnPath, modelName: "auto", invocationNum: 3 },
      { env },
    );
    assert.ok(planWarnEval);
    assert.equal(planWarnEval.tier, 0);
    assert.match(planWarnEval.message, /\[neon-fast cache\] Initial Plan Mode reached 50K/);

    // 4. Subsequent turn at 110K on same convId stays silent (strictly one-shot)
    await fs.appendFile(
      planWarnPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 30_000,
        cache_read_tokens: 80_000,
      }) + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-orch-plan-50k", transcriptPath: planWarnPath, modelName: "auto", invocationNum: 4 },
        { env },
      ),
      null,
    );

    // 5. Crossing 285K later still fires Tier 1 normally
    await fs.appendFile(
      planWarnPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 15_000,
        cache_read_tokens: 270_000,
      }) + "\n",
      "utf8",
    );
    const tier1Later = await evaluateContextGuard(
      { conversationId: "conv-orch-plan-50k", transcriptPath: planWarnPath, modelName: "auto", invocationNum: 5 },
      { env },
    );
    assert.ok(tier1Later);
    assert.equal(tier1Later.tier, 1);

    // 6. After exit_plan_mode has already occurred (hasExitedPlanMode=true) at 90K, auto stays silent
    const postExitPath = path.join(tmpDir, "post-exit-90k.jsonl");
    await fs.writeFile(
      postExitPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 40_000,
          cache_read_tokens: 0,
          tool_calls: [{ id: "e1", name: "exit_plan_mode", args: {} }],
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "[plan review] Plan mode is on: this turn runs on the planning model.",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 10_000,
          cache_read_tokens: 80_000,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    assert.equal(
      await evaluateContextGuard(
        { conversationId: "conv-post-exit-90k", transcriptPath: postExitPath, modelName: "auto", invocationNum: 6 },
        { env },
      ),
      null,
    );

    // 7. Native Rust binary hook parity (when built in bin/neon-fast-rs)
    const rustBin = path.resolve(process.cwd(), "bin", process.platform === "win32" ? "neon-fast-rs.exe" : "neon-fast-rs");
    const hasRust = await fs.stat(rustBin).then((s) => s.isFile()).catch(() => false);
    if (hasRust) {
      const rustTxPath = path.join(tmpDir, "rust-plan-50k.jsonl");
      await fs.writeFile(
        rustTxPath,
        [
          JSON.stringify({ type: "USER_INPUT", content: "Mention exit_plan_mode in prompt" }),
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            model: "gemini-4-neon-xhigh",
            input_tokens: 20_000,
            cache_read_tokens: 30_000,
            tool_calls: [{ name: "read_file", args: {} }],
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      const rustOut = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
        const child = spawn(rustBin, ["hook", "pre-invocation"], {
          stdio: ["pipe", "pipe", "pipe"],
          env,
        });
        let stdout = "";
        child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout }));
        child.stdin.end(
          JSON.stringify({
            conversationId: "conv-rust-parity-50k",
            transcriptPath: rustTxPath,
            modelName: "gemini-4-neon-xhigh",
            invocationNum: 2,
          }),
        );
      });
      assert.equal(rustOut.code, 0);
      const parsed = JSON.parse(rustOut.stdout);
      assert.match(parsed?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /\[neon-fast cache\] Initial Plan Mode reached 50K/);
    }
  });
});
