#!/usr/bin/env bun
// Exports a HyperFrames project as an editable 剪映专业版 (JianYing) or CapCut
// draft in one command:
//
//   1. flattens index.html and every data-composition-src sub-composition into
//      one timeline with absolute times (the upstream converter ignores
//      sub-compositions, so index.html alone converts to an empty draft);
//   2. copies the media into <draft>/Resources and points the timeline at the
//      copies;
//   3. cuts every clip that has no editable equivalent (title cards, photo
//      spreads, anything with images or several text blocks) out of a render,
//      as a silent video;
//   4. converts with `bunx github:vasanthsreeram/hf2capcut`, then patches the
//      draft: media trims, volumes, real media sizes and durations, and the
//      text size, position and colours (fix-text-styles.js);
//   5. verifies the draft against the timeline and exits non-zero on any
//      difference.
//
// Usage:
//   bun export-draft.js <project-dir | index.html | flat.html> [options]
// Options:
//   --out <dir>          draft folder to create (default output/<name>-jianying,
//                        or -capcut); never an existing folder
//   --render auto        render the project without its editable text and cut
//                        the graphics from that
//   --render <file.mp4>  cut the graphics from a finished render instead
//   --skip-graphics      leave the graphics out (gaps in the timeline)
//   --allow-baked-text   with --render <file>: accept text that is both burnt
//                        into a graphic and exported as an editable clip
//   --capcut lv|cc       lv = 剪映 / JianYing, cc = CapCut International
//                        (default: the editor installed on this Mac, else lv)
//   --fps <n>            timeline frame rate (default: root data-fps, else 30)
//   --font-scale <n>     multiplies every text size
//   --dry-run            print the plan and the problems; write nothing
//   --json               print the plan as JSON
//   --keep-work          keep the temporary render folder
// Exit codes: 0 draft written and verified; 1 a problem; 2 usage.

import { spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { cssLength, fixDraftTextStyles } from "./fix-text-styles.js";
import { descendants, displayText, elementChildren, escapeHtml, parseHtml, parseInlineStyle } from "./mini-html.js";

const CONVERTER = "github:vasanthsreeram/hf2capcut";
const MICROS = 1_000_000;
const EPS = 0.0015; // seconds; the draft stores whole microseconds
const INLINE_TAGS = new Set(["a", "abbr", "b", "bdi", "br", "cite", "code", "em", "font", "i", "kbd", "mark", "q", "s", "small", "span", "strong", "sub", "sup", "u", "wbr"]);
const VISUAL_TAGS = new Set(["img", "video", "audio", "svg", "canvas", "iframe", "picture", "object", "embed"]);
const HIDE_ATTR = "data-draft-hidden";
const HIDE_CSS = `<style>[${HIDE_ATTR}]{visibility:hidden!important;opacity:0!important}</style>`;
const SUBPROCESS_ENV = { ...process.env, PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin` };

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error(`usage:
  bun export-draft.js <project-dir | index.html | flat.html> [--out <dir>]
                      [--render auto | --render <file.mp4> | --skip-graphics] [--allow-baked-text]
                      [--capcut lv|cc] [--fps <n>] [--font-scale <n>] [--dry-run] [--json] [--keep-work]`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { out: null, render: null, skipGraphics: false, allowBakedText: false, capcut: null, fps: null, fontScale: 1.0, dryRun: false, json: false, keepWork: false, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : usage(`${a} needs a value`));
    if (a === "--help" || a === "-h") usage();
    else if (a === "--out" || a === "-o") opts.out = next();
    else if (a === "--render") opts.render = next();
    else if (a === "--skip-graphics") opts.skipGraphics = true;
    else if (a === "--allow-baked-text") opts.allowBakedText = true;
    else if (a === "--capcut") opts.capcut = next();
    else if (a === "--fps") opts.fps = Number(next());
    else if (a === "--font-scale") opts.fontScale = Number(next());
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--keep-work") opts.keepWork = true;
    else if (a.startsWith("--")) usage(`unknown option ${a}`);
    else opts.positional.push(a);
  }
  if (opts.positional.length !== 1) usage("give one project folder or HTML file");
  if (opts.capcut != null && !["lv", "cc"].includes(opts.capcut)) usage("--capcut is lv (JianYing) or cc (CapCut International)");
  if (opts.fps != null && !(opts.fps > 0)) usage("--fps is a positive number");
  if (!(opts.fontScale > 0)) usage("--font-scale is a positive number");
  if (opts.render && opts.skipGraphics) usage("use --render or --skip-graphics, not both");
  return opts;
}

// JianYing Pro on macOS is VideoFusion-macOS.app.
function installedEditor() {
  const has = (name) => existsSync(join("/Applications", name)) || existsSync(join(process.env.HOME ?? "", "Applications", name));
  if (has("VideoFusion-macOS.app") || has("JianyingPro.app")) return "lv";
  if (has("CapCut.app")) return "cc";
  return "lv";
}

function show(path) {
  const rel = relative(process.cwd(), path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

const round = (n, places = 6) => +Number(n).toFixed(places);
const clock = (s) => `${round(s, 3)}s`;

// ---------- CSS ----------

function parseCompound(selector) {
  const m = /^([a-zA-Z][\w-]*|\*)?((?:[#.][\w-]+)*)$/.exec(selector);
  if (!m || !selector) return null;
  const parts = m[2].match(/[#.][\w-]+/g) ?? [];
  const id = parts.find((p) => p[0] === "#")?.slice(1) ?? null;
  const classes = parts.filter((p) => p[0] === ".").map((p) => p.slice(1));
  const tag = m[1] && m[1] !== "*" ? m[1].toLowerCase() : null;
  return { tag, id, classes, weight: (id ? 10000 : 0) + classes.length * 100 + (tag ? 1 : 0) };
}

// Only rules whose selector is one compound (tag, #id, .class and mixes) are
// used; descendant, child and pseudo selectors are skipped, as are at-rules.
function parseCss(css, rules) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open === -1) break;
    const prelude = text.slice(i, open).replace(/^(?:\s*@[^;{]*;)+/, "").trim();
    let depth = 1;
    let j = open + 1;
    for (; j < text.length && depth > 0; j++) {
      if (text[j] === "{") depth++;
      else if (text[j] === "}") depth--;
    }
    i = j;
    if (prelude.startsWith("@")) continue;
    const decls = parseInlineStyle(text.slice(open + 1, j - 1));
    for (const selector of prelude.split(",")) {
      const compound = parseCompound(selector.trim());
      if (compound) rules.push({ ...compound, decls, order: rules.length });
    }
  }
}

function expandInset(style) {
  if (style.inset == null) return style;
  const v = style.inset.trim().split(/\s+/);
  const sides = { top: v[0], right: v[1] ?? v[0], bottom: v[2] ?? v[0], left: v[3] ?? v[1] ?? v[0] };
  for (const [side, value] of Object.entries(sides)) style[side] ??= value;
  return style;
}

function computedStyle(el, file) {
  if (el.computed) return el.computed;
  const classes = new Set((el.attrs.class ?? "").split(/\s+/).filter(Boolean));
  const matched = file.rules
    .filter((r) => (!r.tag || r.tag === el.tag) && (!r.id || r.id === el.attrs.id) && r.classes.every((c) => classes.has(c)))
    .sort((a, b) => a.weight - b.weight || a.order - b.order);
  const style = {};
  for (const r of matched) Object.assign(style, r.decls);
  Object.assign(style, parseInlineStyle(el.attrs.style));
  el.computed = expandInset(style);
  return el.computed;
}

function fontPx(el, file, canvas) {
  if (!el || el.type !== "el") return 16;
  if (el.fontPx != null) return el.fontPx;
  const parentPx = fontPx(el.parent, file, canvas);
  const raw = computedStyle(el, file)["font-size"];
  let px = parentPx;
  if (raw != null) {
    const r = cssLength(raw, { percentOf: parentPx, emPx: parentPx, canvasW: canvas.width, canvasH: canvas.height });
    if (r.px > 0) px = r.px;
  }
  el.fontPx = px;
  return px;
}

// Nearest value of an inherited property, from the element outwards.
function inherited(el, file, prop) {
  for (let n = el; n && n.type === "el"; n = n.parent) {
    const value = computedStyle(n, file)[prop];
    if (value != null && value !== "inherit") return value;
  }
  return null;
}

// ---------- reading the project ----------

function loadFile(path, project) {
  if (project.files.has(path)) return project.files.get(path);
  const source = readFileSync(path, "utf8");
  const doc = parseHtml(source);
  const rules = path === project.indexPath ? [] : [...project.files.get(project.indexPath).rules];
  for (const el of descendants(doc)) if (el.tag === "style") parseCss(el.children[0]?.value ?? "", rules);
  const file = { path, source, doc, rules, hidden: [] };
  project.files.set(path, file);
  return file;
}

const compositionRoot = (doc) => {
  for (const el of descendants(doc)) if (el.attrs["data-composition-id"] != null) return el;
  return null;
};

const isTimed = (el) => el.attrs["data-start"] != null && el.attrs["data-duration"] != null;

function hasTimedDescendant(el) {
  for (const d of descendants(el)) if (isTimed(d)) return true;
  return false;
}

function resolveMedia(src, file, project) {
  if (!src) return { error: "has no src" };
  if (/^(https?:)?\/\//i.test(src) || src.startsWith("data:")) return { error: `uses remote media (${src.slice(0, 60)}); download it into the project first` };
  const clean = decodeURI(src.replace(/^file:\/\//, "").split(/[?#]/)[0]);
  const candidates = isAbsolute(clean) ? [clean] : [resolve(project.root, clean), resolve(dirname(file.path), clean)];
  const found = candidates.find((p) => existsSync(p) && statSync(p).isFile());
  return found ? { path: found } : { error: `media not found: ${src}` };
}

// The chain of single-child wrappers down to the element that holds the text,
// or null when the clip is more than one run of text.
function captionChain(el) {
  for (const d of descendants(el)) if (VISUAL_TAGS.has(d.tag)) return null;
  const chain = [el];
  let cur = el;
  for (;;) {
    const blocks = elementChildren(cur).filter((c) => !INLINE_TAGS.has(c.tag));
    if (blocks.length === 0) break;
    const ownText = cur.children.some((c) => (c.type === "text" && c.value.trim()) || (c.type === "el" && INLINE_TAGS.has(c.tag) && c.tag !== "br"));
    if (blocks.length > 1 || ownText) return null;
    cur = blocks[0];
    chain.push(cur);
  }
  return chain;
}

function textStyle(chain, file, canvas) {
  const container = chain[chain.length - 1];
  const inner = [...chain].reverse();
  const style = { position: "absolute" };
  const sides = ["left", "right", "top", "bottom"];
  const positioned = inner.find((n) => sides.some((s) => computedStyle(n, file)[s] != null));
  if (positioned) {
    const cs = computedStyle(positioned, file);
    for (const prop of [...sides, "width", "height", "transform"]) if (cs[prop] != null) style[prop] = cs[prop];
    if (/flex/.test(cs.display ?? "") && cs["justify-content"] === "center") style["text-align"] = "center";
  }
  style["font-size"] = `${round(fontPx(container, file, canvas), 2)}px`;
  for (const prop of ["color", "font-weight", "font-style", "text-shadow", "-webkit-text-stroke", "text-decoration"]) {
    const value = inherited(container, file, prop);
    if (value != null) style[prop] = value;
  }
  style["text-align"] ??= inherited(container, file, "text-align") ?? undefined;
  const boxed = inner.find((n) => {
    const cs = computedStyle(n, file);
    return cs["background-color"] != null || cs.background != null;
  });
  if (boxed) {
    const cs = computedStyle(boxed, file);
    for (const prop of ["background-color", "background", "border-radius", "padding", "padding-top", "padding-bottom"]) if (cs[prop] != null) style[prop] = cs[prop];
  }
  return Object.entries(style)
    .filter(([, v]) => v != null)
    .map(([k, v]) => `${k}:${v}`)
    .join(";");
}

function readProject(input) {
  let indexPath = resolve(input);
  if (!existsSync(indexPath)) throw new Error(`${input} not found`);
  if (statSync(indexPath).isDirectory()) indexPath = join(indexPath, "index.html");
  if (!existsSync(indexPath)) throw new Error(`${show(indexPath)} not found`);
  const project = { indexPath, root: dirname(indexPath), files: new Map(), clips: [], hosts: 0, problems: [], warnings: [] };
  const index = loadFile(indexPath, project);
  const root = compositionRoot(index.doc);
  if (!root) throw new Error(`${show(indexPath)} has no element with data-composition-id`);
  project.canvas = { width: Number(root.attrs["data-width"]), height: Number(root.attrs["data-height"]) };
  if (!(project.canvas.width > 0) || !(project.canvas.height > 0)) throw new Error(`${show(indexPath)}: the root composition needs data-width and data-height`);
  project.fps = Number(root.attrs["data-fps"]) || null;
  project.rootDuration = Number(root.attrs["data-duration"]) || null;
  project.title = [...descendants(index.doc)].find((el) => el.tag === "title")?.children[0]?.value?.trim() ?? null;

  const visit = (node, file, offset, windowEnd, path) => {
    for (const el of elementChildren(node)) {
      if (el === node) continue;
      if (!isTimed(el)) {
        if (el.attrs["data-start"] != null && (["video", "audio", "img"].includes(el.tag) || el.attrs["data-composition-src"] != null)) {
          project.problems.push(`${label(el, file)} has data-start but no data-duration; give it a duration`);
        } else visit(el, file, offset, windowEnd, path);
        continue;
      }
      takeTimed(el, file, offset, windowEnd, path);
    }
  };
  const label = (el, file) => `${el.attrs.id ? `#${el.attrs.id}` : `<${el.tag}>`} (${show(file.path)})`;
  const takeTimed = (el, file, offset, windowEnd, path) => {
    const a = el.attrs;
    const start = Number(a["data-start"]);
    const duration = Number(a["data-duration"]);
    const name = label(el, file);
    if (!Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0) {
      project.problems.push(`${name}: data-start "${a["data-start"]}" / data-duration "${a["data-duration"]}" are not plain seconds`);
      return;
    }
    const abs = offset + start;
    if (abs >= windowEnd - EPS) {
      project.warnings.push(`${name} starts after its composition ends; left out`);
      return;
    }
    const end = Math.min(abs + duration, windowEnd);
    if (end < abs + duration - EPS) project.warnings.push(`${name} runs past the end of its composition; cut to ${clock(end - abs)}`);
    const track = Number(a["data-track-index"] ?? 0) || 0;
    const here = [...path, track];

    if (a["data-composition-src"] != null) {
      const subPath = resolve(project.root, a["data-composition-src"]);
      if (!existsSync(subPath)) {
        project.problems.push(`${name}: sub-composition ${a["data-composition-src"]} not found`);
        return;
      }
      if (project.loading.has(subPath)) {
        project.problems.push(`${name}: ${a["data-composition-src"]} includes itself`);
        return;
      }
      const sub = loadFile(subPath, project);
      const subRoot = compositionRoot(sub.doc);
      if (!subRoot) {
        project.problems.push(`${show(subPath)} has no element with data-composition-id`);
        return;
      }
      project.hosts++;
      project.loading.add(subPath);
      visit(subRoot, sub, abs, end, here);
      project.loading.delete(subPath);
      return;
    }
    if (a["data-composition-id"] != null && hasTimedDescendant(el)) {
      project.hosts++;
      visit(el, file, abs, end, here);
      return;
    }

    const clip = { id: a.id ?? null, name, start: round(abs), duration: round(end - abs), path: here, file, el };
    const forced = a["data-draft"];
    if (forced === "skip") {
      project.warnings.push(`${name} is marked data-draft="skip"; left out`);
      return;
    }
    if (el.tag === "video" || el.tag === "audio" || el.tag === "img") {
      const src = a.src ?? [...descendants(el)].find((d) => d.tag === "source" && d.attrs.src)?.attrs.src;
      const media = resolveMedia(src, file, project);
      if (media.error) {
        project.problems.push(`${name} ${media.error}`);
        return;
      }
      clip.kind = el.tag === "img" ? "image" : el.tag;
      clip.source = media.path;
      clip.mediaStart = Number(a["data-media-start"]) || 0;
      const volume = a["data-volume"] != null ? Number(a["data-volume"]) : 1;
      const silent = el.tag === "video" && (a.muted != null || a["data-has-audio"] !== "true");
      clip.volume = el.tag === "img" || silent ? 0 : Number.isFinite(volume) ? volume : 1;
      const rate = Number(a["data-playback-rate"] ?? 1);
      if (rate !== 1) project.warnings.push(`${name}: data-playback-rate ${a["data-playback-rate"]} is not converted; the clip plays at normal speed`);
      if (a["data-fade-in"] != null || a["data-fade-out"] != null) project.fades++;
      if (a["data-automation"] != null) project.warnings.push(`${name}: volume automation is not converted`);
      project.clips.push(clip);
      return;
    }
    const chain = forced === "graphic" ? null : captionChain(el);
    const text = chain ? displayText(chain[chain.length - 1]) : "";
    if (chain && text) {
      clip.kind = "text";
      clip.text = text;
      clip.style = textStyle(chain, file, project.canvas);
      file.hidden.push(el);
    } else {
      clip.kind = "graphic";
      clip.summary = displayText(el).replace(/\s+/g, " ").slice(0, 40);
    }
    project.clips.push(clip);
  };
  project.loading = new Set([indexPath]);
  project.fades = 0;
  visit(root, index, 0, project.rootDuration ?? Infinity, []);
  if (project.fades) project.warnings.push(`${project.fades} clip(s) have data-fade-in/out; fades are not converted`);
  project.clips.sort((x, y) => comparePath(x.path, y.path) || x.start - y.start);
  return project;
}

function comparePath(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

// ---------- planning ----------

const overlaps = (a, b) => a.start < b.start + b.duration - EPS && b.start < a.start + a.duration - EPS;

// One kind per track and no overlaps inside a track. Pictures stack by
// overlap: a clip goes above every picture it overlaps, so sequential footage
// from different compositions shares the main track. Text keeps each source
// layer (captions, badges) on tracks of its own.
function assignTracks(clips) {
  const stack = (group, firstLane) => {
    let top = firstLane - 1;
    const placed = [];
    for (const clip of group) {
      const below = placed.filter((p) => overlaps(p, clip)).map((p) => p.lane);
      clip.lane = below.length ? Math.max(...below) + 1 : firstLane;
      placed.push(clip);
      top = Math.max(top, clip.lane);
    }
    return top + 1;
  };
  const pictures = clips.filter((c) => ["video", "image", "graphic"].includes(c.kind));
  const texts = clips.filter((c) => c.kind === "text");
  const audios = clips.filter((c) => c.kind === "audio");
  let next = stack(pictures, 0);
  const layers = new Map();
  for (const t of texts) layers.set(t.path.join("."), [...(layers.get(t.path.join(".")) ?? []), t]);
  for (const layer of layers.values()) next = stack(layer, next);
  stack(audios, next);
  for (const clip of clips) clip.track = clip.lane;
  clips.sort((a, b) => a.track - b.track || a.start - b.start);
}

function uniqueName(wanted, taken) {
  const ext = extname(wanted);
  const stem = basename(wanted, ext);
  let name = wanted;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem}-${n}${ext}`;
  taken.add(name.toLowerCase());
  return name;
}

function plan(project, opts) {
  const problems = [...project.problems];
  const warnings = [...project.warnings];
  let clips = project.clips;
  const graphics = clips.filter((c) => c.kind === "graphic");
  const texts = clips.filter((c) => c.kind === "text");

  if (graphics.length && opts.skipGraphics) {
    warnings.push(`${graphics.length} graphic(s) left out (--skip-graphics): ${graphics.map((g) => `${g.name} ${clock(g.start)}–${clock(g.start + g.duration)}`).join("; ")}`);
    clips = clips.filter((c) => c.kind !== "graphic");
  } else if (graphics.length && !opts.render) {
    problems.push(
      `${graphics.length} clip(s) have no editable equivalent (images, shapes or several text blocks) and must be cut from a render:\n` +
        graphics.map((g) => `    ${g.name}  ${clock(g.start)}–${clock(g.start + g.duration)}${g.summary ? `  "${g.summary}"` : ""}`).join("\n") +
        "\n  Pass --render auto (renders the project without the editable text), --render <finished.mp4>, or --skip-graphics.",
    );
  } else if (graphics.length && opts.render !== "auto") {
    const baked = texts.filter((t) => graphics.some((g) => overlaps(g, t)));
    if (baked.length) {
      const message = `${baked.length} text clip(s) play during a graphic, so a finished render shows them twice (burnt in and editable): ${baked
        .slice(0, 6)
        .map((t) => `${t.name} ${clock(t.start)}`)
        .join("; ")}${baked.length > 6 ? " …" : ""}`;
      if (opts.allowBakedText) warnings.push(message);
      else problems.push(`${message}\n  Use --render auto, or accept it with --allow-baked-text.`);
    }
  }
  if (opts.render === "auto" && graphics.length && project.files.size === 1 && !existsSync(join(project.root, "hyperframes.json"))) {
    warnings.push(`${show(project.root)} has no hyperframes.json; --render auto renders it as a HyperFrames project anyway`);
  }

  assignTracks(clips);
  const taken = new Set();
  const bySource = new Map();
  let gfx = 0;
  for (const clip of clips) {
    if (clip.kind === "text") continue;
    if (clip.kind === "graphic") {
      clip.resource = uniqueName(`gfx_${String(++gfx).padStart(2, "0")}_${(clip.id ?? "clip").replace(/[^\w-]+/g, "_")}.mp4`, taken);
      continue;
    }
    if (!bySource.has(clip.source)) bySource.set(clip.source, uniqueName(basename(clip.source), taken));
    clip.resource = bySource.get(clip.source);
  }
  for (const clip of clips) {
    if (clip.kind !== "video" && clip.kind !== "audio") continue;
    const info = probe(clip.source);
    if (info.duration != null && clip.mediaStart + clip.duration > info.duration + 0.05) {
      problems.push(`${clip.name}: plays ${clock(clip.mediaStart)}–${clock(clip.mediaStart + clip.duration)} of ${basename(clip.source)}, which is only ${clock(info.duration)} long`);
    }
  }
  const duration = round(Math.max(project.rootDuration ?? 0, ...clips.map((c) => c.start + c.duration)));
  if (clips.length === 0) problems.push("the project has no timed clips to export");
  return { clips, problems, warnings, duration, copies: bySource };
}

// ---------- media ----------

function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", env: SUBPROCESS_ENV, maxBuffer: 64 * 1024 * 1024, ...options });
  if (r.error) throw new Error(`${cmd} could not start: ${r.error.message}`);
  return r;
}

