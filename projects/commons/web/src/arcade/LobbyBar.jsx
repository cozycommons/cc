import React from 'react';
import { Link } from 'react-router-dom';
import { ArcadeAccount } from './ArcadeSignIn.jsx';

export default function LobbyBar({ title, mark, children }) {
  return (
    <header className="halo-lobby-bar">
      <div className="halo-lobby-wrap halo-lobby-bar-inner">
        <div className="halo-lobby-brand">
          <Link to="/arcade" className="halo-btn">← All Games</Link>
          {mark}
          <span>{title}</span>
        </div>
        <div className="halo-lobby-actions">{children}<ArcadeAccount /></div>
      </div>
    </header>
  );
}
