#!/usr/bin/env bun
// Renames every media file under a folder to <prefix>-<NNNN><ext>.
//
// Order: depth-first. In each folder, that folder's own media files come first,
// sorted by capture time (oldest first), then each subfolder in natural name
// order. One counter runs across the whole tree, starting at 0001.
//
// Capture time, first match wins:
//   1. metadata  EXIF DateTimeOriginal / CreateDate (JPEG, HEIC/HEIF/AVIF, PNG,
//                WebP, TIFF-based RAW) or QuickTime creation date (MP4/MOV/INSV…)
//   2. filename  e.g. IMG_20261126_123629, 2026-11-26 12.36.29, IMG-20261126-WA0001
//   3. fs        the file's creation (birth) time; modification time if the
//                filesystem has no birth time
// Times without a zone (EXIF without OffsetTime*, filenames) are read in the
// local time zone of this process; set TZ to the zone the media was shot in.
//
// Usage:
//   bun rename-media.js <folder> [prefix]            dry run: print the plan
//   bun rename-media.js <folder> [prefix] --apply    rename, write an undo manifest
//   bun rename-media.js --undo <manifest.json>       restore the original names
// The prefix defaults to the folder's own name. Add --json to print the plan as
// JSON instead of a table.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";

const MEDIA_EXTENSIONS = new Set(
  [
    // images
    "jpg", "jpeg", "jpe", "png", "heic", "heif", "hif", "avif", "webp", "gif", "bmp", "tif", "tiff",
    "dng", "cr2", "cr3", "crw", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "pef", "srw",
    "x3f", "3fr", "iiq", "insp",
    // video
    "mp4", "m4v", "mov", "qt", "avi", "mkv", "webm", "mts", "m2ts", "3gp", "3g2", "wmv", "flv",
    "mpg", "mpeg", "insv", "360",
    // audio
    "mp3", "m4a", "aac", "wav", "flac", "ogg", "opus", "aif", "aiff", "wma", "amr",
  ],
);

const MAX_FILES = 9999;
const MAC_EPOCH_OFFSET = 2082844800; // seconds from 1904-01-01 to 1970-01-01
const MIN_PLAUSIBLE = Date.UTC(1990, 0, 1);
const maxPlausible = () => Date.now() + 2 * 86400000;

// ---------- small helpers ----------

function readAt(fd, pos, len) {
  const buf = Buffer.alloc(Math.max(0, len));
  const n = len > 0 ? readSync(fd, buf, 0, len, pos) : 0;
  return n < len ? buf.subarray(0, n) : buf;
}

function plausible(ms) {
  return Number.isFinite(ms) && ms >= MIN_PLAUSIBLE && ms <= maxPlausible();
}

