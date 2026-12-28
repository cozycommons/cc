"""Sprout Ear-First Audio Companion bridge & live event hub for Beta Minecraft.

Keeps gameplay events strictly decoupled from user credentials:
- The Minecraft server plugin emits lightweight `{player, event, detail, rating}`
  events authenticated with `MCBETA_WAKE_TOKEN` (never holding any user's
  Supabase or Sprout token).
- This module maps events onto each signed-in member's in-memory SSE queue
  (0 DB migrations, ~0 idle RAM) and proxies the signed-in user's own Sprout
  FSRS deck & review grades using their incoming Commons bearer token.
"""
from __future__ import annotations

import asyncio
import os
import time
from collections import deque
from typing import Any, Literal
from uuid import uuid4

import httpx

SPROUT_URL = "https://sprout.cozycommons.dev"
DECK_CARDS = 60  # The most Sprout's state returns. Without ?cards= it sends fewer.
EventKind = Literal[
    "bed_enter",
    "low_health",
    "rare_ore",
    "weather_rain",
    "join",
    "prompt",
    "replay",
    "reveal",
    "grade",
]

# Everyday HK Cantonese <-> Taiwan Mandarin conversational phrases tied to
# survival gameplay moments (going beyond block nouns).
SITUATIONAL_PHRASES: dict[str, list[dict[str, str]]] = {
    "bed_enter": [
        {
            "id": "mc-bed-1",
            "trigger": "bed_enter",
            "canto_trad": "早唞喇！",
            "canto_jyutping": "zou2 tau2 laa3",
            "mando_trad": "早點休息！",
            "mando_pinyin": "zǎo diǎn xiū xí",
            "english": "Goodnight! Get some rest.",
            "bridge_note": "HK 早唞 (zou2 tau2) is the warmest everyday 'goodnight / rest early'.",
        },
        {
            "id": "mc-bed-2",
            "trigger": "bed_enter",
            "canto_trad": "我好攰呀，要去瞓覺喇。",
            "canto_jyutping": "ngo5 hou2 gui6 aa3, jiu3 heoi3 fan3 gaau3 laa3",
            "mando_trad": "我好累喔，要去睡覺了。",
            "mando_pinyin": "wǒ hǎo lèi o, yào qù shuì jiào le",
            "english": "I'm so tired, I'm going to sleep now.",
            "bridge_note": "Tired: HK 攰 (gui6) ↔ TW 累 (lèi); sleep: HK 瞓覺 ↔ TW 睡覺.",
        },
        {
            "id": "mc-bed-3",
            "trigger": "bed_enter",
            "canto_trad": "聽日見！",
            "canto_jyutping": "ting1 jat6 gin3",
            "mando_trad": "明天見！",
            "mando_pinyin": "míng tiān jiàn",
            "english": "See you tomorrow!",
            "bridge_note": "Tomorrow: HK 聽日 (ting1 jat6) ↔ TW 明天 (míngtiān).",
        },
    ],
    "low_health": [
        {
            "id": "mc-hp-1",
            "trigger": "low_health",
            "canto_trad": "小心呀！前面好危險！",
            "canto_jyutping": "siu2 sam1 aa3! cin4 min6 hou2 ngai4 him2",
            "mando_trad": "小心喔！前面很危險！",
            "mando_pinyin": "xiǎo xīn o! qián miàn hěn wēi xiǎn",
            "english": "Watch out! It's dangerous ahead!",
            "bridge_note": "小心 works in both; HK uses 好 (hou2) where TW uses 很 (hěn).",
        },
        {
            "id": "mc-hp-2",
            "trigger": "low_health",
            "canto_trad": "你冇事呀嘛？",
            "canto_jyutping": "nei5 mou5 si6 aa6 maa5",
            "mando_trad": "你沒事吧？",
            "mando_pinyin": "nǐ méi shì ba",
            "english": "Are you okay?",
            "bridge_note": "Not have: HK 冇 (mou5) ↔ TW 沒 (méi).",
        },
        {
            "id": "mc-hp-3",
            "trigger": "low_health",
            "canto_trad": "快啲走呀！",
            "canto_jyutping": "faai3 di1 zau2 aa3",
            "mando_trad": "快跑！",
            "mando_pinyin": "kuài pǎo",
            "english": "Run / get out of there fast!",
            "bridge_note": "Run away: HK 走 (zau2) ↔ TW 跑 (pǎo). 走 means leave in both; for walk, HK says 行 (haang4).",
        },
    ],
    "rare_ore": [
        {
            "id": "mc-ore-1",
            "trigger": "rare_ore",
            "canto_trad": "嘩！搵到好嘢呀！",
            "canto_jyutping": "waa3! wan2 dou2 hou2 je5 aa3",
            "mando_trad": "哇！找到好東西了！",
            "mando_pinyin": "wā! zhǎo dào hǎo dōng xi le",
            "english": "Whoa! Found something awesome!",
            "bridge_note": "Find: HK 搵到 (wan2 dou2) ↔ TW 找到 (zhǎodào); thing: 嘢 ↔ 東西.",
        },
        {
            "id": "mc-ore-2",
            "trigger": "rare_ore",
            "canto_trad": "正呀！太好彩喇！",
            "canto_jyutping": "zeng3 aa3! taai3 hou2 coi2 laa3",
            "mando_trad": "太棒了！運氣真好！",
            "mando_pinyin": "tài bàng le! yùn qì zhēn hǎo",
            "english": "Awesome! So lucky!",
            "bridge_note": "HK 正 (zeng3) = awesome/great; 好彩 (hou2 coi2) = lucky.",
        },
        {
            "id": "mc-ore-3",
            "trigger": "rare_ore",
            "canto_trad": "過嚟睇吓呢度！",
            "canto_jyutping": "gwo3 lei4 tai2 haa5 ni1 dou6",
            "mando_trad": "過來看一下這裡！",
            "mando_pinyin": "guò lái kàn yí xià zhè lǐ",
            "english": "Come take a look over here!",
            "bridge_note": "Look: HK 睇 (tai2) ↔ TW 看 (kàn); here: HK 呢度 ↔ TW 這裡.",
        },
    ],
    "weather_rain": [
        {
            "id": "mc-rain-1",
            "trigger": "weather_rain",
            "canto_trad": "落雨喇，快啲返屋企！",
            "canto_jyutping": "lok6 jyu5 laa3, faai3 di1 faan1 uk1 kei2",
            "mando_trad": "下雨了，快點回家！",
            "mando_pinyin": "xià yǔ le, kuài diǎn huí jiā",
            "english": "It's raining, let's head home fast!",
            "bridge_note": "Rain: HK 落雨 ↔ TW 下雨; go home: HK 返屋企 ↔ TW 回家.",
        },
        {
            "id": "mc-rain-2",
            "trigger": "weather_rain",
            "canto_trad": "出面落緊大雨呀。",
            "canto_jyutping": "ceot1 min6 lok6 gan2 daai6 jyu5 aa3",
            "mando_trad": "外面正在下大雨喔。",
            "mando_pinyin": "wài miàn zhèng zài xià dà yǔ o",
            "english": "It's pouring outside right now.",
            "bridge_note": "In progress: HK verb + 緊 (gan2) ↔ TW 正在 + verb.",
        },
    ],
    "join": [
        {
            "id": "mc-join-1",
            "trigger": "join",
            "canto_trad": "你哋而家喺邊呀？",
            "canto_jyutping": "nei5 dei6 ji4 gaa1 hai2 bin1 aa3",
            "mando_trad": "你們現在在哪裡啊？",
            "mando_pinyin": "nǐ men xiàn zài zài nǎ lǐ a",
            "english": "Where are you guys right now?",
            "bridge_note": "Now: HK 而家 (ji4 gaa1) ↔ TW 現在; at: HK 喺 (hai2) ↔ TW 在.",
        },
        {
            "id": "mc-join-2",
            "trigger": "join",
            "canto_trad": "等埋我呀！",
            "canto_jyutping": "dang2 maai4 ngo5 aa3",
            "mando_trad": "等我一下！",
            "mando_pinyin": "děng wǒ yí xià",
            "english": "Wait up for me!",
            "bridge_note": "HK 埋 (maai4) adds 'include me too' — super natural with friends.",
        },
        {
            "id": "mc-join-3",
            "trigger": "join",
            "canto_trad": "食飽未呀？",
            "canto_jyutping": "sik6 baau2 mei6 aa3",
            "mando_trad": "吃飽了沒？",
            "mando_pinyin": "chī bǎo le méi",
            "english": "Have you eaten yet?",
            "bridge_note": "Eat: HK 食 (sik6) ↔ TW 吃 (chī); sentence-final 未 asks 'yet?'.",
        },
    ],
}


