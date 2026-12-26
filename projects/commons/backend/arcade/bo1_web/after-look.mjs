// The Black Ops look of the shared results panel. The page around it loads the two typefaces.
const CSS = `
.cozy-after { --after-accent: #fff; --after-on-accent: #0c0606; --after-tone: #fff; --after-backdrop: radial-gradient(ellipse 60% 55% at 88% 6%, rgba(44, 128, 116, 0.5), transparent 72%), radial-gradient(ellipse 20% 34% at 52% 30%, rgba(150, 14, 10, 0.4), transparent 76%), linear-gradient(#070b0b, #040505); --after-box: rgba(8, 13, 14, 0.86); --after-text: #fff; --after-dim: #c6d0cc; --after-line: rgba(226, 255, 240, 0.18); --after-button: rgba(0, 0, 0, 0.5); --after-radius: 0px; --after-font: "BO Narrow", "Arial Narrow", "Roboto Condensed", sans-serif; --after-title-font: "BO Wide", "BO Narrow", sans-serif; --after-ours: #24564f; --after-theirs: #6e1712; display: grid; grid-template: auto minmax(0, 1fr) auto / minmax(0, 400px) minmax(0, 760px); grid-template-areas: "report board" "report ." "report next"; gap: 14px 24px; align-content: stretch; padding: 26px 32px; font-size: 16px; line-height: 1.35; }
.cozy-after[data-result="lost"] { --after-tone: #c8402c; }
.cozy-after[data-result="draw"] { --after-tone: #b9b0a1; }
.cozy-after-box { position: relative; z-index: 1; max-width: none; padding: 18px 20px; gap: 11px; }
.cozy-after-box:not(.cozy-after-next, .cozy-after-awards, .cozy-after-board) { grid-area: report; align-self: start; box-sizing: border-box; max-height: 100%; overflow: auto; border-top: 5px solid var(--after-tone); }
.cozy-after h2 { color: var(--after-tone); font-size: 62px; font-weight: 400; line-height: 0.95; letter-spacing: 0.01em; text-transform: uppercase; }
.cozy-after-news { color: var(--after-text); font-size: 17px; }
.cozy-after-highlights { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.cozy-after-highlights > div { padding: 6px 10px 5px; border: 0; background: rgba(226, 255, 240, 0.08); }
.cozy-after-highlights dd { font-size: 27px; font-weight: 400; }
.cozy-after-highlights dt { font-size: 14px; }
.cozy-after dl:not(.cozy-after-highlights) { gap: 5px; }
.cozy-after dl:not(.cozy-after-highlights) div { padding-bottom: 4px; }
.cozy-after dt { flex: none; }
.cozy-after-rank > strong { min-width: 46px; height: 46px; font: 400 26px/1 var(--after-title-font); }
.cozy-after-rank > div { gap: 3px; }
.cozy-after progress { appearance: none; height: 8px; border: 0; background: rgba(255, 255, 255, 0.12); }
.cozy-after progress::-webkit-progress-bar { background: none; }
.cozy-after progress::-webkit-progress-value { background: var(--after-accent); }
.cozy-after progress::-moz-progress-bar { background: var(--after-accent); }
.cozy-after-board { grid-area: board; padding: 0; border: 0; background: none; }
.cozy-after-teams { grid-template-columns: minmax(0, 1fr); gap: 10px; max-height: min(74vh, calc(100vh - 150px)); scrollbar-width: thin; scrollbar-color: var(--after-line) transparent; }
.cozy-after table { background: var(--after-box); font-size: 15px; }
.cozy-after caption b { font-weight: 400; }
.cozy-after caption { padding: 4px 12px; font: 400 20px/1.2 var(--after-title-font); text-transform: uppercase; }
.cozy-after :is(th, td) { width: 76px; padding: 3px 0; }
.cozy-after :is(th, td):first-child { padding-left: 12px; }
.cozy-after :is(th, td):last-child { padding-right: 12px; }
.cozy-after th { background: #0b1111; font-size: 13px; }
.cozy-after tbody tr:nth-child(even) { background: rgba(255, 255, 255, 0.035); }
.cozy-after tbody tr.cozy-after-me { background: rgba(226, 255, 240, 0.16); color: #fff; }
.cozy-after td.cozy-after-best { color: #fff; }
.cozy-after-next { grid-area: next; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 10px; padding: 0; border: 0; background: none; text-align: right; }
.cozy-after-next p { padding: 4px 10px; background: var(--after-box); }
.cozy-after button { min-height: 46px; padding: 0 22px; font-size: 16px; }
.cozy-after button.cozy-after-play { order: 1; font: 400 24px/1 var(--after-title-font); text-transform: uppercase; }
.cozy-after button:hover:enabled { border-color: var(--after-accent); }
.cozy-after button.cozy-after-play:hover:enabled { filter: brightness(1.12); }
.bo1-medals { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 5px 12px; margin: 0; padding: 0; list-style: none; font-size: 15px; line-height: 1.15; }
.bo1-medals li { display: flex; align-items: center; gap: 8px; min-width: 0; }
.bo1-medals canvas { flex: none; width: 26px; height: 26px; image-rendering: pixelated; }
.bo1-medals b { color: var(--after-accent); }
.bo1-medals .more { color: var(--after-dim); }
@media (min-width: 1700px) and (min-height: 950px) { .cozy-after { align-content: center; justify-content: center; grid-template-columns: 480px 940px; } .cozy-after-box { zoom: 1.2; } }
@media (max-width: 900px) {
  .cozy-after { grid-template: none / minmax(0, 1fr); grid-template-areas: "report" "next" "board"; align-content: start; padding: 14px; }
  .cozy-after-box:not(.cozy-after-next, .cozy-after-awards, .cozy-after-board) { overflow: visible; }
  .cozy-after h2 { font-size: 46px; }
  .cozy-after-teams { max-height: none; }
  .cozy-after :is(th, td) { width: 54px; }
}
@media (max-height: 640px) and (min-width: 901px) {
  .cozy-after { padding: 10px 16px; gap: 8px 14px; }
  .cozy-after-box:not(.cozy-after-next, .cozy-after-awards, .cozy-after-board) { padding: 10px 14px; gap: 7px; }
  .cozy-after h2 { font-size: 40px; }
  .cozy-after button { min-height: 40px; }
}
`;

