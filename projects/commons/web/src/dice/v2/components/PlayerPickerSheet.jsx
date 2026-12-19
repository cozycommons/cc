import React, { useMemo, useState } from 'react';
import { Check, Search } from 'lucide-react';
import { BottomSheet, Empty, PlayerAvatar } from './Primitives.jsx';

const MAX_RESULTS = 80;

export default function PlayerPickerSheet({ open, onClose, title, profiles, selectedId = '', disabledIds = [], onSelect }) {
  const [query, setQuery] = useState('');
  const pickedIds = useMemo(() => new Set(disabledIds.filter(Boolean)), [disabledIds]);
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return profiles
      .filter((player) => String(player.display_name || '').toLowerCase().includes(needle))
      .slice(0, MAX_RESULTS);
  }, [profiles, query]);

  const close = () => {
    setQuery('');
    onClose();
  };

  return (
    <BottomSheet open={open} onClose={close} title={title}>
      <div className="dv-search" style={{ marginBottom: 16 }}>
        <Search size={20} />
        <input
          type="search"
          className="dv-input"
          placeholder="Search players"
          aria-label="Search players"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {matches.length === 0 ? (
        <Empty title="No one by that name" message="Check the spelling, or ask them to sign in to Dice once." />
      ) : (
        <div className="dv-list">
          {matches.map((player) => {
            const selected = player.user_id === selectedId;
            const picked = !selected && pickedIds.has(player.user_id);
            return (
              <button
                key={player.user_id}
                type="button"
                className="dv-row"
                disabled={picked}
                style={{ opacity: picked ? 0.45 : 1 }}
                onClick={() => { onSelect(player.user_id); close(); }}
              >
                <PlayerAvatar id={player.user_id} name={player.display_name} url={player.avatar_url} size={40} />
                <span className="dv-row-body dv-row-title dv-truncate">{player.display_name}</span>
                {selected && <Check size={20} />}
                {picked && <span className="dv-small">Already playing</span>}
              </button>
            );
          })}
        </div>
      )}
    </BottomSheet>
  );
}
