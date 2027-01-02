"""Explicit hosted settings; local defaults remain loopback-only."""
import os
import re
from uuid import UUID
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Settings:
    hosted: bool = False
    domain: str = 'localhost'
    supabase_url: str = ''
    publishable_key: str = ''
    mcp_client_id: str = ''
    portal_client_id: str = ''
    caller_secret: str = ''
    edge_auth_secret: str = ''
    edge_apps_manifest: Path | None = None
    api_url: str = ''

    @classmethod
    def load(cls):
        mode = os.environ.get('APPS_MODE', 'local')
        configured_manifest = os.environ.get('APPS_EDGE_MANIFEST')
        default_manifest = Path('/app/edge_apps.json')
        manifest = None
        if configured_manifest:
            manifest = Path(configured_manifest)
        elif configured_manifest is None and (mode == 'hosted' or default_manifest.exists()):
            manifest = default_manifest
        if mode == 'local':
            return cls(edge_apps_manifest=manifest)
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
        portal_client_id = os.environ.get('APPS_PORTAL_OAUTH_CLIENT_ID', '')
        try:
            if portal_client_id and (str(UUID(portal_client_id)) != portal_client_id or portal_client_id == client_id):
                raise ValueError()
        except ValueError:
            raise ValueError('APPS_PORTAL_OAUTH_CLIENT_ID must identify the portal\'s own OAuth client') from None
        caller = os.environ.get('APPS_MANAGER_CALLER_SECRET', '')
        if not re.fullmatch(r'[A-Za-z0-9+/=_-]{32,256}', caller):
            raise ValueError('APPS_MANAGER_CALLER_SECRET must be a random secret of at least 32 characters')
        api_url = os.environ.get('APPS_API_URL', '').strip().rstrip('/') or f'https://api.{domain}'
        if not re.fullmatch(r'https://[a-z0-9-]+(?:\.[a-z0-9-]+)+|http://(?:127\.0\.0\.1|localhost)(?::\d{1,5})?', api_url):
            raise ValueError('APPS_API_URL must be an HTTPS origin (or loopback HTTP)')
        return cls(hosted=True, domain=domain, supabase_url=url, publishable_key=key,
                   mcp_client_id=client_id, portal_client_id=portal_client_id, caller_secret=caller,
                   edge_auth_secret=os.environ.get('APPS_EDGE_AUTH_SECRET', ''), edge_apps_manifest=manifest,
                   api_url=api_url)

    @property
    def portal(self):
        return 'apps.' + self.domain if self.hosted else 'admin.localhost'

    def url(self, host):
        return f'https://{host}' if self.hosted else f'http://{host}:8090'
