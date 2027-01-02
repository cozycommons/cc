# Form lab

Side-view running video in, skeleton overlay, numbers and one cue out. Runs on one Windows PC with Python, ffmpeg and a signed-in Codex CLI.

- `track.py`: two body trackers (RTMPose with feet, BlazePose), on the CPU.
- `gait.py`: finds landings and estimates ground force. Trained and scored on the Fukuchi treadmill data (CC BY, figshare 4543435).
- `analyze.py`: the whole run for one video. GPT-6.3 Astra re-measures the feet on up to 9 cropped frames and writes the cue.
- `server.py`: upload page on loopback port 8846.
- `force_data.py`, `force_model.py`, `ankle_bakeoff.py`: dataset builder and offline experiments.

Videos, models and results live outside the repo in `FORM_LAB` (default `~/data/run-form`). Never commit them.

Ankle load is not shown: the best of 14 approaches was off by 9% on 12 locked runners, against 10.4% for guessing the average.
