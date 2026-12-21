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

const SCENES = {
  practice: {Scene: Practice, background: '#43366d'},
  sprint: {Scene: Sprint, background: '#28666b'},
  marathon: {Scene: Marathon, background: '#81404f'},
  'battle-practice': {Scene: Battle, background: '#453779'},
  battle: {Scene: Battle, background: '#6545a2'},
  flash: {Scene: FlashShooter, background: '#264663'},
  coop: {Scene: CoopArena, background: '#255a58'},
  wasm: {Scene: WasmCore, background: '#273654'},
  'halo-ce': {Scene: HaloRing, background: '#0b1a2e'},
  openbf: {Scene: StormtrooperFront, background: '#0b162a'},
  bo1: {Scene: Bo1SystemLink, background: '#0a0d12'},
  web_bundle: {Scene: HaloRing, background: '#0b1a2e'},
  'minecraft-beta': {Scene: MinecraftBeta, background: '#24472c'},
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
