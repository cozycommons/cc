import React, {useEffect, useRef, useState} from 'react';
import {Button} from '@/components/ui/button';

export default function CoopDrawer({gameId, room, creating, onCreateRoom, onClose, closeRef}) {
  const [copiedUrl, setCopiedUrl] = useState('');
  const [copiedCode, setCopiedCode] = useState('');
  const copyTimerRef = useRef(null);
  const codeTimerRef = useRef(null);
  const joinUrl = room
    ? `${location.origin}/arcade?game=${encodeURIComponent(gameId)}&coop=${encodeURIComponent(room.room)}&role=guest`
    : '';

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    if (codeTimerRef.current) clearTimeout(codeTimerRef.current);
  }, []);

  function copyLink() {
    if (!joinUrl) return;
    navigator.clipboard?.writeText(joinUrl).catch(() => {});
    setCopiedUrl(joinUrl);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedUrl(''), 2000);
  }

  function copyCode() {
    if (!room?.room) return;
    navigator.clipboard?.writeText(room.room).catch(() => {});
    setCopiedCode(room.room);
    if (codeTimerRef.current) clearTimeout(codeTimerRef.current);
    codeTimerRef.current = setTimeout(() => setCopiedCode(''), 2000);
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
      <div className="arcade-coop-code">
        <span className="arcade-coop-code-label">Room code</span>
        <div className="arcade-coop-code-row">
          <code className="arcade-coop-code-value" data-testid="coop-room-code">{room.room}</code>
          <Button type="button" variant="outline" size="sm" onClick={copyCode}>
            {copiedCode === room.room ? 'Code copied' : 'Copy code'}
          </Button>
        </div>
        <span className="arcade-coop-code-hint">Read this code aloud or enter it in Join by room code.</span>
      </div>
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