function validParts(y, mo, d, h = 0, mi = 0, s = 0) {
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return false;
  return d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

// "+08:00", "+0800", "-05", "Z" -> minutes east of UTC, or null
function parseOffset(text) {
  if (!text) return null;
  const t = text.trim();
  if (t === "Z") return 0;
  const m = /^([+-])(\d{2}):?(\d{2})?$/.exec(t);
  if (!m) return null;
  const minutes = Number(m[2]) * 60 + Number(m[3] ?? 0);
  return m[1] === "-" ? -minutes : minutes;
}

// Wall-clock parts to epoch ms: in the given offset, or in local time.
function partsToMs(y, mo, d, h, mi, s, ms, offsetMinutes) {
  if (offsetMinutes == null) return new Date(y, mo - 1, d, h, mi, s, ms).getTime();
  return Date.UTC(y, mo - 1, d, h, mi, s, ms) - offsetMinutes * 60000;
}

// "2026:11:26 12:36:29", "2026-11-26T12:36:29+0800", ...
function parseDateTime(text, offsetText, subsecText) {
  if (!text) return null;
  const m = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?/.exec(text.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  if (!validParts(y, mo, d, h, mi, s)) return null;
  const frac = m[7] ?? (subsecText && /^\d+$/.test(subsecText.trim()) ? subsecText.trim() : "");
  const millis = frac ? Math.round(Number(`0.${frac}`) * 1000) : 0;
  const offset = parseOffset(m[8]) ?? parseOffset(offsetText);
  const ms = partsToMs(y, mo, d, h, mi, s, Math.min(millis, 999), offset);
  return plausible(ms) ? { ms, zoned: offset != null } : null;
}

// ---------- EXIF (TIFF structure) ----------

function parseTiff(buf) {
  if (!buf || buf.length < 8) return null;
  const order = buf.toString("latin1", 0, 2);
  const le = order === "II";
  if (!le && order !== "MM") return null;
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(2) !== 42) return null;

  const tags = new Map();
  let exifIfd = 0;
  const readIfd = (off) => {
    if (off < 8 || off + 2 > buf.length) return;
    const count = u16(off);
    for (let i = 0; i < count; i++) {
      const e = off + 2 + i * 12;
      if (e + 12 > buf.length) break;
      const tag = u16(e);
      const type = u16(e + 2);
      const n = u32(e + 4);
      if (tag === 0x8769 && (type === 4 || type === 13)) exifIfd = u32(e + 8);
      if (type !== 2 || tags.has(tag)) continue;
      const at = n <= 4 ? e + 8 : u32(e + 8);
      if (at + n > buf.length) continue;
      tags.set(tag, buf.toString("latin1", at, at + n).replace(/\0[\s\S]*$/, "").trim());
    }
  };
  readIfd(u32(4));
  if (exifIfd) readIfd(exifIfd);

  // DateTimeOriginal, then CreateDate (digitized), then IFD0 DateTime.
  const candidates = [
    [0x9003, 0x9011, 0x9291, "EXIF DateTimeOriginal"],
    [0x9004, 0x9012, 0x9292, "EXIF CreateDate"],
    [0x0132, 0x9010, 0x9290, "EXIF DateTime"],
  ];
  for (const [dateTag, offsetTag, subsecTag, label] of candidates) {
    const t = parseDateTime(tags.get(dateTag), tags.get(offsetTag), tags.get(subsecTag));
    if (t) return { ...t, detail: label };
  }
  return null;
}

function exifFromJpeg(fd, size) {
  let pos = 2;
  while (pos + 4 <= size) {
    const h = readAt(fd, pos, 4);
    if (h.length < 4 || h[0] !== 0xff) return null;
    const marker = h[1];
    if (marker === 0xff) { pos += 1; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { pos += 2; continue; }
    if (marker === 0xda || marker === 0xd9) return null;
    const len = h.readUInt16BE(2);
    if (marker === 0xe1 && len > 8) {
      const seg = readAt(fd, pos + 4, len - 2);
      if (seg.toString("latin1", 0, 6) === "Exif\0\0") {
        const t = parseTiff(seg.subarray(6));
        if (t) return t;
      }
    }
    pos += 2 + len;
  }
  return null;
}

function exifFromPng(fd, size) {
  let pos = 8;
  while (pos + 8 <= size) {
    const h = readAt(fd, pos, 8);
    const len = h.readUInt32BE(0);
    const type = h.toString("latin1", 4, 8);
    if (type === "eXIf") return parseTiff(readAt(fd, pos + 8, Math.min(len, 1 << 20)));
    if (type === "IEND") return null;
    pos += 12 + len;
  }
  return null;
}

function exifFromWebp(fd, size) {
  let pos = 12;
  while (pos + 8 <= size) {
    const h = readAt(fd, pos, 8);
    const type = h.toString("latin1", 0, 4);
    const len = h.readUInt32LE(4);
    if (type === "EXIF") {
      let data = readAt(fd, pos + 8, Math.min(len, 1 << 20));
      if (data.toString("latin1", 0, 6) === "Exif\0\0") data = data.subarray(6);
      return parseTiff(data);
    }
    pos += 8 + len + (len & 1);
  }
  return null;
}

// ---------- ISO base media (MP4/MOV/HEIC) ----------

function* boxes(fd, start, end) {
  let pos = start;
  while (pos + 8 <= end) {
    const h = readAt(fd, pos, 16);
    if (h.length < 8) return;
    let size = h.readUInt32BE(0);
    const type = h.toString("latin1", 4, 8);
    let header = 8;
    if (size === 1) {
      if (h.length < 16) return;
      size = Number(h.readBigUInt64BE(8));
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header) return;
    const boxEnd = Math.min(pos + size, end);
    yield { type, start: pos, data: pos + header, end: boxEnd };
    pos += size;
  }
}

function findBox(fd, start, end, type) {
  for (const b of boxes(fd, start, end)) if (b.type === type) return b;
  return null;
}

// QuickTime 'meta' has no version/flags; ISO 'meta' is a full box.
function metaChildrenStart(fd, meta) {
  const peek = readAt(fd, meta.data, 8);
  return peek.toString("latin1", 4, 8) === "hdlr" ? meta.data : meta.data + 4;
}

function readUint(buf, at, bytes) {
  if (bytes === 0) return 0;
  if (bytes === 2) return buf.readUInt16BE(at);
  if (bytes === 4) return buf.readUInt32BE(at);
  if (bytes === 8) return Number(buf.readBigUInt64BE(at));
  throw new Error(`unsupported field size ${bytes}`);
}

// Apple's com.apple.quicktime.creationdate (carries the zone) from moov/meta.
function appleCreationDate(fd, meta) {
  const childStart = metaChildrenStart(fd, meta);
  const keysBox = findBox(fd, childStart, meta.end, "keys");
  const ilst = findBox(fd, childStart, meta.end, "ilst");
  if (!keysBox || !ilst) return null;
  const keys = readAt(fd, keysBox.data, Math.min(keysBox.end - keysBox.data, 1 << 20));
  const count = keys.readUInt32BE(4);
  let at = 8;
  let index = 0;
  for (let i = 1; i <= count && at + 8 <= keys.length; i++) {
    const len = keys.readUInt32BE(at);
    if (len < 8) break;
    if (keys.toString("latin1", at + 8, at + len) === "com.apple.quicktime.creationdate") index = i;
    at += len;
  }
  if (!index) return null;
  for (const item of boxes(fd, ilst.data, ilst.end)) {
    if (readAt(fd, item.start + 4, 4).readUInt32BE(0) !== index) continue;
    const data = findBox(fd, item.data, item.end, "data");
    if (!data) return null;
    const text = readAt(fd, data.data + 8, Math.min(data.end - data.data - 8, 256)).toString("utf8");
    return parseDateTime(text);
  }
  return null;
}

function timeFromMovie(fd, size) {
  const moov = findBox(fd, 0, size, "moov");
  if (!moov) return null;
  for (const parent of [moov, findBox(fd, moov.data, moov.end, "udta")]) {
    if (!parent) continue;
    const meta = findBox(fd, parent.data, parent.end, "meta");
    if (!meta) continue;
    const t = appleCreationDate(fd, meta);
    if (t) return { ...t, detail: "QuickTime CreationDate" };
  }
  const mvhd = findBox(fd, moov.data, moov.end, "mvhd");
  if (!mvhd) return null;
  const b = readAt(fd, mvhd.data, 12);
  const secs = b[0] === 1 ? Number(b.readBigUInt64BE(4)) : b.readUInt32BE(4);
  const ms = (secs - MAC_EPOCH_OFFSET) * 1000;
  return secs && plausible(ms) ? { ms, zoned: true, detail: "QuickTime CreateDate (UTC)" } : null;
}

function exifFromHeif(fd, size) {
  const meta = findBox(fd, 0, size, "meta");
  if (!meta) return null;
  const childStart = meta.data + 4;
  const iinf = findBox(fd, childStart, meta.end, "iinf");
  const iloc = findBox(fd, childStart, meta.end, "iloc");
  if (!iinf || !iloc) return null;

  let exifId = null;
  const iinfVersion = readAt(fd, iinf.data, 1)[0];
  for (const infe of boxes(fd, iinf.data + (iinfVersion === 0 ? 6 : 8), iinf.end)) {
    if (infe.type !== "infe") continue;
    const b = readAt(fd, infe.data, 16);
    const version = b[0];
    if (version < 2) continue;
    const idBytes = version === 2 ? 2 : 4;
    const id = readUint(b, 4, idBytes);
    if (b.toString("latin1", 4 + idBytes + 2, 4 + idBytes + 6) === "Exif") { exifId = id; break; }
  }
  if (exifId == null) return null;

  const loc = readAt(fd, iloc.data, Math.min(iloc.end - iloc.data, 1 << 20));
  const version = loc[0];
  const offsetSize = loc[4] >> 4;
  const lengthSize = loc[4] & 15;
  const baseOffsetSize = loc[5] >> 4;
  const indexSize = version === 1 || version === 2 ? loc[5] & 15 : 0;
  let at = 6;
  const itemCount = version < 2 ? loc.readUInt16BE(at) : loc.readUInt32BE(at);
  at += version < 2 ? 2 : 4;
  for (let i = 0; i < itemCount; i++) {
    const id = version < 2 ? loc.readUInt16BE(at) : loc.readUInt32BE(at);
    at += version < 2 ? 2 : 4;
    let method = 0;
    if (version === 1 || version === 2) { method = loc.readUInt16BE(at) & 15; at += 2; }
    at += 2; // data_reference_index
    const base = readUint(loc, at, baseOffsetSize);
    at += baseOffsetSize;
    const extents = loc.readUInt16BE(at);
    at += 2;
    let first = null;
    for (let x = 0; x < extents; x++) {
      at += indexSize;
      const offset = readUint(loc, at, offsetSize);
      at += offsetSize;
      const length = readUint(loc, at, lengthSize);
      at += lengthSize;
      first ??= { offset, length };
    }
    if (id !== exifId) continue;
    if (method !== 0 || !first) return null;
    const data = readAt(fd, base + first.offset, Math.min(first.length || 1 << 20, 1 << 20));
    if (data.length < 4) return null;
    return parseTiff(data.subarray(4 + data.readUInt32BE(0)));
  }
  return null;
}

// ---------- dispatch ----------

const HEIF_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "avif", "avis"]);
const MOVIE_TOP = new Set(["moov", "mdat", "wide", "free", "skip", "pnot"]);

