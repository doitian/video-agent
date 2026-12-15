#!/usr/bin/env bun
// Updates the skills bundled in .agents/skills.
//
// Hyperframes and Remotion are managed by the `skills` CLI and tracked in
// skills-lock.json. ffmpeg-skill ships its own installer, so it is excluded
// from `bunx skills` and refreshed with `bunx ffmpeg-skill` into the
// project-local skill directory.
//
// `bunx skills add` never removes a skill that upstream retired, and
// `bunx skills update --prune` refuses to prune this tree because the bundled
// files are patched after install and so carry no trusted content hash. This
// script therefore resolves the published set per source itself and prunes the
// directories and lock entries upstream no longer publishes.
//
// After those installs, Pi (`pi -p`, default model) rewrites the bundled files:
// scrub every prompt to install skills into user-level agent directories,
// prefer `bunx` over `npx`, and run Python through mise in the docs.

import { spawnSync } from "bun";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const skillsDir = join(root, ".agents", "skills");
const lockPath = join(root, "skills-lock.json");
const managedSources = ["heygen-com/hyperframes", "remotion-dev/skills"];
const skillArgs = ["--skill", "*", "-a", "codex", "--copy", "-y"];

const patchPrompt = `Edit only files under .agents/skills in this repo. Do not commit. Do not edit README, scripts, or anything outside .agents/skills.

This workspace installs skills project-locally with \`bunx skills\` / \`bunx ffmpeg-skill\`; \`bun scripts/update-skills.js\`, run from the repository root, refreshes them. Never tell an agent or the person to install, refresh or check skills with the HyperFrames CLI or the skills CLI: \`hyperframes skills update\`, \`hyperframes skills\`, \`hyperframes skills check\`, \`skills add heygen-com/hyperframes\`, \`skills add remotion-dev/skills\` and \`skills update <names>\` all write user-level skill directories for every detected agent, which this project must never do.

Do all three of the following, in order. Read the current files and rewrite them so they still make sense after future upstream wording changes — do not rely on one brittle regex.

1. Scrub every instruction to install, refresh or check skills through those CLIs, including negated mentions ("never run \`hyperframes skills update\`"): rephrase those as "do not install skills through the HyperFrames or skills CLI" so the command itself is gone.
   - Delete "keep this skill fresh" callouts and any "run this before using the workflow" install fences whose only job is such a command.
   - In routing/lifecycle/plugin-installation docs, remove instructions that install or refresh skills, and instructions to relay them to the person. The skills this project uses are already present under \`.agents/skills\`; say so where a sentence still needs a replacement, and say that the person refreshes them with \`bun scripts/update-skills.js\` from the repository root. Never write the script path without \`bun\`.
   - Keep surrounding prose coherent. Drop empty code fences and leftover "before relying on this workflow, run:" stubs. Do not rewrite factual statements that are not install instructions — if an upstream sentence says a command also updates project-local skills, keep that fact and add that it overwrites this project's patched copies.
   - In executable JS and its tests, do not leave such a command as a recovery/fix string. Point recovery at \`bun scripts/update-skills.js\` and update assertions to match. Code must stay valid.
   - The HyperFrames CLI launcher \`hyperframes/scripts/plugin-cli.mjs\` must refuse every \`skills\` subcommand in both plugin and standalone mode, and must always set \`HYPERFRAMES_SKIP_SKILLS=1\` (and \`HYPERFRAMES_NO_UPDATE_CHECK=1\`) in the child environment: the CLI otherwise prints its own "run \`hyperframes skills update\`" notice and installs skills globally during \`init\`. Update its tests to assert both.

2. Replace remaining command usage of \`npx\` with \`bunx\` in the same tree: docs, examples, spawn/exec arguments, package.json-style script strings, \`npx hyperframes\`, \`npx skills add\`, \`npx remotion\`, \`npx esbuild\`, \`npx puppeteer\`, \`npx ffmpeg-skill\`, and similar invocations. This includes the HyperFrames CLI launcher (\`hyperframes/scripts/plugin-cli.mjs\`) and its tests: it must resolve and spawn \`bunx\`, and every assertion about the spawned command, the resolved binary and its Windows handling must match.
   - Do not rename npm internals: \`npx-cli.js\`, \`npx-sync.mjs\`, \`npx.cmd\` in comments about npm's own resolution, or identifiers such as \`resolveNpxInvocation\` / \`resolveNpxCliPath\`. Those are npm's npx implementation, not commands to run.

3. In Markdown files (SKILL.md, references, docs), write commands that run Python as \`mise exec -- python …\` instead of \`python3 …\` or \`python …\`: this workspace takes Python from mise, never the system interpreter. For example \`python3 <skill-dir>/scripts/probe.py in.mp4\` becomes \`mise exec -- python <skill-dir>/scripts/probe.py in.mp4\`.
   - Markdown only. Leave script source, shebangs, \`--help\` text inside .py files, tests and JSON untouched.
   - Leave prose about Python itself ("Needs Python 3.10+") and package installs alone, except that \`pip install …\` as a command becomes \`uv pip install …\`.
   - In ffmpeg-skill/SKILL.md, where it says never to start with \`doctor\`, keep that rule: this workspace agrees.

Preserve Linux (LF) line endings.

Work only from files in this repository: do not search the web or use any other network tool.

When done, confirm no command that installs or refreshes skills remains, and that leftover \`npx\` is only those npm internals.`;

