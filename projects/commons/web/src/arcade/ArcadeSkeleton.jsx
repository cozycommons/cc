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
.arcade-skel-spot{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);align-items:center;gap:22px;margin:14px 14px 0;padding:20px;border-radius:8px;background:linear-gradient(160deg,#0b1a2e,#06101e 70%)}
.arcade-skel-art{display:block;aspect-ratio:8/5;border-radius:4px;background:#123b61}
.arcade-skel-copy{display:grid;gap:12px}
.arcade-skel-copy i{display:block;height:14px;border-radius:4px;background:#1d3a5c}
.arcade-skel-copy i:nth-child(1){width:38%;height:18px;background:#7a5d1d}
.arcade-skel-copy i:nth-child(2){width:78%;height:34px}
.arcade-skel-copy i:nth-child(4){width:46%;height:42px;background:#2f6614}
.arcade-skel-cols{display:grid;grid-template-columns:minmax(0,1fr) 238px;gap:14px;padding:14px 14px 0}
.arcade-skel-panel{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;padding:46px 12px 12px;border:1px solid #8eaabc;border-radius:6px;background:linear-gradient(#ffc445 0 34px,#fff 34px)}
.arcade-skel-card{display:grid;gap:8px;padding:8px;border:1px solid #a4bacd;border-radius:5px;background:#f2f7fb}
.arcade-skel-card i{display:block;height:12px;border-radius:3px;background:#d2dee7}
.arcade-skel-card i:first-child{height:auto;aspect-ratio:8/5;background:#9fb9cf}
.arcade-skel-rail{display:grid;gap:12px;align-content:start}
.arcade-skel-rail i{display:block;height:120px;border:1px solid #8eaabc;border-radius:6px;background:linear-gradient(#d2e3f2 0 34px,#fff 34px)}
.arcade-skel :is(.arcade-skel-art,i){animation:arcade-skel-pulse 1.4s ease-in-out infinite alternate}
@keyframes arcade-skel-pulse{to{opacity:.55}}
@media(prefers-reduced-motion:reduce){.arcade-skel :is(.arcade-skel-art,i){animation:none}}
@media(max-width:960px){.arcade-skel[data-page]{padding:0}.arcade-skel-bar{border-radius:0}.arcade-skel-cols{grid-template-columns:minmax(0,1fr) 212px;gap:10px;padding:10px 10px 0}}
@media(max-width:760px){.arcade-skel-bar{height:86px}.arcade-skel-spot{grid-template-columns:1fr;gap:14px;margin:10px 10px 0;padding:14px}.arcade-skel-cols{grid-template-columns:minmax(0,1fr)}.arcade-skel-rail{display:none}}
@media(max-width:580px){.arcade-skel-bar{height:118px}}
@media(max-width:480px){
  .arcade-skel-spot{padding:10px;gap:10px}
  .arcade-skel-art{aspect-ratio:auto;height:140px}
  .arcade-skel-copy i:nth-child(3){display:none}
  .arcade-skel-panel{grid-template-columns:1fr;padding:44px 8px 8px;gap:8px}
  .arcade-skel-card{grid-template-columns:96px minmax(0,1fr);grid-auto-rows:min-content;padding:6px}
  .arcade-skel-card i:first-child{grid-row:span 3;aspect-ratio:8/5;align-self:start}
}
.arcade-skel-label{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
`;

function Body() {
  return <div className="arcade-skel-portal">
    <div className="arcade-skel-crumb" />
    <div className="arcade-skel-spot"><span className="arcade-skel-art" /><span className="arcade-skel-copy"><i /><i /><i /><i /></span></div>
    <div className="arcade-skel-cols">
      <div className="arcade-skel-panel">
        {[0, 1, 2, 3].map(card => <span key={card} className="arcade-skel-card"><i /><i /><i /></span>)}
      </div>
      <div className="arcade-skel-rail"><i /><i /></div>
    </div>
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
