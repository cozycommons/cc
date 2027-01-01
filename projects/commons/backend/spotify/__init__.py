"""Spotify listening tracker: a year-round, personal Wrapped.

Each user onboards with their own Spotify account (OAuth authorization
code flow against one shared Spotify app, whose client id/secret live in
the backend's env). The refresh token is Fernet-encrypted at rest; a
server-side poller pulls recently-played (tracks and podcast episodes)
into the account's own play log and snapshots top tracks/artists daily.
Reads are served over REST (/spotify) from that stored data — Spotify itself is only ever touched by the poller and the
OAuth handshake. One personal bearer token ("ccs_...") per account, and one account per
signed-in Commons user. There is deliberately no token-per-call MCP
server: agent tools belong on the OAuth /mcp server (docs/security.md).
"""
