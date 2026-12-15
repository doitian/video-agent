#!/usr/bin/env bun
// Hides or shows the optional skills for Pi and Claude Code in this folder.
//
// The skill files stay in .agents/skills; only the two agents' project settings
// change, so `bun scripts/update-skills.js` is unaffected:
//   Pi           .pi/settings.json      "skills": ["!<name>", …]
//   Claude Code  .claude/settings.json  "skillOverrides": { "<name>": "off" }
// A hidden skill is left out of the agent's skill list. Its files can still be
// read by path. Sessions that are already open keep their list until restarted.
//
// Usage (or `mise run skills:off|on|status [group|name …]`):
//   bun scripts/toggle-skills.js off [group|name …]     hide
//   bun scripts/toggle-skills.js on [group|name …]      show again
//   bun scripts/toggle-skills.js status                 what is hidden where
// With no group or name, `off` and `on` act on every optional skill below.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const skillsDir = join(root, ".agents", "skills");
const piSettings = join(root, ".pi", "settings.json");
const claudeSettings = join(root, ".claude", "settings.json");

const installed = () =>
  readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(skillsDir, e.name, "SKILL.md")))
    .map((e) => e.name)
    .sort();

// Optional = not used by this workspace's editing workflows so far.
// `remotion` follows whatever Remotion skills upstream publishes.
const OTHER = ["figma", "hyperframes-registry", "remotion-to-hyperframes", "reverse-any-video", "slideshow", "style-sampling"];
function groups() {
  const all = installed();
  return {
    remotion: all.filter((n) => n.startsWith("remotion-") && !OTHER.includes(n)),
    other: OTHER.filter((n) => all.includes(n)),
  };
}

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  const g = groups();
  console.error(`usage:
  bun scripts/toggle-skills.js off|on [group|name …]
  bun scripts/toggle-skills.js status
groups:
  remotion  ${g.remotion.join(", ")}
  other     ${g.other.join(", ")}`);
  process.exit(2);
}

function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("not a JSON object");
    return data;
  } catch (err) {
    throw new Error(`${path} is not plain JSON (${err.message}); fix it by hand, nothing was changed`);
  }
}

// Writes the settings, or removes the file (and its folder) when nothing is left in it.
function writeJson(path, data) {
  if (Object.keys(data).length === 0) {
    rmSync(path, { force: true });
    try {
      rmdirSync(dirname(path));
    } catch {} // the folder holds other files
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

const piHidden = (data) => new Set((data?.skills ?? []).filter((s) => typeof s === "string" && s.startsWith("!")).map((s) => s.slice(1)));
const claudeHidden = (data) => new Set(Object.entries(data?.skillOverrides ?? {}).filter(([, v]) => v === "off").map(([k]) => k));

function resolveNames(args) {
  const g = groups();
  if (args.length === 0) return [...g.remotion, ...g.other];
  const all = new Set(installed());
  const names = [];
  for (const a of args) {
    if (g[a]) names.push(...g[a]);
    else if (all.has(a)) names.push(a);
    else usage(`${a} is neither a group nor a skill in .agents/skills`);
  }
  return [...new Set(names)];
}

function toggle(mode, names) {
  const pi = readJson(piSettings) ?? {};
  const claude = readJson(claudeSettings) ?? {};

  const entries = new Set(names.map((n) => `!${n}`));
  const kept = (pi.skills ?? []).filter((s) => !entries.has(s));
  pi.skills = mode === "off" ? [...kept, ...[...entries].sort()] : kept;
  if (pi.skills.length === 0) delete pi.skills;

  const overrides = { ...(claude.skillOverrides ?? {}) };
  const left = [];
  for (const n of names) {
    if (mode === "off") overrides[n] = "off";
    else if (overrides[n] === "off") delete overrides[n];
    else if (overrides[n] !== undefined) left.push(`${n}: ${JSON.stringify(overrides[n])}`);
  }
  if (Object.keys(overrides).length) claude.skillOverrides = Object.fromEntries(Object.entries(overrides).sort(([a], [b]) => a.localeCompare(b)));
  else delete claude.skillOverrides;

  writeJson(piSettings, pi);
  writeJson(claudeSettings, claude);
  console.log(`${mode === "off" ? "Hid" : "Showed"} ${names.length} skill(s) for Pi and Claude Code: ${names.join(", ")}`);
  if (left.length) console.log(`Left as set by hand in .claude/settings.json: ${left.join(", ")}`);
  console.log("Open sessions keep their current skill list; start a new session (Pi: /reload) to apply.");
}

function status() {
  const pi = piHidden(readJson(piSettings));
  const claude = claudeHidden(readJson(claudeSettings));
  const g = groups();
  const optional = new Set([...g.remotion, ...g.other]);
  const width = Math.max(...installed().map((n) => n.length));
  console.log(`${"skill".padEnd(width)}  group     Pi      Claude`);
  for (const n of installed()) {
    const group = g.remotion.includes(n) ? "remotion" : g.other.includes(n) ? "other" : "";
    if (!optional.has(n) && !pi.has(n) && !claude.has(n)) continue;
    console.log(`${n.padEnd(width)}  ${group.padEnd(8)}  ${pi.has(n) ? "hidden" : "shown "}  ${claude.has(n) ? "hidden" : "shown"}`);
  }
  const core = installed().filter((n) => !optional.has(n) && !pi.has(n) && !claude.has(n));
  console.log(`\nAlways shown (${core.length}): ${core.join(", ")}`);
}

try {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "status" && args.length === 0) status();
  else if (mode === "off" || mode === "on") toggle(mode, resolveNames(args));
  else usage();
} catch (err) {
  console.error(`error: ${err.message}`);
  process.exit(1);
}
