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
// Usage:
//   bun .agents/skills/hf2capcut/scripts/fix-text-styles.js <source.html> <draft-dir> [--font-scale <n>] [--force]

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const MICROS_PER_SECOND = 1_000_000;

function parseArgs(argv) {
  const positional = [];
  let fontScale = 1.0;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--font-scale" && i + 1 < argv.length) {
      fontScale = Number(argv[++i]);
      if (!Number.isFinite(fontScale) || fontScale <= 0) {
        throw new Error(`Invalid --font-scale: ${argv[i]}`);
      }
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: bun fix-text-styles.js <source.html> <draft-dir> [--font-scale <n>] [--force]",
      );
      process.exit(0);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length < 2) {
    throw new Error("Expected <source.html> and <draft-dir>");
  }
  return { htmlPath: resolve(positional[0]), draftDir: resolve(positional[1]), fontScale, force };
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseAttributes(attrStr) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    const name = m[1].toLowerCase();
    const raw = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[name] = decodeHtmlEntities(raw);
  }
  return attrs;
}

function parseInlineStyle(style) {
  const out = {};
  if (!style) return out;
  for (const decl of style.split(";")) {
    const idx = decl.indexOf(":");
    if (idx === -1) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const value = decl.slice(idx + 1).trim();
    if (prop) out[prop] = value;
  }
  return out;
}

function cssNumber(value) {
  if (value == null) return undefined;
  const m = String(value).match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : undefined;
}

function parseCssColor(value) {
  if (!value) return null;
  const s = value.trim().toLowerCase();
  if (s === "transparent" || s === "none") return null;

  let m = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (m) {
    let hex = m[1];
    if (hex.length === 3) {
      hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    }
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1.0;
    return {
      rgb: [+(r / 255).toFixed(4), +(g / 255).toFixed(4), +(b / 255).toFixed(4)],
      hex: `#${hex.slice(0, 6)}`,
      alpha: +a.toFixed(3),
    };
  }

  m = s.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (m) {
    const r = Math.min(255, Math.max(0, Math.round(Number(m[1]))));
    const g = Math.min(255, Math.max(0, Math.round(Number(m[2]))));
    const b = Math.min(255, Math.max(0, Math.round(Number(m[3]))));
    const a = m[4] != null ? Math.min(1, Math.max(0, Number(m[4]))) : 1.0;
    const toHex = (n) => n.toString(16).padStart(2, "0");
    return {
      rgb: [+(r / 255).toFixed(4), +(g / 255).toFixed(4), +(b / 255).toFixed(4)],
      hex: `#${toHex(r)}${toHex(g)}${toHex(b)}`,
      alpha: +a.toFixed(3),
    };
  }

  return null;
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
  const colorMatch = raw.match(/(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\))/);
  const color = colorMatch ? parseCssColor(colorMatch[1]) : parseCssColor(style["-webkit-text-stroke-color"]);
  const px = cssNumber(raw.replace(colorMatch?.[0] ?? "", "")) ?? cssNumber(style["-webkit-text-stroke-width"]);
  if (!color || !px || px <= 0) return null;
  const width = Math.min(0.16, Math.max(0.02, +(px * 0.03).toFixed(4)));
  return {
    content: { solid: { alpha: color.alpha, color: color.rgb } },
    width,
  };
}

function parseShadow(style) {
  const raw = style["text-shadow"];
  if (!raw || raw.trim().toLowerCase() === "none") return null;
  const colorMatch = raw.match(/(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\))/);
  const color = colorMatch ? parseCssColor(colorMatch[1]) : { rgb: [0, 0, 0], alpha: 0.6 };
  const nums = raw
    .replace(colorMatch?.[0] ?? "", "")
    .trim()
    .split(/\s+/)
    .map(cssNumber)
    .filter((n) => n != null);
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

