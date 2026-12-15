// A small, tolerant HTML reader shared by export-draft.js and
// fix-text-styles.js. It keeps source offsets so callers can patch the
// original text, and reads text the way hf2capcut does, so clip text matches
// what the converter wrote into the draft.

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TEXT_TAGS = new Set(["script", "style"]);

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  hellip: "…", mdash: "—", ndash: "–", middot: "·", bull: "•", copy: "©", reg: "®", trade: "™",
  times: "×", divide: "÷", deg: "°", plusmn: "±", yen: "¥", euro: "€", pound: "£", cent: "¢",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", hearts: "♥", star: "☆", check: "✓",
  ensp: " ", emsp: " ", thinsp: " ", zwj: "‍", zwnj: "‌", shy: "­",
};

export function decodeEntities(str) {
  return String(str).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return Object.hasOwn(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : whole;
  });
}

export function escapeHtml(str) {
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function parseAttributes(src) {
  const attrs = {};
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const name = m[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

// Index of the ">" that ends a tag starting at `from`, skipping quoted values.
function tagEnd(html, from) {
  let quote = null;
  for (let i = from; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i;
  }
  return -1;
}

// Returns a root node: { type: "root", children }. Element nodes are
// { type: "el", tag, attrs, children, parent, start, openEnd, end } where
// start..openEnd is the opening tag in the source and end is the offset after
// the closing tag. Text nodes are { type: "text", value (raw, entities kept) }.
export function parseHtml(html) {
  const root = { type: "root", tag: "#root", attrs: {}, children: [], parent: null };
  let node = root;
  let i = 0;
  const addText = (value) => {
    if (value) node.children.push({ type: "text", value, parent: node });
  };
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      addText(html.slice(i));
      break;
    }
    addText(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const close = html.indexOf("-->", lt + 4);
      i = close === -1 ? html.length : close + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const close = html.indexOf(">", lt);
      i = close === -1 ? html.length : close + 1;
      continue;
    }
    const closing = html[lt + 1] === "/";
    const nameMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(html.slice(lt + (closing ? 2 : 1), lt + 80));
    if (!nameMatch) {
      addText("<");
      i = lt + 1;
      continue;
    }
    const tag = nameMatch[0].toLowerCase();
    const gt = tagEnd(html, lt);
    if (gt === -1) {
      addText(html.slice(lt));
      break;
    }
    i = gt + 1;
    if (closing) {
      for (let n = node; n !== root; n = n.parent) {
        if (n.tag === tag) {
          for (let open = node; open !== n; open = open.parent) open.end = lt;
          n.end = i;
          node = n.parent;
          break;
        }
      }
      continue;
    }
    const inner = html.slice(lt + 1 + nameMatch[0].length, gt);
    const selfClosed = /\/\s*$/.test(inner);
    const el = { type: "el", tag, attrs: parseAttributes(selfClosed ? inner.replace(/\/\s*$/, "") : inner), children: [], parent: node, start: lt, openEnd: i, end: i };
    node.children.push(el);
    if (VOID_TAGS.has(tag) || selfClosed) continue;
    if (RAW_TEXT_TAGS.has(tag)) {
      const close = html.toLowerCase().indexOf(`</${tag}`, i);
      const stop = close === -1 ? html.length : close;
      if (stop > i) el.children.push({ type: "text", value: html.slice(i, stop), parent: el });
      const closeGt = close === -1 ? -1 : html.indexOf(">", close);
      i = closeGt === -1 ? html.length : closeGt + 1;
      el.end = i;
      continue;
    }
    node = el;
  }
  for (let n = node; n !== root; n = n.parent) n.end = html.length;
  return root;
}

export function* descendants(node) {
  for (const child of node.children ?? []) {
    if (child.type !== "el") continue;
    yield child;
    yield* descendants(child);
  }
}

export const elementChildren = (node) => (node.children ?? []).filter((c) => c.type === "el");

function rawText(node) {
  let out = "";
  for (const child of node.children ?? []) {
    if (child.type === "text") out += child.value;
    else if (child.tag === "br") out += "\n";
    else if (!RAW_TEXT_TAGS.has(child.tag)) out += rawText(child);
  }
  return out;
}

// The text hf2capcut stores for a clip: <br> is a line break, every source
// line is trimmed with its inner whitespace collapsed, and blank first and last
// lines are dropped. Source newlines stay line breaks, as upstream keeps them.
export function clipText(node) {
  return decodeEntities(rawText(node))
    .split("\n")
    .map((line) => line.replace(/[ \t\f\r]+/g, " ").trim())
    .filter((line, index, lines) => !(line === "" && (index === 0 || index === lines.length - 1)))
    .join("\n")
    .trim();
}

// One line of text for display: all whitespace runs collapsed, <br> kept as a
// line break.
export function displayText(node) {
  const parts = [];
  const visit = (n) => {
    for (const child of n.children ?? []) {
      if (child.type === "text") parts.push(decodeEntities(child.value).replace(/\s+/g, " "));
      else if (child.tag === "br") parts.push("\n");
      else if (!RAW_TEXT_TAGS.has(child.tag)) {
        parts.push(" ");
        visit(child);
        parts.push(" ");
      }
    }
  };
  visit(node);
  return parts
    .join("")
    .split("\n")
    .map((line) => line.replace(/ +/g, " ").trim())
    .join("\n")
    .trim();
}

export function parseInlineStyle(style) {
  const out = {};
  if (!style) return out;
  for (const decl of String(style).split(";")) {
    const idx = decl.indexOf(":");
    if (idx === -1) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const value = decl.slice(idx + 1).trim().replace(/\s*!important$/i, "");
    if (prop) out[prop] = value;
  }
  return out;
}
