import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  resolveNpxCliFromNpmExecPath,
  resolveNpxCliPath,
  resolveSpawnCommand,
  spawnP,
  _resetNpxResolutionWarnForTests,
} from "./tts.mjs";

// Regression: on Windows, a bare bunx may resolve to bunx.cmd, which spawn()
// cannot exec without shell:true — it fails ENOENT, silently swallowed as
// ok:false by the caller. spawnP takes injectable platform/spawnFn params so
// this doesn't need to touch the real process.platform or mock
// node:child_process (whose ESM exports are non-configurable).
function fakeSpawn(captured) {
  return (cmd, args, opts) => {
    captured.push({ cmd, args, opts });
    const p = new EventEmitter();
    setImmediate(() => p.emit("exit", 0));
    return p;
  };
}

// npm's own npx helpers stay available as internals; the commands below use bunx.
const envWithNpxCli = {
  npm_execpath: "/opt/node/lib/node_modules/npm/bin/npm-cli.js",
  npm_node_execpath: "/opt/node/bin/node",
};
const npxCliPath = "/opt/node/lib/node_modules/npm/bin/npx-cli.js";
const pathExists = (path) => path === npxCliPath;

const bunxEnv = { BUN_INSTALL: "C:/Users/person/.bun" };
const bunxPath = "C:/Users/person/.bun/bin/bunx.exe";
const bunxExists = (path) => path === bunxPath;

test("resolveNpxCliFromNpmExecPath finds npx-cli next to npm-cli", () => {
  assert.equal(resolveNpxCliFromNpmExecPath(envWithNpxCli.npm_execpath, pathExists), npxCliPath);
});

test("resolveNpxCliPath finds npx-cli beside node when npm_execpath is unset", () => {
  const node = "C:/Program Files/nodejs/node.exe";
  const expected = "C:/Program Files/nodejs/node_modules/npm/bin/npx-cli.js";
  assert.equal(
    resolveNpxCliPath(undefined, node, (path) => path === expected),
    expected,
  );
});

test("resolveSpawnCommand routes bunx through bunx.exe on win32 without shell:true", () => {
  const resolved = resolveSpawnCommand(
    "bunx",
    ["example-tool", "tts", "C:\\Users\\Test User\\line.txt", "--voice", "am_michael"],
    {},
    "win32",
    bunxEnv,
    bunxExists,
  );
  assert.ok(resolved);
  assert.equal(resolved.cmd, bunxPath);
  assert.deepEqual(resolved.args, [
    "example-tool",
    "tts",
    "C:\\Users\\Test User\\line.txt",
    "--voice",
    "am_michael",
  ]);
  assert.equal(resolved.opts.shell, undefined);
});

test("resolveSpawnCommand preserves Windows bunx shell metacharacters as argv data", () => {
  const resolved = resolveSpawnCommand(
    "bunx",
    ["example-tool", "tts", "hello & calc"],
    {},
    "win32",
    bunxEnv,
    bunxExists,
  );
  assert.ok(resolved);
  assert.deepEqual(resolved.args, ["example-tool", "tts", "hello & calc"]);
});

test("spawnP uses the resolved bunx.exe command for bunx on win32", async () => {
  const captured = [];
  await spawnP("bunx", ["example-tool", "tts"], {}, "win32", fakeSpawn(captured), bunxEnv, bunxExists);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].cmd, bunxPath);
  assert.deepEqual(captured[0].args, ["example-tool", "tts"]);
  assert.equal(captured[0].opts.shell, undefined);
});

test("spawnP does not enable shell for bunx on darwin/linux", async () => {
  const captured = [];
  await spawnP("bunx", ["example-tool", "tts"], {}, "darwin", fakeSpawn(captured));
  assert.equal(captured[0].cmd, "bunx");
  assert.deepEqual(captured[0].args, ["example-tool", "tts"]);
  assert.equal(captured[0].opts.shell, undefined);
});

test("spawnP does not enable shell for non-bunx commands even on win32", async () => {
  const captured = [];
  await spawnP("python3", ["-c", "pass"], {}, "win32", fakeSpawn(captured));
  assert.equal(captured[0].cmd, "python3");
  assert.deepEqual(captured[0].args, ["-c", "pass"]);
  assert.equal(captured[0].opts.shell, undefined);
});

test("spawnP resolves bunx beside the user profile when BUN_INSTALL is unset on win32", async () => {
  _resetNpxResolutionWarnForTests();
  const captured = [];
  const result = await spawnP(
    "bunx",
    ["example-tool", "tts"],
    {},
    "win32",
    fakeSpawn(captured),
    { USERPROFILE: "C:/Users/person" },
    (path) => path === bunxPath,
  );
  assert.equal(result.status, 0);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].cmd, bunxPath);
  assert.deepEqual(captured[0].args, ["example-tool", "tts"]);
});

test("spawnP warns once with an accurate diagnostic when bunx.exe cannot be found", async () => {
  _resetNpxResolutionWarnForTests();
  const errors = [];
  const originalError = console.error;
  console.error = (message) => errors.push(String(message));
  try {
    const env = { BUN_INSTALL: "C:/missing/.bun" };
    const missing = () => false;
    assert.equal(
      (await spawnP("bunx", ["example-tool", "tts"], {}, "win32", fakeSpawn([]), env, missing))
        .status,
      -1,
    );
    assert.equal(
      (await spawnP("bunx", ["example-tool", "tts"], {}, "win32", fakeSpawn([]), env, missing))
        .status,
      -1,
    );
  } finally {
    console.error = originalError;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /BUN_INSTALL \(C:\/missing\/\.bun\)/);
  assert.doesNotMatch(errors[0], /BUN_INSTALL is unset/);
});

test("bunx hyperframes runs the CLI handed over in HYPERFRAMES_CLI_ENTRY on every platform", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    const env = { ...bunxEnv, HYPERFRAMES_CLI_ENTRY: "/opt/hf/bin/hyperframes.mjs" };
    const resolved = resolveSpawnCommand(
      "bunx",
      ["hyperframes", "tts", "a & b"],
      {},
      platform,
      env,
      bunxExists,
    );
    assert.equal(resolved.cmd, process.execPath);
    assert.deepEqual(resolved.args, ["/opt/hf/bin/hyperframes.mjs", "tts", "a & b"]);
  }
});

test("bunx hyperframes without a handed-over CLI throws the fix instead of resolving it", () => {
  for (const env of [{}, { HYPERFRAMES_CLI_ENTRY: "bin/hyperframes.mjs" }]) {
    assert.throws(
      () => resolveSpawnCommand("bunx", ["hyperframes", "tts"], {}, "darwin", env, bunxExists),
      /HYPERFRAMES_CLI_ENTRY/,
    );
  }
});
