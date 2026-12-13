---
name: rename-media
description: Rename incoming photos, videos and audio in a folder (and its subfolders) to <prefix>-0001.ext, <prefix>-0002.ext, … in capture-time order, reading the time from EXIF/QuickTime metadata, then the filename, then the file's creation time. The prefix defaults to the folder's own name. Use when the person gives a folder of new footage, with or without a prefix, and asks to rename, number or sequence the media files.
---

# Rename incoming media

The person gives a **folder** and, optionally, a **prefix**. Ask for the folder if it is missing. If they give no prefix, the prefix is the folder's base name: `media/2611-chengdu` gives `2611-chengdu-0001.jpg`, …. Leave the prefix argument out and the script uses that name; say in the plan which prefix it used.

Every media file under the folder is renamed in place to `<prefix>-<NNNN><ext>`. The number has 4 digits and starts at `0001`, and the original extension is kept unchanged (`.HEIC` stays `.HEIC`). Files stay in their own folders.

## Order

- **Depth-first:** in each folder, that folder's own media files come first, then each subfolder in natural name order (`a`, `b`, `day2`, `day10`).
- **One counter** runs across the whole tree, so `phone/` might hold 0001–0940 and `phone/edits/` 0941–0960.
- **Inside a folder:** files are sorted by capture time, oldest first. Ties go to the natural order of the original name.

## Capture time

The first source that gives a valid time wins:

1. **metadata**: EXIF `DateTimeOriginal` (then `CreateDate`, then `DateTime`) for JPEG, HEIC/HEIF/AVIF, PNG, WebP and TIFF-based RAW. For MP4/MOV/INSV it is Apple's `com.apple.quicktime.creationdate`, or else the `mvhd` creation time (UTC).
2. **filename**: a date and time such as `IMG_20261126_123629`, `VID_20261127_071437_025`, `PXL_20261126_123629123` or `2026-11-26 12.36.29`. Failing that, a date alone such as `IMG-20261126-WA0001`, or a Unix timestamp such as `mmexport1795746797147`. Numbers that are not valid dates (`IMG_8829`, `740`) are ignored.
3. **fs**: the file's creation (birth) time. On filesystems without one, the modification time is used.

All times are compared as absolute instants. Times that carry no zone (EXIF without `OffsetTime*`, and filename times) are read in the process's local time zone. If the media was shot in another zone, set `TZ` for the run, for example `TZ=Europe/Paris bun …`. The plan prints the zone it used.

The script parses the metadata itself and needs only Bun; it does not use exiftool or ffprobe.

## Steps

The script is `.agents/skills/rename-media/scripts/rename-media.js`. Run it with `bun` from the repository root.

1. **Dry run.** Nothing changes:

   ```sh
   bun .agents/skills/rename-media/scripts/rename-media.js <folder> [prefix]
   ```

   Each line shows the capture time, its source (`metadata` / `filename` / `fs`), the old path and the new name. The summary lists counts per source, the non-media files it skipped, and the time zone. For large folders, save the output to a file and read the summary and a sample rather than the whole list. Add `--json` for machine-readable output.

2. **Report the plan to the person:**
   - how many files, the first and last few renames, and the counts per source;
   - the files that fell back to `fs`, which are usually edited exports or messaging-app media with the metadata stripped, so their position may be wrong;
   - any skipped non-media files. Sidecars such as `.xmp`, `.aae`, `.lrv` and `.thm` keep their old names and lose their pairing with the renamed file.

   Rename only after the person confirms, unless they already said to go ahead.

3. **Apply:**

   ```sh
   bun .agents/skills/rename-media/scripts/rename-media.js <folder> [prefix] --apply
   ```

   The script checks every target first, and aborts with nothing changed if a target name already belongs to a file it isn't renaming. It then renames in two phases through temporary names, so a re-run can't overwrite anything. If a rename fails part-way, it puts back the files it already moved.

   It writes an undo manifest, `rename-media-<timestamp>.json`, in the folder. Report its path.

4. **Undo**, if the person asks:

   ```sh
   bun .agents/skills/rename-media/scripts/rename-media.js --undo <folder>/rename-media-<timestamp>.json
   ```

   After several runs, undo the manifests newest first.

## Notes

- Hidden files and folders are skipped, including `.DS_Store` and the `._*` AppleDouble files that macOS writes on external drives.
- Renaming throws away filename timestamps. Running the skill again on already-renamed files can reorder those that had no metadata, because they then fall back to `fs`. To re-sequence, undo first, or warn the person.
- More than 9999 media files can't fit 4 digits, so the script stops; ask the person how to split the folder.
- Never rename media you were only asked to inspect. The dry run is the default for that reason.
