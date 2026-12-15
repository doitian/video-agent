#!/usr/bin/env bun
// Post-processes an hf2capcut draft_content.json using the source HTML's inline
// CSS so JianYing Pro / CapCut text clips get proper subtitle size, lower-third
// (or CSS-specified) positioning, color, background pill, stroke, and shadow.
//
// Schema details follow pyJianYingDraft's TextSegment / ClipSettings mapping:
//   - size: JianYing units (not CSS px; ~8.0 is default 1080p subtitle size)
//   - clip.transform: half-canvas units, +x right, +y UP
//   - check_flag bitmask: 7 base | 8 stroke | 16 background | 32 shadow
//
// It reads inline `style` attributes only. export-draft.js writes those from the
// project's stylesheets; run this script by hand only on a flat timeline whose
// text clips already carry inline styles.
//
// Usage:
//   bun .agents/skills/hf2capcut/scripts/fix-text-styles.js <source.html> <draft-dir> [--font-scale <n>] [--force]
// Exit codes: 0 every text segment was patched; 1 a problem (unmatched or empty
// text segments, a unit it cannot read, nothing to patch, locked or encrypted
// draft); 2 usage.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { clipText, descendants, parseHtml, parseInlineStyle } from "./mini-html.js";

const MICROS_PER_SECOND = 1_000_000;
const FALLBACK_FONT_PX = 38;
const MEDIA_TAGS = new Set(["video", "audio", "img"]);

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error("usage: bun fix-text-styles.js <source.html> <draft-dir> [--font-scale <n>] [--force]");
  process.exit(2);
}

function parseArgs(argv) {
  const positional = [];
  let fontScale = 1.0;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--font-scale") {
      fontScale = Number(argv[++i]);
      if (!Number.isFinite(fontScale) || fontScale <= 0) usage(`invalid --font-scale: ${argv[i]}`);
    } else if (arg === "--force") force = true;
    else if (arg === "-h" || arg === "--help") usage();
    else if (arg.startsWith("--")) usage(`unknown option ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 2) usage("expected <source.html> and <draft-dir>");
  return { htmlPath: resolve(positional[0]), draftDir: resolve(positional[1]), fontScale, force };
}

// A CSS length in px. `percentOf` is what a percentage refers to and `emPx` the
// font size an em refers to; without them those units cannot be read.
// Returns { px } or { error }.
export function cssLength(value, { percentOf, emPx, canvasW, canvasH } = {}) {
  if (value == null) return { px: undefined };
  const text = String(value).trim().toLowerCase();
  const m = /^(-?\d*\.?\d+)([a-z%]*)$/.exec(text);
  if (!m) return { error: `cannot read "${value}"` };
  const n = Number(m[1]);
  switch (m[2]) {
    case "":
    case "px":
      return { px: n };
    case "pt":
      return { px: (n * 4) / 3 };
    case "rem":
      return { px: n * 16 };
    case "vw":
      return canvasW ? { px: (n * canvasW) / 100 } : { error: `"${value}" needs the canvas width` };
    case "vh":
      return canvasH ? { px: (n * canvasH) / 100 } : { error: `"${value}" needs the canvas height` };
    case "%":
      return percentOf != null ? { px: (n * percentOf) / 100 } : { error: `"${value}" is relative to an unknown size; give px` };
    case "em":
      return emPx != null ? { px: n * emPx } : { error: `"${value}" is relative to an unknown font size; give px` };
    default:
      return { error: `unit of "${value}" is not supported; give px` };
  }
}

// First plain number in a value such as "14px 36px" or "0 2px 6px".
function cssNumber(value) {
  if (value == null) return undefined;
  const m = String(value).match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : undefined;
}

const COLOR_TOKEN = /(#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\))/;

export function parseCssColor(value) {
  if (!value) return null;
  const s = value.trim().toLowerCase();
  if (s === "transparent" || s === "none") return null;

  let m = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (m) {
    let hex = m[1];
    if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1.0;
    return { rgb: [+(r / 255).toFixed(4), +(g / 255).toFixed(4), +(b / 255).toFixed(4)], hex: `#${hex.slice(0, 6)}`, alpha: +a.toFixed(3) };
  }

  m = s.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (m) {
    const r = Math.min(255, Math.max(0, Math.round(Number(m[1]))));
    const g = Math.min(255, Math.max(0, Math.round(Number(m[2]))));
    const b = Math.min(255, Math.max(0, Math.round(Number(m[3]))));
    const a = m[4] != null ? Math.min(1, Math.max(0, Number(m[4]))) : 1.0;
    const toHex = (n) => n.toString(16).padStart(2, "0");
    return { rgb: [+(r / 255).toFixed(4), +(g / 255).toFixed(4), +(b / 255).toFixed(4)], hex: `#${toHex(r)}${toHex(g)}${toHex(b)}`, alpha: +a.toFixed(3) };
  }
  return null;
}

