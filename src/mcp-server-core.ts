import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpStdioServer, type McpToolDefinition } from "./protocol/mcp.js";
import { MCP_CALL_BUDGET_SEC } from "./utils/exec-utils.js";
import {
  readSavedEditsFormatSync,
  resolveHostCompat,
  type EditsFormatMode,
  type ResolvedHostCompat,
} from "./utils/host-compat.js";
import { runApplyEdits, type ApplyEditsInput } from "./tools/apply-edits.js";
import { runBatchSearch, type BatchSearchInput } from "./tools/batch-search.js";
import {
  runQuickOutline,
  runReadSlices,
  type QuickOutlineInput,
  type ReadSlicesInput,
} from "./tools/read-slices.js";
import { runChecks, type RunChecksInput } from "./tools/run-checks.js";
import {
  canonicalizeDirSync,
  detectPluginInstallDir,
  isFullAbsolutePath,
} from "./utils/session-workspace.js";

const SERVER_VERSION = "1.0.0";
const DEFAULT_PLUGIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const ALL_MCP_TOOLS = [
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks",
] as const;

export type AgyFastToolName = (typeof ALL_MCP_TOOLS)[number];
const ALL_MCP_TOOL_SET = new Set<string>(ALL_MCP_TOOLS);

export type SchemaCompatMode = "standard" | "minimal";

export interface AgyFastServerOptions {
  env?: NodeJS.ProcessEnv;
  configEditsFormat?: EditsFormatMode;
  schemaCompat?: SchemaCompatMode;
  processCwd?: () => string;
  pluginRoot?: string;
  tools?: readonly AgyFastToolName[] | ReadonlySet<AgyFastToolName>;
}

