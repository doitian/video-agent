#!/usr/bin/env bun
// Last step before photo editing. From one verified export manifest it plans,
// and with --apply performs, three kinds of move under a single undo manifest:
//   consume    long videos highlights.py reviewed: media/<rel> -> output/consumed/<rel>
//   flatten    files left in nested subfolders of the media top folder -> the top folder
//   highlight  verified stills: output/highlights/<folder>/ -> the media top folder
// Emptied subfolders are removed. Nothing is deleted, edited or overwritten.
//
// It refuses to run unless `highlights.py verify` passed on exactly this
// manifest, and checks again, independently:
//   - every exported photo exists and rename-media's EXIF parser reads the
//     capture time the manifest recorded;
//   - every video it would move is really long: ffprobe gives format AND
//     video-stream durations, at least one over 5 s, and no Live Photo metadata.
// Live photos and videos in error are never moved. A long video is consumed
// when the manifest records it as exported, reviewed-none, skipped-lowres or
// already-exported.
//
// Usage:
//   bun finish.js <export-manifest.json>               dry run: print the plan
//   bun finish.js <export-manifest.json> --apply       move, write an undo manifest
//   bun finish.js <media-top-folder> --flatten-only [--apply]
//                                                      only flatten nested subfolders
//   bun finish.js --undo <undo-manifest.json>          put everything back
// Options:
//   --keep-videos       do not move the long videos (flatten and highlights only)
//   --only-with-photos  consume only the videos that gave photos
//   --with-sidecars     move same-name sidecars (x.lrv, x.srt, x.mp4.xmp …) with
//                       their video; without it, any sidecar stops the run
//   --base <dir>        root the consumed layout is relative to (default media)
//   --to <dir>          where consumed videos and the undo manifest go (default output/consumed)
//   --json              print the plan as JSON
// --undo also reads the manifests of the earlier consume-videos.js and
// flatten-media.js.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { timeFromMetadata } from "../../rename-media/scripts/rename-media.js";

const LIVE_MAX_S = 5;
const LIVE_KEY_PREFIXES = ["com.apple.quicktime.content.identifier", "com.apple.quicktime.live-photo", "com.apple.quicktime.still-image-time"];
const CONSUMABLE = new Set(["exported", "reviewed-none", "skipped-lowres", "already-exported"]);
const WITH_PHOTOS = new Set(["exported", "already-exported"]);
const IGNORABLE_HIDDEN = new Set([".DS_Store"]);

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error(`usage:
  bun finish.js <export-manifest.json> [--apply] [--keep-videos] [--only-with-photos] [--with-sidecars]
                [--base media] [--to output/consumed] [--json]
  bun finish.js <media-top-folder> --flatten-only [--apply] [--to output/consumed] [--json]
  bun finish.js --undo <undo-manifest.json>`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { base: "media", to: "output/consumed", apply: false, undo: false, json: false, flattenOnly: false, keepVideos: false, onlyWithPhotos: false, withSidecars: false, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : usage(`${a} needs a value`));
    if (a === "--help" || a === "-h") usage();
    else if (a === "--apply") opts.apply = true;
    else if (a === "--undo") opts.undo = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--flatten-only") opts.flattenOnly = true;
    else if (a === "--keep-videos") opts.keepVideos = true;
    else if (a === "--only-with-photos") opts.onlyWithPhotos = true;
    else if (a === "--with-sidecars") opts.withSidecars = true;
    else if (a === "--base") opts.base = next();
    else if (a === "--to") opts.to = next();
    else if (a.startsWith("--")) usage(`unknown option ${a}`);
    else opts.positional.push(a);
  }
  if (opts.positional.length !== 1) usage(opts.undo ? "--undo takes one undo manifest" : "give one export manifest, or a media top folder with --flatten-only");
  if (opts.undo) return opts;
  const isDir = existsSync(opts.positional[0]) && statSync(opts.positional[0]).isDirectory();
  if (opts.flattenOnly && !isDir) usage("--flatten-only takes a media top folder");
  if (!opts.flattenOnly && isDir) usage("a folder needs --flatten-only; to move videos and highlights, give the export manifest");
  return opts;
}

