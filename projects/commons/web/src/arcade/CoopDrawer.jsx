import React, {useState} from 'react';

export default function CoopDrawer({gameId, room, creating, onCreateRoom, onClose, closeRef}) {
  const [copied, setCopied] = useState(false);
  const joinUrl = room
    ? `${location.origin}/arcade?game=${encodeURIComponent(gameId)}&coop=${encodeURIComponent(room.room)}&role=guest`
    : '';

  function copyLink() {
    if (!joinUrl) return;
    navigator.clipboard?.writeText(joinUrl).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return <aside id="arcade-coop-panel" className="arcade-drawer arcade-coop-drawer" aria-label="Co-op room">
    <div className="arcade-drawer-head">
      <h2>2P Co-op Room</h2>
      <button ref={closeRef} onClick={onClose}>Close</button>
    </div>
    <p className="arcade-note">
      Stream this game&apos;s stage over WebRTC to a friend&apos;s browser and relay their keyboard as Player 2—no SWF mods required.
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
        <button type="button" className="arcade-save" onClick={copyLink}>{copied ? 'Link copied' : 'Copy invite link'}</button>
      </div>
    </div>}
  </aside>;
}