const probeCache = new Map();
function probe(path) {
  if (probeCache.has(path)) return probeCache.get(path);
  const r = run("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path]);
  if (r.status !== 0) throw new Error(`ffprobe failed on ${show(path)}: ${(r.stderr || "").trim().slice(0, 200)}`);
  const j = JSON.parse(r.stdout);
  const video = (j.streams ?? []).find((s) => s.codec_type === "video");
  const audio = (j.streams ?? []).find((s) => s.codec_type === "audio");
  const rotation = Math.abs(Number((video?.side_data_list ?? []).find((d) => d.rotation != null)?.rotation ?? 0));
  const swap = rotation === 90 || rotation === 270;
  const info = {
    duration: Number.parseFloat(j.format?.duration) || Number.parseFloat(video?.duration) || Number.parseFloat(audio?.duration) || null,
    width: video ? (swap ? video.height : video.width) : null,
    height: video ? (swap ? video.width : video.height) : null,
    hasAudio: Boolean(audio),
  };
  probeCache.set(path, info);
  return info;
}

function copyMedia(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  if (statSync(to).size !== statSync(from).size) throw new Error(`copy of ${show(from)} is incomplete`);
}

function cutSlice(render, clip, to) {
  const r = run("ffmpeg", [
    "-v", "error", "-nostdin", "-ss", String(clip.start), "-t", String(clip.duration), "-i", render,
    "-an", "-c:v", "libx264", "-preset", "fast", "-crf", "14", "-pix_fmt", "yuv420p", "-movflags", "+faststart", to,
  ]);
  if (r.status !== 0) throw new Error(`ffmpeg could not cut ${clock(clip.start)}–${clock(clip.start + clip.duration)} from ${show(render)}: ${(r.stderr || "").trim().slice(-300)}`);
}

// A copy of the project in which the editable text clips are hidden, sharing
// every other file through symlinks.
function hiddenTextCopy(project, to) {
  const patched = new Map();
  for (const file of project.files.values()) {
    let source = file.source;
    const edits = file.hidden.map((el) => ({ at: el.openEnd - 1, text: ` ${HIDE_ATTR}=""` }));
    const all = [...descendants(file.doc)];
    const template = all.find((el) => el.tag === "template");
    const head = all.find((el) => el.tag === "head");
    const body = all.find((el) => el.tag === "body");
    const cssAt = template?.openEnd ?? head?.openEnd ?? body?.openEnd ?? 0;
    edits.push({ at: cssAt, text: HIDE_CSS });
    for (const e of edits.sort((x, y) => y.at - x.at)) source = source.slice(0, e.at) + e.text + source.slice(e.at);
    patched.set(file.path, source);
  }
  const mirror = (from, dest) => {
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (from === project.root && ["renders", ".hyperframes", "node_modules", ".git"].includes(entry.name)) continue;
      const src = join(from, entry.name);
      const dst = join(dest, entry.name);
      if (patched.has(src)) writeFileSync(dst, patched.get(src));
      else if (entry.isDirectory() && [...patched.keys()].some((p) => p.startsWith(`${src}/`))) mirror(src, dst);
      else symlinkSync(src, dst);
    }
  };
  mirror(project.root, to);
}