// The game's own end screen: white lines over black, and a smear of blood behind every player.
const SMEAR = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="34" preserveAspectRatio="none" viewBox="0 0 900 34"><defs><linearGradient id="g"><stop offset="0" stop-color="#7d0b08" stop-opacity=".95"/><stop offset=".6" stop-color="#6a0806" stop-opacity=".85"/><stop offset="1" stop-color="#4a0504" stop-opacity="0"/></linearGradient><filter id="f" x="-5%" y="-40%" width="110%" height="180%"><feTurbulence type="fractalNoise" baseFrequency=".012 .22" numOctaves="3" seed="7"/><feDisplacementMap in="SourceGraphic" scale="16" yChannelSelector="G"/></filter></defs><g filter="url(#f)" fill="url(#g)"><path d="M4 9h850l30 5-40 5 26 5H6z"/><path d="M60 5h420v2H60zM150 28h520v2H150z" opacity=".7"/></g></svg>')}")`;
const ZOMBIES_CSS = `
.cozy-after { --after-accent: #fff; --after-on-accent: #0c0606; --after-backdrop: radial-gradient(ellipse 70% 60% at 50% 105%, rgba(96, 8, 6, 0.42), transparent 72%), rgba(0, 0, 0, 0.96); --after-box: none; --after-text: #fff; --after-dim: #d2c8c4; --after-line: rgba(255, 226, 214, 0.2); --after-button: transparent; --after-radius: 0px; --after-font: "BO Narrow", "Arial Narrow", "Roboto Condensed", sans-serif; --after-title-font: var(--after-font); flex-flow: column nowrap; align-items: center; justify-content: safe center; gap: 14px; font-weight: 600; font-size: 17px; line-height: 1.3; text-align: center; }
.cozy-after > .cozy-after-box { flex: none; max-width: none; padding: 0; border: 0; }
.cozy-after > .cozy-after-box:first-of-type { display: contents; }
.cozy-after h2 { color: #fff; font: 600 58px/1 var(--after-font); letter-spacing: 0; text-transform: uppercase; }
.cozy-after-news { margin-top: -8px !important; font-size: 27px; }
.cozy-after > .cozy-after-board { order: 1; width: min(760px, 100%); margin: 14px 0 6px; }
.cozy-after :is(.cozy-after-highlights, .cozy-after-rank, .cozy-after-note, .cozy-after-dim) { order: 2; }
.cozy-after:has(.cozy-after-board:not([hidden])) .cozy-after-highlights { display: none; }
.cozy-after-teams { grid-template-columns: minmax(0, 1fr); max-height: 38vh; }
.cozy-after caption { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); }
.cozy-after table { border-collapse: separate; border-spacing: 0 5px; font-size: 20px; }
.cozy-after :is(th, td) { width: 92px; padding: 4px 8px; text-align: center; }
.cozy-after :is(th, td):first-child { padding-left: 18px; }
.cozy-after th { background: none; color: #fff; font-size: 17px; font-weight: 600; }
.cozy-after th:first-child { color: transparent; }
.cozy-after tbody tr { background: ${SMEAR} 0 50% / 100% 100% no-repeat; }
.cozy-after :is(tr.cozy-after-me, td.cozy-after-best) { color: #fff; font-weight: 600; }
.cozy-after-rank { width: min(420px, 100%); text-align: left; }
.cozy-after-rank > strong { min-width: 44px; height: 44px; border: 0; background: #6a0806; }
.cozy-after progress { appearance: none; height: 5px; border: 0; background: rgba(255, 255, 255, 0.2); }
.cozy-after progress::-webkit-progress-bar { background: none; }
.cozy-after progress::-webkit-progress-value { background: #fff; }
.cozy-after progress::-moz-progress-bar { background: #fff; }
.cozy-after-note { max-width: 620px; }
.cozy-after > .cozy-after-next { order: 3; display: grid; gap: 0; width: min(330px, 100%); margin-top: 8px; }
.cozy-after-next p { padding-bottom: 8px; }
.cozy-after button { display: flex; align-items: center; min-height: 40px; padding: 0 16px; border: 0; font: 600 21px/1 var(--after-font); text-transform: uppercase; }
.cozy-after button.cozy-after-play { background: none; color: #fff; font: inherit; font-size: 21px; font-weight: 600; }
.cozy-after button:is(:hover, :focus-visible):enabled, .cozy-after-next:not(:has(button:is(:hover, :focus-visible):enabled)) button.cozy-after-play { outline: none; background: #fff; color: #0c0606; }
@media (max-width: 700px) {
  .cozy-after { padding: 18px 12px; gap: 10px; }
  .cozy-after h2 { font-size: 42px; }
  .cozy-after-news { font-size: 22px; }
  .cozy-after table { font-size: 16px; }
  .cozy-after :is(th, td) { width: 45px; padding: 4px 1px; }
  .cozy-after :is(th, td):first-child { padding-left: 10px; }
  .cozy-after th { font-size: 11px; }
  .cozy-after button { min-height: 46px; }
}
@media (max-height: 560px) {
  .cozy-after { justify-content: flex-start; padding-block: 14px; gap: 7px; }
  .cozy-after h2 { font-size: 36px; }
  .cozy-after-news { margin-top: -4px !important; font-size: 20px; }
  .cozy-after > .cozy-after-board { margin-block: 4px 0; }
  .cozy-after table { font-size: 17px; }
}
`;