function extractTextClipsFromHtml(html) {
  const clips = [];
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*?)(\/?)>/g;
  const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
  const stack = [];
  let m;

  while ((m = tokenRe.exec(html)) !== null) {
    const isClose = m[1] === "/";
    const tag = m[2].toLowerCase();
    const attrStr = m[3];
    const selfClose = m[4] === "/" || voidTags.has(tag);

    if (!isClose) {
      if (selfClose) continue;
      stack.push({
        tag,
        attrs: parseAttributes(attrStr),
        contentStart: tokenRe.lastIndex,
      });
      continue;
    }

    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].tag !== tag) continue;
      const node = stack.splice(i, 1)[0];
      const attrs = node.attrs;
      if (attrs["data-composition-id"] != null) break;
      if (attrs["data-start"] == null || attrs["data-duration"] == null || attrs["data-track-index"] == null) {
        break;
      }
      if (tag === "video" || tag === "audio" || tag === "img") break;

      const inner = html.slice(node.contentStart, m.index);
      if (/<(video|audio|img)\b/i.test(inner)) break;

      const text = decodeHtmlEntities(
        inner
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<[^>]+>/g, ""),
      )
        .split("\n")
        .map((line) => line.replace(/[ \t\f\r]+/g, " ").trim())
        .filter((line, idx, arr) => !(line === "" && (idx === 0 || idx === arr.length - 1)))
        .join("\n")
        .trim();

      if (text) {
        clips.push({
          startMicros: Math.round(Number(attrs["data-start"]) * MICROS_PER_SECOND),
          durationMicros: Math.round(Number(attrs["data-duration"]) * MICROS_PER_SECOND),
          text,
          style: parseInlineStyle(attrs.style),
        });
      }
      break;
    }
  }
  return clips;
}

function computeTransform(style, text, canvasW, canvasH, cssFontPx) {
  const left = cssNumber(style.left);
  const right = cssNumber(style.right);
  const top = cssNumber(style.top);
  const bottom = cssNumber(style.bottom);
  const width = cssNumber(style.width);
  const height = cssNumber(style.height);

  let tx = 0.0;
  if (left != null && width != null) {
    const centerX = left + width / 2;
    tx = (centerX - canvasW / 2) / (canvasW / 2);
  } else if (left != null && right != null) {
    const centerX = left + (canvasW - left - right) / 2;
    tx = (centerX - canvasW / 2) / (canvasW / 2);
  } else if (left != null && style["text-align"] !== "center") {
    const estWidth = Math.min(canvasW * 0.8, text.length * cssFontPx * 0.9);
    const centerX = left + estWidth / 2;
    tx = (centerX - canvasW / 2) / (canvasW / 2);
  } else if (right != null && style["text-align"] !== "center") {
    const estWidth = Math.min(canvasW * 0.8, text.length * cssFontPx * 0.9);
    const centerX = canvasW - right - estWidth / 2;
    tx = (centerX - canvasW / 2) / (canvasW / 2);
  }

  const lines = Math.max(1, text.split("\n").length);
  const padV = parsePaddingVertical(style);
  const estBoxH = height ?? cssFontPx * 1.35 * lines + padV;

  let ty = 0.0;
  if (bottom != null) {
    const centerY = canvasH - bottom - estBoxH / 2;
    ty = (canvasH / 2 - centerY) / (canvasH / 2);
  } else if (top != null) {
    const centerY = top + estBoxH / 2;
    ty = (canvasH / 2 - centerY) / (canvasH / 2);
  }

  return {
    x: +Math.min(0.92, Math.max(-0.92, tx)).toFixed(4),
    y: +Math.min(0.88, Math.max(-0.88, ty)).toFixed(4),
  };
}

function cssPxToJianYingSize(cssPx, canvasH, fontScale) {
  const base = cssPx * (8.0 / 40.0) * (1080 / Math.max(canvasH, 1)) * fontScale;
  return +Math.min(40, Math.max(3, base)).toFixed(1);
}

