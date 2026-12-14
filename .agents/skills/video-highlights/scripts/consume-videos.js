#!/usr/bin/env bun
// Moves the long videos that highlights.py reviewed out of the source tree into
// output/consumed/, keeping their folders relative to media/:
//   media/2611-f-chengdu/insta360/x.mp4 -> output/consumed/2611-f-chengdu/insta360/x.mp4
//
// It works from one export manifest (highlights.py export) and refuses to run
// unless highlights.py verify passed on exactly that manifest. Before moving it
// checks again, independently:
//   - every exported photo still exists and rename-media's EXIF parser reads the
//     capture time the manifest recorded;
//   - every video is really long: ffprobe gives format AND video-stream
//     durations, at least one is over 5 s, and there is no Live Photo metadata.
// Live photos are never moved. A long video counts as consumed when the export
// manifest records it as exported, reviewed-none (nothing worth keeping),
// skipped-lowres (below the size limit) or already-exported (an earlier run);
// --only-with-photos limits that to the ones with photos. Videos in error are
// never moved.
//
// Usage:
//   bun consume-videos.js <export-manifest.json>            dry run: print the plan
//   bun consume-videos.js <export-manifest.json> --apply    move, write an undo manifest
//   bun consume-videos.js --undo <consume-manifest.json>    move the videos back
// Options:
//   --base <dir>        root the relative layout is taken from (default media)
//   --to <dir>          destination root (default output/consumed)
//   --with-sidecars     move same-name sidecars (x.lrv, x.srt, x.mp4.xmp …) along;
//                       without it, any sidecar stops the run
//   --only-with-photos  move only videos with exported photos (this run or earlier)
//   --json              print the plan as JSON

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { timeFromMetadata } from "../../rename-media/scripts/rename-media.js";

const LIVE_MAX_S = 5;
const LIVE_KEY_PREFIXES = ["com.apple.quicktime.content.identifier", "com.apple.quicktime.live-photo", "com.apple.quicktime.still-image-time"];

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error(`usage:
  bun consume-videos.js <export-manifest.json> [--apply] [--base media] [--to output/consumed]
                        [--with-sidecars] [--only-with-photos] [--json]
  bun consume-videos.js --undo <consume-manifest.json>`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { base: "media", to: "output/consumed", apply: false, withSidecars: false, onlyWithPhotos: false, json: false, undo: false, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : usage(`${a} needs a value`));
    if (a === "--help" || a === "-h") usage();
    else if (a === "--apply") opts.apply = true;
    else if (a === "--undo") opts.undo = true;
    else if (a === "--with-sidecars") opts.withSidecars = true;
    else if (a === "--only-with-photos") opts.onlyWithPhotos = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--base") opts.base = next();
    else if (a === "--to") opts.to = next();
    else if (a.startsWith("--")) usage(`unknown option ${a}`);
    else opts.positional.push(a);
  }
  if (opts.positional.length !== 1) usage(opts.undo ? "--undo takes one manifest path" : "give one export manifest");
  return opts;
}