// Paths under the working directory print relative to it, others in full.
function show(path) {
  const rel = relative(process.cwd(), path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

const isInside = (parent, child) => {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const pad = (n, w = 2) => String(n).padStart(w, "0");
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${pad(d.getMilliseconds(), 3)}`;
}

function probe(path) {
  const r = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin` },
  });
  if (r.status !== 0) throw new Error(`ffprobe failed on ${path}: ${(r.stderr || r.error?.message || "").trim().slice(0, 200)}`);
  const j = JSON.parse(r.stdout);
  const video = (j.streams ?? []).find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const keys = new Set();
  for (const k of Object.keys(j.format?.tags ?? {})) keys.add(k.toLowerCase());
  for (const s of j.streams ?? []) for (const k of Object.keys(s.tags ?? {})) keys.add(k.toLowerCase());
  const num = (x) => (Number.isFinite(Number.parseFloat(x)) ? Number.parseFloat(x) : null);
  return {
    formatDuration: num(j.format?.duration),
    videoDuration: num(video?.duration),
    hasVideo: Boolean(video),
    liveKeys: [...keys].filter((k) => LIVE_KEY_PREFIXES.some((p) => k.startsWith(p))),
  };
}

// Same-name companions: x.lrv, x.THM, x.srt, x.mp4.xmp, x.xmp …
function sidecarsOf(path) {
  const dir = dirname(path);
  const name = basename(path).toLowerCase();
  const stem = basename(path, extname(path)).toLowerCase();
  return readdirSync(dir)
    .filter((f) => !f.startsWith(".") && f.toLowerCase() !== name && (f.toLowerCase().startsWith(`${stem}.`) || f.toLowerCase().startsWith(`${name}.`)))
    .map((f) => join(dir, f));
}

// rename, or copy + check + delete across volumes. Never overwrites.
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

// Checks every move first, then moves; on failure puts back what already moved.
// Targets are compared without case: the media drive may not be case-sensitive.
function moveAll(moves, beforeMove = () => {}) {
  const targets = new Set();
  for (const m of moves) {
    if (!existsSync(m.from)) throw new Error(`${m.from} is missing; nothing was moved`);
    if (existsSync(m.to)) throw new Error(`${m.to} already exists; refusing to overwrite, nothing was moved`);
    const key = m.to.toLowerCase();
    if (targets.has(key)) throw new Error(`two files would both become ${m.to}`);
    targets.add(key);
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
      try { move(m.to, m.from); } catch { stuck.push(`${m.to} (was ${m.from})`); }
    }
    const e = new Error(stuck.length ? `${err.message}. Rolled back, but these could not be restored:\n  ${stuck.join("\n  ")}` : `${err.message}. Rolled back; nothing was moved`);
    e.rolledBack = stuck.length === 0;
    throw e;
  }
}

// Files and folders below dir, recursively. .DS_Store is ignored.
function walk(dir, files, dirs) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      dirs.push(full);
      walk(full, files, dirs);
    } else if (entry.isFile() && !IGNORABLE_HIDDEN.has(entry.name)) {
      files.push(full);
    }
  }
}

// Removes a folder that holds nothing but .DS_Store. Returns whether it did.
function removeEmptyDir(dir) {
  if (!existsSync(dir)) return false;
  const entries = readdirSync(dir);
  if (entries.some((name) => !IGNORABLE_HIDDEN.has(name))) return false;
  for (const name of entries) unlinkSync(join(dir, name));
  rmdirSync(dir);
  return true;
}

