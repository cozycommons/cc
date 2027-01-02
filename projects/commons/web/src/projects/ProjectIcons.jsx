import React from 'react';

function ProjectIcon({ children }) {
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <g fill="none" stroke="#302434" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round">{children}</g>
    </svg>
  );
}

export function ArcadeIcon() {
  return (
    <ProjectIcon>
      <path fill="#6e7b9e" d="M16 60V24l5-18h24l5 18v36z" />
      <path fill="#302434" d="M22 14h22l3 14H19z" />
      <path d="M27 20v4M38 20v4" stroke="#f0c477" />
      <path fill="#f0c477" d="M14 36h38v8H14z" />
      <path d="M24 36v-5" />
      <circle cx="24" cy="30" r="2.5" fill="#d9593f" />
      <path d="M38 40h1m5 0h1" stroke="#d9593f" strokeWidth="4" />
      <path d="M27 52h12" />
    </ProjectIcon>
  );
}

export function DiceIcon() {
  return (
    <ProjectIcon>
      <rect x="5" y="28" width="31" height="31" rx="6" fill="#d68b61" />
      <path d="M13 36h.1M28 36h.1M20.5 43.5h.1M13 51h.1M28 51h.1" stroke="#faf6ee" strokeWidth="5.5" />
      <rect x="31" y="9" width="26" height="26" rx="5" fill="#faf6ee" transform="rotate(14 44 22)" />
      <path d="M39 15l10 14" strokeWidth="5" strokeDasharray=".1 17" />
    </ProjectIcon>
  );
}

export function FantasyIcon() {
  return (
    <ProjectIcon>
      <circle cx="32" cy="35" r="24" fill="#e08a4c" />
      <path d="M32 11v48M8 35h48M15 18q14 17 0 34M49 18q-14 17 0 34" />
    </ProjectIcon>
  );
}

export function BikesIcon() {
  return (
    <ProjectIcon>
      <circle cx="15" cy="46" r="12" fill="#faf6ee" />
      <circle cx="49" cy="46" r="12" fill="#faf6ee" />
      <path d="M15 46l9-22h18l7 22M24 24l9 22h-18M33 46l10-18M20 22h9M42 24l-2-8h8" stroke="#302434" strokeWidth="6" />
      <path d="M15 46l9-22h18l7 22M24 24l9 22h-18M33 46l10-18" stroke="#4d8fc4" strokeWidth="2.5" />
    </ProjectIcon>
  );
}

export function VitalIcon() {
  return (
    <ProjectIcon>
      <path fill="#b8a68e" d="M8 60V16l14-10 14 6 20-4v52z" />
      <path fill="#d9593f" d="M17 20q8-5 10 3t-9 5z" />
      <path fill="#f0c477" d="M40 20q10-2 8 6t-10 2z" />
      <path fill="#69905a" d="M27 37q9-3 9 4t-10 4z" />
      <path fill="#4d8fc4" d="M43 43q8-1 6 6t-9 2z" />
      <path fill="#b978a8" d="M14 46q7-2 6 4t-7 3z" />
    </ProjectIcon>
  );
}

export function TripsIcon() {
  return (
    <ProjectIcon>
      <path d="M23 20v-9h18v9" />
      <rect x="6" y="20" width="52" height="39" rx="6" fill="#b76845" />
      <path d="M17 20v39M47 20v39" stroke="#f0c477" strokeWidth="5" />
      <path fill="#faf6ee" d="M26 32h13v14H26z" />
    </ProjectIcon>
  );
}

export function CrowdsetIcon() {
  return (
    <ProjectIcon>
      <path fill="#6e5a8c" d="M24 34h16l-4 26h-8z" />
      <circle cx="32" cy="20" r="15" fill="#d6c5a7" />
      <path d="M18 24h28M22 12l20 14M42 12L22 26M32 5v29" strokeWidth="1.8" />
      <path d="M32 42v4" stroke="#f0c477" />
    </ProjectIcon>
  );
}

export function ChefsIcon() {
  return (
    <ProjectIcon>
      <path fill="#69755a" d="M9 30h40v22q0 8-8 8H17q-8 0-8-8z" />
      <path d="M49 37h11" strokeWidth="6" />
      <path d="M6 30h46" />
      <path d="M20 22q-5-5 0-9t0-9M34 22q-5-5 0-9t0-9" stroke="#8a765e" />
    </ProjectIcon>
  );
}

export function FloorPlannerIcon() {
  return (
    <ProjectIcon>
      <path fill="#dbe7ea" d="M6 8h52v51H6z" />
      <path d="M6 34h18m10 0h24M34 8v14M34 34v25" />
      <path d="M24 34q0-10 10-12" stroke="#4d8fc4" strokeWidth="2" />
      <path fill="#d68b61" d="M41 42h11v10H41z" />
    </ProjectIcon>
  );
}

