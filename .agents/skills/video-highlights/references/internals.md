# Video highlights: how it works

Background for `SKILL.md`. Read it when a result looks wrong or an option needs choosing; the steps in `SKILL.md` do not need it.

## Capture time

- **Start of recording:** `com.apple.quicktime.creationdate` if present (it carries the phone's offset, e.g. `+0800`), else `creation_time` (UTC).
- **Start or end?** Some cameras stamp `creation_time` when recording stops. `scan` checks each clip group (same folder and device) against the gaps between consecutive clips. If treating the stamp as the start makes clips overlap, it is the end, and the other way round. It prints the verdict and the evidence. `--creation-time start|end` forces the mode.
- **Frame time:** start + (frame PTS − video stream `start_time`). The PTS comes from ffmpeg `-copyts` + `showinfo` on the frame that was actually written.
- **Zone:** the Apple offset when present; otherwise `--tz` (an IANA name), else `$TZ`, else this Mac's zone. Insta360 files carry only UTC, so pass `--tz` when the footage was shot in another zone from the Mac's.
- **EXIF written:** IFD0 `Orientation=1` (rotation is already applied to the pixels) and `DateTime`. Exif IFD: `ExifVersion 0231`, `DateTimeOriginal`, `DateTimeDigitized`, `OffsetTime*`, `SubSecTime*` (ms), `ColorSpace=1`, `PixelXDimension` and `PixelYDimension`. The file's mtime is also set to the capture instant. No Make/Model is written unless `--copy-make-model` copies the video's own tags.

## How candidates are chosen

Per long video:

1. **Coarse sampling.** Keyframes only (`-skip_frame nokey`) as 960 px previews. If keyframes come less than every 4 s, it falls back to one frame every `--coarse-step` seconds, decoded with VideoToolbox (software if that fails).
2. **Coarse scoring.** 60 % of the previews (at least 8, at most 40) are scored by radius/jev: the video is cut into that many equal stretches and the sharpest preview of each is sent, so every part of a long video is looked at. They are scored through Pi's `ModelRuntime.create()` → `classify()`. Answers are cached in `<work>/jev-cache.jsonl`, keyed by image bytes, so a re-run costs nothing for frames it has seen.
3. **Bursts.** 1 per 15 s, 2..8 per video, at least `--min-gap` apart, centred on the best previews. Each burst decodes every frame within ±0.4 s at full resolution with its native PTS. The first 0.1 s of a clip is ignored because encoders leave grain there.
4. **Refine.** The 3 sharpest frames per burst are re-scored by jev with two images: the whole frame and a 100 % native crop of the sharpest region.
5. **Selection.** The best frame of each burst, at or above `--min-score`, not a near-duplicate (dHash), up to `--max-per-video`. The exported JPEG is the burst frame itself.

Live photos skip steps 1–3: one burst covers the whole clip, and the best frame is always kept.

## Score

The score is jev's `highlight` level (0 Unusable … 4 Excellent) scaled to 0..1, reduced by up to 15 % when jev's `sharp` answer says the subject is soft. The default `--min-score 0.5` is the middle level (2 of 4) for a sharp frame, and a little above it for a soft one. jev's `flawed` answer is recorded but not scored: on real handheld footage it was true for 9 frames in 10.

A frame jev did not score has score 0. With `--no-jev`, or after a failed request, a long video keeps nothing automatically and a live photo keeps its sharpest frame. Failed requests are retried after waits of 30, 60, 120, 240 and 300 s. If jev still answers none of them, `candidates` stops and leaves that video for the next run; if it answers some, the rest stay unscored and the run prints how many.

The default was set on one real folder: 66 long 4K action-camera clips of one trip, of which the person had kept a frame from 14 by hand. With `0.5`, 11 of those 14 videos keep a frame and 7 of the other 52 do (33 frames kept in all). With `0.55` it is 6 of 14 and 3 of 52; with `0.45`, 13 of 14 and 17 of 52. The best frame of a video scored 0.21–0.62, so a small change in the threshold moves many videos. At the frame level the match is looser: half of the hand-picked moments had a candidate within 1 s, and three more within 2.5 s. The contact sheets are the real check: the threshold only sets which tiles start green. On other footage (another camera, indoor light), look at how many videos keep a frame and adjust.

Step 2 used to send the 40 sharpest previews overall. In clips of 1.5–5 minutes they sat in one or two scenes, and four of the hand-picked moments were never scored. Sending the sharpest preview of each stretch put a candidate within 2.5 s of three of those four (two of them kept). These numbers come from the earlier step 2 except for the seven clips that were re-run.

## Colour

SDR uses `scale=in_range=tv:out_range=pc:in_color_matrix=<source>:out_color_matrix=bt601,format=yuvj420p` (`-q:v 2`, `--quality 1` for `-q:v 1`). HLG/PQ (iPhone Dolby Vision 8.4 clips) is tone-mapped with `zscale` + `tonemap=hable`. ffmpeg auto-rotates, so portrait clips come out portrait.

JPEG (JFIF) readers such as Pillow, browsers and Photos always decode YCbCr as BT.601, whatever the source video used. In a synthetic round trip, a video pixel of true RGB (190,61,30) came out as (190,61,29) with the default `--jpeg-matrix bt601`, but as (180,53,34) with `bt709`.

## What verify checks

For every photo: the sha256 is unchanged since export; ffprobe reads one mjpeg stream at the recorded size; Pillow's EXIF reader (independent of piexif) finds every tag with the expected value and no Make/Model that was not copied from the source; rename-media's own parser (`exif-times.js`) reads the same instant to the millisecond; the mtime equals the capture time within 2 s; names are contiguous `-f1..-fN` in time order; photos from an earlier run exist and carry a zoned EXIF time. It re-scans the source folder and fails if any live photo has no `<basename>-f*.jpg`.

## What finish checks

`finish.js` refuses unless the verify report passed on exactly this manifest (sha256). It then checks again that each photo exists and rename-media reads its recorded time, and that each video it would move is still long (ffprobe gives both durations, not both ≤ 5 s, no Live Photo keys). Before moving anything it checks every destination, without regard to case, and stops on any collision, any AppleDouble (`._*`) file in a subfolder, any file in the highlights folder that the verify report does not list, and any same-name sidecar (`x.lrv`, `x.srt`, `x.mp4.xmp`) unless `--with-sidecars` moves it along. A move that fails part-way rolls back. The undo manifest stores paths relative to its own folder, so undo still works after the drive remounts. `--undo` also reads the manifests of the earlier `consume-videos.js` and `flatten-media.js`.
