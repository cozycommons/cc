"""Battlefront's battle of the day: the same one for everybody, and who scored the most points in it."""
from __future__ import annotations

from collections.abc import Callable
from datetime import date, datetime, time, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Depends

from commons_account.routes import current_user
from .matches import match_store
from .openbf_rooms import GAME_ID, MAPS, MODES, OpenbfMap
from .store import Store

SCORES_SHOWN = 5
# A day ends at night in America, and not in the middle of its evening.
DAY_STARTS = timedelta(hours=10)
MINUTES = 10
MIXED = (("rep,imp", "Republic against Empire"), ("all,cis", "Rebels against Separatists"),
         ("rep,all", "Republic against Rebels"), ("cis,imp", "Separatists against Empire"))
# The game has XL on these maps only.
XL = {"bf2_geo1": "cw", "bf2_hot1": "gcw", "bf2_kas2": "gcw"}

Choice = tuple[str, str, str]


def _choices(*modes: str) -> list[Choice]:
    """Every map with one of these modes, once for each era it has."""
    return [(key, mode, era) for key, entry in MAPS.items() for mode in modes for era in entry.mode_eras.get(mode, ())]


def _mixed(week: int) -> tuple[str, dict[str, Any]]:
    teams, text = MIXED[week % len(MIXED)]
    return f"{text}, on the same battlefield for once.", {"teams": teams}


def _same(text: str, **rules: Any) -> Callable[[int], tuple[str, dict[str, Any]]]:
    return lambda _week: (text, rules)


# Monday first. Each has a name, the battles it can be, and what is special about it.
WEEK = (
    ("Mixed armies", _choices("con"), _mixed),
    ("Flag day", _choices("ctf", "1flag"), _same("Leave the command posts and bring their flag home.")),
    ("Be anyone", _choices("con"), _same("Pick any soldier or hero of any army in the pause menu, and change as often as you like.", any_class=1)),
    ("Elite soldiers", _choices("con"), _same("Every bot on both sides is at its best.", difficulty="elite")),
    ("Hero night", _choices("eli"), _same("Every hero against every villain.")),
    ("XL battle", [(key, "xl", era) for key, era in XL.items()], _same("Far more soldiers at once than in a usual battle.")),
    ("Space battle", _choices("ass"), _same("Take a fighter and break their flagship apart.")),
)


def day_of(now: datetime) -> date:
    return (now - DAY_STARTS).date()


def day_number(day: date) -> int:
    return int(day.strftime("%Y%m%d"))


def battle_of(day: date) -> dict[str, Any]:
    week, weekday = divmod(day.toordinal() - 1, 7)
    title, choices, special = WEEK[weekday]
    # Days that share a list of battles start far apart in it.
    map_id, mode, era = choices[(week + weekday * 13) % len(choices)]
    text, rules = special(week)
    entry: OpenbfMap = MAPS[map_id]
    return {
        "title": title, "text": text, "map_label": entry.label, "mode_label": MODES.get(mode, "XL"),
        "play": {"map": map_id, "mode": mode, "era": era, "difficulty": "normal", "time_limit": MINUTES,
                 # The game would take these from each player's own settings.
                 "team_size": 100, "reinforcements": 100, **rules,
                 "daily": day_number(day)},
    }


def standings(rows: list[dict[str, Any]], user_id: str) -> list[dict[str, Any]]:
    """Each player's best battle, best first: the first few, and the viewer's own wherever it is."""
    best: dict[str, dict[str, Any]] = {}
    for row in rows:
        best.setdefault(row["user_id"], row)
    places = [{**row, "place": place, "me": row["user_id"] == user_id} for place, row in enumerate(best.values(), 1)]
    return [row for row in places if row["place"] <= SCORES_SHOWN or row["me"]]


router = APIRouter(prefix="/openbf", tags=["arcade-openbf"])


@router.get("/daily")
def daily_battle(user=Depends(current_user), state: Store = Depends(match_store)):
    day = day_of(datetime.now(timezone.utc))
    starts = datetime.combine(day, time(), timezone.utc) + DAY_STARTS
    rows = state.daily_scores(GAME_ID, day_number(day), starts.isoformat())
    return {
        **battle_of(day), "minutes": MINUTES, "ends_at": (starts + timedelta(days=1)).isoformat(),
        "players": len({row["user_id"] for row in rows}),
        "scores": [{
            "place": row["place"], "me": row["me"], "name": state.player_name(row["user_id"]), "score": row["score"],
            "kills": row["kills"],
        } for row in standings(rows, str(user.id))],
    }
