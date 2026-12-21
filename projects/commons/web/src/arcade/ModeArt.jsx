import React, {useEffect, useState} from 'react';

function Sprint() {
  return <>
    <path fill="#174f5a" d="M3 13h21v3H3zm3 7h17v3H6zm-3 8h22v3H3zm45-11h12v3H48zm0 11h9v2h-9z"/>
    <path fill="#77ebd6" d="M10 14h10v2H10zm-2 7h9v2H8zm3 8h10v2H11zm42-10h5v1h-5z"/>
    <path fill="#102b40" d="M29 4h13v2h2v6h3v3h4v4h3v12h-3v4h-4v3H28v-3h-5v-4h-3V19h3v-4h5v-3h4v-2h-3z"/>
    <path fill="#ff9869" d="M31 6h11v4h-4v4h7v3h4v4h3v8h-3v4h-4v3H29v-3h-4v-4h-3v-8h3v-4h4v-3h6v-4h-4z"/>
    <path fill="#ffef9d" d="M31 6h11v2H31zm-2 8h16v3h4v4h3v4h-4v-4h-4v-3H30v3h-4v6h-4v-6h3v-4h4z"/>
    <path fill="#163c51" d="M31 18h12v3h4v8h-4v3H31v-3h-4v-8h4z"/>
    <path fill="#77ebd6" d="M36 19h2v2h-2zm-7 6h2v2h-2zm14 0h2v2h-2zm-7 4h2v2h-2z"/>
    <path fill="#ffef9d" d="M41 21h2v2h-2v2h-2v2h-4v-3h4v-1h2zM53 6h2v2h2v2h-2v2h-2v-2h-2V8h2z"/>
  </>;
}

const STACK_COLORS = {
  orange: ['#ff9860', '#ffcd8b', '#bd4e51'],
  pink: ['#ee82bc', '#ffb8d7', '#9b3f76'],
  gold: ['#ffcf69', '#fff2a5', '#c97d46'],
};

function StackRow({y, start, tiles}) {
  return tiles.map((tile, i) => {
    const [face, light, shade] = STACK_COLORS[tile];
    return <g key={i} transform={`translate(${start + i * 7} ${y})`}>
      <path fill={face} d="M0 0h6v6H0z"/>
      <path fill={light} d="M0 0h6v1H1v4H0z"/>
      <path fill={shade} d="M5 1h1v5H1V5h4z"/>
    </g>;
  });
}

function Marathon() {
  return <>
    <path fill="#663049" d="M4 10h18v1H4zm38 0h18v1H42zM4 17h15v1H4zm39 0h17v1H43zM4 24h8v1H4zm45 0h11v1H49z"/>
    <path fill="#4e2846" d="M27 14h10v7h7v7h7v7h5v3H8v-3h5v-7h7v-7h7z"/>
    <StackRow y={29} start={14} tiles={['orange', 'orange', 'pink', 'pink', 'gold']} />
    <StackRow y={22} start={21} tiles={['orange', 'pink', 'gold']} />
    <StackRow y={15} start={28} tiles={['gold']} />
    <path fill="#4e2846" d="M29 3h13v2h3v5h-3v2h-9v3h-4z"/>
    <path fill="#fff2a5" d="M30 4h2v11h-2z"/>
    <path fill="#85efd1" d="M32 4h10v2h2v3h-2v2H32z"/>
    <path fill="#e1ffda" d="M34 5h2v2h-2zm4 0h2v2h-2zm-2 2h2v2h-2zm4 0h2v2h-2zm-6 2h2v1h-2zm4 0h2v1h-2z"/>
    <path fill="#ffcf69" d="M13 12h2v2h-2zm36 8h2v2h-2zm5-8h2v2h-2zM6 29h2v2H6z"/>
  </>;
}

function Battle() {
  return <>
    <path fill="#56348a" d="M3 16h9v2H3zm1 14h13v2H4zm49-17h8v2h-8zm-4 16h12v2H49z"/>
    <path fill="#271944" d="M9 11h13v3h5v5h3v9h-5v5H11v-3H6V16h3zM42 11h13v5h3v14h-5v3H39v-5h-5v-9h3v-5h5z"/>
    <path fill="#4dc6c2" d="M10 13h11v3h4v5h3v6h-5v4H12v-3H8V17h2z"/>
    <path fill="#a3ffe0" d="M10 13h11v3H12v3H8v-2h2zm2 5h11v2H12z"/>
    <path fill="#ff806f" d="M43 13h11v4h2v11h-4v3H41v-4h-5v-6h3v-5h4z"/>
    <path fill="#ffc197" d="M43 13h11v4h2v2h-4v-3h-9zm-2 5h11v2H41z"/>
    <path fill="#271944" d="M15 20h10v6H15zm24 0h10v6H39z"/>
    <path fill="#a3ffe0" d="M20 21h3v3h-3z"/><path fill="#ffc197" d="M41 21h3v3h-3z"/>
    <path fill="#ff9c60" d="M30 9h7v3h-1v3h-1v3h4v3h-2v3h-2v3h-2v3h-2v3h-6v-3h1v-3h1v-4h-3v-3h1v-3h2v-3h2v-3h1z"/>
    <path fill="#fff3a5" d="M31 10h4v2h-1v3h-1v3h-1v2h5v1h-2v3h-2v3h-2v3h-2v1h-2v-1h1v-3h1v-3h1v-3h-4v-2h1v-3h2v-3h2z"/>
    <path fill="#ffc197" d="M15 6h2v2h2v2h-2v2h-2v-2h-2V8h2zm34 28h2v2h-2z"/>
    <path fill="#a3ffe0" d="M47 6h2v2h2v2h-2v2h-2v-2h-2V8h2zM13 34h2v2h-2z"/>
  </>;
}

