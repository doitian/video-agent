---
name: video-highlights
description: Pull the best still photos out of a folder of videos before photo editing - 4K highlight frames from long clips and at least one frame from every live photo (Apple Live Photo or any movie of 5 s or less) - named <basename>-f1.jpg, -f2.jpg, … with exact EXIF 2.31 capture times, move the used long videos to output/consumed/, then flatten nested media subfolders and move the highlights back into the media top folder, each with an undo manifest. Frames are picked by sharpness plus the radius/jev decision model through Pi, and checked on contact sheets. Use when the person asks for highlight stills, frame grabs, photos from videos or live photos, to clear processed videos out of media/, or to flatten a media folder before photo editing.
---

# Video highlights

The person gives a **folder** of videos, usually one that `rename-media` has already sequenced (`media/2611-f-chengdu`). The skill:

1. exports highlight stills from long videos at **3840x2160 or larger** (either orientation): only the best moments, with a clear, sharp subject;
2. exports at least **one best frame from every live photo**, at its native size, whatever its resolution;
3. names each frame `<video basename>-f<N>.jpg`, numbered from 1 in time order per video, with EXIF capture time = recording start + the frame's exact PTS;
4. after the photos are verified, moves the **long** videos it reviewed to `output/consumed/`, keeping their folders, with an undo manifest;
5. flattens nested camera subfolders inside the media top folder (keeping only the top folder `media/<folder>/`) and moves the verified highlights from `output/highlights/<folder>/` into `media/<folder>/`, with an undo manifest.

All scripts are in `.agents/skills/video-highlights/scripts/`. Run them from the repository root: Python through mise, the rest with Bun.

```sh
H=.agents/skills/video-highlights/scripts/highlights.py
C=.agents/skills/video-highlights/scripts/consume-videos.js
F=.agents/skills/video-highlights/scripts/flatten-media.js
```

## Rules

- This skill's narrow exception to "never modify `media/`": `consume-videos.js --apply` **moves** long videos to `output/consumed/`, and `flatten-media.js --apply` **flattens** nested subfolders inside a media top folder and moves the verified highlights into that top folder (never deleting or editing media files). Both require a dry run and write reversible undo manifests. Everything else only reads `media/`.
- Never overwrite: `export` refuses if any `<basename>-f*.jpg` exists for a video, `consume-videos.js` refuses if a target exists, and `flatten-media.js` refuses on any case-insensitive filename collision.
- Live photos are never moved. Videos in `error` or `unknown` status are never moved.
- Write no Make/Model that the video does not carry. `--copy-make-model` copies only the video's own QuickTime/Android tags.

## Kinds of video

| kind | test | gets |
|---|---|---|
| live | Apple Live Photo keys (`com.apple.quicktime.content.identifier`, `…live-photo…`, `…still-image-time`), or format **and** video-stream durations both ≤ 5 s | ≥ 1 frame (best one; `--max-per-live`) |
| long | not live and longer than 5 s, display size ≥ `--min-res` (default `3840x2160`) | 0..3 frames (`--max-per-video`); moved after verify |
| long, skipped-lowres | under the size limit | no frames; still counts as reviewed and is moved after verify (`--only-with-photos` keeps it) |
| unknown / error | missing duration, no creation time, ffprobe failure | nothing; report it |

`rename-media` broke the pairing between a live photo's still and its movie by name, so detection uses only the movie's own metadata and durations.

## Capture time

