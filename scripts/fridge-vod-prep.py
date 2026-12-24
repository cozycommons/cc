#!/usr/bin/env python3
"""Prepare local video file(s) into a faststart Cozy Fridge VOD archive directory."""
from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path

MAX_ITEM_BYTES = 4 * (1 << 30)
MAX_TEXT_LEN = 200
MAX_TAGS = 12
MAX_TAG_LEN = 32
MAX_CHAPTERS = 500
LABEL_RE = re.compile(r'^[a-z0-9-]{1,48}$')
RECORDED_AT_RE = re.compile(r'^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$')
TRACKLIST_RE = re.compile(r'^\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s+(?:[-–—|•]\s+)?(.+?)\s*$')
BROWSER_SAFE_VIDEO = frozenset({'h264', 'vp8', 'vp9', 'av1'})
BROWSER_SAFE_AUDIO = frozenset({'aac', 'mp3', 'opus', 'vorbis', 'flac'})


def slugify(text: str) -> str:
    slug = re.sub(r'[^a-z0-9]+', '-', text.lower()).strip('-')
    return (slug[:48].rstrip('-') or 'vod')


def clean_text(value: str | None, max_len: int = MAX_TEXT_LEN) -> str | None:
    if value is None:
        return None
    cleaned = re.sub(r'[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]', '', value).strip()
    if not cleaned:
        return None
    return cleaned[:max_len]


def parse_tracklist(text: str, duration_s: float | None = None) -> list[dict]:
    chapters: list[dict] = []
    seen_times: set[int] = set()
    for line in text.splitlines():
        match = TRACKLIST_RE.match(line)
        if not match:
            continue
        hours = int(match.group(1) or 0)
        mins = int(match.group(2))
        secs = int(match.group(3))
        if mins >= 60 or secs >= 60:
            continue
        ts = hours * 3600 + mins * 60 + secs
        if duration_s is not None and ts >= duration_s:
            continue
        if ts in seen_times:
            continue
        body = clean_text(match.group(4))
        if not body:
            continue
        seen_times.add(ts)
        artist = None
        title = body
        for sep in (' - ', ' – ', ' — '):
            if sep in body:
                left, right = body.split(sep, 1)
                a = clean_text(left)
                t = clean_text(right)
                if a and t:
                    artist, title = a, t
                break
        entry: dict = {'time': ts, 'title': title}
        if artist:
            entry['artist'] = artist
        chapters.append(entry)
    chapters.sort(key=lambda item: item['time'])
    return chapters[:MAX_CHAPTERS]


def parse_embedded_chapters(probe: dict, duration_s: float | None = None) -> list[dict]:
    chapters: list[dict] = []
    seen: set[int] = set()
    for raw in probe.get('chapters') or []:
        try:
            ts = int(float(raw.get('start_time', -1)))
        except (TypeError, ValueError):
            continue
        if ts < 0 or ts in seen:
            continue
        if duration_s is not None and ts >= duration_s:
            continue
        tags = raw.get('tags') or {}
        title = clean_text(tags.get('title'))
        if not title:
            continue
        seen.add(ts)
        chapters.append({'time': ts, 'title': title})
    chapters.sort(key=lambda item: item['time'])
    return chapters[:MAX_CHAPTERS]


def probe_media(path: Path) -> dict:
    cmd = ['ffprobe', '-v', 'error', '-show_format', '-show_streams', '-show_chapters', '-of', 'json', str(path)]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return json.loads(proc.stdout)


def check_codec_warnings(probe: dict, path: Path) -> list[str]:
    warnings: list[str] = []
    for stream in probe.get('streams') or []:
        kind = stream.get('codec_type')
        codec = (stream.get('codec_name') or '').lower()
        if kind == 'video' and codec and codec not in BROWSER_SAFE_VIDEO:
            warnings.append(f'{path.name}: video codec {codec!r} may not play in all browsers')
        elif kind == 'audio' and codec and codec not in BROWSER_SAFE_AUDIO:
            warnings.append(f'{path.name}: audio codec {codec!r} may not play in all browsers')
    return warnings


def remux_faststart(src: Path, dest: Path) -> None:
    cmd = [
        'ffmpeg', '-nostdin', '-y', '-v', 'error',
        '-i', str(src),
        '-map', '0:v:0', '-map', '0:a?', '-sn', '-dn',
        '-c', 'copy', '-movflags', '+faststart',
        str(dest),
    ]
    subprocess.run(cmd, check=True)


def extract_poster(video_path: Path, poster_path: Path, timestamp_s: float) -> None:
    cmd = [
        'ffmpeg', '-nostdin', '-y', '-v', 'error',
        '-ss', f'{max(0.0, timestamp_s):.3f}',
        '-i', str(video_path),
        '-frames:v', '1', '-update', '1',
        '-vf', 'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720',
        '-q:v', '3',
        str(poster_path),
    ]
    subprocess.run(cmd, check=True)