function Practice() {
  return <>
    <path fill="#202b43" d="M17 4h30v32H17z"/>
    <path fill="#52638c" d="M20 7h24v26H20z"/>
    <path fill="#242e48" d="M22 9h20v22H22z"/>
    <path fill="#7858a5" d="M22 27h12v4H22zm0-4h4v4h-4zm12 4h8v4h-8z"/>
    <path fill="#75e8c8" d="M26 23h8v4h-8zm4-4h8v4h-8z"/>
    <path fill="#a3ffe0" d="M26 23h8v1h-8zm4-4h8v1h-8z"/>
    <path fill="#ffd777" d="M31 10h2v2h2v2h-2v2h-2v-2h-2v-2h2zM11 11h2v4h-2zm40 13h4v2h-4z"/>
  </>;
}

function FlashShooter() {
  return <>
    <path fill="#102b40" d="M24 6h16v3h4v4h3v14h-3v4h-4v3H24v-3h-4v-4h-3V13h3V9h4z"/>
    <path fill="#2d4c68" d="M25 8h14v3h4v3h2v12h-2v3h-4v3H25v-3h-4v-3h-2V14h2v-3h4z"/>
    <path fill="#ff806f" d="M31 4h2v10h-2zm0 22h2v10h-2zM12 19h10v2H12zm30 0h10v2H42z"/>
    <path fill="#ffd777" d="M29 17h6v6h-6z"/>
    <path fill="#fff3a5" d="M31 19h2v2h-2z"/>
  </>;
}

function CoopArena() {
  return <>
    <path fill="#102b40" d="M9 12h16v18H9zm30 0h16v18H39z"/>
    <path fill="#4dc6c2" d="M11 14h12v14H11z"/>
    <path fill="#ff9869" d="M41 14h12v14H41z"/>
    <path fill="#fff3a5" d="M14 17h3v3h-3zm4 0h3v3h-3zm26 0h3v3h-3zm4 0h3v3h-3z"/>
    <path fill="#75e8c8" d="M26 18h12v2H26zm0 4h12v2H26z"/>
  </>;
}

function WasmCore() {
  return <>
    <path fill="#102b40" d="M10 8h44v24H10z"/>
    <path fill="#1b3048" d="M12 10h40v20H12z"/>
    <path fill="#75e8c8" d="M16 14h3v12h-3z"/>
    <path fill="#ff9869" d="M45 14h3v12h-3z"/>
    <path fill="#ffd777" d="M30 18h4v4h-4z"/>
    <path fill="#334d66" d="M31 11h2v3h-2zm0 15h2v3h-2z"/>
  </>;
}

