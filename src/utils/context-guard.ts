import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CONTEXT_WINDOW = 512_000;
export const DEFAULT_PLAN_WARN_TOKENS = 45_000;
export const DEFAULT_WARN_TOKENS = 280_000;
export const DEFAULT_CRIT_TOKENS = 410_000;
export const TAIL_READ_BYTES = 65_536;
export const HEAD_PROBE_BYTES = 262_144;
export const MAX_TAIL_EXPAND_BYTES = 524_288;
export const MAX_STATE_FILES = 50;
export const PLAN_REVIEW_RE = /\[plan review(?:\s+due)?\]/i;

export interface ContextGuardConfig {
  enabled: boolean;
  windowTokens: number;
  planWarnTokens: number;
  warnTokens: number;
  critTokens: number;
}

export interface ContextGuardPayload {
  conversationId?: string;
  conversation_id?: string;
  transcriptPath?: string;
  transcript_path?: string;
  modelName?: string;
  model_name?: string;
  model?: string;
  invocationNum?: number;
  invocation_num?: number;
  initialNumSteps?: number;
  initial_num_steps?: number;
}

export type InferredNextRole = "planner" | "executor" | "unknown";
export type TranscriptPlanState = "plan_mode" | "exec_mode" | "none";

export interface TranscriptTailInfo {
  latestCtxTokens: number;
  isOrchestratorSession: boolean;
  hasExitedPlanMode: boolean;
  hasMutatingTool: boolean;
  planState: TranscriptPlanState;
  lastModel: string;
  inferredNextRole: InferredNextRole;
}

export interface ContextGuardState {
  lastTier: 0 | 1 | 2;
  lastCtx: number;
  planBudgetWarned?: boolean;
  isOrchestrator?: boolean;
  hasExitedPlanMode?: boolean;
  lastPlanState?: "plan_mode" | "exec_mode";
  updatedAt: number;
}

export interface ContextGuardEvaluation {
  tier: 0 | 1 | 2;
  ctxTokens: number;
  message: string;
}

export function readEnvNeoFirst(
  env: NodeJS.ProcessEnv,
  neoKey: string,
  legacyKey: string,
): string | undefined {
  const neoVal = env[neoKey]?.trim();
  if (neoVal) return neoVal;
  const legacyVal = env[legacyKey]?.trim();
  return legacyVal || undefined;
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveContextGuardConfig(
  env: NodeJS.ProcessEnv = process.env,
): ContextGuardConfig {
  const toggle = readEnvNeoFirst(
    env,
    "NEON_FAST_CONTEXT_GUARD",
    "AGY_FAST_CONTEXT_GUARD",
  );
  const enabled = !(
    toggle &&
    ["0", "off", "false", "no", "disabled"].includes(toggle.toLowerCase())
  );
  const windowTokens = parsePositiveIntEnv(
    readEnvNeoFirst(
      env,
      "NEON_FAST_CONTEXT_WINDOW",
      "AGY_FAST_CONTEXT_WINDOW",
    ),
    DEFAULT_CONTEXT_WINDOW,
  );
  const planWarnRaw = readEnvNeoFirst(
    env,
    "NEON_FAST_PLAN_WARN_TOKENS",
    "AGY_FAST_PLAN_WARN_TOKENS",
  );
  const planWarnTokens =
    planWarnRaw &&
    ["0", "off", "false", "no", "disabled"].includes(planWarnRaw.toLowerCase())
      ? 0
      : parsePositiveIntEnv(planWarnRaw, DEFAULT_PLAN_WARN_TOKENS);
  const warnTokens = parsePositiveIntEnv(
    readEnvNeoFirst(
      env,
      "NEON_FAST_HANDOFF_WARN_TOKENS",
      "AGY_FAST_HANDOFF_WARN_TOKENS",
    ),
    DEFAULT_WARN_TOKENS,
  );
  const critTokens = Math.max(
    warnTokens,
    parsePositiveIntEnv(
      readEnvNeoFirst(
        env,
        "NEON_FAST_HANDOFF_CRIT_TOKENS",
        "AGY_FAST_HANDOFF_CRIT_TOKENS",
      ),
      DEFAULT_CRIT_TOKENS,
    ),
  );
  return { enabled, windowTokens, planWarnTokens, warnTokens, critTokens };
}

export function isOrchestratorModePayload(modelName: string): boolean {
  return /^(?:auto|.*orchestrator.*)$/i.test(modelName.trim());
}

export function isHydrogenExecutorModel(modelName: string): boolean {
  return /hydrogen/i.test(modelName);
}

export function isExecutorModel(modelName: string): boolean {
  return /hydrogen|sonnet|neon[-_\s]?low\b/i.test(modelName);
}

export function isExplicitPlannerModel(modelName: string): boolean {
  if (/neon[-_\s]?low\b/i.test(modelName)) return false;
  return /neon|carbon|opus/i.test(modelName);
}

export function isTieredSubagentModel(modelName: string): boolean {
  return /-tiered\b/i.test(modelName);
}

function extractToolCallNames(toolCalls: unknown): string[] {
  if (!Array.isArray(toolCalls)) return [];
  const names: string[] = [];
  for (const tc of toolCalls) {
    if (
      tc &&
      typeof tc === "object" &&
      typeof (tc as { name?: unknown }).name === "string"
    ) {
      names.push((tc as { name: string }).name);
    }
  }
  return names;
}

const MUTATING_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "apply_edits",
  "exit_plan_mode",
  "mcp_neon-fast_fast_apply_edits",
  "mcp_agy-fast-neo_fast_apply_edits",
  "mcp_agy-fast_fast_apply_edits",
]);

