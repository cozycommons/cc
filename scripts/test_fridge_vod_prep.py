import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parent / 'fridge-vod-prep.py'
SPEC = importlib.util.spec_from_file_location('fridge_vod_prep', SCRIPT_PATH)
prep = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(prep)


class FridgeVodPrepTests(unittest.TestCase):
    def test_parse_tracklist_supports_mmss_hmmss_brackets_parens_numbered_mmmss_and_artist_split(self):
        text = '\n'.join([
            '00:00 Skrillex & Fred again.. - Rumble (Intro)',
            '[03:30] Baby Again..',
            '1. (1:05:10) Four Tet – Love Story Edit',
            '1:05:10 Duplicate timestamp ignored',
            '2) 105:30 Late Set Encore',
            '00:60 Invalid seconds ignored',
            '1:60:00 Invalid minutes with hours ignored',
            '2:00:00 Beyond duration',
        ])
        chapters = prep.parse_tracklist(text, duration_s=7000)
        self.assertEqual(chapters, [
            {'time': 0, 'title': 'Rumble (Intro)', 'artist': 'Skrillex & Fred again..'},
            {'time': 210, 'title': 'Baby Again..'},
            {'time': 3910, 'title': 'Love Story Edit', 'artist': 'Four Tet'},
            {'time': 6330, 'title': 'Late Set Encore'},
        ])

    def test_valid_recorded_at_checks_real_calendar_dates_and_year_bounds(self):
        for good in ('1900', '2024', '2024-02', '2024-02-29', '2100-12-31'):
            self.assertEqual(prep.valid_recorded_at(good), good)
        for bad in ('', '1899', '2101', '2023-00', '2023-13', '2023-02-29', '2023-04-31', 'not-a-date'):
            self.assertIsNone(prep.valid_recorded_at(bad))

    def test_check_codec_warnings_skips_attached_pic_streams(self):
        probe = {
            'streams': [
                {'codec_type': 'video', 'codec_name': 'h264'},
                {'codec_type': 'video', 'codec_name': 'mjpeg', 'disposition': {'attached_pic': 1}},
                {'codec_type': 'audio', 'codec_name': 'aac'},
            ],
        }
        self.assertEqual(prep.check_codec_warnings(probe, Path('set.mp4')), [])
        probe['streams'].append({'codec_type': 'video', 'codec_name': 'hevc', 'disposition': {'attached_pic': 0}})
        self.assertEqual(len(prep.check_codec_warnings(probe, Path('set.mp4'))), 1)

    def test_parse_subtitle_spec_handles_windows_drive_letters_and_colons(self):
        self.assertEqual(
            prep.parse_subtitle_spec(r'C:\vods\en.vtt:en:English (CC)'),
            (Path(r'C:\vods\en.vtt'), 'en', 'English (CC)'),
        )
        self.assertEqual(
            prep.parse_subtitle_spec(r'C:\vods\plain.vtt'),
            (Path(r'C:\vods\plain.vtt'), None, None),
        )
        self.assertEqual(
            prep.parse_subtitle_spec('/tmp/es.srt:es:Español: LatAm'),
            (Path('/tmp/es.srt'), 'es', 'Español: LatAm'),
        )

    def test_format_cmd_uses_platform_quoting(self):
        cmd = ['fridge', 'freeze', r'C:\My VODs\out', '--name', 'ok-set']
        with mock.patch.object(prep.os, 'name', 'nt'):
            self.assertEqual(prep.format_cmd(cmd), prep.subprocess.list2cmdline(cmd))
        with mock.patch.object(prep.os, 'name', 'posix'):
            self.assertEqual(prep.format_cmd(cmd), prep.shlex.join(cmd))

    def test_prep_remuxes_writes_manifest_dedups_tags_reads_bom_tracklist_and_skips_freeze(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / 'set.ts'
            src.write_bytes(b'raw')
            tracklist = root / 'tracks.txt'
            # Include UTF-8 BOM to verify utf-8-sig decoding
            tracklist.write_bytes(b'\xef\xbb\xbf[00:00] Intro\n1. 05:00 Drop\n')
            out_dir = root / 'staged'
            calls: list[list[str]] = []

            def fake_run(cmd, **kwargs):
                calls.append(list(cmd))
                if cmd[0] == 'ffprobe':
                    return mock.Mock(stdout=json.dumps({
                        'format': {'duration': '600.0'},
                        'streams': [
                            {'codec_type': 'video', 'codec_name': 'h264'},
                            {'codec_type': 'audio', 'codec_name': 'aac'},
                        ],
                        'chapters': [],
                    }))
                if cmd[0] == 'ffmpeg':
                    Path(cmd[-1]).write_bytes(b'data')
                return mock.Mock(returncode=0)

            with mock.patch.object(prep.subprocess, 'run', side_effect=fake_run):
                rc = prep.main([
                    str(src),
                    '--out', str(out_dir),
                    '--title', 'OMG TBA',
                    '--subtitle', 'Skrillex x Four Tet x Fred again..',
                    '--event', 'Coachella 2023',
                    '--recorded-at', '2023-04-23',
                    '--tag', 'live set',
                    '--tag', 'live set',
                    '--tag', 'coachella',
                    '--tracklist', str(tracklist),
                    '--name', 'coachella-2023-omg-tba',
                ])

            self.assertEqual(rc, 0)
            self.assertFalse(any(c[0] == 'fridge' for c in calls))
            self.assertEqual(sum(1 for c in calls if c[0] == 'ffprobe'), 1)
            ffmpeg_remux = [c for c in calls if c[0] == 'ffmpeg' and '+faststart' in c][0]
            self.assertIn('-movflags', ffmpeg_remux)
            self.assertIn('+faststart', ffmpeg_remux)
            manifest = json.loads((out_dir / 'vod.json').read_text(encoding='utf-8'))
            self.assertEqual(manifest['version'], 1)
            self.assertEqual(manifest['title'], 'OMG TBA')
            self.assertEqual(manifest['poster'], 'poster.jpg')
            self.assertEqual(manifest['duration_s'], 600)
            self.assertEqual(manifest['tags'], ['live set', 'coachella'])
            self.assertEqual(manifest['chapters'], [{'time': 0, 'title': 'Intro'}, {'time': 300, 'title': 'Drop'}])

    def test_single_input_reuses_first_ffprobe_for_embedded_chapters(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / 'set.mp4'
            src.write_bytes(b'raw')
            out_dir = root / 'out'
            ffprobe_count = 0

            def fake_run(cmd, **kwargs):
                nonlocal ffprobe_count
                if cmd[0] == 'ffprobe':
                    ffprobe_count += 1
                    return mock.Mock(stdout=json.dumps({
                        'format': {'duration': '300.0'},
                        'streams': [{'codec_type': 'video', 'codec_name': 'h264'}],
                        'chapters': [{'start_time': '0', 'tags': {'title': 'Opening'}}],
                    }))
                if cmd[0] == 'ffmpeg':
                    Path(cmd[-1]).write_bytes(b'data')
                return mock.Mock(returncode=0)

            with mock.patch.object(prep.subprocess, 'run', side_effect=fake_run):
                rc = prep.main([str(src), '--out', str(out_dir), '--title', 'Embedded'])

            self.assertEqual(rc, 0)
            self.assertEqual(ffprobe_count, 1)
            manifest = json.loads((out_dir / 'vod.json').read_text(encoding='utf-8'))
            self.assertEqual(manifest['chapters'], [{'time': 0, 'title': 'Opening'}])

    def test_multi_input_filename_collision_loop_avoids_overwriting(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # foo-2.mp4 appears before colliding foo.mp4 + foo.mkv
            a = root / 'foo-2.mp4'
            b = root / 'foo.mp4'
            c = root / 'foo.mkv'
            for p in (a, b, c):
                p.write_bytes(b'raw')
            out_dir = root / 'multi'

            def fake_run(cmd, **kwargs):
                if cmd[0] == 'ffprobe':
                    return mock.Mock(stdout=json.dumps({'format': {'duration': '120.0'}, 'streams': []}))
                if cmd[0] == 'ffmpeg':
                    Path(cmd[-1]).write_bytes(b'data')
                return mock.Mock(returncode=0)

            with mock.patch.object(prep.subprocess, 'run', side_effect=fake_run):
                rc = prep.main([str(a), str(b), str(c), '--out', str(out_dir), '--title', 'Multi'])

            self.assertEqual(rc, 0)
            manifest = json.loads((out_dir / 'vod.json').read_text(encoding='utf-8'))
            self.assertEqual([v['path'] for v in manifest['videos']], ['foo-2.mp4', 'foo.mp4', 'foo-3.mp4'])

    def test_validation_errors_fail_before_creating_out_dir_and_poster_at_clamps(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / 'clip.mp4'
            src.write_bytes(b'raw')

            # Missing tracklist -> exit 2 without creating --out
            out_missing_tl = root / 'out-missing-tl'
            rc = prep.main([str(src), '--out', str(out_missing_tl), '--title', 'T', '--tracklist', str(root / 'nope.txt')])
            self.assertEqual(rc, 2)
            self.assertFalse(out_missing_tl.exists())

            # Invalid --poster-at (negative, nan, inf) -> exit 2 without creating --out
            for bad_ts in ('-5', 'nan', 'inf'):
                out_bad_ts = root / f'out-{bad_ts}'
                rc = prep.main([str(src), '--out', str(out_bad_ts), '--title', 'T', '--poster-at', bad_ts])
                self.assertEqual(rc, 2)
                self.assertFalse(out_bad_ts.exists())

            # Invalid --recorded-at -> exit 2 without creating --out
            out_bad_date = root / 'out-bad-date'
            rc = prep.main([str(src), '--out', str(out_bad_date), '--title', 'T', '--recorded-at', '2023-02-29'])
            self.assertEqual(rc, 2)
            self.assertFalse(out_bad_date.exists())

            # --poster-at >= duration warns and clamps to duration - 1
            out_clamped = root / 'out-clamped'
            poster_ss: list[str] = []

            def fake_run(cmd, **kwargs):
                if cmd[0] == 'ffprobe':
                    return mock.Mock(stdout=json.dumps({'format': {'duration': '60.0'}, 'streams': []}))
                if cmd[0] == 'ffmpeg':
                    if '-ss' in cmd:
                        poster_ss.append(cmd[cmd.index('-ss') + 1])
                    Path(cmd[-1]).write_bytes(b'data')
                return mock.Mock(returncode=0)

            stderr = io.StringIO()
            with mock.patch.object(prep.subprocess, 'run', side_effect=fake_run), mock.patch.object(prep.sys, 'stderr', stderr):
                rc = prep.main([str(src), '--out', str(out_clamped), '--title', 'Clamped', '--poster-at', '999'])
            self.assertEqual(rc, 0)
            self.assertEqual(poster_ss, ['59.000'])
            self.assertIn('clamping', stderr.getvalue())

    def test_subtitles_and_chapters_vtt_passthrough_and_srt_conversion(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / 'movie.mp4'
            src.write_bytes(b'raw')
            en_vtt = root / 'english.vtt'
            en_vtt.write_text('WEBVTT\n\n00:00.000 --> 00:02.000\nHi\n', encoding='utf-8')
            ja_srt = root / 'japanese.srt'
            ja_srt.write_text('1\n00:00:00,000 --> 00:00:02,000\nこんにちは\n', encoding='utf-8')
            chap_vtt = root / 'chaps.vtt'
            chap_vtt.write_text('WEBVTT\n\n00:00.000 --> 01:00.000\nAct 1\n', encoding='utf-8')
            out_dir = root / 'out-subs'
            ffmpeg_calls: list[list[str]] = []

            def fake_run(cmd, **kwargs):
                if cmd[0] == 'ffprobe':
                    return mock.Mock(stdout=json.dumps({'format': {'duration': '120.0'}, 'streams': []}))
                if cmd[0] == 'ffmpeg':
                    ffmpeg_calls.append(list(cmd))
                    Path(cmd[-1]).write_bytes(b'WEBVTT\n\nconverted\n')
                return mock.Mock(returncode=0)

            with mock.patch.object(prep.subprocess, 'run', side_effect=fake_run):
                rc = prep.main([
                    str(src),
                    '--out', str(out_dir),
                    '--title', 'Subbed VOD',
                    '--subtitles', f'{en_vtt}:en:English',
                    '--subtitles', f'{ja_srt}:ja:Japanese',
                    '--chapters-vtt', str(chap_vtt),
                ])

            self.assertEqual(rc, 0)
            self.assertEqual((out_dir / 'english.vtt').read_text(encoding='utf-8'), en_vtt.read_text(encoding='utf-8'))
            self.assertEqual((out_dir / 'chapters.vtt').read_text(encoding='utf-8'), chap_vtt.read_text(encoding='utf-8'))
            self.assertTrue((out_dir / 'japanese.vtt').is_file())
            srt_conversions = [c for c in ffmpeg_calls if '-f' in c and 'webvtt' in c]
            self.assertEqual(len(srt_conversions), 1)
            self.assertIn(str(ja_srt), srt_conversions[0])

            manifest = json.loads((out_dir / 'vod.json').read_text(encoding='utf-8'))
            self.assertEqual(manifest['subtitles'], [
                {'path': 'english.vtt', 'lang': 'en', 'label': 'English'},
                {'path': 'japanese.vtt', 'lang': 'ja', 'label': 'Japanese'},
            ])

    def test_prep_refuses_and_unlinks_output_over_4_gib_and_runs_freeze_only_when_requested(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / 'huge.mp4'
            src.write_bytes(b'x')
            out_dir = root / 'out-huge'

            def fake_run(cmd, **kwargs):
                if cmd[0] == 'ffprobe':
                    return mock.Mock(stdout=json.dumps({'format': {'duration': '100.0'}, 'streams': []}))
                if cmd[0] == 'ffmpeg':
                    Path(cmd[-1]).write_bytes(b'x')
                return mock.Mock(returncode=0)

            with (
                mock.patch.object(prep.subprocess, 'run', side_effect=fake_run),
                mock.patch.object(prep, 'MAX_ITEM_BYTES', 0),
            ):
                rc = prep.main([str(src), '--out', str(out_dir), '--title', 'Huge'])
            self.assertEqual(rc, 1)
            self.assertFalse((out_dir / 'huge.mp4').exists())

            out_ok = root / 'out-ok'
            seen: list[list[str]] = []

            def fake_run_ok(cmd, **kwargs):
                seen.append(list(cmd))
                return fake_run(cmd, **kwargs)

            with mock.patch.object(prep.subprocess, 'run', side_effect=fake_run_ok):
                rc = prep.main([str(src), '--out', str(out_ok), '--title', 'OK Set', '--freeze'])
            self.assertEqual(rc, 0)
            fridge_calls = [c for c in seen if c[0] == 'fridge']
            self.assertEqual(len(fridge_calls), 1)
            self.assertEqual(
                fridge_calls[0],
                ['fridge', 'freeze', str(out_ok), '--ns', 'media/vods', '--name', 'ok-set',
                 '--block-size', '2MiB', '--publish', '--kind', 'media', '--label', 'ok-set'],
            )


if __name__ == '__main__':
    unittest.main()