export function parseToolFilter(
  raw: string,
  sourceLabel = "--tools",
): Set<AgyFastToolName> {
  const parts = raw.split(",").map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new Error(
      `Invalid ${sourceLabel} value "${raw}". Expected comma-separated tool names from: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  const invalid = parts.filter((p) => !ALL_MCP_TOOL_SET.has(p));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in ${sourceLabel}: ${invalid.join(", ")}. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  return new Set(parts as AgyFastToolName[]);
}

function normalizeProvidedTools(
  tools: Iterable<AgyFastToolName>,
): Set<AgyFastToolName> {
  const list = [...tools];
  if (list.length === 0) {
    throw new Error(
      `Invalid options.tools value (empty). Expected at least one tool from: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  const invalid = list.filter((name) => !ALL_MCP_TOOL_SET.has(name));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown tool(s) in options.tools: ${invalid.join(", ")}. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`,
    );
  }
  return new Set(list);
}

const MINIMAL_SCHEMA_STRIPPED_KEYWORDS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "multipleOf",
  "additionalProperties",
  "default",
]);

export function parseSchemaCompatMode(raw: unknown): SchemaCompatMode | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "standard" || v === "minimal") return v;
  return null;
}

/**
 * Recursively strips JSON Schema constraint/annotation keywords (minimum,
 * maximum, minItems, maxItems, additionalProperties, default, etc.) for hosts
 * requiring a strict minimal JSON Schema subset while preserving schema
 * structure and property names (including properties literally named "pattern").
 * Runtime argument validation inside every tool remains unchanged.
 */
export function sanitizeSchemaToMinimalSubset(
  node: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (MINIMAL_SCHEMA_STRIPPED_KEYWORDS.has(key)) continue;
    if (
      key === "properties" &&
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(
        value as Record<string, unknown>,
      )) {
        props[propName] =
          propSchema !== null &&
          typeof propSchema === "object" &&
          !Array.isArray(propSchema)
            ? sanitizeSchemaToMinimalSubset(propSchema as Record<string, unknown>)
            : propSchema;
      }
      out.properties = props;
    } else if (
      key === "items" &&
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      out.items = sanitizeSchemaToMinimalSubset(value as Record<string, unknown>);
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        item !== null && typeof item === "object" && !Array.isArray(item)
          ? sanitizeSchemaToMinimalSubset(item as Record<string, unknown>)
          : item,
      );
    } else if (value !== null && typeof value === "object") {
      out[key] = sanitizeSchemaToMinimalSubset(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

type ParsedServerCliArgs =
  | { ok: true; help: true }
  | {
      ok: true;
      help: false;
      schemaCompat?: SchemaCompatMode;
      tools?: Set<AgyFastToolName>;
    }
  | { ok: false; error: string };

export function parseMcpServerCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedServerCliArgs {
  let schemaCompat: SchemaCompatMode | undefined;
  let tools: Set<AgyFastToolName> | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      return { ok: true, help: true };
    }
    if (arg === "--tools" || arg.startsWith("--tools=")) {
      let rawTools: string;
      if (arg.startsWith("--tools=")) {
        rawTools = arg.slice("--tools=".length);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) {
          return {
            ok: false,
            error: `Missing value after --tools. Valid tools: ${ALL_MCP_TOOLS.join(", ")}.`,
          };
        }
        rawTools = next;
        i++;
      }
      try {
        tools = parseToolFilter(rawTools, "--tools");
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      continue;
    }
    if (arg === "--schema-compat" || arg.startsWith("--schema-compat=")) {
      const rawValue = arg.startsWith("--schema-compat=")
        ? arg.slice("--schema-compat=".length)
        : argv[++i];
      if (rawValue === undefined || !rawValue.trim()) {
        return {
          ok: false,
          error: "Missing value for --schema-compat (expected: standard | minimal).",
        };
      }
      const parsed = parseSchemaCompatMode(rawValue);
      if (!parsed) {
        return {
          ok: false,
          error: `Invalid --schema-compat value ${JSON.stringify(rawValue)} (expected: standard | minimal).`,
        };
      }
      schemaCompat = parsed;
      continue;
    }
    return {
      ok: false,
      error: `Unknown argument ${JSON.stringify(arg)}. Run with --help for usage.`,
    };
  }
  if (tools === undefined) {
    const envTools =
      env.AGY_FAST_NEO_TOOLS?.trim() || env.AGY_FAST_TOOLS?.trim();
    if (envTools) {
      const envName = env.AGY_FAST_NEO_TOOLS?.trim()
        ? "AGY_FAST_NEO_TOOLS"
        : "AGY_FAST_TOOLS";
      try {
        tools = parseToolFilter(envTools, envName);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }
  return { ok: true, help: false, schemaCompat, tools };
}

export function parseServerCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { help: boolean; schemaCompat?: SchemaCompatMode; tools?: Set<AgyFastToolName> } {
  const parsed = parseMcpServerCliArgs(argv, env);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  if (parsed.help) {
    return { help: true };
  }
  return {
    help: false,
    schemaCompat: parsed.schemaCompat,
    tools: parsed.tools,
  };
}

export function printMcpServerHelp(): void {
  process.stdout.write(
    [
      "agy-fast-neo MCP stdio server",
      "",
      "Usage:",
      "  agy-fast-neo-mcp [--tools <tool1,tool2,...>] [--schema-compat <standard|minimal>]",
      "  agy-fast-neo mcp [--tools <tool1,tool2,...>] [--schema-compat <standard|minimal>]",
      "  agy-fast-neo-mcp --cli <search|outline|slice|edit|check> [args...]",
      "",
      "Options:",
      "  --tools <list>",
      "      Comma-separated subset of MCP tools to expose",
      `      (valid: ${ALL_MCP_TOOLS.join(", ")}; env: AGY_FAST_NEO_TOOLS / AGY_FAST_TOOLS).`,
      "  --schema-compat <standard|minimal>",
      "      Schema keyword profile for tools/list (env: AGY_FAST_NEO_SCHEMA_COMPAT / AGY_FAST_SCHEMA_COMPAT).",
      "      'minimal' strips constraint/annotation keywords (minimum/maximum/minItems/maxItems/additionalProperties/default)",
      "      for strict JSON Schema subset hosts while keeping all runtime checks intact.",
      "  -h, --help",
      "      Show this help message.",
      "",
    ].join("\n"),
  );
}

function isSameDir(a: string, b: string): boolean {
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// A host that reports no MCP roots may start the server somewhere that is never a workspace:
// the filesystem root or the user's home directory itself. Resolving an omitted or relative
// `cwd` there writes files and runs commands outside any project, so ask for `cwd` instead.
function detectNonWorkspaceCwd(
  env: NodeJS.ProcessEnv,
  currentCwd: string,
): { dir: string; place: string } | null {
  const canonCwd = canonicalizeDirSync(currentCwd);
  if (path.parse(canonCwd).root === canonCwd) {
    return { dir: canonCwd, place: "the filesystem root" };
  }
  const driveHome =
    process.platform === "win32" &&
    typeof env.HOMEDRIVE === "string" &&
    typeof env.HOMEPATH === "string" &&
    env.HOMEDRIVE.trim() &&
    env.HOMEPATH.trim()
      ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}`
      : "";
  const homes = [env.HOME, env.USERPROFILE, driveHome]
    .map((h) => (typeof h === "string" ? h.trim() : ""))
    .filter((h) => h && isFullAbsolutePath(h));
  if (homes.length === 0 && env === process.env) {
    try {
      const osHome = os.homedir();
      if (isFullAbsolutePath(osHome)) homes.push(osHome);
    } catch {
      // No home directory to compare against
    }
  }
  for (const home of homes) {
    if (home && isSameDir(canonCwd, canonicalizeDirSync(home))) {
      return { dir: canonCwd, place: "the home directory" };
    }
  }
  return null;
}

function detectPluginInstallCwd(
  env: NodeJS.ProcessEnv,
  currentCwd: string,
  scriptPluginRoot: string,
): string | null {
  return detectPluginInstallDir(currentCwd, scriptPluginRoot, env);
}

function parseMaybeArrayForCwdCheck(raw: unknown, allowBareString = false): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    if (allowBareString) return [trimmed];
  }
  return null;
}