function parseTailText(text: string): TranscriptTailInfo {
  const lines = text.split("\n");
  let latestCtxTokens = 0;
  let sawPlanSwitch = false;
  let hasExitedPlanMode = false;
  let hasMutatingTool = false;
  let sawHydrogen = false;
  let sawPlannerModel = false;
  let planState: TranscriptPlanState = "none";
  let lastModel = "";

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    let step: Record<string, unknown>;
    try {
      step = JSON.parse(raw) as Record<string, unknown>;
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
      } else if (
        PLAN_REVIEW_RE.test(c) ||
        c.includes("Plan mode is on: this turn runs on the planning model")
      ) {
        sawPlanSwitch = true;
        if (planState === "none") {
          planState = "plan_mode";
        }
      }
      continue;
    }

    if (stepType === "PLANNER_RESPONSE") {
      const model =
        typeof step.model === "string" ? step.model.toLowerCase() : "";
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
        const safeCache =
          Number.isFinite(cacheTok) && cacheTok > 0 ? cacheTok : 0;
        const safeOut = Number.isFinite(outTok) && outTok > 0 ? outTok : 0;
        const total = safeIn + safeCache + safeOut;
        if (total > 0) {
          latestCtxTokens = total;
        }
      }
    }
  }

  let inferredNextRole: InferredNextRole = "unknown";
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
    isOrchestratorSession: sawPlanSwitch || (sawHydrogen && sawPlannerModel),
    hasExitedPlanMode,
    hasMutatingTool,
    planState,
    lastModel,
    inferredNextRole,
  };
}

