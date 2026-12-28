"""GPU-accelerated media render and proxy jobs for the shared Cozy Commons PC worker.

Large inputs and outputs stay in project-owned object storage and are passed
as short-lived presigned HTTPS GET/PUT URLs.
"""

from functools import lru_cache
import json
import math
import os
from pathlib import Path
import subprocess
from typing import Literal
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .jobs import Job, Resources

FPS = 30
PROXY_WIDTH = 1280
PROXY_HEIGHT = 720
SAMPLE_RATE = 48000
FADE_SAMPLES = SAMPLE_RATE * 15 // 1000
MAX_SOURCE_BYTES = 5 * 1024**3
MAX_PROXY_BYTES = 512 * 1024**2
# Stay safely under Cloudflare R2 / S3's 5 GiB single-PUT object limit.
MAX_SINGLE_PUT_BYTES = int(4.6 * 1024**3)
PROXY_MAXRATE_KBPS = 3500
PROXY_MIN_KBPS = 300
PROXY_AUDIO_KBPS = 128
MP4_OVERHEAD_KBPS = 16
PROXY_SIZE_MARGIN = 0.95  # Leaves room for rate-control overshoot.
LOOPBACK_HOSTS = {'127.0.0.1', 'localhost', '::1'}


def _validate_transfer_url(value: str) -> str:
    parts = urlsplit(value)
    if parts.scheme == 'https' and parts.netloc:
        return value
    if parts.scheme == 'http' and parts.hostname in LOOPBACK_HOSTS and parts.netloc:
        return value
    raise ValueError('Transfer URLs must use https (or http on loopback)')


class SourceRef(BaseModel):
    model_config = ConfigDict(extra='forbid')
    asset_id: str = Field(min_length=1, max_length=64)
    url: str = Field(min_length=1, max_length=4096)

    @field_validator('url')
    @classmethod
    def _check_url(cls, v: str) -> str:
        return _validate_transfer_url(v)


class ClipWindow(BaseModel):
    model_config = ConfigDict(extra='forbid')
    asset_id: str = Field(min_length=1, max_length=64)
    start_ms: int = Field(ge=0)
    end_ms: int = Field(gt=0)


class OverlaySpec(BaseModel):
    model_config = ConfigDict(extra='allow')
    kind: Literal['text', 'image']
    start_ms: int = Field(ge=0)
    end_ms: int = Field(gt=0)
    x: float = Field(default=0.1, ge=0.0, lt=1.0)
    y: float = Field(default=0.1, ge=0.0, le=0.99)
    width: float = Field(default=0.8, ge=0.05, le=1.0)
    text: str | None = Field(default=None, max_length=240)
    font_size: float = Field(default=0.055, ge=0.02, le=0.2)
    color: Literal['white', 'black'] = 'white'
    background: Literal['black', 'white', 'none'] = 'black'
    url: str | None = Field(default=None, max_length=4096)

    @field_validator('url')
    @classmethod
    def _check_url(cls, v: str | None) -> str | None:
        return None if v is None else _validate_transfer_url(v)


class RenderEditInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    quality: Literal['proxy', 'original'] = 'proxy'
    sources: list[SourceRef] = Field(min_length=1, max_length=100)
    clips: list[ClipWindow] = Field(min_length=1, max_length=100)
    overlays: list[OverlaySpec] = Field(default_factory=list, max_length=16)
    output_put_url: str = Field(min_length=1, max_length=4096)
    output_put_headers: dict[str, str] = Field(default_factory=dict)

    @field_validator('output_put_url')
    @classmethod
    def _check_output_url(cls, v: str) -> str:
        return _validate_transfer_url(v)


class RenderEditOutput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    duration_ms: int
    size_bytes: int
    encoder: str


class SignedOutput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    url: str = Field(min_length=1, max_length=4096)
    headers: dict[str, str] = Field(default_factory=dict)

    @field_validator('url')
    @classmethod
    def _check_url(cls, v: str) -> str:
        return _validate_transfer_url(v)


class GenerateProxyInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    source_url: str = Field(min_length=1, max_length=4096)
    outputs: dict[Literal['thumbnail', 'proxy', 'audio'], SignedOutput] = Field(min_length=1)

    @field_validator('source_url')
    @classmethod
    def _check_url(cls, v: str) -> str:
        return _validate_transfer_url(v)


class GenerateProxyOutput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    uploaded: list[str]
    duration_ms: int
    encoder: str


def _resolve_binary(env_var: str, binary: str) -> str:
    configured = os.environ.get(env_var, '').strip()
    if configured:
        return configured
    for candidate in (
        Path.cwd() / 'ffmpeg' / 'bin' / binary,
        Path.home() / '.local' / 'share' / 'crowdset-worker' / 'ffmpeg' / 'bin' / binary,
    ):
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return binary


def _ffmpeg_bin() -> str:
    return _resolve_binary('CC_MEDIA_FFMPEG', 'ffmpeg')


def _ffprobe_bin() -> str:
    return _resolve_binary('CC_MEDIA_FFPROBE', 'ffprobe')


@lru_cache(maxsize=1)
def _probe_nvenc() -> bool:
    try:
        res = subprocess.run(
            [
                _ffmpeg_bin(), '-nostdin', '-v', 'error',
                '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1',
                '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-',
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return res.returncode == 0


def select_encoder() -> str:
    configured = os.environ.get('CC_MEDIA_VIDEO_ENCODER', 'auto').strip().lower() or 'auto'
    if configured == 'auto':
        return 'h264_nvenc' if _probe_nvenc() else 'libx264'
    if configured in ('h264_nvenc', 'libx264'):
        return configured
    raise ValueError(f'Unsupported CC_MEDIA_VIDEO_ENCODER: {configured}')


def max_video_kbps_for_duration(duration_ms: int, width: int, height: int) -> int:
    """Cap average/peak video bitrate so final MP4 stays under R2's 5 GiB single-PUT limit."""
    high_res = width * height > 1920 * 1080
    base_kbps = 24000 if high_res else 8000
    seconds = max(1.0, duration_ms / 1000.0)
    # Reserve 256 kbps for 128k AAC audio + MP4 container overhead.
    budget_kbps = int((MAX_SINGLE_PUT_BYTES * 8) / seconds / 1000.0) - 256
    return max(1500, min(base_kbps, budget_kbps))


def proxy_video_kbps(seconds: float) -> int:
    """Peak proxy video bitrate that keeps the whole file under MAX_PROXY_BYTES.

    The floor stops quality collapsing. It fits about 2.5 hours; a longer source
    can still hit the size limit, and then fails the duration check.
    """
    budget_kbps = MAX_PROXY_BYTES * 8 * PROXY_SIZE_MARGIN / 1000 / max(1.0, seconds)
    return max(PROXY_MIN_KBPS, min(PROXY_MAXRATE_KBPS, int(budget_kbps) - PROXY_AUDIO_KBPS - MP4_OVERHEAD_KBPS))


def ffmpeg_threads() -> int | None:
    """The job's thread budget, or None outside a worker, where FFmpeg chooses."""
    for name in ('FFMPEG_THREADS', 'CC_JOB_CPU'):
        try:
            return max(1, int(os.environ[name]))
        except (KeyError, ValueError):
            continue
    return None


def _ffmpeg_command(*args: str) -> list[str]:
    """An FFmpeg command whose first input and single output (the last argument) use the thread budget.

    `-threads` applies to one file at a time: before an input it bounds decoding, and
    before the output it bounds encoding. Filters have their own pools.
    """
    command = [_ffmpeg_bin(), '-y', '-nostdin', '-v', 'error']
    threads = ffmpeg_threads()
    if threads is None:
        return [*command, *args]
    limit = ['-threads', str(threads)]
    return [*command, '-filter_threads', str(threads), '-filter_complex_threads', str(threads),
            *limit, *args[:-1], *limit, args[-1]]


def encoder_args(
    width: int,
    height: int,
    encoder: str,
    *,
    maxrate_kbps: int | None = None,
) -> list[str]:
    high_res = width * height > 1920 * 1080
    if encoder == 'h264_nvenc':
        args = [
            '-c:v', 'h264_nvenc', '-pix_fmt', 'yuv420p',
            '-preset', 'p4', '-rc', 'vbr',
            '-cq', '22' if high_res else '23', '-b:v', '0',
        ]
    else:
        args = [
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
            '-preset', 'fast', '-crf', '22' if high_res else '23',
        ]
    if maxrate_kbps is not None:
        args.extend(['-maxrate', f'{maxrate_kbps}k', '-bufsize', f'{maxrate_kbps * 2}k'])
    return args


def _download_file(url: str, destination: Path, *, max_bytes: int = MAX_SOURCE_BYTES) -> Path:
    total = 0
    with httpx.Client(timeout=httpx.Timeout(30.0, read=600.0), follow_redirects=False) as client:
        with client.stream('GET', url) as response:
            response.raise_for_status()
            with destination.open('wb') as out:
                for chunk in response.iter_bytes(chunk_size=1024 * 1024):
                    total += len(chunk)
                    if total > max_bytes:
                        raise RuntimeError('Source file exceeds size limit')
                    out.write(chunk)
    return destination


def _upload_file(url: str, headers: dict[str, str], source: Path) -> None:
    req_headers = {**headers, 'Content-Length': str(source.stat().st_size)}

    def _chunks():
        with source.open('rb') as handle:
            while data := handle.read(1024 * 1024):
                yield data

    with httpx.Client(timeout=httpx.Timeout(30.0, write=600.0), follow_redirects=False) as client:
        response = client.put(url, headers=req_headers, content=_chunks())
        response.raise_for_status()


def _probe(path: Path) -> dict:
    raw = subprocess.check_output(
        [
            _ffprobe_bin(), '-v', 'error', '-of', 'json',
            '-show_entries',
            'format=duration:stream=index,codec_type,width,height,duration:stream_disposition=attached_pic:stream_side_data=rotation',
            str(path),
        ],
        stdin=subprocess.DEVNULL,
        timeout=60,
    )
    return json.loads(raw)


def _video_stream(info: dict) -> dict:
    for stream in info.get('streams', []):
        if stream.get('codec_type') == 'video' and not stream.get('disposition', {}).get('attached_pic'):
            return stream
    raise RuntimeError('Video stream missing')


def _has_audio(info: dict) -> bool:
    return any(stream.get('codec_type') == 'audio' for stream in info.get('streams', []))


def _seconds(entry: dict) -> float | None:
    """A probed format or stream duration, or None if it is absent or unusable."""
    try:
        seconds = float(entry['duration'])
    except (KeyError, TypeError, ValueError):
        return None
    return seconds if math.isfinite(seconds) and seconds > 0 else None


def _kept_streams(info: dict) -> list[dict]:
    """The tracks a proxy keeps: the main video and the first audio, if any."""
    audio = [stream for stream in info.get('streams', []) if stream.get('codec_type') == 'audio']
    return [_video_stream(info), *audio[:1]]


def _proxy_seconds(info: dict) -> float:
    """How long a proxy of this source runs: its longest kept track, else the container length."""
    kept = [_seconds(stream) for stream in _kept_streams(info)]
    if None in kept:
        return _seconds(info.get('format', {})) or 0.0
    return max(kept)


def _verify_proxy_duration(source: dict, proxy: dict) -> None:
    """Reject a proxy that `-fs` or a damaged source cut short; ffmpeg still exits 0 for both."""
    actual = _seconds(proxy.get('format', {}))
    if actual is None:
        raise RuntimeError('Proxy has no playable duration')
    # `-fs` can end one track long before the other, so compare tracks when their lengths are
    # known. The container length also counts source tracks that the proxy leaves out.
    expected = [_seconds(stream) for stream in _kept_streams(source)]
    produced = [_seconds(stream) or actual for stream in _kept_streams(proxy)]
    if None in expected or len(expected) != len(produced):
        expected, produced = [_seconds(source.get('format', {}))], [actual]
    for want, got in zip(expected, produced):
        if want is None:
            continue
        # Allow for frame rounding and audio padding, not for a missing ending.
        tolerance = max(0.5, min(2.0, want * 0.01))
        if got < want - tolerance:
            raise RuntimeError(f'Proxy is truncated: {got:.1f}s of {want:.1f}s')


def _display_dims(stream: dict) -> tuple[int, int]:
    width, height = int(stream.get('width', 0)), int(stream.get('height', 0))
    if not (0 < width <= 8192 and 0 < height <= 8192):
        raise RuntimeError('Unsupported video dimensions')
    if any(abs(item.get('rotation', 0)) % 180 == 90 for item in stream.get('side_data_list', [])):
        return height, width
    return width, height


def _square_pixel_scale(max_width: int, max_height: int) -> str:
    w = f'min({max_width},iw)'
    h = f'min({max_height},ih)'
    return f"scale='max(2,trunc(min({w},{h}*dar)/2)*2)':'max(2,trunc(min({h},{w}/dar)/2)*2)',setsar=1"


def _escape_drawtext(text: str) -> str:
    return (
        text.replace('\\', '\\\\')
        .replace(':', '\\:')
        .replace("'", "\\'")
        .replace('%', '\\%')
    )


def _cleanup_paths(paths: list[Path]) -> None:
    for path in paths:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass


def render_edit_job(value: RenderEditInput, workdir: Path) -> RenderEditOutput:
    work = Path(workdir)
    encoder = select_encoder()
    temp_files: list[Path] = []
    try:
        source_paths: dict[str, Path] = {}
        infos: dict[str, dict] = {}
        for index, ref in enumerate(value.sources):
            dest = work / f'src_{index}.mp4'
            temp_files.append(dest)
            _download_file(ref.url, dest)
            source_paths[ref.asset_id] = dest
            infos[ref.asset_id] = _probe(dest)

        if value.quality == 'original':
            width = height = 0
            for info in infos.values():
                w, h = _display_dims(_video_stream(info))
                width = max(width, w)
                height = max(height, h)
            width += width % 2
            height += height % 2
        else:
            width, height = PROXY_WIDTH, PROXY_HEIGHT

        overlay_images: dict[int, Path] = {}
        for idx, ov in enumerate(value.overlays):
            if ov.kind == 'image' and ov.url:
                img_path = work / f'overlay_{idx}'
                temp_files.append(img_path)
                _download_file(ov.url, img_path, max_bytes=64 * 1024 * 1024)
                overlay_images[idx] = img_path

        segments: list[Path] = []
        total_duration_ms = sum(max(0, c.end_ms - c.start_ms) for c in value.clips)
        video_maxrate_kbps = max_video_kbps_for_duration(total_duration_ms, width, height)
        elapsed_ms = 0
        frame_count = 0
        for index, clip in enumerate(value.clips):
            if clip.asset_id not in source_paths:
                raise ValueError(f'Clip references unknown asset_id: {clip.asset_id}')
            if clip.end_ms <= clip.start_ms:
                raise ValueError('Clip end_ms must be greater than start_ms')
            duration_ms = clip.end_ms - clip.start_ms
            clip_start_timeline_ms = elapsed_ms
            elapsed_ms += duration_ms
            end_frame = (elapsed_ms * FPS + 500) // 1000
            frames = end_frame - frame_count
            if frames <= 0:
                raise ValueError('Invalid clip frame window')
            frame_count = end_frame

            src = source_paths[clip.asset_id]
            info = infos[clip.asset_id]
            stream = _video_stream(info)
            has_audio = _has_audio(info)
            samples = frames * (SAMPLE_RATE // FPS)
            fade = min(FADE_SAMPLES, samples // 2)

            cmd = [
                '-ss', f'{clip.start_ms}ms', '-t', f'{duration_ms}ms',
                '-i', str(src),
            ]
            audio_map = '0:a:0'
            next_input = 1
            if not has_audio:
                cmd.extend(['-f', 'lavfi', '-i', f'anullsrc=cl=stereo:r={SAMPLE_RATE}'])
                audio_map = '1:a:0'
                next_input = 2

            base_vf = (
                f'fps={FPS}:start_time=0,tpad=stop_mode=clone:stop=-1,trim=end_frame={frames},'
                f'scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,'
                f'pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1'
            )
            # Apply overlays touching this clip window in timeline time.
            active = [
                (idx, ov)
                for idx, ov in enumerate(value.overlays)
                if ov.start_ms < elapsed_ms and ov.end_ms > clip_start_timeline_ms
            ]
            filter_parts = [f"[0:{stream['index']}]{base_vf}[v0]"]
            cur_label = 'v0'
            for step, (ov_idx, ov) in enumerate(active, 1):
                local_start = max(0.0, (ov.start_ms - clip_start_timeline_ms) / 1000.0)
                local_end = min(duration_ms / 1000.0, (ov.end_ms - clip_start_timeline_ms) / 1000.0)
                enable = f"between(t,{local_start:.3f},{local_end:.3f})"
                out_label = f'v{step}'
                if ov.kind == 'text' and ov.text:
                    px = int(round(ov.x * width))
                    py = int(round(ov.y * height))
                    fs = max(12, int(round(ov.font_size * height)))
                    box = ''
                    if ov.background != 'none':
                        box = f':box=1:boxcolor={ov.background}@0.65:boxborderw=8'
                    escaped = _escape_drawtext(ov.text)
                    filter_parts.append(
                        f"[{cur_label}]drawtext=text='{escaped}':x={px}:y={py}:fontsize={fs}:fontcolor={ov.color}{box}:enable='{enable}'[{out_label}]"
                    )
                elif ov.kind == 'image' and ov_idx in overlay_images:
                    cmd.extend(['-i', str(overlay_images[ov_idx])])
                    img_in = next_input
                    next_input += 1
                    px = int(round(ov.x * width))
                    py = int(round(ov.y * height))
                    ow = max(2, int(round(ov.width * width)) // 2 * 2)
                    filter_parts.append(f'[{img_in}:v]scale={ow}:-1[ov{step}]')
                    filter_parts.append(
                        f"[{cur_label}][ov{step}]overlay=x={px}:y={py}:enable='{enable}'[{out_label}]"
                    )
                else:
                    continue
                cur_label = out_label

            seg = work / f'seg_{index:03d}.mov'
            temp_files.append(seg)
            cmd.extend([
                '-filter_complex', ';'.join(filter_parts),
                '-map', f'[{cur_label}]',
                '-map', audio_map,
                '-map_metadata', '-1', '-map_chapters', '-1',
                '-af', (
                    f'aresample={SAMPLE_RATE}:async=1:first_pts=0,apad=whole_len={samples},atrim=end_sample={samples},'
                    f'afade=t=in:ns={fade},afade=t=out:ss={samples - fade}:ns={fade}'
                ),
                *encoder_args(width, height, encoder, maxrate_kbps=video_maxrate_kbps),
                '-c:a', 'pcm_s16le', '-ac', '2',
                str(seg),
            ])
            subprocess.run(_ffmpeg_command(*cmd), stdin=subprocess.DEVNULL, check=True)
            segments.append(seg)

        manifest = work / 'segments.ffconcat'
        temp_files.append(manifest)
        manifest.write_text(''.join(f'file {seg.name}\n' for seg in segments), encoding='ascii')
        output = work / 'render.mp4'
        temp_files.append(output)
        subprocess.run(
            _ffmpeg_command(
                '-f', 'concat', '-safe', '0', '-i', str(manifest),
                '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
                str(output),
            ),
            stdin=subprocess.DEVNULL,
            check=True,
        )
        out_info = _probe(output)
        _video_stream(out_info)
        duration_ms = int(round(float(out_info['format']['duration']) * 1000))
        size_bytes = output.stat().st_size
        _upload_file(value.output_put_url, value.output_put_headers, output)
        return RenderEditOutput(
            duration_ms=duration_ms,
            size_bytes=size_bytes,
            encoder=encoder,
        )
    finally:
        _cleanup_paths(temp_files)


def generate_proxy_job(value: GenerateProxyInput, workdir: Path) -> GenerateProxyOutput:
    work = Path(workdir)
    encoder = select_encoder()
    temp_files: list[Path] = []
    try:
        source = work / 'source.mp4'
        temp_files.append(source)
        _download_file(value.source_url, source)
        info = _probe(source)
        stream = _video_stream(info)
        _display_dims(stream)
        duration_ms = int(round(float(info['format']['duration']) * 1000))
        uploaded: list[str] = []

        if 'thumbnail' in value.outputs:
            thumb = work / 'thumb.jpg'
            temp_files.append(thumb)
            subprocess.run(
                _ffmpeg_command(
                    '-i', str(source),
                    '-map', f"0:{stream['index']}", '-map_metadata', '-1', '-map_chapters', '-1',
                    '-vf', _square_pixel_scale(640, 640), '-frames:v', '1', '-q:v', '3', '-update', '1',
                    str(thumb),
                ),
                stdin=subprocess.DEVNULL,
                check=True,
            )
            _upload_file(value.outputs['thumbnail'].url, value.outputs['thumbnail'].headers, thumb)
            uploaded.append('thumbnail')

        if 'proxy' in value.outputs:
            proxy = work / 'proxy_720p.mp4'
            temp_files.append(proxy)
            subprocess.run(
                _ffmpeg_command(
                    '-i', str(source),
                    '-map', f"0:{stream['index']}", '-map', '0:a:0?',
                    '-map_metadata', '-1', '-map_chapters', '-1',
                    '-vf', f'{_square_pixel_scale(PROXY_WIDTH, PROXY_HEIGHT)},fps={FPS}',
                    *encoder_args(PROXY_WIDTH, PROXY_HEIGHT, encoder,
                                  maxrate_kbps=proxy_video_kbps(_proxy_seconds(info))),
                    '-c:a', 'aac', '-b:a', f'{PROXY_AUDIO_KBPS}k', '-ac', '2', '-movflags', '+faststart',
                    '-fs', str(MAX_PROXY_BYTES),
                    str(proxy),
                ),
                stdin=subprocess.DEVNULL,
                check=True,
            )
            _verify_proxy_duration(info, _probe(proxy))
            _upload_file(value.outputs['proxy'].url, value.outputs['proxy'].headers, proxy)
            uploaded.append('proxy')

        if 'audio' in value.outputs and _has_audio(info):
            audio = work / 'audio.m4a'
            temp_files.append(audio)
            subprocess.run(
                _ffmpeg_command(
                    '-i', str(source),
                    '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000',
                    '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart',
                    str(audio),
                ),
                stdin=subprocess.DEVNULL,
                check=True,
            )
            _upload_file(value.outputs['audio'].url, value.outputs['audio'].headers, audio)
            uploaded.append('audio')

        return GenerateProxyOutput(uploaded=uploaded, duration_ms=duration_ms, encoder=encoder)
    finally:
        _cleanup_paths(temp_files)


JOBS = [
    Job(
        name='media.render_edit',
        version=1,
        handler=render_edit_job,
        input=RenderEditInput,
        output=RenderEditOutput,
        resources=Resources(cpu=4, memory_mb=8192, gpu=1),
        timeout_seconds=3600,
        max_attempts=2,
    ),
    Job(
        name='media.generate_proxy',
        version=1,
        handler=generate_proxy_job,
        input=GenerateProxyInput,
        output=GenerateProxyOutput,
        resources=Resources(cpu=2, memory_mb=4096, gpu=1),
        timeout_seconds=1800,
        max_attempts=2,
    ),
]