// Paths under the working directory print relative to it, others in full.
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
function moveAll(moves, beforeMove = () => {}) {
  const targets = new Set();
  for (const m of moves) {
    if (!existsSync(m.from)) throw new Error(`${m.from} is missing; nothing was moved`);
    if (existsSync(m.to)) throw new Error(`${m.to} already exists; refusing to overwrite, nothing was moved`);
    if (targets.has(m.to)) throw new Error(`two files would both become ${m.to}`);
    targets.add(m.to);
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

function plan(opts) {
  const manifestPath = resolve(opts.positional[0]);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const verifyPath = manifestPath.replace(/\.json$/, ".verify.json");
  if (!existsSync(verifyPath)) throw new Error(`${verifyPath} not found: run highlights.py verify ${manifestPath} first`);
  const report = JSON.parse(readFileSync(verifyPath, "utf8"));
  if (report.passed !== true) throw new Error(`verification did not pass (${verifyPath}); fix the exports first`);
  if (report.manifestSha256 !== sha256(manifestPath)) throw new Error(`${manifestPath} changed after it was verified; verify it again`);
  const verifiedOk = new Set((report.files ?? []).filter((f) => f.ok).map((f) => f.file));

  const base = resolve(opts.base);
  const to = resolve(opts.to);
  if (to === base || to.startsWith(`${base}/`)) throw new Error("--to must be outside --base");
  const moves = [];
  const skipped = [];
  const problems = [];
  const sidecarsFound = [];

  const CONSUMABLE = new Set(["exported", "reviewed-none", "skipped-lowres", "already-exported"]);
  const WITH_PHOTOS = new Set(["exported", "already-exported"]);
  for (const v of manifest.videos ?? []) {
    if (v.kind !== "long") continue; // live photos stay where they are
    const src = v.path;
    const rel = relative(base, src);
    if (!CONSUMABLE.has(v.status)) {
      skipped.push(`${rel}: status ${v.status}; not moved`);
      continue;
    }
    if (opts.onlyWithPhotos && !WITH_PHOTOS.has(v.status)) {
      skipped.push(`${rel}: ${v.status}, no photos (--only-with-photos)`);
      continue;
    }
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      problems.push(`${src} is not under ${base}`);
      continue;
    }
    if (v.status === "already-exported") {
      const prior = (report.files ?? []).filter((f) => f.prior && basename(f.file).toLowerCase().startsWith(`${v.stem.toLowerCase()}-f`));
      if (prior.length === 0 || prior.some((f) => !f.ok)) problems.push(`${rel}: earlier photos are not all verified in ${verifyPath}`);
    }
    for (const f of v.frames ?? []) {
      if (!verifiedOk.has(f.file)) problems.push(`${f.file} is not marked ok in ${verifyPath}`);
      if (!existsSync(f.file)) { problems.push(`${f.file} is missing`); continue; }
      const t = timeFromMetadata(f.file);
      if (!t || !t.zoned || Math.abs(t.ms - f.epochMs) > 1) problems.push(`${basename(f.file)}: rename-media reads ${t ? new Date(t.ms).toISOString() : "no time"}, expected ${new Date(f.epochMs).toISOString()}`);
    }
    const dst = join(to, rel);
    if (!existsSync(src)) {
      if (existsSync(dst) && statSync(dst).isFile()) skipped.push(`${rel}: already in ${to}`);
      else problems.push(`${src} is missing and not in ${to}`);
      continue;
    }
    let p;
    try {
      p = probe(src);
    } catch (err) {
      problems.push(err.message);
      continue;
    }
    if (!p.hasVideo || p.formatDuration == null || p.videoDuration == null) problems.push(`${rel}: ffprobe gives no format or video-stream duration; not moving it`);
    else if (p.formatDuration <= LIVE_MAX_S && p.videoDuration <= LIVE_MAX_S) problems.push(`${rel}: ${p.formatDuration}s / ${p.videoDuration}s is a live photo by duration; never moved`);
    if (p.liveKeys.length) problems.push(`${rel}: has Live Photo metadata (${p.liveKeys.join(", ")}); never moved`);
    moves.push({ from: src, to: dst, kind: "video", rel, status: v.status, formatDuration: p.formatDuration, videoDuration: p.videoDuration, photos: (v.frames ?? []).map((f) => f.file) });
    for (const s of sidecarsOf(src)) {
      sidecarsFound.push(relative(base, s));
      if (opts.withSidecars) moves.push({ from: s, to: join(to, relative(base, s)), kind: "sidecar", rel: relative(base, s), of: rel });
    }
  }
  if (sidecarsFound.length && !opts.withSidecars) {
    problems.push(`same-name sidecars would be separated from their videos: ${sidecarsFound.join(", ")}. Pass --with-sidecars to move them along, or deal with them first`);
  }
  for (const m of moves) if (existsSync(m.to)) problems.push(`${m.to} already exists; refusing to overwrite`);
  return { manifestPath, verifyPath, base, to, moves, skipped, problems, sidecarsFound };
}

// The undo manifest sits in --to. Paths are stored relative to it (the drive
// can remount elsewhere), with the absolute ones as a fallback.
function apply(p) {
  const manifest = {
    version: 2,
    createdAt: new Date().toISOString(),
    exportManifest: p.manifestPath,
    verifyReport: p.verifyPath,
    base: relative(p.to, p.base),
    baseAbsolute: p.base,
    to: p.to,
    files: p.moves.map((m) => ({ rel: m.rel, kind: m.kind, size: statSync(m.from).size, from: m.from, to: m.to })),
  };
  let manifestPath;
  const writeManifest = () => {
    mkdirSync(p.to, { recursive: true });
    for (let n = 1; ; n++) {
      manifestPath = join(p.to, `consume-videos-${stamp()}${n > 1 ? `-${n}` : ""}.json`);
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
  return manifestPath;
}

function undo(path) {
  const manifestPath = resolve(path);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const here = dirname(manifestPath);
  let base = manifest.version >= 2 ? resolve(here, manifest.base) : manifest.base;
  if (!existsSync(base) && manifest.baseAbsolute && existsSync(manifest.baseAbsolute)) base = manifest.baseAbsolute;
  const moves = [...manifest.files].reverse().map((f) =>
    manifest.version >= 2 ? { from: join(here, f.rel), to: join(base, f.rel) } : { from: f.to, to: f.from },
  );
  moveAll(moves);
  console.log(`Moved ${moves.length} file(s) back to ${base}.`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.undo) {
    undo(opts.positional[0]);
    return;
  }
  const p = plan(opts);
  if (opts.json) {
    console.log(JSON.stringify({ ...p, moves: p.moves.map(({ photos, ...m }) => ({ ...m, photos: photos?.length })) }, null, 2));
  } else {
    for (const m of p.moves) {
      const what = m.kind === "video" ? `${m.formatDuration?.toFixed(2)}s, ${m.status}, ${m.photos.length} new photo(s)` : `sidecar of ${m.of}`;
      console.log(`${show(m.from)} -> ${show(m.to)}  (${what})`);
    }
    for (const s of p.skipped) console.log(`skip  ${s}`);
    console.log(`\n${p.moves.filter((m) => m.kind === "video").length} video(s), ${p.moves.filter((m) => m.kind === "sidecar").length} sidecar(s) -> ${p.to}`);
  }
  if (p.problems.length) {
    for (const msg of p.problems) console.error(`problem: ${msg}`);
    throw new Error(`${p.problems.length} problem(s); nothing was moved`);
  }
  if (!opts.apply) {
    if (!opts.json) console.log("Dry run: nothing was moved. Re-run with --apply to move.");
    return;
  }
  if (p.moves.length === 0) {
    console.log("Nothing to move.");
    return;
  }
  const manifestPath = apply(p);
  console.log(`\nMoved ${p.moves.length} file(s). Undo manifest: ${manifestPath}`);
  console.log(`To move them back: bun ${relative(process.cwd(), import.meta.path) || import.meta.path} --undo "${manifestPath}"`);
}

if (import.meta.main) {
  try {
    main();
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }
}
