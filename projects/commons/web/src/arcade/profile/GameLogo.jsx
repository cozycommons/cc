import React, {memo} from 'react';

// Crisp geometric game emblems (zero external assets, instant visual recognition).
export const GameLogo = memo(function GameLogo({game, size = 20, className = ''}) {
  const id = String(game || '').toLowerCase();
  const props = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    className: className ? `profile-game-logo ${className}` : 'profile-game-logo',
    'aria-hidden': 'true',
  };

  if (id === 'bo1-zm') {
    // Zombies chalk tally marks (IIII + diagonal slash)
    return <svg {...props}>
      <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#3a161b" stroke="#d9534f" strokeWidth="1.5" />
      <path d="M6 6.5v11M9.5 6.5v11M13 6.5v11M16.5 6.5v11" stroke="#ffe078" strokeWidth="1.9" strokeLinecap="round" />
      <path d="M4.8 15.8L19.2 8.2" stroke="#ff6b57" strokeWidth="2.1" strokeLinecap="round" />
    </svg>;
  }

  if (id === 'bo1') {
    // Black Ops tactical winged chevron & star
    return <svg {...props}>
      <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#2c1d10" stroke="#e08b2c" strokeWidth="1.5" />
      <path d="M12 5.5l1.6 3.2 3.5.5-2.5 2.4.6 3.5L12 13.4l-3.2 1.7.6-3.5-2.5-2.4 3.5-.5z" fill="#ffdd69" />
      <path d="M5.5 16.5L12 19l6.5-2.5" fill="none" stroke="#f09a36" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>;
  }

  if (id === 'mw2' || id === 'mw3') {
    // Modern Warfare III stencil bars
    return <svg {...props}>
      <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#132b1e" stroke="#4cc379" strokeWidth="1.5" />
      <path d="M6.5 6.5h2.4v11H6.5zm4.3 0h2.4v11h-2.4zm4.3 0h2.4v11h-2.4z" fill="#9df2b8" />
      <path d="M5.5 6.5h13M5.5 17.5h13" stroke="#ffdd69" strokeWidth="1.4" strokeLinecap="round" />
    </svg>;
  }

  if (id === 'halo-ce') {
    // Halo Forerunner ring + glowing core
    return <svg {...props}>
      <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#0d293d" stroke="#4bc4f5" strokeWidth="1.5" />
      <ellipse cx="12" cy="12.5" rx="7.2" ry="4.8" transform="rotate(-18 12 12.5)" fill="none" stroke="#85e4ff" strokeWidth="2.2" />
      <circle cx="15.5" cy="8" r="1.7" fill="#ffdd69" />
    </svg>;
  }

  if (id === 'openbf') {
    // Battlefront starfighter / galactic crest
    return <svg {...props}>
      <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#2c220f" stroke="#e0ad38" strokeWidth="1.5" />
      <circle cx="12" cy="12" r="6.5" fill="none" stroke="#ffdd69" strokeWidth="1.6" />
      <path d="M12 5.5v13M6.4 8.8l11.2 6.4M17.6 8.8L6.4 15.2" stroke="#ffdd69" strokeWidth="1.4" />
      <circle cx="12" cy="12" r="2.3" fill="#2c220f" stroke="#ffdd69" strokeWidth="1.4" />
    </svg>;
  }

  if (id === 'rstris' || id === 'sprint' || id === 'marathon' || id === 'battle') {
    // Tetris T-Tetromino emblem
    return <svg {...props}>
      <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#231642" stroke="#9e74f0" strokeWidth="1.5" />
      <rect x="9.6" y="5.5" width="4.8" height="4.8" rx="1" fill="#ffdd69" />
      <rect x="4.8" y="10.8" width="4.8" height="4.8" rx="1" fill="#82e8d4" />
      <rect x="9.6" y="10.8" width="4.8" height="4.8" rx="1" fill="#c799ff" />
      <rect x="14.4" y="10.8" width="4.8" height="4.8" rx="1" fill="#82e8d4" />
    </svg>;
  }

  if (id === 'pokemon' || id === 'trainer') {
    // Classic Pokeball Trainer emblem
    return <svg {...props}>
      <circle cx="12" cy="12" r="9.5" fill="#f2f7ff" stroke="#182b47" strokeWidth="1.6" />
      <path d="M2.6 12a9.4 9.4 0 0 1 18.8 0z" fill="#d94436" />
      <path d="M2.5 12h19" stroke="#182b47" strokeWidth="2.2" />
      <circle cx="12" cy="12" r="3.2" fill="#f2f7ff" stroke="#182b47" strokeWidth="1.8" />
    </svg>;
  }

  if (id === 'nds' || id.includes('nintendo ds') || id === 'ds') {
    // Nintendo DS dual-screen clamshell emblem
    return <svg {...props}>
      <rect x="3" y="2" width="18" height="20" rx="3" fill="#1e3154" stroke="#8aa8db" strokeWidth="1.5" />
      <rect x="6" y="4.5" width="12" height="5.5" rx="1" fill="#85e4ff" />
      <path d="M4.5 12h15" stroke="#8aa8db" strokeWidth="1.3" />
      <rect x="6" y="14" width="12" height="5.5" rx="1" fill="#ffdd69" />
    </svg>;
  }

  if (id === 'handheld' || id.includes('game boy') || id.includes('gba') || id.includes('gbc') || id === 'gb') {
    // Classic GBA/GB handheld cartridge
    return <svg {...props}>
      <rect x="3" y="2.5" width="18" height="19" rx="3" fill="#22355c" stroke="#8aa8db" strokeWidth="1.5" />
      <path d="M5.5 5.5h13" stroke="#8aa8db" strokeWidth="1.4" strokeLinecap="round" />
      <rect x="6" y="8" width="12" height="9.5" rx="1.5" fill="#ffdd69" />
      <path d="M8.5 11.5h7M8.5 14h4.5" stroke="#1d2f52" strokeWidth="1.5" strokeLinecap="round" />
    </svg>;
  }

  if (id === 'minecraft-beta' || id === 'minecraft') {
    // Voxel grass block cube
    return <svg {...props}>
      <rect x="2" y="2" width="20" height="20" rx="4" fill="#173822" stroke="#5ec96e" strokeWidth="1.5" />
      <rect x="5" y="11" width="14" height="8" fill="#855836" />
      <rect x="5" y="5" width="14" height="6" fill="#5ec96e" />
      <path d="M5 11h3v2H5zm5 0h4v3h-4zm6 0h3v2h-3z" fill="#4aa858" />
    </svg>;
  }

  if (id === 'restaurant-city') {
    // Chef hat / cafe emblem
    return <svg {...props}>
      <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#163554" stroke="#75c7f0" strokeWidth="1.5" />
      <path d="M7.5 13.5a3 3 0 1 1 1-5.8 3.6 3.6 0 0 1 7 0 3 3 0 1 1 1 5.8v3.5h-9z" fill="#fff" />
      <rect x="7.5" y="15.2" width="9" height="2" fill="#ffdd69" />
    </svg>;
  }

  // Fallback arcade star coin
  return <svg {...props}>
    <circle cx="12" cy="12" r="9.5" fill="#1c3559" stroke="#ffdd69" strokeWidth="1.5" />
    <path d="M12 6.8l1.6 3.4 3.7.5-2.7 2.6.6 3.7L12 15.2 8.8 17l.6-3.7-2.7-2.6 3.7-.5z" fill="#ffdd69" />
  </svg>;
});

export default GameLogo;
