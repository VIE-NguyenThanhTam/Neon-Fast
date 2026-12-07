// neon-fast PreInvocation Context Guard Hook (bundled zero-dependency ESM)


// src/utils/context-guard.ts
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
var DEFAULT_CONTEXT_WINDOW = 512e3;
var DEFAULT_PLAN_WARN_TOKENS = 45e3;
var DEFAULT_WARN_TOKENS = 28e4;
var DEFAULT_CRIT_TOKENS = 41e4;
var TAIL_READ_BYTES = 65536;
var HEAD_PROBE_BYTES = 262144;
var MAX_TAIL_EXPAND_BYTES = 524288;
var MAX_STATE_FILES = 50;
var PLAN_REVIEW_RE = /\[plan review(?:\s+due)?\]/i;
function readEnvNeoFirst(env, neoKey, legacyKey) {
  const neoVal = env[neoKey]?.trim();
  if (neoVal) return neoVal;
  const legacyVal = env[legacyKey]?.trim();
  return legacyVal || void 0;
}
function parsePositiveIntEnv(raw, fallback) {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
function resolveContextGuardConfig(env = process.env) {
  const toggle = readEnvNeoFirst(
    env,
    "NEON_FAST_CONTEXT_GUARD",
    "AGY_FAST_CONTEXT_GUARD"
  );
  const enabled = !(toggle && ["0", "off", "false", "no", "disabled"].includes(toggle.toLowerCase()));
  const windowTokens = parsePositiveIntEnv(
    readEnvNeoFirst(
      env,
      "NEON_FAST_CONTEXT_WINDOW",
      "AGY_FAST_CONTEXT_WINDOW"
    ),
    DEFAULT_CONTEXT_WINDOW
  );
  const planWarnRaw = readEnvNeoFirst(
    env,
    "NEON_FAST_PLAN_WARN_TOKENS",
    "AGY_FAST_PLAN_WARN_TOKENS"
  );
  const planWarnTokens = planWarnRaw && ["0", "off", "false", "no", "disabled"].includes(planWarnRaw.toLowerCase()) ? 0 : parsePositiveIntEnv(planWarnRaw, DEFAULT_PLAN_WARN_TOKENS);
  const warnTokens = parsePositiveIntEnv(
    readEnvNeoFirst(
      env,
      "NEON_FAST_HANDOFF_WARN_TOKENS",
      "AGY_FAST_HANDOFF_WARN_TOKENS"
    ),
    DEFAULT_WARN_TOKENS
  );
  const critTokens = Math.max(
    warnTokens,
    parsePositiveIntEnv(
      readEnvNeoFirst(
        env,
        "NEON_FAST_HANDOFF_CRIT_TOKENS",
        "AGY_FAST_HANDOFF_CRIT_TOKENS"
      ),
      DEFAULT_CRIT_TOKENS
    )
  );
  return { enabled, windowTokens, planWarnTokens, warnTokens, critTokens };
}
function isOrchestratorModePayload(modelName) {
  return /^(?:auto|.*orchestrator.*)$/i.test(modelName.trim());
}
function isExecutorModel(modelName) {
  return /hydrogen|sonnet|neon[-_\s]?low\b/i.test(modelName);
}
function isExplicitPlannerModel(modelName) {
  if (/neon[-_\s]?low\b/i.test(modelName)) return false;
  return /neon|carbon|opus/i.test(modelName);
}
function isTieredSubagentModel(modelName) {
  return /-tiered\b/i.test(modelName);
}
function extractToolCallNames(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  const names = [];
  for (const tc of toolCalls) {
    if (tc && typeof tc === "object" && typeof tc.name === "string") {
      names.push(tc.name);
    }
  }
  return names;
}
var MUTATING_TOOL_NAMES = /* @__PURE__ */ new Set([
  "edit_file",
  "write_file",
  "apply_edits",
  "exit_plan_mode",
  "mcp_neon-fast_fast_apply_edits",
  "mcp_agy-fast-neo_fast_apply_edits",
  "mcp_agy-fast_fast_apply_edits"
]);
function parseTailText(text) {
  const lines = text.split("\n");
  let latestCtxTokens = 0;
  let sawPlanSwitch = false;
  let hasExitedPlanMode = false;
  let hasMutatingTool = false;
  let sawHydrogen = false;
  let sawPlannerModel = false;
  let planState = "none";
  let lastModel = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    let step;
    try {
      step = JSON.parse(raw);
    } catch {
      continue;
    }
    const stepType = typeof step.type === "string" ? step.type : "";
    if (stepType === "USER_INPUT") {
      if (planState === "none") {
        planState = "plan_mode";
      }
      continue;
    }
    if (stepType === "SYSTEM_MESSAGE") {
      const c = typeof step.content === "string" ? step.content : "";
      if (c.includes("Plan mode is off: this turn runs on the execution model")) {
        sawPlanSwitch = true;
        hasExitedPlanMode = true;
        if (planState === "none") {
          planState = "exec_mode";
        }
      } else if (PLAN_REVIEW_RE.test(c) || c.includes("Plan mode is on: this turn runs on the planning model")) {
        sawPlanSwitch = true;
        if (planState === "none") {
          planState = "plan_mode";
        }
      }
      continue;
    }
    if (stepType === "PLANNER_RESPONSE") {
      const model = typeof step.model === "string" ? step.model.toLowerCase() : "";
      const toolNames = extractToolCallNames(step.tool_calls);
      if (model) {
        if (!lastModel) {
          lastModel = model;
        }
        if (isExecutorModel(model)) {
          sawHydrogen = true;
          hasExitedPlanMode = true;
        } else if (isExplicitPlannerModel(model)) {
          sawPlannerModel = true;
        }
      }
      if (toolNames.some((n) => MUTATING_TOOL_NAMES.has(n))) {
        hasMutatingTool = true;
      }
      if (toolNames.includes("exit_plan_mode")) {
        sawPlanSwitch = true;
        hasExitedPlanMode = true;
        if (planState === "none") {
          planState = "exec_mode";
        }
      } else if (toolNames.includes("enter_plan_mode")) {
        sawPlanSwitch = true;
        if (planState === "none") {
          planState = "plan_mode";
        }
      }
      if (latestCtxTokens === 0) {
        const inTok = Number(step.input_tokens ?? 0);
        const cacheTok = Number(step.cache_read_tokens ?? 0);
        const outTok = Number(step.output_tokens ?? 0);
        const safeIn = Number.isFinite(inTok) && inTok > 0 ? inTok : 0;
        const safeCache = Number.isFinite(cacheTok) && cacheTok > 0 ? cacheTok : 0;
        const safeOut = Number.isFinite(outTok) && outTok > 0 ? outTok : 0;
        const total = safeIn + safeCache + safeOut;
        if (total > 0) {
          latestCtxTokens = total;
        }
      }
    }
  }
  let inferredNextRole = "unknown";
  if (planState === "exec_mode") {
    inferredNextRole = "executor";
  } else if (planState === "plan_mode") {
    inferredNextRole = "planner";
  } else if (isExecutorModel(lastModel)) {
    inferredNextRole = "executor";
  } else if (isExplicitPlannerModel(lastModel)) {
    inferredNextRole = "planner";
  }
  return {
    latestCtxTokens,
    isOrchestratorSession: sawPlanSwitch || sawHydrogen && sawPlannerModel,
    hasExitedPlanMode,
    hasMutatingTool,
    planState,
    lastModel,
    inferredNextRole
  };
}
async function readTailChunk(handle, fileSize, maxBytes) {
  const readSize = Math.min(fileSize, Math.max(1024, maxBytes));
  const offset = Math.max(0, fileSize - readSize);
  const buf = Buffer.allocUnsafe(readSize);
  const { bytesRead } = await handle.read(buf, 0, readSize, offset);
  let text = buf.subarray(0, bytesRead).toString("utf8");
  if (offset > 0) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline === -1) {
      return null;
    }
    text = text.slice(firstNewline + 1);
  }
  return text;
}
async function probeHeadForOrchestrator(handle, fileSize) {
  try {
    const readSize = Math.min(fileSize, HEAD_PROBE_BYTES);
    if (readSize <= 0) {
      return { isOrchestrator: false, hasExitedPlanMode: false, hasMutatingTool: false };
    }
    const buf = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await handle.read(buf, 0, readSize, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    let sawSwitch = false;
    let hasExitedPlanMode = false;
    let hasMutatingTool = false;
    let hasPlanner = false;
    let hasExecutor = false;
    for (const raw of text.split("\n")) {
      const trimmed = raw.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
      let step;
      try {
        step = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const stepType = typeof step.type === "string" ? step.type : "";
      if (stepType === "SYSTEM_MESSAGE") {
        const c = typeof step.content === "string" ? step.content : "";
        if (c.includes("Plan mode is off: this turn runs on the execution model")) {
          sawSwitch = true;
          hasExitedPlanMode = true;
        } else if (PLAN_REVIEW_RE.test(c) || c.includes("Plan mode is on: this turn runs on the planning model")) {
          sawSwitch = true;
        }
      } else if (stepType === "PLANNER_RESPONSE") {
        const model = typeof step.model === "string" ? step.model.toLowerCase() : "";
        if (model) {
          if (isExecutorModel(model)) {
            hasExecutor = true;
            hasExitedPlanMode = true;
          } else if (isExplicitPlannerModel(model)) {
            hasPlanner = true;
          }
        }
        const toolNames = extractToolCallNames(step.tool_calls);
        if (toolNames.some((n) => MUTATING_TOOL_NAMES.has(n))) {
          hasMutatingTool = true;
        }
        if (toolNames.includes("exit_plan_mode")) {
          sawSwitch = true;
          hasExitedPlanMode = true;
        } else if (toolNames.includes("enter_plan_mode")) {
          sawSwitch = true;
        }
      }
    }
    return {
      isOrchestrator: sawSwitch || hasPlanner && hasExecutor,
      hasExitedPlanMode,
      hasMutatingTool
    };
  } catch {
    return { isOrchestrator: false, hasExitedPlanMode: false, hasMutatingTool: false };
  }
}
function emptyTailInfo() {
  return {
    latestCtxTokens: 0,
    isOrchestratorSession: false,
    hasExitedPlanMode: false,
    hasMutatingTool: false,
    planState: "none",
    lastModel: "",
    inferredNextRole: "unknown"
  };
}
async function inspectTranscriptTail(transcriptPath, maxTailBytes = TAIL_READ_BYTES) {
  let handle = null;
  try {
    handle = await fs.open(transcriptPath, "r");
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0) {
      return emptyTailInfo();
    }
    let readSize = Math.min(st.size, Math.max(1024, maxTailBytes));
    let text = await readTailChunk(handle, st.size, readSize);
    let info = text !== null ? parseTailText(text) : emptyTailInfo();
    const needsMore = () => text === null || info.latestCtxTokens === 0 || info.planState === "none" || !info.lastModel;
    const expandTargets = [262144, MAX_TAIL_EXPAND_BYTES];
    for (const targetBytes of expandTargets) {
      if (st.size <= readSize || !needsMore() || readSize >= targetBytes) {
        continue;
      }
      readSize = Math.min(st.size, targetBytes);
      const expandedText = await readTailChunk(handle, st.size, readSize);
      if (expandedText !== null) {
        text = expandedText;
        info = parseTailText(expandedText);
      }
    }
    if (st.size > readSize && (!info.isOrchestratorSession || !info.hasExitedPlanMode || !info.hasMutatingTool)) {
      const head = await probeHeadForOrchestrator(handle, st.size);
      if (head.isOrchestrator) info.isOrchestratorSession = true;
      if (head.hasExitedPlanMode) info.hasExitedPlanMode = true;
      if (head.hasMutatingTool) info.hasMutatingTool = true;
    }
    return info;
  } catch {
    return emptyTailInfo();
  } finally {
    await handle?.close().catch(() => {
    });
  }
}
function getCacheBaseDir(env) {
  const custom = readEnvNeoFirst(
    env,
    "NEON_FAST_CACHE_DIR",
    "AGY_FAST_CACHE_DIR"
  );
  if (custom) return path.resolve(custom);
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, ".gemini", "cache", "neon-fast");
}
async function readState(statePath) {
  try {
    const parsed = JSON.parse(
      await fs.readFile(statePath, "utf8")
    );
    const lastTier = parsed.lastTier === 1 || parsed.lastTier === 2 ? parsed.lastTier : 0;
    const lastCtx = typeof parsed.lastCtx === "number" && Number.isFinite(parsed.lastCtx) ? parsed.lastCtx : 0;
    const planBudgetWarned = parsed.planBudgetWarned === true;
    const isOrchestrator = parsed.isOrchestrator === true;
    const hasExitedPlanMode = parsed.hasExitedPlanMode === true;
    const lastPlanState = parsed.lastPlanState === "plan_mode" || parsed.lastPlanState === "exec_mode" ? parsed.lastPlanState : void 0;
    const updatedAt = typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
    return {
      lastTier,
      lastCtx,
      planBudgetWarned,
      isOrchestrator,
      hasExitedPlanMode,
      lastPlanState,
      updatedAt
    };
  } catch {
    return {
      lastTier: 0,
      lastCtx: 0,
      planBudgetWarned: false,
      isOrchestrator: false,
      hasExitedPlanMode: false,
      updatedAt: 0
    };
  }
}
async function pruneOldStateFiles(dirPath) {
  try {
    const names = await fs.readdir(dirPath);
    if (names.length <= MAX_STATE_FILES) return;
    const entries = await Promise.all(
      names.map(async (name) => {
        const full = path.join(dirPath, name);
        try {
          const st = await fs.stat(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
    );
    const valid = entries.filter((e) => e !== null).sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of valid.slice(MAX_STATE_FILES)) {
      await fs.rm(stale.full, { force: true }).catch(() => {
      });
    }
  } catch {
  }
}
async function writeState(stateDir, statePath, state) {
  await fs.mkdir(stateDir, { recursive: true, mode: 448 });
  const tmpPath = `${statePath}.tmp.${process.pid}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(state)}
`, {
    encoding: "utf8",
    mode: 384
  });
  await fs.rename(tmpPath, statePath).catch(async () => {
    await fs.copyFile(tmpPath, statePath);
    await fs.rm(tmpPath, { force: true }).catch(() => {
    });
  });
  await pruneOldStateFiles(stateDir);
}
async function evaluateContextGuard(payload, options = {}) {
  const env = options.env ?? process.env;
  const cfg = resolveContextGuardConfig(env);
  if (!cfg.enabled) return null;
  const initialNumSteps = typeof payload.initialNumSteps === "number" ? payload.initialNumSteps : typeof payload.initial_num_steps === "number" ? payload.initial_num_steps : void 0;
  if (typeof initialNumSteps === "number" && initialNumSteps <= 1) {
    return null;
  }
  const modelName = typeof payload.modelName === "string" && payload.modelName.trim() || typeof payload.model_name === "string" && payload.model_name.trim() || typeof payload.model === "string" && payload.model.trim() || "";
  if (isTieredSubagentModel(modelName)) {
    return null;
  }
  const transcriptPath = typeof payload.transcriptPath === "string" && payload.transcriptPath.trim() || typeof payload.transcript_path === "string" && payload.transcript_path.trim() || "";
  if (!transcriptPath) return null;
  const tail = await inspectTranscriptTail(
    transcriptPath,
    options.maxTailBytes ?? TAIL_READ_BYTES
  );
  if (tail.latestCtxTokens <= 0) return null;
  if (isTieredSubagentModel(tail.lastModel)) return null;
  const convKeySource = typeof payload.conversationId === "string" && payload.conversationId.trim() || typeof payload.conversation_id === "string" && payload.conversation_id.trim() || transcriptPath;
  const keyHash = crypto.createHash("sha256").update(convKeySource).digest("hex").slice(0, 16);
  const stateDir = path.join(getCacheBaseDir(env), "context-guard");
  const statePath = path.join(stateDir, `${keyHash}.json`);
  const state = await readState(statePath);
  const isOrchestrator = Boolean(state.isOrchestrator || tail.isOrchestratorSession);
  const hasExitedPlanMode = Boolean(state.hasExitedPlanMode || tail.hasExitedPlanMode);
  const effectivePlanState = tail.planState !== "none" ? tail.planState : state.lastPlanState ?? "none";
  const nextPersistedPlanState = tail.planState !== "none" ? tail.planState : state.lastPlanState;
  if (isOrchestrator && !state.isOrchestrator || hasExitedPlanMode && !state.hasExitedPlanMode || isOrchestrator && tail.planState !== "none" && tail.planState !== state.lastPlanState) {
    await writeState(stateDir, statePath, {
      lastTier: state.lastTier,
      lastCtx: Math.max(state.lastCtx, tail.latestCtxTokens),
      ...state.planBudgetWarned ? { planBudgetWarned: true } : {},
      ...isOrchestrator ? { isOrchestrator: true } : {},
      ...hasExitedPlanMode ? { hasExitedPlanMode: true } : {},
      ...nextPersistedPlanState ? { lastPlanState: nextPersistedPlanState } : {},
      updatedAt: Date.now()
    }).catch(() => {
    });
  }
  if (isOrchestrator) {
    if (effectivePlanState === "exec_mode") {
      return null;
    }
    if (isExecutorModel(modelName) && effectivePlanState !== "plan_mode") {
      return null;
    }
    if (effectivePlanState === "none" && !isExplicitPlannerModel(modelName) && isExecutorModel(tail.lastModel)) {
      return null;
    }
  }
  if (state.lastCtx >= 15e4 && tail.latestCtxTokens < state.lastCtx * 0.65 && tail.latestCtxTokens < cfg.warnTokens * 0.85) {
    state.lastTier = 0;
    state.lastCtx = tail.latestCtxTokens;
    state.planBudgetWarned = true;
    await writeState(stateDir, statePath, {
      lastTier: 0,
      lastCtx: tail.latestCtxTokens,
      planBudgetWarned: true,
      isOrchestrator,
      ...hasExitedPlanMode ? { hasExitedPlanMode: true } : {},
      ...nextPersistedPlanState ? { lastPlanState: nextPersistedPlanState } : {},
      updatedAt: Date.now()
    }).catch(() => {
    });
  }
  const ctxK = Math.round(tail.latestCtxTokens / 1e3);
  const winK = Math.round(cfg.windowTokens / 1e3);
  const pct = Math.min(100, Math.round(tail.latestCtxTokens / cfg.windowTokens * 100));
  let selectedTier = null;
  let message = "";
  if (tail.latestCtxTokens >= cfg.critTokens && state.lastTier < 2) {
    selectedTier = 2;
    message = isOrchestrator ? `[neon-fast context] CRITICAL ${ctxK}K/${winK}K (${pct}%) \u2014 auto-compaction imminent. Plan mode is read-only: include writing .agents/handoff.md (<=80 lines: goal, verified decisions, active files/PNG/MP4 paths, verification state, next steps) as the final Executor step via exit_plan_mode, then stop for a fresh thread.` : `[neon-fast context] CRITICAL ${ctxK}K/${winK}K (${pct}%) \u2014 auto-compaction imminent. Wrap up only the current atomic step, write .agents/handoff.md (<=80 lines with active files, PNG/MP4 paths, and verification state), and stop for a fresh thread.`;
  } else if (tail.latestCtxTokens >= cfg.warnTokens && state.lastTier < 1) {
    selectedTier = 1;
    message = isOrchestrator ? `[neon-fast context] ${ctxK}K/${winK}K (${pct}%). Finish the current milestone cleanly; since Plan mode is read-only, include writing .agents/handoff.md (<=80 lines) as the final Executor step via exit_plan_mode for a fresh thread instead of auto-compacting.` : `[neon-fast context] ${ctxK}K/${winK}K (${pct}%). Finish the current milestone cleanly and end with .agents/handoff.md (<=80 lines) for a fresh thread instead of auto-compacting.`;
  } else if (cfg.planWarnTokens > 0 && !hasExitedPlanMode && !state.planBudgetWarned && !tail.hasMutatingTool && effectivePlanState !== "exec_mode" && !isExecutorModel(tail.lastModel) && !isExecutorModel(modelName) && tail.latestCtxTokens >= cfg.planWarnTokens && tail.latestCtxTokens < 2e5 && (isOrchestratorModePayload(modelName) || isExplicitPlannerModel(modelName) || isExplicitPlannerModel(tail.lastModel))) {
    selectedTier = 0;
    message = `[neon-fast cache] Initial Plan Mode reached ${ctxK}K tokens before first exit_plan_mode \u2014 Executor will start cold at cache=0 (20x uncached cost) and re-prefill every token here. Use quick_outline/batch_search or a research subagent for any remaining discovery, and hand off a complete 1-pass plan via exit_plan_mode soon.`;
  } else {
    return null;
  }
  const nextLastTier = selectedTier === 0 ? state.lastTier : selectedTier;
  const nextPlanBudgetWarned = Boolean(
    state.planBudgetWarned || selectedTier === 0 || selectedTier >= 1
  );
  await writeState(stateDir, statePath, {
    lastTier: nextLastTier,
    lastCtx: tail.latestCtxTokens,
    ...nextPlanBudgetWarned ? { planBudgetWarned: true } : {},
    isOrchestrator,
    ...hasExitedPlanMode ? { hasExitedPlanMode: true } : {},
    ...nextPersistedPlanState ? { lastPlanState: nextPersistedPlanState } : {},
    updatedAt: Date.now()
  }).catch(() => {
  });
  return {
    tier: selectedTier,
    ctxTokens: tail.latestCtxTokens,
    message
  };
}

// src/pre-invocation.ts
var MAX_STDIN_BYTES = 256 * 1024;
async function readStdin(timeoutMs = 800) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const endsWithCloseBrace = (buf) => {
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i];
        if (b === 32 || b === 9 || b === 10 || b === 13) continue;
        return b === 125;
      }
      return false;
    };
    const hasCompleteJsonObject = () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text.startsWith("{") || !text.endsWith("}")) return false;
      try {
        const parsed = JSON.parse(text);
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
      } catch {
        return false;
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("close", onEnd);
      process.stdin.off("error", onError);
      process.stdin.on("error", () => {
      });
      process.stdin.pause();
      if (typeof process.stdin.unref === "function") {
        process.stdin.unref();
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (chunk) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const remaining = MAX_STDIN_BYTES - totalBytes;
      if (remaining <= 0) {
        finish();
        return;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        finish();
      } else {
        chunks.push(buf);
        totalBytes += buf.length;
        if (endsWithCloseBrace(buf) && hasCompleteJsonObject()) {
          finish();
        }
      }
    };
    const onEnd = () => finish();
    const onError = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("close", onEnd);
    process.stdin.on("error", onError);
  });
}
function writeAndExit(payload) {
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  const failsafe = setTimeout(done, 150);
  failsafe.unref();
  process.stdout.on("error", done);
  try {
    process.stdout.write(payload, done);
  } catch {
    done();
  }
}
async function main() {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      writeAndExit("{}\n");
      return;
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      writeAndExit("{}\n");
      return;
    }
    const result = await evaluateContextGuard(payload, { env: process.env });
    if (!result) {
      writeAndExit("{}\n");
      return;
    }
    const response = {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: result.message
          }
        }
      ]
    };
    writeAndExit(`${JSON.stringify(response)}
`);
  } catch {
    writeAndExit("{}\n");
  }
}
void main();