function extractLineRangePathPrefix(spec: string): string {
  const trimmed = spec.trim();
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) return "";
  // Preserve Windows drive prefixes (e.g. C:\file.ts:1-10) by only stripping trailing line ranges
  const suffix = trimmed.slice(colonIdx + 1);
  if (!/^\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/.test(suffix)) return "";
  return trimmed.slice(0, colonIdx).trim();
}

function nearestExistingDirSync(targetPath: string): string | null {
  let cur = path.resolve(targetPath);
  for (let depth = 0; depth < 32; depth++) {
    try {
      const st = fs.statSync(cur);
      if (st.isDirectory()) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
  return null;
}

/**
 * When a host omits MCP roots/list and starts the server in a non-workspace directory
 * (plugin dir / $HOME / root), allow omitting `cwd` ONLY if every target path in the call
 * is already an explicit full absolute path and no implicit workspace scan/command exists.
 */
function inferCwdFromExplicitAbsoluteTargets(
  toolName: AgyFastToolName,
  args: Record<string, unknown>,
): string | null {
  const absTargets: string[] = [];
  if (toolName === "quick_outline") {
    const rawPaths =
      args.paths !== undefined
        ? args.paths
        : args.outlines !== undefined
          ? args.outlines
          : args.files;
    const paths = parseMaybeArrayForCwdCheck(rawPaths, true);
    if (!paths || paths.length === 0) return null;
    for (const item of paths) {
      if (typeof item !== "string" || !isFullAbsolutePath(item.trim())) return null;
      absTargets.push(item.trim());
    }
  } else if (toolName === "read_slices") {
    const outlines = args.outlines !== undefined ? parseMaybeArrayForCwdCheck(args.outlines, true) : [];
    const slices = args.slices !== undefined ? parseMaybeArrayForCwdCheck(args.slices, false) : [];
    const lineRanges = args.lineRanges !== undefined ? parseMaybeArrayForCwdCheck(args.lineRanges, true) : [];
    if (!outlines || !slices || !lineRanges) return null;
    if (outlines.length === 0 && slices.length === 0 && lineRanges.length === 0) return null;
    for (const o of outlines) {
      if (typeof o !== "string" || !isFullAbsolutePath(o.trim())) return null;
      absTargets.push(o.trim());
    }
    for (const s of slices) {
      if (typeof s === "string") {
        const p = extractLineRangePathPrefix(s);
        if (!p || !isFullAbsolutePath(p)) return null;
        absTargets.push(p);
        continue;
      }
      if (!s || typeof s !== "object" || Array.isArray(s)) return null;
      const p = (s as Record<string, unknown>).path;
      if (typeof p !== "string" || !isFullAbsolutePath(p.trim())) return null;
      absTargets.push(p.trim());
    }
    for (const lr of lineRanges) {
      if (typeof lr !== "string") return null;
      const p = extractLineRangePathPrefix(lr);
      if (!p || !isFullAbsolutePath(p)) return null;
      absTargets.push(p);
    }
  } else if (toolName === "apply_edits") {
    const hasVerify =
      args.verify !== undefined &&
      args.verify !== null &&
      (typeof args.verify !== "string" || args.verify.trim() !== "");
    if (hasVerify) {
      if (
        typeof args.verify === "object" &&
        !Array.isArray(args.verify) &&
        typeof (args.verify as Record<string, unknown>).cwd === "string" &&
        isFullAbsolutePath(((args.verify as Record<string, unknown>).cwd as string).trim())
      ) {
        absTargets.push(((args.verify as Record<string, unknown>).cwd as string).trim());
      } else {
        return null;
      }
    }
    const edits = parseMaybeArrayForCwdCheck(args.edits, false);
    if (!edits || edits.length === 0) return null;
    for (const e of edits) {
      if (!e || typeof e !== "object" || Array.isArray(e)) return null;
      const p = (e as Record<string, unknown>).path;
      if (typeof p !== "string" || !isFullAbsolutePath(p.trim())) return null;
      absTargets.push(p.trim());
    }
  } else if (toolName === "batch_search") {
    const queries = parseMaybeArrayForCwdCheck(args.queries, false);
    if (!queries || queries.length === 0) return null;
    for (const q of queries) {
      if (!q || typeof q !== "object" || Array.isArray(q)) return null;
      const p = (q as Record<string, unknown>).path;
      if (typeof p !== "string" || !isFullAbsolutePath(p.trim())) return null;
      absTargets.push(p.trim());
    }
  } else if (toolName === "run_checks") {
    const commands = parseMaybeArrayForCwdCheck(args.commands, false);
    if (!commands || commands.length === 0) return null;
    for (const c of commands) {
      if (!c || typeof c !== "object" || Array.isArray(c)) return null;
      const cCwd = (c as Record<string, unknown>).cwd;
      if (typeof cCwd !== "string" || !isFullAbsolutePath(cCwd.trim())) return null;
      absTargets.push(cCwd.trim());
    }
  }

  if (absTargets.length === 0) return null;
  for (const target of absTargets) {
    const dir = nearestExistingDirSync(target);
    if (dir) return dir;
  }
  return null;
}

function buildApplyEditsToolDefinition(
  compat: ResolvedHostCompat,
): McpToolDefinition {
  const preferStringEdits = compat.editsFormat === "string";
  const editsSchema = preferStringEdits
    ? {
        type: "string",
        description:
          'JSON array string (1-50 files): [{"path","hunks"?:[{"target","replacement","startLine"?,"endLine"?,"replaceAll"?}],"create"?,"overwrite"?}]. Exact target in 1-based window (all if replaceAll). Nonempty hunks XOR full-file create. overwrite allows replacing via create. Native arrays also work, but call_mcp_tool can turn long ones into [].',
      }
    : {
        type: "array",
        minItems: 1,
        maxItems: 50,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                path: { type: "string" },
                hunks: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      target: { type: "string" },
                      replacement: { type: "string" },
                      startLine: { type: "integer", minimum: 1 },
                      endLine: { type: "integer", minimum: 1 },
                      replaceAll: { type: "boolean" },
                    },
                    required: ["target", "replacement"],
                  },
                },
                create: { type: "string" },
                overwrite: { type: "boolean" },
              },
              required: ["path"],
            },
          };

  const baseDesc = `Atomic multi-file edits. One edits entry per file; copy exact target. Omit line bounds for a unique target; 1-based bounds. bestEffort commits valid files. dryRun validates. verify in cwd (def 60s/4k, <=${MCP_CALL_BUDGET_SEC}s). diff: +-2L. 8800B max; abs cwd if no roots/list.`;

  return {
    name: "apply_edits",
    description: preferStringEdits
      ? baseDesc
      : `${baseDesc} Use create XOR hunks; overwrite replaces; replaceAll covers scope.`,
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        edits: editsSchema,
        dryRun: { type: "boolean" },
        bestEffort: { type: "boolean" },
        diff: { type: "boolean" },
        verify: { type: "string" },
        verifyTimeoutSec: {
          type: "integer",
          minimum: 1,
          maximum: MCP_CALL_BUDGET_SEC,
          default: 60,
        },
        maxVerifyChars: {
          type: "integer",
          minimum: 300,
          maximum: 7500,
          default: 4000,
        },
      },
      required: ["edits"],
    },
  };
}

