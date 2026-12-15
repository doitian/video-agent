# AGENTS.md

This repository is a workspace for cutting and editing videos from natural-language instructions. It holds agent skills and a few helper scripts, not an application. See `README.md` for the full setup.

## Media

- Source footage lives in `media/` and renders go to `output/`. Both are ignored by Git.
- Never modify, overwrite or delete a file in `media/`. Write every result to a new file in `output/` (or the path the person names).
- The one exception is `video-highlights`: its `finish.js --apply` moves long videos from `media/` to `output/consumed/`, flattens nested subfolders inside a media top folder and moves the verified highlights into that top folder (never deleting or editing media files). It runs only after the exported photos pass `verify` and the person has seen the dry run, and it writes an undo manifest.
- Verify each render before reporting it done: probe it (duration, streams, resolution) and check it against the request. Use the FFmpeg skill's `probe.py` and `check.py`; a plain `ffprobe` is fine for one quick read.

## Skills

- Skills live in `.agents/skills/` and are project-local. Never install skills into `~/.agents/skills` or any other user-level or agent-global skills directory.
- Never install, refresh or check skills through the HyperFrames CLI or the `skills` CLI (`hyperframes skills …`, `skills add …`, `skills update …`): they write user-level copies. Pass `--skip-skills` to `hyperframes init`.
- The person refreshes skills with `bun scripts/update-skills.js` from the repository root. Run it only when asked: it reinstalls every skill and runs Pi to patch them.
- For probing, contact sheets, cuts, loudness and delivery checks, use the FFmpeg skill's scripts (`probe.py`, `look.py`, `cut.py`, `loudness.py`, `check.py`) before writing your own `ffmpeg` command. Run raw `ffmpeg`/`ffprobe` only for what no script covers, and never hide its stderr.
- The Hyperframes, Remotion and FFmpeg skills are patched upstream copies that the update script overwrites. Do not hand-edit them; change the patch prompt in `scripts/update-skills.js` instead. `footage-montage`, `hf2capcut`, `rename-media` and `video-highlights` belong to this repository and can be edited directly.

## Working on a video

- For a recap from a folder of footage and photos (a trip, a birthday), start with the `footage-montage` skill. Build each project under `output/<name>-project`, never in `/tmp`.
- Names, ages and family relationships in captions come only from the person or the project's `FACTS.md`. Never guess them from a filename or a picture.
- Read or view a file in a later step than the command that creates it, not in the same batch.
- Deliver a render by writing to a temporary name and moving it into place. Never copy over a file the person may be playing.
- An editable 剪映 / CapCut draft goes through `.agents/skills/hf2capcut/scripts/export-draft.js`.

## Tooling

- Use Bun: `bun` to run scripts and `bunx` instead of `npx`. Do not use `npm` or `npx`.
- Python comes from mise, never the system interpreter. Where a bundled skill writes `python3 …`, run `mise exec -- python …`. `mise.toml` pins Python 3.14 and uv, and mise creates and activates `.venv`. Run Python as `mise exec -- python …` unless your shell already has mise activated (then `python` is `.venv/bin/python`).
- Install Python packages with `uv pip install` into `.venv`. Never use the system `pip`, and never install packages globally.
- FFmpeg and `ffprobe` come from Homebrew; `mise.toml` puts `/opt/homebrew/bin` on `PATH`, so run them through `mise exec --` if a bare shell cannot find them. After a missing-tool or FFmpeg error (not at the start of a task), check what the local build supports with `mise exec -- python .agents/skills/ffmpeg-skill/scripts/_contract.py doctor --json`.

## Repository conventions

- Files use LF line endings (`.gitattributes`).
- Commit only when the person asks. Commit messages are short, lowercase and imperative, matching `git log`.
- Reports to outside services (an upstream issue, a forum post) carry no personal details: no names, family facts, footage or absolute paths.
- Project-owned files are MPL-2.0. Keep the third-party license files in `third-party/` when touching bundled skills.