function renderWithoutText(project, work, fps) {
  const launcher = resolve(import.meta.dir, "../../hyperframes/scripts/plugin-cli.mjs");
  if (!existsSync(launcher)) throw new Error(`--render auto needs the HyperFrames launcher at ${show(launcher)}; render the project yourself and pass --render <file.mp4>`);
  const copy = join(work, basename(project.root));
  hiddenTextCopy(project, copy);
  const out = join(work, "render-without-text.mp4");
  console.error(`Rendering ${show(project.root)} without its editable text (this takes a while) …`);
  const args = [launcher, "render", copy, "--output", out, "--quality", "looks", ...(fps ? ["--fps", String(fps)] : [])];
  const r = spawnSync("node", args, { stdio: ["ignore", 2, 2], env: SUBPROCESS_ENV });
  if (r.status !== 0 || !existsSync(out)) throw new Error(`the HyperFrames render failed (exit ${r.status}); fix it, or render the project yourself and pass --render <file.mp4>`);
  return out;
}

// ---------- writing ----------

function flatHtml(project, p, resources, fps) {
  const lines = [];
  const attrs = (c, track) => `id="${escapeHtml(c.flatId)}" class="clip" data-start="${c.start}" data-duration="${c.duration}" data-track-index="${track}"`;
  for (const c of p.clips) {
    const src = c.resource ? escapeHtml(join(resources, c.resource)) : null;
    if (c.kind === "text") lines.push(`  <div ${attrs(c, c.track)} style="${escapeHtml(c.style)}">${escapeHtml(c.text).replace(/\n/g, "<br />")}</div>`);
    else if (c.kind === "audio") lines.push(`  <audio ${attrs(c, c.track)} src="${src}"></audio>`);
    else if (c.kind === "image") lines.push(`  <img ${attrs(c, c.track)} src="${src}" />`);
    else lines.push(`  <video ${attrs(c, c.track)} src="${src}" playsinline></video>`);
  }
  return `<!doctype html>
<html>
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(project.title ?? basename(project.root))}</title>
</head>
<body>
<!-- Flat timeline written by export-draft.js from ${escapeHtml(show(project.indexPath))}. Input for hf2capcut; not a HyperFrames composition. -->
<div id="root" data-composition-id="main" data-start="0" data-duration="${p.duration}" data-fps="${fps}" data-width="${project.canvas.width}" data-height="${project.canvas.height}">
${lines.join("\n")}
</div>
</body>
</html>
`;
}

