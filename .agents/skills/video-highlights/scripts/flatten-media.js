#!/usr/bin/env bun
// Final pre-photo-editing step:
//   1. Flattens nested subfolders inside a media top folder (e.g.
//      media/2611-f-chengdu/insta360/x.jpg -> media/2611-f-chengdu/x.jpg)
//      and removes the emptied nested directories.
//   2. Moves verified highlight stills from output/highlights/<top-folder>/
//      into the media top folder (media/<top-folder>/), removing the emptied
//      highlights subfolder.
//
// Usage:
//   bun flatten-media.js --manifest <export-manifest.json> [--apply] [--json]
//   bun flatten-media.js <media-top-folder> [--no-highlights | --allow-unverified] [--highlights <dir>] [--apply] [--json]
//   bun flatten-media.js --undo <flatten-manifest.json>
// Options:
//   --manifest <file>      read media & highlights folders from a verified export manifest (required to move highlights unless --allow-unverified)
//   --allow-unverified     allow moving highlights in direct-folder mode without a verify report
//   --allow-unconsumed     allow flattening even if consumable long videos from the manifest are still in media/
//   --highlights <dir>     highlights folder to move in (default output/highlights/<folder-name>)
//   --no-highlights        only flatten nested subfolders; do not move highlights in
//   --manifest-dir <dir>   where to save the undo manifest (default output/consumed)
//   --apply                perform the moves and write an undo manifest
//   --undo <file>          reverse a previous --apply run
//   --json                 print the plan as JSON

import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const IGNORABLE_HIDDEN = new Set([".DS_Store"]);

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error(`usage:
  bun flatten-media.js --manifest <export-manifest.json> [--allow-unconsumed] [--manifest-dir output/consumed] [--apply] [--json]
  bun flatten-media.js <media-top-folder> [--no-highlights | --allow-unverified] [--highlights <dir>] [--manifest-dir output/consumed] [--apply] [--json]
  bun flatten-media.js --undo <flatten-manifest.json>`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    apply: false,
    undo: false,
    json: false,
    noHighlights: false,
    allowUnverified: false,
    allowUnconsumed: false,
    highlights: null,
    manifest: null,
    manifestDir: "output/consumed",
    positional: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : usage(`${a} needs a value`));
    if (a === "--help" || a === "-h") usage();
    else if (a === "--apply") opts.apply = true;
    else if (a === "--undo") opts.undo = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--no-highlights") opts.noHighlights = true;
    else if (a === "--allow-unverified") opts.allowUnverified = true;
    else if (a === "--allow-unconsumed") opts.allowUnconsumed = true;
    else if (a === "--highlights") opts.highlights = next();
    else if (a === "--manifest") opts.manifest = next();
    else if (a === "--manifest-dir") opts.manifestDir = next();
    else if (a.startsWith("--")) usage(`unknown option ${a}`);
    else opts.positional.push(a);
  }
  if (opts.undo) {
    if (opts.positional.length !== 1) usage("--undo takes one flatten manifest path");
    return opts;
  }
  if (opts.manifest) {
    if (opts.positional.length > 0) usage("do not combine --manifest with a positional folder");
    return opts;
  }
  if (opts.positional.length !== 1) usage("give one media top folder, or pass --manifest <export-manifest.json>");
  return opts;
}

