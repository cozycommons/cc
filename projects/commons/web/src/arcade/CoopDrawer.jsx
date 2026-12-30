import React, {useState} from 'react';
import {Button} from '@/components/ui/button';

export default function CoopDrawer({gameId, room, creating, onCreateRoom, onClose, closeRef}) {
  const [copiedUrl, setCopiedUrl] = useState('');
  const joinUrl = room
    ? `${location.origin}/arcade?game=${encodeURIComponent(gameId)}&coop=${encodeURIComponent(room.room)}&role=guest`
    : '';

  function copyLink() {
    if (!joinUrl) return;
    navigator.clipboard?.writeText(joinUrl).catch(() => {});
    setCopiedUrl(joinUrl);
    setTimeout(() => setCopiedUrl(''), 2000);
  }

  return <aside id="arcade-coop-panel" className="arcade-drawer arcade-coop-drawer" aria-label="Co-op room">
    <div className="arcade-drawer-head">
      <h2>2P Co-op Room</h2>
      <button ref={closeRef} onClick={onClose}>Close</button>
    </div>
    <p className="arcade-note">
      Your room appears in Live Co-op Rooms. Any signed-in player can join, see and hear the game, and control Player 2.
      Only the game picture and sound are shared, never the rest of your browser. You connect directly, so your networks
      can see each other&apos;s internet address.
    </p>
    {!room ? <div className="arcade-coop-actions">
      <button type="button" className="arcade-save" onClick={onCreateRoom} disabled={creating}>
        {creating ? 'Opening room…' : 'Open Co-op Room'}
      </button>
    </div> : <div className="arcade-coop-active">
      <p><strong>Room code:</strong> <code>{room.room}</code></p>
      <label>Shareable Player-2 invite link
        <input type="text" readOnly value={joinUrl} onFocus={e => e.target.select()} />
      </label>
      <div className="arcade-coop-actions">
        <button type="button" className="arcade-save" onClick={copyLink}>{copiedUrl === joinUrl ? 'Link copied' : 'Copy invite link'}</button>
        <Button type="button" variant="outline" disabled={creating} focusableWhenDisabled onClick={onCreateRoom}
          aria-describedby="arcade-coop-renew-note" data-agent-confirm="Disconnects Player 2 and replaces the invite link">
          {creating ? 'Making a new link…' : 'New invite link'}
        </Button>
      </div>
      <p id="arcade-coop-renew-note" className="arcade-note">
        To play with someone else, make a new link. It replaces this one and disconnects the current Player 2.
      </p>
    </div>}
  </aside>;
}