- **Start of recording:** `com.apple.quicktime.creationdate` if present (it carries the phone's offset, e.g. `+0800`), else `creation_time` (UTC).
- **Start or end?** Some cameras stamp `creation_time` when recording stops. `scan` checks each clip group (same folder and device) against the gaps between consecutive clips. If treating the stamp as the start makes clips overlap, it is the end, and the other way round. It prints the verdict and the evidence. When the verdict is `AMBIGUOUS`, or `assumed` for a device you have not seen before, check one clip by hand (for example, a clock visible in the frame) and force the mode with `--creation-time start|end`.
- **Frame time:** start + (frame PTS − video stream `start_time`). The PTS comes from ffmpeg `-copyts` + `showinfo` on the frame that was actually written, so it is exact (tested: the burst JPEG at 1.7333 s is pixel-identical to frame 52 at 30 fps).
- **Zone:** the Apple offset when present; otherwise `--tz` (an IANA name), else `$TZ`, else this Mac's zone. Insta360 files carry only UTC, so pass `--tz` when the footage was shot in another zone from the Mac's.
- **EXIF written:** IFD0 `Orientation=1` (rotation is already applied to the pixels) and `DateTime`. Exif IFD: `ExifVersion 0231`, `DateTimeOriginal`, `DateTimeDigitized`, `OffsetTime*`, `SubSecTime*` (ms), `ColorSpace=1`, `PixelXDimension` and `PixelYDimension`. The file's mtime is also set to the capture instant.

## Steps

### 1. Scan (read-only)

```sh
mise exec -- python $H scan media/<folder> [--tz Asia/Shanghai]
```

Report the counts per kind/status, the start/end verdict per clip group, the zone, and anything skipped or in error. Videos that already have `<basename>-f*.jpg` in the export folder show as `already-exported` and are not processed again.

### 2. Candidates

```sh
mise exec -- python $H candidates media/<folder> [--tz …] [--only <basename> …]
```

Defaults: work folder `output/highlights-work/<folder>/`, export folder `output/highlights/<folder>/`. The run is resumable: finished videos stay in `candidates.json` and are skipped on the next run (`--redo` re-runs them).

Per long video:

1. **Coarse sampling.** Keyframes only (`-skip_frame nokey`) as 960 px previews. If keyframes come less than every 4 s, it falls back to one frame every `--coarse-step` seconds, decoded with VideoToolbox (software if that fails).
2. **Coarse scoring.** Laplacian sharpness of each preview's sharpest tile. The sharpest 60 % (at most 40) are scored by **radius/jev**, Pi's `ModelRuntime.create()` → `classify()` on the `pi-decision` API. Answers are cached in `<work>/jev-cache.jsonl`, keyed by image bytes.
3. **Bursts.** Auto: 1 per 15 s, 2..8 per video, spread at least `--min-gap` apart. Each burst decodes every frame within ±0.4 s at full resolution with its native PTS (select filter, no re-seeking). The first `--skip-first` 0.1 s of a clip is ignored because encoders leave grain there.
4. **Refine.** Native-resolution Laplacian on every burst frame. The 3 sharpest per burst are re-scored by jev with two images: the whole frame and a 100 % native crop of the sharpest region.
5. **Selection.** Score = 0.75 × jev + 0.25 × relative sharpness. Kept frames are the best of each burst, ≥ `--min-score` (0.55), not near-duplicates (dHash), up to `--max-per-video`. The winners are the already-decoded burst JPEGs themselves.

Live photos skip steps 1–3: one burst covers the whole clip, and the best frame is always kept, even below `--min-score`.

If Pi or radius/jev is unavailable, the run warns and scores by sharpness only. `--no-jev` forces that. Check jev first with `bun .agents/skills/video-highlights/scripts/jev-score.js --check`, which sends no request.

**Colour.** SDR uses `scale=in_range=tv:out_range=pc:in_color_matrix=<source>:out_color_matrix=bt601,format=yuvj420p` (`-q:v 2`, `--quality 1` for `-q:v 1`). HLG/PQ (iPhone Dolby Vision 8.4 clips) is tone-mapped with `zscale` + `tonemap=hable`. ffmpeg auto-rotates, so portrait clips come out portrait.

> **Why bt601:** JPEG (JFIF) readers such as Pillow, browsers and Photos always decode YCbCr as BT.601, whatever the source video used. In a synthetic round trip, a video pixel of true RGB (190,61,30) came out as (190,61,29) with the default `--jpeg-matrix bt601`, but as (180,53,34) with `--jpeg-matrix bt709`. Keep the default `bt601` unless you specifically need `bt709` output.

### 3. Look at every contact sheet

`<work>/sheets/<video>.jpg`: each tile shows the whole frame and a **100 % crop** of its sharpest region, with its id (`<video>#<n>`), time, sharpness, jev and score. Kept frames have green borders; alternates are grey. Open each sheet and drop frames that are soft at 100 %, mid-blink, awkward, or duplicates. Swap in a better alternate where there is one:

```sh
mise exec -- python $H mark output/highlights-work/<folder> --drop <id> … --keep <id> …
```

`mark` redraws the touched sheets. A live photo must keep at least one frame.

### 4. Export

```sh
mise exec -- python $H export output/highlights-work/<folder>            # dry run
mise exec -- python $H export output/highlights-work/<folder> --apply
```

The dry run lists every `<basename>-fN.jpg` with its capture time, and the outcome of every other video: `reviewed-none` (nothing worth keeping), `skipped-lowres`, `already-exported` or `error`. The export stops with nothing written if a live photo has no kept frame, or if a video already has `-f*.jpg` files (`--skip-existing` records those as `already-exported` instead). Files are created exclusively, so nothing is overwritten. The JPEG bytes are the burst frame plus an inserted EXIF segment, with no re-encode. With `--apply`, the export writes `<work>/export-<stamp>.json`, even when no new photo was written; report its path.

### 5. Verify (required before any move)

```sh
mise exec -- python $H verify output/highlights-work/<folder>/export-<stamp>.json
```

For every photo, verify checks:

- the sha256 is unchanged since export;
- **ffprobe** reads one mjpeg stream at the recorded size;
- **Pillow**'s EXIF reader (independent of piexif) finds every tag above with the expected value, and no Make/Model that was not copied from the source;
- **rename-media's own parser** (`exif-times.js`) reads the same instant to the millisecond, which also proves later renames will sort these photos correctly;
- the mtime equals the capture time (within 2 s, the resolution of FAT/exFAT; EXIF holds the exact time);
- names are contiguous `-f1..-fN` in time order;
- photos from an earlier run (`already-exported`) exist and carry a zoned EXIF time.

It also re-scans the source folder and fails if any live photo has no `<basename>-f*.jpg` in the export folder, from this run or an earlier one. It writes `export-<stamp>.verify.json` and exits non-zero on any problem.

### 6. Move consumed long videos

```sh
bun $C output/highlights-work/<folder>/export-<stamp>.json            # dry run
bun $C output/highlights-work/<folder>/export-<stamp>.json --apply
```

The script refuses to run unless the verify report passed on this exact manifest (sha256). It then re-checks, independently:

- each photo exists, and rename-media reads its recorded time;
- each video is still long: ffprobe gives both durations, they are not both ≤ 5 s, and there are no Live Photo keys.

It moves `media/<rel>` → `output/consumed/<rel>` (`--base`, `--to`). "Consumed" means every long video the manifest records as `exported`, `reviewed-none`, `skipped-lowres` or `already-exported`, which matches how this workspace has cleared `media/` so far. `--only-with-photos` moves only `exported` and `already-exported` videos. Same-name sidecars (`x.lrv`, `x.srt`, `x.mp4.xmp`, …) stop the run unless `--with-sidecars` moves them along. Existing targets are never overwritten, and a move that fails part-way rolls back. The script writes `output/consumed/consume-videos-<stamp>.json`, with paths relative to its own folder so undo still works after the drive remounts; report it. Videos already moved by an earlier run are listed as skipped.

Show the person the dry run and move only after they confirm, unless they already said to go ahead.

**Undo:**

```sh
bun $C --undo output/consumed/consume-videos-<stamp>.json
```

### 7. Flatten the media folder and move highlights in

Run this **after** Step 6 (`consume-videos.js --apply`), since `consume-videos.js` checks the pre-flatten paths and verifies exported photos in `output/highlights/<folder>/`:

```sh
bun $F --manifest output/highlights-work/<folder>/export-<stamp>.json            # dry run
bun $F --manifest output/highlights-work/<folder>/export-<stamp>.json --apply
```

To flatten nested subfolders without moving highlights (or to move highlights that were verified outside this pipeline):

```sh
bun $F media/<folder> --no-highlights [--apply]
bun $F media/<folder> --allow-unverified [--apply]
```

The script flattens every nested subfolder under `media/<folder>/` (for example `insta360/`, `phone/`) into `media/<folder>/`, removes the emptied subfolders (cleaning stray `.DS_Store` files inside otherwise-empty directories), and moves the verified highlights from `output/highlights/<folder>/` into `media/<folder>/` (removing `output/highlights/<folder>/` once empty). Moving highlights requires `--manifest` (unless `--allow-unverified` is passed explicitly): it refuses unless the verify report passed on that exact manifest, every file in the highlights folder is marked `ok`, and consumable long videos have already been moved by Step 6 (override with `--allow-unconsumed`).

It checks every destination case-insensitively before moving anything and stops on any collision or AppleDouble (`._*`) file, rolling back on a mid-run failure. It writes `output/consumed/flatten-media-<stamp>.json` with relative paths so the entire flatten + highlight move can be reversed.

Show the person the dry run and apply only after they confirm, unless they already said to go ahead.

**Undo:**

```sh
bun $F --undo output/consumed/flatten-media-<stamp>.json
```

## Notes

- Work folders hold full-resolution burst JPEGs (the 3 sharpest per burst; `--keep-bursts` keeps them all). Delete `output/highlights-work/<folder>` once the person is happy with the export.
- Everything about a frame is recorded in `candidates.json`: PTS, offset, sharpness, jev answers, crop box and capture time.
- 360 `.insv` files are not handled; export a reframed MP4 first.