const micros = (s) => Math.round(s * MICROS);

// Sets what the converter leaves out: the trim into the source, the volume,
// and each material's real size, length and sound.
function patchMedia(draft, p, resources) {
  const problems = [];
  const materials = new Map([...(draft.materials?.videos ?? []), ...(draft.materials?.audios ?? [])].map((m) => [m.id, m]));
  const pending = p.clips.filter((c) => c.kind !== "text");
  for (const track of draft.tracks ?? []) {
    if (track.type === "text") continue;
    for (const seg of track.segments ?? []) {
      const mat = materials.get(seg.material_id);
      const i = pending.findIndex((c) => mat?.path === join(resources, c.resource) && Math.abs(micros(c.start) - seg.target_timerange.start) <= 1);
      if (i === -1) {
        problems.push(`draft segment at ${clock(seg.target_timerange.start / MICROS)} (${mat?.path ?? "no material"}) matches no timeline clip`);
        continue;
      }
      const clip = pending.splice(i, 1)[0];
      const info = probe(mat.path);
      const start = clip.kind === "graphic" || clip.kind === "image" ? 0 : micros(clip.mediaStart);
      seg.source_timerange = { start, duration: seg.target_timerange.duration };
      seg.volume = clip.kind === "graphic" ? 0 : clip.volume;
      if (clip.kind !== "image" && info.duration) mat.duration = micros(info.duration);
      if (info.width && info.height) {
        mat.width = info.width;
        mat.height = info.height;
      }
      if (clip.kind === "video" || clip.kind === "graphic") mat.has_audio = info.hasAudio;
      if (clip.kind !== "image" && info.duration != null && (start + seg.target_timerange.duration) / MICROS > info.duration + 0.05) {
        problems.push(`${clip.name}: plays ${clock(clip.mediaStart)}–${clock(clip.mediaStart + clip.duration)} of ${basename(mat.path)}, which is only ${clock(info.duration)} long`);
      }
    }
  }
  for (const clip of pending) problems.push(`${clip.name} at ${clock(clip.start)} is missing from the draft`);
  return problems;
}

