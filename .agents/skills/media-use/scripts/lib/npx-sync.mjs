import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

function resolveNpxCliPath(env, pathExists) {
  const npmExecPath = env.npm_execpath;
  const nodeExecPath = env.npm_node_execpath || process.execPath;
  if (npmExecPath) {
    const fileName = npmExecPath.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
    const candidate =
      fileName === "npx-cli.js" ? npmExecPath : join(dirname(npmExecPath), "npx-cli.js");
    if (pathExists(candidate)) return candidate;
  }
  const besideNode = join(dirname(nodeExecPath), "node_modules", "npm", "bin", "npx-cli.js");
  return pathExists(besideNode) ? besideNode : null;
}

// Sync-spawn analog of the audio engine's spawnP, for execFileSync call sites
// that must hard-fail (rather than fall through to another provider) when bunx
// cannot be resolved. On Windows a bare "bunx" may be bunx.cmd (the npm shim,
// like npx.cmd), which execFileSync/spawnSync cannot exec (spawnSync bunx ENOENT) —
// resolveSpawnCommand reroutes it to bunx.exe, no shell:true.
//
// `platform`/`env`/`pathExists` params (defaulting to the real values) exist
// so tests can exercise the win32 branch without mocking node:child_process
// (its ESM exports are non-configurable) — same idiom as spawnP and
// localTtsGenerate.
// The HyperFrames CLI or plugin launcher that starts this code hands over its own entry file, so
// `bunx hyperframes` runs that same CLI with the same Node. Without one it fails rather than
// letting bunx resolve `hyperframes` from the project.
function launchingCliInvocation(argv, opts, env) {
  if (argv[0] !== "hyperframes") return null;
  const entry = env.HYPERFRAMES_CLI_ENTRY;
  if (!entry || !isAbsolute(entry)) {
    throw new Error(
      "No HyperFrames CLI was handed to this helper, and it does not look one up in the project. " +
        "Run the helper through the plugin launcher (`plugin-cli.mjs --script <helper> ...`), or set " +
        "HYPERFRAMES_CLI_ENTRY to the absolute path of your installed CLI's bin/hyperframes.mjs.",
    );
  }
  return {
    cmd: process.execPath,
    args: [entry, ...argv.slice(1).map((arg) => String(arg))],
    opts: { stdio: "ignore", windowsHide: true, ...opts },
  };
}

function resolveBunxPath(env, pathExists) {
  const candidates = [
    env.BUN_INSTALL && join(env.BUN_INSTALL, "bin", "bunx.exe"),
    env.USERPROFILE && join(env.USERPROFILE, ".bun", "bin", "bunx.exe"),
  ].filter(Boolean);
  return candidates.find((path) => pathExists(path)) ?? null;
}

export function resolveNpxInvocation(
  argv,
  opts,
  platform = process.platform,
  env = process.env,
  pathExists = existsSync,
) {
  const resolved =
    launchingCliInvocation(argv, opts, env) ??
    (platform !== "win32"
      ? { cmd: "bunx", args: argv, opts: { stdio: "ignore", ...opts } }
      : (() => {
          const bunxPath = resolveBunxPath(env, pathExists);
          return bunxPath
            ? {
                cmd: bunxPath,
                args: argv.map((arg) => String(arg)),
                opts: { stdio: "ignore", windowsHide: true, ...opts },
              }
            : null;
        })());
  if (!resolved) {
    // bunx-on-win32 with no resolvable bunx.exe — same terminal condition
    // spawnP warns about, surfaced as a throw for callers with no fallback.
    throw new Error(
      "cannot run bunx on Windows: bunx.exe was not found " +
        "(install Bun from https://bun.sh, or set BUN_INSTALL)",
    );
  }
  return resolved;
}