function HaloRing() {
  return <>
    {/* Deep space stars */}
    <path fill="#132c47" d="M0 24h64v16H0z"/>
    <path fill="#1b4363" d="M24 27h40v13H24z"/>
    <path fill="#cfefff" d="M6 5h1v1H6zm14 3h1v1h-1zm33 4h1v1h-1zm8 2h1v1h-1zM9 17h1v1H9zm48 5h1v1h-1zM4 28h1v1H4z"/>
    <path fill="#ffd98a" d="M21 11h1v1h-1zm41 6h1v1h-1z"/>
    {/* Crescent moon */}
    <path fill="#1c3d5e" d="M10 8h6v6h-6z"/>
    <path fill="#8ad8ff" d="M14 8h2v6h-2zm-1-1h2v1h-2zm0 7h2v1h-2z"/>
    {/* Planetary horizon & sun flare */}
    <path fill="#0a1626" d="M0 32h64v8H0z"/>
    <path fill="#4be3ff" d="M0 31h64v1H0z"/>
    <path fill="#ffbf66" d="M46 29h8v3h-8zm2-1h4v1h-4z"/>
    <path fill="#fff4cc" d="M49 30h2v2h-2z"/>
    {/* Back inner Halo ring (terrain + oceans) */}
    <path fill="#143752" d="M26 7h14v2h5v2h3v3h2v4h-3v-3h-3v-2h-5v-2H27v2h-5v2h-3v3h-3v-4h2v-3h3V9h5z"/>
    <path fill="#2d7a94" d="M27 8h12v2h5v2h2v2h-3v-1h-4v-2H27v2h-4v1h-3v-2h2v-2h5z"/>
    <path fill="#5fc8a5" d="M30 8h5v2h-5zm9 2h4v1h-4zM23 11h3v1h-3z"/>
    {/* Front outer Forerunner metallic hull */}
    <path fill="#0b1d30" d="M16 17h3v4h3v2h5v2h12v-2h5v-2h3v-4h3v5h-2v3h-4v2h-5v2H27v-2h-5v-2h-4v-3h-2z"/>
    <path fill="#5d88a8" d="M17 18h2v3h3v2h5v2h12v-2h5v-2h3v-3h2v4h-2v2h-4v2h-4v2H27v-2h-4v-2h-4v-2h-2z"/>
    <path fill="#8ff4ff" d="M22 23h5v1h-5zm6 2h10v1H28zm11-2h5v1h-5z"/>
    <path fill="#d8fbff" d="M31 25h4v1h-4z"/>
  </>;
}

function StormtrooperFront() {
  return <>
    {/* Calm space sky & desert horizon */}
    <path fill="#142642" d="M0 21h64v11H0z"/>
    <path fill="#223554" d="M0 26h64v6H0z"/>
    {/* Sparse crisp stars */}
    <path fill="#cfefff" d="M5 4h1v1H5zm22 3h1v1h-1zm31-2h1v1h-1zm3 11h1v1h-1zM4 17h1v1H4z"/>
    <path fill="#ffd98a" d="M18 5h1v1h-1zm38 3h1v1h-1z"/>
    {/* Star Destroyer silhouette upper-left */}
    <path fill="#1f314d" d="M2 10h12v1h6v1h5v1h-5v1h-8v1H4v-1H2z"/>
    <path fill="#6d85a6" d="M3 10h11v1h6v1h4v1H12v-1H3z"/>
    <path fill="#bdd0e6" d="M5 10h8v1H5zm5 1h7v1h-7z"/>
    <path fill="#3c5273" d="M5 8h5v2H5z"/>
    <path fill="#9fb6d1" d="M5 7h1v1H5zm4 0h1v1H9zM6 8h3v1H6z"/>
    <path fill="#5de4ff" d="M1 11h1v2H1z"/>
    {/* Twin suns low on left horizon */}
    <path fill="#ff8f3d" d="M6 28h7v3H6zm1-1h5v1H7z"/>
    <path fill="#ffd269" d="M7 28h5v3H7zm1-1h3v1H8z"/>
    <path fill="#fff1b8" d="M8 29h3v2H8zm7 0h3v2h-3z"/>
    {/* Clean horizon & ground */}
    <path fill="#101828" d="M0 32h64v8H0z"/>
    <path fill="#e3a054" d="M0 31h64v1H0z"/>
    {/* Shoulders, black neck & top of chest armor */}
    <path fill="#09101d" d="M23 36h4v-2h5v-4h20v4h5v2h4v4H23z"/>
    <path fill="#e6eef7" d="M24 37h8v3h-8zm2-2h7v2h-7zm26 2h8v3h-8zm-1-2h7v2h-7zm-15 1h12v4H36z"/>
    <path fill="#ffffff" d="M26 35h6v2h-6zm-2 2h5v2h-5zm12-1h7v2h-7z"/>
    <path fill="#9fb4cc" d="M54 35h4v5h-4zm2 2h4v3h-4zm-11-1h3v4h-3z"/>
    {/* Stormtrooper helmet silhouette */}
    <path fill="#09101d" d="M36 4h12v1h3v1h2v2h1v2h1v4h1v2h1v8h-1v4h-2v2h-2v1H32v-1h-2v-2h-2v-4h-1v-8h1v-2h1v-4h1V8h1V6h2V5h3z"/>
    {/* Glossy white dome */}
    <path fill="#e6eef7" d="M36 5h12v1h3v1h1v2h1v4H31V9h1V7h1V6h3z"/>
    <path fill="#ffffff" d="M36 5h9v1h-9zm-3 1h9v1h-9zm-1 1h7v2h-7zm-1 2h4v4h-4z"/>
    <path fill="#9fb4cc" d="M48 6h3v1h-3zm2 1h2v2h-2zm1 2h2v4h-2z"/>
    <path fill="#6d839e" d="M52 9h1v4h-1z"/>
    {/* Brow band & ear caps */}
    <path fill="#0b1220" d="M30 13h24v1H30zm8 1h8v1h-8z"/>
    <path fill="#334155" d="M32 13h6v1h-6z"/>
    <path fill="#8aa1ba" d="M28 17h2v7h-2zm26 0h2v7h-2z"/>
    <path fill="#0b1220" d="M28 19h1v2h-1zm27 0h1v2h-1z"/>
    {/* Faceplate & flared cheeks */}
    <path fill="#e6eef7" d="M30 14h24v7h1v7h-2v2H31v-2h-2v-7h1z"/>
    <path fill="#ffffff" d="M30 14h3v14h-3zm9 1h6v6h-6zm-10 6h3v7h-3z"/>
    <path fill="#9fb4cc" d="M51 14h3v14h-3zm2 7h2v7h-2zm-4 7h4v2h-4z"/>
    <path fill="#6d839e" d="M53 17h1v11h-1z"/>
    {/* Eye lenses, cheek traps, blue stripes & frown vocoder */}
    <path fill="#0b1220" d="M31 15h8v2h-1v1h-6v-1h-1zm14 0h8v2h-1v1h-6v-1h-1z"/>
    <path fill="#2d3e56" d="M32 15h3v1h-3zm14 0h3v1h-3z"/>
    <path fill="#627894" d="M30 19h4v2h-4zm20 0h4v2h-4z"/>
    <path fill="#3b82f6" d="M30 23h2v1h-2zm0 2h2v1h-2zm22-2h2v1h-2zm0 2h2v1h-2z"/>
    <path fill="#0b1220" d="M38 22h8v1h2v1h1v2h-3v-1h-1v-1h-6v1h-1v1h-3v-2h1v-1h2z"/>
    <path fill="#475569" d="M39 22h1v1h-1zm2 0h2v1h-2zm3 0h1v1h-1z"/>
    {/* Chin vocoder & aerators */}
    <path fill="#0b1220" d="M39 27h6v3h-6z"/>
    <path fill="#334155" d="M40 27h1v2h-1zm3 0h1v2h-1z"/>
    <path fill="#1e293b" d="M33 27h3v3h-3zm15 0h3v3h-3z"/>
    <path fill="#8aa1ba" d="M34 28h1v1h-1zm16 0h1v1h-1z"/>
  </>;
}

