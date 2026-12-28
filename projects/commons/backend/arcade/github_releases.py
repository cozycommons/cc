"""Fetch verified Arcade package archives on demand from GitHub Releases.

Only repositories listed in ``ARCADE_GITHUB_REPOS`` (default:
``cozycommons/arcade-games``) are allowed, and asset downloads follow at most
one HTTPS redirect to ``*.githubusercontent.com`` without forwarding the GitHub
API token. Callers still verify the archive's exact SHA-256 and unpack layout.
"""
from __future__ import annotations

from dataclasses import dataclass
import os
import re
from urllib.parse import quote, urlsplit

import httpx

DEFAULT_REPOS = "cozycommons/arcade-games"
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
TAG_RE = re.compile(r"^[A-Za-z0-9._/@+-]{1,128}$")
ASSET_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,200}$")
API_BASE = "https://api.github.com"
API_HEADERS = {
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "cozy-commons-arcade/1",
}
TIMEOUT = httpx.Timeout(connect=10.0, read=60.0, write=10.0, pool=10.0)


class MissingAssetError(LookupError):
    """The referenced GitHub Release or asset no longer exists."""


@dataclass(frozen=True)
class ReleaseAsset:
    repo: str
    tag: str
    asset_id: int
    asset_name: str
    size: int
    prerelease: bool = False


def allowed_repos() -> frozenset[str]:
    raw = os.environ.get("ARCADE_GITHUB_REPOS", DEFAULT_REPOS)
    repos = set()
    for item in raw.split(","):
        cleaned = item.strip()
        if cleaned and REPO_RE.fullmatch(cleaned):
            repos.add(cleaned)
    return frozenset(repos)


def github_token() -> str:
    return (os.environ.get("ARCADE_GITHUB_TOKEN") or os.environ.get("GITHUB_TOKEN") or "").strip()


def validate_repo(repo: str) -> str:
    cleaned = (repo or "").strip()
    if not REPO_RE.fullmatch(cleaned):
        raise ValueError("Invalid GitHub repository name")
    allowed = allowed_repos()
    if cleaned not in allowed:
        raise ValueError(f"GitHub repository {cleaned!r} is not in ARCADE_GITHUB_REPOS")
    return cleaned


def validate_tag(tag: str) -> str:
    cleaned = (tag or "").strip()
    if not TAG_RE.fullmatch(cleaned) or ".." in cleaned or cleaned.startswith("/"):
        raise ValueError("Invalid GitHub release tag")
    return cleaned


def _auth_headers(accept: str) -> dict[str, str]:
    headers = {**API_HEADERS, "Accept": accept}
    token = github_token()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def _make_client() -> httpx.Client:
    return httpx.Client(timeout=TIMEOUT, follow_redirects=False)


ALLOWED_CDN_HOSTS = frozenset({
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github.com",
})


def _is_github_cdn_url(url: str) -> bool:
    parsed = urlsplit(url)
    host = (parsed.hostname or "").lower()
    return parsed.scheme == "https" and host in ALLOWED_CDN_HOSTS


