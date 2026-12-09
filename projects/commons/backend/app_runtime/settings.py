"""Explicit hosted settings; local defaults remain loopback-only."""
import os
import re
from pathlib import Path
from uuid import UUID
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    hosted: bool = False
    domain: str = 'localhost'
    prefix: str = 'cc-apps-local-'
    image: str = 'cc-apps-runtime:local'
    supabase_url: str = ''
    publishable_key: str = ''
    mcp_client_id: str = ''
    caller_secret: str = ''
    runtime: str = 'mock'
    edge_auth_secret: str = ''
    edge_manifest: Path | None = None

    @classmethod
    def load(cls):
        mode = os.environ.get('APPS_MODE', 'local')
        runtime = os.environ.get('APPS_RUNTIME', 'boat' if mode == 'hosted' else 'mock')
        if runtime not in {'boat', 'mock'} and not (mode == 'local' and runtime == 'docker'):
            raise ValueError('APPS_RUNTIME must be boat or mock (legacy Docker is local only)')
        configured_manifest = os.environ.get('APPS_EDGE_MANIFEST')
        default_manifest = Path('/app/edge_apps.json')
        edge_manifest = None
        if configured_manifest:
            edge_manifest = Path(configured_manifest)
        elif configured_manifest is None and (mode == "hosted" or default_manifest.exists()):
            edge_manifest = default_manifest
        caller = os.environ.get('APPS_MANAGER_CALLER_SECRET', '')
        if mode == 'local':
            return cls(runtime=runtime, edge_manifest=edge_manifest, caller_secret=caller)
        if mode != 'hosted':
            raise ValueError('APPS_MODE must be local or hosted')
        domain = os.environ.get('APPS_DOMAIN', '')
        if not re.fullmatch(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}', domain):
            raise ValueError('APPS_DOMAIN must be a DNS domain')
        url = os.environ.get('APPS_SUPABASE_URL', '')
        if not re.fullmatch(r'https://[a-z0-9-]+\.supabase\.co', url):
            raise ValueError('APPS_SUPABASE_URL must be an exact hosted Supabase origin')
        key = os.environ.get('APPS_SUPABASE_PUBLISHABLE_KEY', '')
        if not key.startswith('sb_publishable_'):
            raise ValueError('Use a Supabase publishable key, never a service-role key')
        client_id = os.environ.get('APPS_MCP_OAUTH_CLIENT_ID', '')
        try:
            if str(UUID(client_id)) != client_id:
                raise ValueError()
        except ValueError:
            raise ValueError('APPS_MCP_OAUTH_CLIENT_ID must identify the official Commons OAuth client') from None
        if not re.fullmatch(r'[A-Za-z0-9+/=_-]{32,256}', caller):
            raise ValueError('APPS_MANAGER_CALLER_SECRET must be a random secret of at least 32 characters')
        return cls(True, domain, 'cc-apps-hosted-', supabase_url=url, publishable_key=key,
                   mcp_client_id=client_id, caller_secret=caller, runtime=runtime,
                   edge_auth_secret=os.environ.get('APPS_EDGE_AUTH_SECRET', ''), edge_manifest=edge_manifest)

    @property
    def portal(self):
        return 'apps.' + self.domain if self.hosted else 'admin.localhost'

    def url(self, host):
        return f'https://{host}' if self.hosted else f'http://{host}:8090'
