from datetime import datetime, timedelta, timezone
import logging
from queue import Empty, SimpleQueue
import re
import threading
import time

from postgrest.exceptions import APIError
from supabase import Client

from commons_account.profile import suggest_username

logger = logging.getLogger(__name__)

NODE_COLUMNS = ('id,owner_user_id,name,platform,age_public_key,fingerprint,has_drive,approved_at,last_seen_at,'
                'approved_by_node_id,approval_witness')
ENROLLMENT_COLUMNS = 'id,name,platform,fingerprint,state,owner_user_id,node_id,expires_at,token_issued_at'
OBJECT_COLUMNS = ('sha256,kind,class,label,size,packed,wrapped_key,replicas_required,replicas_verified,'
                  'durable_at,pinned,revision')
TASK_COLUMNS = 'id,kind,sha256,params,lease_until'
LIBRARY_COLUMNS = 'id,owner_user_id,label,kind,entry,app,member_count,bytes,published_at'
GRANT_COLUMNS = 'id,library_id,owner_user_id,grantee_user_id,expires_at,created_at,revoked_at'
SHARE_HISTORY = 20
MEMBER_COLUMNS = 'path,size,sha256,content_type'
ITEM_COLUMNS = 'item_id,library_id,path,size,sha256,state,bytes_ready,pinned,task_id,last_access_at,expires_at'
SETTINGS_DEFAULTS = {'auto_approve_tailnet': True, 'cache_ttl_hours': 168}
USERNAME_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{1,30}$')
USERNAME_PART_RE = re.compile(r'[a-z0-9_-]{2,30}')
EMAIL_RE = re.compile(r'[^\s@]+@[^\s@]+\.[^\s@]+')
MEMBER_SEARCH_LIMIT = 6
MEMBER_SEARCH_SCAN = 60


def _made_from(username: str, text: str) -> bool:
    base = suggest_username(text)
    return re.fullmatch(rf'{base}(-[0-9]{{1,2}})?|{base[:22]}-[0-9a-f]{{6}}', username) is not None


def _shows_email(username: str, name: str, email: str) -> bool:
    mailbox = email.split('@')[0]
    if not mailbox or not _made_from(username, mailbox):
        return False
    return name.lower() == mailbox.lower() or not _made_from(username, name)


def _parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _grant_active(grant: dict, moment: datetime) -> bool:
    if grant.get('revoked_at') is not None:
        return False
    expires = _parse_iso(grant.get('expires_at'))
    return expires is None or expires > moment