function applyTextFixes(draft, htmlClips, fontScale) {
  const canvasW = draft.canvas_config?.width || 1920;
  const canvasH = draft.canvas_config?.height || 1080;
  const textMatsById = new Map((draft.materials?.texts || []).map((m) => [m.id, m]));

  const used = new Set();
  const findHtmlClip = (start, dur, text) => {
    for (let i = 0; i < htmlClips.length; i++) {
      if (used.has(i)) continue;
      const c = htmlClips[i];
      if (c.text === text && Math.abs(c.startMicros - start) <= 1000 && Math.abs(c.durationMicros - dur) <= 1000) {
        used.add(i);
        return c;
      }
    }
    for (let i = 0; i < htmlClips.length; i++) {
      if (used.has(i)) continue;
      if (htmlClips[i].text === text) {
        used.add(i);
        return htmlClips[i];
      }
    }
    return null;
  };

  let patched = 0;
  for (const track of draft.tracks || []) {
    if (track.type !== "text") continue;
    for (const seg of track.segments || []) {
      const mat = textMatsById.get(seg.material_id);
      if (!mat) continue;

      let contentObj;
      try {
        contentObj = JSON.parse(mat.content);
      } catch {
        continue;
      }
      const text = contentObj.text || "";
      const start = seg.target_timerange?.start ?? 0;
      const dur = seg.target_timerange?.duration ?? 0;
      const htmlClip = findHtmlClip(start, dur, text);
      if (!htmlClip) continue;

      const style = htmlClip.style;
      const cssFontPx = cssNumber(style["font-size"]) || 38;
      const jySize = cssPxToJianYingSize(cssFontPx, canvasH, fontScale);
      const transform = computeTransform(style, text, canvasW, canvasH, cssFontPx);

      seg.clip = seg.clip || {};
      seg.clip.transform = transform;

      const textColor = parseCssColor(style.color) || { rgb: [1, 1, 1], hex: "#ffffff", alpha: 1.0 };
      const bgRaw = style["background-color"] || style.background;
      const bgColor = bgRaw ? parseCssColor(bgRaw) : null;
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
        fill: {
          alpha: 1.0,
          content: {
            render_type: "solid",
            solid: { alpha: textColor.alpha, color: textColor.rgb },
          },
        },
        range: [0, [...text].length],
        size: jySize,
        font_size: jySize,
        bold,
        italic: style["font-style"] === "italic",
        underline: (style["text-decoration"] || "").includes("underline"),
        strokes: stroke ? [stroke] : [],
      };
      if (shadow) {
        styleEntry.shadows = [shadow];
      }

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
        const roundRadius = radiusPx >= 24 ? 0.5 : +(Math.min(0.5, radiusPx / 40)).toFixed(3);
        mat.background_style = 1;
        mat.background_color = bgColor.hex;
        mat.background_alpha = bgColor.alpha;
        mat.background_round_radius = roundRadius;
        mat.background_height = 0.14;
        mat.background_width = 0.14;
        mat.background_horizontal_offset = 0.0;
        mat.background_vertical_offset = 0.0;
      }

      patched++;
    }
  }
  return patched;
}

const { htmlPath, draftDir, fontScale, force } = parseArgs(process.argv.slice(2));
const lockPath = join(draftDir, ".locked");
if (existsSync(lockPath) && !force) {
  console.error(`Refusing to modify locked draft (${lockPath}). Close JianYing Pro first or write to a fresh folder.`);
  process.exit(1);
}

const draftContentPath = join(draftDir, "draft_content.json");
if (!existsSync(htmlPath)) throw new Error(`HTML file not found: ${htmlPath}`);
if (!existsSync(draftContentPath)) throw new Error(`draft_content.json not found: ${draftContentPath}`);

const html = readFileSync(htmlPath, "utf8");
const htmlClips = extractTextClipsFromHtml(html);
let draft;
try {
  draft = JSON.parse(readFileSync(draftContentPath, "utf8"));
} catch {
  console.error(
    `Cannot parse ${draftContentPath} as JSON (likely encrypted after saving in JianYing Pro, or malformed). Run fix-text-styles.js right after hf2capcut convert, before opening the draft.`,
  );
  process.exit(1);
}
const patched = applyTextFixes(draft, htmlClips, fontScale);

const tmpPath = `${draftContentPath}.tmp`;
writeFileSync(tmpPath, JSON.stringify(draft, null, 2));
renameSync(tmpPath, draftContentPath);

console.log(`✓ Patched ${patched}/${htmlClips.length} text clips in ${draftContentPath}`);
