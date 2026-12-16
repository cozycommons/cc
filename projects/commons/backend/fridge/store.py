from datetime import datetime, timedelta, timezone

from supabase import Client

NODE_COLUMNS = 'id,owner_user_id,name,platform,age_public_key,fingerprint,has_drive,approved_at,last_seen_at'
ENROLLMENT_COLUMNS = 'id,name,platform,fingerprint,state,owner_user_id,node_id,expires_at,token_issued_at'
OBJECT_COLUMNS = ('sha256,kind,class,label,size,packed,wrapped_key,replicas_required,replicas_verified,'
                  'durable_at,pinned,revision')
TASK_COLUMNS = 'id,kind,sha256,params,lease_until'


def now() -> datetime:
    return datetime.now(timezone.utc)


def iso(moment: datetime) -> str:
    return moment.isoformat()


class Store:
    def __init__(self, client: Client):
        self.client = client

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