function MinecraftBeta() {
  return <>
    {/* Pixel sky & distant clouds */}
    <path fill="#7ec2f5" d="M0 0h64v26H0z"/>
    <path fill="#ebf7ff" d="M6 5h12v3H6zm36 3h16v3H42zm-18 6h10v2H24z"/>
    {/* Rolling blocky grass hills */}
    <path fill="#458a3b" d="M0 24h64v16H0z"/>
    <path fill="#5eb348" d="M0 24h22v4H0zm22 2h20v4H22zm20-4h22v6H42z"/>
    {/* Center voxel grass/dirt block */}
    <path fill="#20301c" d="M21 10h22v22H21z"/>
    <path fill="#7c5333" d="M22 17h20v14H22z"/>
    <path fill="#634024" d="M24 20h3v3h-3zm11 2h4v3h-4zm-7 5h4v3h-4zm10 1h3v2h-3z"/>
    <path fill="#966a45" d="M29 19h3v2h-3zm-5 6h3v2h-3zm11-4h3v2h-3z"/>
    <path fill="#5db643" d="M22 11h20v6H22z"/>
    <path fill="#7fe05e" d="M22 11h20v2H22z"/>
    <path fill="#479434" d="M22 16h4v3h-4zm7 0h5v4h-5zm9 0h4v3h-4z"/>
  </>;
}

