"""Private, read-only NBA game data for edge research. See docs/nba-stats.md.

Separate from the fantasy `EspnClient`. Every request goes through the shared
read gateway; nothing in forecasts, lineups, autopilot, publish or the API reads
this store.
"""