export function timeFromMetadata(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = statSync(path).size;
    const h = readAt(fd, 0, 16);
    if (h.length < 12) return null;
    if (h[0] === 0xff && h[1] === 0xd8) return exifFromJpeg(fd, size);
    const tiffMagic = h.toString("latin1", 0, 4);
    if (tiffMagic === "II*\0" || tiffMagic === "MM\0*") return parseTiff(readAt(fd, 0, Math.min(size, 4 << 20)));
    if (h.toString("latin1", 1, 4) === "PNG") return exifFromPng(fd, size);
    if (h.toString("latin1", 0, 4) === "RIFF" && h.toString("latin1", 8, 12) === "WEBP") return exifFromWebp(fd, size);
    const box = h.toString("latin1", 4, 8);
    if (box === "ftyp" && HEIF_BRANDS.has(h.toString("latin1", 8, 12))) return exifFromHeif(fd, size) ?? timeFromMovie(fd, size);
    if (box === "ftyp" || MOVIE_TOP.has(box)) return timeFromMovie(fd, size) ?? exifFromHeif(fd, size);
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function timeFromName(name) {
  const stem = name.slice(0, name.length - extname(name).length);

  const full = /(?<!\d)((?:19|20)\d{2})([-_.]?)(\d{2})\2(\d{2})[ _T.-]{0,3}(?:at[ _.-]{0,2})?(\d{2})([-_.:]?)(\d{2})\6(\d{2})(\d{0,3})(?!\d)/i;
  let m = full.exec(stem);
  if (m) {
    const [y, mo, d, h, mi, s] = [m[1], m[3], m[4], m[5], m[7], m[8]].map(Number);
    if (validParts(y, mo, d, h, mi, s)) {
      const millis = m[9] ? Number(m[9].padEnd(3, "0")) : 0;
      const ms = partsToMs(y, mo, d, h, mi, s, millis, null);
      if (plausible(ms)) return { ms, zoned: false, detail: "date and time in name" };
    }
  }

  m = /(?<!\d)((?:19|20)\d{2})([-_.]?)(\d{2})\2(\d{2})(?!\d)/.exec(stem);
  if (m) {
    const [y, mo, d] = [m[1], m[3], m[4]].map(Number);
    if (validParts(y, mo, d)) {
      const ms = partsToMs(y, mo, d, 0, 0, 0, 0, null);
      if (plausible(ms)) return { ms, zoned: false, detail: "date only in name" };
    }
  }

  m = /(?<!\d)(1\d{12}|1\d{9})(?!\d)/.exec(stem);
  if (m) {
    const ms = m[1].length === 13 ? Number(m[1]) : Number(m[1]) * 1000;
    if (plausible(ms)) return { ms, zoned: true, detail: "Unix timestamp in name" };
  }
  return null;
}

export function timeFromFs(path) {
  const st = statSync(path);
  if (st.birthtimeMs > 0) return { ms: st.birthtimeMs, zoned: true, detail: "file creation time" };
  return { ms: st.mtimeMs, zoned: true, detail: "file modification time (no creation time on this filesystem)" };
}

export function captureTime(path) {
  const meta = timeFromMetadata(path);
  if (meta) return { ...meta, source: "metadata" };
  const name = timeFromName(basename(path));
  if (name) return { ...name, source: "filename" };
  return { ...timeFromFs(path), source: "fs" };
}

// ---------- planning ----------

const naturalCompare = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0);