function Bo1SystemLink() {
  return <>
    {/* Cold War night sky, smoky fog bands & Mystery Box atmospheric glow */}
    <path fill="#10151e" d="M0 12h64v19H0z"/>
    <path fill="#171e29" d="M0 20h64v11H0z"/>
    <path fill="#241710" d="M35 0h19v31H35z"/>
    <path fill="#3b2111" d="M38 0h13v29H38z"/>
    {/* Cold War numbers broadcast phosphor flecks (upper-left sky) */}
    <path fill="#1f3b35" d="M5 5h1v3H5zm3 0h2v1H8zm1 1h1v2H9zm-1 2h2v1H8zm5-3h1v3h-1zm3 0h2v1h-2zm0 1h1v1h-1zm1 1h1v1h-1zm-1 1h2v1h-2z"/>
    <path fill="#34d399" d="M5 5h1v1H5zm4 1h1v1H9zm4-1h1v1h-1zm4 2h1v1h-1z"/>
    {/* Iconic Mystery Box sky beam */}
    <path fill="#6b3410" d="M40 0h9v26h-9z"/>
    <path fill="#d97706" d="M41 0h7v26h-7z"/>
    <path fill="#f59e0b" d="M42 0h5v26h-5z"/>
    <path fill="#fef08a" d="M43 0h3v26h-3z"/>
    <path fill="#ffffff" d="M44 1h1v25h-1z"/>
    {/* Rising ember sparks around the beam */}
    <path fill="#fb923c" d="M39 5h1v1h-1zm11 4h1v1h-1zm-12 9h1v1h-1zm11 3h1v1h-1z"/>
    <path fill="#fde047" d="M40 13h1v1h-1zm9 8h1v1h-1zm-9 10h1v1h-1z"/>
    {/* Kino der Toten theater silhouette & ruined bunker roofline */}
    <path fill="#080a0f" d="M0 17h4v-3h4v-2h5v2h4v3h4v14H0zm51 2h4v-2h5v2h4v12H51z"/>
    <path fill="#222c3a" d="M8 12h5v1H8zm-4 2h4v1H4zm9 0h4v1h-4zM0 17h4v1H0zm17 0h4v1h-4zm38 0h5v1h-5z"/>
    {/* Cold War radio mast & blinking red beacon on right bunker */}
    <path fill="#1b2430" d="M57 7h2v10h-2z"/>
    <path fill="#2d3a4b" d="M56 10h4v1h-4zm0 4h4v1h-4z"/>
    <path fill="#ef4444" d="M57 5h2v2h-2z"/>
    <path fill="#fca5a5" d="M58 5h1v1h-1z"/>
    {/* Glowing Perk machine (Juggernog) inside left theater alcove */}
    <path fill="#14090b" d="M5 21h9v10H5z"/>
    <path fill="#7f1d1d" d="M7 22h5v9H7z"/>
    <path fill="#ef4444" d="M8 23h3v4H8z"/>
    <path fill="#fca5a5" d="M9 23h1v2H9z"/>
    <path fill="#fbbf24" d="M8 28h3v1H8zm-2 3h7v1H6z"/>
    {/* Mystery Box wooden crate & glowing lid seam */}
    <path fill="#170e07" d="M37 25h15v7H37z"/>
    <path fill="#5c3416" d="M38 27h13v4H38z"/>
    <path fill="#854d20" d="M38 27h13v1H38zm0 3h13v1H38z"/>
    <path fill="#f59e0b" d="M38 25h13v2H38z"/>
    <path fill="#fef08a" d="M39 26h11v1H39z"/>
    <path fill="#fde047" d="M40 28h2v1h-2zm1 1h1v1h-1zm7-1h2v1h-2zm1 1h1v1h-1z"/>
    {/* Dark foreground rubble & warm horizon spill */}
    <path fill="#06080c" d="M0 32h64v8H0z"/>
    <path fill="#78350f" d="M31 31h25v1H31z"/>
    <path fill="#d97706" d="M37 31h15v1H37zm2 1h11v1H39z"/>
    {/* Foreground zombie silhouette with moonlight & Mystery Box rim lighting */}
    <path fill="#05070a" d="M23 14h6v1h2v2h1v6h-1v2h-1v2h4v2h2v11H16V29h2v-2h4v-2h-1v-2h-1v-6h1v-2h2z"/>
    <path fill="#29384d" d="M23 14h3v1h-3zm-2 1h2v2h-2zm-1 2h1v6h-1zm-2 10h4v1h-4zm-2 2h2v8h-2z"/>
    <path fill="#b45309" d="M29 15h2v2h-2zm2 2h1v6h-1zm-1 10h4v1h-4zm4 2h2v8h-2z"/>
    <path fill="#f59e0b" d="M31 18h1v4h-1zm3 10h1v4h-1z"/>
    {/* Iconic glowing yellow/amber zombie eyes */}
    <path fill="#b45309" d="M22 19h4v2h-4zm6 0h4v2h-4z"/>
    <path fill="#f59e0b" d="M23 19h2v2h-2zm6 0h2v2h-2z"/>
    <path fill="#fef08a" d="M23 19h2v1h-2zm6 0h2v1h-2z"/>
    <path fill="#ffffff" d="M24 19h1v1h-1zm6 0h1v1h-1z"/>
    {/* Distant glowing zombie eyes in the shadows */}
    <path fill="#f59e0b" d="M53 26h1v1h-1zm3 0h1v1h-1zm-42 1h1v1h-1zm2 0h1v1h-1z"/>
    <path fill="#fef08a" d="M53 26h1v1h-1zm3 0h1v1h-1z"/>
    {/* Crisp Cold War tactical reticle & HUD corner ticks */}
    <path fill="#34d399" d="M2 2h4v1H2zm0 1h1v3H2zm56-1h4v1h-4zm3 1h1v3h-1zM2 37h4v1H2zm0-3h1v3H2zm56 3h4v1h-4zm3-3h1v3h-1z"/>
    <path fill="#f59e0b" d="M26 10h1v2h-1zm0 26h1v2h-1zM14 19h2v1h-2zm21 0h2v1h-2z"/>
  </>;
}

