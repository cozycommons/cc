"""In-memory fake of the Supabase table API for Spotify tracker tests.

Reuses the maple fakes' FakeTable (same PostgREST subset: insert,
select, eq, order, limit, upsert, update, delete) over the three
spotify tables. No database required.
"""

import itertools

from cryptography.fernet import Fernet

from tests.maple_fakes import FakeTable

# A throwaway Fernet key for SPOTIFY_CREDENTIALS_KEY in tests: accounts
# encrypt/decrypt through it exactly as production does through
# Coolify's env, but nothing here is a real credential.
TEST_CREDENTIALS_KEY = Fernet.generate_key().decode("ascii")


class FakeSupabase:
    TABLES = ("spotify_accounts", "spotify_plays", "spotify_top_snapshots")

    def __init__(self):
        self.stores = {name: [] for name in self.TABLES}
        self._ids = itertools.count(1)

    def table(self, name):
        assert name in self.TABLES, name
        return FakeTable(self.stores[name], self._ids)