// `background` may be a shorthand; take its first colour.
function backgroundColor(style) {
  const raw = style["background-color"] || style.background;
  if (!raw) return null;
  return parseCssColor(raw) ?? parseCssColor(raw.match(COLOR_TOKEN)?.[1]);
}

function parsePaddingVertical(style) {
  const pTop = cssNumber(style["padding-top"]);
  const pBot = cssNumber(style["padding-bottom"]);
  if (pTop != null || pBot != null) return (pTop || 0) + (pBot || 0);
  if (style.padding) {
    const parts = style.padding.trim().split(/\s+/).map(cssNumber).filter((n) => n != null);
    if (parts.length === 1) return parts[0] * 2;
    if (parts.length === 2 || parts.length === 3) return parts[0] + (parts[2] ?? parts[0]);
    if (parts.length >= 4) return parts[0] + parts[2];
  }
  return 0;
}

function parseStroke(style) {
  const raw = style["-webkit-text-stroke"] || style["text-stroke"];
  if (!raw) return null;
  const colorMatch = raw.match(COLOR_TOKEN);
  const color = colorMatch ? parseCssColor(colorMatch[1]) : parseCssColor(style["-webkit-text-stroke-color"]);
  const px = cssNumber(raw.replace(colorMatch?.[0] ?? "", "")) ?? cssNumber(style["-webkit-text-stroke-width"]);
  if (!color || !px || px <= 0) return null;
  const width = Math.min(0.16, Math.max(0.02, +(px * 0.03).toFixed(4)));
  return { content: { solid: { alpha: color.alpha, color: color.rgb } }, width };
}

function parseShadow(style) {
  const raw = style["text-shadow"];
  if (!raw || raw.trim().toLowerCase() === "none") return null;
  const colorMatch = raw.match(COLOR_TOKEN);
  const color = (colorMatch && parseCssColor(colorMatch[1])) || { rgb: [0, 0, 0], alpha: 0.6 };
  const nums = raw.replace(colorMatch?.[0] ?? "", "").trim().split(/\s+/).map(cssNumber).filter((n) => n != null);
  const dx = nums[0] ?? 0;
  const dy = nums[1] ?? 2;
  const blur = nums[2] ?? 6;
  const dist = Math.min(20, Math.max(1, Math.round(Math.hypot(dx, dy) || 2)));
  const angle = Math.round((Math.atan2(-dy, dx) * 180) / Math.PI);
  const diffuseUi = Math.min(100, Math.max(5, blur * 2.5));
  return {
    diffuse: +(diffuseUi / 100 / 6).toFixed(4),
    alpha: color.alpha,
    distance: dist,
    content: { solid: { color: color.rgb } },
    angle: Number.isFinite(angle) ? angle : -45,
  };
}

