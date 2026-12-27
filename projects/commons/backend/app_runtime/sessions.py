"""Browser sign-ins that outlive a manager restart.

A browser holds a random key. Only the key's SHA-256 is stored, and Supabase tokens are
sealed with a key derived from the manager's caller secret, so a copied file opens nothing.
One sign-in covers the portal and every app opened from it. Closing it closes them all.
"""
import base64
import hmac
import json
import os
import secrets
import time
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken

from .core import Database, digest

IDLE_S = 14 * 86400
LONGEST_S = 30 * 86400
SLIDE_EVERY_S = 3600


class Sessions(Database):
    tables = (
        'CREATE TABLE IF NOT EXISTS sign_ins (id TEXT PRIMARY KEY, sealed BLOB NOT NULL,'
        ' started_at REAL NOT NULL, expires_at REAL NOT NULL)',
        'CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, host TEXT NOT NULL, csrf TEXT NOT NULL,'
        ' family TEXT NOT NULL REFERENCES sign_ins(id) ON DELETE CASCADE)',
        'CREATE INDEX IF NOT EXISTS sessions_family ON sessions(family)',
    )

    def __init__(self, path: Path, secret: str):
        os.close(os.open(path, os.O_RDWR | os.O_CREAT, 0o600))
        super().__init__(path)
        self.db.execute('PRAGMA foreign_keys=ON')
        self.db.execute('PRAGMA secure_delete=ON')
        self.box = Fernet(base64.urlsafe_b64encode(hmac.digest(secret.encode(), b'apps-manager-sessions-v1', 'sha256')))

    def _seal(self, token, refresh_token, expires_in):
        return self.box.encrypt(json.dumps(
            {'token': token, 'refresh_token': refresh_token, 'token_expires_at': time.time() + expires_in}).encode())

    def open(self, host, token, refresh_token=None, expires_in=3600):
        """Start a sign-in. Without a refresh token it ends when its access token does."""
        now, family = time.time(), secrets.token_urlsafe(32)
        with self.write_transaction():
            self.db.execute('DELETE FROM sign_ins WHERE expires_at <= ?', (now,))
            self.db.execute('INSERT INTO sign_ins VALUES (?, ?, ?, ?)', (
                family, self._seal(token, refresh_token, expires_in), now, now + (IDLE_S if refresh_token else expires_in)))
            return self.join(host, family)

    def join(self, host, family):
        """A new browser key for a sign-in that is still open, or None."""
        key = secrets.token_urlsafe(32)
        with self.write_transaction():
            if self.is_open(family):
                self.db.execute('INSERT INTO sessions VALUES (?, ?, ?, ?)',
                                (digest(key), host, secrets.token_urlsafe(32), family))
                return key
        return None

    def is_open(self, family):
        with self.lock:
            return self.db.execute('SELECT 1 FROM sign_ins WHERE id = ? AND expires_at > ?',
                                   (family, time.time())).fetchone() is not None

    def get(self, key):
        with self.lock:
            row = self.db.execute(
                'SELECT s.id, s.host, s.csrf, s.family, f.sealed, f.started_at, f.expires_at FROM sessions s'
                ' JOIN sign_ins f ON f.id = s.family WHERE s.id = ? AND f.expires_at > ?',
                (digest(key), time.time())).fetchone()
        if not row:
            return None
        try:
            tokens = json.loads(self.box.decrypt(row[4]))
        except InvalidToken:  # The caller secret changed, so nobody can use this sign-in again.
            return None
        return {'id': row[0], 'host': row[1], 'csrf': row[2], 'family': row[3],
                'started_at': row[5], 'expires_at': row[6], **tokens}

    def tokens(self, family):
        with self.lock:
            row = self.db.execute('SELECT sealed FROM sign_ins WHERE id = ? AND expires_at > ?',
                                  (family, time.time())).fetchone()
        return json.loads(self.box.decrypt(row[0])) if row else None

    def renew(self, family, token, refresh_token, expires_in):
        """Replace the tokens. False when the sign-in was closed in the meantime."""
        with self.write_transaction():
            return self.db.execute('UPDATE sign_ins SET sealed = ? WHERE id = ?', (
                self._seal(token, refresh_token, expires_in), family)).rowcount == 1

    def slide(self, session):
        until = min(time.time() + IDLE_S, session['started_at'] + LONGEST_S)
        if session['refresh_token'] and until - session['expires_at'] > SLIDE_EVERY_S:
            with self.write_transaction():
                self.db.execute('UPDATE sign_ins SET expires_at = ? WHERE id = ?', (until, session['family']))

    def close(self, key):
        with self.write_transaction():
            self.db.execute('DELETE FROM sessions WHERE id = ?', (digest(key),))

    def close_family(self, family):
        with self.write_transaction():
            self.db.execute('DELETE FROM sign_ins WHERE id = ?', (family,))
