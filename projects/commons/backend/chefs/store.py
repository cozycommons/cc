"""A signed-in cook's saved cooks, in the Commons database (migration 0099_dice_chefs.sql)."""
from postgrest.exceptions import APIError
from supabase import Client

COLUMNS = 'id,technique,equipment,started_at,setup,readings'
LATEST = 10        # the page tunes from the latest cooks on one piece of equipment
MAX_COOKS = 1000   # per person: years of cooking, and a bound on what one account can store


class CookConflict(Exception):
    """The id is taken by someone else's cook, or the account is full."""


class Store:
    def __init__(self, client: Client):
        self.client = client

    def latest(self, user_id: str, equipment: str) -> list[dict]:
        return (self.client.table('chefs_cooks').select(COLUMNS)
                .eq('user_id', user_id).eq('equipment', equipment)
                .order('started_at', desc=True).order('id', desc=True).limit(LATEST).execute().data)

    def save(self, user_id: str, cook: dict) -> None:
        """Saves a cook once. Saving the same cook again (a retry, an import) changes nothing."""
        held = (self.client.table('chefs_cooks').select('id', count='exact', head=True)
                .eq('user_id', user_id).execute().count)
        if held >= MAX_COOKS:
            raise CookConflict(f'You have {MAX_COOKS} saved cooks. Forget an oven to make room.')
        try:
            self.client.table('chefs_cooks').insert({**cook, 'user_id': user_id}).execute()
        except APIError as error:
            if error.code != '23505':
                raise
            mine = (self.client.table('chefs_cooks').select('id')
                    .eq('id', cook['id']).eq('user_id', user_id).limit(1).execute().data)
            if not mine:
                raise CookConflict('That cook id is taken.') from None

    def forget(self, user_id: str, equipment: str) -> None:
        self.client.table('chefs_cooks').delete().eq('user_id', user_id).eq('equipment', equipment).execute()
