import React from 'react';
import { Link } from 'react-router-dom';
import { Gamepad2, Rocket, Save, UserRound } from 'lucide-react';

const TABS = [
  { id: 'all', to: '/arcade', label: 'All Games', Icon: Gamepad2 },
  { id: 'profile', to: '/arcade/profile', label: 'Your Profile', Icon: UserRound },
  { id: 'saves', to: '/arcade/saves', label: 'Your Saves', Icon: Save },
  { id: 'launcher', to: '/arcade/launcher', label: 'Cozy Launcher', Icon: Rocket },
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