function ModernWarfare() {
  return <>
    {/* Night-ops sky & distant skyline */}
    <path fill="#0b1a14" d="M0 0h64v40H0z"/>
    <path fill="#132e22" d="M0 0h64v18H0z"/>
    <path fill="#1b4332" d="M4 11h8v7H4zm10-3h7v10h-7zm34 2h10v8H48zm-10 3h7v5h-7z"/>
    {/* Tactical NVG radar sweep rings & crosshair */}
    <path fill="#2d6a4f" d="M23 5h18v1H23zm-4 4h2v14h-2zm24 0h2v14h-2zm-20 18h18v1H23z"/>
    <path fill="#52b788" d="M31 7h2v5h-2zm0 12h2v5h-2zm-9-4h5v2h-5zm13 0h5v2h-5z"/>
    <path fill="#95d5b2" d="M31 15h2v2h-2z"/>
    {/* Chopper silhouette top-left */}
    <path fill="#74c69d" d="M8 5h10v1H8zm4 1h2v2h-2zm-3 2h7v2H9zm-3 1h3v1H6z"/>
    {/* Shipment shipping containers foreground */}
    <path fill="#152b22" d="M0 28h64v12H0z"/>
    <path fill="#2c4f3e" d="M3 25h17v11H3zm41 0h17v11H44z"/>
    <path fill="#40916c" d="M5 27h2v7H5zm4 0h2v7H9zm4 0h2v7h-2zm33 0h2v7h-2zm4 0h2v7h-2zm4 0h2v7h-2z"/>
    <path fill="#d8f3dc" d="M24 31h16v2H24z"/>
    <path fill="#74c69d" d="M27 34h10v2H27z"/>
  </>;
}

function BoxheadArena() {
  return <>
    {/* Tiled concrete arena floor */}
    <path fill="#333c47" d="M0 0h64v40H0z"/>
    <path fill="#3d4754" d="M0 0h16v10H0zm32 0h16v10H32zM16 10h16v10H16zm32 0h16v10H48zM0 20h16v10H0zm32 0h16v10H32zM16 30h16v10H16zm32 0h16v10H48z"/>
    {/* Arena concrete walls */}
    <path fill="#1e252e" d="M0 0h64v4H0zm0 36h64v4H0z"/>
    <path fill="#5a6778" d="M0 4h64v2H0z"/>
    {/* Explosive red barrels */}
    <path fill="#7f1d1d" d="M8 10h6v8H8zm48 20h6v8h-6z"/>
    <path fill="#ef4444" d="M9 11h4v6H9zm48 20h4v6h-4z"/>
    <path fill="#fde047" d="M9 13h4v2H9zm48 20h4v2h-4z"/>
    {/* P1 Bambo (red jacket, blocky head) */}
    <path fill="#111827" d="M22 14h8v14h-8z"/>
    <path fill="#fbbf24" d="M23 15h6v5h-6z"/>
    <path fill="#111827" d="M24 17h1v1h-1zm3 0h1v1h-1z"/>
    <path fill="#dc2626" d="M23 20h6v5h-6z"/>
    <path fill="#1f2937" d="M23 25h2v2h-2zm4 0h2v2h-2z"/>
    {/* Gun & bright muzzle flash right */}
    <path fill="#94a3b8" d="M30 21h5v2h-5z"/>
    <path fill="#fef08a" d="M35 20h4v4h-4z"/>
    <path fill="#f97316" d="M39 21h3v2h-3z"/>
    {/* P2 Rambo (blue jacket) */}
    <path fill="#111827" d="M13 21h8v13h-8z"/>
    <path fill="#fcd34d" d="M14 22h6v4h-6z"/>
    <path fill="#111827" d="M15 24h1v1h-1zm3 0h1v1h-1z"/>
    <path fill="#2563eb" d="M14 26h6v5h-6z"/>
    <path fill="#1f2937" d="M14 31h2v2h-2zm4 0h2v2h-2z"/>
    {/* Approaching green Boxhead zombies */}
    <path fill="#14532d" d="M44 10h7v12h-7zm8 12h7v12h-7z"/>
    <path fill="#4ade80" d="M45 11h5v4h-5zm8 12h5v4h-5z"/>
    <path fill="#ef4444" d="M46 13h1v1h-1zm2 0h1v1h-1zm6 12h1v1h-1zm2 0h1v1h-1z"/>
    <path fill="#475569" d="M45 15h5v5h-5zm8 12h5v5h-5z"/>
  </>;
}

