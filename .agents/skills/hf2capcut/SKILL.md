---
name: hf2capcut
description: Export a HyperFrames project as an editable 剪映专业版 (JianYing) or CapCut draft. One script flattens the sub-compositions, copies the media, converts with hf2capcut through bunx, fixes text size and position, and verifies the draft. Use to hand a project or timeline to those editors (「导出剪映工程」「导出到剪映 / CapCut」), not to export a rendered video.
---

# HyperFrames to 剪映专业版 / CapCut

Use one script, from the repository root. It needs Bun and FFmpeg.

```sh
bun .agents/skills/hf2capcut/scripts/export-draft.js <project-dir> --dry-run       # the plan and its problems; writes nothing
bun .agents/skills/hf2capcut/scripts/export-draft.js <project-dir> --render auto   # write and verify the draft
```

`<project-dir>` holds the HyperFrames `index.html`, for example `output/trip-project`. Exit code 0 means the draft was written and verified. Any other code means no draft was left behind: read the `problem:` lines, fix the project or the options, and run again.

Never run `bunx github:vasanthsreeram/hf2capcut convert index.html` yourself. The converter ignores `data-composition-src`, so a project built from sub-compositions converts to a draft with no footage, and it reports success.

## What becomes what

| In the project | In the draft |
|---|---|
| `<video>`, `<audio>`, `<img>` clips, at any depth of sub-composition | editable clips at their absolute times, with `data-media-start` as the trim and `data-volume` / `muted` as the volume |
| a clip that is one run of text (a caption, a badge) | an editable text clip; size, position, colour, background, stroke and shadow come from inline styles and simple CSS rules (`.class`, `#id`, tag) |
| any other clip: a title card, a photo spread, anything with an image, a shape or several text blocks | a **graphic**: a silent video cut from a render |

Animations, fades, speed changes (`data-playback-rate`) and fonts are not converted. The script prints a `warning:` for dropped fades and speed changes, for text with no size or position it could read, and for footage that is not the canvas shape; pass the warnings on.

## Graphics need a render

When the dry run lists graphics, choose one:

- `--render auto` renders the project once with the editable text hidden and cuts the graphics from that. Use this by default. It takes about as long as a normal render.
- `--render <finished.mp4>` cuts them from a render you already have. If a caption plays during a graphic it would show twice (burnt in and editable), so the script stops; `--allow-baked-text` accepts that.
- `--skip-graphics` leaves them out and leaves gaps.

To override the choice for one clip, put `data-draft="graphic"` (cut it from the render) or `data-draft="skip"` (leave it out) on it.

## Where the draft goes

- Default: `output/<name>-jianying` (`-capcut` for CapCut). Pass `--out <dir>` for another place, such as the editor's drafts folder when the person names it.
- The script never writes into an existing folder. Pick a new name instead.
- The editor shows a draft whose folder sits inside one of its drafts locations, and opens it in place. The folder's name is the draft's name. If the person does not see the draft, ask where their drafts location is and export again with `--out <that folder>/<name>`.
- Media paths in the draft are absolute paths into `<draft>/Resources`. Moving or renaming the folder later breaks them, so export straight to the final place.
- Once the editor has opened a draft it encrypts the draft files. A draft cannot be patched or re-exported in place after that: to change something, change the project and export to a new folder.

## Target editor

`--capcut lv` is 剪映 / JianYing and `--capcut cc` is CapCut International. Without the option the script picks the editor installed on this Mac, and 剪映 when it finds neither. If the person says "CapCut" but has 剪映专业版 installed, ask which one they will open.

## Report

Give the draft path, the target editor, the segment counts the script printed, every warning, and which graphics were cut from a render and are therefore not editable. The script checks structure only: timings, media paths, text sizes in the editor's units. It cannot see the editor. Say that the look of the text is unconfirmed until the person opens the draft, and ask them to check one caption. `--font-scale <n>` multiplies every text size if they want it larger or smaller.

## Other inputs

- A flat timeline (one HTML file with every clip at the top level) exports the same way: give the script the file instead of the folder.
- `scripts/fix-text-styles.js <timeline.html> <draft-dir>` is the text step alone. It reads inline `style` attributes only and exits non-zero when a text segment is unmatched, empty or uses a unit it cannot read. The export script already runs it.

Upstream converter: [hf2capcut README](https://github.com/vasanthsreeram/hf2capcut#readme).