async function readTailChunk(
  handle: fs.FileHandle,
  fileSize: number,
  maxBytes: number,
): Promise<string | null> {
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

async function probeHeadForOrchestrator(
  handle: fs.FileHandle,
  fileSize: number,
): Promise<{ isOrchestrator: boolean; hasExitedPlanMode: boolean; hasMutatingTool: boolean }> {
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
      let step: Record<string, unknown>;
      try {
        step = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const stepType = typeof step.type === "string" ? step.type : "";
      if (stepType === "SYSTEM_MESSAGE") {
        const c = typeof step.content === "string" ? step.content : "";
        if (c.includes("Plan mode is off: this turn runs on the execution model")) {
          sawSwitch = true;
          hasExitedPlanMode = true;
        } else if (
          PLAN_REVIEW_RE.test(c) ||
          c.includes("Plan mode is on: this turn runs on the planning model")
        ) {
          sawSwitch = true;
        }
      } else if (stepType === "PLANNER_RESPONSE") {
        const model =
          typeof step.model === "string" ? step.model.toLowerCase() : "";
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
      isOrchestrator: sawSwitch || (hasPlanner && hasExecutor),
      hasExitedPlanMode,
      hasMutatingTool,
    };
  } catch {
    return { isOrchestrator: false, hasExitedPlanMode: false, hasMutatingTool: false };
  }
}

function emptyTailInfo(): TranscriptTailInfo {
  return {
    latestCtxTokens: 0,
    isOrchestratorSession: false,
    hasExitedPlanMode: false,
    hasMutatingTool: false,
    planState: "none",
    lastModel: "",
    inferredNextRole: "unknown",
  };
}

export async function inspectTranscriptTail(
  transcriptPath: string,
  maxTailBytes: number = TAIL_READ_BYTES,
): Promise<TranscriptTailInfo> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(transcriptPath, "r");
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0) {
      return emptyTailInfo();
    }

    let readSize = Math.min(st.size, Math.max(1024, maxTailBytes));
    let text = await readTailChunk(handle, st.size, readSize);
    let info = text !== null ? parseTailText(text) : emptyTailInfo();

    const needsMore = (): boolean =>
      text === null ||
      info.latestCtxTokens === 0 ||
      info.planState === "none" ||
      !info.lastModel;

    const expandTargets = [262_144, MAX_TAIL_EXPAND_BYTES];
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

    if (
      st.size > readSize &&
      (!info.isOrchestratorSession || !info.hasExitedPlanMode || !info.hasMutatingTool)
    ) {
      const head = await probeHeadForOrchestrator(handle, st.size);
      if (head.isOrchestrator) info.isOrchestratorSession = true;
      if (head.hasExitedPlanMode) info.hasExitedPlanMode = true;
      if (head.hasMutatingTool) info.hasMutatingTool = true;
    }

    return info;
  } catch {
    return emptyTailInfo();
  } finally {
    await handle?.close().catch(() => {});
  }
}

function getCacheBaseDir(env: NodeJS.ProcessEnv): string {
  const custom = readEnvNeoFirst(
    env,
    "NEON_FAST_CACHE_DIR",
    "AGY_FAST_CACHE_DIR",
  );
  if (custom) return path.resolve(custom);
  const home =
    env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, ".gemini", "cache", "neon-fast");
}

async function readState(statePath: string): Promise<ContextGuardState> {
  try {
    const parsed = JSON.parse(
      await fs.readFile(statePath, "utf8"),
    ) as Partial<ContextGuardState>;
    const lastTier =
      parsed.lastTier === 1 || parsed.lastTier === 2 ? parsed.lastTier : 0;
    const lastCtx =
      typeof parsed.lastCtx === "number" && Number.isFinite(parsed.lastCtx)
        ? parsed.lastCtx
        : 0;
    const planBudgetWarned = parsed.planBudgetWarned === true;
    const isOrchestrator = parsed.isOrchestrator === true;
    const hasExitedPlanMode = parsed.hasExitedPlanMode === true;
    const lastPlanState =
      parsed.lastPlanState === "plan_mode" || parsed.lastPlanState === "exec_mode"
        ? parsed.lastPlanState
        : undefined;
    const updatedAt =
      typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
        ? parsed.updatedAt
        : 0;
    return {
      lastTier,
      lastCtx,
      planBudgetWarned,
      isOrchestrator,
      hasExitedPlanMode,
      lastPlanState,
      updatedAt,
    };
  } catch {
    return {
      lastTier: 0,
      lastCtx: 0,
      planBudgetWarned: false,
      isOrchestrator: false,
      hasExitedPlanMode: false,
      updatedAt: 0,
    };
  }
}

async function pruneOldStateFiles(dirPath: string): Promise<void> {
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
      }),
    );
    const valid = entries
      .filter((e): e is { full: string; mtimeMs: number } => e !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of valid.slice(MAX_STATE_FILES)) {
      await fs.rm(stale.full, { force: true }).catch(() => {});
    }
  } catch {
    // Best-effort pruning only
  }
}

