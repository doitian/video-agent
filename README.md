# video-agent

A workspace for an AI agent to cut and edit videos from natural-language instructions. I mainly use [Pi](https://github.com/earendil-works/pi) or [Codex](https://github.com/openai/codex) in this repo.

## Skills

- [Hyperframes](https://github.com/heygen-com/hyperframes): HTML-based video compositions, animation, and rendering. All 9 published skills are bundled: `/hyperframes` is the entry point and routes to its own references plus `/hyperframes-cli`, `/hyperframes-registry`, `/media-use`, `/reverse-any-video`, `/style-sampling`, `/slideshow`, `/figma` and `/remotion-to-hyperframes`.
- [Remotion](https://github.com/remotion-dev/skills): React-based video composition skills. All 14 published skills are bundled; `/remotion-best-practices` routes to the rest.
- [FFmpeg skill](https://github.com/kajisho5/ffmpeg-skill): local cutting, joining, reframing, audio editing, and export verification.
- [footage-montage](.agents/skills/footage-montage/SKILL.md): recap videos from a folder of footage and photos, built with HyperFrames. `montage.py overview` makes an inventory and contact sheets, `prep` cuts clips and converts photos from a plan (HDR to SDR, portrait, orientation, levelled sound), and `check` summarises `hyperframes check`. Needs mise's Python (Pillow), FFmpeg, Bun and macOS `sips` for HEIC.
- [hf2capcut](.agents/skills/hf2capcut/SKILL.md): `bun .agents/skills/hf2capcut/scripts/export-draft.js <project-dir> --render auto` exports a HyperFrames project as a verified 剪映专业版 / CapCut draft in `output/<name>-jianying`. It flattens sub-compositions, copies the media, converts with [hf2capcut](https://github.com/vasanthsreeram/hf2capcut) through `bunx` and fixes text size and position. Needs Bun and FFmpeg.
- [rename-media](.agents/skills/rename-media/SKILL.md): renames incoming footage in a folder tree to `<prefix>-0001.ext`, … in capture-time order (EXIF/QuickTime metadata, then filename, then file creation time), with a dry run and an undo manifest. Needs only Bun.
- [video-highlights](.agents/skills/video-highlights/SKILL.md): pulls highlight stills from 4K videos and at least one frame from every live photo, picked by the radius/jev decision model through Pi and checked on contact sheets. They are named `<basename>-fN.jpg` with exact EXIF 2.31 capture times. After the photos are verified, one `finish` step moves the reviewed long videos to `output/consumed/`, flattens nested media subfolders and moves the highlights into the media top folder, with a dry run and a single undo manifest. Needs Bun, mise's Python (Pillow, NumPy, piexif; `requirements.txt` in the skill), FFmpeg and Pi.

Skills are installed in `.agents/skills/`, which both Codex and Pi read — never in the user-level `~/.agents/skills` or any other agent's global skills directory. `skills-lock.json` records the Hyperframes and Remotion skills managed by `bunx skills`; FFmpeg skill is excluded from `bunx skills` (it ships its own installer), and footage-montage, hf2capcut, rename-media and video-highlights are maintained in this repository. Each lock entry's `computedHash` is the hash of the unpatched upstream content, so it does not match the bundled files after the patch step below; the lock is the provenance record, and restoring from it yields unpatched files.

## Setup

Install Bun, Node.js 22.19+, FFmpeg 6.1+ (including `ffprobe`), [mise](https://mise.jdx.dev), and Pi (`pi`), then open this repository in Pi or Codex. The bundled skills are available on the next turn (Pi loads project skills only after you trust the project).

Python comes from mise, not the system: `mise.toml` pins Python 3.14 and uv, mise creates `.venv` with uv from that Python and activates it inside the repository, and it puts `/opt/homebrew/bin` (FFmpeg, `ffprobe`) on `PATH`. Set it up once:

```sh
mise trust
mise install
```

With mise activated in your shell, `python` in this repository is `.venv/bin/python`; otherwise prefix commands with `mise exec --`. Add Python packages with `uv pip install` into that venv, never with the system `pip`.

To reinstall or update the skills in this project:

```sh
bun scripts/update-skills.js
```

Hyperframes and Remotion are installed and updated through `bunx skills` and tracked in `skills-lock.json`. FFmpeg skill ships its own installer, so it is deliberately excluded from `bunx skills` and refreshed with `bunx ffmpeg-skill --dir .agents/skills` (project-local, never `~/.agents`).

`bunx skills add` never removes a skill upstream retired, so the script resolves the published set per source and prunes the retired directories and lock entries itself. Upstream folded the former Hyperframes workflow skills (`embedded-captions`, `faceless-explainer`, `general-video`, `motion-graphics`, `music-to-video`, `pr-to-video`, `product-launch-video`, `talking-head-recut`) and five `hyperframes-*` domain skills (`hyperframes-animation`, `hyperframes-audio`, `hyperframes-core`, `hyperframes-creative`, `hyperframes-keyframes`) into the `/hyperframes` references and `/media-use`.

The script then has Pi (`pi -p`) rewrite the bundled files so they never tell an agent to install skills into a user-level directory, and prefer `bunx` over `npx`. That rewrite also makes the HyperFrames CLI launcher refuse every `skills` subcommand and run the CLI with `HYPERFRAMES_SKIP_SKILLS=1`, so the CLI itself neither installs skills globally nor prints its own refresh prompt. Afterwards the script checks both properties and fails if either is missing:

```sh
bun scripts/update-skills.js --verify
```

To run the installs by hand:

```sh
bunx skills add heygen-com/hyperframes --skill '*' -a codex --copy -y
bunx skills add remotion-dev/skills --skill '*' -a codex --copy -y
bunx ffmpeg-skill --dir .agents/skills
```

This installs all 9 published Hyperframes skills and all 14 Remotion skills into `.agents/skills/` as real files (`--copy`, not symlinks). It resolves the skills.sh registry blob, which can lag upstream `main` by hours; the docs' freshness command (`npx hyperframes skills update`) writes user-level skills for every detected agent, so it is not used here. Running these by hand gives an unpatched tree: no prune, and the bundled files still carry the upstream install prompts and `npx`. Use `scripts/update-skills.js` instead.

To delete those global copies (Claude, Gemini, Codex, and other agent skill dirs) without touching this repo:

```sh
bun scripts/cleanup-global-skills.js          # add --dry-run to preview
```

The Remotion skills and a few HyperFrames extras (`figma`, `hyperframes-registry`, `remotion-to-hyperframes`, `reverse-any-video`, `slideshow`, `style-sampling`) are optional. To keep them out of the skill list that Pi and Claude Code load in this folder:

```sh
mise run skills:off            # hide all of them; or: mise run skills:off remotion
mise run skills:on             # show them again
mise run skills:status
```

The tasks only edit `.pi/settings.json` (`"skills": ["!name"]`) and `.claude/settings.json` (`"skillOverrides"`); the skill files stay in place and `scripts/update-skills.js` is unaffected. Open sessions keep their list until restarted. Commit the two files to make the current state the default for the repository.

Check local editing capabilities:

```sh
mise exec -- python .agents/skills/ffmpeg-skill/scripts/_contract.py doctor --json
```

Check each tool's `usable` result. On Windows, the default-font `drawtext` check may fail; text graphics can require an explicit font file.

Keep footage in `media/` and renders in `output/` (both ignored by Git). For example:

> Cut media/interview.mp4 to keep 00:45-03:10 and 05:00-06:30, join the segments, and save output/interview-cut.mp4. Preserve the original and verify the result.

## License

Project-owned files are licensed under the [Mozilla Public License 2.0](LICENSE). Bundled third-party skills retain their upstream licenses: Hyperframes is Apache-2.0 (see `third-party/hyperframes-LICENSE`), and FFmpeg skill is MIT (see `third-party/ffmpeg-skill-LICENSE`). The bundled skill files are modified copies of upstream: `scripts/update-skills.js` rewrites them after every install.
