#!/usr/bin/env bun
// Scores frames as highlight stills with the radius/jev decision model, through
// Pi's ModelRuntime (the global @earendil-works/pi-coding-agent package). Pi's
// own credentials are used; nothing is configured here.
//
// Input is JSONL, one request per line:
//   {"id": "0003#12", "images": ["/abs/full.jpg", "/abs/crop.jpg"], "state": {...}}
// Output is JSONL in the same order:
//   {"id": "0003#12", "ok": true, "score": 0.81, "answers": {...}, "cached": false}
// "score" is 0..1: the highlight level (0..4) scaled to 0..1, reduced when jev
// thinks the subject is soft or the frame is flawed (blink, mid-motion, cut-off).
//
// Successful answers are cached in a JSONL file keyed by the question version,
// the mode and the bytes of every image, so re-runs cost nothing.
//
// Usage:
//   bun jev-score.js --requests req.jsonl --out res.jsonl [--cache cache.jsonl]
//                    [--mode preview|refine] [--model radius/jev] [--concurrency 4]
//   bun jev-score.js --check     load the runtime and the model; no request is sent
// Exit codes: 0 ok (individual requests may still fail, see "ok"), 2 usage,
// 3 the runtime or the model is unavailable (callers fall back to sharpness only).

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";

const QUESTION_VERSION = "vh-1";

const QUESTIONS = {
  highlight: {
    type: "score",
    instructions:
      "These images come from one frame of a personal travel or family video. Rate the frame as a still photo worth keeping for photo editing: a clear, sharp main subject (person, animal or scene), a good moment and expression, and a usable composition.",
    criteria: [
      "Unusable: blurred, out of focus, motion-smeared, mostly empty, or a transitional frame with nothing to keep",
      "Weak: soft or partly hidden subject, eyes closed or mid-blink, awkward expression, or cluttered framing",
      "Acceptable: subject recognisable and mostly sharp, but an ordinary moment or composition",
      "Good: clear sharp subject, natural expression, decent composition; worth keeping",
      "Excellent: crisp subject, eyes open, a peak moment and strong composition; a real highlight",
    ],
  },
  sharp: {
    type: "bool",
    instructions:
      "Judge sharpness of the main subject. If a second image is given it is a 100% crop at native resolution; judge it at that scale.",
    criteria: {
      true: "The main subject is crisp: fine detail is visible with no motion blur, focus miss or heavy noise smearing",
      false: "The main subject is soft, motion-blurred, out of focus or smeared by noise or compression",
    },
  },
  flawed: {
    type: "bool",
    instructions: "Look for flaws that would make a person delete this photo.",
    criteria: {
      true: "A visible face has closed or half-closed eyes, the subject is cut off or turned away, or the frame is caught mid-motion or mid-camera-move",
      false: "No such flaw: faces (if any) have open eyes and the subject is whole and settled",
    },
  },
};

const ROLES = {
  preview: ["image 1: a 960-pixel preview of the whole frame"],
  refine: ["image 1: the whole frame, downscaled", "image 2: a 100% crop of the sharpest region at native resolution"],
};

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error(`usage:
  bun jev-score.js --requests <req.jsonl> --out <res.jsonl> [--cache <cache.jsonl>]
                   [--mode preview|refine] [--model radius/jev] [--concurrency 4]
  bun jev-score.js --check      load Pi's ModelRuntime and the model, send nothing`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { mode: "refine", model: "radius/jev", concurrency: 4, check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : usage(`${a} needs a value`));
    if (a === "--help" || a === "-h") usage();
    else if (a === "--check") opts.check = true;
    else if (a === "--requests") opts.requests = next();
    else if (a === "--out") opts.out = next();
    else if (a === "--cache") opts.cache = next();
    else if (a === "--mode") opts.mode = next();
    else if (a === "--model") opts.model = next();
    else if (a === "--concurrency") opts.concurrency = Number(next());
    else usage(`unknown option ${a}`);
  }
  if (!["preview", "refine"].includes(opts.mode)) usage("--mode is preview or refine");
  if (!/^[^/]+\/.+$/.test(opts.model)) usage("--model is provider/id, e.g. radius/jev");
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 16) usage("--concurrency is 1..16");
  if (!opts.check && (!opts.requests || !opts.out)) usage("--requests and --out are required");
  return opts;
}

// Pi is installed globally with Bun; its package is not on this script's
// resolution path, so find it explicitly.
function piPackageDir() {
  const candidates = [];
  if (process.env.PI_CODING_AGENT_DIR) candidates.push(process.env.PI_CODING_AGENT_DIR);
  const bin = Bun.which("pi");
  if (bin) {
    try {
      // .../pi-coding-agent/dist/bundle/cli.js -> .../pi-coding-agent
      let dir = dirname(realpathSync(bin));
      for (let i = 0; i < 4 && dir !== "/"; i++, dir = dirname(dir)) candidates.push(dir);
    } catch {}
  }
  candidates.push(join(homedir(), ".bun/install/global/node_modules/@earendil-works/pi-coding-agent"));
  for (const dir of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (pkg.name === "@earendil-works/pi-coding-agent") return dir;
    } catch {}
  }
  return null;
}

