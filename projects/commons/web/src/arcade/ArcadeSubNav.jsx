import React from 'react';
import { Link } from 'react-router-dom';
import { Gamepad2, Users, Monitor } from 'lucide-react';

const TABS = [
  { id: 'all', to: '/arcade', label: 'All Games', Icon: Gamepad2 },
  { id: 'lobbies', to: '/arcade/lobbies', label: 'Multiplayer & PC', Icon: Users },
  { id: 'launcher', to: '/arcade/launcher', label: 'PC Launcher & Controls', Icon: Monitor },
];

export default function ArcadeSubNav({ active = 'all' }) {
  return (
    <nav className="portal-subnav" aria-label="Arcade sections">
      {TABS.map(({ id, to, label, Icon }) => (
        <Link
          key={id}
          to={to}
          className="portal-subnav-link"
          aria-current={active === id ? 'page' : undefined}
        >
          <Icon size={14} aria-hidden="true" />
          <span>{label}</span>
        </Link>
      ))}
    </nav>
  );
}