class StoreRefusal(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def refused(error: APIError) -> StoreRefusal:
    message = error.message or ''
    if message.startswith('fridge:'):
        return StoreRefusal(message.removeprefix('fridge:'))
    raise error


def now() -> datetime:
    return datetime.now(timezone.utc)


def iso(moment: datetime) -> str:
    return moment.isoformat()


_USAGE_COUNTER_KEYS = (
    'p_hot_hits',
    'p_cold_thaws',
    'p_evictions',
    'p_bytes_thawed',
    'p_bytes_served',
    'p_thaw_ms',
    'p_thaw_samples',
)
MAX_PENDING_USAGE = 4096
USAGE_BATCH_MAX = 256


class UsageWriter:
    """Saves usage counts on its own thread with bounded memory and batch coalescing.

    A stream reports its bytes when it closes. For a dropped download that can happen
    inside garbage collection, on a thread that already holds the database client's
    lock, so the caller must never touch the database or take a lock. SimpleQueue.put
    and qsize are safe there.
    """

    def __init__(self, *, max_pending: int = MAX_PENDING_USAGE, batch_max: int = USAGE_BATCH_MAX):
        self._pending = SimpleQueue()
        self._start_lock = threading.Lock()
        self._thread = None
        self.max_pending = max(1, int(max_pending))
        self.batch_max = max(1, int(batch_max))
        self.dropped = 0
        self._last_drop_log = 0.0

    def start(self) -> None:
        if self._thread is not None:
            return
        with self._start_lock:
            if self._thread is None:
                self._thread = threading.Thread(target=self._run, name='fridge-usage', daemon=True)
                self._thread.start()

    def put(self, client: Client, counts: dict) -> None:
        if self._pending.qsize() >= self.max_pending:
            self.dropped += 1
            now_mono = time.monotonic()
            if now_mono - self._last_drop_log >= 60.0:
                self._last_drop_log = now_mono
                logger.warning('fridge usage writer queue full (%d); dropped=%d', self.max_pending, self.dropped)
            return
        self._pending.put((client, counts))

    def flush(self, timeout: float = 5) -> bool:
        self.start()
        done = threading.Event()
        self._pending.put((None, done))
        return done.wait(timeout)

    def _flush_batch(self, batch: list[tuple[Client, dict]]) -> None:
        if not batch:
            return
        merged: dict[tuple[int, str, str, str, str], tuple[Client, dict]] = {}
        for client, counts in batch:
            try:
                key = (
                    id(client),
                    counts['p_owner_user_id'],
                    counts['p_app'],
                    counts['p_endpoint'],
                    counts['p_library_label'],
                )
                existing = merged.get(key)
                if existing is None:
                    merged[key] = (client, dict(counts))
                else:
                    target = existing[1]
                    for field in _USAGE_COUNTER_KEYS:
                        target[field] += counts.get(field, 0)
            except Exception as error:
                logger.warning('fridge usage metric merge skipped malformed entry: %s', error)
        for client, counts in merged.values():
            try:
                client.rpc('fridge_record_usage', counts).execute()
            except Exception as error:
                logger.warning('fridge usage metric write failed for endpoint=%s: %s', counts['p_endpoint'], error)

    def _run(self) -> None:
        while True:
            client, payload = self._pending.get()
            if client is None:
                payload.set()
                continue
            batch: list[tuple[Client, dict]] = [(client, payload)]
            flushes: list[threading.Event] = []
            while len(batch) < self.batch_max:
                try:
                    next_client, next_payload = self._pending.get_nowait()
                except Empty:
                    break
                if next_client is None:
                    flushes.append(next_payload)
                    break
                batch.append((next_client, next_payload))
            self._flush_batch(batch)
            for done in flushes:
                done.set()


usage_writer = UsageWriter()


class Store:
    open_items_returns_prior_state = True

    def __init__(self, client: Client):
        self.client = client
        usage_writer.start()

    def table(self, name: str):
        return self.client.table(f'fridge_{name}')

    def pending_enrollments(self) -> int:
        return (self.table('enrollments').select('id', count='exact', head=True)
                .eq('state', 'pending').gt('expires_at', iso(now())).execute().count or 0)

    def forget_stale_enrollments(self) -> None:
        (self.table('enrollments').delete().in_('state', ['pending', 'denied'])
         .lt('expires_at', iso(now() - timedelta(days=1))).execute())

    def create_enrollment(self, row: dict) -> dict:
        return self.table('enrollments').insert(row).execute().data[0]

    def enrollment(self, enrollment_id: str) -> dict | None:
        rows = self.table('enrollments').select(ENROLLMENT_COLUMNS).eq('id', enrollment_id).limit(1).execute().data
        return rows[0] if rows else None

    def polled_enrollment(self, enrollment_id: str, poll_token_hash: str) -> dict | None:
        rows = (self.table('enrollments').select(ENROLLMENT_COLUMNS).eq('id', enrollment_id)
                .eq('poll_token_hash', poll_token_hash).limit(1).execute().data)
        return rows[0] if rows else None

    def issue_node_token(self, enrollment: dict, token_hash: str) -> bool:
        claimed = (self.table('enrollments').update({'token_issued_at': iso(now())})
                   .eq('id', enrollment['id']).eq('state', 'approved').is_('token_issued_at', 'null').execute().data)
        if not claimed:
            return False
        issued = (self.table('nodes').update({'token_hash': token_hash}).eq('id', enrollment['node_id'])
                  .is_('token_hash', 'null').is_('revoked_at', 'null').execute().data)
        return bool(issued)

    def approve(self, enrollment_id: str, user_id: str) -> str:
        return self.client.rpc('fridge_approve_enrollment',
                               {'p_enrollment_id': enrollment_id, 'p_user_id': user_id}).execute().data

    def deny(self, enrollment_id: str) -> bool:
        return bool(self.table('enrollments').update({'state': 'denied', 'decided_at': iso(now())})
                    .eq('id', enrollment_id).eq('state', 'pending').gt('expires_at', iso(now())).execute().data)

    def node_by_token(self, token_hash: str) -> dict | None:
        rows = (self.table('nodes').select(NODE_COLUMNS).eq('token_hash', token_hash)
                .is_('revoked_at', 'null').limit(1).execute().data)
        return rows[0] if rows else None

    def node(self, node_id: str) -> dict | None:
        rows = self.table('nodes').select(NODE_COLUMNS + ',revoked_at').eq('id', node_id).limit(1).execute().data
        return rows[0] if rows else None

    def nodes(self, owner_user_id: str) -> list[dict]:
        return (self.table('nodes').select(NODE_COLUMNS).eq('owner_user_id', owner_user_id)
                .is_('revoked_at', 'null').order('approved_at').execute().data)

    def revoke_node(self, owner_user_id: str, node_id: str) -> bool:
        revoked = (self.table('nodes').update({'revoked_at': iso(now()), 'token_hash': None, 'has_drive': False})
                   .eq('id', node_id).eq('owner_user_id', owner_user_id).is_('revoked_at', 'null').execute().data)
        if not revoked:
            return False
        (self.table('tasks').update({'state': 'queued', 'lease_node': None, 'lease_until': None, 'updated_at': iso(now())})
         .eq('lease_node', node_id).eq('state', 'running').execute())
        self.table('handoffs').delete().eq('node_id', node_id).execute()
        return True

    def heartbeat(self, node_id: str, has_drive: bool, version: str) -> None:
        (self.table('nodes').update({'has_drive': has_drive, 'version': version, 'last_seen_at': iso(now())})
         .eq('id', node_id).is_('revoked_at', 'null').execute())

    def pending_handoffs(self, node_id: str) -> int:
        return (self.table('handoffs').select('id', count='exact', head=True).eq('node_id', node_id)
                .gt('expires_at', iso(now())).execute().count or 0)

    def create_handoff(self, owner_user_id: str, from_node_id: str, to_node_id: str, payload: str) -> str:
        return self.table('handoffs').insert({
            'owner_user_id': owner_user_id, 'from_node_id': from_node_id, 'node_id': to_node_id,
            'sealed_payload': payload,
        }).execute().data[0]['id']

    def handoffs(self, node_id: str) -> list[dict]:
        self.table('handoffs').delete().eq('node_id', node_id).lte('expires_at', iso(now())).execute()
        return (self.table('handoffs').select('id,from_node_id,sealed_payload').eq('node_id', node_id)
                .order('created_at').execute().data)

    def ack_handoff(self, node_id: str, handoff_id: str) -> bool:
        return bool(self.table('handoffs').delete().eq('id', handoff_id).eq('node_id', node_id).execute().data)

    def report_object(self, owner_user_id: str, record: dict, drive_label: str, verified_sha256: str) -> str:
        return self.client.rpc('fridge_report_object', {
            'p_owner_user_id': owner_user_id, 'p_object': record,
            'p_drive_label': drive_label, 'p_verified_sha256': verified_sha256,
        }).execute().data

    def objects(self, owner_user_id: str, since: int, limit: int) -> list[dict]:
        return (self.table('objects').select(OBJECT_COLUMNS).eq('owner_user_id', owner_user_id)
                .gt('revision', since).order('revision').limit(limit).execute().data)

    def claim(self, node_id: str, owner_user_id: str, kinds: list[str], lease_seconds: int) -> dict | None:
        rows = self.client.rpc('fridge_claim_task', {
            'p_node_id': node_id, 'p_owner_user_id': owner_user_id, 'p_kinds': kinds, 'p_lease_seconds': lease_seconds,
        }).execute().data
        return rows[0] if rows else None

    def settle(self, task_id: str, node_id: str, action: str, lease_seconds: int,
               result: dict | None = None, code: str | None = None) -> dict:
        return self.client.rpc('fridge_settle_task', {
            'p_task_id': task_id, 'p_node_id': node_id, 'p_action': action, 'p_lease_seconds': lease_seconds,
            'p_result': result, 'p_code': code,
        }).execute().data

    def node_approve(self, enrollment_id: str, node_id: str, age_public_key: str, witness: str) -> str:
        return self.client.rpc('fridge_node_approve_enrollment', {
            'p_enrollment_id': enrollment_id, 'p_node_id': node_id, 'p_age_public_key': age_public_key,
            'p_witness': witness,
        }).execute().data

    def settings(self, owner_user_id: str) -> dict:
        rows = (self.table('owner_settings').select('auto_approve_tailnet,cache_ttl_hours')
                .eq('owner_user_id', owner_user_id).limit(1).execute().data)
        return rows[0] if rows else dict(SETTINGS_DEFAULTS)

    def save_settings(self, owner_user_id: str, changes: dict) -> dict:
        merged = {**self.settings(owner_user_id), **changes}
        return (self.table('owner_settings').upsert({'owner_user_id': owner_user_id, **merged, 'updated_at': iso(now())})
                .execute().data[0])

    def publish(self, owner_user_id: str, object_sha256: str, label: str, kind: str, entry: str,
                members: list[dict], app: str | None = None) -> str:
        return self.client.rpc('fridge_publish_library', {
            'p_owner_user_id': owner_user_id, 'p_object_sha256': object_sha256, 'p_label': label, 'p_kind': kind,
            'p_entry': entry, 'p_members': members, 'p_app': app,
        }).execute().data

    def display_names(self, user_ids: list[str]) -> dict[str, str]:
        unique = list(dict.fromkeys(uid for uid in user_ids if uid))
        if not unique:
            return {}
        try:
            rows = (self.client.table('commons_profiles').select('user_id,display_name,username')
                    .in_('user_id', unique).execute().data or [])
        except APIError:
            return {}
        out: dict[str, str] = {}
        for row in rows:
            name = (row.get('display_name') or '').strip()
            if not name or EMAIL_RE.search(name):
                name = row.get('username')
            if name and row.get('user_id'):
                out[row['user_id']] = name
        return out

    def search_members(self, query: str, searcher_id: str) -> list[dict]:
        part = query.strip().removeprefix('@').lower()
        if not USERNAME_PART_RE.fullmatch(part):
            return []
        rows = (self.client.table('commons_profiles').select('user_id,display_name,username')
                .like('username', '%' + part.replace('_', r'\_') + '%').neq('user_id', searcher_id)
                .order('username').limit(MEMBER_SEARCH_SCAN).execute().data or [])
        if not rows:
            return []
        emails = {row['user_id']: row.get('email') or '' for row in
                  (self.client.table('commons_accounts').select('user_id,email')
                   .in_('user_id', [row['user_id'] for row in rows]).execute().data or [])}
        people = []
        for row in rows:
            user_id, username, name = row['user_id'], row['username'], (row.get('display_name') or '').strip()
            if user_id not in emails or _shows_email(username, name, emails[user_id]):
                continue
            hidden = EMAIL_RE.search(name) or name.lower() == emails[user_id].split('@')[0].lower()
            people.append({'user_id': user_id, 'username': username, 'name': None if hidden else name or None})
        people.sort(key=lambda person: (not person['username'].startswith(part), person['username']))
        return people[:MEMBER_SEARCH_LIMIT]

    def find_member(self, identifier: str) -> str | None:
        cleaned = identifier.strip()
        if not cleaned or len(cleaned) > 320:
            return None
        found = self.client.rpc('fridge_find_member', {'p_identifier': cleaned}).execute().data
        if found:
            return str(found)
        handle = cleaned.lstrip('@').lower()
        if USERNAME_RE.fullmatch(handle):
            try:
                rows = (self.client.table('commons_profiles').select('user_id')
                        .eq('username', handle).limit(1).execute().data or [])
                if rows and rows[0].get('user_id'):
                    return str(rows[0]['user_id'])
            except APIError:
                return None
        return None

    def owned_library(self, owner_user_id: str, app: str | None = None) -> list[dict]:
        query = self.table('library').select(LIBRARY_COLUMNS).eq('owner_user_id', owner_user_id)
        if app is not None:
            query = query.eq('app', app)
        return [{**row, 'shared': False} for row in (query.order('published_at').execute().data or [])]

    def library(self, owner_user_id: str, app: str | None = None) -> list[dict]:
        owned = self.owned_library(owner_user_id, app)
        seen = {row['id'] for row in owned}

        moment = now()
        raw_grants = (self.table('library_grants').select(GRANT_COLUMNS)
                      .eq('grantee_user_id', owner_user_id).is_('revoked_at', 'null').execute().data or [])
        active_by_lib = {
            row['library_id']: row
            for row in raw_grants
            if row['library_id'] not in seen and _grant_active(row, moment)
        }
        opened_by = self.opens_everything_of(owner_user_id)
        opened = {row['id']: row for row in self.owned_library(opened_by, app)} if opened_by else {}
        others = [library_id for library_id in active_by_lib if library_id not in opened]
        if others:
            shared_query = self.table('library').select(LIBRARY_COLUMNS).in_('id', others)
            if app is not None:
                shared_query = shared_query.eq('app', app)
            opened |= {row['id']: row for row in shared_query.execute().data or []}
        if not opened:
            return owned

        shared_rows = sorted(opened.values(), key=lambda row: row['published_at'])
        everything = {row['id'] for row in shared_rows if row['owner_user_id'] == opened_by}
        names = self.display_names([row['owner_user_id'] for row in shared_rows])
        shared = []
        for row in shared_rows:
            grant = {} if row['id'] in everything else active_by_lib[row['id']]
            shared.append({
                **row,
                'shared': True,
                'owner_name': names.get(row['owner_user_id']),
                'grant_expires_at': grant.get('expires_at'),
            })
        return owned + shared

    def library_entry(self, owner_user_id: str, library_id: str) -> dict | None:
        rows = (self.table('library').select(LIBRARY_COLUMNS).eq('owner_user_id', owner_user_id)
                .eq('id', library_id).limit(1).execute().data)
        return {**rows[0], 'shared': False} if rows else None

    def app_library(self, library_id: str, app: str) -> dict | None:
        rows = (self.table('library').select(LIBRARY_COLUMNS).eq('id', library_id)
                .eq('app', app).limit(1).execute().data)
        return {**rows[0], 'shared': False} if rows else None

    def accessible_library(self, viewer_user_id: str, library_id: str) -> dict | None:
        rows = self.table('library').select(LIBRARY_COLUMNS).eq('id', library_id).limit(1).execute().data
        if not rows:
            return None
        entry = rows[0]
        if entry['owner_user_id'] == viewer_user_id:
            return {**entry, 'shared': False}
        grants = (self.table('library_grants').select(GRANT_COLUMNS)
                  .eq('library_id', library_id).eq('grantee_user_id', viewer_user_id)
                  .is_('revoked_at', 'null').limit(1).execute().data or [])
        if grants and _grant_active(grants[0], now()):
            return {**entry, 'shared': True, 'grant_expires_at': grants[0].get('expires_at')}
        if self.opens_everything_of(viewer_user_id) == entry['owner_user_id']:
            return {**entry, 'shared': True, 'grant_expires_at': None}
        return None

    def test_account_owner(self, user_id: str) -> str | None:
        rows = (self.client.table('commons_test_accounts').select('owner_user_id')
                .eq('test_user_id', user_id).is_('revoked_at', 'null').limit(1).execute().data)
        return rows[0]['owner_user_id'] if rows else None

    def opens_everything_of(self, viewer_user_id: str) -> str | None:
        rows = (self.client.table('commons_test_accounts').select('owner_user_id')
                .eq('test_user_id', viewer_user_id).eq('opens_everything', True)
                .is_('revoked_at', 'null').limit(1).execute().data)
        return rows[0]['owner_user_id'] if rows else None

    def readers_of_everything(self, owner_user_id: str) -> set[str]:
        rows = (self.client.table('commons_test_accounts').select('test_user_id')
                .eq('owner_user_id', owner_user_id).eq('opens_everything', True)
                .is_('revoked_at', 'null').execute().data or [])
        return {row['test_user_id'] for row in rows}

    def library_grants(self, owner_user_id: str, library_id: str) -> list[dict]:
        moment = now()
        rows = (self.table('library_grants').select(GRANT_COLUMNS)
                .eq('library_id', library_id).eq('owner_user_id', owner_user_id)
                .is_('revoked_at', 'null').order('created_at').execute().data or [])
        active = [row for row in rows if _grant_active(row, moment)]
        names = self.display_names([row['grantee_user_id'] for row in active])
        return [{**row, 'grantee_name': names.get(row['grantee_user_id'])} for row in active]

    def active_grant_counts(self, owner_user_id: str) -> dict[str, int]:
        moment = now()
        rows = (self.table('library_grants').select('library_id,expires_at,revoked_at')
                .eq('owner_user_id', owner_user_id).is_('revoked_at', 'null').execute().data or [])
        counts: dict[str, int] = {}
        for row in rows:
            if _grant_active(row, moment) and row.get('library_id'):
                lib_id = str(row['library_id'])
                counts[lib_id] = counts.get(lib_id, 0) + 1
        return counts

    def owner_grants(self, owner_user_id: str) -> list[dict]:
        moment = now()
        rows = (self.table('library_grants').select(GRANT_COLUMNS).eq('owner_user_id', owner_user_id)
                .is_('revoked_at', 'null').order('created_at').execute().data or [])
        active = [row for row in rows if _grant_active(row, moment)]
        names = self.display_names([row['grantee_user_id'] for row in active])
        return [{**row, 'grantee_name': names.get(row['grantee_user_id'])} for row in active]

    def share_libraries(self, owner_user_id: str, library_ids: list[str], grantee_user_id: str) -> None:
        moment = now()
        rows = (self.table('library_grants').select(GRANT_COLUMNS).eq('owner_user_id', owner_user_id)
                .eq('grantee_user_id', grantee_user_id).in_('library_id', library_ids)
                .is_('revoked_at', 'null').execute().data or [])
        expired = [row['id'] for row in rows if not _grant_active(row, moment)]
        if expired:
            (self.table('library_grants').update({'expires_at': None}).in_('id', expired)
             .eq('owner_user_id', owner_user_id).execute())
        held = {row['library_id'] for row in rows}
        missing = [library_id for library_id in library_ids if library_id not in held]
        if missing:
            self.table('library_grants').insert([{
                'library_id': library_id, 'owner_user_id': owner_user_id,
                'grantee_user_id': grantee_user_id, 'expires_at': None,
            } for library_id in missing]).execute()

    def unshare_libraries(self, owner_user_id: str, library_ids: list[str] | None, grantee_user_id: str) -> None:
        query = (self.table('library_grants').update({'revoked_at': iso(now())})
                 .eq('owner_user_id', owner_user_id).eq('grantee_user_id', grantee_user_id).is_('revoked_at', 'null'))
        if library_ids is not None:
            query = query.in_('library_id', library_ids)
        query.execute()

    def share_people(self, owner_user_id: str) -> list[dict]:
        rows = self.client.rpc('fridge_share_people', {'p_owner_user_id': owner_user_id}).execute().data or []
        if not rows:
            return []
        ids = [row['grantee_user_id'] for row in rows]
        names = self.display_names(ids)
        usernames = self.usernames(ids)
        return sorted(({'user_id': row['grantee_user_id'], 'username': usernames.get(row['grantee_user_id']),
                        'name': names.get(row['grantee_user_id']), 'until': row['until']} for row in rows),
                      key=lambda person: person['username'] or '')

    def usernames(self, user_ids: list[str]) -> dict[str, str]:
        rows = (self.client.table('commons_profiles').select('user_id,username')
                .in_('user_id', user_ids).execute().data or [])
        return {row['user_id']: row['username'] for row in rows if row.get('username')}

    def node_share(self, owner_user_id: str, node_id: str, grantee_user_id: str, library_ids: list[str],
                   shared: bool) -> list[str]:
        try:
            return self.client.rpc('fridge_node_share', {
                'p_owner_user_id': owner_user_id, 'p_node_id': node_id, 'p_grantee_user_id': grantee_user_id,
                'p_library_ids': library_ids, 'p_shared': shared,
            }).execute().data or []
        except APIError as error:
            raise refused(error) from None

    def share_history(self, owner_user_id: str) -> list[dict]:
        columns = 'library_id,grantee_user_id,created_at,revoked_at,granted_by_node,revoked_by_node'
        events = []
        for shared, at, by in ((True, 'created_at', 'granted_by_node'), (False, 'revoked_at', 'revoked_by_node')):
            query = self.table('library_grants').select(columns).eq('owner_user_id', owner_user_id)
            if not shared:
                query = query.not_.is_('revoked_at', 'null')
            rows = query.order(at, desc=True).limit(SHARE_HISTORY).execute().data or []
            events += [{'at': row[at], 'shared': shared, 'library_id': row['library_id'],
                        'grantee_user_id': row['grantee_user_id'], 'node_id': row[by]} for row in rows]
        return sorted(events, key=lambda event: datetime.fromisoformat(event['at']), reverse=True)[:SHARE_HISTORY]

    def grant_library(self, owner_user_id: str, library_id: str, grantee_user_id: str,
                      expires_at: str | None, node_id: str | None = None) -> dict:
        existing = (self.table('library_grants').select(GRANT_COLUMNS)
                    .eq('library_id', library_id).eq('owner_user_id', owner_user_id)
                    .eq('grantee_user_id', grantee_user_id).is_('revoked_at', 'null')
                    .limit(1).execute().data or [])
        if existing:
            updated = (self.table('library_grants').update({'expires_at': expires_at})
                       .eq('id', existing[0]['id']).eq('owner_user_id', owner_user_id)
                       .execute().data[0])
            names = self.display_names([grantee_user_id])
            return {**updated, 'grantee_name': names.get(grantee_user_id)}
        created = self.table('library_grants').insert({
            'library_id': library_id,
            'owner_user_id': owner_user_id,
            'grantee_user_id': grantee_user_id,
            'expires_at': expires_at,
            'granted_by_node': node_id,
        }).execute().data[0]
        names = self.display_names([grantee_user_id])
        return {**created, 'grantee_name': names.get(grantee_user_id)}

    def revoke_library_grant(self, owner_user_id: str, library_id: str, grant_id: str) -> bool:
        revoked = (self.table('library_grants').update({'revoked_at': iso(now())})
                   .eq('id', grant_id).eq('library_id', library_id)
                   .eq('owner_user_id', owner_user_id).is_('revoked_at', 'null').execute().data)
        return bool(revoked)

    def unpublish(self, owner_user_id: str, library_id: str) -> list[str] | None:
        if not self.library_entry(owner_user_id, library_id):
            return None
        items = [row['item_id'] for row in self.table('cache_items').select('item_id')
                 .eq('library_id', library_id).execute().data]
        self.table('library').delete().eq('id', library_id).eq('owner_user_id', owner_user_id).execute()
        return items

    def members(self, library_id: str, cursor: str | None, limit: int) -> list[dict]:
        query = self.table('library_members').select(MEMBER_COLUMNS).eq('library_id', library_id)
        if cursor is not None:
            query = query.gt('path', cursor)
        return query.order('path').limit(limit).execute().data

    def member(self, library_id: str, path: str) -> dict | None:
        rows = (self.table('library_members').select(MEMBER_COLUMNS).eq('library_id', library_id)
                .eq('path', path).limit(1).execute().data)
        return rows[0] if rows else None

    def items_between(self, library_id: str, first: str, last: str) -> list[dict]:
        return (self.table('cache_items').select(ITEM_COLUMNS).eq('library_id', library_id)
                .gte('path', first).lte('path', last).execute().data)

    def open_items(self, owner_user_id: str, library_id: str, paths: list[str], item_ids: list[str],
                   cap: int, item_cap: int) -> dict:
        try:
            return self.client.rpc('fridge_open_items', {
                'p_owner_user_id': owner_user_id, 'p_library_id': library_id, 'p_paths': paths,
                'p_item_ids': item_ids, 'p_cap': cap, 'p_item_cap': item_cap,
            }).execute().data
        except APIError as error:
            raise refused(error) from None

    def sweep(self) -> list[str]:
        return self.client.rpc('fridge_sweep_cache', {}).execute().data or []

    def item(self, item_id: str) -> dict | None:
        rows = (self.table('cache_items').select(ITEM_COLUMNS + ',owner_user_id').eq('item_id', item_id)
                .limit(1).execute().data)
        return rows[0] if rows else None

    def owned_item(self, owner_user_id: str, item_id: str) -> dict | None:
        rows = (self.table('cache_items').select(ITEM_COLUMNS).eq('item_id', item_id)
                .eq('owner_user_id', owner_user_id).limit(1).execute().data)
        return rows[0] if rows else None

    def cache_items(self, owner_user_id: str, limit: int) -> list[dict]:
        return (self.table('cache_items').select(ITEM_COLUMNS).eq('owner_user_id', owner_user_id)
                .order('last_access_at', desc=True).limit(limit).execute().data)

    def cache_usage(self, owner_user_id: str) -> dict:
        return self.client.rpc('fridge_cache_usage', {'p_owner_user_id': owner_user_id}).execute().data

    def live_items(self) -> list[dict]:
        return (self.table('cache_items').select('item_id,state,size,bytes_ready')
                .neq('state', 'cold').execute().data)

    def reset_items(self, filling: list[str], hot: list[str]) -> None:
        if filling:
            (self.table('cache_items').update({'state': 'queued', 'bytes_ready': 0})
             .in_('item_id', filling).eq('state', 'filling').execute())
        if hot:
            self.table('cache_items').delete().in_('item_id', hot).eq('state', 'hot').execute()

    def pin(self, owner_user_id: str, item_id: str, pin_cap: int) -> str:
        return self.client.rpc('fridge_pin_item', {
            'p_owner_user_id': owner_user_id, 'p_item_id': item_id, 'p_pin_cap': pin_cap,
        }).execute().data

    def unpin(self, owner_user_id: str, item_id: str) -> bool:
        return bool(self.table('cache_items').update({'pinned': False}).eq('item_id', item_id)
                    .eq('owner_user_id', owner_user_id).execute().data)

    def evict(self, owner_user_id: str, item_id: str) -> bool:
        return bool(self.table('cache_items').delete().eq('item_id', item_id)
                    .eq('owner_user_id', owner_user_id).execute().data)

    def task_lease(self, task_id: str, node_id: str) -> bool:
        return bool(self.table('tasks').select('id').eq('id', task_id).eq('kind', 'thaw').eq('state', 'running')
                    .eq('lease_node', node_id).gt('lease_until', iso(now())).limit(1).execute().data)

    def advance(self, item_id: str, task_id: str, start: int, ready: int, state: str) -> bool:
        return bool(self.table('cache_items').update({'bytes_ready': ready, 'state': state})
                    .eq('item_id', item_id).eq('task_id', task_id).eq('bytes_ready', start)
                    .in_('state', ['queued', 'filling']).execute().data)

    def chill(self, item_id: str, task_id: str) -> bool:
        return bool(self.table('cache_items').update({'bytes_ready': 0, 'state': 'cold'})
                    .eq('item_id', item_id).eq('task_id', task_id).execute().data)

    def unfinished_thaws(self, owner_user_id: str) -> list[dict]:
        """In the order fridge_claim_task hands them out."""
        return (self.table('tasks').select('state,item_id:params->>item_id').eq('owner_user_id', owner_user_id)
                .eq('kind', 'thaw').in_('state', ['queued', 'running']).order('created_at').order('id').execute().data)

    def task_created_at(self, task_id: str) -> str | None:
        rows = self.table('tasks').select('created_at').eq('id', task_id).limit(1).execute().data
        return rows[0]['created_at'] if rows else None

    def record_usage(
        self,
        owner_user_id: str,
        app: str | None,
        endpoint: str,
        library_label: str,
        *,
        hot_hits: int = 0,
        cold_thaws: int = 0,
        evictions: int = 0,
        bytes_thawed: int = 0,
        bytes_served: int = 0,
        thaw_ms: int = 0,
        thaw_samples: int = 0,
    ) -> None:
        if not any((hot_hits, cold_thaws, evictions, bytes_thawed, bytes_served, thaw_ms, thaw_samples)):
            return
        usage_writer.put(self.client, {
            'p_owner_user_id': owner_user_id,
            'p_app': app or 'direct',
            'p_endpoint': endpoint,
            'p_library_label': library_label,
            'p_hot_hits': max(0, int(hot_hits)),
            'p_cold_thaws': max(0, int(cold_thaws)),
            'p_evictions': max(0, int(evictions)),
            'p_bytes_thawed': max(0, int(bytes_thawed)),
            'p_bytes_served': max(0, int(bytes_served)),
            'p_thaw_ms': max(0, int(thaw_ms)),
            'p_thaw_samples': max(0, int(thaw_samples)),
        })

    def usage_daily(self, owner_user_id: str, days: int) -> list[dict]:
        clamped = max(1, min(365, int(days)))
        since_day = (now() - timedelta(days=clamped - 1)).date().isoformat()
        return (
            self.table('usage_daily')
            .select('day,app,endpoint,library_label,hot_hits,cold_thaws,evictions,bytes_thawed,bytes_served,thaw_ms_total,thaw_samples')
            .eq('owner_user_id', owner_user_id)
            .gte('day', since_day)
            .order('day', desc=True)
            .execute()
            .data
            or []
        )

    def objects_summary(self, owner_user_id: str) -> dict:
        row = self.client.rpc('fridge_objects_summary', {'p_owner_user_id': owner_user_id}).execute().data
        if isinstance(row, dict):
            return {
                'object_count': int(row.get('object_count') or 0),
                'unpacked_bytes': int(row.get('unpacked_bytes') or 0),
                'packed_bytes': int(row.get('packed_bytes') or 0),
            }
        return {'object_count': 0, 'unpacked_bytes': 0, 'packed_bytes': 0}
