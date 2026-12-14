#!/usr/bin/env bun
// Reads the EXIF capture time of each image with rename-media's own parser, an
// EXIF reader independent of piexif and Pillow. Prints JSON:
//   {"/abs/a-f1.jpg": {"ms": 1795740621123, "zoned": true, "detail": "EXIF DateTimeOriginal"}, "/abs/b.jpg": null}
// A matching time here also proves rename-media will order the photos correctly.
//
// Usage:
//   bun exif-times.js <image>...
//   echo '["a.jpg", "b.jpg"]' | bun exif-times.js -

import { resolve } from "node:path";
import { timeFromMetadata } from "../../rename-media/scripts/rename-media.js";

const args = process.argv.slice(2);
if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
  console.error("usage: bun exif-times.js <image>...   |   echo '[\"a.jpg\"]' | bun exif-times.js -");
  process.exit(args.length === 0 ? 2 : 0);
}
const files = args.length === 1 && args[0] === "-" ? JSON.parse(await Bun.stdin.text()) : args;
const out = {};
for (const f of files) out[f] = timeFromMetadata(resolve(f));
console.log(JSON.stringify(out));