async function loadRuntime(modelRef) {
  const dir = piPackageDir();
  if (!dir) throw new Error("Pi (@earendil-works/pi-coding-agent) not found; install Pi or set PI_CODING_AGENT_DIR");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const { ModelRuntime } = await import(join(dir, pkg.main ?? "dist/index.js"));
  if (!ModelRuntime?.create) throw new Error(`ModelRuntime.create() missing from ${dir}`);
  const runtime = await ModelRuntime.create();
  const slash = modelRef.indexOf("/");
  const [provider, id] = [modelRef.slice(0, slash), modelRef.slice(slash + 1)];
  const model = runtime.getModelOfType("classifier", provider, id);
  if (!model) throw new Error(`classifier ${modelRef} is not in Pi's model catalog (run /login ${provider} in Pi)`);
  if (!model.input?.includes("image")) throw new Error(`${modelRef} does not accept images`);
  if (!runtime.hasConfiguredAuth(provider)) throw new Error(`no credentials for ${provider}; run /login ${provider} in Pi`);
  return { runtime, model, version: pkg.version, dir };
}

const MIME = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };

function cacheKey(mode, modelRef, buffers) {
  const h = createHash("sha256").update(`${QUESTION_VERSION}\0${mode}\0${modelRef}\0`);
  for (const b of buffers) h.update(createHash("sha256").update(b).digest());
  return h.digest("hex");
}

function combine(answers) {
  const level = answers.highlight?.type === "score" ? answers.highlight.score : null;
  if (level == null) return null;
  const sharp = answers.sharp?.type === "bool" ? answers.sharp.probability : 0.5;
  const flawed = answers.flawed?.type === "bool" ? answers.flawed.probability : 0;
  const base = level / (QUESTIONS.highlight.criteria.length - 1);
  return Math.max(0, Math.min(1, base * (0.6 + 0.4 * sharp) * (1 - 0.6 * flawed)));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let rt;
  try {
    rt = await loadRuntime(opts.model);
  } catch (err) {
    console.error(`jev unavailable: ${err.message}`);
    process.exit(3);
  }
  const { runtime, model } = rt;
  if (opts.check) {
    console.log(JSON.stringify({ ok: true, model: `${model.provider}/${model.id}`, api: model.api, input: model.input, pi: rt.version, piDir: rt.dir }));
    await runtime.settleCredentialWrites();
    return;
  }

  const requests = readFileSync(opts.requests, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  const cache = new Map();
  if (opts.cache && existsSync(opts.cache)) {
    for (const line of readFileSync(opts.cache, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        cache.set(e.key, e.answers);
      } catch {} // a torn last line from an interrupted run
    }
  }

  const results = new Array(requests.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < requests.length) {
      const index = next++;
      const req = requests[index];
      const out = { id: req.id, ok: false };
      try {
        const buffers = req.images.map((p) => readFileSync(p));
        const key = cacheKey(opts.mode, opts.model, buffers);
        let answers = cache.get(key);
        out.cached = Boolean(answers);
        if (!answers) {
          const context = {
            state: { task: "Choose highlight still photos from a video before photo editing.", images: ROLES[opts.mode], ...(req.state ?? {}) },
            images: buffers.map((b, i) => ({ type: "image", data: b.toString("base64"), mimeType: MIME[extname(req.images[i]).toLowerCase()] ?? "image/jpeg" })),
            questions: QUESTIONS,
          };
          let lastError;
          for (let attempt = 0; attempt < 2 && !answers; attempt++) {
            try {
              const res = await runtime.classify(model, context, { signal: AbortSignal.timeout(120000) });
              if (res.stopReason !== "stop") throw new Error(res.errorMessage ?? `stopReason ${res.stopReason}`);
              answers = res.answers;
            } catch (err) {
              lastError = err;
            }
          }
          if (!answers) throw lastError ?? new Error("no answer");
          cache.set(key, answers);
          if (opts.cache) appendFileSync(opts.cache, `${JSON.stringify({ key, mode: opts.mode, model: opts.model, answers })}\n`);
        }
        const score = combine(answers);
        if (score == null) throw new Error("answer has no highlight score");
        Object.assign(out, { ok: true, score, answers });
      } catch (err) {
        out.error = String(err?.message ?? err).slice(0, 500);
      }
      results[index] = out;
      done++;
      if (done % 10 === 0 || done === requests.length) process.stderr.write(`  jev ${opts.mode}: ${done}/${requests.length}\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, requests.length) }, worker));
  writeFileSync(opts.out, results.map((r) => JSON.stringify(r)).join("\n") + (results.length ? "\n" : ""));
  await runtime.settleCredentialWrites();
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`error: ${err.message}`);
    process.exit(1);
  });
}