function isMedia(name) {
  return MEDIA_EXTENSIONS.has(extname(name).slice(1).toLowerCase());
}

export function plan(root, prefix) {
  const entries = [];
  const skipped = [];
  const walk = (dir) => {
    const items = readdirSync(dir, { withFileTypes: true });
    const files = [];
    const dirs = [];
    for (const item of items) {
      const full = join(dir, item.name);
      if (item.name.startsWith(".")) continue; // .DS_Store, ._AppleDouble, hidden folders
      if (item.isDirectory()) dirs.push(item.name);
      else if (item.isFile() && isMedia(item.name)) files.push({ path: full, name: item.name, time: captureTime(full) });
      else skipped.push(relative(root, full));
    }
    files.sort((a, b) => a.time.ms - b.time.ms || naturalCompare(a.name, b.name));
    entries.push(...files);
    for (const d of dirs.sort(naturalCompare)) walk(join(dir, d));
  };
  walk(root);

  if (entries.length > MAX_FILES) throw new Error(`${entries.length} media files found; a 4-digit sequence holds at most ${MAX_FILES}.`);
  return {
    entries: entries.map((e, i) => {
      const to = join(dirname(e.path), `${prefix}-${String(i + 1).padStart(4, "0")}${extname(e.name)}`);
      return { from: e.path, to, time: e.time };
    }),
    skipped,
  };
}