def write_json_atomic(path: Path, payload: dict) -> None:
    data = json.dumps(payload, indent=2, ensure_ascii=False) + '\n'
    fd, tmp_name = tempfile.mkstemp(prefix='.vod-', suffix='.tmp', dir=str(path.parent))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(data)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description='Prepare faststart VOD archive for Cozy Fridge.')
    parser.add_argument('inputs', nargs='+', type=Path, help='Input video file(s)')
    parser.add_argument('--out', required=True, type=Path, help='Output staging directory (must be missing or empty)')
    parser.add_argument('--title', required=True, help='Display title for vod.json')
    parser.add_argument('--subtitle', help='Optional artist or subtitle')
    parser.add_argument('--event', help='Optional event name')
    parser.add_argument('--venue', help='Optional venue name')
    parser.add_argument('--recorded-at', dest='recorded_at', help='Optional YYYY, YYYY-MM, or YYYY-MM-DD date')
    parser.add_argument('--tag', action='append', default=[], help='Optional tag (repeatable, up to 12)')
    parser.add_argument('--tracklist', type=Path, help='Optional tracklist file (single input only)')
    parser.add_argument('--poster-at', dest='poster_at', type=float, help='Timestamp in seconds for poster frame')
    parser.add_argument('--name', help='Fridge object name ([a-z0-9-]{1,48})')
    parser.add_argument('--label', help='Fridge library label ([a-z0-9-]{1,48})')
    parser.add_argument('--freeze', action='store_true', help='Run fridge freeze --publish after preparing')
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    title = clean_text(args.title)
    if not title:
        print('error: --title must be non-empty text', file=sys.stderr)
        return 2

    if args.recorded_at and not RECORDED_AT_RE.fullmatch(args.recorded_at.strip()):
        print('error: --recorded-at must be YYYY, YYYY-MM, or YYYY-MM-DD', file=sys.stderr)
        return 2

    if args.tracklist and len(args.inputs) > 1:
        print('error: --tracklist is only supported with a single input file', file=sys.stderr)
        return 2

    name = args.name or slugify(title)
    label = args.label or name
    for flag, value in (('--name', name), ('--label', label)):
        if not LABEL_RE.fullmatch(value):
            print(f'error: {flag} must match ^[a-z0-9-]{{1,48}}$ (got {value!r})', file=sys.stderr)
            return 2

    for src in args.inputs:
        if not src.is_file():
            print(f'error: input file not found: {src}', file=sys.stderr)
            return 2

    out_dir: Path = args.out
    if out_dir.exists():
        if not out_dir.is_dir() or any(out_dir.iterdir()):
            print(f'error: --out must be missing or an empty directory: {out_dir}', file=sys.stderr)
            return 2
    else:
        out_dir.mkdir(parents=True, exist_ok=True)

    tracklist_text = args.tracklist.read_text(encoding='utf-8') if args.tracklist else None

    videos_meta: list[dict] = []
    first_duration: float | None = None
    first_output: Path | None = None
    used_names: set[str] = set()

    for idx, src in enumerate(args.inputs):
        probe = probe_media(src)
        for warning in check_codec_warnings(probe, src):
            print(f'warning: {warning}', file=sys.stderr)

        base_stem = slugify(src.stem) if len(args.inputs) > 1 else name
        out_name = f'{base_stem}.mp4'
        if out_name in used_names:
            out_name = f'{base_stem}-{idx + 1}.mp4'
        used_names.add(out_name)
        dest = out_dir / out_name

        remux_faststart(src, dest)
        size = dest.stat().st_size
        if size > MAX_ITEM_BYTES:
            print(
                f'error: {dest.name} is {size} bytes, exceeding the 4 GiB Fridge hot-cache item limit',
                file=sys.stderr,
            )
            return 1

        raw_dur = (probe.get('format') or {}).get('duration')
        duration_s = round(float(raw_dur)) if raw_dur is not None else None
        if duration_s is not None and duration_s <= 0:
            duration_s = None
        if first_duration is None and duration_s is not None:
            first_duration = duration_s
        if first_output is None:
            first_output = dest

        entry: dict = {'path': out_name}
        if len(args.inputs) > 1:
            entry['title'] = clean_text(src.stem) or out_name
        if duration_s is not None:
            entry['duration_s'] = duration_s
        embedded = parse_embedded_chapters(probe, duration_s)
        if embedded and len(args.inputs) > 1:
            entry['chapters'] = embedded
        videos_meta.append(entry)

    poster_path = out_dir / 'poster.jpg'
    poster_ts = args.poster_at if args.poster_at is not None else ((first_duration or 0) * 0.2)
    if first_output is not None:
        extract_poster(first_output, poster_path, poster_ts)

    manifest: dict = {'version': 1, 'title': title}
    for key, val in (
        ('subtitle', clean_text(args.subtitle)),
        ('event', clean_text(args.event)),
        ('venue', clean_text(args.venue)),
        ('recorded_at', args.recorded_at.strip() if args.recorded_at else None),
    ):
        if val:
            manifest[key] = val

    if first_duration is not None and len(args.inputs) == 1:
        manifest['duration_s'] = first_duration
    if poster_path.is_file():
        manifest['poster'] = 'poster.jpg'

    clean_tags = [t for t in (clean_text(raw, MAX_TAG_LEN) for raw in args.tag) if t][:MAX_TAGS]
    if clean_tags:
        manifest['tags'] = clean_tags

    if len(args.inputs) == 1:
        if tracklist_text is not None:
            chapters = parse_tracklist(tracklist_text, first_duration)
        else:
            chapters = parse_embedded_chapters(probe_media(args.inputs[0]), first_duration)
        if chapters:
            manifest['chapters'] = chapters

    manifest['videos'] = videos_meta
    write_json_atomic(out_dir / 'vod.json', manifest)

    freeze_cmd = [
        'fridge', 'freeze', str(out_dir),
        '--ns', 'media/vods',
        '--name', name,
        '--block-size', '2MiB',
        '--publish',
        '--kind', 'media',
        '--label', label,
    ]
    print(shlex.join(freeze_cmd))

    if args.freeze:
        subprocess.run(freeze_cmd, check=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
