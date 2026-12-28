"""End-to-end tests for compute.media_jobs (render_edit and generate_proxy)."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import shutil
import subprocess
import threading

import pytest

from compute import media_jobs
from compute.jobs import Registry
from compute.media_jobs import (
    GenerateProxyInput,
    RenderEditInput,
    encoder_args,
    ffmpeg_threads,
    generate_proxy_job,
    max_video_kbps_for_duration,
    proxy_video_kbps,
    render_edit_job,
)


def _make_sample_video(path, *, color='blue', duration=1.5):
    subprocess.run(
        [
            'ffmpeg', '-y', '-v', 'error',
            '-f', 'lavfi', '-i', f'color=c={color}:s=320x180:r=30:d={duration}',
            '-f', 'lavfi', '-i', f'sine=frequency=440:duration={duration}',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
            str(path),
        ],
        check=True,
    )


class _MemoryBlobServer:
    def __init__(self):
        self.blobs: dict[str, bytes] = {}
        self.headers: dict[str, dict] = {}
        store = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                data = store.blobs.get(self.path)
                if data is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_PUT(self):
                length = int(self.headers.get('Content-Length', '0'))
                store.blobs[self.path] = self.rfile.read(length)
                store.headers[self.path] = dict(self.headers)
                self.send_response(200)
                self.end_headers()

            def log_message(self, *args):
                pass

        self._server = HTTPServer(('127.0.0.1', 0), Handler)
        self.base_url = f'http://127.0.0.1:{self._server.server_port}'
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self):
        self._server.shutdown()
        self._server.server_close()


def test_registry_loads_media_jobs():
    reg = Registry.load(['compute.media_jobs'])
    assert 'media.render_edit@1' in reg.jobs
    assert 'media.generate_proxy@1' in reg.jobs
    assert reg.get('media.render_edit@1').project == 'media'
    assert reg.get('media.render_edit@1').resources.gpu == 1


def test_encoder_args_nvenc_and_libx264():
    nv_4k = encoder_args(3840, 2160, 'h264_nvenc', maxrate_kbps=20000)
    assert 'h264_nvenc' in nv_4k and '22' in nv_4k and '20000k' in nv_4k and '40000k' in nv_4k
    cpu_720 = encoder_args(1280, 720, 'libx264')
    assert 'libx264' in cpu_720 and '23' in cpu_720 and '-maxrate' not in cpu_720


def test_max_video_kbps_stays_under_single_put_limit():
    # Short 10-min 4K edit uses the 24 Mbps ceiling.
    assert max_video_kbps_for_duration(10 * 60 * 1000, 3840, 2160) == 24000
    # Long 45-min 4K edit scales bitrate down so total output stays under 4.6 GiB.
    long_kbps = max_video_kbps_for_duration(45 * 60 * 1000, 3840, 2160)
    assert 10000 <= long_kbps < 15000
    assert (long_kbps + 256) * 1000 * (45 * 60) / 8 <= 5 * 1024**3
    # 720p caps at 8 Mbps.
    assert max_video_kbps_for_duration(10 * 60 * 1000, 1280, 720) == 8000


@pytest.mark.skipif(
    shutil.which('ffmpeg') is None or shutil.which('ffprobe') is None,
    reason='ffmpeg/ffprobe not installed on runner',
)
def test_render_edit_and_generate_proxy_roundtrip(tmp_path, monkeypatch):
    monkeypatch.setenv('CC_MEDIA_VIDEO_ENCODER', 'libx264')
    src1 = tmp_path / 'a.mp4'
    src2 = tmp_path / 'b.mp4'
    _make_sample_video(src1, color='red', duration=1.5)
    _make_sample_video(src2, color='green', duration=1.5)

    server = _MemoryBlobServer()
    try:
        server.blobs['/in/a.mp4'] = src1.read_bytes()
        server.blobs['/in/b.mp4'] = src2.read_bytes()

        render_dir = tmp_path / 'render_work'
        render_dir.mkdir()
        render_out = render_edit_job(
            RenderEditInput(
                quality='proxy',
                sources=[
                    {'asset_id': 'a', 'url': f'{server.base_url}/in/a.mp4'},
                    {'asset_id': 'b', 'url': f'{server.base_url}/in/b.mp4'},
                ],
                clips=[
                    {'asset_id': 'a', 'start_ms': 0, 'end_ms': 1000},
                    {'asset_id': 'b', 'start_ms': 200, 'end_ms': 1200},
                ],
                output_put_url=f'{server.base_url}/out/edit.mp4',
                output_put_headers={'Content-Type': 'video/mp4'},
            ),
            render_dir,
        )
        assert render_out.encoder == 'libx264'
        assert 1900 <= render_out.duration_ms <= 2100
        assert '/out/edit.mp4' in server.blobs
        assert len(server.blobs['/out/edit.mp4']) == render_out.size_bytes

        proxy_dir = tmp_path / 'proxy_work'
        proxy_dir.mkdir()
        proxy_out = generate_proxy_job(
            GenerateProxyInput(
                source_url=f'{server.base_url}/in/a.mp4',
                outputs={
                    'thumbnail': {'url': f'{server.base_url}/out/thumb.jpg', 'headers': {'Content-Type': 'image/jpeg'}},
                    'proxy': {'url': f'{server.base_url}/out/proxy.mp4', 'headers': {'Content-Type': 'video/mp4'}},
                    'audio': {'url': f'{server.base_url}/out/audio.m4a', 'headers': {'Content-Type': 'audio/mp4'}},
                },
            ),
            proxy_dir,
        )
        assert set(proxy_out.uploaded) == {'thumbnail', 'proxy', 'audio'}
        assert len(server.blobs['/out/thumb.jpg']) > 100
        assert len(server.blobs['/out/proxy.mp4']) > 1000
        assert len(server.blobs['/out/audio.m4a']) > 500
    finally:
        server.close()


def test_render_edit_and_generate_proxy_mocked_ffmpeg(tmp_path, monkeypatch):
    monkeypatch.setenv('CC_MEDIA_VIDEO_ENCODER', 'h264_nvenc')
    commands = []

    def fake_check_output(cmd, **kwargs):
        return json.dumps({
            'format': {'duration': '2.0'},
            'streams': [
                {'index': 0, 'codec_type': 'video', 'width': 1920, 'height': 1080},
                {'index': 1, 'codec_type': 'audio'},
            ],
        }).encode()

    def fake_run(cmd, **kwargs):
        commands.append(cmd)
        out = Path(cmd[-1])
        out.write_bytes(b'fake-media-bytes')
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr(media_jobs.subprocess, 'check_output', fake_check_output)
    monkeypatch.setattr(media_jobs.subprocess, 'run', fake_run)

    server = _MemoryBlobServer()
    try:
        server.blobs['/in/a.mp4'] = b'raw-source-bytes'
        rdir = tmp_path / 'mock_render'
        rdir.mkdir()
        out = render_edit_job(
            RenderEditInput(
                quality='original',
                sources=[{'asset_id': 'a', 'url': f'{server.base_url}/in/a.mp4'}],
                clips=[{'asset_id': 'a', 'start_ms': 0, 'end_ms': 1000}],
                output_put_url=f'{server.base_url}/out/render.mp4',
                output_put_headers={'Content-Type': 'video/mp4'},
            ),
            rdir,
        )
        assert out.encoder == 'h264_nvenc'
        assert out.duration_ms == 2000
        assert server.blobs['/out/render.mp4'] == b'fake-media-bytes'
        assert any('h264_nvenc' in c for c in commands)
        assert list(rdir.iterdir()) == []

        pdir = tmp_path / 'mock_proxy'
        pdir.mkdir()
        pout = generate_proxy_job(
            GenerateProxyInput(
                source_url=f'{server.base_url}/in/a.mp4',
                outputs={
                    'thumbnail': {'url': f'{server.base_url}/out/t.jpg', 'headers': {'Content-Type': 'image/jpeg'}},
                    'proxy': {'url': f'{server.base_url}/out/p.mp4', 'headers': {'Content-Type': 'video/mp4'}},
                    'audio': {'url': f'{server.base_url}/out/a.m4a', 'headers': {'Content-Type': 'audio/mp4'}},
                },
            ),
            pdir,
        )
        assert pout.encoder == 'h264_nvenc'
        assert set(pout.uploaded) == {'thumbnail', 'proxy', 'audio'}
        assert server.blobs['/out/p.mp4'] == b'fake-media-bytes'
        assert list(pdir.iterdir()) == []
    finally:
        server.close()


def test_rejects_non_https_remote_urls():
    with pytest.raises(ValueError, match='https'):
        RenderEditInput(
            sources=[{'asset_id': 'a', 'url': 'http://example.com/a.mp4'}],
            clips=[{'asset_id': 'a', 'start_ms': 0, 'end_ms': 1000}],
            output_put_url='https://r2.example.com/out.mp4',
        )


def _info(format_seconds, video=None, audio=None, *extra):
    streams = [{'index': 0, 'codec_type': 'video', 'width': 1920, 'height': 1080}, {'index': 1, 'codec_type': 'audio'}, *extra]
    for stream, seconds in zip(streams, (video, audio)):
        if seconds is not None:
            stream['duration'] = str(seconds)
    return {'format': {} if format_seconds is None else {'duration': str(format_seconds)}, 'streams': streams}


@pytest.mark.parametrize('source,proxy,error', [
    (_info(100), _info(100.02), None),
    (_info(100), _info(99.2), None),
    (_info(100), _info(98), 'truncated'),
    (_info(7200), _info(7190), 'truncated'),
    (_info(100), _info(0), 'no playable duration'),
    (_info(100), _info(-1), 'no playable duration'),
    (_info(100), _info('nan'), 'no playable duration'),
    (_info(100), _info('N/A'), 'no playable duration'),
    (_info(100), _info(None), 'no playable duration'),
    # An unknown source length leaves only the positive-duration check.
    (_info(0), _info(5), None),
    # The video ended early although the container reports the full audio length.
    (_info(100, 100, 100), _info(100, 60, 100), 'truncated'),
    # A dropped second audio track outlasts everything the proxy keeps.
    (_info(500, 100, 100, {'index': 2, 'codec_type': 'audio', 'duration': '500'}), _info(100, 100, 100), None),
])
def test_proxy_duration_is_probed_before_upload(tmp_path, monkeypatch, source, proxy, error):
    monkeypatch.setenv('CC_MEDIA_VIDEO_ENCODER', 'libx264')
    uploads, probed = [], []

    def probe(path):
        probed.append(path.name)
        return source if path.name == 'source.mp4' else proxy

    monkeypatch.setattr(media_jobs, '_probe', probe)
    monkeypatch.setattr(media_jobs, '_download_file', lambda url, destination: destination.write_bytes(b'source'))
    monkeypatch.setattr(media_jobs, '_upload_file', lambda url, headers, path: uploads.append(path.name))
    monkeypatch.setattr(media_jobs.subprocess, 'run', lambda cmd, **kwargs: Path(cmd[-1]).write_bytes(b'media'))
    value = GenerateProxyInput(source_url='https://example.com/in.mp4',
                               outputs={'proxy': {'url': 'https://example.com/out.mp4'}})
    if error:
        with pytest.raises(RuntimeError, match=error):
            generate_proxy_job(value, tmp_path)
        assert uploads == []
    else:
        assert generate_proxy_job(value, tmp_path).uploaded == ['proxy']
        assert uploads == ['proxy_720p.mp4']
    assert probed == ['source.mp4', 'proxy_720p.mp4']
    assert list(tmp_path.iterdir()) == []


@pytest.mark.skipif(
    shutil.which('ffmpeg') is None or shutil.which('ffprobe') is None,
    reason='ffmpeg/ffprobe not installed on runner',
)
def test_size_limited_proxy_is_never_uploaded(tmp_path, monkeypatch):
    monkeypatch.setenv('CC_MEDIA_VIDEO_ENCODER', 'libx264')
    monkeypatch.setattr(media_jobs, 'MAX_PROXY_BYTES', 20_000)
    source = tmp_path / 'source_input.mp4'
    _make_sample_video(source, duration=20)
    work = tmp_path / 'work'
    work.mkdir()
    server = _MemoryBlobServer()
    try:
        server.blobs['/in.mp4'] = source.read_bytes()
        with pytest.raises(RuntimeError, match='truncated'):
            generate_proxy_job(GenerateProxyInput(
                source_url=f'{server.base_url}/in.mp4',
                outputs={'proxy': {'url': f'{server.base_url}/out.mp4'}}), work)
        assert '/out.mp4' not in server.blobs
    finally:
        server.close()


@pytest.mark.parametrize('seconds,low,high', [
    (30, 3500, 3500),
    (10 * 60, 3500, 3500),
    (45 * 60, 1300, 1450),
    (120 * 60, 400, 450),
])
def test_proxy_bitrate_scales_to_fit_the_size_limit(seconds, low, high):
    kbps = proxy_video_kbps(seconds)
    assert low <= kbps <= high
    # The rate-control buffer may add two seconds of video on top of the peak rate.
    estimated = ((kbps + media_jobs.PROXY_AUDIO_KBPS + media_jobs.MP4_OVERHEAD_KBPS) * seconds + 2 * kbps) * 1000 / 8
    assert estimated < media_jobs.MAX_PROXY_BYTES * 0.96


def test_proxy_bitrate_never_rises_with_duration_and_has_a_floor():
    rates = [proxy_video_kbps(seconds) for seconds in range(0, 6 * 3600, 60)]
    assert rates == sorted(rates, reverse=True)
    assert rates[0] == 3500 and rates[-1] == 300


def _proxy_command(tmp_path, monkeypatch, info):
    """The FFmpeg command generate_proxy builds for a source with these probed lengths."""
    commands = []
    def run(cmd, **kwargs):
        commands.append(cmd)
        Path(cmd[-1]).write_bytes(b'media')
    monkeypatch.setenv('CC_MEDIA_VIDEO_ENCODER', 'libx264')
    monkeypatch.setattr(media_jobs, '_probe', lambda path: info)
    monkeypatch.setattr(media_jobs, '_download_file', lambda url, destination: destination.write_bytes(b'source'))
    monkeypatch.setattr(media_jobs, '_upload_file', lambda url, headers, path: None)
    monkeypatch.setattr(media_jobs.subprocess, 'run', run)
    generate_proxy_job(GenerateProxyInput(source_url='https://example.com/in.mp4',
                                          outputs={'proxy': {'url': 'https://example.com/out.mp4'}}), tmp_path)
    return commands[0]


@pytest.mark.parametrize('info,seconds', [
    (_info(30, 30, 30), 30),
    (_info(2700), 2700),  # Track lengths unknown, as in Matroska files.
    (_info(7200, 7200, 7100), 7200),
    # A dropped second audio track does not lower the quality of a short proxy.
    (_info(7200, 60, 60, {'index': 2, 'codec_type': 'audio', 'duration': '7200'}), 60),
])
def test_generate_proxy_uses_the_scaled_bitrate(tmp_path, monkeypatch, info, seconds):
    command = _proxy_command(tmp_path, monkeypatch, info)
    kbps = proxy_video_kbps(seconds)
    assert command[command.index('-maxrate') + 1] == f'{kbps}k'
    assert command[command.index('-bufsize') + 1] == f'{kbps * 2}k'
    assert command[command.index('-b:a') + 1] == '128k'
    assert command[command.index('-fs') + 1] == str(media_jobs.MAX_PROXY_BYTES)


@pytest.mark.parametrize('ffmpeg,cpu,expected', [
    (None, None, None), ('3', '8', 3), (None, '2', 2), ('0', '8', 1), ('-4', None, 1), ('auto', '2', 2), ('', '', None),
])
def test_ffmpeg_threads_come_from_the_job_budget(monkeypatch, ffmpeg, cpu, expected):
    for name, value in (('FFMPEG_THREADS', ffmpeg), ('CC_JOB_CPU', cpu)):
        monkeypatch.delenv(name, raising=False)
        if value is not None:
            monkeypatch.setenv(name, value)
    assert ffmpeg_threads() == expected


def test_ffmpeg_commands_bound_decoder_encoder_and_filter_threads(tmp_path, monkeypatch):
    monkeypatch.setenv('FFMPEG_THREADS', '2')
    command = _proxy_command(tmp_path, monkeypatch, _info(30, 30, 30))
    source, limits = command.index('-i'), [i for i, arg in enumerate(command) if arg == '-threads']
    assert len(limits) == 2 and limits[0] < source < limits[1] == len(command) - 3
    for flag in ('-threads', '-filter_threads', '-filter_complex_threads'):
        assert command[command.index(flag) + 1] == '2'
    assert command[limits[1] + 1] == '2'
    monkeypatch.delenv('FFMPEG_THREADS')
    monkeypatch.delenv('CC_JOB_CPU', raising=False)
    assert '-threads' not in _proxy_command(tmp_path, monkeypatch, _info(30, 30, 30))


@pytest.mark.skipif(
    shutil.which('ffmpeg') is None or shutil.which('ffprobe') is None,
    reason='ffmpeg/ffprobe not installed on runner',
)
def test_scaled_bitrate_fits_a_source_the_fixed_cap_would_truncate(tmp_path, monkeypatch):
    monkeypatch.setenv('CC_MEDIA_VIDEO_ENCODER', 'libx264')
    monkeypatch.setenv('FFMPEG_THREADS', '2')
    seconds, limit = 40, 4_000_000
    monkeypatch.setattr(media_jobs, 'MAX_PROXY_BYTES', limit)
    source = tmp_path / 'noise.mp4'
    subprocess.run([
        'ffmpeg', '-y', '-v', 'error',
        '-f', 'lavfi', '-i', f'nullsrc=s=160x90:r=30:d={seconds},noise=alls=60:allf=t',
        '-f', 'lavfi', '-i', f'sine=frequency=440:duration={seconds}',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', str(source)], check=True)
    uploaded = []
    monkeypatch.setattr(media_jobs, '_download_file', lambda url, destination: shutil.copy(source, destination))
    monkeypatch.setattr(media_jobs, '_upload_file', lambda url, headers, path: uploaded.append(path.stat().st_size))
    value = GenerateProxyInput(source_url='https://example.com/in.mp4',
                               outputs={'proxy': {'url': 'https://example.com/out.mp4'}})
    generate_proxy_job(value, tmp_path)
    assert limit * 0.5 < uploaded[0] < limit
    monkeypatch.setattr(media_jobs, 'proxy_video_kbps', lambda _seconds: media_jobs.PROXY_MAXRATE_KBPS)
    with pytest.raises(RuntimeError, match='truncated'):
        generate_proxy_job(value, tmp_path)
    assert len(uploaded) == 1