// ---------- renaming ----------

// Moves files in two phases through temporary names, so a target that is also
// some other file's source is never overwritten. Everything is checked before
// the first rename; beforeMove runs after the checks pass. If a rename fails
// part-way, the files already moved are put back and the error says so.
function moveAll(allMoves, root, beforeMove = () => {}) {
  const moves = allMoves.filter((m) => m.from !== m.to);
  const sources = new Set(moves.map((m) => m.from.toLowerCase()));
  const targets = new Set();
  for (const m of moves) {
    const key = m.to.toLowerCase();
    if (targets.has(key)) throw new Error(`two files would both become ${relative(root, m.to)}`);
    targets.add(key);
    if (existsSync(m.to) && !sources.has(key)) throw new Error(`${relative(root, m.to)} already exists and is not being renamed; nothing was changed`);
    if (!existsSync(m.from)) throw new Error(`${relative(root, m.from)} is missing; nothing was changed`);
  }
  const tag = `${process.pid}-${Date.now()}`;
  const staged = moves.map((m, i) => ({ ...m, tmp: join(dirname(m.from), `.rename-media-${tag}-${i}${extname(m.from)}`) }));
  beforeMove();
  const staged1 = [];
  const staged2 = [];
  try {
    for (const m of staged) {
      renameSync(m.from, m.tmp);
      staged1.push(m);
    }
    for (const m of staged) {
      if (existsSync(m.to)) throw new Error(`${relative(root, m.to)} appeared during the rename`);
      renameSync(m.tmp, m.to);
      staged2.push(m);
    }
  } catch (err) {
    const stuck = [];
    for (const m of staged2.reverse()) {
      try { renameSync(m.to, m.tmp); } catch { stuck.push(`${relative(root, m.to)} (was ${relative(root, m.from)})`); }
    }
    for (const m of staged1) {
      if (!existsSync(m.tmp)) continue;
      try { renameSync(m.tmp, m.from); } catch { stuck.push(`${relative(root, m.tmp)} (was ${relative(root, m.from)})`); }
    }
    const rollback = new Error(
      stuck.length
        ? `${err.message}. Rolled back, but these files could not be restored:\n  ${stuck.join("\n  ")}`
        : `${err.message}. Rolled back; nothing was changed`,
    );
    rollback.rolledBack = stuck.length === 0;
    throw rollback;
  }
}

const pad = (n, w = 2) => String(n).padStart(w, "0");
function formatLocal(ms) {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error(`usage:
  bun rename-media.js <folder> [prefix]           print the plan (no changes)
  bun rename-media.js <folder> [prefix] --apply   rename and write an undo manifest
  bun rename-media.js --undo <manifest.json>      restore the original names
options: --json  print the plan as JSON`);
  process.exit(2);
}