function verify(out, project, p, target, fps) {
  const problems = [];
  const warnings = [];
  const resources = join(out, "Resources");
  let draft;
  let meta;
  try {
    draft = JSON.parse(readFileSync(join(out, "draft_content.json"), "utf8"));
    meta = JSON.parse(readFileSync(join(out, "draft_meta_info.json"), "utf8"));
  } catch (err) {
    return { problems: [`the draft's JSON does not parse: ${err.message}`], warnings, counts: null };
  }
  if (draft.canvas_config?.width !== project.canvas.width || draft.canvas_config?.height !== project.canvas.height) {
    problems.push(`canvas is ${draft.canvas_config?.width}x${draft.canvas_config?.height}, expected ${project.canvas.width}x${project.canvas.height}`);
  }
  if (draft.fps !== fps) problems.push(`fps is ${draft.fps}, expected ${fps}`);
  if (draft.platform?.app_source !== target) problems.push(`target is ${draft.platform?.app_source}, expected ${target}`);
  if (meta.draft_id !== draft.id) problems.push("draft_meta_info.json has a different draft id");

  const want = { video: p.clips.filter((c) => ["video", "image", "graphic"].includes(c.kind)), text: p.clips.filter((c) => c.kind === "text"), audio: p.clips.filter((c) => c.kind === "audio") };
  const counts = { video: 0, text: 0, audio: 0 };
  const videoMats = new Map((draft.materials?.videos ?? []).map((m) => [m.id, m]));
  const audioMats = new Map((draft.materials?.audios ?? []).map((m) => [m.id, m]));
  const textMats = new Map((draft.materials?.texts ?? []).map((m) => [m.id, m]));
  let end = 0;
  for (const track of draft.tracks ?? []) {
    if (!(track.type in counts)) {
      problems.push(`unexpected track type ${track.type}`);
      continue;
    }
    const segments = track.segments ?? [];
    counts[track.type] += segments.length;
    const sorted = [...segments].sort((a, b) => a.target_timerange.start - b.target_timerange.start);
    sorted.forEach((seg, i) => {
      const { start, duration } = seg.target_timerange;
      end = Math.max(end, start + duration);
      if (i > 0 && start < sorted[i - 1].target_timerange.start + sorted[i - 1].target_timerange.duration - 1) problems.push(`two ${track.type} segments overlap at ${clock(start / MICROS)} in one track`);
      const clip = want[track.type].find((c) => !c.verified && Math.abs(micros(c.start) - start) <= 1 && Math.abs(micros(c.duration) - duration) <= 1);
      if (!clip) {
        problems.push(`${track.type} segment at ${clock(start / MICROS)} for ${clock(duration / MICROS)} matches no timeline clip`);
        return;
      }
      clip.verified = true;
      if (track.type === "text") {
        const mat = textMats.get(seg.material_id);
        let content = null;
        try {
          content = JSON.parse(mat?.content ?? "");
        } catch {}
        const size = content?.styles?.[0]?.size;
        if (content?.text !== clip.text) problems.push(`${clip.name}: draft text ${JSON.stringify(content?.text)} differs from ${JSON.stringify(clip.text)}`);
        if (!(size >= 3 && size <= 40) || mat.font_size !== size) problems.push(`${clip.name}: text size ${size} is not in the editor's units (3–40)`);
        const t = seg.clip?.transform;
        if (!t || Math.abs(t.x) > 1 || Math.abs(t.y) > 1) problems.push(`${clip.name}: text position ${JSON.stringify(t)} is off the canvas`);
        return;
      }
      const mat = (track.type === "audio" ? audioMats : videoMats).get(seg.material_id);
      if (!mat?.path || !isAbsolute(mat.path) || !existsSync(mat.path)) problems.push(`${clip.name}: media path ${mat?.path} does not exist`);
      else if (dirname(mat.path) !== resources) problems.push(`${clip.name}: media ${mat.path} is outside ${show(resources)}`);
      if (seg.source_timerange?.start !== micros(clip.kind === "video" || clip.kind === "audio" ? clip.mediaStart : 0)) problems.push(`${clip.name}: the trim into the source was not written`);
    });
  }
  for (const kind of Object.keys(want)) {
    if (counts[kind] !== want[kind].length) problems.push(`${counts[kind]} ${kind} segment(s) in the draft, ${want[kind].length} in the timeline`);
    for (const clip of want[kind]) if (!clip.verified) problems.push(`${clip.name} at ${clock(clip.start)} is not in the draft`);
  }
  const lastClip = Math.max(...p.clips.map((c) => micros(c.start + c.duration)));
  if (Math.abs(draft.duration - lastClip) > 1 || Math.abs(end - lastClip) > 1) problems.push(`draft lasts ${clock(draft.duration / MICROS)}, the timeline's last clip ends at ${clock(lastClip / MICROS)}`);
  if (project.rootDuration && Math.abs(project.rootDuration - lastClip / MICROS) > 0.05) warnings.push(`the composition says ${clock(project.rootDuration)} but the last exported clip ends at ${clock(lastClip / MICROS)}`);
  for (const clip of want.video) {
    if (clip.kind === "graphic") continue;
    const info = probe(join(resources, clip.resource));
    if (info.width && info.height && Math.abs(info.width / info.height - project.canvas.width / project.canvas.height) > 0.01) {
      warnings.push(`${clip.name}: ${basename(clip.resource)} is ${info.width}x${info.height}, not the canvas shape; the editor fits it inside the frame, so scale or crop it there`);
    }
  }
  return { problems, warnings, counts };
}