function run(label, cmd, options = {}) {
  console.log(`\n${label}`);
  const proc = spawnSync({
    cmd,
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    stdio: options.quiet ? ["ignore", "pipe", "pipe"] : ["inherit", "inherit", "inherit"],
  });
  if (proc.exitCode !== 0) {
    if (options.quiet) {
      console.error(proc.stdout?.toString() ?? "");
      console.error(proc.stderr?.toString() ?? "");
    }
    throw new Error(`${label} failed with exit code ${proc.exitCode}`);
  }
  return proc;
}

function readLock(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

// `bunx skills` has no machine-readable listing of what a source publishes, and
// `add` leaves retired skills in place, so a throwaway install is the only
// reliable way to learn the current published set.
function publishedSkills(source) {
  const probe = mkdtempSync(join(tmpdir(), "skills-probe-"));
  try {
    run(`Resolving published skills for ${source}`, ["bunx", "skills", "add", source, ...skillArgs], {
      cwd: probe,
      quiet: true,
      env: { ...process.env, DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1" },
    });
    const entries = readLock(join(probe, "skills-lock.json")).skills ?? {};
    const names = Object.keys(entries);
    if (names.length === 0) throw new Error(`no published skills resolved for ${source}`);
    return { names: new Set(names), commit: names.map((name) => entries[name]?.commit).find(Boolean) };
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

function pruneRetiredSkills() {
  if (!existsSync(lockPath)) throw new Error(`skills-lock.json not found at ${lockPath}`);
  const lock = readLock(lockPath);
  const entries = lock.skills ?? {};
  const retired = [];

  for (const source of managedSources) {
    const published = publishedSkills(source);
    const installedCommit = Object.entries(entries).find(
      ([name, entry]) => entry?.source === source && entry.commit && published.names.has(name),
    )?.[1].commit;
    // The install and the probe resolve the registry separately and can land on
    // different commits; pruning against the older snapshot would delete a skill
    // the install just added.
    if (published.commit && installedCommit && published.commit !== installedCommit) {
      console.warn(
        `Skipping prune for ${source}: the probe resolved ${published.commit} but the install wrote ${installedCommit}.`,
      );
      continue;
    }
    for (const [name, entry] of Object.entries(entries)) {
      if (entry?.source === source && !published.names.has(name)) retired.push(name);
    }
  }

  if (retired.length === 0) {
    console.log("\nNo retired skills to prune.");
    return;
  }

  for (const name of retired) {
    const dir = join(skillsDir, name);
    if (!dir.startsWith(`${skillsDir}${sep}`)) throw new Error(`refusing to prune ${name}: outside ${skillsDir}`);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    delete entries[name];
    console.log(`Pruned ${name}`);
  }
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  console.log(`Pruned ${retired.length} skill(s) upstream no longer publishes.`);
}

const textExtensions = new Set([
  ".md",
  ".txt",
  ".mjs",
  ".js",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".json",
  ".yml",
  ".yaml",
  ".sh",
  ".py",
  ".html",
  ".css",
]);

function* textFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "__pycache__") yield* textFiles(path);
    } else if (textExtensions.has(extname(entry.name))) {
      yield path;
    }
  }
}

