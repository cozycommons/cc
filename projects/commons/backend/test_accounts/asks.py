"""Test accounts that an agent asks for and a Commons admin approves with one press.

An ask lives in memory like the game rooms. It and its keys are gone after half an hour or a restart.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import hmac
import secrets
import threading
import time
from typing import Any, Callable
from uuid import uuid4

from .store import MAX_TEST_ACCOUNTS_PER_OWNER, TestAccountError, TestAccountStore, hash_secret, normalize_label

ASK_TTL_SECONDS = 30 * 60
MAX_OPEN_ASKS = 200
MAX_ACCOUNTS_PER_ASK = 4
GONE = 'This request expired. Ask the agent for a new link.'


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

    def get(self, ask_id: str, *, longer: bool = False) -> Ask:
        with self._lock:
            self._sweep()
            ask = self._asks.get(ask_id)
            if ask is not None and longer:
                ask.expires_at = self.clock() + ASK_TTL_SECONDS
        if ask is None:
            raise TestAccountError(404, GONE)
        return ask

    def approve(self, ask_id: str, owner_user_id: str, store: TestAccountStore) -> list[dict[str, Any]]:
        """Make what is still missing. The same admin may press again, after a failure or to share once more."""
        ask = self.get(ask_id, longer=True)
        with ask.lock:
            if ask.state == 'refused' or ask.owner_user_id not in (None, owner_user_id):
                raise TestAccountError(409, 'This request was already answered.')
            missing = ask.labels[len(ask.made):]
            if missing:
                held = len(store.list_active_brief(owner_user_id))
                over = held + len(missing) - MAX_TEST_ACCOUNTS_PER_OWNER
                if over > 0:
                    raise TestAccountError(409, (
                        f'You have {held} test accounts and can have {MAX_TEST_ACCOUNTS_PER_OWNER}. '
                        f'Delete {over} below, then press Approve again.'
                    ))
                ask.owner_user_id = owner_user_id
            for label in missing:
                ask.made.append(store.create_account(owner_user_id, label))
            ask.state = 'approved'
            return [summary for summary, _key in ask.made]

    def refuse(self, ask_id: str) -> None:
        ask = self.get(ask_id)
        with ask.lock:
            if ask.made:
                raise TestAccountError(409, 'Some of these accounts are made already. Press Approve again, or delete them below.')
            ask.state = 'refused'

    def claim(self, ask_id: str, secret: str) -> dict[str, Any]:
        """The agent that asked may read its keys until the ask expires, so a lost answer costs nothing."""
        ask = self.get(ask_id)
        if not hmac.compare_digest(ask.claim_hash, hash_secret(secret)):
            raise TestAccountError(404, GONE)
        if ask.state != 'approved':
            return {'state': ask.state}
        return {'state': ask.state, 'accounts': [
            {'label': summary['label'], 'test_user_id': summary['test_user_id'], 'agent_key': key} for summary, key in ask.made
        ]}


ASKS = AskBook()