export function createAgyFastServer(
  options: AgyFastServerOptions = {},
): McpStdioServer {
  const env = options.env ?? process.env;
  const getProcessCwd = options.processCwd ?? (() => process.cwd());
  const scriptPluginRoot = options.pluginRoot ?? DEFAULT_PLUGIN_ROOT;
  const savedEditsFormat =
    options.configEditsFormat ?? readSavedEditsFormatSync(env);
  const selectedTools =
    options.tools !== undefined ? normalizeProvidedTools(options.tools) : undefined;
  const shouldRegister = (name: AgyFastToolName): boolean =>
    !selectedTools || selectedTools.has(name);
  const schemaCompat: SchemaCompatMode =
    options.schemaCompat ??
    parseSchemaCompatMode(
      env.AGY_FAST_NEO_SCHEMA_COMPAT || env.AGY_FAST_SCHEMA_COMPAT,
    ) ??
    "standard";
  const applySchemaCompat = (def: McpToolDefinition): McpToolDefinition =>
    schemaCompat === "minimal"
      ? { ...def, inputSchema: sanitizeSchemaToMinimalSubset(def.inputSchema) }
      : def;
  let hostCompat = resolveHostCompat({
    env,
    configEditsFormat: savedEditsFormat,
  });

  // agy starts plugin servers in the plugin directory; resolve omitted or relative
  // tool `cwd` values against the first valid workspace root without mutating process.cwd().
  // Never silently fall back to the installed plugin directory, the filesystem root or the
  // home directory when roots/list is unavailable.
  let defaultCwd: string | undefined;

  const resolveToolArgs = <T extends { cwd?: string }>(
    toolName: AgyFastToolName,
    args: Record<string, unknown>,
  ): { ok: true; value: T } | { ok: false; error: string } => {
    if (args.cwd !== undefined && args.cwd !== null && typeof args.cwd !== "string") {
      return {
        ok: false,
        error: `Error: 'cwd' must be a string path (received ${Array.isArray(args.cwd) ? "array" : typeof args.cwd}).`,
      };
    }
    const rawCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
    const isHomePath =
      rawCwd === "~" || rawCwd.startsWith("~/") || rawCwd.startsWith("~\\");
    if (!rawCwd) {
      if (defaultCwd) {
        return {
          ok: true,
          value: { ...args, cwd: defaultCwd } as unknown as T,
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot,
      );
      if (pluginFallbackDir) {
        const inferred = inferCwdFromExplicitAbsoluteTargets(toolName, args);
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred } as unknown as T,
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). Pass the active workspace root explicitly in 'cwd'.`,
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        const inferred = inferCwdFromExplicitAbsoluteTargets(toolName, args);
        if (inferred) {
          return {
            ok: true,
            value: { ...args, cwd: inferred } as unknown as T,
          };
        }
        return {
          ok: false,
          error: `Error: 'cwd' is required because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. Pass the active workspace root explicitly in 'cwd'.`,
        };
      }
      return {
        ok: true,
        value: { ...args, cwd: undefined } as unknown as T,
      };
    }
    if (!path.isAbsolute(rawCwd) && !isHomePath) {
      if (defaultCwd) {
        return {
          ok: true,
          value: { ...args, cwd: path.resolve(defaultCwd, rawCwd) } as unknown as T,
        };
      }
      const pluginFallbackDir = detectPluginInstallCwd(
        env,
        getProcessCwd(),
        scriptPluginRoot,
      );
      if (pluginFallbackDir) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started inside the plugin directory (${pluginFallbackDir}). Received relative cwd: ${JSON.stringify(rawCwd)}.`,
        };
      }
      const nonWorkspace = detectNonWorkspaceCwd(env, getProcessCwd());
      if (nonWorkspace) {
        return {
          ok: false,
          error: `Error: 'cwd' must be an absolute workspace path because this host did not report a workspace root via MCP roots/list and the MCP server started in ${nonWorkspace.place} (${nonWorkspace.dir}), which is not a workspace. Received relative cwd: ${JSON.stringify(rawCwd)}.`,
        };
      }
    }
    return { ok: true, value: { ...args, cwd: rawCwd } as unknown as T };
  };

  const server = new McpStdioServer({
    name: "agy-fast-neo",
    version: SERVER_VERSION,
    instructions:
      "Batch independent searches, outlines, edits, and checks in one call (8800B inline cap); keep 1-2 <=800L reads or >150L known ranges on parallel read_file. Always pass absolute workspace cwd if roots/list is unavailable. Lazy read_slices accepts { cwd?, outlines?: string[], slices?: [{ path, ranges: [[s,e]] }], lineRanges?: ['path:s-e,s2-e2'], maxChars?: 8500 }.",
    onInitialize: ({ clientInfo }) => {
      hostCompat = resolveHostCompat({
        clientInfo,
        env,
        configEditsFormat: savedEditsFormat,
      });
    },
    shouldRequestRoots: (_toolName, args) => {
      const rawCwd = args.cwd;
      if (rawCwd !== undefined && rawCwd !== null && typeof rawCwd !== "string") {
        return false;
      }
      if (typeof rawCwd !== "string" || !rawCwd.trim()) return true;
      const trimmed = rawCwd.trim();
      const isHome =
        trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\");
      return !path.isAbsolute(trimmed) && !isHome;
    },
    onWorkspaceRoots: (paths) => {
      for (const candidate of paths) {
        try {
          if (fs.statSync(candidate).isDirectory()) {
            defaultCwd = candidate;
            return;
          }
        } catch {
          // Ignore nonexistent or inaccessible root paths
        }
      }
    },
  });

  if (shouldRegister("batch_search")) {
    server.registerTool(
    applySchemaCompat({
      name: "batch_search",
      description:
        "Parallel search: text, regex, fuzzy, glob (*/{a,b}, no |), read-only git. path rel/abs; glob filters text/regex; fileType lang/ext; multiline spans lines. Def: content, caseSensitive=true, contextLines=0..10(0), maxResults=40(<=200), sortBy=path, maxChars=8500 (8800B max); abs cwd if no roots/list.",
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          queries: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                type: {
                  type: "string",
                  enum: ["text", "regex", "glob", "fuzzy", "git"],
                },
                pattern: { type: "string" },
                path: { type: "string" },
                glob: { type: "string" },
                multiline: { type: "boolean" },
                outputMode: {
                  type: "string",
                  enum: ["content", "files_with_matches", "count"],
                  default: "content",
                },
                fileType: { type: "string" },
                sortBy: { type: "string", enum: ["path", "mtime"], default: "path" },
                caseSensitive: { type: "boolean", default: true },
                contextLines: { type: "integer", minimum: 0, maximum: 10, default: 0 },
                maxResults: { type: "integer", minimum: 1, maximum: 200, default: 40 },
              },
              required: ["type", "pattern"],
            },
          },
          maxChars: { type: "integer", minimum: 500, maximum: 8800, default: 8500 },
        },
        required: ["queries"],
      },
    }),
    async (args) => {
      const resolved = resolveToolArgs<BatchSearchInput>("batch_search", args);
      if (!resolved.ok) return { text: resolved.error, isError: true };
      return runBatchSearch(resolved.value);
    },
  );
  }

  if (shouldRegister("apply_edits")) {
    server.registerTool(
    () => applySchemaCompat(buildApplyEditsToolDefinition(hostCompat)),
    async (args) => {
      const resolved = resolveToolArgs<ApplyEditsInput>("apply_edits", args);
      if (!resolved.ok) return { text: resolved.error, isError: true };
      return runApplyEdits(resolved.value);
    },
  );
  }

  if (shouldRegister("read_slices")) {
    server.registerTool(
    applySchemaCompat({
      name: "read_slices",
      description:
        "Batch outlines (<=40) + tiny <=120L slices (1-based [s,e] or lineRanges 'path:s-e,s2-e2'; <=30). Prefer parallel read_file for >150 known lines (agy: 46KB, 0 cloud check). Def maxChars=8500 (8800B max); abs cwd if no roots/list.",
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          outlines: {
            type: "array",
            maxItems: 40,
            items: { type: "string" },
          },
          slices: {
            type: "array",
            maxItems: 30,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                path: { type: "string" },
                ranges: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "array",
                    minItems: 2,
                    maxItems: 2,
                    items: { type: "integer", minimum: 1 },
                  },
                },
              },
              required: ["path", "ranges"],
            },
          },
          lineRanges: {
            type: "array",
            maxItems: 30,
            items: { type: "string" },
          },
          maxChars: { type: "integer", minimum: 1000, maximum: 8800, default: 8500 },
        },
      },
    }),
    async (args) => {
      const resolved = resolveToolArgs<ReadSlicesInput>("read_slices", args);
      if (!resolved.ok) return { text: resolved.error, isError: true };
      return runReadSlices(resolved.value);
    },
  );
  }

  if (shouldRegister("quick_outline")) {
    server.registerTool(
    applySchemaCompat({
      name: "quick_outline",
      description:
        "Symbol/section line-range maps across <=40 large files (prefer 10-20; TS/JS/HTML/Vue/Svelte/CSS/Py/GDScript/Go/Rust/Java/MD/JSON/YAML) before parallel ranged read_file. Flat paths array. Def maxChars=8500 (8800B max); abs cwd if no roots/list.",
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          paths: {
            type: "array",
            minItems: 1,
            maxItems: 40,
            items: { type: "string" },
          },
          maxChars: { type: "integer", minimum: 1000, maximum: 8800, default: 8500 },
        },
        required: ["paths"],
      },
    }),
    async (args) => {
      const resolved = resolveToolArgs<QuickOutlineInput>("quick_outline", args);
      if (!resolved.ok) return { text: resolved.error, isError: true };
      return runQuickOutline(resolved.value);
    },
  );
  }

  if (shouldRegister("run_checks")) {
    server.registerTool(
    applySchemaCompat({
      name: "run_checks",
      description:
        `Batch >=2 independent non-interactive shell cmds concurrently (1 lightweight cmd -> run_command). Omit outputMode (defaults compact: 1-line pass summary + failures); pass "full" ONLY when exit-0 stdout is needed. Def: concurrency=4 (1..8), timeoutSec=60, maxChars=8000 (8800B max). Shared ${MCP_CALL_BUDGET_SEC}s budget (agy drops 180s). command.cwd overrides; name labels. Abs cwd if no roots/list.`,
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
          commands: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                name: { type: "string" },
                command: { type: "string" },
                cwd: { type: "string" },
                timeoutSec: { type: "integer", minimum: 1, maximum: MCP_CALL_BUDGET_SEC },
              },
              required: ["command"],
            },
          },
          concurrency: { type: "integer", minimum: 1, maximum: 8, default: 4 },
          timeoutSec: { type: "integer", minimum: 1, maximum: MCP_CALL_BUDGET_SEC, default: 60 },
          outputMode: { type: "string", enum: ["compact", "full"], default: "compact" },
          maxChars: { type: "integer", minimum: 500, maximum: 8800, default: 8000 },
        },
        required: ["commands"],
      },
    }),
    async (args) => {
      const resolved = resolveToolArgs<RunChecksInput>("run_checks", args);
      if (!resolved.ok) return { text: resolved.error, isError: true };
      return runChecks(resolved.value);
    },
  );
  }

  return server;
}
