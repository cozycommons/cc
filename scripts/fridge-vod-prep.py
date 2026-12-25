#!/usr/bin/env python3
"""Prepare local video file(s) into a faststart Cozy Fridge VOD archive directory."""
from __future__ import annotations

import argparse
import datetime
import json
import math
import os
import re
import shlex
import shutil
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
TRACKLIST_RE = re.compile(
    r'^\s*'
    r'(?:\d+[.)]\s+)?'
    r'(?:\[(?P<b_ts>(?:\d{1,2}:)?\d{1,3}:\d{2})\]'
    r'|\((?P<p_ts>(?:\d{1,2}:)?\d{1,3}:\d{2})\)'
    r'|(?P<ts>(?:\d{1,2}:)?\d{1,3}:\d{2}))'
    r'\s+(?:[-–—|•]\s+)?(?P<body>.+?)\s*$'
)
BROWSER_SAFE_VIDEO = frozenset({'h264', 'vp8', 'vp9', 'av1'})
BROWSER_SAFE_AUDIO = frozenset({'aac', 'mp3', 'opus', 'vorbis', 'flac'})
VTT_EXTENSIONS = frozenset({'.vtt', '.srt'})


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


def valid_recorded_at(value: str) -> str | None:
    cleaned = value.strip()
    match = RECORDED_AT_RE.fullmatch(cleaned)
    if not match:
        return None
    year = int(match.group(1))
    if year < 1900 or year > 2100:
        return None
    if match.group(2) is None:
        return cleaned
    month = int(match.group(2))
    if month < 1 or month > 12:
        return None
    if match.group(3) is None:
        return cleaned
    day = int(match.group(3))
    try:
        datetime.date(year, month, day)
    except ValueError:
        return None
    return cleaned


def parse_subtitle_spec(spec: str) -> tuple[Path, str | None, str | None]:
    drive_prefix = ''
    rest = spec
    if len(spec) >= 2 and spec[0].isalpha() and spec[1] == ':':
        drive_prefix = spec[:2]
        rest = spec[2:]
    parts = rest.split(':', 2)
    path_str = drive_prefix + parts[0]
    path = Path(path_str) if path_str else Path()
    lang = clean_text(parts[1], 32) if len(parts) > 1 and parts[1].strip() else None
    label = clean_text(parts[2], MAX_TEXT_LEN) if len(parts) > 2 and parts[2].strip() else None
    return path, lang, label


def parse_tracklist(text: str, duration_s: float | None = None) -> list[dict]:
    chapters: list[dict] = []
    seen_times: set[int] = set()
    for line in text.splitlines():
        match = TRACKLIST_RE.match(line)
        if not match:
            continue
        ts_str = match.group('b_ts') or match.group('p_ts') or match.group('ts')
        parts = [int(part) for part in ts_str.split(':')]
        if len(parts) == 3:
            hours, mins, secs = parts
            if mins >= 60 or secs >= 60:
                continue
        else:
            hours = 0
            mins, secs = parts
            if secs >= 60:
                continue
        ts = hours * 3600 + mins * 60 + secs
        if duration_s is not None and ts >= duration_s:
            continue
        if ts in seen_times:
            continue
        body = clean_text(match.group('body'))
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
        disposition = stream.get('disposition') or {}
        if disposition.get('attached_pic') == 1:
            continue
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


def copy_or_convert_vtt(src: Path, dest: Path) -> None:
    if src.suffix.lower() == '.vtt':
        shutil.copyfile(src, dest)
    else:
        cmd = [
            'ffmpeg', '-nostdin', '-y', '-v', 'error',
            '-i', str(src),
            '-f', 'webvtt',
            str(dest),
        ]
        subprocess.run(cmd, check=True)


