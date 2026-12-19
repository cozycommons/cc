from pathlib import Path
import sys

CLIENT = Path(__file__).resolve().parents[1]
COACH = CLIENT.parent / "commons" / "backend" / "coach"

for source in (CLIENT, COACH):
    if str(source) not in sys.path:
        sys.path.append(str(source))