// Every timed element hf2capcut turns into a text clip: it has data-start,
// data-duration and data-track-index, is not the root composition, and holds no
// video, audio or image. Clips with no text are returned too (text ""), because
// the converter writes a segment for them.
export function extractTextClipsFromHtml(html) {
  const doc = parseHtml(html);
  const all = [...descendants(doc)];
  const root = all.find((el) => el.attrs["data-composition-id"] != null) ?? all.find((el) => el.attrs["data-width"] != null && el.attrs["data-height"] != null);
  const clips = [];
  for (const el of all) {
    if (el === root) continue;
    const a = el.attrs;
    if (a["data-start"] == null || a["data-duration"] == null || a["data-track-index"] == null) continue;
    if (MEDIA_TAGS.has(el.tag)) continue;
    let media = false;
    for (const d of descendants(el)) {
      if (MEDIA_TAGS.has(d.tag) || (d.tag === "source" && d.attrs.src != null)) media = true;
    }
    if (media) continue;
    clips.push({
      id: a.id ?? null,
      startMicros: Math.round(Number(a["data-start"]) * MICROS_PER_SECOND),
      durationMicros: Math.round(Number(a["data-duration"]) * MICROS_PER_SECOND),
      text: clipText(el),
      style: parseInlineStyle(a.style),
    });
  }
  return clips;
}

// Centre of the text box in half-canvas units. `notes` collects what could not
// be read.
function computeTransform(style, text, canvasW, canvasH, cssFontPx, notes) {
  const length = (prop, percentOf) => {
    const raw = style[prop];
    if (raw == null || raw === "auto") return undefined;
    const r = cssLength(raw, { percentOf, emPx: cssFontPx, canvasW, canvasH });
    if (r.error) {
      notes.push(`${prop}: ${r.error}; ignored`);
      return undefined;
    }
    return r.px;
  };
  const left = length("left", canvasW);
  const right = length("right", canvasW);
  const top = length("top", canvasH);
  const bottom = length("bottom", canvasH);
  const width = length("width", canvasW);
  const height = length("height", canvasH);
  // left:50% + translateX(-50%) (and the same vertically) centres the box on
  // that offset.
  const translate = /translate(x|y)?\(\s*([^,)]+)(?:,\s*([^)]+))?\)/i.exec(style.transform ?? "");
  const axis = translate?.[1]?.toLowerCase();
  const shiftX = translate && axis !== "y" ? translate[2].trim() : null;
  const shiftY = translate ? (axis === "y" ? translate[2].trim() : axis === "x" ? null : translate[3]?.trim() ?? null) : null;
  const centre = style["text-align"] === "center";

  let tx = 0.0;
  const estWidth = Math.min(canvasW * 0.8, text.length * cssFontPx * 0.9);
  let centerX = null;
  if (left != null && shiftX === "-50%") centerX = left;
  else if (left != null && width != null) centerX = left + width / 2;
  else if (left != null && right != null) centerX = left + (canvasW - left - right) / 2;
  else if (left != null && !centre) centerX = left + estWidth / 2;
  else if (right != null && !centre) centerX = canvasW - right - estWidth / 2;
  if (centerX != null) tx = (centerX - canvasW / 2) / (canvasW / 2);

  const lines = Math.max(1, text.split("\n").length);
  const estBoxH = height ?? cssFontPx * 1.35 * lines + parsePaddingVertical(style);

  let ty = 0.0;
  let centerY = null;
  if (top != null && shiftY === "-50%") centerY = top;
  else if (top != null && bottom != null && height == null) centerY = top + (canvasH - top - bottom) / 2;
  else if (bottom != null) centerY = canvasH - bottom - estBoxH / 2;
  else if (top != null) centerY = top + estBoxH / 2;
  if (centerY != null) ty = (canvasH / 2 - centerY) / (canvasH / 2);

  if (centerX == null && centerY == null) notes.push("no inline position (left/right/top/bottom): placed at the canvas centre");
  return {
    x: +Math.min(0.92, Math.max(-0.92, tx)).toFixed(4),
    y: +Math.min(0.88, Math.max(-0.88, ty)).toFixed(4),
  };
}

function cssPxToJianYingSize(cssPx, canvasH, fontScale) {
  const base = cssPx * (8.0 / 40.0) * (1080 / Math.max(canvasH, 1)) * fontScale;
  return +Math.min(40, Math.max(3, base)).toFixed(1);
}

const seconds = (micros) => `${(micros / MICROS_PER_SECOND).toFixed(3)}s`;
const quote = (text) => JSON.stringify(text.length > 24 ? `${text.slice(0, 24)}…` : text);