function BoxheadZombieWars() {
  return <>
    {/* Dusk industrial yard */}
    <path fill="#231c2e" d="M0 0h64v40H0z"/>
    <path fill="#312840" d="M0 20h64v20H0z"/>
    <path fill="#433857" d="M4 24h10v2H4zm20 4h14v2H24zm26-2h10v2H50z"/>
    {/* Fortified timber/steel barricades */}
    <path fill="#451a03" d="M17 12h4v22h-4z"/>
    <path fill="#b45309" d="M18 13h2v6h-2zm0 8h2v6h-2zm0 8h2v4h-2z"/>
    {/* Automated MG Sentry Turret */}
    <path fill="#0f172a" d="M6 17h10v10H6z"/>
    <path fill="#f59e0b" d="M7 18h8v5H7z"/>
    <path fill="#fef08a" d="M8 19h3v2H8z"/>
    <path fill="#64748b" d="M15 20h6v2h-6z"/>
    {/* Tracer fire stream */}
    <path fill="#fde047" d="M23 20h6v2h-6zm10 0h7v2h-7z"/>
    <path fill="#fb923c" d="M29 20h3v2h-3z"/>
    {/* Red Devil boss & green zombie horde */}
    <path fill="#450a0a" d="M44 10h12v18H44z"/>
    <path fill="#dc2626" d="M46 11h8v7h-8zm-1-2h2v3h-2zm8 0h2v3h-2z"/>
    <path fill="#fef08a" d="M47 14h2v2h-2zm4 0h2v2h-2z"/>
    <path fill="#991b1b" d="M46 18h8v8h-8z"/>
    <path fill="#14532d" d="M35 23h7v11h-7zm19 4h7v10h-7z"/>
    <path fill="#4ade80" d="M36 24h5v4h-5zm19 4h5v4h-5z"/>
    <path fill="#f97316" d="M41 19h4v4h-4z"/>
  </>;
}

function BoxheadHalloween() {
  return <>
    {/* Midnight purple sky & full harvest moon */}
    <path fill="#1b1033" d="M0 0h64v40H0z"/>
    <path fill="#2d1a52" d="M0 0h64v22H0z"/>
    <path fill="#fef08a" d="M46 4h10v10H46z"/>
    <path fill="#fde047" d="M48 6h3v3h-3z"/>
    {/* Graveyard ground & tombstones */}
    <path fill="#1f2937" d="M0 22h64v18H0z"/>
    <path fill="#4b5563" d="M6 16h6v8H6zm24 1h5v7h-5z"/>
    <path fill="#9ca3af" d="M7 17h4v2H7zm24 1h3v2h-3z"/>
    {/* Glowing jack-o'-lantern */}
    <path fill="#9a3412" d="M16 25h10v9H16z"/>
    <path fill="#f97316" d="M17 26h8v7h-8z"/>
    <path fill="#16a34a" d="M20 23h2v3h-2z"/>
    <path fill="#fef08a" d="M18 28h2v2h-2zm4 0h2v2h-2zm-3 3h4v1h-4z"/>
    {/* Zombie silhouettes */}
    <path fill="#14532d" d="M40 19h7v13h-7zm11 3h7v12h-7z"/>
    <path fill="#4ade80" d="M41 20h5v4h-5zm11 3h5v4h-5z"/>
    <path fill="#ef4444" d="M42 22h1v1h-1zm2 0h1v1h-1zm9 3h1v1h-1zm2 0h1v1h-1z"/>
  </>;
}

function ArmorMayhem() {
  return <>
    {/* Sci-fi low-gravity industrial chamber */}
    <path fill="#0b1526" d="M0 0h64v40H0z"/>
    <path fill="#132540" d="M0 0h64v24H0z"/>
    <path fill="#1e3a5f" d="M4 6h12v14H4zm44 4h12v14H48z"/>
    {/* Floating steel platforms */}
    <path fill="#334155" d="M0 31h64v9H0zm2 20h18v3H2zm42-4h18v3H44z"/>
    <path fill="#64748b" d="M0 31h64v2H0zm2 20h18v1H2zm42-4h18v1H44z"/>
    {/* Glowing cyan Energy Crystal */}
    <path fill="#0891b2" d="M48 16h8v12h-8z"/>
    <path fill="#22d3ee" d="M50 13h4v15h-4z"/>
    <path fill="#cffafe" d="M51 15h2v10h-2z"/>
    {/* Armored Sci-Fi Trooper with jetpack & plasma shot */}
    <path fill="#0f172a" d="M17 10h12v18H17z"/>
    <path fill="#e2e8f0" d="M19 11h8v6h-8zm0 7h8v7h-8z"/>
    <path fill="#f97316" d="M22 13h5v3h-5z"/>
    <path fill="#38bdf8" d="M20 19h5v2h-5z"/>
    {/* Jetpack flame */}
    <path fill="#38bdf8" d="M14 18h3v6h-3z"/>
    <path fill="#7dd3fc" d="M14 24h3v4h-3z"/>
    {/* Plasma rifle & beam */}
    <path fill="#475569" d="M27 19h8v3h-8z"/>
    <path fill="#22d3ee" d="M36 20h10v2H36z"/>
    <path fill="#ffffff" d="M38 20h4v1h-4z"/>
  </>;
}