// ---------- main ----------

function printPlan(project, p, opts, target, fps, out) {
  const kinds = {};
  for (const c of p.clips) kinds[c.kind] = (kinds[c.kind] ?? 0) + 1;
  console.log(`Project   ${show(project.indexPath)}  ${project.canvas.width}x${project.canvas.height}, ${fps} fps, ${clock(p.duration)}`);
  console.log(`          ${project.files.size} HTML file(s), ${project.hosts} sub-composition(s) flattened`);
  console.log(`Draft     ${show(out)}  (${target === "lv" ? "剪映 / JianYing" : "CapCut International"})`);
  console.log(`Clips     ${Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(", ") || "none"}; ${new Set(p.clips.map((c) => c.track)).size} track(s)`);
  for (const c of p.clips) {
    const what = c.kind === "text" ? JSON.stringify(c.text.length > 30 ? `${c.text.slice(0, 30)}…` : c.text) : c.kind === "graphic" ? `cut from the render -> ${c.resource}` : `${show(c.source)}${c.mediaStart ? ` from ${clock(c.mediaStart)}` : ""}${c.kind !== "image" ? `, volume ${c.volume}` : ""}`;
    console.log(`  track ${c.track}  ${clock(c.start).padStart(9)} +${clock(c.duration).padEnd(8)} ${c.kind.padEnd(7)} ${what}`);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const project = readProject(opts.positional[0]);
  const target = opts.capcut ?? installedEditor();
  const fps = opts.fps ?? project.fps ?? 30;
  const isProject = basename(project.indexPath) === "index.html";
  const name = isProject ? basename(project.root).replace(/-project$/, "") : basename(project.indexPath, extname(project.indexPath)).replace(/-timeline$/, "").replace(/-(jianying|capcut)$/, "");
  const out = resolve(opts.out ?? join("output", `${name}-${target === "lv" ? "jianying" : "capcut"}`));
  const p = plan(project, opts);
  let render = null;
  if (opts.render && opts.render !== "auto" && p.clips.some((c) => c.kind === "graphic")) {
    render = resolve(opts.render);
    if (!existsSync(render)) p.problems.push(`--render ${opts.render} not found`);
    else {
      const info = probe(render);
      if (info.duration == null || Math.abs(info.duration - p.duration) > 0.5) p.problems.push(`${show(render)} lasts ${clock(info.duration ?? 0)} but the timeline lasts ${clock(p.duration)}; it is not a render of this project`);
      if (info.width !== project.canvas.width || info.height !== project.canvas.height) p.warnings.push(`${show(render)} is ${info.width}x${info.height}, the canvas is ${project.canvas.width}x${project.canvas.height}`);
    }
  }
  if (existsSync(out)) p.problems.push(`${show(out)} already exists; a draft the editor has opened cannot be patched, so pass a new --out`);
  if (isProject && (out === project.root || out.startsWith(`${project.root}/`))) p.problems.push("--out must be outside the project folder");

  const plainClip = ({ file, el, verified, lane, flatId, ...c }) => ({ ...c, file: file.path });
  if (opts.json) console.log(JSON.stringify({ project: project.indexPath, out, target, fps, canvas: project.canvas, duration: p.duration, clips: p.clips.map(plainClip), warnings: p.warnings, problems: p.problems }, null, 2));
  else printPlan(project, p, opts, target, fps, out);
  for (const w of p.warnings) console.error(`warning: ${w}`);
  if (p.problems.length) {
    for (const msg of p.problems) console.error(`problem: ${msg}`);
    throw new Error(`${p.problems.length} problem(s); nothing was written`);
  }
  if (opts.dryRun) {
    if (!opts.json) console.log("Dry run: nothing was written.");
    return;
  }

  const resources = join(out, "Resources");
  const work = mkdtempSync(join(tmpdir(), "hf-export-"));
  let done = false;
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out);
  try {
    mkdirSync(resources);
    for (const [source, resource] of p.copies) copyMedia(source, join(resources, resource));
    const graphics = p.clips.filter((c) => c.kind === "graphic");
    if (graphics.length) {
      render ??= renderWithoutText(project, work, opts.fps ?? project.fps);
      const info = probe(render);
      if (info.duration == null || info.duration < p.duration - 0.5) throw new Error(`the render lasts ${clock(info.duration ?? 0)}, the timeline ${clock(p.duration)}`);
      for (const g of graphics) cutSlice(render, g, join(resources, g.resource));
    }
    const used = new Set();
    for (const c of p.clips) {
      const prefix = { text: "t", audio: "a", image: "p", video: "v", graphic: "g" }[c.kind];
      let id = `${prefix}_${(c.id ?? "clip").replace(/[^\w-]+/g, "_")}`;
      for (let n = 2; used.has(id); n++) id = `${prefix}_${(c.id ?? "clip").replace(/[^\w-]+/g, "_")}_${n}`;
      used.add(id);
      c.flatId = id;
    }
    const exportDir = join(out, "hf-export");
    mkdirSync(exportDir);
    const flatPath = join(exportDir, "timeline.html");
    writeFileSync(flatPath, flatHtml(project, p, resources, fps));

    const conv = run("bunx", [CONVERTER, "convert", flatPath, "-o", out, "--capcut", target, "--fps", String(fps), "--name", basename(out)]);
    if (conv.status !== 0) throw new Error(`hf2capcut convert failed (exit ${conv.status}): ${(conv.stderr || conv.stdout || "").trim().slice(-400)}`);

    const contentPath = join(out, "draft_content.json");
    const draft = JSON.parse(readFileSync(contentPath, "utf8"));
    const problems = patchMedia(draft, p, resources);
    writeFileSync(contentPath, JSON.stringify(draft, null, 2));
    const warnings = [];
    if (p.clips.some((c) => c.kind === "text")) {
      const fixed = fixDraftTextStyles(flatPath, out, { fontScale: opts.fontScale });
      problems.push(...fixed.problems);
      warnings.push(...fixed.warnings);
    }
    const checked = verify(out, project, p, target, fps);
    problems.push(...checked.problems);
    warnings.push(...checked.warnings);
    writeFileSync(
      join(exportDir, "report.json"),
      `${JSON.stringify({ createdAt: new Date().toISOString(), project: project.indexPath, target, fps, canvas: project.canvas, duration: p.duration, render: opts.render ?? null, counts: checked.counts, clips: p.clips.map(plainClip), warnings: [...p.warnings, ...warnings], problems }, null, 2)}\n`,
    );
    for (const w of warnings) console.error(`warning: ${w}`);
    if (problems.length) {
      for (const msg of problems) console.error(`problem: ${msg}`);
      throw new Error(`${problems.length} problem(s) in the draft; it was removed (--keep-work keeps it for inspection)`);
    }
    done = true;
    console.log(`\nDraft written and verified: ${show(out)}`);
    console.log(`  ${checked.counts.video} video/photo, ${checked.counts.text} text, ${checked.counts.audio} audio segment(s); media in ${show(resources)}`);
    console.log(`  timeline and report: ${show(exportDir)}`);
    console.log("Not checked here: how the text looks in the editor. Open the draft and look at one caption before reporting it done.");
  } finally {
    if (opts.keepWork) console.error(`work folder kept: ${work}`);
    else rmSync(work, { recursive: true, force: true });
    // A failed draft must not sit where the editor lists it. This run created
    // the folder, so removing it touches nothing older.
    if (!done && !opts.keepWork) rmSync(out, { recursive: true, force: true });
    else if (!done) console.error(`failed draft kept for inspection: ${out}`);
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }
}