// Patches every text segment of the draft from the matching HTML clip.
// Returns { patched, segments, problems, warnings }; any problem means the
// draft is not right yet.
export function applyTextFixes(draft, htmlClips, fontScale = 1.0) {
  const canvasW = draft.canvas_config?.width || 1920;
  const canvasH = draft.canvas_config?.height || 1080;
  const textMatsById = new Map((draft.materials?.texts || []).map((m) => [m.id, m]));
  const problems = [];
  const warnings = [];

  const used = new Set();
  const sameTime = (c, start, dur) => Math.abs(c.startMicros - start) <= 1000 && Math.abs(c.durationMicros - dur) <= 1000;
  const take = (test) => {
    const i = htmlClips.findIndex((c, index) => !used.has(index) && test(c));
    if (i === -1) return null;
    used.add(i);
    return htmlClips[i];
  };
  // Same text and time first; then the same time alone (the converter decodes
  // entities this script does not know); then the same text alone.
  const findHtmlClip = (start, dur, text) =>
    take((c) => c.text === text && sameTime(c, start, dur)) ?? take((c) => sameTime(c, start, dur)) ?? take((c) => c.text === text);

  let patched = 0;
  let segments = 0;
  for (const track of draft.tracks || []) {
    if (track.type !== "text") continue;
    for (const seg of track.segments || []) {
      segments++;
      const start = seg.target_timerange?.start ?? 0;
      const dur = seg.target_timerange?.duration ?? 0;
      const where = `text segment at ${seconds(start)}`;
      const mat = textMatsById.get(seg.material_id);
      if (!mat) {
        problems.push(`${where}: its text material is missing from the draft`);
        continue;
      }
      let contentObj;
      try {
        contentObj = JSON.parse(mat.content);
      } catch {
        problems.push(`${where}: its content is not JSON`);
        continue;
      }
      const text = contentObj.text || "";
      if (!text.trim()) {
        problems.push(`${where} has no text: the HTML element is empty or is a sub-composition host (data-composition-src). Flatten the project with export-draft.js`);
        continue;
      }
      const htmlClip = findHtmlClip(start, dur, text);
      if (!htmlClip) {
        problems.push(`${where} ${quote(text)} matches no text clip in the HTML`);
        continue;
      }
      const label = `${htmlClip.id ? `#${htmlClip.id}` : quote(text)} at ${seconds(start)}`;
      const notes = [];
      const style = htmlClip.style;

      let cssFontPx = FALLBACK_FONT_PX;
      if (style["font-size"] == null) {
        notes.push(`no inline font-size: used ${FALLBACK_FONT_PX}px`);
      } else {
        const r = cssLength(style["font-size"], { canvasW, canvasH });
        if (r.error || !(r.px > 0)) {
          problems.push(`${label}: font-size ${r.error ?? `"${style["font-size"]}" is not a size`}`);
          continue;
        }
        cssFontPx = r.px;
      }
      const jySize = cssPxToJianYingSize(cssFontPx, canvasH, fontScale);
      const transform = computeTransform(style, text, canvasW, canvasH, cssFontPx, notes);

      seg.clip = seg.clip || {};
      seg.clip.transform = transform;

      const textColor = parseCssColor(style.color) || { rgb: [1, 1, 1], hex: "#ffffff", alpha: 1.0 };
      const bgColor = backgroundColor(style);
      const stroke = parseStroke(style);
      const shadow = parseShadow(style);

      let checkFlag = 7;
      if (stroke) checkFlag |= 8;
      if (bgColor && bgColor.alpha > 0) checkFlag |= 16;
      if (shadow) checkFlag |= 32;

      const fw = style["font-weight"];
      const fwNum = cssNumber(fw);
      const bold = fw === "bold" || (fwNum != null && fwNum >= 600);

      const alignMap = { left: 0, center: 1, right: 2 };
      const alignment = alignMap[(style["text-align"] || "center").toLowerCase()] ?? 1;

      const styleEntry = {
        fill: { alpha: 1.0, content: { render_type: "solid", solid: { alpha: textColor.alpha, color: textColor.rgb } } },
        range: [0, [...text].length],
        size: jySize,
        font_size: jySize,
        bold,
        italic: style["font-style"] === "italic",
        underline: (style["text-decoration"] || "").includes("underline"),
        strokes: stroke ? [stroke] : [],
      };
      if (shadow) styleEntry.shadows = [shadow];

      contentObj.styles = [styleEntry];
      mat.content = JSON.stringify(contentObj);
      mat.font_size = jySize;
      mat.text_size = jySize;
      mat.text_color = textColor.hex;
      mat.global_alpha = textColor.alpha;
      mat.alignment = alignment;
      mat.line_feed = 1;
      mat.line_max_width = 0.82;
      mat.force_apply_line_max_width = false;
      mat.check_flag = checkFlag;
      mat.has_shadow = Boolean(shadow);

      if (bgColor && bgColor.alpha > 0) {
        const radiusPx = cssNumber(style["border-radius"]) ?? 0;
        const roundRadius = radiusPx >= 24 ? 0.5 : +Math.min(0.5, radiusPx / 40).toFixed(3);
        mat.background_style = 1;
        mat.background_color = bgColor.hex;
        mat.background_alpha = bgColor.alpha;
        mat.background_round_radius = roundRadius;
        mat.background_height = 0.14;
        mat.background_width = 0.14;
        mat.background_horizontal_offset = 0.0;
        mat.background_vertical_offset = 0.0;
      }

      for (const note of notes) warnings.push(`${label}: ${note}`);
      patched++;
    }
  }
  const withText = htmlClips.filter((c) => c.text.trim()).length;
  if (segments === 0 && withText > 0) problems.push(`the HTML has ${withText} text clip(s) but the draft has no text segments`);
  return { patched, segments, problems, warnings };
}

