import importlib.util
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
    def test_parse_tracklist_supports_mmss_hmmss_and_artist_split(self):
        text = '\n'.join([
            '00:00 Skrillex & Fred again.. - Rumble (Intro)',
            '03:30 Baby Again..',
            '1:05:10 Four Tet – Love Story Edit',
            '1:05:10 Duplicate timestamp ignored',
            '2:00:00 Beyond duration',
        ])
        chapters = prep.parse_tracklist(text, duration_s=5400)
        self.assertEqual(chapters, [
            {'time': 0, 'title': 'Rumble (Intro)', 'artist': 'Skrillex & Fred again..'},
            {'time': 210, 'title': 'Baby Again..'},
            {'time': 3910, 'title': 'Love Story Edit', 'artist': 'Four Tet'},
        ])

    def test_prep_remuxes_writes_manifest_and_skips_freeze_by_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / 'set.ts'
            src.write_bytes(b'raw')
            tracklist = root / 'tracks.txt'
            tracklist.write_text('00:00 Intro\n05:00 Drop\n', encoding='utf-8')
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
                    '--tracklist', str(tracklist),
                    '--name', 'coachella-2023-omg-tba',
                ])

            self.assertEqual(rc, 0)
            self.assertFalse(any(c[0] == 'fridge' for c in calls))
            ffmpeg_remux = [c for c in calls if c[0] == 'ffmpeg' and '+faststart' in c][0]
            self.assertIn('-movflags', ffmpeg_remux)
            self.assertIn('+faststart', ffmpeg_remux)
            manifest = json.loads((out_dir / 'vod.json').read_text(encoding='utf-8'))
            self.assertEqual(manifest['version'], 1)
            self.assertEqual(manifest['title'], 'OMG TBA')
            self.assertEqual(manifest['poster'], 'poster.jpg')
            self.assertEqual(manifest['duration_s'], 600)
            self.assertEqual(manifest['chapters'], [{'time': 0, 'title': 'Intro'}, {'time': 300, 'title': 'Drop'}])

    def test_prep_refuses_output_over_4_gib_and_runs_freeze_only_when_requested(self):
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
