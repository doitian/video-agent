#!/usr/bin/env python3
"""Pick highlight stills from videos and export them with accurate EXIF capture times.

Run with mise's Python from the repository root:

  mise exec -- python .agents/skills/video-highlights/scripts/highlights.py <command> ...

Commands:
  scan        list the videos under a folder and classify them (live photo, long,
              skipped); changes nothing
  candidates  sample, score and refine frames; writes <work>/candidates.json and
              one contact sheet per video in <work>/sheets/
  mark        keep or drop candidate frames after looking at the contact sheets
  export      write the kept frames as <basename>-f<N>.jpg with EXIF 2.31 capture
              times (dry run unless --apply); writes <work>/export-<stamp>.json
  verify      check every exported JPEG with ffprobe, Pillow and rename-media's
              EXIF parser, and that every live photo has a frame; writes
              <manifest>.verify.json, which finish.js requires

Kinds of video:
  live   an Apple Live Photo movie (QuickTime content identifier / live-photo
         keys), or any movie whose format AND video-stream durations are both
         <= 5 s. Always gets at least one frame, at its native resolution.
  long   longer than 5 s. Gets highlights only at >= --min-res (3840x2160 by
         default, either orientation); smaller ones are skipped, but still count as
         reviewed and are moved by finish.js.

Capture time of a frame:
  recording start (com.apple.quicktime.creationdate, which carries the offset,
  else the UTC creation_time, shifted back by the duration when the clip group
  shows creation_time marks the END of recording) + (frame PTS - stream
  start_time). Written in the local zone: the Apple offset if present, else --tz
  (default: this machine's zone).
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import numpy as np
import piexif
from PIL import Image, ImageDraw, ImageFont

SCRIPTS = Path(__file__).resolve().parent
REPO = SCRIPTS.parents[3]
JEV = SCRIPTS / "jev-score.js"
EXIF_TIMES = SCRIPTS / "exif-times.js"

VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".qt"}
LIVE_MAX_S = 5.0
LIVE_KEY_PREFIXES = (
    "com.apple.quicktime.content.identifier",
    "com.apple.quicktime.live-photo",
    "com.apple.quicktime.still-image-time",
)
HDR_TRANSFERS = {"smpte2084", "arib-std-b67"}
MATRIX = {
    "bt709": "bt709",
    "smpte170m": "bt601",
    "bt470bg": "bt601",
    "bt2020nc": "bt2020",
    "bt2020c": "bt2020",
    "smpte240m": "smpte240m",
    "fcc": "fcc",
}
CLIP_GAP_TOLERANCE_S = 1.0  # creation_time has whole-second precision
SHOWINFO = re.compile(r"\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\s*(-?[\d.]+)")


# ---------- small helpers ----------

def die(message: str, code: int = 1):
    print(f"error: {message}", file=sys.stderr)
    sys.exit(code)


def warn(message: str):
    print(f"warning: {message}", file=sys.stderr)


def tool(name: str) -> str:
    found = shutil.which(name)
    if not found and Path(f"/opt/homebrew/bin/{name}").exists():
        found = f"/opt/homebrew/bin/{name}"
    if not found:
        die(f"{name} not found; run through `mise exec --` so /opt/homebrew/bin is on PATH")
    return found


def fnum(value):
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def parse_rate(text):
    if not text or "/" not in str(text):
        return fnum(text)
    a, b = str(text).split("/", 1)
    a, b = fnum(a), fnum(b)
    return a / b if a and b else None


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def write_json_atomic(path: Path, data):
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def stamp() -> str:
    now = dt.datetime.now()
    return now.strftime("%Y%m%d-%H%M%S") + f"{now.microsecond // 1000:03d}"


def natural_key(text: str):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", text)]


def inside(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


# ---------- probing and classification ----------

def probe(path: Path) -> dict:
    r = subprocess.run(
        [tool("ffprobe"), "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)],
        capture_output=True, text=True,
    )
    if r.returncode:
        raise RuntimeError(f"ffprobe failed: {r.stderr.strip()[:300]}")
    j = json.loads(r.stdout)
    fmt = j.get("format") or {}
    ftags = {k.lower(): v for k, v in (fmt.get("tags") or {}).items()}
    streams = j.get("streams") or []
    videos = [s for s in streams if s.get("codec_type") == "video" and not (s.get("disposition") or {}).get("attached_pic")]
    if not videos:
        raise RuntimeError("no video stream")
    v = videos[0]
    vtags = {k.lower(): val for k, val in (v.get("tags") or {}).items()}

    vd = fnum(v.get("duration"))
    if vd is None:
        m = re.match(r"(\d+):(\d+):([\d.]+)", str(vtags.get("duration", "")))
        if m:
            vd = int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3])
    fps = parse_rate(v.get("avg_frame_rate")) or parse_rate(v.get("r_frame_rate"))
    nb = int(v["nb_frames"]) if str(v.get("nb_frames", "")).isdigit() else None
    if vd is None and nb and fps:
        vd = nb / fps

    rotation = 0
    for sd in v.get("side_data_list") or []:
        if "rotation" in sd:
            rotation = int(round(float(sd["rotation"])))
    if not rotation and str(vtags.get("rotate", "")).lstrip("-").isdigit():
        rotation = -int(vtags["rotate"])
    w, h = int(v.get("width") or 0), int(v.get("height") or 0)
    dw, dh = (h, w) if abs(rotation) % 180 == 90 else (w, h)

    all_keys = set(ftags) | {k.lower() for s in streams for k in (s.get("tags") or {})}
    live_keys = sorted(k for k in all_keys if k.startswith(LIVE_KEY_PREFIXES))
    return {
        "format_duration": fnum(fmt.get("duration")),
        "video_duration": vd,
        "codec": v.get("codec_name"),
        "width": w,
        "height": h,
        "rotation": rotation,
        "display_width": dw,
        "display_height": dh,
        "pix_fmt": v.get("pix_fmt"),
        "color_range": v.get("color_range"),
        "color_space": v.get("color_space"),
        "color_transfer": v.get("color_transfer"),
        "color_primaries": v.get("color_primaries"),
        "start_time": fnum(v.get("start_time")) or 0.0,
        "fps": fps,
        "nb_frames": nb,
        "creation_time": ftags.get("creation_time") or vtags.get("creation_time"),
        "apple_creationdate": ftags.get("com.apple.quicktime.creationdate"),
        "make": ftags.get("com.apple.quicktime.make") or ftags.get("com.android.manufacturer"),
        "model": ftags.get("com.apple.quicktime.model") or ftags.get("com.android.model"),
        "encoder": ftags.get("encoder"),
        "live_keys": live_keys,
    }


def parse_min_res(text: str):
    if text in ("0", "none", "off"):
        return None
    m = re.fullmatch(r"(\d+)x(\d+)", text)
    if not m:
        raise argparse.ArgumentTypeError("--min-res is WIDTHxHEIGHT, e.g. 3840x2160, or 0 to disable")
    return int(m[1]), int(m[2])


def meets_res(p: dict, min_res) -> bool:
    if not min_res:
        return True
    long_side, short_side = max(min_res), min(min_res)
    return max(p["display_width"], p["display_height"]) >= long_side and min(p["display_width"], p["display_height"]) >= short_side


def classify(p: dict, min_res):
    """Returns (kind, status, reason). kind: live | long | unknown."""
    fd, vd = p["format_duration"], p["video_duration"]
    if p["live_keys"]:
        note = f"Apple Live Photo metadata ({', '.join(p['live_keys'])})"
        if (fd or 0) > LIVE_MAX_S or (vd or 0) > LIVE_MAX_S:
            note += f"; longer than {LIVE_MAX_S:g}s but treated as live, never moved"
        return "live", "todo", note
    if fd is None or vd is None:
        return "unknown", "skipped-unknown", f"duration missing (format {fd}, video stream {vd}); neither exported nor moved"
    if fd <= LIVE_MAX_S and vd <= LIVE_MAX_S:
        return "live", "todo", f"short movie: format {fd:.3f}s and video stream {vd:.3f}s both <= {LIVE_MAX_S:g}s"
    note = f"format {fd:.3f}s, video stream {vd:.3f}s"
    if (fd <= LIVE_MAX_S) != (vd <= LIVE_MAX_S):
        note += " (durations disagree about the 5s limit; treated as long)"
    if not meets_res(p, min_res):
        return "long", "skipped-lowres", f"{note}; {p['display_width']}x{p['display_height']} is below {min_res[0]}x{min_res[1]}"
    return "long", "todo", note


# ---------- capture time ----------

def parse_iso(text):
    if not text:
        return None
    m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?", str(text).strip())
    if not m or not m[8]:
        return None
    if m[8] == "Z":
        tz = dt.timezone.utc
    else:
        sign = -1 if m[8][0] == "-" else 1
        digits = m[8][1:].replace(":", "")
        tz = dt.timezone(sign * dt.timedelta(hours=int(digits[:2]), minutes=int(digits[2:4] or 0)))
    micro = min(999999, int(round(float(m[7]) * 1e6))) if m[7] else 0
    try:
        t = dt.datetime(int(m[1]), int(m[2]), int(m[3]), int(m[4]), int(m[5]), int(m[6]), micro, tzinfo=tz)
    except ValueError:
        return None
    return t if t.year >= 1990 else None  # 1904/1970 zero dates from cameras without a clock


def local_zone(name: str | None):
    """An IANA zone from --tz, $TZ or /etc/localtime; a fixed offset as the last resort."""
    for candidate in (name, os.environ.get("TZ")):
        if candidate:
            try:
                return ZoneInfo(candidate), candidate
            except (ZoneInfoNotFoundError, ValueError):
                if candidate == name:
                    die(f"unknown time zone {name!r}; use an IANA name such as Asia/Shanghai")
    try:
        target = os.readlink("/etc/localtime")
        if "zoneinfo/" in target:
            zname = target.split("zoneinfo/", 1)[1]
            return ZoneInfo(zname), zname
    except OSError:
        pass
    tz = dt.datetime.now().astimezone().tzinfo
    return tz, str(tz)


def anchor_of(p: dict):
    apple = parse_iso(p["apple_creationdate"])
    if apple:
        return apple, "com.apple.quicktime.creationdate", int(apple.utcoffset().total_seconds() // 60)
    ct = parse_iso(p["creation_time"])
    if ct:
        return ct, "creation_time (UTC)", None
    return None, None, None


def duration_of(p: dict) -> float:
    return p["video_duration"] or p["format_duration"] or 0.0


def creation_modes(videos: list, forced: str):
    """Decides per clip group whether the anchor time marks the start or the end of recording.

    Consecutive clips from one device in one folder cannot overlap. If treating
    the anchor as the start makes some pair overlap but treating it as the end
    does not, the anchor is the end (and the other way round).
    """
    groups: dict = {}
    for v in videos:
        if v.get("anchor_dt") is None:
            continue
        p = v["probe"]
        key = (str(Path(v["path"]).parent), p["make"], p["model"], p["encoder"], v["anchor"]["source"])
        groups.setdefault(key, []).append(v)
    report = []
    for key, items in groups.items():
        items.sort(key=lambda v: v["anchor_dt"])
        start_bad = end_bad = informative = 0
        for a, b in zip(items, items[1:]):
            ta, tb = a["anchor_dt"].timestamp(), b["anchor_dt"].timestamp()
            da, db = duration_of(a["probe"]), duration_of(b["probe"])
            if tb - ta < max(da, db) + 60:
                informative += 1
            if tb < ta + da - CLIP_GAP_TOLERANCE_S:
                start_bad += 1
            if tb - db < ta - CLIP_GAP_TOLERANCE_S:
                end_bad += 1
        if forced != "auto":
            mode, why = forced, f"forced by --creation-time {forced}"
        elif start_bad == 0 and end_bad > 0:
            mode, why = "start", f"confirmed: {end_bad} consecutive pair(s) would overlap if it were the end"
        elif end_bad == 0 and start_bad > 0:
            mode, why = "end", f"confirmed: {start_bad} consecutive pair(s) would overlap if it were the start"
        elif start_bad == 0 and end_bad == 0:
            mode = "start"
            why = "assumed start: no overlap either way" + ("" if informative else " (no clips close enough together to tell)")
        else:
            mode, why = "start", f"AMBIGUOUS: overlaps both ways (start {start_bad}, end {end_bad}); assumed start, check the clock"
        for v in items:
            v["anchor"]["mode"] = mode
            v["anchor"]["evidence"] = why
        report.append({"folder": key[0], "device": " ".join(x for x in key[1:4] if x) or "unknown", "source": key[4],
                       "clips": len(items), "mode": mode, "evidence": why})
    return report


def frame_time(anchor: dict, offset_s: float, zone) -> dict:
    """EXIF strings for the frame `offset_s` seconds after recording start."""
    ms = anchor["startMs"] + int(round(offset_s * 1000))
    utc = dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc)
    tz = dt.timezone(dt.timedelta(minutes=anchor["fixedOffsetMin"])) if anchor.get("fixedOffsetMin") is not None else zone
    loc = utc.astimezone(tz)
    off = int(loc.utcoffset().total_seconds() // 60)
    sign = "+" if off >= 0 else "-"
    return {
        "epochMs": ms,
        "datetime": loc.strftime("%Y:%m:%d %H:%M:%S"),
        "subsec": f"{(ms % 1000):03d}",
        "offset": f"{sign}{abs(off) // 60:02d}:{abs(off) % 60:02d}",
        "iso": loc.isoformat(timespec="milliseconds"),
    }


# ---------- scanning ----------

def find_videos(root: Path) -> list[Path]:
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted((d for d in dirnames if not d.startswith(".")), key=natural_key)
        for name in sorted(filenames, key=natural_key):
            if not name.startswith(".") and Path(name).suffix.lower() in VIDEO_EXTS:
                out.append(Path(dirpath) / name)
    return out


def video_key(root: Path, path: Path) -> str:
    rel = path.relative_to(root)
    return "__".join(rel.with_suffix("").parts)


def scan(root: Path, args, out_dir: Path | None = None) -> tuple[list, list, str]:
    zone, zone_name = local_zone(args.tz)
    videos = []
    for path in find_videos(root):
        v = {"key": video_key(root, path), "path": str(path), "rel": str(path.relative_to(root)), "stem": path.stem}
        try:
            p = probe(path)
        except Exception as err:  # noqa: BLE001 - report and carry on
            v.update(kind="unknown", status="error", reason=str(err), probe=None)
            videos.append(v)
            continue
        kind, status, reason = classify(p, args.min_res)
        v.update(kind=kind, status=status, reason=reason, probe=p)
        anchor_dt, source, fixed = anchor_of(p)
        v["anchor_dt"] = anchor_dt
        v["anchor"] = {"source": source, "fixedOffsetMin": fixed, "zone": zone_name if fixed is None else None}
        if anchor_dt is None and status == "todo":
            v["status"], v["reason"] = "error", f"{reason}; no creation time in the file, so no capture time can be written"
        if out_dir is not None and v["status"] == "todo" and existing_exports(out_dir, path.stem, root):
            v["status"] = "already-exported"
        videos.append(v)
    groups = creation_modes(videos, args.creation_time)
    for v in videos:
        if v.get("anchor_dt") is None:
            continue
        start = v["anchor_dt"]
        if v["anchor"].get("mode") == "end":
            start = start - dt.timedelta(seconds=duration_of(v["probe"]))
        v["anchor"]["startMs"] = int(round(start.timestamp() * 1000))
        v["anchor"]["startLocal"] = frame_time(v["anchor"], 0, zone)["iso"]
    for v in videos:
        v.pop("anchor_dt", None)
    return videos, groups, zone_name


def existing_exports(out: Path, stem: str, *extra_dirs: Path) -> list[Path]:
    """Files named exactly <stem>-f<N>.jpg in the export folder (or moved back to the media top folder)."""
    pattern = re.compile(re.escape(stem) + r"-f\d+\.jpe?g", re.IGNORECASE)
    found = []
    seen = set()
    for d in (out, *extra_dirs):
        if d is None or not d.is_dir():
            continue
        for p in d.iterdir():
            if pattern.fullmatch(p.name) and p.name.lower() not in seen:
                seen.add(p.name.lower())
                found.append(p)
    return sorted(found, key=lambda p: natural_key(p.name))


def default_paths(root: Path, args):
    name = root.name
    work = Path(args.work).resolve() if getattr(args, "work", None) else (REPO / "output" / "highlights-work" / name)
    out = Path(args.out).resolve() if getattr(args, "out", None) else (REPO / "output" / "highlights" / name)
    return work, out


def cmd_scan(args):
    root = Path(args.folder).resolve()
    if not root.is_dir():
        die(f"{root} is not a folder")
    _, out = default_paths(root, args)
    videos, groups, zone_name = scan(root, args, out)
    if args.json:
        print(json.dumps({"folder": str(root), "out": str(out), "zone": zone_name, "groups": groups, "videos": videos}, indent=2, ensure_ascii=False))
        return
    for v in videos:
        p = v.get("probe") or {}
        res = f"{p.get('display_width', 0)}x{p.get('display_height', 0)}" if p else "?"
        dur = f"{duration_of(p):7.2f}s" if p else "      ?"
        hdr = " HDR" if p and (p.get("color_transfer") or "") in HDR_TRANSFERS else ""
        start = (v.get("anchor") or {}).get("startLocal", "no time")
        print(f"{v['kind']:7} {v['status']:16} {dur} {res:>9}{hdr:4} {start:29}  {v['rel']}")
        if v["status"] not in ("todo",) or args.verbose:
            print(f"        {v['reason']}")
    counts = {}
    for v in videos:
        counts[(v["kind"], v["status"])] = counts.get((v["kind"], v["status"]), 0) + 1
    print(f"\n{len(videos)} videos under {root}")
    for (kind, status), n in sorted(counts.items()):
        print(f"  {kind:7} {status:16} {n}")
    print("creation time (start vs end of recording), per clip group:")
    for g in groups:
        print(f"  {g['folder']}  [{g['device']}; {g['source']}; {g['clips']} clips] -> {g['mode']}: {g['evidence']}")
    print(f"local zone for times without an offset: {zone_name}")
    print(f"highlights go to {out}")
    print("\nScan only: nothing was written.")


# ---------- decoding ----------

def color_chain(p: dict, width: int | None, matrix: str) -> str:
    """Filters from the decoded video to full-range 8-bit yuvj420p for JPEG."""
    if (p.get("color_transfer") or "") in HDR_TRANSFERS:
        parts = ["zscale=t=linear:npl=100", "format=gbrpf32le", "zscale=p=bt709", "tonemap=tonemap=hable:desat=0"]
        if width:
            parts.append(f"scale={width}:-2:flags=lanczos")
        parts += [f"zscale=t=bt709:m={'bt709' if matrix == 'bt709' else '470bg'}:r=full", "format=yuvj420p"]
        return ",".join(parts)
    in_range = "pc" if (p.get("color_range") or "") in ("pc", "jpeg") else "tv"
    in_matrix = MATRIX.get(p.get("color_space") or "", "bt709" if max(p["width"], p["height"]) >= 1280 else "bt601")
    size = f"{width}:-2:" if width else ""
    return (f"scale={size}flags=lanczos:in_range={in_range}:out_range=pc:"
            f"in_color_matrix={in_matrix}:out_color_matrix={matrix},format=yuvj420p")


def decode(p: dict, path: str, outdir: Path, *, select: str | None, width: int | None, quality: int, matrix: str,
           seek: float | None = None, nokey: bool = False, hwaccel: bool = False) -> list[dict]:
    """Decodes frames to JPEG files and returns [{pts, file}] with each frame's exact PTS.

    -copyts keeps the stream's own timestamps, and showinfo (after select) logs
    the PTS of each frame written, in the same order as the numbered files.
    """
    if outdir.exists():
        shutil.rmtree(outdir)
    outdir.mkdir(parents=True)
    cmd = [tool("ffmpeg"), "-hide_banner", "-nostdin", "-loglevel", "info", "-copyts"]
    if hwaccel:
        cmd += ["-hwaccel", "videotoolbox"]
    if nokey:
        cmd += ["-skip_frame", "nokey"]
    if seek and seek > 0:
        cmd += ["-ss", f"{seek:.3f}"]
    filters = [f for f in (f"select='{select}'" if select else None, "showinfo", color_chain(p, width, matrix)) if f]
    cmd += ["-i", path, "-map", "0:v:0", "-an", "-sn", "-dn", "-vf", ",".join(filters),
            "-fps_mode", "passthrough", "-qmin", "1", "-q:v", str(quality), "-start_number", "0", str(outdir / "%06d.jpg")]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode:
        tail = "\n".join(r.stderr.strip().splitlines()[-6:])
        raise RuntimeError(f"ffmpeg failed ({' '.join(cmd[:8])} …):\n{tail}")
    infos = [(int(m[1]), float(m[3])) for m in SHOWINFO.finditer(r.stderr)]
    files = sorted(outdir.glob("*.jpg"))
    if len(infos) != len(files):
        warn(f"{Path(path).name}: {len(files)} frames written but {len(infos)} timestamps logged; using the first {min(len(infos), len(files))}")
    return [{"pts": pts, "file": str(f)} for (_, pts), f in zip(infos, files)]


# ---------- image measures ----------

def sharpness(path: str, tiles: int = 4) -> dict:
    """Laplacian variance on the whole frame and on its sharpest tile (where the subject usually is)."""
    g = np.asarray(Image.open(path).convert("L"), dtype=np.float32)
    lap = g[1:-1, :-2] + g[1:-1, 2:] + g[:-2, 1:-1] + g[2:, 1:-1] - 4 * g[1:-1, 1:-1]
    H, W = lap.shape
    th, tw = max(1, H // tiles), max(1, W // tiles)
    best = (-1.0, 0, 0)
    for i in range(tiles):
        for j in range(tiles):
            t = lap[i * th:(i + 1) * th, j * tw:(j + 1) * tw]
            if t.size:
                val = float(t.var())
                if val > best[0]:
                    best = (val, i, j)
    return {"lap": round(float(lap.var()), 2), "lapTile": round(best[0], 2),
            "focus": [int((best[2] + 0.5) * tw) + 1, int((best[1] + 0.5) * th) + 1]}


def crop_box(size, center, side):
    W, H = size
    side = min(side, W, H)
    x = min(max(0, center[0] - side // 2), W - side)
    y = min(max(0, center[1] - side // 2), H - side)
    return [x, y, x + side, y + side]


def dhash(path: str) -> int:
    a = np.asarray(Image.open(path).convert("L").resize((9, 8), Image.BILINEAR), dtype=np.int16)
    value = 0
    for bit in (a[:, 1:] > a[:, :-1]).flatten():
        value = (value << 1) | int(bit)
    return value


def hamming(a: int, b: int) -> int:
    return bin(a ^ b).count("1")


# ---------- jev ----------

class JevUnavailable(Exception):
    pass


def jev_check() -> str | None:
    r = subprocess.run([tool("bun"), str(JEV), "--check"], capture_output=True, text=True)
    if r.returncode == 0:
        return None
    return (r.stderr or r.stdout).strip() or f"exit {r.returncode}"


JEV_RETRY_WAITS = (30, 60, 120, 240, 300)  # seconds; the provider drops out for minutes at a time


def jev_call(requests: list, work: Path, mode: str, concurrency: int) -> dict:
    """One jev-score.js run. Returns {id: result}; a result has ok true or an error."""
    base = work / f".jev-{mode}-{os.getpid()}-{int(time.time() * 1000)}"
    req, out = base.with_suffix(".req.jsonl"), base.with_suffix(".out.jsonl")
    req.write_text("".join(json.dumps(r) + "\n" for r in requests))
    try:
        r = subprocess.run([tool("bun"), str(JEV), "--requests", str(req), "--out", str(out), "--cache", str(work / "jev-cache.jsonl"),
                            "--mode", mode, "--concurrency", str(concurrency)], text=True, stdout=subprocess.PIPE)
        if r.returncode == 3:
            raise JevUnavailable("jev-score.js reported the runtime or the model unavailable")
        if r.returncode:
            raise RuntimeError(f"jev-score.js exited {r.returncode}")
        return {e["id"]: e for e in (json.loads(line) for line in out.read_text().splitlines() if line.strip())}
    finally:
        req.unlink(missing_ok=True)
        out.unlink(missing_ok=True)


def jev_score(requests: list, work: Path, mode: str, concurrency: int) -> dict:
    """Scores every request, waiting out provider dropouts.

    Failed requests are sent again after each wait in JEV_RETRY_WAITS; answers
    already received are cached, so nothing is paid for twice. If the last
    attempt still gets no answer at all, the service is down: JevUnavailable
    stops the run and the video stays for the next one. If it answers some
    requests but not others, those frames are the problem: they stay unscored.
    """
    if not requests:
        return {}
    results = jev_call(requests, work, mode, concurrency)
    last_answered = 0
    for wait in JEV_RETRY_WAITS:
        failed = [r for r in requests if not results.get(r["id"], {}).get("ok")]
        if not failed:
            break
        reason = str(results.get(failed[0]["id"], {}).get("error"))[:160]
        print(f"  jev {mode}: {len(failed)} of {len(requests)} request(s) failed ({reason}); retrying in {wait}s", file=sys.stderr)
        time.sleep(wait)
        retry = jev_call(failed, work, mode, concurrency)
        answered = sum(1 for e in retry.values() if e.get("ok"))
        results.update(retry)
        last_answered = answered
    failed = [r for r in requests if not results.get(r["id"], {}).get("ok")]
    if failed:
        reason = str(results.get(failed[0]["id"], {}).get("error"))[:300]
        if last_answered == 0:
            waited = sum(JEV_RETRY_WAITS) // 60
            raise JevUnavailable(f"radius/jev did not answer {len(failed)} of {len(requests)} {mode} request(s) after {waited} min of retries: {reason}")
        warn(f"jev could not score {len(failed)} of {len(requests)} {mode} frame(s): {reason}")
    return results


# ---------- candidates ----------

def lap_norm(frames: list):
    top = max((f["lapTile"] for f in frames), default=0) or 1.0
    for f in frames:
        f["lapNorm"] = round(f["lapTile"] / top, 4)


def combined(f: dict) -> float:
    """The jev score, 0..1. A frame jev did not score (--no-jev, or a failed
    request) is 0, so it is never kept automatically from a long video.

    Sharpness relative to the rest of the video is not part of the score: it
    compares different scenes, and on real footage it ranked a sharp wall above
    the frame worth keeping. It only breaks ties and places bursts.
    """
    return round(f.get("jev") or 0.0, 4)


def pick_spread(items: list, limit: int, min_gap: float) -> list:
    chosen = []
    for it in sorted(items, key=lambda x: (-x["score"], -x["lapTile"])):
        if len(chosen) >= limit:
            break
        if all(abs(it["pts"] - c["pts"]) >= min_gap for c in chosen):
            chosen.append(it)
    return chosen


def spread_shortlist(coarse: list, n: int) -> list:
    """The preview frames jev scores: the sharpest frame of each of n equal
    stretches of the video, so every part of a long video is looked at.

    Taking the n sharpest frames overall put all of them in one or two sharp
    scenes: on real 1.5-3 minute clips, four hand-picked moments were never
    sent to jev.
    """
    ordered = sorted(coarse, key=lambda c: c["pts"])
    if len(ordered) <= n:
        return ordered
    picked = []
    for i in range(n):
        part = ordered[i * len(ordered) // n:(i + 1) * len(ordered) // n]
        if part:
            picked.append(max(part, key=lambda c: c["lapTile"]))
    return picked


def burst_count(duration: float, setting: str) -> int:
    if setting != "auto":
        return int(setting)
    return max(2, min(8, math.ceil(duration / 15)))


def process_video(v: dict, ctx: dict) -> None:
    args, work, zone = ctx["args"], ctx["work"], ctx["zone"]
    p, path, key = v["probe"], v["path"], v["key"]
    vdir = work / "frames" / key
    if vdir.exists():
        shutil.rmtree(vdir)
    st, dur = p["start_time"], duration_of(p)
    skip = min(args.skip_first, dur / 4)
    state = {"video": v["rel"], "kind": v["kind"]}

    # 1. Windows to decode at full resolution.
    if v["kind"] == "live":
        windows = [(st + skip, st + dur + 1.0)]
    else:
        coarse = sample_coarse(p, path, vdir / "coarse", args)
        coarse = [c for c in coarse if c["pts"] >= st + skip] or coarse
        if not coarse:
            raise RuntimeError("no preview frames decoded")
        for c in coarse:
            c.update(sharpness(c["file"]))
        lap_norm(coarse)
        keep_n = max(8, min(args.coarse_jev_max, math.ceil(len(coarse) * 0.6)))
        shortlist = spread_shortlist(coarse, keep_n)
        if ctx["jev"]:
            reqs = [{"id": f"{key}@{c['pts']:.6f}", "images": [c["file"]], "state": {**state, "seconds": round(c["pts"] - st, 3)}}
                    for c in shortlist]
            res = jev_score(reqs, work, "preview", args.jev_concurrency)
            for c in shortlist:
                r = res.get(f"{key}@{c['pts']:.6f}")
                c["jev"] = round(r["score"], 4) if r and r.get("ok") else None
        for c in shortlist:
            c["score"] = combined(c)
        n = burst_count(dur, args.bursts)
        centres = pick_spread(shortlist, n, args.min_gap)
        windows = [(max(st + skip, c["pts"] - args.burst_window), c["pts"] + args.burst_window) for c in sorted(centres, key=lambda c: c["pts"])]
        v["coarse"] = {"frames": len(coarse), "scored": len(shortlist), "bursts": [round(c["pts"] - st, 3) for c in centres]}

    # 2. Full-resolution bursts with exact PTS; sharpness at native resolution.
    finalists = []
    for b, (a, z) in enumerate(windows):
        frames = decode(p, path, vdir / f"burst-{b}", select=f"between(t,{a:.6f},{z:.6f})", width=None,
                        quality=args.quality, matrix=args.jpeg_matrix, seek=max(0.0, a - st - 2.0))
        if not frames:
            warn(f"{v['rel']}: burst {b} at {a - st:.2f}s decoded no frames")
            continue
        for f in frames:
            f.update(sharpness(f["file"], tiles=args.tiles))
            f["burst"] = b
        top = sorted(frames, key=lambda f: -f["lapTile"])[:args.burst_top]
        finalists += top
        if not args.keep_bursts:
            keep = {f["file"] for f in top}
            for f in frames:
                if f["file"] not in keep:
                    Path(f["file"]).unlink(missing_ok=True)
    if not finalists:
        raise RuntimeError("no frames decoded at full resolution")

    # 3. Re-score the finalists with jev: the whole frame plus a 100% native crop.
    jdir = vdir / "jev"
    jdir.mkdir(parents=True, exist_ok=True)
    for i, f in enumerate(finalists):
        f["id"] = f"{key}#{i + 1}"
        f["offset"] = round(f["pts"] - st, 6)
        f["dhash"] = dhash(f["file"])
        with Image.open(f["file"]) as im:
            f["width"], f["height"] = im.size
            f["crop"] = crop_box(im.size, f["focus"], args.crop)
            if ctx["jev"]:
                full = im.copy()
                full.thumbnail((1568, 1568), Image.LANCZOS)
                full.save(jdir / f"{i + 1}-full.jpg", quality=90)
                im.crop(tuple(f["crop"])).save(jdir / f"{i + 1}-crop.jpg", quality=92)
    lap_norm(finalists)
    if ctx["jev"]:
        reqs = [{"id": f["id"], "images": [str(jdir / f"{i + 1}-full.jpg"), str(jdir / f"{i + 1}-crop.jpg")],
                 "state": {**state, "seconds": f["offset"]}} for i, f in enumerate(finalists)]
        res = jev_score(reqs, work, "refine", args.jev_concurrency)
        for f in finalists:
            r = res.get(f["id"])
            f["jev"] = round(r["score"], 4) if r and r.get("ok") else None
            if r and r.get("ok"):
                f["jevAnswers"] = r.get("answers")
    for f in finalists:
        f.setdefault("jev", None)
        f["score"] = combined(f)
        f["time"] = frame_time(v["anchor"], f["offset"], zone)

    # 4. Keep the best frame per burst, spread out in time, no near-duplicates.
    limit = args.max_per_live if v["kind"] == "live" else args.max_per_video
    kept, bursts_used = [], set()
    for f in sorted(finalists, key=lambda f: (f["jev"] is None, -f["score"], -f["lapTile"])):
        if len(kept) >= limit:
            break
        if v["kind"] != "live" and (f["jev"] is None or f["burst"] in bursts_used):
            continue
        if any(abs(f["pts"] - k["pts"]) < args.min_gap or hamming(f["dhash"], k["dhash"]) <= args.dup_bits for k in kept):
            continue
        if f["score"] < args.min_score and not (v["kind"] == "live" and not kept):
            continue
        kept.append(f)
        bursts_used.add(f["burst"])
    kept_ids = {f["id"] for f in kept}
    for f in finalists:
        f["keep"] = f["id"] in kept_ids
        f["file"] = os.path.relpath(f["file"], work)
        f["dhash"] = f"{f['dhash']:016x}"
    v["frames"] = sorted(finalists, key=lambda f: f["pts"])
    v["status"] = "candidates"
    v["scoredWith"] = "jev" if ctx["jev"] else "sharpness only (no jev)"
    v["unscored"] = sum(f["jev"] is None for f in finalists) if ctx["jev"] else 0
    shutil.rmtree(jdir, ignore_errors=True)
    v["sheet"] = os.path.relpath(contact_sheet(v, work), work)


def sample_coarse(p: dict, path: str, outdir: Path, args) -> list:
    """Keyframes only (fast); if keyframes are too sparse, every --coarse-step seconds via VideoToolbox."""
    dur = duration_of(p)
    frames = []
    if not args.no_keyframes:
        frames = decode(p, path, outdir, select=None, width=args.preview_width, quality=3, matrix=args.jpeg_matrix, nokey=True)
    wanted = max(3, dur / 4)
    if len(frames) >= wanted:
        return frames
    select = f"isnan(prev_selected_t)+gte(t-prev_selected_t,{args.coarse_step})"
    try:
        return decode(p, path, outdir, select=select, width=args.preview_width, quality=3, matrix=args.jpeg_matrix, hwaccel=True)
    except RuntimeError as err:
        warn(f"{Path(path).name}: VideoToolbox decode failed ({str(err).splitlines()[0]}); using software decode")
        return decode(p, path, outdir, select=select, width=args.preview_width, quality=3, matrix=args.jpeg_matrix)


def contact_sheet(v: dict, work: Path) -> Path:
    """Each tile: the whole frame and a 100% (native pixel) crop of its sharpest region."""
    frames = sorted(v["frames"], key=lambda f: (not f["keep"], f["pts"]))
    TW, TH, C, PAD, LABEL = 712, 400, 400, 8, 30
    tile_w, tile_h = TW + C + PAD, TH + LABEL
    cols = 2 if len(frames) > 1 else 1
    rows = math.ceil(len(frames) / cols)
    header = 40
    sheet = Image.new("RGB", (cols * (tile_w + PAD) + PAD, header + rows * (tile_h + PAD) + PAD), (24, 24, 24))
    draw = ImageDraw.Draw(sheet)
    try:
        font = ImageFont.load_default(size=20)
    except TypeError:
        font = ImageFont.load_default()
    p = v["probe"]
    draw.text((PAD, 10), f"{v['rel']}  {v['kind']}  {duration_of(p):.2f}s  {p['display_width']}x{p['display_height']}  "
                         f"scored with {v.get('scoredWith', '?')}   green = kept, grey = alternate", fill=(230, 230, 230), font=font)
    for i, f in enumerate(frames):
        x = PAD + (i % cols) * (tile_w + PAD)
        y = header + PAD + (i // cols) * (tile_h + PAD)
        with Image.open(work / f["file"]) as im:
            im = im.convert("RGB")
            thumb = im.copy()
            thumb.thumbnail((TW, TH), Image.LANCZOS)
            sheet.paste(thumb, (x + (TW - thumb.width) // 2, y + (TH - thumb.height) // 2))
            cx, cy = (f["crop"][0] + f["crop"][2]) // 2, (f["crop"][1] + f["crop"][3]) // 2
            crop = im.crop(tuple(crop_box(im.size, (cx, cy), C)))
            sheet.paste(crop, (x + TW + PAD, y + (TH - crop.height) // 2))
        colour = (60, 200, 90) if f["keep"] else (110, 110, 110)
        draw.rectangle([x - 2, y - 2, x + tile_w + 1, y + tile_h + 1], outline=colour, width=3)
        jev = "-" if f.get("jev") is None else f"{f['jev']:.2f}"
        label = f"{'KEEP ' if f['keep'] else ''}{f['id']}  t={f['offset']:.3f}s  lap={f['lapTile']:.0f}  jev={jev}  score={f['score']:.2f}"
        draw.text((x + 4, y + TH + 4), label, fill=colour, font=font)
    sdir = work / "sheets"
    sdir.mkdir(parents=True, exist_ok=True)
    out = sdir / f"{v['key']}.jpg"
    sheet.save(out, quality=88)
    return out


def load_candidates(work: Path) -> dict:
    path = work / "candidates.json"
    if not path.exists():
        die(f"{path} not found; run `candidates` first")
    return json.loads(path.read_text(encoding="utf-8"))


def cmd_candidates(args):
    root = Path(args.folder).resolve()
    if not root.is_dir():
        die(f"{root} is not a folder")
    work, out = default_paths(root, args)
    if inside(work, REPO / "media"):
        die("the work folder must not be inside media/")
    work.mkdir(parents=True, exist_ok=True)
    zone, zone_name = local_zone(args.tz)
    videos, groups, _ = scan(root, args, None if args.include_exported else out)

    cand_path = work / "candidates.json"
    previous = json.loads(cand_path.read_text(encoding="utf-8")) if cand_path.exists() else None
    if previous and Path(previous["folder"]) != root:
        die(f"{cand_path} belongs to {previous['folder']}; pass a different --work")
    done = {v["key"]: v for v in (previous or {}).get("videos", []) if v.get("status") == "candidates"}

    jev = not args.no_jev
    if jev:
        problem = jev_check()
        if problem:
            die(f"radius/jev is unavailable ({problem.splitlines()[-1]}). Fix it (run /login radius in Pi) and re-run, "
                "or pass --no-jev: long videos then keep nothing automatically and you choose frames from the sheets with `mark --keep`.")
    ctx = {"args": args, "work": work, "zone": zone, "jev": jev}
    only = set(args.only or [])
    data = {
        "version": 1,
        "folder": str(root),
        "out": str(out),
        "work": str(work),
        "zone": zone_name,
        "createdAt": (previous or {}).get("createdAt") or dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        "updatedAt": None,
        "settings": {k: (list(v) if isinstance(v, tuple) else v) for k, v in vars(args).items() if k not in ("func",)},
        "groups": groups,
        "videos": [],
    }

    def save():
        data["updatedAt"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
        write_json_atomic(cand_path, data)

    # List every video before processing any, so a run that stops part-way
    # never drops the ones an earlier run finished.
    todo = []
    for v in videos:
        selected = not only or v["key"] in only or v["stem"] in only or v["rel"] in only
        if v["key"] in done and not (args.redo and selected):
            prev = done[v["key"]]
            prev["probe"], prev["reason"] = v["probe"], v["reason"]
            data["videos"].append(prev)
            continue
        data["videos"].append(v)
        if v["status"] == "todo" and selected:
            todo.append(v)
    for v in todo:
        t0 = time.time()
        print(f"[{v['kind']}] {v['rel']} ({duration_of(v['probe']):.1f}s)", file=sys.stderr)
        try:
            process_video(v, ctx)
            kept = sum(f["keep"] for f in v["frames"])
            lost = f", {v['unscored']} not scored by jev" if v.get("unscored") else ""
            print(f"    {len(v['frames'])} finalists, {kept} kept{lost}, {time.time() - t0:.0f}s; sheet {work / v['sheet']}", file=sys.stderr)
        except JevUnavailable as err:
            v["status"] = "todo"
            save()
            die(f"{err}. Stopped at {v['rel']}; finished videos are saved. Re-run the same command when jev is back, or add --no-jev.")
        except Exception as err:  # noqa: BLE001 - keep going, report at the end
            v["status"], v["error"] = "error", str(err)
            print(f"    error: {err}", file=sys.stderr)
        save()
    save()

    summary = {}
    for v in data["videos"]:
        summary[(v["kind"], v["status"])] = summary.get((v["kind"], v["status"]), 0) + 1
    print(f"\nCandidates: {cand_path}")
    for (kind, status), n in sorted(summary.items()):
        print(f"  {kind:7} {status:16} {n}")
    missing_live = [v["rel"] for v in data["videos"] if v["kind"] == "live" and v["status"] not in ("candidates", "already-exported")]
    if missing_live:
        print(f"live photos without candidates ({len(missing_live)}): " + ", ".join(missing_live[:10]) + (" …" if len(missing_live) > 10 else ""))
    print(f"Contact sheets: {work / 'sheets'}  (look at every one before exporting)")


def cmd_mark(args):
    work = Path(args.work).resolve()
    data = load_candidates(work)
    by_id = {f["id"]: (v, f) for v in data["videos"] for f in v.get("frames", [])}
    for ident in args.keep + args.drop:
        if ident not in by_id:
            die(f"no candidate frame {ident!r} in {work / 'candidates.json'}")
    for ident in args.keep:
        by_id[ident][1]["keep"] = True
    for ident in args.drop:
        by_id[ident][1]["keep"] = False
    touched = {by_id[i][0]["key"]: by_id[i][0] for i in args.keep + args.drop}
    for v in touched.values():
        contact_sheet(v, work)
        kept = [f["id"] for f in v["frames"] if f["keep"]]
        print(f"{v['rel']}: keeping {', '.join(kept) if kept else 'nothing'}")
        if v["kind"] == "live" and not kept:
            warn(f"{v['rel']} is a live photo and must keep at least one frame before export")
    write_json_atomic(work / "candidates.json", data)


# ---------- export ----------

def build_exif(t: dict, width: int, height: int, make=None, model=None) -> bytes:
    zeroth = {piexif.ImageIFD.Orientation: 1, piexif.ImageIFD.DateTime: t["datetime"].encode()}
    if make:
        zeroth[piexif.ImageIFD.Make] = make.encode()
    if model:
        zeroth[piexif.ImageIFD.Model] = model.encode()
    E = piexif.ExifIFD
    exif = {
        E.ExifVersion: b"0231",
        E.DateTimeOriginal: t["datetime"].encode(),
        E.DateTimeDigitized: t["datetime"].encode(),
        E.OffsetTime: t["offset"].encode(),
        E.OffsetTimeOriginal: t["offset"].encode(),
        E.OffsetTimeDigitized: t["offset"].encode(),
        E.SubSecTime: t["subsec"].encode(),
        E.SubSecTimeOriginal: t["subsec"].encode(),
        E.SubSecTimeDigitized: t["subsec"].encode(),
        E.ColorSpace: 1,
        E.PixelXDimension: width,
        E.PixelYDimension: height,
    }
    return piexif.dump({"0th": zeroth, "Exif": exif, "GPS": {}, "1st": {}, "thumbnail": None})


def cmd_export(args):
    work = Path(args.work).resolve()
    data = load_candidates(work)
    out = Path(args.out).resolve() if args.out else Path(data["out"])
    if inside(out, REPO / "media"):
        die("never export into media/")
    zone, _ = local_zone(data.get("zone"))
    only = set(args.only or [])
    if only and not any({v["key"], v["stem"], v["rel"]} & only for v in data["videos"]):
        die("--only matched no video")

    # Every video is recorded with an outcome. Long videos that were reviewed
    # (exported, nothing worth keeping, below the size limit, or exported by an
    # earlier run) are what finish.js may move; errors never are.
    folder_root = Path(data["folder"])
    plan, problems, outcomes = [], [], []
    for v in data["videos"]:
        if only and not ({v["key"], v["stem"], v["rel"]} & only):
            continue
        existing = existing_exports(out, v["stem"], folder_root)
        outcome = {"key": v["key"], "path": v["path"], "rel": v["rel"], "stem": v["stem"], "kind": v["kind"]}
        outcomes.append(outcome)
        if v["status"] == "already-exported" or (existing and args.skip_existing and v["status"] == "candidates"):
            outcome.update(status="already-exported", existing=[str(e) for e in existing])
            continue
        if v["status"] in ("skipped-lowres", "skipped-unknown", "error", "todo"):
            outcome["status"] = v["status"]
            outcome["why"] = v.get("error") or v.get("reason")
            if v["kind"] == "live" and not existing:
                problems.append(f"live photo {v['rel']} has no candidates (status {v['status']}: {outcome['why']})")
            continue
        kept = sorted((f for f in v["frames"] if f["keep"]), key=lambda f: f["pts"])
        if not kept:
            outcome["status"] = "reviewed-none"
            if v["kind"] == "live":
                problems.append(f"live photo {v['rel']} keeps no frame; `mark --keep` one")
            continue
        if existing:
            problems.append(f"{v['rel']}: {', '.join(e.name for e in existing[:3])} already exist(s) in {out}; refusing to overwrite (use --skip-existing or another --out)")
            continue
        outcome["status"] = "exported"
        for n, f in enumerate(kept, 1):
            src = work / f["file"]
            if not src.exists():
                problems.append(f"{v['rel']}: candidate file {src} is missing; re-run candidates --redo --only {v['key']}")
                continue
            t = frame_time(v["anchor"], f["offset"], zone)
            plan.append({"video": v, "outcome": outcome, "frame": f, "n": n, "src": src, "dst": out / f"{v['stem']}-f{n}.jpg", "time": t})

    for item in plan:
        f, t = item["frame"], item["time"]
        print(f"{t['iso']}  {item['video']['rel']} @ {f['offset']:.3f}s -> {item['dst'].name}  ({f['width']}x{f['height']}, score {f['score']:.2f})")
    counts = {}
    for o in outcomes:
        if o.get("status"):
            counts[(o["kind"], o["status"])] = counts.get((o["kind"], o["status"]), 0) + 1
            if o["status"] != "exported":
                print(f"{o['status']:16}  {o['rel']}")
    print(f"\n{len(plan)} photo(s) from {len({i['video']['key'] for i in plan})} video(s) -> {out}")
    for (kind, status), n in sorted(counts.items()):
        print(f"  {kind:7} {status:16} {n}")
    if problems:
        for msg in problems:
            print(f"problem: {msg}", file=sys.stderr)
        die(f"{len(problems)} problem(s); nothing was exported")
    if not args.apply:
        print("Dry run: nothing was written. Re-run with --apply to export.")
        return

    out.mkdir(parents=True, exist_ok=True)
    written = []
    try:
        for item in plan:
            v, f, t, dst = item["video"], item["frame"], item["time"], item["dst"]
            raw = item["src"].read_bytes()
            with Image.open(io.BytesIO(raw)) as im:
                width, height = im.size
            make = v["probe"].get("make") if args.copy_make_model else None
            model = v["probe"].get("model") if args.copy_make_model else None
            buf = io.BytesIO()
            piexif.insert(build_exif(t, width, height, make, model), raw, buf)
            with open(dst, "xb") as fh:  # exclusive create: never overwrite, on any filesystem
                written.append(dst)
                fh.write(buf.getvalue())
            ns = t["epochMs"] * 1_000_000
            os.utime(dst, ns=(ns, ns))
            o = item["outcome"]
            o.setdefault("anchor", v["anchor"])
            o.setdefault("frames", []).append({
                "n": item["n"], "file": str(dst), "name": dst.name, "candidate": f["id"], "pts": f["pts"], "offset": f["offset"],
                "width": width, "height": height, "make": make, "model": model, **t, "sha256": sha256_file(dst),
            })
    except Exception:
        for path in written:
            path.unlink(missing_ok=True)
        print(f"error: export failed; removed the {len(written)} file(s) written in this run", file=sys.stderr)
        raise

    manifest = {
        "version": 2,
        "exportedAt": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        "folder": data["folder"],
        "out": str(out),
        "work": str(work),
        "zone": data.get("zone"),
        "videos": [o for o in outcomes if o.get("status")],
    }
    for o in manifest["videos"]:
        o.setdefault("frames", [])
    mpath = work / f"export-{stamp()}.json"
    with open(mpath, "x", encoding="utf-8") as fh:
        fh.write(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    print(f"\nExported {len(written)} photo(s). Manifest: {mpath}")
    print(f"Next: mise exec -- python {os.path.relpath(__file__)} verify {mpath}")


# ---------- verify ----------

def ffprobe_image(path: Path) -> dict:
    r = subprocess.run([tool("ffprobe"), "-v", "error", "-print_format", "json", "-show_streams", "-show_format", str(path)],
                       capture_output=True, text=True)
    if r.returncode:
        return {"error": r.stderr.strip()[:200]}
    j = json.loads(r.stdout)
    streams = j.get("streams") or []
    s = streams[0] if streams else {}
    return {"streams": len(streams), "codec": s.get("codec_name"), "width": s.get("width"), "height": s.get("height"),
            "pix_fmt": s.get("pix_fmt"), "format": (j.get("format") or {}).get("format_name")}


def as_text(value):
    if isinstance(value, bytes):
        return value.decode("latin1").rstrip("\0")
    return None if value is None else str(value).rstrip("\0")


def cmd_verify(args):
    mpath = Path(args.manifest).resolve()
    manifest = json.loads(mpath.read_text(encoding="utf-8"))
    problems, files = [], []

    def problem(msg):
        problems.append(msg)

    out = Path(manifest["out"])
    folder_root = Path(manifest["folder"])
    all_frames = [(v, f) for v in manifest["videos"] for f in v["frames"]]
    # Photos from an earlier run: their exact times are not in this manifest, but
    # they must exist and carry a zoned EXIF capture time.
    prior = [(v, p) for v in manifest["videos"] if v["status"] == "already-exported" for p in existing_exports(out, v["stem"], folder_root)]
    for v in manifest["videos"]:
        if v["status"] == "already-exported" and not existing_exports(out, v["stem"], folder_root):
            problem(f"{v['rel']}: recorded as already exported but no {v['stem']}-f*.jpg is in {out} or {folder_root}")
    rm_times = {}
    if all_frames or prior:
        paths = [f["file"] for _, f in all_frames] + [str(p) for _, p in prior]
        r = subprocess.run([tool("bun"), str(EXIF_TIMES), "-"], input=json.dumps(paths),
                           capture_output=True, text=True)
        if r.returncode:
            problem(f"exif-times.js failed: {r.stderr.strip()[:300]}")
        else:
            rm_times = json.loads(r.stdout)

    for v in manifest["videos"]:
        frames = v["frames"]
        names = [f["name"] for f in frames]
        expected = [f"{v['stem']}-f{n}.jpg" for n in range(1, len(frames) + 1)]
        if names != expected:
            problem(f"{v['rel']}: names {names} are not contiguous from -f1 ({expected})")
        if [f["pts"] for f in frames] != sorted(f["pts"] for f in frames):
            problem(f"{v['rel']}: -fN numbering is not in chronological order")
        for f in frames:
            path = Path(f["file"])
            res = {"file": str(path), "ok": False}
            files.append(res)
            errs = []
            if not path.exists():
                problem(f"{path} is missing")
                res["errors"] = ["missing"]
                continue
            if sha256_file(path) != f["sha256"]:
                errs.append("file changed since export (sha256)")
            fp = ffprobe_image(path)
            res["ffprobe"] = fp
            if fp.get("error") or fp.get("codec") != "mjpeg" or fp.get("streams") != 1:
                errs.append(f"ffprobe: {fp}")
            if (fp.get("width"), fp.get("height")) != (f["width"], f["height"]):
                errs.append(f"ffprobe size {fp.get('width')}x{fp.get('height')} != {f['width']}x{f['height']}")
            with Image.open(path) as im:
                size = im.size
                exif = im.getexif()
                ifd = exif.get_ifd(0x8769)
            want = {
                "0th Orientation": (exif.get(0x0112), 1),
                "0th DateTime": (as_text(exif.get(0x0132)), f["datetime"]),
                "ExifVersion": (as_text(ifd.get(0x9000)), "0231"),
                "DateTimeOriginal": (as_text(ifd.get(0x9003)), f["datetime"]),
                "DateTimeDigitized": (as_text(ifd.get(0x9004)), f["datetime"]),
                "OffsetTime": (as_text(ifd.get(0x9010)), f["offset"]),
                "OffsetTimeOriginal": (as_text(ifd.get(0x9011)), f["offset"]),
                "OffsetTimeDigitized": (as_text(ifd.get(0x9012)), f["offset"]),
                "SubSecTime": (as_text(ifd.get(0x9290)), f["subsec"]),
                "SubSecTimeOriginal": (as_text(ifd.get(0x9291)), f["subsec"]),
                "SubSecTimeDigitized": (as_text(ifd.get(0x9292)), f["subsec"]),
                "ColorSpace": (ifd.get(0xA001), 1),
                "PixelXDimension": (ifd.get(0xA002), size[0]),
                "PixelYDimension": (ifd.get(0xA003), size[1]),
                "Pillow size": (list(size), [f["width"], f["height"]]),
            }
            for label, (got, exp) in want.items():
                if got != exp:
                    errs.append(f"{label}: {got!r} != {exp!r}")
            for tag, label in ((0x010F, "Make"), (0x0110, "Model")):
                got = as_text(exif.get(tag))
                exp = f.get(label.lower())
                if got != exp:
                    errs.append(f"{label}: {got!r} != {exp!r} (only real source metadata may be written)")
            rm = rm_times.get(f["file"])
            if not rm or abs(rm["ms"] - f["epochMs"]) > 1 or not rm.get("zoned"):
                errs.append(f"rename-media reads {rm} but expected {f['epochMs']} ms (zoned)")
            mtime_ms = path.stat().st_mtime_ns / 1e6
            if abs(mtime_ms - f["epochMs"]) > 2000:  # FAT/exFAT keep 2 s; EXIF holds the exact time
                errs.append(f"mtime {mtime_ms:.0f} ms != capture time {f['epochMs']} ms")
            res["errors"], res["ok"] = errs, not errs
            for e in errs:
                problem(f"{path.name}: {e}")

    for v, path in prior:
        rm = rm_times.get(str(path))
        ok = bool(rm and rm.get("zoned"))
        files.append({"file": str(path), "ok": ok, "prior": True, "errors": [] if ok else [f"rename-media reads {rm}"]})
        if not ok:
            problem(f"{path.name} (earlier export): no zoned EXIF capture time ({rm})")

    # Every live photo under the source folder must have at least one exported frame (from any run).
    coverage = {"total": 0, "covered": 0, "missing": []}
    root = Path(manifest["folder"])
    if root.is_dir():
        for path in find_videos(root):
            try:
                p = probe(path)
            except Exception:  # noqa: BLE001
                continue
            kind, _, _ = classify(p, None)
            if kind != "live":
                continue
            coverage["total"] += 1
            if existing_exports(out, path.stem, root):
                coverage["covered"] += 1
            else:
                coverage["missing"].append(str(path.relative_to(root)))
        if coverage["missing"]:
            problem(f"{len(coverage['missing'])} live photo(s) have no exported frame: {', '.join(coverage['missing'][:10])}")
    else:
        problem(f"source folder {root} is gone; cannot check live-photo coverage")

    report = {
        "manifest": str(mpath),
        "manifestSha256": sha256_file(mpath),
        "verifiedAt": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        "passed": not problems,
        "files": files,
        "liveCoverage": coverage,
        "problems": problems,
    }
    rpath = mpath.with_name(mpath.stem + ".verify.json")
    write_json_atomic(rpath, report)
    ok = sum(1 for r in files if r["ok"])
    print(f"{ok}/{len(files)} photo(s) pass ffprobe, Pillow EXIF, rename-media EXIF and mtime checks")
    print(f"live photos covered: {coverage['covered']}/{coverage['total']}")
    for msg in problems[:40]:
        print(f"problem: {msg}", file=sys.stderr)
    print(f"Report: {rpath}")
    if problems:
        sys.exit(1)
    print(f"PASSED. Next (dry run): bun .agents/skills/video-highlights/scripts/finish.js {mpath}")


# ---------- CLI ----------

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="command", required=True)

    def common_scan(p):
        p.add_argument("folder", help="folder of videos (searched recursively), e.g. media/2611-f-chengdu")
        p.add_argument("--tz", help="IANA zone for files without an offset (default: $TZ or this machine's zone)")
        p.add_argument("--min-res", type=parse_min_res, default=(3840, 2160),
                       help="minimum size of long videos, either orientation (default 3840x2160; 0 disables)")
        p.add_argument("--creation-time", choices=("auto", "start", "end"), default="auto",
                       help="whether creation_time marks the start or end of recording (default: auto, from gaps between clips)")
        p.add_argument("--out", help="export folder (default output/highlights/<folder name>)")

    p = sub.add_parser("scan", help="classify videos; changes nothing")
    common_scan(p)
    p.add_argument("--json", action="store_true")
    p.add_argument("-v", "--verbose", action="store_true")
    p.set_defaults(func=cmd_scan)

    p = sub.add_parser("candidates", help="sample, score and refine frames; write candidates.json and contact sheets")
    common_scan(p)
    p.add_argument("--work", help="work folder (default output/highlights-work/<folder name>)")
    p.add_argument("--only", nargs="+", help="process only these videos (key, basename or path relative to the folder)")
    p.add_argument("--redo", action="store_true", help="re-process videos that already have candidates")
    p.add_argument("--include-exported", action="store_true", help="also process videos that already have <basename>-f*.jpg in --out")
    p.add_argument("--no-jev", action="store_true", help="do not call radius/jev: long videos keep nothing automatically (choose frames with `mark --keep`), live photos keep their sharpest frame")
    p.add_argument("--no-keyframes", action="store_true", help="skip the keyframe pass and sample every --coarse-step seconds")
    p.add_argument("--jev-concurrency", type=int, default=4)
    p.add_argument("--preview-width", type=int, default=960)
    p.add_argument("--coarse-step", type=float, default=0.5, help="seconds between previews when keyframes are sparse (default 0.5)")
    p.add_argument("--coarse-jev-max", type=int, default=40, help="most previews per video sent to jev (default 40)")
    p.add_argument("--bursts", default="auto", help="full-resolution bursts per long video (default auto: 1 per 15s, 2..8)")
    p.add_argument("--burst-window", type=float, default=0.4, help="seconds either side of a burst centre (default 0.4)")
    p.add_argument("--burst-top", type=int, default=3, help="sharpest frames per burst re-scored with jev (default 3)")
    p.add_argument("--skip-first", type=float, default=0.1, help="ignore the first seconds of each clip, where encoders leave grain (default 0.1)")
    p.add_argument("--max-per-video", type=int, default=3)
    p.add_argument("--max-per-live", type=int, default=1)
    p.add_argument("--min-score", type=float, default=0.5, help="lowest jev score kept, 0..1 (default 0.5; live photos always keep their best)")
    p.add_argument("--min-gap", type=float, default=1.5, help="seconds between kept frames of one video (default 1.5)")
    p.add_argument("--dup-bits", type=int, default=6, help="dHash distance at or below which frames are duplicates (default 6)")
    p.add_argument("--tiles", type=int, default=4, help="grid used to find the sharpest region (default 4x4)")
    p.add_argument("--crop", type=int, default=1024, help="side of the 100%% crop sent to jev (default 1024)")
    p.add_argument("--quality", type=int, choices=(1, 2), default=2, help="ffmpeg -q:v for full-resolution JPEGs (default 2)")
    p.add_argument("--jpeg-matrix", choices=("bt601", "bt709"), default="bt601",
                   help="YCbCr matrix written into the JPEG (default bt601, what JFIF readers assume; bt709 shifts colour)")
    p.add_argument("--keep-bursts", action="store_true", help="keep every decoded burst frame, not just the finalists")
    p.set_defaults(func=cmd_candidates)

    p = sub.add_parser("mark", help="keep or drop candidate frames by id (e.g. 2611-f-chengdu-0003#2)")
    p.add_argument("work", help="work folder holding candidates.json")
    p.add_argument("--keep", nargs="+", default=[])
    p.add_argument("--drop", nargs="+", default=[])
    p.set_defaults(func=cmd_mark)

    p = sub.add_parser("export", help="write kept frames with EXIF (dry run unless --apply)")
    p.add_argument("work", help="work folder holding candidates.json")
    p.add_argument("--out", help="export folder (default: the one recorded in candidates.json)")
    p.add_argument("--only", nargs="+")
    p.add_argument("--skip-existing", action="store_true", help="skip videos that already have <basename>-f*.jpg instead of refusing")
    p.add_argument("--copy-make-model", action="store_true", help="copy Make/Model from the video's own QuickTime metadata when present")
    p.add_argument("--apply", action="store_true")
    p.set_defaults(func=cmd_export)

    p = sub.add_parser("verify", help="verify an export manifest; writes <manifest>.verify.json")
    p.add_argument("manifest")
    p.set_defaults(func=cmd_verify)

    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