def resolve_release_asset(
    repo: str,
    *,
    tag: str,
    asset_name: str | None = None,
    max_bytes: int,
) -> ReleaseAsset:
    """Resolve a release tag (+ optional asset name) to a concrete GitHub asset id."""
    repo = validate_repo(repo)
    tag = validate_tag(tag)
    if asset_name is not None:
        asset_name = asset_name.strip()
        if not ASSET_NAME_RE.fullmatch(asset_name):
            raise ValueError("Invalid GitHub release asset name")

    path = f"/repos/{repo}/releases/latest" if tag == "latest" else f"/repos/{repo}/releases/tags/{quote(tag, safe='')}"
    with _make_client() as client:
        resp = client.get(API_BASE + path, headers=_auth_headers("application/vnd.github+json"))
    if resp.status_code in (401, 403):
        hint = " Set ARCADE_GITHUB_TOKEN with Contents:Read access." if not github_token() else ""
        raise ValueError(f"GitHub rejected release lookup ({resp.status_code}).{hint}")
    if resp.status_code == 404:
        hint = " (Set ARCADE_GITHUB_TOKEN for private repos.)" if not github_token() else ""
        raise MissingAssetError(f"GitHub release {repo}@{tag} was not found.{hint}")
    resp.raise_for_status()

    payload = resp.json()
    if not isinstance(payload.get("prerelease"), bool) or payload.get("draft"):
        raise ValueError("Expected a published GitHub release with prerelease metadata")
    resolved_tag = str(payload.get("tag_name") or tag)
    assets = payload.get("assets") or []
    matches = []
    for asset in assets:
        name = str(asset.get("name") or "")
        if asset_name is not None:
            if name == asset_name:
                matches.append(asset)
        elif name.endswith(".tar.gz"):
            matches.append(asset)

    if not matches:
        wanted = asset_name or "*.tar.gz"
        raise MissingAssetError(f"No release asset matching {wanted!r} in {repo}@{resolved_tag}")
    if len(matches) > 1:
        names = ", ".join(str(a.get("name")) for a in matches[:5])
        raise ValueError(f"Multiple .tar.gz assets in {repo}@{resolved_tag} ({names}); pass asset_name explicitly")

    chosen = matches[0]
    asset_id = chosen.get("id")
    size = chosen.get("size")
    chosen_name = str(chosen.get("name") or "")
    if not isinstance(asset_id, int) or asset_id <= 0:
        raise ValueError("GitHub release asset is missing a valid numeric id")
    if not isinstance(size, int) or size <= 0:
        raise ValueError("GitHub release asset has invalid size")
    if size > max_bytes:
        raise ValueError(f"GitHub release asset exceeds {max_bytes // (1024 * 1024)} MB limit")
    if not ASSET_NAME_RE.fullmatch(chosen_name):
        raise ValueError("GitHub release asset name contains unsupported characters")
    return ReleaseAsset(repo=repo, tag=resolved_tag, asset_id=asset_id, asset_name=chosen_name,
                        size=size, prerelease=payload["prerelease"])


def download_release_asset(
    repo: str,
    asset_id: int,
    *,
    expected_size: int | None = None,
    max_bytes: int,
) -> bytes:
    """Download a GitHub release asset by id with strict redirect and size bounds."""
    repo = validate_repo(repo)
    if not isinstance(asset_id, int) or isinstance(asset_id, bool) or asset_id <= 0:
        raise ValueError("Invalid GitHub asset id")

    api_url = f"{API_BASE}/repos/{repo}/releases/assets/{asset_id}"
    with _make_client() as client:
        with client.stream("GET", api_url, headers=_auth_headers("application/octet-stream")) as resp:
            if resp.status_code in (404, 410):
                raise MissingAssetError(f"GitHub release asset {repo}#{asset_id} not found")
            if resp.status_code in (401, 403):
                hint = " Set ARCADE_GITHUB_TOKEN with Contents:Read access." if not github_token() else ""
                raise ValueError(f"GitHub rejected asset download ({resp.status_code}).{hint}")
            if resp.status_code in (301, 302, 303, 307, 308):
                location = resp.headers.get("location") or ""
                if not _is_github_cdn_url(location):
                    raise ValueError("Refusing non-GitHub redirect during release asset download")
                redirect_url = location
            elif resp.status_code == 200:
                return _read_bounded(resp, expected_size=expected_size, max_bytes=max_bytes)
            else:
                resp.raise_for_status()
                raise AssertionError("unreachable")

        # Never forward the GitHub API Authorization header to the signed CDN URL.
        with client.stream("GET", redirect_url, headers=API_HEADERS) as cdn_resp:
            if cdn_resp.status_code in (404, 410):
                raise MissingAssetError(f"GitHub release asset {repo}#{asset_id} not found on CDN")
            cdn_resp.raise_for_status()
            return _read_bounded(cdn_resp, expected_size=expected_size, max_bytes=max_bytes)


def _read_bounded(response: httpx.Response, *, expected_size: int | None, max_bytes: int) -> bytes:
    body = bytearray()
    for chunk in response.iter_bytes(chunk_size=256 * 1024):
        body.extend(chunk)
        if len(body) > max_bytes:
            raise ValueError("GitHub release asset exceeds size limit")
    if expected_size is not None and len(body) != expected_size:
        raise ValueError("GitHub release asset size mismatch")
    return bytes(body)