// Reads and patches <draftDir>/draft_content.json in place. Throws on a locked,
// missing or unreadable draft.
export function fixDraftTextStyles(htmlPath, draftDir, { fontScale = 1.0, force = false } = {}) {
  const lockPath = join(draftDir, ".locked");
  if (existsSync(lockPath) && !force) {
    throw new Error(`refusing to modify a locked draft (${lockPath}): close the editor first, or write a fresh draft folder`);
  }
  const draftContentPath = join(draftDir, "draft_content.json");
  if (!existsSync(htmlPath)) throw new Error(`HTML file not found: ${htmlPath}`);
  if (!existsSync(draftContentPath)) throw new Error(`draft_content.json not found: ${draftContentPath}`);
  const htmlClips = extractTextClipsFromHtml(readFileSync(htmlPath, "utf8"));
  let draft;
  try {
    draft = JSON.parse(readFileSync(draftContentPath, "utf8"));
  } catch {
    throw new Error(
      `cannot parse ${draftContentPath} as JSON: the editor encrypts it once the draft has been opened. Patch a draft before it is first opened; for this one, export a fresh draft folder`,
    );
  }
  const result = applyTextFixes(draft, htmlClips, fontScale);
  if (result.patched > 0) {
    const tmpPath = `${draftContentPath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(draft, null, 2));
    renameSync(tmpPath, draftContentPath);
  }
  return { ...result, htmlClips: htmlClips.length, draftContentPath };
}

if (import.meta.main) {
  const { htmlPath, draftDir, fontScale, force } = parseArgs(process.argv.slice(2));
  let result;
  try {
    result = fixDraftTextStyles(htmlPath, draftDir, { fontScale, force });
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }
  for (const w of result.warnings) console.error(`warning: ${w}`);
  for (const p of result.problems) console.error(`problem: ${p}`);
  console.log(`Patched ${result.patched} of ${result.segments} text segment(s) in ${result.draftContentPath} (${result.htmlClips} text clip(s) in the HTML)`);
  if (result.problems.length) {
    console.error(`error: ${result.problems.length} problem(s); the draft's text is not right yet`);
    process.exit(1);
  }
  if (result.segments === 0) console.log("The draft has no text segments; nothing to patch.");
}