export function FridgeIcon() {
  return (
    <ProjectIcon>
      <rect x="13" y="4" width="38" height="53" rx="7" fill="#a9c7c4" />
      <path d="M13 24h38M20 12v6M20 31v10" />
      <path d="M19 57v3m26-3v3" strokeWidth="5" />
      <path fill="#f0c477" d="M34 32h9v9h-9z" strokeWidth="2" />
    </ProjectIcon>
  );
}

export function SmartHomeIcon() {
  return (
    <ProjectIcon>
      <path fill="#efe4cf" d="M10 30L32 10l22 20v26H10z" />
      <path fill="#69755a" d="M6 31L32 8l26 23-4 4-22-20-22 20z" />
      <rect x="24" y="34" width="16" height="22" rx="2" fill="#d68b61" />
      <circle cx="36" cy="45" r="1.5" fill="#faf6ee" stroke="none" />
      <rect x="14" y="34" width="6" height="8" rx="1" fill="#f0c477" />
      <rect x="44" y="34" width="6" height="8" rx="1" fill="#a9c7c4" />
    </ProjectIcon>
  );
}

export function SproutIcon() {
  return (
    <ProjectIcon>
      <path fill="#b76845" d="M15 40h34l-5 20H20z" />
      <path d="M32 40V22" />
      <path fill="#8fae6b" d="M32 24Q12 26 11 9q19-2 21 15z" />
      <path fill="#b5c97f" d="M32 29q1-16 21-15-1 17-21 15z" />
    </ProjectIcon>
  );
}

export function WorkoutIcon() {
  return (
    <ProjectIcon>
      <path d="M18 32h28" strokeWidth="4" />
      <rect x="11" y="20" width="7" height="24" rx="2" fill="#d68b61" />
      <rect x="46" y="20" width="7" height="24" rx="2" fill="#d68b61" />
      <rect x="5" y="24" width="6" height="16" rx="2" fill="#f0c477" />
      <rect x="53" y="24" width="6" height="16" rx="2" fill="#f0c477" />
    </ProjectIcon>
  );
}

export function PingIcon() {
  return (
    <ProjectIcon>
      <circle cx="32" cy="32" r="21" fill="#e7dfd3" />
      <circle cx="32" cy="32" r="12" fill="#8fae6b" />
      <circle cx="32" cy="32" r="5" fill="#302434" />
    </ProjectIcon>
  );
}

export function CanvasIcon() {
  return (
    <ProjectIcon>
      <rect x="7" y="12" width="22" height="28" rx="4" fill="#faf6ee" />
      <rect x="35" y="24" width="22" height="28" rx="4" fill="#f0c477" />
      <path d="M29 26h10v-2" />
      <circle cx="18" cy="22" r="3" fill="#d9593f" />
    </ProjectIcon>
  );
}

export function ColorfulIcon() {
  return (
    <ProjectIcon>
      <path fill="#e7dfd3" d="M22 14h14l4 6H18z" />
      <rect x="7" y="20" width="50" height="35" rx="7" fill="#faf6ee" />
      <rect x="13" y="26" width="8" height="6" rx="1.5" fill="#d9593f" stroke="none" />
      <rect x="13" y="34" width="8" height="6" rx="1.5" fill="#f0c477" stroke="none" />
      <rect x="13" y="42" width="8" height="6" rx="1.5" fill="#69905a" stroke="none" />
      <circle cx="38" cy="37.5" r="11" fill="#4d8fc4" />
      <circle cx="38" cy="37.5" r="5" fill="#302434" />
      <circle cx="49" cy="26" r="2" fill="#d9593f" stroke="none" />
    </ProjectIcon>
  );
}

export function SprintIcon() {
  return (
    <ProjectIcon>
      <path fill="#d9593f" d="M6 56L24 12h16l18 44z" />
      <path d="M20 56l8-44M44 56l-8-44" stroke="#faf6ee" />
      <path d="M12 42h40" stroke="#faf6ee" strokeWidth="5" />
      <path d="M6 56L24 12h16l18 44z" />
    </ProjectIcon>
  );
}

export function MoveIcon() {
  return (
    <ProjectIcon>
      <circle cx="32" cy="32" r="24" fill="#e7dfd3" />
      <circle cx="37" cy="18" r="5" fill="#d68b61" />
      <path d="M22 29l11-4 7 6 8-2" stroke="#302434" strokeWidth="3.5" />
      <path d="M33 25l-4 13 11 5-3 10M29 38l-10 6-5-3" stroke="#302434" strokeWidth="3.5" />
      <path d="M15 51q17-7 34 0" stroke="#69905a" strokeWidth="3.5" />
    </ProjectIcon>
  );
}
