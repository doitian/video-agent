#!/usr/bin/env bun
// Removes Hyperframes skills copied into user-level agent directories by
// `hyperframes skills update` (Claude, Gemini, Codex, and the rest).
// Does not touch this repo's .agents/skills, and leaves alone any skill the
// global lock attributes to another publisher; a same-named skill the global
// lock does not list at all is still removed.
//
// Usage: bun scripts/cleanup-global-skills.js [--dry-run]

import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lockPath = join(root, "skills-lock.json");
const sourceSlug = "heygen-com/hyperframes";
const dryRun = process.argv.includes("--dry-run");

const nestedRoots = [
  [".gemini", "antigravity", "skills"],
  [".gemini", "antigravity-cli", "skills"],
  [".astrbot", "data", "skills"],
  [".deepagents", "agent", "skills"],
  [".snowflake", "cortex", "skills"],
  [".codeium", "windsurf", "skills"],
  [".pi", "agent", "skills"],
  [".tabnine", "agent", "skills"],
  [".aider-desk", "skills"],
];

// Skills upstream retired, so this project's lock no longer lists them. A machine
// that ran `hyperframes skills update` while they were published still carries
// user-level copies that no lock entry attributes to Hyperframes any more.
const retiredSkillNames = [
  "embedded-captions",
  "faceless-explainer",
  "general-video",
  "hyperframes-animation",
  "hyperframes-audio",
  "hyperframes-core",
  "hyperframes-creative",
  "hyperframes-keyframes",
  "hyperframes-studio",
  "motion-graphics",
  "music-to-video",
  "pr-to-video",
  "product-launch-video",
  "talking-head-recut",
];

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function toRepoSlug(value) {
  if (!value) return "";
  return String(value)
    .replace(/^git\+/, "")
    .replace(/^https?:\/\/github\.com\//, "")
    .replace(/\.git$/, "")
    .toLowerCase();
}

function isAttributedToHyperframes(entry) {
  if (!entry) return false;
  return toRepoSlug(entry.source) === sourceSlug || toRepoSlug(entry.sourceUrl) === sourceSlug;
}

function repoSkillNames() {
  if (!existsSync(lockPath)) throw new Error(`skills-lock.json not found at ${lockPath}`);
  const entries = readJson(lockPath).skills ?? {};
  const names = Object.keys(entries).filter((name) => entries[name]?.source === sourceSlug);
  if (names.length === 0) throw new Error(`no Hyperframes skills listed in ${lockPath}`);
  return names;
}

function isUnder(path, parent) {
  const full = resolve(path);
  const prefix = `${resolve(parent)}${sep}`;
  return full.startsWith(prefix);
}

function globalSkillRoots() {
  const home = homedir();
  const configHome = process.env.XDG_CONFIG_HOME || join(home, ".config");
  const roots = [];

  // Only agent config folders under the home directory: a plain clone of the
  // upstream repo also has a skills/<name>/SKILL.md layout, and its skills are
  // not user-level installs. Under XDG_CONFIG_HOME the agent folders have no dot.
  for (const base of [home, configHome]) {
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (base === home && !entry.name.startsWith(".")) continue;
      if (!(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const skills = join(base, entry.name, "skills");
      if (existsSync(skills)) roots.push(skills);
    }
  }

  for (const override of [
    process.env.CODEX_HOME,
    process.env.CLAUDE_CONFIG_DIR,
    process.env.VIBE_HOME,
    process.env.HERMES_HOME,
    process.env.AUTOHAND_HOME,
  ]) {
    if (!override) continue;
    const skills = join(override, "skills");
    if (existsSync(skills)) roots.push(skills);
  }

  for (const segments of nestedRoots) {
    const skills = join(home, ...segments);
    if (existsSync(skills)) roots.push(skills);
  }

  return [...new Set(roots.map((dir) => resolve(dir)))].filter((dir) => !isUnder(dir, root));
}

function globalSkillLockPath() {
  const home = homedir();
  if (process.env.XDG_STATE_HOME) return join(process.env.XDG_STATE_HOME, "skills", ".skill-lock.json");
  return join(home, ".agents", ".skill-lock.json");
}

function resolveExistingPath(path) {
  if (!lstatSync(path).isSymbolicLink()) return resolve(path);
  return resolve(dirname(path), readlinkSync(path));
}

const skillNames = new Set([...repoSkillNames(), ...retiredSkillNames]);
const lockFile = globalSkillLockPath();
let globalLock = null;

if (existsSync(lockFile)) {
  globalLock = readJson(resolveExistingPath(lockFile));
  const entries = globalLock.skills ?? {};
  for (const name of Object.keys(entries)) {
    if (isAttributedToHyperframes(entries[name])) skillNames.add(name);
  }
}

// A name this project's lock claims is ours, but the global lock attributes to
// another publisher, is that publisher's skill and is left alone.
const belongsToAnotherPublisher = (name) =>
  Boolean(globalLock?.skills?.[name]) && !isAttributedToHyperframes(globalLock.skills[name]);

// Collect first: a symlink-mode install leaves links in several agent folders
// that dangle once the canonical copy is gone, and those still have to go.
const targets = [];
for (const skillsDir of globalSkillRoots()) {
  for (const name of skillNames) {
    if (belongsToAnotherPublisher(name)) continue;
    const skillDir = join(skillsDir, name);
    const stats = lstatSync(skillDir, { throwIfNoEntry: false });
    if (!stats) continue;
    if (!stats.isSymbolicLink() && !existsSync(join(skillDir, "SKILL.md"))) continue;
    targets.push(skillDir);
  }
}

const removed = [];
for (const skillDir of targets) {
  if (!dryRun) rmSync(skillDir, { recursive: true, force: true });
  removed.push(skillDir);
  console.log(`${dryRun ? "Would remove" : "Removed"} ${skillDir}`);
}

if (globalLock && globalLock.skills && typeof globalLock.skills === "object") {
  const pruned = Object.keys(globalLock.skills).filter(
    (name) =>
      !belongsToAnotherPublisher(name) &&
      (skillNames.has(name) || isAttributedToHyperframes(globalLock.skills[name])),
  );
  if (pruned.length > 0) {
    for (const name of pruned) delete globalLock.skills[name];
    if (!dryRun) {
      writeFileSync(resolveExistingPath(lockFile), `${JSON.stringify(globalLock, null, 2)}\n`);
    }
    console.log(
      `${dryRun ? "Would prune" : "Pruned"} ${pruned.length} Hyperframes ${pruned.length === 1 ? "entry" : "entries"} from ${lockFile}`,
    );
  }
}

if (removed.length === 0) {
  console.log("No global Hyperframes skills found.");
} else {
  console.log(
    `${dryRun ? "Would remove" : "Removed"} ${removed.length} global Hyperframes skill ${removed.length === 1 ? "directory" : "directories"}.`,
  );
}
