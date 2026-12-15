#!/usr/bin/env python3
"""Helpers for cutting a recap video from a folder of footage and photos.

Run with mise's Python from the repository root:

  mise exec -- python .agents/skills/footage-montage/scripts/montage.py <command> ...

Commands:
  overview <folder>   inventory of every video and photo under a folder (capture
                      time, length, size, orientation, HDR, sound) plus labelled
                      contact sheets; reads the folder, writes only to --out
  prep <plan.json>    cut the clips and convert the photos a plan lists into
                      <project>/assets/, ready for HyperFrames: H.264 SDR at the
                      frame rate, a keyframe every second, levelled sound,
                      upright sRGB JPEGs
  check <project>     run `hyperframes check --json` in a project and print a
                      short summary (counts by code, every error in full)

Sources are never written to. ffmpeg's own error text is always shown.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from PIL import Image, ImageCms, ImageDraw, ImageFont, ImageOps

SCRIPTS = Path(__file__).resolve().parent
SKILLS = SCRIPTS.parents[1]
REPO = SCRIPTS.parents[3]
RENAME_MEDIA = SKILLS / "rename-media" / "scripts" / "rename-media.js"
HYPERFRAMES_CLI = SKILLS / "hyperframes" / "scripts" / "plugin-cli.mjs"

VIDEO_EXT = {".mp4", ".mov", ".m4v"}
HEIF_EXT = {".heic", ".heif"}
PHOTO_EXT = {".jpg", ".jpeg", ".png", ".webp", ".tif", ".tiff"} | HEIF_EXT
HDR_TRANSFERS = {"arib-std-b67": "HLG", "smpte2084": "PQ"}
TONEMAP = ("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,"
           "zscale=t=bt709:m=bt709:r=tv")
LABEL_FONTS = ["/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/STHeiti Medium.ttc",
               "/System/Library/Fonts/Hiragino Sans GB.ttc", "/Library/Fonts/Arial Unicode.ttf"]


def die(message: str, code: int = 1):
    print(f"error: {message}", file=sys.stderr)
    sys.exit(code)


def tool(name: str) -> str:
    path = shutil.which(name) or (f"/opt/homebrew/bin/{name}" if Path(f"/opt/homebrew/bin/{name}").exists() else None)
    if not path:
        die(f"{name} not found on PATH; run through `mise exec --` (see AGENTS.md)")
    return path


def run(cmd: list, **kw) -> subprocess.CompletedProcess:
    return subprocess.run([str(c) for c in cmd], capture_output=True, text=True, **kw)


def last_lines(text: str, n: int = 4) -> str:
    return " | ".join(line.strip() for line in (text or "").strip().splitlines()[-n:])


def inside(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def font(size: int):
    for path in LABEL_FONTS:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                continue
    return ImageFont.load_default(size=size)


# ---------- probing ----------

def probe_video(path: Path) -> dict:
    r = run([tool("ffprobe"), "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path])
    if r.returncode:
        return {"error": f"ffprobe: {last_lines(r.stderr)}"}
    j = json.loads(r.stdout)
    v = next((s for s in j.get("streams", []) if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")), None)
    if not v:
        return {"error": "no video stream"}
    rotation = 0
    for sd in v.get("side_data_list", []):
        if "rotation" in sd:
            rotation = int(round(float(sd["rotation"])))
    w, h = int(v["width"]), int(v["height"])
    if abs(rotation) % 180 == 90:
        w, h = h, w
    num, _, den = (v.get("avg_frame_rate") or "0/1").partition("/")
    fps = float(num) / float(den or 1) if float(den or 1) else 0.0
    duration = float(j.get("format", {}).get("duration") or v.get("duration") or 0)
    return {
        "duration": round(duration, 3),
        "width": w,
        "height": h,
        "fps": round(fps, 2),
        "codec": v.get("codec_name"),
        "hdr": HDR_TRANSFERS.get(v.get("color_transfer")),
        "audio": any(s.get("codec_type") == "audio" for s in j.get("streams", [])),
    }


def open_photo(path: Path, max_side: int | None, tmp: Path) -> Image.Image:
    """Upright RGB image. HEIC/HEIF goes through sips, which keeps the EXIF orientation tag."""
    src = path
    if path.suffix.lower() in HEIF_EXT:
        src = tmp / f"{abs(hash(str(path)))}.jpg"
        cmd = [tool("sips"), "-s", "format", "jpeg", "-s", "formatOptions", "95"]
        if max_side:
            cmd += ["-Z", str(max_side)]
        r = run(cmd + [path, "--out", src])
        if r.returncode or not src.exists():
            raise RuntimeError(f"sips: {last_lines(r.stderr or r.stdout)}")
    with Image.open(src) as im:
        if max_side:
            im.draft("RGB", (max_side, max_side))
        im = ImageOps.exif_transpose(im)
        icc = im.info.get("icc_profile")
        im = im.convert("RGB")
        if icc:
            im.info["icc_profile"] = icc
        return im


def photo_size(path: Path) -> tuple[int, int]:
    if path.suffix.lower() in HEIF_EXT:
        r = run([tool("sips"), "-g", "pixelWidth", "-g", "pixelHeight", path])
        m = re.findall(r"pixel(?:Width|Height): (\d+)", r.stdout)
        if len(m) != 2:
            raise RuntimeError(f"sips: {last_lines(r.stderr or r.stdout)}")
        return int(m[0]), int(m[1])
    with Image.open(path) as im:
        w, h = im.size
        return (h, w) if im.getexif().get(274) in (5, 6, 7, 8) else (w, h)


def capture_times(root: Path) -> dict:
    """Capture time per file from rename-media's dry run (it changes nothing without --apply)."""
    r = run([tool("bun"), RENAME_MEDIA, root, "--json"])
    if r.returncode:
        print(f"warning: capture times unavailable (rename-media: {last_lines(r.stderr)})", file=sys.stderr)
        return {}
    try:
        return {f["from"]: f for f in json.loads(r.stdout).get("files", [])}
    except json.JSONDecodeError as err:
        print(f"warning: capture times unavailable ({err})", file=sys.stderr)
        return {}