class CompanionEventHub:
    """In-memory per-user pub/sub hub for live Minecraft companion SSE streams."""

    def __init__(self, history_size: int = 20):
        self._subscribers: dict[str, set[asyncio.Queue[dict[str, Any]]]] = {}
        self._history: dict[str, deque[dict[str, Any]]] = {}
        self._history_size = history_size

    def subscribe(self, user_id: str) -> asyncio.Queue[dict[str, Any]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=32)
        self._subscribers.setdefault(user_id, set()).add(queue)
        return queue

    def unsubscribe(self, user_id: str, queue: asyncio.Queue[dict[str, Any]]) -> None:
        bucket = self._subscribers.get(user_id)
        if not bucket:
            return
        bucket.discard(queue)
        if not bucket:
            self._subscribers.pop(user_id, None)

    def subscriber_count(self, user_id: str) -> int:
        return len(self._subscribers.get(user_id, ()))

    def recent(self, user_id: str) -> list[dict[str, Any]]:
        buf = self._history.get(user_id)
        return list(buf) if buf else []

    def publish(
        self,
        user_id: str,
        *,
        player: str,
        event: EventKind,
        detail: str = "",
        rating: int | None = None,
    ) -> tuple[dict[str, Any], int]:
        payload: dict[str, Any] = {
            "id": uuid4().hex[:12],
            "ts": int(time.time() * 1000),
            "player": player,
            "event": event,
            "detail": detail,
        }
        if rating is not None:
            payload["rating"] = rating

        hist = self._history.get(user_id)
        if hist is None:
            hist = deque(maxlen=self._history_size)
            self._history[user_id] = hist
        hist.append(payload)

        delivered = 0
        for queue in list(self._subscribers.get(user_id, ())):
            if queue.full():
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                queue.put_nowait(payload)
                delivered += 1
            except asyncio.QueueFull:
                pass
        return payload, delivered