function undo(manifestPath) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  // The manifest sits in the renamed folder; trust its location over the stored
  // root, which goes stale if the folder is moved or the drive remounts.
  const root = dirname(manifestPath);
  const moves = manifest.files.map((f) => ({ from: join(root, f.to), to: join(root, f.from) }));
  moveAll(moves, root);
  console.log(`Restored ${moves.length} original names under ${root}.`);
}

function main() {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith("--")));
  const positional = args.filter((a) => !a.startsWith("--"));
  for (const f of flags) if (!["--apply", "--json", "--undo"].includes(f)) usage(`unknown option ${f}`);

  if (flags.has("--undo")) {
    if (positional.length !== 1) usage("--undo takes one manifest path");
    undo(resolve(positional[0]));
    return;
  }
  if (positional.length < 1 || positional.length > 2) usage("give a folder, and optionally a prefix");
  const root = resolve(positional[0]);
  // Without a prefix, the folder's own name is the prefix.
  const prefix = positional[1] ?? basename(root);
  if (!existsSync(root) || !statSync(root).isDirectory()) usage(`${root} is not a folder`);
  if (!prefix || /[\\/:\0]/.test(prefix) || prefix.startsWith(".")) usage("the prefix must be a plain name without / \\ : or a leading dot");

  const { entries, skipped } = plan(root, prefix);
  const counts = { metadata: 0, filename: 0, fs: 0 };
  for (const e of entries) counts[e.time.source]++;

  if (flags.has("--json")) {
    console.log(JSON.stringify({
      root,
      prefix,
      files: entries.map((e) => ({ from: relative(root, e.from), to: relative(root, e.to), time: formatLocal(e.time.ms), source: e.time.source, detail: e.time.detail, zoned: e.time.zoned })),
      counts,
      skipped,
    }, null, 2));
  } else {
    for (const e of entries) {
      console.log(`${formatLocal(e.time.ms)}  ${e.time.source.padEnd(8)}  ${relative(root, e.from)} -> ${basename(e.to)}`);
    }
    console.log(`\n${entries.length} media files under ${root}`);
    console.log(`time source: metadata ${counts.metadata}, filename ${counts.filename}, fs ${counts.fs}`);
    if (skipped.length) {
      const byExt = {};
      for (const s of skipped) { const x = extname(s).toLowerCase() || "(no extension)"; byExt[x] = (byExt[x] ?? 0) + 1; }
      console.log(`skipped (not media): ${skipped.length} — ${Object.entries(byExt).map(([x, n]) => `${x} ${n}`).join(", ")}`);
    }
    console.log(`time zone for zoneless times: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
  }

  if (!flags.has("--apply")) {
    if (!flags.has("--json")) console.log("\nDry run: nothing was renamed. Re-run with --apply to rename.");
    return;
  }
  if (entries.length === 0) {
    console.log("No media files to rename.");
    return;
  }

  const now = new Date();
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}${pad(now.getMilliseconds(), 3)}`;
  const manifest = {
    root,
    prefix,
    renamedAt: new Date().toISOString(),
    files: entries.map((e) => ({ from: relative(root, e.from), to: relative(root, e.to), time: formatLocal(e.time.ms), source: e.time.source })),
  };
  // Written only after the checks pass, and never over an earlier manifest:
  // that may be the only record of the original names.
  let manifestPath;
  const writeManifest = () => {
    for (let n = 1; ; n++) {
      manifestPath = join(root, `rename-media-${stamp}${n > 1 ? `-${n}` : ""}.json`);
      try {
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
        return;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
    }
  };
  try {
    moveAll(entries.map((e) => ({ from: e.from, to: e.to })), root, writeManifest);
  } catch (err) {
    if (err.rolledBack && manifestPath) rmSync(manifestPath, { force: true });
    else if (manifestPath) err.message += `\nManifest of the intended renames: ${manifestPath}`;
    throw err;
  }
  console.log(`\nRenamed ${entries.length} files. Undo manifest: ${manifestPath}`);
  console.log(`To restore the original names: bun ${relative(process.cwd(), import.meta.path) || import.meta.path} --undo "${manifestPath}"`);
}

if (import.meta.main) {
  try {
    main();
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }
}