function loadVerified(manifestPath) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const verifyPath = manifestPath.replace(/\.json$/, ".verify.json");
  if (!existsSync(verifyPath)) throw new Error(`${verifyPath} not found: run highlights.py verify ${manifestPath} first`);
  const report = JSON.parse(readFileSync(verifyPath, "utf8"));
  if (report.passed !== true) throw new Error(`verification did not pass (${verifyPath}); fix the exports first`);
  if (report.manifestSha256 !== sha256(manifestPath)) throw new Error(`${manifestPath} changed after it was verified; verify it again`);
  return { manifest, report, verifyPath };
}

// Long videos to move out of the media tree, with their checks.
function planConsume(opts, manifest, report, verifyPath, out) {
  const base = resolve(opts.base);
  const topDir = resolve(manifest.folder);
  const to = resolve(opts.to);
  const verifiedOk = new Set((report.files ?? []).filter((f) => f.ok).map((f) => f.file));
  const sidecarsFound = [];
  for (const v of manifest.videos ?? []) {
    if (v.kind !== "long") continue; // live photos stay where they are
    const src = v.path;
    const rel = relative(base, src);
    if (!CONSUMABLE.has(v.status)) {
      out.skipped.push(`${rel}: status ${v.status}; not moved`);
      continue;
    }
    if (opts.onlyWithPhotos && !WITH_PHOTOS.has(v.status)) {
      out.skipped.push(`${rel}: ${v.status}, no photos (--only-with-photos)`);
      continue;
    }
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      out.problems.push(`${src} is not under ${base} (see --base)`);
      continue;
    }
    if (v.status === "already-exported") {
      const prior = (report.files ?? []).filter((f) => f.prior && basename(f.file).toLowerCase().startsWith(`${v.stem.toLowerCase()}-f`));
      if (prior.length === 0 || prior.some((f) => !f.ok)) out.problems.push(`${rel}: earlier photos are not all verified in ${verifyPath}`);
    }
    for (const f of v.frames ?? []) {
      if (!verifiedOk.has(f.file)) out.problems.push(`${f.file} is not marked ok in ${verifyPath}`);
      // After an earlier --apply the photo is already in the media top folder.
      const photo = existsSync(f.file) ? f.file : join(topDir, basename(f.file));
      if (!existsSync(photo)) { out.problems.push(`${f.file} is missing`); continue; }
      const t = timeFromMetadata(photo);
      if (!t || !t.zoned || Math.abs(t.ms - f.epochMs) > 1) out.problems.push(`${basename(f.file)}: rename-media reads ${t ? new Date(t.ms).toISOString() : "no time"}, expected ${new Date(f.epochMs).toISOString()}`);
    }
    const dst = join(to, rel);
    if (!existsSync(src)) {
      if (existsSync(dst) && statSync(dst).isFile()) out.skipped.push(`${rel}: already in ${show(to)}`);
      else out.problems.push(`${src} is missing and not in ${to}`);
      continue;
    }
    let p;
    try {
      p = probe(src);
    } catch (err) {
      out.problems.push(err.message);
      continue;
    }
    if (!p.hasVideo || p.formatDuration == null || p.videoDuration == null) out.problems.push(`${rel}: ffprobe gives no format or video-stream duration; not moving it`);
    else if (p.formatDuration <= LIVE_MAX_S && p.videoDuration <= LIVE_MAX_S) out.problems.push(`${rel}: ${p.formatDuration}s / ${p.videoDuration}s is a live photo by duration; never moved`);
    if (p.liveKeys.length) out.problems.push(`${rel}: has Live Photo metadata (${p.liveKeys.join(", ")}); never moved`);
    out.moves.push({ kind: "consume", from: src, to: dst, note: `${p.formatDuration?.toFixed(1)}s, ${v.status}, ${(v.frames ?? []).length} photo(s)` });
    for (const s of sidecarsOf(src)) {
      sidecarsFound.push(relative(base, s));
      if (opts.withSidecars) out.moves.push({ kind: "consume", from: s, to: join(to, relative(base, s)), note: `sidecar of ${basename(src)}` });
    }
  }
  if (sidecarsFound.length && !opts.withSidecars) {
    out.problems.push(`same-name sidecars would be separated from their videos: ${sidecarsFound.join(", ")}. Pass --with-sidecars to move them along, or deal with them first`);
  }
}