def format_cmd(cmd: list[str]) -> str:
    return subprocess.list2cmdline(cmd) if os.name == 'nt' else shlex.join(cmd)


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
    parser.add_argument(
        '--subtitles',
        action='append',
        default=[],
        help='Optional subtitle file PATH[:LANG[:LABEL]] (.vtt or .srt, repeatable)',
    )
    parser.add_argument('--chapters-vtt', dest='chapters_vtt', type=Path, help='Optional chapters .vtt (or .srt) file')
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

    recorded_at: str | None = None
    if args.recorded_at is not None:
        recorded_at = valid_recorded_at(args.recorded_at)
        if recorded_at is None:
            print('error: --recorded-at must be a valid YYYY, YYYY-MM, or YYYY-MM-DD date (1900-2100)', file=sys.stderr)
            return 2

    if args.poster_at is not None and (not math.isfinite(args.poster_at) or args.poster_at < 0):
        print(f'error: --poster-at must be a finite number >= 0 (got {args.poster_at!r})', file=sys.stderr)
        return 2

    if args.tracklist and len(args.inputs) > 1:
        print('error: --tracklist is only supported with a single input file', file=sys.stderr)
        return 2

    if args.tracklist and not args.tracklist.is_file():
        print(f'error: tracklist file not found: {args.tracklist}', file=sys.stderr)
        return 2

    parsed_subtitles: list[tuple[Path, str | None, str | None]] = []
    for raw_sub in args.subtitles:
        sub_path, lang, label = parse_subtitle_spec(raw_sub)
        if not sub_path.is_file():
            print(f'error: subtitle file not found: {sub_path}', file=sys.stderr)
            return 2
        if sub_path.suffix.lower() not in VTT_EXTENSIONS:
            print(f'error: subtitle file must be .vtt or .srt: {sub_path}', file=sys.stderr)
            return 2
        parsed_subtitles.append((sub_path, lang, label))

    if args.chapters_vtt is not None:
        if not args.chapters_vtt.is_file():
            print(f'error: chapters VTT file not found: {args.chapters_vtt}', file=sys.stderr)
            return 2
        if args.chapters_vtt.suffix.lower() not in VTT_EXTENSIONS:
            print(f'error: chapters VTT file must be .vtt or .srt: {args.chapters_vtt}', file=sys.stderr)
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

    tracklist_text = args.tracklist.read_text(encoding='utf-8-sig') if args.tracklist else None

    videos_meta: list[dict] = []
    first_probe: dict | None = None
    first_duration: float | None = None
    first_output: Path | None = None
    used_names: set[str] = set()

    for src in args.inputs:
        probe = probe_media(src)
        if first_probe is None:
            first_probe = probe
        for warning in check_codec_warnings(probe, src):
            print(f'warning: {warning}', file=sys.stderr)

        base_stem = slugify(src.stem) if len(args.inputs) > 1 else name
        out_name = f'{base_stem}.mp4'
        suffix = 2
        while out_name in used_names:
            out_name = f'{base_stem}-{suffix}.mp4'
            suffix += 1
        used_names.add(out_name)
        dest = out_dir / out_name

        remux_faststart(src, dest)
        size = dest.stat().st_size
        if size > MAX_ITEM_BYTES:
            dest.unlink(missing_ok=True)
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
    if args.poster_at is not None:
        poster_ts = args.poster_at
        if first_duration is not None and poster_ts >= first_duration:
            clamped = max(0.0, first_duration - 1.0)
            print(
                f'warning: --poster-at {poster_ts}s is >= duration {first_duration}s; clamping to {clamped:.3f}s',
                file=sys.stderr,
            )
            poster_ts = clamped
    else:
        poster_ts = (first_duration or 0) * 0.2
    if first_output is not None:
        extract_poster(first_output, poster_path, poster_ts)

    if args.chapters_vtt is not None:
        copy_or_convert_vtt(args.chapters_vtt, out_dir / 'chapters.vtt')
        used_names.add('chapters.vtt')

    subtitles_meta: list[dict] = []
    for sub_path, lang, sub_label in parsed_subtitles:
        sub_stem = slugify(sub_path.stem)
        if sub_stem == 'chapters':
            sub_stem = 'subtitles'
        sub_name = f'{sub_stem}.vtt'
        sub_suffix = 2
        while sub_name in used_names:
            sub_name = f'{sub_stem}-{sub_suffix}.vtt'
            sub_suffix += 1
        used_names.add(sub_name)
        copy_or_convert_vtt(sub_path, out_dir / sub_name)
        sub_entry: dict = {'path': sub_name}
        if lang:
            sub_entry['lang'] = lang
        if sub_label:
            sub_entry['label'] = sub_label
        subtitles_meta.append(sub_entry)

    manifest: dict = {'version': 1, 'title': title}
    for key, val in (
        ('subtitle', clean_text(args.subtitle)),
        ('event', clean_text(args.event)),
        ('venue', clean_text(args.venue)),
        ('recorded_at', recorded_at),
    ):
        if val:
            manifest[key] = val

    if first_duration is not None and len(args.inputs) == 1:
        manifest['duration_s'] = first_duration
    if poster_path.is_file():
        manifest['poster'] = 'poster.jpg'

    clean_tags = list(dict.fromkeys(
        t for t in (clean_text(raw, MAX_TAG_LEN) for raw in args.tag) if t
    ))[:MAX_TAGS]
    if clean_tags:
        manifest['tags'] = clean_tags

    if len(args.inputs) == 1:
        if tracklist_text is not None:
            chapters = parse_tracklist(tracklist_text, first_duration)
        elif first_probe is not None:
            chapters = parse_embedded_chapters(first_probe, first_duration)
        else:
            chapters = []
        if chapters:
            manifest['chapters'] = chapters

    if subtitles_meta:
        manifest['subtitles'] = subtitles_meta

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
    print(format_cmd(freeze_cmd))

    if args.freeze:
        subprocess.run(freeze_cmd, check=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
