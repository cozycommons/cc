import React from 'react';
import { credentialImage } from '../../credentialImages.js';
import { Link } from 'react-router-dom';
import { profilePath } from '../anonymous.js';
import { avatarIdentity, pipPositions } from '../playerIdentity.js';

export default function PlayerAvatar({ profile, size = 40, linkToProfile = true }) {
  const identity = avatarIdentity(profile);
  const image = credentialImage(profile?.avatar_url);
  const content = image ? (
    <img
      src={image}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      style={{
        width: size,
        height: size,
        borderRadius: '50%',
        objectFit: 'cover',
        border: '1px solid var(--border-subtle)',
        display: 'block',
      }}
    />
  ) : (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderRadius: '50%',
        display: 'block',
        background: `linear-gradient(145deg, hsl(${identity.hue} 72% 55%), hsl(${(identity.hue + 42) % 360} 68% 34%))`,
        border: '1px solid color-mix(in srgb, var(--border-subtle) 70%, transparent)',
      }}
    >
      <rect x="4.5" y="4.5" width="15" height="15" rx="4" fill="rgba(255,255,255,.18)" stroke="rgba(255,255,255,.5)" />
      {pipPositions[identity.pips].map(([cx, cy]) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.45" fill="white" />)}
      <circle cx="18.2" cy="18.2" r="4" fill="rgba(8,8,16,.86)" stroke="rgba(255,255,255,.72)" strokeWidth=".65" />
      <text x="18.2" y="20" textAnchor="middle" fill="white" fontSize="5.1" fontWeight="800" fontFamily="system-ui, sans-serif">{identity.initial}</text>
    </svg>
  );

  const to = profilePath(profile?.user_id);
  if (!linkToProfile || !to) return content;
  return (
    <Link to={to} title={profile.display_name}>
      {content}
    </Link>
  );
}