function StrikeForceHeroes() {
  return <>
    {/* Action sunset / explosion sky */}
    <path fill="#1f1629" d="M0 0h64v40H0z"/>
    <path fill="#7c2d12" d="M0 10h64v18H0z"/>
    <path fill="#ea580c" d="M0 18h64v10H0z"/>
    <path fill="#facc15" d="M36 13h16v12H36z"/>
    <path fill="#fef08a" d="M40 16h8v7h-8z"/>
    {/* Steel facility catwalk & caution stripes */}
    <path fill="#111827" d="M0 28h64v12H0z"/>
    <path fill="#374151" d="M0 28h64v3H0z"/>
    <path fill="#facc15" d="M4 33h6v3H4zm14 0h6v3h-6zm14 0h6v3h-6zm14 0h6v3h-6zm14 0h4v3h-4z"/>
    {/* Commando Squad Hero silhouette with glowing green tactical visor */}
    <path fill="#090d16" d="M14 9h12v20H14z"/>
    <path fill="#334155" d="M16 10h8v6h-8zm-1 7h10v9H15z"/>
    <path fill="#22c55e" d="M20 12h4v2h-4z"/>
    <path fill="#86efac" d="M22 12h2v1h-2z"/>
    {/* Tactical rifle & muzzle flash */}
    <path fill="#1e293b" d="M25 18h12v3H25zm3 3h3v3h-3z"/>
    <path fill="#fef08a" d="M37 17h5v5h-5z"/>
    {/* Secondary squadmate silhouette right */}
    <path fill="#1e293b" d="M51 16h8v12h-8z"/>
    <path fill="#38bdf8" d="M52 18h3v2h-3z"/>
  </>;
}

const SCENES = {
  practice: {Scene: Practice, background: '#43366d'},
  sprint: {Scene: Sprint, background: '#28666b'},
  marathon: {Scene: Marathon, background: '#81404f'},
  'battle-practice': {Scene: Battle, background: '#453779'},
  battle: {Scene: Battle, background: '#6545a2'},
  flash: {Scene: FlashShooter, background: '#264663'},
  coop: {Scene: CoopArena, background: '#255a58'},
  wasm: {Scene: WasmCore, background: '#273654'},
  'boxhead-2play': {Scene: BoxheadArena, background: '#333c47'},
  'boxhead-more-rooms': {Scene: BoxheadArena, background: '#333c47'},
  'boxhead-rooms': {Scene: BoxheadArena, background: '#333c47'},
  'boxhead-zombie-wars': {Scene: BoxheadZombieWars, background: '#231c2e'},
  'boxhead-halloween': {Scene: BoxheadHalloween, background: '#1b1033'},
  'armor-mayhem': {Scene: ArmorMayhem, background: '#0b1526'},
  'strike-force-heroes-2': {Scene: StrikeForceHeroes, background: '#1f1629'},
  'halo-ce': {Scene: HaloRing, background: '#0b1a2e'},
  openbf: {Scene: StormtrooperFront, background: '#0b162a'},
  bo1: {Scene: Bo1SystemLink, background: '#0a0d12'},
  web_bundle: {Scene: HaloRing, background: '#0b1a2e'},
  'minecraft-beta': {Scene: MinecraftBeta, background: '#24472c'},
  h1: {Scene: ModernWarfare, background: '#0b1a14'},
};

// One SVG unit is 2 px on phones and 3 px on desktop. Edge colors meet the card's art well.
export default function ModeArt({mode, kind, coop, thumb, transparent = false, priority = false}) {
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [thumb]);
  if (thumb && !broken) {
    return <img className="arcade-mode-art arcade-mode-thumb" src={thumb} alt=""
      {...(priority ? {fetchPriority: 'high'} : {loading: 'lazy'})}
      width="192" height="120" onError={() => setBroken(true)} />;
  }
  const key = SCENES[mode] ? mode : kind === 'web_bundle' ? 'web_bundle' : coop ? 'coop' : kind === 'wasm' ? 'wasm' : kind === 'flash' ? 'flash' : 'battle';
  const {Scene, background} = SCENES[key];
  return <svg className="arcade-mode-art" viewBox="0 0 64 40" width="192" height="120" shapeRendering="crispEdges" aria-hidden="true">
    {!transparent && <path fill={background} d="M0 0h64v40H0z"/>}
    <Scene />
  </svg>;
}