# ---------- overview ----------

def grab_frame(path: Path, t: float, hdr: bool, size: tuple[int, int], out: Path) -> str | None:
    vf = (TONEMAP + "," if hdr else "") + f"scale={size[0]}:{size[1]}:force_original_aspect_ratio=decrease"
    r = run([tool("ffmpeg"), "-v", "error", "-y", "-ss", f"{t:.3f}", "-i", path, "-frames:v", "1", "-vf", vf, "-q:v", "4", out])
    if r.returncode or not out.exists():
        return last_lines(r.stderr) or "no frame written"
    return None


def fit_into(cell: Image.Image, im: Image.Image, box: tuple[int, int, int, int]):
    x, y, w, h = box
    im.thumbnail((w, h), Image.LANCZOS)
    cell.paste(im, (x + (w - im.width) // 2, y + (h - im.height) // 2))


def hms(seconds: float) -> str:
    m, s = divmod(int(round(seconds)), 60)
    return f"{m}:{s:02d}"


def video_sheets(videos: list, root: Path, out: Path, frames: int, tmp: Path) -> list:
    cw, ch, label, pad, rows = 1440 // frames, 180, 28, 6, 8
    f_label, f_time = font(18), font(15)
    jobs = []
    for v in videos:
        if v.get("error"):
            continue
        for i in range(frames):
            jobs.append((v, i, v["duration"] * (i + 0.5) / frames))

    def work(job):
        v, i, t = job
        dst = tmp / f"v{v['n']:04d}-{i}.jpg"
        return job, dst, grab_frame(root / v["file"], t, bool(v["hdr"]), (cw - pad, ch), dst)

    grabbed = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        for (v, i, t), dst, err in pool.map(work, jobs):
            grabbed[(v["n"], i)] = (dst, t, err)
            if err:
                v.setdefault("frameErrors", []).append(f"{t:.1f}s: {err}")
                print(f"warning: {v['file']} at {t:.1f}s: {err}", file=sys.stderr)

    sheets = []
    for page in range(math.ceil(len(videos) / rows)):
        chunk = videos[page * rows:(page + 1) * rows]
        sheet = Image.new("RGB", (cw * frames + pad, len(chunk) * (ch + label + pad) + pad), (22, 22, 22))
        draw = ImageDraw.Draw(sheet)
        for r, v in enumerate(chunk):
            y = pad + r * (ch + label + pad)
            if v.get("error"):
                draw.text((pad, y + 4), f"V{v['n']}  {v['file']}  ERROR {v['error']}", fill=(255, 110, 110), font=f_label)
                continue
            facts = [f"V{v['n']}", v["file"], v.get("time", "no time")[:16], hms(v["duration"]), f"{v['width']}x{v['height']}",
                     f"{v['fps']:g}fps", v["hdr"] or "SDR", "sound" if v["audio"] else "silent"]
            draw.text((pad, y + 3), "   ".join(facts), fill=(235, 235, 235), font=f_label)
            for i in range(frames):
                dst, t, err = grabbed[(v["n"], i)]
                x = pad + i * cw
                if err:
                    draw.rectangle([x, y + label, x + cw - pad, y + label + ch], outline=(200, 60, 60), width=2)
                    continue
                with Image.open(dst) as im:
                    fit_into(sheet, im.convert("RGB"), (x, y + label, cw - pad, ch))
                draw.rectangle([x, y + label, x + 58, y + label + 20], fill=(0, 0, 0))
                draw.text((x + 4, y + label + 1), hms(t), fill=(255, 255, 255), font=f_time)
        name = f"videos-{page + 1:02d}.jpg"
        sheet.save(out / name, quality=85)
        sheets.append({"sheet": name, "first": chunk[0]["file"], "last": chunk[-1]["file"], "items": [f"V{v['n']}" for v in chunk]})
    return sheets


def photo_sheets(photos: list, root: Path, out: Path, tmp: Path) -> list:
    cols, rows, cw, ch, label, pad = 6, 5, 240, 220, 38, 6
    f_label = font(15)

    def work(p):
        try:
            im = open_photo(root / p["file"], 480, tmp)
            im.thumbnail((cw - pad, ch), Image.LANCZOS)
            return p, im, None
        except Exception as err:  # noqa: BLE001 - reported on the sheet and in overview.json
            return p, None, str(err)

    with ThreadPoolExecutor(max_workers=6) as pool:
        thumbs = list(pool.map(work, photos))
    sheets = []
    per = cols * rows
    for page in range(math.ceil(len(thumbs) / per)):
        chunk = thumbs[page * per:(page + 1) * per]
        n_rows = math.ceil(len(chunk) / cols)
        sheet = Image.new("RGB", (cols * cw + pad, n_rows * (ch + label + pad) + pad), (22, 22, 22))
        draw = ImageDraw.Draw(sheet)
        for i, (p, im, err) in enumerate(chunk):
            x, y = pad + (i % cols) * cw, pad + (i // cols) * (ch + label + pad)
            if err:
                p["error"] = err
                print(f"warning: {p['file']}: {err}", file=sys.stderr)
                draw.rectangle([x, y, x + cw - pad, y + ch], outline=(200, 60, 60), width=2)
            else:
                sheet.paste(im, (x + (cw - pad - im.width) // 2, y + (ch - im.height) // 2))
            name = Path(p["file"]).name
            draw.text((x, y + ch + 2), f"P{p['n']} {name if len(name) <= 24 else '…' + name[-23:]}", fill=(235, 235, 235), font=f_label)
            draw.text((x, y + ch + 19), p.get("time", "no time")[5:16], fill=(160, 160, 160), font=f_label)
        name = f"photos-{page + 1:02d}.jpg"
        sheet.save(out / name, quality=85)
        sheets.append({"sheet": name, "first": chunk[0][0]["file"], "last": chunk[-1][0]["file"], "items": f"P{chunk[0][0]['n']}–P{chunk[-1][0]['n']}"})
    return sheets


def cmd_overview(args):
    root = Path(args.folder).resolve()
    if not root.is_dir():
        die(f"{root} is not a folder")
    out = Path(args.out).resolve() if args.out else REPO / "output" / f"{root.name}-overview"
    if inside(out, root) or inside(out, REPO / "media"):
        die("--out must be outside the source folder and outside media/")
    if not 1 <= args.frames <= 8:
        die("--frames is 1..8")
    sheets_dir = out / "sheets"
    if sheets_dir.exists():
        shutil.rmtree(sheets_dir)
    sheets_dir.mkdir(parents=True)

    files = sorted((p for p in root.rglob("*") if p.is_file() and not any(part.startswith(".") for part in p.relative_to(root).parts)),
                   key=lambda p: str(p.relative_to(root)).lower())
    times = capture_times(root)
    videos, photos, other = [], [], []
    for p in files:
        rel = str(p.relative_to(root))
        ext = p.suffix.lower()
        item = {"file": rel, "sizeMB": round(p.stat().st_size / 1e6, 1)}
        t = times.get(rel)
        if t:
            item["time"], item["timeFrom"] = t["time"], t["source"]
        (videos if ext in VIDEO_EXT else photos if ext in PHOTO_EXT else other).append(item)
    key = lambda it: (it.get("time", "9999"), it["file"].lower())  # noqa: E731
    videos.sort(key=key)
    photos.sort(key=key)
    for n, v in enumerate(videos, 1):
        v["n"] = n
    for n, p in enumerate(photos, 1):
        p["n"] = n

    with ThreadPoolExecutor(max_workers=8) as pool:
        for v, info in zip(videos, pool.map(lambda v: probe_video(root / v["file"]), videos)):
            v.update(info)

    def size_of(p):
        try:
            p["width"], p["height"] = photo_size(root / p["file"])
        except Exception as err:  # noqa: BLE001
            p["error"] = str(err)

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(size_of, photos))
    for it in videos + photos:
        if "width" in it:
            it["orientation"] = "portrait" if it["height"] > it["width"] else "square" if it["height"] == it["width"] else "landscape"

    with tempfile.TemporaryDirectory() as td:
        v_sheets = video_sheets(videos, root, sheets_dir, args.frames, Path(td))
        p_sheets = photo_sheets(photos, root, sheets_dir, Path(td))

    days = {}
    for kind, items in (("videos", videos), ("photos", photos)):
        for it in items:
            d = days.setdefault(it.get("time", "unknown")[:10], {"videos": 0, "photos": 0, "seconds": 0.0, "first": None, "last": None})
            d[kind] += 1
            d["seconds"] += it.get("duration", 0)
            if "time" in it:
                d["first"] = min(d["first"] or it["time"], it["time"])
                d["last"] = max(d["last"] or it["time"], it["time"])
    errors = [f"{it['file']}: {it['error']}" for it in videos + photos if it.get("error")]
    errors += [f"{v['file']}: frame at {e}" for v in videos for e in v.get("frameErrors", [])]
    data = {"folder": str(root), "videos": videos, "photos": photos, "other": [o["file"] for o in other],
            "days": days, "sheets": {"videos": v_sheets, "photos": p_sheets}, "errors": errors}
    (out / "overview.json").write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

    ok_videos = [v for v in videos if not v.get("error")]
    lines = [f"# Overview of {root.name}", "",
             f"{len(videos)} videos ({hms(sum(v['duration'] for v in ok_videos))} in total), {len(photos)} photos, {len(other)} other files.",
             f"HDR videos: {sum(1 for v in ok_videos if v['hdr'])} (convert to SDR in `prep`). "
             f"Portrait videos: {sum(1 for v in ok_videos if v['orientation'] == 'portrait')}. "
             f"Portrait photos: {sum(1 for p in photos if p.get('orientation') == 'portrait')}.", ""]
    guessed = [it["file"] for it in videos + photos if it.get("timeFrom") == "fs"]
    if guessed:
        lines += [f"Capture time is only the file's creation time for {len(guessed)} file(s); their day may be wrong: "
                  + ", ".join(guessed[:8]) + (" …" if len(guessed) > 8 else ""), ""]
    lines += ["## Days", "", "| day | videos | video length | photos | first | last |", "|---|---|---|---|---|---|"]
    for day, d in sorted(days.items()):
        lines.append(f"| {day} | {d['videos']} | {hms(d['seconds'])} | {d['photos']} | {(d['first'] or '')[11:16]} | {(d['last'] or '')[11:16]} |")
    lines += ["", "## Contact sheets", "", "Look at every sheet in `sheets/` before choosing. Labels: `V<n>` video, `P<n>` photo.", ""]
    for s in v_sheets:
        lines.append(f"- `sheets/{s['sheet']}`: {', '.join(s['items'])}")
    for s in p_sheets:
        lines.append(f"- `sheets/{s['sheet']}`: {s['items']} ({s['first']} … {s['last']})")
    lines += ["", "## Videos", "", "| # | file | time | length | size | fps | HDR | sound |", "|---|---|---|---|---|---|---|---|"]
    for v in videos:
        if v.get("error"):
            lines.append(f"| V{v['n']} | {v['file']} | ERROR {v['error']} | | | | | |")
        else:
            lines.append(f"| V{v['n']} | {v['file']} | {v.get('time', '')[:16]} | {hms(v['duration'])} | {v['width']}x{v['height']} | {v['fps']:g} | {v['hdr'] or ''} | {'yes' if v['audio'] else 'no'} |")
    if errors:
        lines += ["", "## Errors", ""] + [f"- {e}" for e in errors]
    (out / "overview.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

    print(f"{len(videos)} videos, {len(photos)} photos, {len(other)} other files under {root}")
    print(f"Read {out / 'overview.md'}, then look at the {len(v_sheets) + len(p_sheets)} sheet(s) in {sheets_dir}")
    if errors:
        print(f"{len(errors)} file(s) could not be read; see the Errors section", file=sys.stderr)
        sys.exit(1)


# ---------- prep ----------

def measure_lufs(src: Path, start: float, dur: float) -> float | None:
    r = run([tool("ffmpeg"), "-hide_banner", "-nostats", "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", src, "-vn", "-af", "ebur128", "-f", "null", "-"])
    m = re.findall(r"I:\s+(-?\d+(?:\.\d+)?) LUFS", r.stderr)
    if r.returncode or not m:
        return None
    return float(m[-1])


def keyframe_gap(path: Path) -> float:
    r = run([tool("ffprobe"), "-v", "error", "-select_streams", "v:0", "-skip_frame", "nokey", "-show_entries", "frame=pts_time", "-of", "csv=p=0", path])
    ts = [float(x) for x in r.stdout.split() if x.replace(".", "", 1).isdigit()]
    return round(max((b - a for a, b in zip(ts, ts[1:])), default=0.0), 3)


def prep_clip(c: dict, frame: dict, project: Path, target_lufs: float) -> dict:
    src = (REPO / c["src"]).resolve() if not os.path.isabs(c["src"]) else Path(c["src"])
    out = project / "assets" / "clips" / f"{c['id']}.mp4"
    res = {"id": c["id"], "src": c["src"], "file": str(out.relative_to(project))}
    if not src.is_file():
        return {**res, "error": f"{src} not found"}
    info = probe_video(src)
    if info.get("error"):
        return {**res, "error": info["error"]}
    start = float(c.get("in", 0))
    end = float(c["out"]) if "out" in c else start + float(c["dur"]) if "dur" in c else info["duration"]
    if not 0 <= start < end <= info["duration"] + 0.05:
        return {**res, "error": f"in/out {start}–{end} is outside the source ({info['duration']} s)"}
    dur = end - start
    W, H, fps = int(frame["width"]), int(frame["height"]), frame.get("fps", 30)
    fit = c.get("fit", "contain")
    if fit not in ("contain", "cover"):
        return {**res, "error": "fit is contain or cover"}
    vf = [TONEMAP] if info["hdr"] else []
    if fit == "cover":
        fx, fy = c.get("focus", [0.5, 0.5])
        vf += [f"scale={W}:{H}:force_original_aspect_ratio=increase", f"crop={W}:{H}:(iw-{W})*{float(fx)}:(ih-{H})*{float(fy)}"]
    else:
        vf += [f"scale={W}:{H}:force_original_aspect_ratio=decrease:force_divisible_by=2"]
    vf += [f"fps={fps}", "format=yuv420p", "setsar=1"]
    cmd = [tool("ffmpeg"), "-v", "error", "-y", "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", src, "-vf", ",".join(vf),
           "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-g", str(round(float(fps))), "-pix_fmt", "yuv420p",
           "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-map_metadata", "-1"]
    gain = None
    if c.get("audio", "keep") == "keep" and info["audio"]:
        lufs = measure_lufs(src, start, dur)
        gain = 0.0 if lufs is None or lufs < -60 else max(-12.0, min(12.0, target_lufs - lufs))
        fade = min(0.15, dur / 4)
        af = f"volume={gain:.1f}dB,alimiter=limit=0.89,afade=t=in:d={fade:.2f},afade=t=out:st={dur - fade:.2f}:d={fade:.2f}"
        cmd += ["-af", af, "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"]
        res.update(sourceLufs=lufs, gainDb=round(gain, 1))
    else:
        cmd += ["-an"]
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(f".{out.stem}.tmp.mp4")
    r = run(cmd + ["-movflags", "+faststart", tmp])
    if r.returncode:
        tmp.unlink(missing_ok=True)
        return {**res, "error": f"ffmpeg: {last_lines(r.stderr)}"}
    os.replace(tmp, out)
    made = probe_video(out)
    res.update(duration=made.get("duration"), width=made.get("width"), height=made.get("height"), fps=made.get("fps"),
               audio=made.get("audio"), fit=fit, fromHdr=info["hdr"], maxKeyframeGap=keyframe_gap(out))
    if made.get("error"):
        res["error"] = made["error"]
    elif abs(made["duration"] - dur) > 0.1:
        res["error"] = f"length {made['duration']} s, expected {dur:.2f} s"
    return res


def prep_photo(p: dict, project: Path, tmp: Path) -> dict:
    src = (REPO / p["src"]).resolve() if not os.path.isabs(p["src"]) else Path(p["src"])
    out = project / "assets" / "photos" / f"{p['id']}.jpg"
    res = {"id": p["id"], "src": p["src"], "file": str(out.relative_to(project))}
    if not src.is_file():
        return {**res, "error": f"{src} not found"}
    try:
        im = open_photo(src, None, tmp)
        icc = im.info.get("icc_profile")
        if icc:
            try:
                import io
                im = ImageCms.profileToProfile(im, ImageCms.ImageCmsProfile(io.BytesIO(icc)), ImageCms.createProfile("sRGB"), outputMode="RGB")
                res["colour"] = "converted to sRGB"
            except (ImageCms.PyCMSError, OSError) as err:
                res["colour"] = f"profile kept as is ({err})"
        im.thumbnail((int(p.get("max", 2400)),) * 2, Image.LANCZOS)
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp_out = out.with_name(f".{out.stem}.tmp.jpg")
        im.save(tmp_out, "JPEG", quality=92)
        os.replace(tmp_out, out)
        res.update(width=im.width, height=im.height, orientation="portrait" if im.height > im.width else "landscape")
    except Exception as err:  # noqa: BLE001
        res["error"] = str(err)
    return res


def cmd_prep(args):
    plan_path = Path(args.plan).resolve()
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    project = (REPO / plan["project"]).resolve() if not os.path.isabs(plan["project"]) else Path(plan["project"])
    if inside(project, REPO / "media"):
        die("the project must not be inside media/")
    if not project.is_dir():
        die(f"{project} does not exist; create the HyperFrames project first")
    frame = {"width": 1920, "height": 1080, "fps": 30, **plan.get("frame", {})}
    clips, photos = plan.get("clips", []), plan.get("photos", [])
    ids = [x.get("id") for x in clips] + [x.get("id") for x in photos]
    bad = [i for i in ids if not i or not re.fullmatch(r"[A-Za-z0-9_-]+", i)]
    if bad:
        die(f"every clip and photo needs an id of letters, digits, _ or -: {bad}")
    dup = {i for i in ids if ids.count(i) > 1}
    if dup:
        die(f"duplicate ids: {sorted(dup)}")
    only = set(args.only or [])
    if only - set(ids):
        die(f"--only names ids that are not in the plan: {sorted(only - set(ids))}")
    target = float(plan.get("loudness", -20))

    report_path = project / "assets" / "prep-report.json"
    previous = json.loads(report_path.read_text(encoding="utf-8")) if report_path.exists() else {"clips": [], "photos": []}
    kept = {x["id"]: x for x in previous["clips"] + previous["photos"]}
    results = {"clips": [], "photos": []}
    with tempfile.TemporaryDirectory() as td:
        for c in clips:
            if only and c["id"] not in only:
                if c["id"] in kept:
                    results["clips"].append(kept[c["id"]])
                continue
            res = prep_clip(c, frame, project, target)
            results["clips"].append(res)
            if res.get("error"):
                print(f"clip  {res['id']:24} ERROR {res['error']}", file=sys.stderr)
            else:
                sound = f"{res['gainDb']:+.1f} dB" if "gainDb" in res else "silent"
                print(f"clip  {res['id']:24} {res['duration']:6.2f}s {res['width']}x{res['height']} {res['fps']:g}fps "
                      f"keyframes ≤{res['maxKeyframeGap']}s {sound}{' (from ' + res['fromHdr'] + ')' if res['fromHdr'] else ''}")
        for p in photos:
            if only and p["id"] not in only:
                if p["id"] in kept:
                    results["photos"].append(kept[p["id"]])
                continue
            res = prep_photo(p, project, Path(td))
            results["photos"].append(res)
            if res.get("error"):
                print(f"photo {res['id']:24} ERROR {res['error']}", file=sys.stderr)
            else:
                print(f"photo {res['id']:24} {res['width']}x{res['height']} {res['orientation']}")
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps({"plan": str(plan_path), "frame": frame, **results}, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    failed = [x["id"] for x in results["clips"] + results["photos"] if x.get("error")]
    print(f"\nReport: {report_path}")
    if failed:
        print(f"{len(failed)} failed: {', '.join(failed)}", file=sys.stderr)
        sys.exit(1)


# ---------- check ----------

SECTIONS = ("lint", "runtime", "layout", "motion", "contrast", "craft", "audio")


def cmd_check(args):
    target = Path(args.project).resolve()
    if target.is_file():
        report = json.loads(target.read_text(encoding="utf-8"))
        project = next((p.parent for p in target.parents if p.name == ".hyperframes"), None)
    elif args.last:
        saved = sorted((target / ".hyperframes" / "artifacts" / "checks").glob("*.json"), key=lambda p: p.stat().st_mtime)
        if not saved:
            die(f"no saved check report under {target}; run without --last")
        report, project = json.loads(saved[-1].read_text(encoding="utf-8")), target
        print(f"Saved report: {saved[-1]}")
    else:
        if not (target / "index.html").exists():
            die(f"{target} has no index.html; give a HyperFrames project folder or a check report")
        r = run([tool("node"), HYPERFRAMES_CLI, "check", "--json"], cwd=target)
        try:
            report = json.loads(r.stdout)
        except json.JSONDecodeError:
            die(f"hyperframes check printed no JSON (exit {r.returncode}): {last_lines(r.stderr, 8)}")
        project = target

    def where(f):
        src = f.get("sourceFile") or ""
        if project and src.startswith(str(project)):
            src = os.path.relpath(src, project)
        at = f" @{f['time']:.2f}s" if isinstance(f.get("time"), (int, float)) and f["time"] else ""
        sel = f" {f['selector']}" if f.get("selector") and f["selector"] != "[data-composition-id]" else ""
        return f"{src or '?'}{at}{sel}"

    errors = warnings = 0
    print(f"ok: {report.get('ok')}   (hyperframes {report.get('_meta', {}).get('version', '?')}"
          f"{', browser checks SKIPPED' if report.get('browserSkipped') else ''})")
    for name in SECTIONS:
        sec = report.get(name)
        if not isinstance(sec, dict):
            continue
        findings = sec.get("findings") or []
        e = [f for f in findings if f.get("severity") == "error"]
        w = [f for f in findings if f.get("severity") != "error"]
        errors, warnings = errors + len(e), warnings + len(w)
        note = "" if sec.get("enabled", True) else "  (not run)"
        if sec.get("truncated"):
            note += f"  (truncated: {sec.get('totalIssueCount')} issues in total)"
        print(f"\n{name}: {len(e)} error(s), {len(w)} warning(s){note}")
        hinted = set()
        for f in e:
            print(f"  ERROR {f.get('code')}  {where(f)}\n        {f.get('message')}")
            if f.get("fixHint") and f.get("code") not in hinted:  # the hint repeats per element; show it once per code
                hinted.add(f.get("code"))
                print(f"        Fix: {f['fixHint']}")
        by_code = {}
        for f in w:
            by_code.setdefault(f.get("code"), []).append(f)
        for code, group in sorted(by_code.items(), key=lambda kv: -len(kv[1])):
            print(f"  warn  {code} x{len(group)}  e.g. {where(group[0])}: {(group[0].get('message') or '')[:160]}")
            if args.all:
                for f in group[1:]:
                    print(f"          {where(f)}: {(f.get('message') or '')[:160]}")
    print(f"\nTotal: {errors} error(s), {warnings} warning(s). Fix every error; weigh every warning (add --all to list each one).")
    sys.exit(1 if errors or report.get("ok") is False else 0)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="command", required=True)

    p = sub.add_parser("overview", help="inventory and contact sheets of a folder of footage and photos")
    p.add_argument("folder")
    p.add_argument("--out", help="where to write overview.md, overview.json and sheets/ (default output/<folder name>-overview)")
    p.add_argument("--frames", type=int, default=5, help="frames per video on the sheets (default 5)")
    p.set_defaults(func=cmd_overview)

    p = sub.add_parser("prep", help="cut clips and convert photos from a plan into <project>/assets")
    p.add_argument("plan", help="plan.json (see SKILL.md)")
    p.add_argument("--only", nargs="+", help="redo only these ids")
    p.set_defaults(func=cmd_prep)

    p = sub.add_parser("check", help="run hyperframes check in a project and summarise the report")
    p.add_argument("project", help="project folder, or a saved check report (.json)")
    p.add_argument("--last", action="store_true", help="summarise the newest saved report instead of running the check")
    p.add_argument("--all", action="store_true", help="list every warning, not one example per code")
    p.set_defaults(func=cmd_check)

    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
