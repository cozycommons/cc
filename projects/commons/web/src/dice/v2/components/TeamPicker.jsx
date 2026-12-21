import React, { useState } from 'react';
import { diceV2Api, useDiceQuery } from '../client.js';
import { TeamPickerBoard } from './Board.jsx';
import PlayerPickerSheet from './PlayerPickerSheet.jsx';
import { ErrorBanner } from './Primitives.jsx';
import { pickedPlayers } from './teamSlots.js';

export default function TeamPicker({ slots, players, onChangePlayers, scores, onChangeScore }) {
  const [openSlot, setOpenSlot] = useState(null);
  const profilesQuery = useDiceQuery(
    'profiles',
    'picker-all',
    ({ signal }) => diceV2Api.searchProfiles('', 500, { signal }),
  );
  const profiles = profilesQuery.data || [];
  const openTeam = slots.find(({ index }) => index === openSlot)?.team;

  const fillSlot = (userId) => {
    const profile = profiles.find((candidate) => candidate.user_id === userId);
    onChangePlayers(players.map((player, index) => (index === openSlot ? profile : player)));
  };

  return (
    <>
      <ErrorBanner error={profilesQuery.error} title="Couldn’t load players" onRetry={profilesQuery.reload} />
      <TeamPickerBoard slots={slots} players={players} onPickSlot={setOpenSlot} scores={scores} onChangeScore={onChangeScore} />
      <PlayerPickerSheet
        open={openSlot !== null}
        onClose={() => setOpenSlot(null)}
        title={openTeam === 'clay' ? 'Add to the clay team' : 'Add to the blue team'}
        profiles={profiles}
        selectedId={openSlot === null ? '' : players[openSlot]?.user_id}
        disabledIds={pickedPlayers(slots, players).map((player) => player.user_id)}
        onSelect={fillSlot}
      />
    </>
  );
}
