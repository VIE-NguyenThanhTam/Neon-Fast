import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");

const entrypoints = [
  {
    in: path.join(rootDir, "src", "mcp-server.ts"),
    out: path.join(distDir, "mcp-server.mjs"),
    banner: "#!/usr/bin/env node\n// neon-fast MCP Stdio Server (bundled zero-dependency ESM)\n",
    executable: true,
  },
  {
    in: path.join(rootDir, "src", "session-start.ts"),
    out: path.join(distDir, "session-start.mjs"),
    banner: "// neon-fast SessionStart Hook (bundled zero-dependency ESM)\n",
  },
  {
    in: path.join(rootDir, "src", "pre-invocation.ts"),
    out: path.join(distDir, "pre-invocation.mjs"),
    banner: "// neon-fast PreInvocation Context Guard Hook (bundled zero-dependency ESM)\n",
  },
  {
    in: path.join(rootDir, "src", "benchmark.ts"),
    out: path.join(distDir, "benchmark.mjs"),
    banner: "#!/usr/bin/env node\n// neon-fast Offline Transcript Benchmark CLI\n",
    executable: true,
  },
  {
    in: path.join(rootDir, "src", "updater.ts"),
    out: path.join(distDir, "updater.mjs"),
    banner: "#!/usr/bin/env node\n// neon-fast Background & CLI Auto-Updater (zero-dependency ESM)\n",
    executable: true,
  },
];

await fs.mkdir(distDir, { recursive: true });

for (const entry of entrypoints) {
  await build({
    entryPoints: [entry.in],
    outfile: entry.out,
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    minify: false,
    sourcemap: false,
    legalComments: "none",
    banner: { js: entry.banner },
  });
  if (entry.executable && process.platform !== "win32") {
    await fs.chmod(entry.out, 0o755);
  }
  const stat = await fs.stat(entry.out);
  const rel = path.relative(rootDir, entry.out);
  console.log(`Built ${rel} (${(stat.size / 1024).toFixed(1)} KB)`);
}

const skipRust =
  process.argv.includes("--skip-rust") || process.env.NEON_FAST_SKIP_RUST === "1";
const cargoManifest = path.join(rootDir, "rust", "Cargo.toml");
const hasCargoManifest = await fs
  .stat(cargoManifest)
  .then((s) => s.isFile())
  .catch(() => false);

if (!skipRust && hasCargoManifest) {
  const cargoCheck = spawnSync("cargo", ["--version"], { stdio: "ignore" });
  if (!cargoCheck.error && cargoCheck.status === 0) {
    const buildRes = spawnSync(
      "cargo",
      ["build", "--release", "--manifest-path", cargoManifest],
      { cwd: rootDir, encoding: "utf8" },
    );
    if (buildRes.status === 0) {
      const exeExt = process.platform === "win32" ? ".exe" : "";
      const builtBin = path.join(rootDir, "rust", "target", "release", `neon-fast-rs${exeExt}`);
      const outBinDir = path.join(rootDir, "bin");
      const outBin = path.join(outBinDir, `neon-fast-rs${exeExt}`);
      await fs.mkdir(outBinDir, { recursive: true });
      await fs.copyFile(builtBin, outBin);
      if (process.platform !== "win32") {
        await fs.chmod(outBin, 0o755);
      }
      const stat = await fs.stat(outBin);
      console.log(`Built bin/neon-fast-rs${exeExt} (${(stat.size / 1024).toFixed(1)} KB)`);
    } else {
      console.warn(`Warning: cargo release build failed (using Node fallback):\n${buildRes.stderr || buildRes.stdout}`);
    }
  }
}