function picture(wide, high, paint) {
  const canvas = document.createElement('canvas');
  canvas.width = wide;
  canvas.height = high;
  const ctx = canvas.getContext('2d');
  if (ctx) paint(ctx);
  return canvas;
}

function sprite(ctx, rows, colours, left, top) {
  rows.forEach((row, y) => [...row].forEach((key, x) => {
    if (!colours[key]) return;
    ctx.fillStyle = colours[key];
    ctx.fillRect(left + x, top + y, 1, 1);
  }));
}

const MEDAL = [
  '..rrrr.rrrr..',
  '..rrrr.rrrr..',
  '...rrr.rrr...',
  '....rr.rr....',
  '...ooooooo...',
  '..oggggggdo..',
  '.oggggggggdo.',
  '.oggggggggdo.',
  '.oggggggggdo.',
  '.oggggggggdo.',
  '.oggggggggdo.',
  '..ogggggddo..',
  '...ooooooo...',
];
const MARKS = {
  skull: ['.xxx.', 'xxxxx', 'x.x.x', 'xxxxx', '.x.x.'],
  sight: ['..x..', '..x..', 'xx.xx', '..x..', '..x..'],
  blade: ['....x', '...xx', '..xx.', 'xxx..', '.x...'],
  star: ['..x..', '..x..', 'xxxxx', '.xxx.', '.x.x.'],
  flag: ['xxxx.', 'xxxxx', 'xxxx.', 'x....', 'x....'],
  bomb: ['...xx', '..x..', '.xxx.', 'xxxxx', '.xxx.'],
  plane: ['..x..', '..x..', 'xxxxx', '..x..', '.xxx.'],
  cross: ['..x..', '..x..', 'xxxxx', '..x..', '..x..'],
};
const RIBBONS = { skull: '#a5301f', sight: '#d98324', blade: '#7b7f86', star: '#e3b53c', flag: '#3f7a5b', bomb: '#c2551f', plane: '#3f6b94', cross: '#8a6fb0' };
const MOST_MEDALS = 8;

// The medals of one match, the shown number first and what does not fit counted at the end.
export function medalRow(medals) {
  const list = document.createElement('ul');
  list.className = 'bo1-medals';
  list.setAttribute('aria-label', 'Medals');
  const fits = medals.length > MOST_MEDALS ? MOST_MEDALS - 1 : MOST_MEDALS;
  for (const { label, art, count } of medals.slice(0, fits)) {
    const item = document.createElement('li');
    const icon = picture(13, 13, (ctx) => {
      sprite(ctx, MEDAL, { r: RIBBONS[art], o: '#3a2508', g: '#e9b34a', d: '#b27b22' }, 0, 0);
      sprite(ctx, MARKS[art], { x: '#4a2d08' }, 4, 6);
    });
    icon.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.append(label);
    if (count > 1) name.append(' ', Object.assign(document.createElement('b'), { textContent: `×${count}` }));
    item.append(icon, name);
    list.append(item);
  }
  const rest = medals.slice(fits).reduce((sum, { count }) => sum + count, 0);
  if (rest) list.append(Object.assign(document.createElement('li'), { className: 'more', textContent: `and ${rest} more` }));
  return list;
}

export const matchLook = () => ({ theme: { css: CSS } });
export const zombiesLook = () => ({ theme: { css: ZOMBIES_CSS } });
