import React from 'react';
import {ArcadeLink as Link} from './PackagePreview.jsx';
import { Gamepad2, Rocket, Save, UserRound } from 'lucide-react';

const TABS = [
  { id: 'all', to: '/arcade', label: 'Games', Icon: Gamepad2 },
  { id: 'profile', to: '/arcade/profile', label: 'Profile', Icon: UserRound },
  { id: 'saves', to: '/arcade/saves', label: 'Saves', Icon: Save },
  { id: 'launcher', to: '/arcade/launcher', label: 'Launcher', Icon: Rocket },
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