class SproutBridgeClient:
    """Thin authenticated pass-through to the signed-in user's Sprout Cozy App."""

    def __init__(self, base_url: str | None = None, caller_secret: str | None = None, timeout: float = 12.0):
        raw_url = base_url if base_url is not None else os.environ.get("SPROUT_APP_URL", SPROUT_URL)
        self.base_url = (raw_url.strip().rstrip("/") or SPROUT_URL)
        self._caller_secret = caller_secret
        self.timeout = timeout

    def _secret(self) -> str:
        if self._caller_secret is not None:
            return self._caller_secret.strip()
        return os.environ.get("APPS_MANAGER_CALLER_SECRET", "").strip()

    @property
    def configured(self) -> bool:
        return len(self._secret()) >= 32 and self.base_url in {SPROUT_URL, SPROUT_URL + "/"}

    def _headers(self, bearer_token: str) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {bearer_token}",
            "X-Commons-Apps-Caller": self._secret(),
        }

    def fetch_deck(self, bearer_token: str) -> dict[str, Any]:
        """Return the user's Sprout FSRS cards + phrase packs + situational starter deck."""
        fallback = {
            "connected": False,
            "lane": "cantonese",
            "stats": {"due_cards": 0, "total_cards": 0, "mastered_cards": 0},
            "due_cards": [],
            "all_cards": [],
            "phrase_packs": [],
            "situational": SITUATIONAL_PHRASES,
        }
        if not bearer_token or not self.configured:
            return {**fallback, "reason": "Sprout bridge uses built-in starter phrases until Sprout hosting is linked."}

        try:
            with httpx.Client(timeout=self.timeout, follow_redirects=False) as client:
                state_resp = client.get(
                    f"{self.base_url}/api/sprout/state",
                    params={"cards": DECK_CARDS},
                    headers=self._headers(bearer_token),
                )
                if state_resp.status_code >= 300:
                    return {**fallback, "reason": f"Sprout returned HTTP {state_resp.status_code}."}
                state = state_resp.json()

                packs: list[dict[str, Any]] = []
                packs_resp = client.get(f"{self.base_url}/api/sprout/phrase-packs", headers=self._headers(bearer_token))
                if packs_resp.status_code == 200:
                    packs_json = packs_resp.json()
                    for pack in packs_json.get("packs") or []:
                        pack_id = str(pack.get("id") or "")
                        pack_title = str(pack.get("title") or "")
                        for item in pack.get("items") or []:
                            bridge_notes = item.get("bridge_notes") or []
                            note_text = ""
                            if isinstance(bridge_notes, list) and bridge_notes:
                                first = bridge_notes[0]
                                if isinstance(first, dict):
                                    note_text = str(first.get("note") or "")
                                elif isinstance(first, str):
                                    note_text = first
                            packs.append({
                                "id": str(item.get("id") or ""),
                                "pack_id": pack_id,
                                "pack_title": pack_title,
                                "canto_trad": str(item.get("canto_trad") or ""),
                                "canto_jyutping": str(item.get("canto_jyutping") or ""),
                                "mando_trad": str(item.get("mando_trad") or ""),
                                "mando_pinyin": str(item.get("mando_pinyin") or ""),
                                "english": str(item.get("english") or ""),
                                "bridge_note": note_text,
                            })

            now_ms = int(time.time() * 1000)
            raw_cards = state.get("ear_cards") or []
            formatted_cards = [
                {
                    "id": str(card.get("id") or ""),
                    "source_kind": str(card.get("source_kind") or "sprout"),
                    "pack_id": str(card.get("pack_id") or ""),
                    "canto_trad": str(card.get("canto_trad") or ""),
                    "canto_jyutping": str(card.get("canto_jyutping") or ""),
                    "mando_trad": str(card.get("mando_trad") or ""),
                    "mando_pinyin": str(card.get("mando_pinyin") or ""),
                    "english": str(card.get("english") or ""),
                    "bridge_note": str(card.get("bridge_note") or ""),
                    "due_at": int(card.get("due_at") or 0),
                    "reps": int(card.get("reps") or 0),
                    "stability": float(card.get("stability") or 0.0),
                }
                for card in raw_cards
                if card.get("id")
            ]
            due_cards = [c for c in formatted_cards if c["due_at"] <= now_ms]
            lane = str((state.get("prefs") or {}).get("primary_lane") or "cantonese")
            if lane not in ("cantonese", "mandarin"):
                lane = "cantonese"
            stats = state.get("stats") or {}
            return {
                "connected": True,
                "lane": lane,
                "stats": {
                    "due_cards": int(stats.get("due_cards", len(due_cards))),
                    "total_cards": int(stats.get("total_cards", len(formatted_cards))),
                    "mastered_cards": int(stats.get("mastered_cards", 0)),
                },
                "due_cards": due_cards[:40],
                "all_cards": formatted_cards[:DECK_CARDS],
                "phrase_packs": packs[:48],
                "situational": SITUATIONAL_PHRASES,
            }
        except Exception as err:
            return {**fallback, "reason": f"Sprout temporarily unreachable ({err})."}

    def review_card(self, bearer_token: str, card_id: str, rating: int) -> dict[str, Any]:
        if not self.configured:
            raise RuntimeError("Sprout hosting is not configured.")
        with httpx.Client(timeout=self.timeout, follow_redirects=False) as client:
            resp = client.post(
                f"{self.base_url}/api/sprout/review",
                json={"card_id": card_id, "rating": rating},
                headers=self._headers(bearer_token),
            )
            resp.raise_for_status()
            return resp.json()

    def save_phrase_card(self, bearer_token: str, card: dict[str, str]) -> dict[str, Any]:
        if not self.configured:
            raise RuntimeError("Sprout hosting is not configured.")
        payload = {
            "source_kind": "minecraft",
            "pack_id": card.get("pack_id") or "mc-situational",
            "canto_trad": card.get("canto_trad") or "",
            "canto_jyutping": card.get("canto_jyutping") or "",
            "mando_trad": card.get("mando_trad") or "",
            "mando_pinyin": card.get("mando_pinyin") or "",
            "english": card["english"],
            "bridge_note": card.get("bridge_note") or "",
        }
        with httpx.Client(timeout=self.timeout, follow_redirects=False) as client:
            resp = client.post(
                f"{self.base_url}/api/sprout/cards",
                json=payload,
                headers=self._headers(bearer_token),
            )
            resp.raise_for_status()
            return resp.json()
