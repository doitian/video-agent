---
name: video-highlights
description: Pull the best still photos out of a folder of videos before photo editing - highlight frames from long 4K clips and at least one frame from every live photo (a movie of 5 s or less) - as <basename>-f1.jpg, -f2.jpg, … with exact EXIF capture times, then clear the folder for editing - long videos to output/consumed/, nested subfolders flattened, highlights moved in. Use when the person asks for highlight stills, frame grabs or photos from videos or live photos, or to clear processed videos out of a media folder.
---

# Video highlights

The person gives a **folder** of videos, usually one `rename-media` has already sequenced (`media/2611-f-chengdu`). Run every command from the repository root. `<folder>` below is that folder's base name.

Frames are picked by the radius/jev decision model through Pi and checked by you on contact sheets. How it works, and what each check covers: `references/internals.md`.

## Rules

- The only step that changes `media/` is `finish.js --apply`. It **moves** files (long videos out, nested files up, highlights in), never deletes or edits one, and writes an undo manifest. Show the person its dry run first and apply only after they confirm, unless they already said to go ahead.
- Nothing is ever overwritten. Live photos and videos in error are never moved.
- Do not skip `verify`: `finish.js` refuses without a passing report for the exact manifest.

## Kinds of video

| kind | test | gets |
|---|---|---|
| live | Apple Live Photo metadata, or format **and** video-stream durations both ≤ 5 s | at least 1 frame, at native size |
| long | longer than 5 s and at least 3840x2160 (either orientation; `--min-res` changes it) | 0 to 3 frames |
| long, skipped-lowres | long but smaller | no frames; still moved by `finish.js` |
| unknown / error | no duration, no creation time, ffprobe failure | nothing; report it |

## Steps

### 0. Once per machine

```sh
mise exec -- uv pip install -r .agents/skills/video-highlights/requirements.txt
bun .agents/skills/video-highlights/scripts/jev-score.js --check
```

The check sends no request. If it fails, tell the person (it names the fix, usually `/login radius` in Pi).

### 1. Scan (read-only)

```sh
mise exec -- python .agents/skills/video-highlights/scripts/highlights.py scan media/<folder>
```

Report the counts per kind and status, the zone, and anything in error. Add `--tz <IANA zone>` if the footage was shot in another time zone from this Mac's. If a clip group's start/end verdict says `AMBIGUOUS`, ask the person which it is and pass `--creation-time start` or `end`.

### 2. Candidates

```sh
mise exec -- python .agents/skills/video-highlights/scripts/highlights.py candidates media/<folder>
```

This takes about as long as the footage itself (a 35 s clip took 45 s), so run it in the background or with a long timeout. It writes `output/highlights-work/<folder>/` and can be re-run: finished videos are skipped (`--redo --only <basename> …` re-does some).

If jev stops answering, the run waits and retries by itself for up to about 12 minutes (the provider's outages usually last a few minutes), then stops with an error and keeps what is finished. Re-run the same command later; it continues where it stopped. Only if the person agrees to choose every frame by hand, add `--no-jev`: long videos then keep nothing automatically.

### 3. Look at every contact sheet

Open each `output/highlights-work/<folder>/sheets/<video>.jpg`. Each tile shows the whole frame and a 100 % crop of its sharpest region, with its id, time and score. Green = kept, grey = alternate. Drop kept frames that are soft at 100 %, mid-blink, awkward or duplicates, and keep a better alternate where there is one:

```sh
mise exec -- python .agents/skills/video-highlights/scripts/highlights.py mark output/highlights-work/<folder> --drop '<id>' … --keep '<id>' …
```

Quote the ids (they contain `#`). A live photo must keep at least one frame. If almost nothing or almost everything is green across the folder, say so: `--min-score` (default 0.5) may need adjusting for this footage.

### 4. Export

```sh
mise exec -- python .agents/skills/video-highlights/scripts/highlights.py export output/highlights-work/<folder>            # dry run
mise exec -- python .agents/skills/video-highlights/scripts/highlights.py export output/highlights-work/<folder> --apply
```

Photos go to `output/highlights/<folder>/`. The last lines print the manifest path, `output/highlights-work/<folder>/export-<stamp>.json`, and the next command. If a video already has `-f*.jpg` files the export stops; `--skip-existing` records those as already exported instead.

### 5. Verify

```sh
mise exec -- python .agents/skills/video-highlights/scripts/highlights.py verify output/highlights-work/<folder>/export-<stamp>.json
```

It must end with `PASSED`. Otherwise fix what it lists and export again.

### 6. Finish: clear the folder for photo editing

```sh
bun .agents/skills/video-highlights/scripts/finish.js output/highlights-work/<folder>/export-<stamp>.json            # dry run
bun .agents/skills/video-highlights/scripts/finish.js output/highlights-work/<folder>/export-<stamp>.json --apply
```

In one go: long videos move to `output/consumed/<folder>/…`, files left in nested subfolders (`insta360/`, `phone/`) move up into `media/<folder>/`, the verified highlights move from `output/highlights/<folder>/` into `media/<folder>/`, and emptied subfolders are removed. Report the undo manifest it prints (`output/consumed/finish-<stamp>.json`).

- It stops, with nothing moved, on any name collision, sidecar (`x.lrv`, `x.srt`; `--with-sidecars` moves them along) or unverified file. Report the problem lines; do not work around them.
- `--keep-videos` leaves the long videos in place; `--only-with-photos` moves only the videos that gave photos.
- To flatten a folder that has no highlights: `bun .agents/skills/video-highlights/scripts/finish.js media/<folder> --flatten-only [--apply]`.
- Undo: `bun .agents/skills/video-highlights/scripts/finish.js --undo output/consumed/finish-<stamp>.json`.

## Notes

- Delete `output/highlights-work/<folder>` once the person is happy with the photos; it holds full-resolution burst frames.
- 360 `.insv` files are not handled; export a reframed MP4 first.