async function writeState(
  stateDir: string,
  statePath: string,
  state: ContextGuardState,
): Promise<void> {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const tmpPath = `${statePath}.tmp.${process.pid}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(state)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.rename(tmpPath, statePath).catch(async () => {
    await fs.copyFile(tmpPath, statePath);
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  });
  await pruneOldStateFiles(stateDir);
}

export async function evaluateContextGuard(
  payload: ContextGuardPayload,
  options: { env?: NodeJS.ProcessEnv; maxTailBytes?: number } = {},
): Promise<ContextGuardEvaluation | null> {
  const env = options.env ?? process.env;
  const cfg = resolveContextGuardConfig(env);
  if (!cfg.enabled) return null;

  const initialNumSteps =
    typeof payload.initialNumSteps === "number"
      ? payload.initialNumSteps
      : typeof payload.initial_num_steps === "number"
        ? payload.initial_num_steps
        : undefined;
  if (typeof initialNumSteps === "number" && initialNumSteps <= 1) {
    return null;
  }

  const modelName =
    (typeof payload.modelName === "string" && payload.modelName.trim()) ||
    (typeof payload.model_name === "string" && payload.model_name.trim()) ||
    (typeof payload.model === "string" && payload.model.trim()) ||
    "";
  // Gate #0: never fire inside -tiered subagent conversations (0ms, zero I/O)
  if (isTieredSubagentModel(modelName)) {
    return null;
  }

  const transcriptPath =
    (typeof payload.transcriptPath === "string" && payload.transcriptPath.trim()) ||
    (typeof payload.transcript_path === "string" && payload.transcript_path.trim()) ||
    "";
  if (!transcriptPath) return null;

  const tail = await inspectTranscriptTail(
    transcriptPath,
    options.maxTailBytes ?? TAIL_READ_BYTES,
  );
  if (tail.latestCtxTokens <= 0) return null;
  if (isTieredSubagentModel(tail.lastModel)) return null;

  const convKeySource =
    (typeof payload.conversationId === "string" && payload.conversationId.trim()) ||
    (typeof payload.conversation_id === "string" && payload.conversation_id.trim()) ||
    transcriptPath;
  const keyHash = crypto
    .createHash("sha256")
    .update(convKeySource)
    .digest("hex")
    .slice(0, 16);
  const stateDir = path.join(getCacheBaseDir(env), "context-guard");
  const statePath = path.join(stateDir, `${keyHash}.json`);

  const state = await readState(statePath);
  const isOrchestrator = Boolean(state.isOrchestrator || tail.isOrchestratorSession);
  const hasExitedPlanMode = Boolean(state.hasExitedPlanMode || tail.hasExitedPlanMode);
  const effectivePlanState: TranscriptPlanState =
    tail.planState !== "none" ? tail.planState : (state.lastPlanState ?? "none");
  const nextPersistedPlanState: "plan_mode" | "exec_mode" | undefined =
    tail.planState !== "none" ? tail.planState : state.lastPlanState;

  // Persist Orchestrator & phase transitions so >512 KB Executor streaks stay silenced
  if (
    (isOrchestrator && !state.isOrchestrator) ||
    (hasExitedPlanMode && !state.hasExitedPlanMode) ||
    (isOrchestrator &&
      tail.planState !== "none" &&
      tail.planState !== state.lastPlanState)
  ) {
    await writeState(stateDir, statePath, {
      lastTier: state.lastTier,
      lastCtx: Math.max(state.lastCtx, tail.latestCtxTokens),
      ...(state.planBudgetWarned ? { planBudgetWarned: true } : {}),
      ...(isOrchestrator ? { isOrchestrator: true } : {}),
      ...(hasExitedPlanMode ? { hasExitedPlanMode: true } : {}),
      ...(nextPersistedPlanState ? { lastPlanState: nextPersistedPlanState } : {}),
      updatedAt: Date.now(),
    }).catch(() => {});
  }

  // Universal Orchestrator Executor Gate:
  // Silence ALL executors (Hydrogen, Neon Low, Sonnet) while keeping standalone sessions active.
  if (isOrchestrator) {
    if (effectivePlanState === "exec_mode") {
      return null;
    }
    if (isExecutorModel(modelName) && effectivePlanState !== "plan_mode") {
      return null;
    }
    if (
      effectivePlanState === "none" &&
      !isExplicitPlannerModel(modelName) &&
      isExecutorModel(tail.lastModel)
    ) {
      return null;
    }
  }

  // Reset watermark tier after auto-compaction shrinks context back down
  if (
    state.lastCtx >= 150_000 &&
    tail.latestCtxTokens < state.lastCtx * 0.65 &&
    tail.latestCtxTokens < cfg.warnTokens * 0.85
  ) {
    state.lastTier = 0;
    state.lastCtx = tail.latestCtxTokens;
    state.planBudgetWarned = true;
    await writeState(stateDir, statePath, {
      lastTier: 0,
      lastCtx: tail.latestCtxTokens,
      planBudgetWarned: true,
      isOrchestrator,
      ...(hasExitedPlanMode ? { hasExitedPlanMode: true } : {}),
      ...(nextPersistedPlanState ? { lastPlanState: nextPersistedPlanState } : {}),
      updatedAt: Date.now(),
    }).catch(() => {});
  }

  const ctxK = Math.round(tail.latestCtxTokens / 1000);
  const winK = Math.round(cfg.windowTokens / 1000);
  const pct = Math.min(100, Math.round((tail.latestCtxTokens / cfg.windowTokens) * 100));

  let selectedTier: 0 | 1 | 2 | null = null;
  let message = "";

  if (tail.latestCtxTokens >= cfg.critTokens && state.lastTier < 2) {
    selectedTier = 2;
    message = isOrchestrator
      ? `[neon-fast context] CRITICAL ${ctxK}K/${winK}K (${pct}%) — auto-compaction imminent. Plan mode is read-only: include writing .agents/handoff.md (<=80 lines: goal, verified decisions, active files/PNG/MP4 paths, verification state, next steps) as the final Executor step via exit_plan_mode, then stop for a fresh thread.`
      : `[neon-fast context] CRITICAL ${ctxK}K/${winK}K (${pct}%) — auto-compaction imminent. Wrap up only the current atomic step, write .agents/handoff.md (<=80 lines with active files, PNG/MP4 paths, and verification state), and stop for a fresh thread.`;
  } else if (tail.latestCtxTokens >= cfg.warnTokens && state.lastTier < 1) {
    selectedTier = 1;
    message = isOrchestrator
      ? `[neon-fast context] ${ctxK}K/${winK}K (${pct}%). Finish the current milestone cleanly; since Plan mode is read-only, include writing .agents/handoff.md (<=80 lines) as the final Executor step via exit_plan_mode for a fresh thread instead of auto-compacting.`
      : `[neon-fast context] ${ctxK}K/${winK}K (${pct}%). Finish the current milestone cleanly and end with .agents/handoff.md (<=80 lines) for a fresh thread instead of auto-compacting.`;
  } else if (
    cfg.planWarnTokens > 0 &&
    !hasExitedPlanMode &&
    !state.planBudgetWarned &&
    !tail.hasMutatingTool &&
    effectivePlanState !== "exec_mode" &&
    !isExecutorModel(tail.lastModel) &&
    !isExecutorModel(modelName) &&
    tail.latestCtxTokens >= cfg.planWarnTokens &&
    tail.latestCtxTokens < 200_000 &&
    (isOrchestratorModePayload(modelName) ||
      isExplicitPlannerModel(modelName) ||
      isExplicitPlannerModel(tail.lastModel))
  ) {
    selectedTier = 0;
    message = `[neon-fast cache] Initial Plan Mode reached ${ctxK}K tokens before first exit_plan_mode — Executor will start cold at cache=0 (20x uncached cost) and re-prefill every token here. Use quick_outline/batch_search or a research subagent for any remaining discovery, and hand off a complete 1-pass plan via exit_plan_mode soon.`;
  } else {
    return null;
  }

  const nextLastTier: 0 | 1 | 2 =
    selectedTier === 0 ? state.lastTier : selectedTier;
  const nextPlanBudgetWarned = Boolean(
    state.planBudgetWarned || selectedTier === 0 || selectedTier >= 1,
  );

  await writeState(stateDir, statePath, {
    lastTier: nextLastTier,
    lastCtx: tail.latestCtxTokens,
    ...(nextPlanBudgetWarned ? { planBudgetWarned: true } : {}),
    isOrchestrator,
    ...(hasExitedPlanMode ? { hasExitedPlanMode: true } : {}),
    ...(nextPersistedPlanState ? { lastPlanState: nextPersistedPlanState } : {}),
    updatedAt: Date.now(),
  }).catch(() => {});

  return {
    tier: selectedTier,
    ctxTokens: tail.latestCtxTokens,
    message,
  };
}