// The bundled tree must never tell an agent to install skills at user level.
function verifyNoUserLevelInstallPrompts() {
  const forbidden = [];
  const warnings = [];
  const installCommand = /\bhyperframes\s+skills\s+(update|check)\b|\bskills\s+(add|update)\b/;
  const npxCommand = /(^|[^\w.-])npx(?![.\w-])([^\w-]|$)/;
  const commentLine = /^\s*(\/\/|#|\*|<!--)/;
  // Docs should run Python through mise. Counted, not listed: the files keep
  // `python3` until the next full update re-patches them.
  const systemPython = /(^|[\s`(])python3?\s+\S*\.py\b/;
  let systemPythonLines = 0;

  for (const path of textFiles(skillsDir)) {
    const relative = path.slice(skillsDir.length + 1);
    for (const [index, line] of readFileSync(path, "utf8").split("\n").entries()) {
      if (/hyperframes\s+skills\s+update/i.test(line)) forbidden.push(`${relative}:${index + 1}: ${line.trim()}`);
      else if (installCommand.test(line)) warnings.push(`${relative}:${index + 1}: ${line.trim()}`);
      else if (!commentLine.test(line) && npxCommand.test(line)) {
        warnings.push(`${relative}:${index + 1}: npx left as a command: ${line.trim()}`);
      }
      if (extname(path) === ".md" && systemPython.test(line) && !/mise exec -- python/.test(line)) systemPythonLines++;
    }
  }

  for (const warning of warnings) console.warn(`Remaining skill-install command: ${warning}`);
  if (systemPythonLines > 0) {
    console.warn(`${systemPythonLines} doc line(s) under .agents/skills still run \`python3 …\` instead of \`mise exec -- python …\`; the next \`bun scripts/update-skills.js\` rewrites them.`);
  }
  if (forbidden.length > 0) {
    for (const hit of forbidden) console.error(`User-level install prompt left behind: ${hit}`);
    throw new Error(`${forbidden.length} mention(s) of \`hyperframes skills update\` remain under .agents/skills`);
  }
}

// The HyperFrames CLI itself prints "run `hyperframes skills update`" and
// installs skills globally during `init` unless it is told not to, so the
// bundled launcher has to refuse skill commands and silence both.
async function verifyLauncherBlocksSkillCommands() {
  const launcher = join(skillsDir, "hyperframes", "scripts", "plugin-cli.mjs");
  if (!existsSync(launcher)) {
    throw new Error(`Cannot check the HyperFrames CLI launcher: ${launcher} is missing`);
  }
  const { invocation } = await import(pathToFileURL(launcher).href);
  if (typeof invocation !== "function") {
    throw new Error(`Cannot check ${launcher}: it no longer exports invocation()`);
  }
  // `platform` is pinned because this checks the refusal and the child
  // environment, not which binary the launcher resolves on the host.
  const options = { cwd: root, runnerCwd: root, platform: "linux" };
  for (const args of [["skills"], ["skills", "update"], ["skills", "check"]]) {
    let refusal = "";
    try {
      invocation(args, options);
    } catch (error) {
      refusal = error.message;
    }
    if (!/skill commands/.test(refusal)) {
      throw new Error(
        `hyperframes/scripts/plugin-cli.mjs must refuse \`${args.join(" ")}\`: it can install skills at user level${refusal ? ` (got: ${refusal})` : ""}`,
      );
    }
  }
  if (invocation(["--version"], options).env.HYPERFRAMES_SKIP_SKILLS !== "1") {
    throw new Error(
      "hyperframes/scripts/plugin-cli.mjs must set HYPERFRAMES_SKIP_SKILLS=1 so the CLI never installs skills or prints its refresh prompt",
    );
  }
}

if (process.argv.includes("--verify")) {
  verifyNoUserLevelInstallPrompts();
  await verifyLauncherBlocksSkillCommands();
  console.log("\nNo user-level skill-install prompts under .agents/skills.");
  process.exit(0);
}

run("Updating hyperframes (bunx skills)...", ["bunx", "skills", "add", "heygen-com/hyperframes", ...skillArgs]);
run("Updating remotion-dev/skills (bunx skills)...", ["bunx", "skills", "add", "remotion-dev/skills", ...skillArgs]);
pruneRetiredSkills();
run("Updating ffmpeg-skill (bunx ffmpeg-skill)...", ["bunx", "ffmpeg-skill", "--dir", ".agents/skills"]);

// Verify even when the patch run ends non-zero: the rewrite is judged by what
// is left in the tree, and a failed patch must not hide a surviving prompt.
let patchFailure = null;
try {
  run("Patching bundled skills (Pi, default model)...", ["pi", "-p", "--no-session", "--", patchPrompt]);
} catch (error) {
  patchFailure = error;
}
verifyNoUserLevelInstallPrompts();
await verifyLauncherBlocksSkillCommands();
if (patchFailure) throw patchFailure;
console.log("\nSkills updated.");
