import React, { useMemo, useState } from 'react';
import { Check, Search } from 'lucide-react';
import { BottomSheet, PlayerAvatar } from './Primitives.jsx';

export default function PlayerPickerSheet({
  open,
  onClose,
  title = 'Select player',
  profiles = [],
  selectedId = '',
  disabledIds = [],
  onSelect,
}) {
  const [query, setQuery] = useState('');
  const disabledSet = useMemo(() => new Set(disabledIds.filter(Boolean)), [disabledIds]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? profiles.filter((p) => String(p.display_name || '').toLowerCase().includes(q))
      : profiles;
    return list.slice(0, 80);
  }, [profiles, query]);

  const handlePick = (userId) => {
    onSelect(userId);
    setQuery('');
    onClose();
  };

  return (
    <BottomSheet open={open} onClose={onClose} title={title}>
      <div className="relative mb-3">
        <Search
          className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
          style={{ color: 'var(--dice-ink-muted)' }}
        />
        <input
          type="search"
          className="dice-v2-input"
          style={{ paddingLeft: 40 }}
          placeholder="Search players…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
      </div>

      {filtered.length === 0 ? (
        <p className="text-sm text-center py-6" style={{ color: 'var(--dice-ink-secondary)' }}>
          No matching players found.
        </p>
      ) : (
        <div className="space-y-1.5">
          {filtered.map((player) => {
            const isSelected = player.user_id === selectedId;
            const isDisabled = !isSelected && disabledSet.has(player.user_id);
            return (
              <button
                key={player.user_id}
                type="button"
                disabled={isDisabled}
                onClick={() => handlePick(player.user_id)}
                className="w-full flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl text-left transition-colors"
                style={{
                  minHeight: 48,
                  background: isSelected ? 'var(--dice-clay-soft)' : 'transparent',
                  opacity: isDisabled ? 0.4 : 1,
                }}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <PlayerAvatar name={player.display_name} url={player.avatar_url} size={34} />
                  <span className="font-semibold text-sm truncate">{player.display_name}</span>
                </span>
                {isSelected && <Check className="w-4 h-4 shrink-0" style={{ color: 'var(--dice-clay)' }} />}
                {isDisabled && (
                  <span className="dice-v2-label shrink-0">Picked</span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </BottomSheet>
  );
}