function plan(opts) {
  const to = resolve(opts.to);
  const out = { topDir: null, highlightsDir: null, exportManifest: null, verifyReport: null, to, moves: [], removeDirs: [], skipped: [], problems: [] };
  let verified = null;
  if (opts.flattenOnly) {
    out.topDir = resolve(opts.positional[0]);
  } else {
    out.exportManifest = resolve(opts.positional[0]);
    const loaded = loadVerified(out.exportManifest);
    out.verifyReport = loaded.verifyPath;
    out.topDir = resolve(loaded.manifest.folder);
    out.highlightsDir = resolve(loaded.manifest.out);
    verified = new Set((loaded.report.files ?? []).filter((f) => f.ok).map((f) => resolve(f.file)));
    if (!opts.keepVideos) planConsume(opts, loaded.manifest, loaded.report, loaded.verifyPath, out);
  }
  const { topDir, highlightsDir } = out;
  if (!existsSync(topDir) || !statSync(topDir).isDirectory()) throw new Error(`media top folder not found: ${topDir}`);
  if (to === topDir || isInside(topDir, to)) throw new Error(`--to (${to}) must be outside ${topDir}`);
  if (highlightsDir && (highlightsDir === topDir || isInside(topDir, highlightsDir))) throw new Error(`the highlights folder (${highlightsDir}) must be outside ${topDir}`);

  // Flatten: whatever stays in nested subfolders goes up to the top folder.
  const leaving = new Set(out.moves.map((m) => m.from));
  const nestedFiles = [];
  const nestedDirs = [];
  for (const entry of readdirSync(topDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    nestedDirs.push(join(topDir, entry.name));
    walk(join(topDir, entry.name), nestedFiles, nestedDirs);
  }
  for (const src of nestedFiles) {
    if (leaving.has(src)) continue;
    if (basename(src).startsWith("._")) out.problems.push(`AppleDouble file in a subfolder: ${show(src)}; remove it before flattening`);
    else out.moves.push({ kind: "flatten", from: src, to: join(topDir, basename(src)) });
  }
  out.removeDirs.push(...nestedDirs.sort((a, b) => b.length - a.length)); // deepest first

  // Highlights: only files the verify report passed.
  if (highlightsDir && existsSync(highlightsDir)) {
    const files = [];
    const dirs = [];
    walk(highlightsDir, files, dirs);
    for (const src of files) {
      if (!verified.has(resolve(src))) out.problems.push(`${show(src)} is not in the verify report; verify or remove it first`);
      else out.moves.push({ kind: "highlight", from: src, to: join(topDir, basename(src)) });
    }
    out.removeDirs.push(...dirs.sort((a, b) => b.length - a.length), highlightsDir);
  }

  // Names in the top folder must stay unique without regard to case.
  const taken = new Map();
  for (const entry of readdirSync(topDir, { withFileTypes: true })) {
    if (entry.isFile() && !leaving.has(join(topDir, entry.name))) taken.set(entry.name.toLowerCase(), join(topDir, entry.name));
  }
  for (const m of out.moves) {
    if (m.kind === "consume") {
      if (existsSync(m.to)) out.problems.push(`${show(m.to)} already exists; refusing to overwrite`);
      continue;
    }
    const key = basename(m.to).toLowerCase();
    if (taken.has(key)) out.problems.push(`${show(m.from)} would collide with ${show(taken.get(key))}`);
    else taken.set(key, m.from);
  }
  return out;
}

// The undo manifest sits in --to. Paths are stored relative to it (the drive
// can remount elsewhere), with the absolute ones as a fallback.
function apply(p) {
  const manifest = {
    version: 3,
    tool: "finish",
    createdAt: new Date().toISOString(),
    exportManifest: p.exportManifest,
    verifyReport: p.verifyReport,
    files: p.moves.map((m) => ({ kind: m.kind, fromRel: relative(p.to, m.from), toRel: relative(p.to, m.to), from: m.from, to: m.to, size: statSync(m.from).size })),
    removedDirsRel: [],
  };
  let manifestPath;
  const writeManifest = () => {
    mkdirSync(p.to, { recursive: true });
    for (let n = 1; ; n++) {
      manifestPath = join(p.to, `finish-${stamp()}${n > 1 ? `-${n}` : ""}.json`);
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
  const removed = p.removeDirs.filter((dir) => removeEmptyDir(dir));
  manifest.removedDirsRel = removed.map((d) => relative(p.to, d));
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifestPath, removed };
}

function undo(path) {
  const manifestPath = resolve(path);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const here = dirname(manifestPath);
  const files = [...(manifest.files ?? [])].reverse();
  let moves;
  if (files.every((f) => f.fromRel && f.toRel)) {
    // finish.js, and flatten-media.js before it
    moves = files.map((f) => {
      const now = resolve(here, f.toRel);
      return existsSync(now) ? { from: now, to: resolve(here, f.fromRel) } : { from: f.to, to: f.from };
    });
  } else if (manifest.version === 2 && manifest.base) {
    // consume-videos.js: files sit next to the manifest under their path relative to the base
    let base = resolve(here, manifest.base);
    if (!existsSync(base) && manifest.baseAbsolute && existsSync(manifest.baseAbsolute)) base = manifest.baseAbsolute;
    moves = files.map((f) => ({ from: join(here, f.rel), to: join(base, f.rel) }));
  } else if (files.length && files.every((f) => f.from && f.to)) {
    // plain from/to lists: paths as written, relative ones against the working directory
    moves = files.map((f) => ({ from: resolve(f.to), to: resolve(f.from) }));
  } else {
    throw new Error(`${manifestPath} is not an undo manifest this script knows`);
  }
  for (const dirRel of manifest.removedDirsRel ?? []) mkdirSync(resolve(here, dirRel), { recursive: true });
  moveAll(moves);
  console.log(`Moved ${moves.length} file(s) back (${show(manifestPath)}).`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.undo) {
    undo(opts.positional[0]);
    return;
  }
  const p = plan(opts);
  const count = (kind) => p.moves.filter((m) => m.kind === kind).length;
  if (opts.json) {
    console.log(JSON.stringify(p, null, 2));
  } else {
    for (const m of p.moves) console.log(`[${m.kind}] ${show(m.from)} -> ${show(m.to)}${m.note ? `  (${m.note})` : ""}`);
    for (const s of p.skipped) console.log(`[skip] ${s}`);
    for (const d of p.removeDirs) console.log(`[rmdir] ${show(d)} (once empty)`);
    console.log(`\n${count("consume")} to ${show(p.to)}, ${count("flatten")} flattened and ${count("highlight")} highlight(s) into ${show(p.topDir)}`);
  }
  if (p.problems.length) {
    for (const msg of p.problems) console.error(`problem: ${msg}`);
    throw new Error(`${p.problems.length} problem(s); nothing was moved`);
  }
  if (!opts.apply) {
    if (!opts.json) console.log("Dry run: nothing was moved. Re-run with --apply to move.");
    return;
  }
  if (p.moves.length === 0 && !p.removeDirs.some((d) => existsSync(d))) {
    console.log("Nothing to do.");
    return;
  }
  const { manifestPath, removed } = apply(p);
  console.log(`\nMoved ${p.moves.length} file(s), removed ${removed.length} empty folder(s). Undo manifest: ${show(manifestPath)}`);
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
