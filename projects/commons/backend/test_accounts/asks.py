"""Test accounts that an agent asks for and a Commons admin approves with one press.

An ask lives in memory like the game rooms: a restart ends the open ones, and no key is stored.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import hmac
import secrets
import threading
import time
from typing import Any, Callable
from uuid import uuid4

from .store import TestAccountError, hash_secret, normalize_label

ASK_TTL_SECONDS = 30 * 60
MAX_OPEN_ASKS = 200
MAX_ACCOUNTS_PER_ASK = 4


@dataclass
class Ask:
    id: str
    code: str
    claim_hash: str
    device: str
    labels: tuple[str, ...]
    share: tuple[str, ...]
    expires_at: float
    state: str = 'pending'
    owner_user_id: str | None = None
    made: list[tuple[dict[str, Any], str]] = field(default_factory=list, repr=False)
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)


class AskBook:
    def __init__(self, clock: Callable[[], float] = time.time):
        self.clock = clock
        self._asks: dict[str, Ask] = {}
        self._lock = threading.Lock()

    def _sweep(self) -> None:
        moment = self.clock()
        for ask_id in [ask.id for ask in self._asks.values() if ask.expires_at <= moment]:
            del self._asks[ask_id]

    def open(self, *, device: str, labels: list[str], share: list[str]) -> tuple[Ask, str]:
        names = tuple(dict.fromkeys(normalize_label(label) for label in labels))
        secret = secrets.token_urlsafe(32)
        ask = Ask(
            id=str(uuid4()), code=f'{secrets.token_hex(2)}-{secrets.token_hex(2)}'.upper(),
            claim_hash=hash_secret(secret), device=device, labels=names, share=tuple(dict.fromkeys(share)),
            expires_at=self.clock() + ASK_TTL_SECONDS,
        )
        with self._lock:
            self._sweep()
            if len(self._asks) >= MAX_OPEN_ASKS:
                raise TestAccountError(429, 'Too many open requests. Try again later.')
            self._asks[ask.id] = ask
        return ask, secret

    def get(self, ask_id: str) -> Ask:
        with self._lock:
            self._sweep()
            ask = self._asks.get(ask_id)
        if ask is None:
            raise TestAccountError(404, 'This request expired or was already answered. Ask the agent for a new link.')
        return ask

    def approve(self, ask: Ask, owner_user_id: str, create: Callable[[str], tuple[dict[str, Any], str]]) -> list[dict[str, Any]]:
        with ask.lock:
            if ask.state != 'pending' or ask.owner_user_id not in (None, owner_user_id):
                raise TestAccountError(409, 'This request was already answered.')
            ask.owner_user_id = owner_user_id
            # A second press after a failure makes only the accounts that are still missing.
            for label in ask.labels[len(ask.made):]:
                ask.made.append(create(label))
            ask.state = 'approved'
            return [summary for summary, _key in ask.made]

    def refuse(self, ask: Ask) -> None:
        with ask.lock:
            if ask.state != 'pending' or ask.made:
                raise TestAccountError(409, 'This request was already answered.')
            ask.state = 'refused'

    def claim(self, ask_id: str, secret: str) -> dict[str, Any]:
        """The keys leave once, only for the agent that asked."""
        with self._lock:
            self._sweep()
            ask = self._asks.get(ask_id)
            if ask is None or not hmac.compare_digest(ask.claim_hash, hash_secret(secret)):
                raise TestAccountError(404, 'This request expired or was already answered.')
            state = ask.state
            if state != 'pending':
                del self._asks[ask_id]
        if state != 'approved':
            return {'state': state}
        return {'state': state, 'accounts': [
            {'label': summary['label'], 'test_user_id': summary['test_user_id'], 'agent_key': key} for summary, key in ask.made
        ]}


ASKS = AskBook()
