---
name: footage-montage
description: Cut a recap video from a folder of real footage and photos - a trip, a birthday, a family day, a vlog or highlight reel (旅行视频, 生日视频, 家庭视频, vlog, 「剪一个…的视频」, 「用 media/… 里的素材做视频」). Gives the footage side of the job - an inventory with contact sheets, a pick plan, clip and photo preparation (HDR to SDR, portrait, orientation, levelled sound), a short check summary, the render and delivery rules - and builds the film with HyperFrames. Read /hyperframes as well for the composition contract. Not for motion graphics without footage, or for a single cut or trim (/ffmpeg-skill).
---

# Footage montage

A recap film from `media/<folder>`: look at everything, pick, prepare, compose in HyperFrames, check, render, deliver. Read `/hyperframes` for how compositions are written; this skill covers what it does not. Run every command from the repository root; the HyperFrames commands that must run inside the project are wrapped in `( cd … )` so the shell stays at the root. Never write into `media/`.

## 1. Look at everything

```sh
mise exec -- python .agents/skills/footage-montage/scripts/montage.py overview media/<folder>
```

It writes `output/<folder>-overview/overview.md` (counts per day, every video with its length, size, HDR and sound) and `sheets/videos-NN.jpg`, `sheets/photos-NN.jpg`. About 1 minute for 80 4K clips. Read `overview.md`, then look at **every** sheet, one image per read, in a later step than the command that made it. Labels are `V<n>` and `P<n>`. For a closer look at one long clip:

```sh
mise exec -- python .agents/skills/ffmpeg-skill/scripts/look.py media/<folder>/<clip> --tiles 6x4 -o output/<folder>-overview/<clip>-sheet.png
```

## 2. Project and facts

```sh
node .agents/skills/hyperframes/scripts/plugin-cli.mjs init output/<name>-project --skip-skills --skill=hyperframes
```

Everything for this film lives in `output/<name>-project/`, never in `/tmp`. Copy `references/FACTS.template.md` to `output/<name>-project/FACTS.md` and fill it **before writing any caption**: who is in the footage, how they are related, places, dates, and what each chosen clip and photo really shows (from the sheet, not from its filename).

- Names, ages and kinship words (姐姐, 妹妹, 外婆, …) come only from the person or from `FACTS.md`. If one is missing, ask once, listing everything you need; until answered, write captions that do not need it (「孩子们」, "the kids").
- Facts stay in the project folder. Never copy them into a skill or another committed file.

## 3. Pick plan

Tell the person the structure (acts or days), the target length and the aspect ratio, then write `output/<name>-project/plan.json` after `references/plan.example.json`:

- `clips[]`: `id`, `src`, `in`, `out` (seconds in the source); `fit` is `contain` (default: whole picture, a portrait clip stays portrait) or `cover` (fills the frame; set `focus` `[x, y]` 0..1 on the subject and check the result); `audio` is `keep` (default) or `mute`.
- `photos[]`: `id`, `src`, `max` (long side, default 2400).

## 4. Prepare the assets

```sh
mise exec -- python .agents/skills/footage-montage/scripts/montage.py prep output/<name>-project/plan.json
mise exec -- python .agents/skills/footage-montage/scripts/montage.py overview output/<name>-project/assets --out output/<name>-project/review
```

`prep` writes `assets/clips/<id>.mp4` (H.264 SDR at the plan's frame rate, HLG/PQ tone-mapped, a keyframe every second, sound levelled to about -20 LUFS with short fades) and `assets/photos/<id>.jpg` (upright, sRGB), plus `assets/prep-report.json` with each clip's real length. Look at the review sheets: every `cover` crop keeps heads and subjects. Redo items with `--only <id> …` after editing the plan.

## 5. Compose

- Write each HTML file with the write tool, one file per call, one scene per sub-composition. Never generate HTML from a script or an inline Python string.
- A `<video>`'s `data-duration` is at most its length in `prep-report.json`. A portrait clip or photo in a landscape frame uses `object-fit: contain` (over a blurred or solid ground), or `cover` with an `object-position` you checked on a snapshot; never a blind centre crop.
- Chinese text: declare system fonts once per file, no font files in the project. Lint warns `font_face_local_only`; that is expected for a render on this Mac.

  ```css
  @font-face { font-family: "CJK Sans"; src: local("PingFang SC Semibold"), local("PingFang SC"); font-weight: 600; }
  @font-face { font-family: "CJK Serif"; src: local("Songti SC Bold"), local("Songti SC"); font-weight: 700; }
  ```
- Music: run `(cd output/<name>-project && node ../../.agents/skills/hyperframes/scripts/plugin-cli.mjs auth status)`. Signed in: get a track through `/media-use`. Not signed in and no music file given: ask the person to sign in or to supply a track, or to say the film goes out with footage sound only. Say which it was in the delivery note.

## 6. Check and look

```sh
mise exec -- python .agents/skills/footage-montage/scripts/montage.py check output/<name>-project
(cd output/<name>-project && node ../../.agents/skills/hyperframes/scripts/plugin-cli.mjs snapshot --at 3,10.5,18)
```

`check` runs `hyperframes check --json` and prints counts by code and every error with its fix (exit 1 on errors; `--all` lists every warning). Fix every error with edits, not rewrites. Look at the snapshot contact sheet for each scene: captions readable and true to `FACTS.md`, nobody cropped.

## 7. Render, verify, deliver

```sh
(cd output/<name>-project && node ../../.agents/skills/hyperframes/scripts/plugin-cli.mjs render --quality delivery --max-bitrate 12M -o ../.<name>.render.mp4)
mise exec -- python .agents/skills/ffmpeg-skill/scripts/loudness.py output/.<name>.render.mp4 -I -16 -o output/.<name>.tmp.mp4
mise exec -- python .agents/skills/ffmpeg-skill/scripts/check.py output/.<name>.tmp.mp4 --content --lufs -16
mise exec -- python .agents/skills/ffmpeg-skill/scripts/probe.py output/.<name>.tmp.mp4 --field video.sample_aspect_ratio
mise exec -- python .agents/skills/ffmpeg-skill/scripts/look.py output/.<name>.tmp.mp4 --tiles 6x4 -o output/<name>-project/review/final-sheet.png
mv output/.<name>.tmp.mp4 output/<name>.mp4
```

- Without `--max-bitrate`, footage renders at 20 to 30 Mbps. The pixel aspect must read `1:1`. Read the `frozen`, `black`, `silence` and `dropouts` rows of `check.py` and look at the final sheet before the `mv`.
- Deliver only by `mv` from the temporary name, and only after the checks. A re-render goes to the next free name (`<name>-v2.mp4`, …) unless the person said to replace the file; never copy over a file they may be playing. Delete the `.render.mp4`.
- After **every** render, send a final message: path, length, size, what changed, music or none, and anything a check flagged.
- A 剪映 / CapCut draft: `.agents/skills/hf2capcut/scripts/export-draft.js` (see `/hf2capcut`).

## Limits

- HEIC is read through `sips` (macOS). Tested on a HEIC made by `sips`, not yet on an iPhone original.
- `local()` fonts render only on a machine that has them.
- `check.py` has no preset for 视频号, 抖音 or B站; use the probe lines above for those.