function show(path) {
  const rel = relative(process.cwd(), path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const pad = (n, w = 2) => String(n).padStart(w, "0");
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${pad(d.getMilliseconds(), 3)}`;
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function move(from, to) {
  if (existsSync(to)) throw new Error(`${to} appeared during the move`);
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    const st = statSync(from);
    copyFileSync(from, to, constants.COPYFILE_EXCL);
    if (statSync(to).size !== st.size) {
      rmSync(to, { force: true });
      throw new Error(`copy of ${from} is incomplete`);
    }
    utimesSync(to, st.atime, st.mtime);
    unlinkSync(from);
  }
}

function moveAll(moves, beforeMove = () => {}) {
  const targetsLower = new Set();
  for (const m of moves) {
    if (!existsSync(m.from)) throw new Error(`${m.from} is missing; nothing was moved`);
    if (existsSync(m.to)) throw new Error(`${m.to} already exists; refusing to overwrite, nothing was moved`);
    const key = m.to.toLowerCase();
    if (targetsLower.has(key)) throw new Error(`two files would collide at ${m.to}`);
    targetsLower.add(key);
  }
  beforeMove();
  const done = [];
  try {
    for (const m of moves) {
      move(m.from, m.to);
      done.push(m);
    }
  } catch (err) {
    const stuck = [];
    for (const m of done.reverse()) {
      try {
        move(m.to, m.from);
      } catch {
        stuck.push(`${m.to} (was ${m.from})`);
      }
    }
    const e = new Error(
      stuck.length
        ? `${err.message}. Rolled back, but these could not be restored:\n  ${stuck.join("\n  ")}`
        : `${err.message}. Rolled back; nothing was moved`,
    );
    e.rolledBack = stuck.length === 0;
    throw e;
  }
}

function walkSubdirs(dir, files, dirs) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      dirs.push(full);
      walkSubdirs(full, files, dirs);
    } else if (entry.isFile()) {
      if (IGNORABLE_HIDDEN.has(entry.name)) continue;
      files.push(full);
    }
  }
}

function removeEmptyDir(dir) {
  if (!existsSync(dir)) return false;
  const entries = readdirSync(dir);
  for (const name of entries) {
    if (!IGNORABLE_HIDDEN.has(name)) return false;
  }
  for (const name of entries) {
    unlinkSync(join(dir, name));
  }
  rmdirSync(dir);
  return true;
}

function plan(opts) {
  let topDir;
  let highlightsDir = null;
  let exportManifestPath = null;
  let verifyPath = null;
  let manifestExpectedFiles = null;

  let exportManifestData = null;

  if (opts.manifest) {
    exportManifestPath = resolve(opts.manifest);
    const manifest = JSON.parse(readFileSync(exportManifestPath, "utf8"));
    exportManifestData = manifest;
    verifyPath = exportManifestPath.replace(/\.json$/, ".verify.json");
    if (!existsSync(verifyPath)) throw new Error(`${verifyPath} not found: run highlights.py verify ${exportManifestPath} first`);
    const report = JSON.parse(readFileSync(verifyPath, "utf8"));
    if (report.passed !== true) throw new Error(`verification did not pass (${verifyPath}); fix the exports first`);
    if (report.manifestSha256 !== sha256(exportManifestPath)) throw new Error(`${exportManifestPath} changed after it was verified; verify it again`);
    topDir = resolve(manifest.folder);
    highlightsDir = opts.noHighlights ? null : resolve(opts.highlights ?? manifest.out);
    manifestExpectedFiles = new Set((report.files ?? []).filter((f) => f.ok).map((f) => resolve(f.file)));
  } else {
    topDir = resolve(opts.positional[0]);
    if (!opts.noHighlights) {
      highlightsDir = resolve(opts.highlights ?? join("output/highlights", basename(topDir)));
    }
  }

  if (!existsSync(topDir) || !statSync(topDir).isDirectory()) {
    throw new Error(`media top folder not found: ${topDir}`);
  }
  if (highlightsDir && (highlightsDir === topDir || isInside(topDir, highlightsDir))) {
    throw new Error(`highlights folder (${highlightsDir}) must be outside ${topDir}`);
  }

  const moves = [];
  const subdirsToRemove = [];
  const problems = [];

  // Enforce Step 6 (consume-videos) before Step 7 (flatten-media) in --manifest mode
  if (exportManifestData && !opts.allowUnconsumed) {
    const CONSUMABLE = new Set(["exported", "reviewed-none", "skipped-lowres", "already-exported"]);
    const unconsumed = (exportManifestData.videos ?? [])
      .filter((v) => v.kind === "long" && CONSUMABLE.has(v.status) && existsSync(v.path))
      .map((v) => show(v.path));
    if (unconsumed.length) {
      problems.push(
        `${unconsumed.length} consumable long video(s) are still in ${show(topDir)} (e.g. ${unconsumed[0]}): run consume-videos.js --apply before flattening, or pass --allow-unconsumed`,
      );
    }
  }

  // Existing filenames directly inside topDir (case-insensitive for macOS APFS safety)
  const existingTopLower = new Map();
  for (const entry of readdirSync(topDir, { withFileTypes: true })) {
    if (entry.isFile()) existingTopLower.set(entry.name.toLowerCase(), entry.name);
  }

  // 1. Collect nested files & subdirs under topDir
  const nestedFiles = [];
  const nestedDirs = [];
  for (const entry of readdirSync(topDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      const sub = join(topDir, entry.name);
      nestedDirs.push(sub);
      walkSubdirs(sub, nestedFiles, nestedDirs);
    }
  }
  for (const src of nestedFiles) {
    const name = basename(src);
    if (name.startsWith("._")) {
      problems.push(`AppleDouble file in subfolder: ${show(src)}; clean it up before flattening`);
      continue;
    }
    moves.push({ from: src, to: join(topDir, name), kind: "flatten" });
  }
  // Remove deepest subdirs first
  nestedDirs.sort((a, b) => b.length - a.length);
  subdirsToRemove.push(...nestedDirs);

  // 2. Collect highlight files from highlightsDir (if it exists)
  const highlightDirsToRemove = [];
  if (highlightsDir && existsSync(highlightsDir)) {
    if (!statSync(highlightsDir).isDirectory()) {
      problems.push(`highlights path is not a directory: ${highlightsDir}`);
    } else {
      const hlFiles = [];
      const hlSubdirs = [];
      for (const entry of readdirSync(highlightsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = join(highlightsDir, entry.name);
        if (entry.isDirectory()) {
          hlSubdirs.push(full);
          walkSubdirs(full, hlFiles, hlSubdirs);
        } else if (entry.isFile() && !IGNORABLE_HIDDEN.has(entry.name)) {
          hlFiles.push(full);
        }
      }
      if (hlFiles.length && !opts.manifest && !opts.allowUnverified) {
        problems.push(
          `refusing to move ${hlFiles.length} unverified highlight(s) from ${show(highlightsDir)} without --manifest <export-manifest.json> (pass --allow-unverified to override, or --no-highlights to flatten only)`,
        );
      }
      for (const src of hlFiles) {
        if (manifestExpectedFiles && !manifestExpectedFiles.has(resolve(src))) {
          problems.push(`unverified file in ${show(highlightsDir)}: ${basename(src)}; verify or remove it first`);
          continue;
        }
        moves.push({ from: src, to: join(topDir, basename(src)), kind: "highlight" });
      }
      hlSubdirs.sort((a, b) => b.length - a.length);
      highlightDirsToRemove.push(...hlSubdirs, highlightsDir);
    }
  }

  // 3. Collision check (case-insensitive)
  const plannedLower = new Map();
  for (const m of moves) {
    const key = basename(m.to).toLowerCase();
    if (existingTopLower.has(key)) {
      problems.push(`${show(m.from)} collides with existing ${show(join(topDir, existingTopLower.get(key)))}`);
    } else if (plannedLower.has(key)) {
      problems.push(`two files would both become ${show(m.to)}: ${show(plannedLower.get(key))} and ${show(m.from)}`);
    } else {
      plannedLower.set(key, m.from);
    }
  }

  const manifestDir = resolve(opts.manifestDir);
  if (manifestDir === topDir || isInside(topDir, manifestDir)) {
    problems.push(`--manifest-dir (${manifestDir}) must be outside ${topDir}`);
  }

  return {
    topDir,
    highlightsDir,
    exportManifestPath,
    verifyPath,
    manifestDir,
    moves,
    subdirsToRemove,
    highlightDirsToRemove,
    problems,
  };
}

function apply(p) {
  mkdirSync(p.manifestDir, { recursive: true });
  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    exportManifest: p.exportManifestPath,
    verifyReport: p.verifyPath,
    topDirRel: relative(p.manifestDir, p.topDir),
    topDirAbsolute: p.topDir,
    highlightsDirRel: p.highlightsDir ? relative(p.manifestDir, p.highlightsDir) : null,
    highlightsDirAbsolute: p.highlightsDir,
    files: p.moves.map((m) => ({
      kind: m.kind,
      fromRel: relative(p.manifestDir, m.from),
      toRel: relative(p.manifestDir, m.to),
      from: m.from,
      to: m.to,
      size: statSync(m.from).size,
    })),
    removedDirsRel: [],
  };

  let manifestPath;
  const writeManifest = () => {
    for (let n = 1; ; n++) {
      manifestPath = join(p.manifestDir, `flatten-media-${stamp()}${n > 1 ? `-${n}` : ""}.json`);
      try {
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
        return;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
    }
  };

  try {
    moveAll(p.moves, writeManifest);
  } catch (err) {
    if (err.rolledBack && manifestPath) rmSync(manifestPath, { force: true });
    else if (manifestPath) err.message += `\nManifest of the intended moves: ${manifestPath}`;
    throw err;
  }

  const removed = [];
  for (const dir of [...p.subdirsToRemove, ...p.highlightDirsToRemove]) {
    if (removeEmptyDir(dir)) removed.push(dir);
  }
  manifest.removedDirsRel = removed.map((d) => relative(p.manifestDir, d));
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifestPath, removed };
}

function undo(path) {
  const manifestPath = resolve(path);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const here = dirname(manifestPath);

  const moves = [...manifest.files].reverse().map((f) => {
    const fromRel = resolve(here, f.toRel);
    const toRel = resolve(here, f.fromRel);
    const from = existsSync(fromRel) ? fromRel : f.to;
    const to = existsSync(fromRel) ? toRel : f.from;
    return { from, to };
  });

  // Recreate emptied directories (including any that held no files)
  for (const dirRel of manifest.removedDirsRel ?? []) {
    mkdirSync(resolve(here, dirRel), { recursive: true });
  }
  moveAll(moves);
  console.log(`Restored ${moves.length} file(s) from ${show(manifestPath)}.`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.undo) {
    undo(opts.positional[0]);
    return;
  }
  const p = plan(opts);
  const flattenMoves = p.moves.filter((m) => m.kind === "flatten");
  const highlightMoves = p.moves.filter((m) => m.kind === "highlight");

  if (opts.json) {
    console.log(JSON.stringify(p, null, 2));
  } else {
    for (const m of p.moves) {
      console.log(`[${m.kind}] ${show(m.from)} -> ${show(m.to)}`);
    }
    for (const d of p.subdirsToRemove) {
      console.log(`[rmdir]   ${show(d)}`);
    }
    for (const d of p.highlightDirsToRemove) {
      console.log(`[rmdir]   ${show(d)} (if empty)`);
    }
    console.log(
      `\n${flattenMoves.length} nested file(s) to flatten, ${highlightMoves.length} highlight(s) to move into ${show(p.topDir)}, ${p.subdirsToRemove.length} media subfolder(s) to remove`,
    );
  }

  if (p.problems.length) {
    for (const msg of p.problems) console.error(`problem: ${msg}`);
    throw new Error(`${p.problems.length} problem(s); nothing was moved`);
  }
  if (!opts.apply) {
    if (!opts.json) console.log("Dry run: nothing was moved. Re-run with --apply to move.");
    return;
  }
  if (p.moves.length === 0 && p.subdirsToRemove.length === 0 && p.highlightDirsToRemove.length === 0) {
    console.log("Already flat and no highlights to move.");
    return;
  }
  const { manifestPath, removed } = apply(p);
  console.log(`\nMoved ${p.moves.length} file(s) and removed ${removed.length} empty directory(ies). Undo manifest: ${show(manifestPath)}`);
  console.log(`To undo: bun ${show(import.meta.path)} --undo "${show(manifestPath)}"`);
}

if (import.meta.main) {
  try {
    main();
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }
}
