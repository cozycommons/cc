import React from 'react';

export const THEME_KEY = 'arcade.theme';

export function savedArcadeTheme() {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {
    return 'dark';
  }
  return 'dark';
}

const STYLES = `
.arcade-skel{box-sizing:border-box;width:min(1020px,100%);margin:0 auto;font:13px/1.45 Arial,Helvetica,sans-serif}
.arcade-skel[data-page]{width:auto;min-height:100dvh;padding:18px 0 48px;background:linear-gradient(180deg,#07142b,#0e2447 52%,#13315c)}
.arcade-skel[data-page][data-theme=light]{background:linear-gradient(180deg,#62b6f5,#b5e1ff 48%,#ebf6ff)}
.arcade-skel-bar,.arcade-skel-portal{box-sizing:border-box;width:min(1020px,100%);margin:0 auto}
.arcade-skel-bar{height:112px;border:1px solid #041c38;border-radius:10px 10px 0 0;background:linear-gradient(#061733,#16447c 52%,#5185bc 92%)}
.arcade-skel[data-theme=light] .arcade-skel-bar{border-color:#609acd;background:linear-gradient(#2699ee,#7dd7ff 56%,#e3f8ff 90%)}
.arcade-skel-portal{padding-bottom:14px;background:#e4edf4;border:1px solid #051f39;border-top:0;border-radius:0 0 9px 9px}
.arcade-skel[data-theme=light] .arcade-skel-portal{background:#f4f8fc;border-color:#7ea4c4}
.arcade-skel-crumb{height:35px;border-bottom:1px solid #8eaabc;background:linear-gradient(#fff,#d4e4ef)}
.arcade-skel-find{height:40px;margin:16px 16px 0;border-radius:999px;background:#fff}
.arcade-skel-title{width:150px;height:18px;margin:18px 16px 10px;border-radius:4px;background:#b7cbdc}
.arcade-skel-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;padding:0 16px}
.arcade-skel-card{display:grid;gap:9px;padding:8px 8px 34px;border:1px solid #a4bacd;border-radius:8px;background:#fff}
.arcade-skel-card i{display:block;height:12px;border-radius:3px;background:#d2dee7}
.arcade-skel-card i:first-child{height:auto;aspect-ratio:8/5;background:#9fb9cf}
.arcade-skel-card i:last-child{width:60%}
.arcade-skel i{animation:arcade-skel-pulse 1.4s ease-in-out infinite alternate}
@keyframes arcade-skel-pulse{to{opacity:.55}}
@media(prefers-reduced-motion:reduce){.arcade-skel i{animation:none}}
@media(max-width:960px){.arcade-skel[data-page]{padding:0}.arcade-skel-bar{border-radius:0}}
@media(max-width:760px){.arcade-skel-bar{height:86px}.arcade-skel-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}}
@media(max-width:580px){.arcade-skel-bar{height:118px}}
.arcade-skel-label{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
`;

function Body() {
  return <div className="arcade-skel-portal">
    <div className="arcade-skel-crumb" />
    <div className="arcade-skel-find" />
    {[0, 1].map(shelf => <React.Fragment key={shelf}>
      <div className="arcade-skel-title" />
      <div className="arcade-skel-grid">
        {[0, 1, 2, 3].map(card => <span key={card} className="arcade-skel-card"><i /><i /><i /></span>)}
      </div>
    </React.Fragment>)}
  </div>;
}

export default function ArcadeSkeleton({page = false, theme = savedArcadeTheme()}) {
  return <div className="arcade-skel" data-page={page || undefined} data-theme={theme} role="status">
    <style>{STYLES}</style>
    <span className="arcade-skel-label">Opening Arcade…</span>
    {page && <div className="arcade-skel-bar" />}
    <Body />
  </div>;
}
