// The meadow a child plays with while a game loads. `GameLoading.jsx` and `cozy-load.js` both mount it.
// One rule: every touch, anywhere, makes something kind happen. Nothing is asked, counted or wrong.

// The same words, tones and spellings as the Cozy Kids games.
const WORDS = {
  bear: {zh: ['熊', 'xióng'], yue: ['熊仔', 'hung4 zai2'], en: ['bear']},
  pig: {zh: ['猪', 'zhū'], yue: ['豬', 'zyu1'], en: ['pig']},
  frog: {zh: ['青蛙', 'qīngwā'], yue: ['青蛙', 'cing1 waa1'], en: ['frog']},
  duck: {zh: ['鸭子', 'yāzi'], yue: ['鴨仔', 'aap3 zai2'], en: ['duck']},
  cat: {zh: ['猫', 'māo'], yue: ['貓', 'maau1'], en: ['cat']},
  cow: {zh: ['牛', 'niú'], yue: ['牛', 'ngau4'], en: ['cow']},
  sheep: {zh: ['羊', 'yáng'], yue: ['羊', 'joeng4'], en: ['sheep']},
  dog: {zh: ['狗', 'gǒu'], yue: ['狗', 'gau2'], en: ['dog']},
  bird: {zh: ['鸟', 'niǎo'], yue: ['雀仔', 'zoek3 zai2'], en: ['bird']},
  flower: {zh: ['花', 'huā'], yue: ['花', 'faa1'], en: ['flower']},
  tree: {zh: ['树', 'shù'], yue: ['樹', 'syu6'], en: ['tree']},
  moon: {zh: ['月亮', 'yuèliang'], yue: ['月亮', 'jyut6 loeng6'], en: ['moon']},
  star: {zh: ['星星', 'xīngxing'], yue: ['星星', 'sing1 sing1'], en: ['star']},
};
const LANGS = ['zh', 'yue', 'en'];
const BADGE = {zh: '中', yue: '粵', en: 'EN'};
const SCRIPT = {zh: 'zh-Hans', yue: 'zh-Hant-HK', en: 'en'};
const SPOKEN = {zh: 'zh-CN', yue: 'zh-HK', en: 'en-US'};
const VOICES = {
  zh: [/^zh[-_]cn/i, /^(cmn|zh[-_](hans|tw|sg))/i],
  yue: [/^(yue|zh[-_](hant[-_])?hk)/i],
  en: [/^en[-_]us/i, /^en/i],
};

const KINDS = ['bear', 'frog', 'pig', 'duck', 'cow', 'cat', 'sheep', 'dog'];
const PLACES = 3;
const SCALE = [523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66];
const PETALS = ['#FF7E6B', '#FFC83D', '#FF9EC0', '#8E7BE8', '#FFFFFF', '#4FB6E8'];
const HOLD_MS = 1200;
const SAID_MS = 1100;
const CARD_MS = 2000;
const PEEK_MS = 1300;
const WIGGLE_MS = 3200;
const ALONE_MS = 7000;
const PARTY_MS = 5600;
const DRAG_STEP = 44;
const MAX_FLOWERS = 26;
const MAX_STARS = 16;

const INK = '#33271F';
const eye = (x, y, r) => `<g class="ct-look"><circle cx="${x}" cy="${y}" r="${r}" fill="${INK}"/><circle cx="${x + r * 0.32}" cy="${y - r * 0.36}" r="${r * 0.38}" fill="#fff"/></g>`;
const nap = (x, y, r) => `<path d="M${x - r * 1.2} ${y}q${r * 1.2} ${r * 1.15} ${r * 2.4} 0"/>`;
const eyes = (y = 112, gap = 33, r = 11) => `<g class="ct-awake"><g class="ct-blink">${eye(100 - gap, y, r)}${eye(100 + gap, y, r)}</g></g><g class="ct-asleep" fill="none" stroke="${INK}" stroke-width="5.5" stroke-linecap="round">${nap(100 - gap, y, r)}${nap(100 + gap, y, r)}</g>`;
const cheeks = (y, gap, fill) => `<g fill="${fill}" opacity=".55"><ellipse cx="${100 - gap}" cy="${y}" rx="13" ry="9"/><ellipse cx="${100 + gap}" cy="${y}" rx="13" ry="9"/></g>`;
const mouth = (y, w = 15, h = 13) => `<path class="ct-shut" d="M${100 - w} ${y}q${w / 2} ${w * 0.66} ${w} 0q${w / 2} ${w * 0.66} ${w} 0" fill="none" stroke="${INK}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><g class="ct-open"><ellipse cx="100" cy="${y + h * 0.6}" rx="${w * 0.95}" ry="${h}" fill="#6E2B2B"/><ellipse cx="100" cy="${y + h * 1.12}" rx="${w * 0.6}" ry="${h * 0.44}" fill="#F08F88"/></g>`;
const BEAN = 'M22 340V134C22 76 54 44 100 44s78 32 78 90v206z';
const bean = (fill, belly, shade) => `<path d="${BEAN}" fill="${fill}"/><path d="M178 340V134c0-58-32-90-78-90 44 8 65 42 65 96v200z" fill="${shade}" opacity=".26"/><path d="M40 118c4-26 16-42 34-51" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" opacity=".28"/><ellipse cx="100" cy="246" rx="52" ry="62" fill="${belly}"/>`;
const paws = (fill, tip = '') => `<g class="ct-paw ct-paw-l"><ellipse cx="22" cy="198" rx="17" ry="30" transform="rotate(24 22 198)" fill="${fill}"/>${tip && `<circle cx="13" cy="218" r="9" fill="${tip}"/>`}</g><g class="ct-paw ct-paw-r"><ellipse cx="178" cy="198" rx="17" ry="30" transform="rotate(-24 178 198)" fill="${fill}"/>${tip && `<circle cx="187" cy="218" r="9" fill="${tip}"/>`}</g>`;
const both = (html) => `${html}<g transform="matrix(-1 0 0 1 200 0)">${html}</g>`;

const FRIENDS = {
  bear: {low: 44, art: `${both('<g class="ct-ear"><circle cx="44" cy="62" r="25" fill="#B07645"/><circle cx="42" cy="62" r="13" fill="#E9BD8E"/></g>')}${bean('#B98050', '#EBCBA0', '#7C4A26')}
    ${cheeks(136, 55, '#F08A6E')}<ellipse cx="100" cy="142" rx="34" ry="26" fill="#F2D9B4"/><ellipse cx="100" cy="128" rx="11" ry="8" fill="${INK}"/><ellipse cx="97" cy="125" rx="4" ry="2" fill="#fff" opacity=".6"/>${eyes(108)}${mouth(143, 13, 11)}${paws('#A56C3C')}`},
  pig: {low: 46, art: `${both('<g class="ct-ear"><path d="M36 92Q20 34 34 26q34 4 48 34z" fill="#EE979D"/><path d="M42 76q-8-28-2-36 18 4 26 20z" fill="#DB7A84"/></g>')}${bean('#FBBBBB', '#FFD9D4', '#D9737F')}
    ${cheeks(138, 54, '#EC7580')}<ellipse cx="100" cy="135" rx="30" ry="21" fill="#F19AA2"/><ellipse cx="90" cy="135" rx="5" ry="8" fill="#B45B66"/><ellipse cx="110" cy="135" rx="5" ry="8" fill="#B45B66"/>${eyes(108)}${mouth(164, 12, 9)}${paws('#F4A5A8', '#CE737C')}`},
  frog: {low: 30, art: `<circle cx="62" cy="62" r="29" fill="#3DAF6C"/><circle cx="138" cy="62" r="29" fill="#3DAF6C"/>${bean('#3DAF6C', '#DDF6BC', '#1F7A4C')}<circle cx="62" cy="62" r="21" fill="#fff"/><circle cx="138" cy="62" r="21" fill="#fff"/>
    ${eyes(64, 37, 12)}<path d="M94 100v3M106 100v3" stroke="#1F7A4C" stroke-width="5" stroke-linecap="round"/>${cheeks(124, 56, '#F48F7F')}<path class="ct-shut" d="M62 122q38 30 76 0" fill="none" stroke="#17573A" stroke-width="5.5" stroke-linecap="round"/><g class="ct-open"><path d="M58 118q42-10 84 0-4 46-42 46t-42-46z" fill="#6E2B2B"/><path d="M76 152q24-22 48 0-10 12-24 12t-24-12z" fill="#F08F88"/></g>${paws('#35A162')}`},
  duck: {low: 30, art: `<path class="ct-ear" d="M100 50C74 44 72 18 86 14c4 8 8 12 12 14-2-12 4-20 14-22 0 10 0 14 2 18 8-4 14-2 16 4-12 2-20 10-22 22z" fill="#F7BE2E"/>${bean('#FFD95C', '#FFF1B4', '#E09A18')}
    ${cheeks(134, 56, '#F79A62')}${eyes(104)}<g class="ct-shut"><path d="M62 134q38-30 76 0-10 22-38 22t-38-22z" fill="#F7942F"/><path d="M64 135q36 14 72 0" fill="none" stroke="#C9661A" stroke-width="4" stroke-linecap="round"/></g><g class="ct-open"><path d="M70 136q30 58 60 0z" fill="#E07A1E"/><path d="M78 138q22 36 44 0z" fill="#6E2B2B"/><path d="M62 134q38-34 76 0-38 14-76 0z" fill="#F7942F"/></g>${paws('#F9C640')}`},
  cow: {low: 36, art: `${both('<path d="M62 56Q42 48 44 20q26 4 34 28z" fill="#EBCB95"/>')}<g class="ct-ear"><path d="M34 96Q-4 82-8 104q16 26 48 14z" fill="#8A5A44"/><path d="M28 102q-20-8-28 2 12 12 30 6z" fill="#F6B7AD"/></g><g class="ct-ear"><path d="M166 96q38-14 42 8-16 26-48 14z" fill="#FFF6E6"/><path d="M172 102q20-8 28 2-12 12-30 6z" fill="#F6B7AD"/></g>${bean('#FFFAF0', '#FFE3D6', '#C9A98A')}
    <path d="M22 134C22 76 54 44 100 44c12 30 2 74-26 88-22 10-44 8-52 2z" fill="#A06A4C"/><path d="M178 190q-34-4-30 26t30 30z" fill="#8A5A44"/><path d="M86 46q14-20 28 0-4 18-14 20-10-2-14-20z" fill="#7B4F3B"/>${eyes(104)}
    <ellipse cx="100" cy="152" rx="50" ry="32" fill="#F9BDB2"/><ellipse cx="82" cy="142" rx="5.5" ry="7.5" fill="#C06F66"/><ellipse cx="118" cy="142" rx="5.5" ry="7.5" fill="#C06F66"/>${mouth(160, 14, 10)}${paws('#FFF3E0', '#6B4638')}`},
  cat: {low: 40, art: `${both('<g class="ct-ear"><path d="M31 98Q20 40 32 20q30 10 50 34z" fill="#F0984A"/><path d="M36 74q-2-24 4-34 16 6 24 18z" fill="#F8B9AE"/></g>')}${bean('#F7AA5E', '#FFE7C6', '#C9651F')}
    <path d="M100 46v24M80 50l5 18M120 50l-5 18M24 160l22 6M23 180l20 3M176 160l-22 6M177 180l-20 3" stroke="#D9772B" stroke-width="8" stroke-linecap="round"/><ellipse cx="86" cy="142" rx="21" ry="17" fill="#FFF3DF"/><ellipse cx="114" cy="142" rx="21" ry="17" fill="#FFF3DF"/><path d="M91 126h18l-9 10z" fill="#E9737E" stroke="#E9737E" stroke-width="5" stroke-linejoin="round"/>
    <path d="M52 138 24 133M52 146l-28 4M148 138l28-5M148 146l28 4" stroke="#FFF3DF" stroke-width="3.5" stroke-linecap="round"/>${eyes(106)}${mouth(142, 13, 10)}${paws('#F0984A', '#FFE7C6')}`},
  sheep: {low: 34, art: `<g class="ct-ear"><path d="M42 104Q0 92-6 114q16 24 50 10z" fill="#D9A98C"/></g><g class="ct-ear"><path d="M158 104q42-12 48 10-16 24-50 10z" fill="#D9A98C"/></g>
    <g fill="#F3E9DA"><circle cx="30" cy="160" r="24"/><circle cx="170" cy="160" r="24"/><circle cx="26" cy="204" r="26"/><circle cx="174" cy="204" r="26"/><circle cx="30" cy="250" r="28"/><circle cx="170" cy="250" r="28"/></g><path d="${BEAN}" fill="#FFFBF2"/><path d="M42 122c0-40 24-58 58-58s58 18 58 58c0 38-24 60-58 60s-58-22-58-60z" fill="#F4CFB2"/>
    <g fill="#FFFBF2"><circle cx="46" cy="84" r="24"/><circle cx="154" cy="84" r="24"/><circle cx="68" cy="58" r="26"/><circle cx="132" cy="58" r="26"/><circle cx="100" cy="50" r="28"/><circle cx="82" cy="76" r="18"/><circle cx="118" cy="76" r="18"/></g><path d="M62 52q8-10 18-6M104 38q12-2 16 8M40 84q2-10 10-12" fill="none" stroke="#E6D8C2" stroke-width="5" stroke-linecap="round"/>
    ${eyes(116, 28)}${cheeks(140, 40, '#F08A7E')}<path d="M90 134q10-7 20 0-3 10-10 10t-10-10z" fill="#D98B80"/>${mouth(150, 11, 9)}${paws('#F3E9DA', '#C99478')}`},
  dog: {low: 40, art: `${bean('#F6E0BE', '#FFF6E2', '#C69558')}<path d="M100 44c46 0 78 32 78 90 0 6-10 12-26 8-28-8-44-50-52-98z" fill="#C98D55"/><path d="M52 194q48 26 96 0" fill="none" stroke="#E2574C" stroke-width="14" stroke-linecap="round"/><circle cx="100" cy="212" r="12" fill="#FFC83D"/><circle cx="97" cy="209" r="4" fill="#fff" opacity=".7"/>
    ${both('<g class="ct-ear"><path d="M52 54C16 48-6 84 2 128c4 22 30 22 36 2 6-22 8-44 26-62z" fill="#A66A3C"/></g>')}${cheeks(142, 54, '#F29A7E')}<ellipse cx="100" cy="144" rx="33" ry="25" fill="#FFFAF0"/><ellipse cx="100" cy="129" rx="12" ry="9" fill="${INK}"/><ellipse cx="97" cy="126" rx="4" ry="2.2" fill="#fff" opacity=".6"/>${eyes(108)}${mouth(145, 13, 12)}${paws('#EBCD9F')}`},
};

const svg = (box, html, cls = '') => `<svg viewBox="${box}" class="${cls}" aria-hidden="true" focusable="false">${html}</svg>`;
const flowerArt = (color, turn = 0) => svg('0 0 60 80', `<path d="M30 78q-3-22 0-42" fill="none" stroke="#3F9A54" stroke-width="5" stroke-linecap="round"/><path d="M30 66q-18 0-20-14 18-2 20 14zM30 60q16-2 18-15-16 0-18 15z" fill="#57B565"/><g class="ct-bloom" transform="rotate(${turn} 30 26)">${[0, 72, 144, 216, 288].map((at) => `<ellipse cx="30" cy="13" rx="10" ry="12" transform="rotate(${at} 30 26)" fill="${color}"/>`).join('')}<circle cx="30" cy="26" r="8.5" fill="${color === '#FFC83D' ? '#F08A3C' : '#FFD34D'}"/><circle cx="28" cy="24" r="3" fill="#fff" opacity=".55"/></g>`);
const starArt = svg('0 0 50 50', '<path d="M25 4l6 13.5 14.5 1.5-10.8 9.8 3 14.2L25 35.7 12.3 43l3-14.2L4.5 19 19 17.5z" fill="#FFE27A" stroke="#FFE27A" stroke-width="5" stroke-linejoin="round"/><circle cx="20" cy="24" r="2" fill="#8A6420"/><circle cx="30" cy="24" r="2" fill="#8A6420"/><path d="M21.5 29q3.5 3 7 0" fill="none" stroke="#8A6420" stroke-width="2" stroke-linecap="round"/>');
const birdArt = (color, deep) => svg('0 0 80 64', `<path d="M14 34 0 24l2 18z" fill="${deep}"/><ellipse cx="38" cy="36" rx="27" ry="22" fill="${color}"/><path d="M62 30l16 6-16 7z" fill="#F7942F"/><ellipse cx="42" cy="46" rx="16" ry="10" fill="#fff" opacity=".55"/><circle cx="52" cy="28" r="4.5" fill="${INK}"/><circle cx="53.5" cy="26.5" r="1.6" fill="#fff"/><path class="ct-wing" d="M44 34Q28 2 12 12q-2 24 32 22z" fill="${deep}"/>`);
const treeArt = svg('0 0 120 160', '<path d="M52 158q6-40 2-66h14q-4 26 2 66z" fill="#8A5A3C"/><g class="ct-leaf-b"><circle cx="34" cy="78" r="27"/><circle cx="86" cy="78" r="27"/><circle cx="60" cy="88" r="28"/></g><g class="ct-leaf"><circle cx="60" cy="38" r="33"/><circle cx="36" cy="62" r="27"/><circle cx="84" cy="62" r="27"/><circle cx="60" cy="70" r="28"/></g><g class="ct-leaf-l"><circle cx="48" cy="28" r="9"/><circle cx="30" cy="54" r="6"/><circle cx="76" cy="50" r="7"/></g>');
const bushArt = svg('0 0 120 60', '<g class="ct-leaf-b"><circle cx="24" cy="42" r="20"/><circle cx="96" cy="42" r="20"/></g><g class="ct-leaf"><circle cx="46" cy="32" r="24"/><circle cx="76" cy="34" r="23"/><rect x="8" y="40" width="104" height="20" rx="10"/></g><g class="ct-leaf-l"><circle cx="38" cy="22" r="6"/><circle cx="72" cy="24" r="5"/></g>');
const cloudArt = svg('0 0 160 90', '<path d="M34 84a28 28 0 0 1-4-55A40 40 0 0 1 104 22a31 31 0 0 1 22 62z" fill="#fff"/><path d="M34 84a28 28 0 0 1-24-14c30 10 96 10 140-6a31 31 0 0 1-24 20z" fill="#D7ECF6"/>');
const tuftArt = svg('0 0 60 34', '<path class="ct-blade" d="M9 28Q8 14 2 6q14 6 16 20Q20 10 28 0q2 14 0 25Q34 12 46 8q-9 10-8 20-14 9-29 0z"/>');
const sunArt = svg('0 0 200 200', `<g class="ct-rays" fill="#FFD66B">${Array.from({length: 12}, (_, i) => `<path d="M88 34 100 4l12 30z" stroke="#FFD66B" stroke-width="6" stroke-linejoin="round" transform="rotate(${i * 30} 100 100)"/>`).join('')}</g><circle cx="100" cy="100" r="60" fill="#FFC93C"/><path d="M100 40a60 60 0 0 1 0 120 72 72 0 0 0 0-120z" fill="#F7A928" opacity=".45"/><g class="ct-blink"><circle cx="80" cy="94" r="7" fill="${INK}"/><circle cx="120" cy="94" r="7" fill="${INK}"/><circle cx="82.5" cy="91.5" r="2.6" fill="#fff"/><circle cx="122.5" cy="91.5" r="2.6" fill="#fff"/></g><g fill="#F2793E" opacity=".5"><ellipse cx="66" cy="110" rx="10" ry="7"/><ellipse cx="134" cy="110" rx="10" ry="7"/></g><path d="M86 112q14 15 28 0" fill="none" stroke="${INK}" stroke-width="5" stroke-linecap="round"/>`);
const moonArt = svg('0 0 200 200', `<circle cx="100" cy="100" r="86" fill="#FFF3C4" opacity=".14"/><circle cx="100" cy="100" r="62" fill="#FFF1C2"/><path d="M100 38a62 62 0 0 1 0 124 78 78 0 0 0 0-124z" fill="#EBCF8C" opacity=".55"/><g fill="#EBD394"><circle cx="72" cy="66" r="9"/><circle cx="128" cy="140" r="8"/><circle cx="134" cy="72" r="5"/></g><g fill="none" stroke="#7A5E32" stroke-width="5" stroke-linecap="round"><path d="M68 100q10 9 20 0M112 100q10 9 20 0M90 120q10 8 20 0"/></g><g fill="#F2A07E" opacity=".5"><ellipse cx="62" cy="116" rx="9" ry="6"/><ellipse cx="138" cy="116" rx="9" ry="6"/></g>`);
const rainbowArt = svg('0 0 400 210', ['#F2695C', '#F9A03F', '#FFD84D', '#6CC66A', '#4FB0E6', '#9A7BE0'].map((color, i) => `<path pathLength="1" d="M${14 + i * 15} 214a${186 - i * 15} ${186 - i * 15} 0 0 1 ${372 - i * 30} 0" fill="none" stroke="${color}" stroke-width="16"/>`).join(''));
const hill = (cls, d) => `<svg class="ct-hill ${cls}" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`;
const TUFTS = [[7, 22], [24, 9], [46, 16], [71, 8], [93, 20], [14, 48], [38, 38], [62, 44], [88, 50], [5, 76], [30, 70], [54, 82], [79, 74], [96, 88], [18, 94], [68, 96]];
const TREES = [[8, 1], [27, 0.62], [96, 0.9]];
const PLANTED = [[0.12, 0.3], [0.56, 0.26], [0.9, 0.4], [0.2, 0.86], [0.44, 0.93]];
const BUSHES = [[0, 0.8], [66, 0.7], [79, 0.5]];

const SCENE = `
  <div class="ct-sky"></div><div class="ct-dark"></div><div class="ct-stars"></div>
  <div class="ct-rainbow">${rainbowArt}</div><div class="ct-sun">${sunArt}</div>
  <div class="ct-cloud" data-n="0">${cloudArt}</div><div class="ct-cloud" data-n="1">${cloudArt}</div>
  ${hill('is-far', 'M0 46C14 18 30 10 46 30s30 18 54-12v82H0z')}${hill('is-mid', 'M0 34C20 46 34 40 50 22s34-20 50-2v80H0z')}
  <div class="ct-woods"></div>
  ${hill('is-near', 'M0 6C22 1 42 2 60 5s28 4 40-2v97H0z')}${hill('is-lap', 'M0 24C30 6 60 8 100 26v74H0z')}
  <div class="ct-ground"></div><div class="ct-shade"></div><div class="ct-moon">${moonArt}</div><div class="ct-fx"></div>
  <div class="ct-word" aria-live="polite"><b><i class="ct-sounds"></i><span class="ct-hanzi"></span><i class="ct-english" lang="en"></i></b></div>
  <button type="button" class="ct-lang" aria-label="Hold to change the language"><svg viewBox="0 0 56 56" aria-hidden="true" focusable="false"><circle cx="28" cy="28" r="25" pathLength="1"/></svg><b></b></button>`;

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const between = (low, high) => low + Math.random() * (high - low);
const kept = (key) => { try { return localStorage.getItem(key); } catch { return null; } };

function speaker(isMuted) {
  let ctx = null;
  let master = null;
  let spoke = false;
  let primed = false;
  const last = new Map();
  const synth = typeof SpeechSynthesisUtterance === 'function' ? window.speechSynthesis : null;
  synth?.getVoices?.();

  function wake() {
    if (isMuted()) return;
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!ctx && Context) {
      ctx = new Context();
      master = ctx.createGain();
      master.gain.value = 0.42;
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -14;
      limiter.ratio.value = 8;
      master.connect(limiter).connect(ctx.destination);
    }
    if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
  }

  // iPhones only let a page speak later if it first spoke during a touch.
  function prime() {
    if (primed || !synth || isMuted()) return;
    primed = true;
    const empty = new SpeechSynthesisUtterance(' ');
    empty.volume = 0;
    synth.speak(empty);
  }

  function tone(pitches, {type = 'sine', delay = 0, dur = 0.3, peak = 0.3, attack = 0.012, filter = null, q = 1, wobble = 0} = {}) {
    if (!ctx || isMuted() || ctx.state === 'closed') return;
    const at = ctx.currentTime + delay;
    const glide = (param, values) => {
      param.setValueAtTime(values[0], at);
      values.slice(1).forEach((value, i) => param.linearRampToValueAtTime(value, at + dur * (i + 1) / (values.length - 1)));
    };
    const osc = ctx.createOscillator();
    osc.type = type;
    glide(osc.frequency, pitches);
    let node = osc;
    if (filter) {
      const shape = ctx.createBiquadFilter();
      shape.type = q > 1 ? 'bandpass' : 'lowpass';
      shape.Q.value = q;
      glide(shape.frequency, filter);
      node = node.connect(shape);
    }
    if (wobble) {
      const shake = ctx.createGain();
      const depth = ctx.createGain();
      const lfo = ctx.createOscillator();
      shake.gain.value = 0.55;
      depth.gain.value = 0.45;
      lfo.frequency.value = wobble;
      lfo.connect(depth).connect(shake.gain);
      lfo.start(at);
      lfo.stop(at + dur);
      node = node.connect(shake);
    }
    const level = ctx.createGain();
    level.gain.setValueAtTime(0.0001, at);
    level.gain.exponentialRampToValueAtTime(peak, at + attack);
    level.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    node.connect(level).connect(master);
    osc.start(at);
    osc.stop(at + dur + 0.02);
  }

  const note = (step, delay = 0, peak = 0.26) => {
    const pitch = SCALE[((step % SCALE.length) + SCALE.length) % SCALE.length];
    tone([pitch, pitch], {type: 'triangle', dur: 0.6, peak, delay});
    tone([pitch * 2, pitch * 2], {dur: 0.3, peak: peak * 0.25, delay});
  };
  const CALLS = {
    cow: () => tone([165, 178, 150, 118], {type: 'sawtooth', dur: 0.9, peak: 0.5, attack: 0.12, filter: [320, 780, 620, 300]}),
    pig: () => [0, 0.2].forEach((delay) => tone([190, 330, 170], {type: 'sawtooth', dur: 0.17, peak: 0.55, filter: [700, 1300, 700], q: 2.5, wobble: 42, delay})),
    bear: () => tone([128, 150, 104], {type: 'sawtooth', dur: 0.65, peak: 0.55, attack: 0.08, filter: [420, 600, 300], wobble: 22}),
    cat: () => tone([470, 690, 640, 400], {type: 'sawtooth', dur: 0.6, peak: 0.5, attack: 0.05, filter: [900, 1900, 1500, 800], q: 2.5}),
    duck: () => [0, 0.19].forEach((delay) => tone([300, 245], {type: 'sawtooth', dur: 0.15, peak: 0.7, filter: [1250, 950], q: 3, delay})),
    frog: () => [0, 0.21].forEach((delay, i) => tone([150 + i * 40, 215 + i * 50], {type: 'square', dur: 0.17, peak: 0.36, filter: [650, 1100], q: 2, wobble: 38, delay})),
    sheep: () => tone([340, 400, 370, 330], {type: 'sawtooth', dur: 0.75, peak: 0.42, attack: 0.05, filter: [800, 1500, 1200, 700], q: 2, wobble: 11}),
    dog: () => [0, 0.24].forEach((delay) => tone([260, 380, 190], {type: 'sawtooth', dur: 0.16, peak: 0.55, filter: [700, 1500, 500], delay})),
    bird: () => [0, 0.12, 0.24].forEach((delay, i) => tone([1900 + i * 160, 2600, 2100], {dur: 0.09, peak: 0.12, delay})),
  };

  return {
    wake,
    prime,
    note,
    pop: () => tone([190, 620], {dur: 0.13, peak: 0.34}),
    duck: () => tone([520, 210], {dur: 0.16, peak: 0.16}),
    boing: () => tone([240, 520, 330, 460], {type: 'triangle', dur: 0.32, peak: 0.24}),
    shaker: () => [0, 0.08, 0.16].forEach((delay) => tone([2400, 1900], {type: 'triangle', dur: 0.06, peak: 0.05, delay})),
    rain: () => Array.from({length: 7}, (_, i) => tone([900 + (i % 3) * 240, 1500 + (i % 3) * 240], {dur: 0.07, peak: 0.1, delay: i * 0.075})),
    run: (steps, gap) => steps.forEach((step, i) => note(step, i * gap, 0.22)),
    call(kind) {
      const now = performance.now();
      if (now - (last.get(kind) ?? -Infinity) < 650) return;
      last.set(kind, now);
      CALLS[kind]?.();
    },
    say(text, lang) {
      if (!synth || isMuted()) return;
      const voices = synth.getVoices?.() ?? [];
      const voice = VOICES[lang].map((wanted) => voices.find((each) => wanted.test(each.lang))).find(Boolean);
      // Better quiet than a Cantonese word read out in Mandarin.
      if (voices.length && !voice) return;
      const words = new SpeechSynthesisUtterance(text);
      words.lang = SPOKEN[lang];
      if (voice) words.voice = voice;
      words.rate = 0.85;
      spoke = true;
      synth.speak(words);
    },
    hush() { if (spoke) synth?.cancel(); },
    close() {
      if (spoke) synth?.cancel();
      const old = ctx;
      ctx = null;
      if (!old) return;
      master.gain.setTargetAtTime(0, old.currentTime, 0.06);
      setTimeout(() => old.close().catch(() => {}), 400);
    },
  };
}

// One loading screen often hands over to the next within a second, and the meadow should not start again.
const HANDOVER_MS = 3000;
let left = null;

export function mountToy(root, {muted = false} = {}) {
  const gone = new AbortController();
  const {signal} = gone;
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  const timers = new Set();
  const after = (ms, act) => {
    const id = setTimeout(() => { timers.delete(id); act(); }, ms);
    timers.add(id);
    return id;
  };
  const isMuted = () => muted || kept('cozy-kids-muted') === '1';
  const sound = speaker(isMuted);

  root.innerHTML = SCENE;
  const find = (name) => root.querySelector(`.ct-${name}`);
  const [ground, fx, card, badge, sun, moon, stars, woods] = ['ground', 'fx', 'word', 'lang', 'sun', 'moon', 'stars', 'woods'].map(find);
  const clouds = [...root.querySelectorAll('.ct-cloud')];
  const size = {w: 390, h: 700, horizon: 280, pal: 140};
  const fingers = new Map();
  let lang = LANGS.includes(kept('peekaboo-lang')) ? kept('peekaboo-lang') : 'zh';
  let up = [];
  let peeker = null;
  let flowers = [];
  let turn = 0;
  let place = 0;
  let night = false;
  let party = false;
  let touched = false;
  let lastAct = performance.now();
  let lastWiggle = lastAct;
  let lastLook = 0;
  let holding = null;
  let saying = null;
  let waiting = null;
  let step = 0;

  const add = (parent, cls, html = '') => {
    const el = document.createElement('div');
    el.className = cls;
    el.innerHTML = html;
    parent.append(el);
    return el;
  };
  const set = (el, values) => Object.entries(values).forEach(([name, value]) => el.style.setProperty(name, value));
  const move = (el, frames, ms, options = {}) => el?.animate?.(frames, {duration: ms, easing: 'ease-out', ...options});
  const fly = (el, frames, ms, options) => { move(el, frames, ms, {fill: 'forwards', ...options}); after(ms, () => el.remove()); };
  const depth = (y) => clamp((y - size.horizon) / Math.max(1, size.h - size.horizon), 0, 1);
  const scaleAt = (y) => 0.74 + depth(y) * 0.38;
  const tall = (pal) => size.pal * pal.scale * (1.24 - FRIENDS[pal.kind].low / 200);

  function measure() {
    const {width, height} = root.getBoundingClientRect();
    if (!width || !height) return;
    const wide = width > height;
    const pal = clamp(0.25 * Math.sqrt(width * height), 84, Math.min(218, height * (wide ? 0.36 : 0.3)));
    Object.assign(size, {w: width, h: height, horizon: height * (wide ? 0.46 : 0.42), pal});
    set(root, {'--hz': `${size.horizon}px`, '--pal': `${pal}px`, '--h': `${height}px`});
    for (const each of [...up, peeker]) if (each) seat(each, each.at.x * width, each.at.y * height);
  }

  function seat(pal, x, y) {
    pal.x = clamp(x, size.pal * 0.5, size.w - size.pal * 0.5);
    pal.y = clamp(y, size.horizon + size.pal * 0.34, size.h - size.pal * 0.2);
    pal.at = {x: pal.x / size.w, y: pal.y / size.h};
    pal.scale = scaleAt(pal.y);
    set(pal.el, {left: `${pal.x}px`, top: `${pal.y}px`, '--s': pal.scale, 'z-index': Math.round(pal.y)});
  }

  function nextKind() {
    while (up.some((each) => each.kind === KINDS[turn % KINDS.length])) turn += 1;
    turn += 1;
    return KINDS[(turn - 1) % KINDS.length];
  }

  function newPal(x, y, kind = nextKind()) {
    const el = add(ground, `ct-pal is-${kind}`, `<div class="ct-hole"></div><div class="ct-mask"><div class="ct-rise"><div class="ct-hop">${svg('0 0 200 240', FRIENDS[kind].art, 'ct-art')}<div class="ct-crown">${flowerArt(PETALS[turn % PETALS.length])}</div></div></div></div><div class="ct-lip">${tuftArt}${tuftArt}${tuftArt}</div>`);
    const pal = {kind, el, hop: el.querySelector('.ct-hop'), note: KINDS.indexOf(kind), pokes: 0, awake: 0};
    el.classList.toggle('is-asleep', night);
    seat(pal, x, y);
    flowers.filter(({at}) => covers(pal, at.x, at.y)).forEach(wilt);
    void el.offsetWidth;
    return pal;
  }

  const hides = (pal, x, y) => Math.abs(pal.x - x) < size.pal * 0.8 && y < pal.y && y > pal.y - tall(pal) * 1.3;

  function freeSpot() {
    let best = null;
    for (let i = 0; i < 24; i += 1) {
      const x = between(size.pal * 0.55, size.w - size.pal * 0.55);
      const y = between(size.horizon + size.pal * 0.5, size.h - size.pal * 0.2);
      const room = up.reduce((least, pal) => Math.min(least, Math.hypot(pal.x - x, (pal.y - y) * 1.3) * (hides(pal, x, y) ? 0.4 : 1)), Infinity);
      if (!best || room > best.room) best = {x, y, room};
    }
    return best;
  }

  const most = () => clamp(Math.round((size.w * (size.h - size.horizon)) / (size.pal * size.pal * 1.9)), 4, 7);

  function peek(spot = freeSpot()) {
    if (peeker || party || up.length >= most()) return;
    peeker = newPal(spot.x, spot.y);
    peeker.el.classList.add('is-peek');
  }

  function dive(pal) {
    pal.el.classList.remove('is-up', 'is-peek', 'is-calling');
    after(500, () => pal.el.remove());
  }

  function dirt(x, y, scale) {
    for (let i = 0; i < 8; i += 1) {
      const bit = add(fx, i % 3 ? 'ct-bit is-grass' : 'ct-bit');
      const side = (i / 7 - 0.5) * 2;
      set(bit, {left: `${x}px`, top: `${y}px`});
      const [far, high] = [side * size.pal * 0.62 * scale, -size.pal * (0.34 + (i % 3) * 0.14) * scale];
      fly(bit, [{transform: 'translate(-50%,-50%) scale(1)'}, {transform: `translate(${far * 0.7}px,${high}px) rotate(${side * 160}deg) scale(1.1)`, offset: 0.45}, {transform: `translate(${far}px,${size.pal * 0.08}px) rotate(${side * 320}deg) scale(.5)`, opacity: 0}], 620);
    }
  }

  function petals(x, y, count = 7) {
    for (let i = 0; i < count; i += 1) {
      const petal = add(fx, 'ct-petal');
      const angle = (i / count) * Math.PI * 2 + 0.4;
      const reach = size.pal * between(0.42, 0.62);
      set(petal, {left: `${x}px`, top: `${y}px`, '--c': PETALS[(i + step) % PETALS.length]});
      fly(petal, [{transform: 'translate(-50%,-50%) scale(.3)', opacity: 1}, {transform: `translate(${Math.cos(angle) * reach}px,${Math.sin(angle) * reach}px) rotate(${i * 70}deg) scale(1)`, opacity: 1, offset: 0.6}, {transform: `translate(${Math.cos(angle) * reach * 1.15}px,${Math.sin(angle) * reach + 26}px) rotate(${i * 110}deg) scale(.6)`, opacity: 0}], 820);
    }
  }

  function sing(pal, ms = 900) {
    pal.el.classList.add('is-calling');
    clearTimeout(pal.quiet);
    pal.quiet = after(ms, () => pal.el.classList.remove('is-calling'));
  }

  function rouse(pal) {
    if (!night) return;
    pal.el.classList.remove('is-asleep');
    clearTimeout(pal.awake);
    pal.awake = after(2600, () => { if (night) pal.el.classList.add('is-asleep'); });
  }

  const above = (pal) => () => ({x: pal.x, y: pal.y - tall(pal) - 8});

  function write(name) {
    const [text, sounds] = WORDS[name][lang];
    const [first, main, last] = card.firstElementChild.children;
    first.textContent = sounds ?? '';
    main.textContent = text;
    main.lang = SCRIPT[lang];
    last.textContent = lang === 'en' ? '' : WORDS[name].en[0];
    return text;
  }

  // One word at a time. A word is never cut off, and only the newest waits its turn.
  function say(name, spot, lead = 0) {
    if (saying) {
      waiting = saying.name === name ? null : [name, spot];
      return;
    }
    saying = {name};
    after(lead, () => {
      const text = write(name);
      const at = spot();
      const [w, h] = [card.offsetWidth, card.offsetHeight];
      // The progress card grows when it has more to say, and a word never goes under it or over whoever it names.
      const top = (root.parentElement?.querySelector('.cozy-load-head')?.offsetHeight || 60) + 20;
      const fits = at.y - h >= top;
      const aside = fits || at.low ? 0 : (size.pal * 0.55 + w / 2) * (at.x > size.w / 2 ? -1 : 1);
      set(card, {left: `${clamp(at.x + aside - w / 2, 8, Math.max(8, size.w - w - 8))}px`, top: `${fits || !at.low ? Math.max(top, at.y - h) : at.low}px`});
      card.classList.add('is-on');
      if (touched) sound.say(text, lang);
      clearTimeout(card.leaving);
      card.leaving = after(CARD_MS, () => card.classList.remove('is-on'));
      after(SAID_MS, () => {
        saying = null;
        if (!waiting) return;
        const next = waiting;
        waiting = null;
        say(...next);
      });
    });
  }

  function popUp(x, y) {
    let pal = peeker;
    if (pal && Math.hypot(pal.x - x, pal.y - size.pal * 0.3 - y) > size.pal * 0.95) {
      turn -= 1;
      dive(pal);
      pal = null;
    }
    peeker = null;
    pal ??= newPal(x, y + size.pal * 0.42 * scaleAt(y));
    up.push(pal);
    pal.el.classList.remove('is-peek');
    pal.el.classList.add('is-up');
    step += 1;
    sound.pop();
    sound.note(pal.note, 0.07);
    dirt(pal.x, pal.y, pal.scale);
    sing(pal, 1250);
    after(170, () => sound.call(pal.kind));
    say(pal.kind, above(pal), 420);
    rouse(pal);
    if (up.length >= most()) after(1900, celebrate);
    else after(PEEK_MS, peek);
    return pal;
  }

  const REACTIONS = [
    [[{transform: 'none'}, {transform: 'scale(1.1,.84)', offset: 0.16}, {transform: 'translateY(-22%) scale(.94,1.08)', offset: 0.46}, {transform: 'scale(1.08,.9)', offset: 0.78}, {transform: 'none'}], 620],
    [[{transform: 'none'}, {transform: 'rotate(-13deg)', offset: 0.2}, {transform: 'rotate(12deg)', offset: 0.48}, {transform: 'rotate(-7deg)', offset: 0.74}, {transform: 'none'}], 760],
    [[{transform: 'none'}, {transform: 'scale(1.2,.66)', offset: 0.26}, {transform: 'scale(.88,1.16)', offset: 0.56}, {transform: 'scale(1.05,.95)', offset: 0.8}, {transform: 'none'}], 660],
    [[{transform: 'none'}, {transform: 'translateY(-26%) rotate(180deg) scale(.94)', offset: 0.5}, {transform: 'rotate(360deg)'}], 760],
  ];
  function react(pal, kind = pal.pokes) {
    const [frames, ms] = REACTIONS[calm ? 2 : kind % REACTIONS.length];
    pal.dancing?.cancel();
    pal.dancing = move(pal.hop, calm ? [{transform: 'none'}, {transform: 'scale(1.04,.96)'}, {transform: 'none'}] : frames, ms, {easing: 'ease-in-out'});
  }

  function poke(pal) {
    react(pal);
    pal.pokes += 1;
    step += 1;
    rouse(pal);
    sing(pal);
    sound.boing();
    sound.note(pal.note + pal.pokes, 0.05);
    after(140, () => sound.call(pal.kind));
    petals(pal.x, pal.y - tall(pal) * 0.6);
    pal.el.classList.toggle('has-crown', pal.pokes % 4 > 1);
    say(pal.kind, above(pal), 380);
  }

  function bloom(x, y, {speak = true, quiet = false} = {}) {
    const at = {x: clamp(x, 14, size.w - 14), y: clamp(y, size.horizon + 12, size.h - 8)};
    const el = add(ground, 'ct-flower', flowerArt(PETALS[step % PETALS.length], (step * 37) % 72));
    step += 1;
    set(el, {left: `${at.x}px`, top: `${at.y}px`, '--s': scaleAt(at.y), 'z-index': Math.round(at.y)});
    move(el.firstElementChild, calm ? [{opacity: 0}, {opacity: 1}] : [{transform: 'scale(0)'}, {transform: 'scale(1.25,.9)', offset: 0.55}, {transform: 'scale(.94,1.08)', offset: 0.78}, {transform: 'none'}], 520);
    if (!quiet) sound.note(step);
    flowers.push({el, at});
    if (flowers.length > MAX_FLOWERS) wilt(flowers[0]);
    if (speak && !saying) say('flower', () => ({x: at.x, y: at.y - size.pal * 0.5}), 200);
  }

  function wilt(flower) {
    const {el} = flower;
    flowers = flowers.filter((each) => each !== flower);
    move(el.firstElementChild, [{transform: 'none', opacity: 1}, {transform: 'scale(.2)', opacity: 0}], 420, {fill: 'forwards'});
    after(420, () => el.remove());
  }

  function bird(x, y) {
    const [color, deep] = [['#5BB8EE', '#2F8FCB'], ['#FF8C7A', '#DD5D50'], ['#FFD24A', '#EBA41F']][step % 3];
    step += 1;
    const el = add(fx, 'ct-bird', birdArt(color, deep));
    const way = x > size.w / 2 ? -1 : 1;
    set(el, {left: `${x}px`, top: `${y}px`});
    const at = (dx, dy, s) => `translate(-50%,-50%) translate(${dx * way}px,${dy}px) scale(${s * way},${s})`;
    fly(el, [{transform: at(0, 0, 0.2)}, {transform: at(0, -10, 1.15), offset: 0.14}, {transform: at(6, 0, 1), offset: 0.34}, {transform: at(size.w * 0.45, 26, 1), offset: 0.66}, {transform: at(size.w * 1.1, -50, 0.85)}], 3000, {easing: 'ease-in-out'});
    petals(x, y, 5);
    sound.pop();
    sound.call('bird');
    say('bird', () => ({x, y: y - size.pal * 0.34, low: y + size.pal * 0.34}), 250);
  }

  function star(x, y) {
    const el = add(stars, 'ct-star', starArt);
    step += 1;
    set(el, {left: `${x}px`, top: `${y}px`, '--t': `${-between(0, 3)}s`});
    move(el, [{transform: 'translate(-50%,-50%) scale(0) rotate(-120deg)'}, {transform: 'translate(-50%,-50%) scale(1.5) rotate(20deg)', offset: 0.6}, {transform: 'translate(-50%,-50%) scale(1)'}], 520);
    while (stars.children.length > MAX_STARS) stars.firstChild.remove();
    sound.note(step + 2);
    if (!saying) say('star', () => ({x, y: y - size.pal * 0.2, low: y + size.pal * 0.2}), 200);
  }

  function rain(cloud, rect) {
    move(cloud.firstElementChild, [{transform: 'none'}, {transform: 'scale(1.18,.72)', offset: 0.3}, {transform: 'scale(.94,1.1)', offset: 0.65}, {transform: 'none'}], 620);
    sound.rain();
    const [left, width, top] = [rect.x, rect.width, rect.y + rect.height * 0.8];
    const floor = size.horizon + size.pal * 0.45;
    for (let i = 0; i < 9; i += 1) {
      const drop = add(fx, 'ct-drop');
      set(drop, {left: `${left + width * (0.16 + 0.085 * i)}px`, top: `${top}px`});
      fly(drop, [{transform: 'scale(.4)', opacity: 0}, {transform: 'none', opacity: 1, offset: 0.15}, {transform: `translateY(${floor - top}px)`, opacity: 1}], 620 + (i % 4) * 90, {easing: 'ease-in'});
    }
    [0.22, 0.5, 0.78].forEach((part, i) => after(640 + i * 130, () => bloom(left + width * part, floor + (i % 2) * size.pal * 0.3, {speak: i === 1})));
  }

  function shake(tree) {
    const rect = inside(tree);
    move(tree.firstElementChild, [{transform: 'none'}, {transform: 'rotate(-7deg)', offset: 0.2}, {transform: 'rotate(6deg)', offset: 0.45}, {transform: 'rotate(-4deg)', offset: 0.7}, {transform: 'none'}], 700);
    sound.shaker();
    sound.note(step);
    for (let i = 0; i < 7; i += 1) {
      const leaf = add(fx, 'ct-leaflet');
      set(leaf, {left: `${rect.x + rect.width * (0.14 + i * 0.12)}px`, top: `${rect.y + rect.height * 0.4}px`});
      fly(leaf, [{transform: 'none', opacity: 1}, {transform: `translate(${(i % 2 ? 1 : -1) * 16}px,${rect.height * 0.3}px) rotate(120deg)`, opacity: 1, offset: 0.5}, {transform: `translate(${(i % 2 ? -1 : 1) * 10}px,${rect.height * 0.66}px) rotate(260deg)`, opacity: 0}], 1100 + (i % 3) * 160, {easing: 'linear'});
    }
    step += 1;
    say('tree', () => ({x: rect.x + rect.width / 2, y: rect.y}), 200);
  }

  function setNight(next, quiet = false) {
    if (night === next) return;
    night = next;
    root.classList.toggle('is-night', night);
    peeker?.el.classList.toggle('is-asleep', night);
    if (!quiet) sound.run(night ? [4, 2, 0] : [0, 2, 4], night ? 0.2 : 0.12);
    up.forEach((pal, i) => after(night ? 700 + i * 180 : 150 + i * 120, () => {
      pal.el.classList.toggle('is-asleep', night);
      if (!night) react(pal, 0);
    }));
    if (night && !quiet) say('moon', () => ({x: moon.offsetLeft + moon.offsetWidth / 2, y: 0, low: moon.offsetTop + moon.offsetHeight * 0.96}), 500);
    else for (const each of Array.from(stars.children)) fly(each, [{opacity: 1}, {opacity: 0}], 500);
  }

  // Everyone is up: a rainbow and a dance, then the next meadow in new colours.
  function celebrate() {
    if (party) return;
    party = true;
    if (night) setNight(false, true);
    root.classList.add('is-party');
    sound.run([0, 1, 2, 3, 4, 5], 0.09);
    const line = [...up].sort((a, b) => a.x - b.x);
    for (let round = 0; round < 4; round += 1) {
      line.forEach((pal, i) => after(700 + round * 1050 + i * 130, () => {
        react(pal, round % 2);
        sing(pal, 420);
        sound.note(i + round, 0, 0.18);
      }));
    }
    if (!calm) for (let i = 0; i < 26; i += 1) after(300 + i * 130, () => {
      const petal = add(fx, 'ct-petal');
      set(petal, {left: `${between(0, size.w)}px`, top: '-20px', '--c': PETALS[i % PETALS.length]});
      fly(petal, [{transform: 'none', opacity: 1}, {transform: `translate(${between(-60, 60)}px,${size.h * 0.86}px) rotate(${between(200, 700)}deg)`, opacity: 0.9}], between(2200, 3200), {easing: 'linear'});
    });
    after(PARTY_MS, () => {
      const leaving = up;
      up = [];
      leaving.forEach((pal, i) => after(i * 130, () => { sound.duck(); dive(pal); }));
      flowers.forEach((each, i) => after(200 + i * 24, () => wilt(each)));
      place = (place + 1) % PLACES;
      root.dataset.place = place;
      root.classList.remove('is-party');
      after(leaving.length * 130 + 420, () => { party = false; lastAct = performance.now(); greet(); });
    });
  }

  const plant = () => PLANTED.forEach(([x, y]) => bloom(x * size.w, size.horizon + y * (size.h - size.horizon), {speak: false, quiet: true}));

  function greet() {
    plant();
    const spot = freeSpot();
    const pal = newPal(spot.x, spot.y);
    up.push(pal);
    pal.el.classList.add('is-up');
    after(500, peek);
  }

  function look(x, y) {
    for (const pal of [...up, peeker]) {
      if (!pal) continue;
      const [dx, dy] = [x - pal.x, y - (pal.y - tall(pal) * 0.62)];
      const far = Math.hypot(dx, dy) || 1;
      const reach = Math.min(5, far / 24);
      set(pal.el, {'--ex': `${(dx / far) * reach}px`, '--ey': `${(dy / far) * reach}px`});
    }
  }

  const inside = (el) => {
    const [own, all] = [el.getBoundingClientRect(), root.getBoundingClientRect()];
    return {x: own.x - all.x, y: own.y - all.y, width: own.width, height: own.height};
  };
  const within = ({x, y, width, height}, px, py, pad = 0) => width > 0 && px > x - pad && px < x + width + pad && py > y - pad && py < y + height + pad;
  const point = (event) => {
    const rect = root.getBoundingClientRect();
    return {x: event.clientX - rect.left, y: event.clientY - rect.top};
  };
  const palAt = (x, y, pad = 1) => [...up].sort((a, b) => b.y - a.y).find((pal) => Math.abs(x - pal.x) < size.pal * 0.5 * pal.scale * pad && y < pal.y + 16 && y > pal.y - tall(pal) * pad);

  // A flower here would grow up in front of somebody's face.
  const covers = (pal, x, y) => Math.abs(x - pal.x) < size.pal * 0.62 * pal.scale && y > pal.y - tall(pal) && y < pal.y + size.pal * 0.5;
  const inFront = (x, y) => [...up, peeker].some((pal) => pal && covers(pal, x, y));

  function touch(x, y) {
    const pal = palAt(x, y, 1.12);
    if (pal) return poke(pal);
    if (within(inside(night ? moon : sun), x, y, 12)) return setNight(!night);
    const tree = [...woods.querySelectorAll('.ct-tree')].find((each) => within(inside(each), x, y));
    if (tree) return shake(tree);
    if (y > size.horizon - 8) return party || up.length >= most() ? bloom(x, y) : popUp(x, y);
    const cloud = clouds.find((each) => within(inside(each), x, y, 8));
    if (cloud) return rain(cloud, inside(cloud));
    return night ? star(x, y) : bird(x, y);
  }

  function letGo(pointer) {
    if (holding?.pointer !== pointer) return null;
    const {x, y} = holding;
    clearTimeout(holding.timer);
    holding = null;
    badge.classList.remove('is-holding');
    return {x, y};
  }

  function showLang() {
    const next = LANGS[(LANGS.indexOf(lang) + 1) % LANGS.length];
    badge.lastElementChild.textContent = BADGE[lang];
    badge.lastElementChild.dataset.next = BADGE[next];
  }

  function nextLang() {
    lang = LANGS[(LANGS.indexOf(lang) + 1) % LANGS.length];
    try { localStorage.setItem('peekaboo-lang', lang); } catch { /* private window */ }
    waiting = null;
    showLang();
    const pal = up.at(-1);
    if (pal) poke(pal);
  }

  root.addEventListener('pointerdown', (event) => {
    const {x, y} = point(event);
    touched = true;
    lastAct = performance.now();
    sound.wake();
    sound.prime();
    if (event.target.closest?.('.ct-lang')) {
      const secondary = event.isPrimary === false && (Boolean(event.pointerType) || event.pointerId !== 0);
      if (holding || secondary) return;
      holding = {pointer: event.pointerId, x, y, timer: setTimeout(() => { letGo(event.pointerId); nextLang(); }, HOLD_MS)};
      badge.classList.add('is-holding');
      return;
    }
    fingers.set(event.pointerId, {x, y, over: palAt(x, y), spoke: false});
    look(x, y);
    touch(x, y);
  }, {signal});

  root.addEventListener('pointermove', (event) => {
    const {x, y} = point(event);
    if (holding?.pointer === event.pointerId && Math.hypot(x - holding.x, y - holding.y) > 40) {
      letGo(event.pointerId);
    }
    const now = performance.now();
    if (now - lastLook > 60) { lastLook = now; look(x, y); }
    const finger = fingers.get(event.pointerId);
    if (!finger || Math.hypot(x - finger.x, y - finger.y) < DRAG_STEP) return;
    lastAct = now;
    Object.assign(finger, {x, y});
    const over = palAt(x, y);
    if (over && over !== finger.over) poke(over);
    else if (!over && inFront(x, y)) petals(x, y, 3);
    else if (!over && y > size.horizon) { bloom(x, y, {speak: !finger.spoke}); finger.spoke = true; }
    else if (!over && night) star(x, y);
    else if (!over) petals(x, y, 3);
    finger.over = over;
  }, {signal});

  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, (event) => {
    sound.wake();
    if (type === 'pointerup' && touched) sound.prime();
    fingers.delete(event.pointerId);
    const tapped = letGo(event.pointerId);
    if (tapped && type === 'pointerup') touch(tapped.x, tapped.y);
  }, {signal});
  const cancelHold = () => { if (holding) letGo(holding.pointer); };
  window.addEventListener('blur', cancelHold, {signal});
  document.addEventListener('visibilitychange', cancelHold, {signal});
  root.addEventListener('contextmenu', (event) => event.preventDefault(), {signal});
  badge.addEventListener('click', (event) => { if (event.detail === 0) nextLang(); }, {signal});
  root.addEventListener('keydown', (event) => {
    if (event.target !== root || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    touched = true;
    lastAct = performance.now();
    sound.wake();
    if (party || up.length >= most()) poke(up[step % up.length]);
    else { const spot = peeker ?? freeSpot(); popUp(spot.x, spot.y - size.pal * 0.3); }
  }, {signal});

  // Nobody has touched it for a while: the hidden friend wriggles, then comes up by itself.
  const idle = setInterval(() => {
    const now = performance.now();
    if (document.hidden || party || now - lastAct < WIGGLE_MS) return;
    if (now - lastAct > ALONE_MS && !night && peeker) {
      lastAct = now;
      popUp(peeker.x, peeker.y - size.pal * 0.3);
    } else if (peeker && now - lastWiggle > 1900) {
      lastWiggle = now;
      if (!calm) move(peeker.hop, [{transform: 'none'}, {transform: 'translateY(-9%) rotate(-5deg)', offset: 0.25}, {transform: 'translateY(-4%) rotate(5deg)', offset: 0.5}, {transform: 'translateY(-10%) rotate(-3deg)', offset: 0.75}, {transform: 'none'}], 900);
      look(peeker.x + between(-160, 160), peeker.y - between(0, 200));
    } else if (night && now - lastAct > ALONE_MS * 3) {
      lastAct = now;
      setNight(false, true);
    }
  }, 400);

  root.dataset.place = place;
  TREES.forEach(([x, scale]) => set(add(woods, 'ct-tree', treeArt), {left: `${x}%`, '--s': scale}));
  BUSHES.forEach(([x, scale]) => set(add(woods, 'ct-bush', bushArt), {left: `${x}%`, '--s': scale}));
  TUFTS.forEach(([x, y], i) => set(add(ground, i % 4 === 1 ? 'ct-tuft has-daisy' : 'ct-tuft', tuftArt), {left: `${x}%`, '--y': y / 100, '--s': 0.6 + y / 160}));
  measure();
  showLang();
  const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
  sizes?.observe(root);
  const before = left && performance.now() - left.when < HANDOVER_MS ? left : null;
  left = null;
  if (before) {
    root.classList.add('is-back');
    ({turn, step, place, touched} = before);
    root.dataset.place = place;
    for (const {kind, at} of before.friends) {
      const pal = newPal(at.x * size.w, at.y * size.h, kind);
      up.push(pal);
      pal.el.classList.add('is-up');
    }
    if (before.night) setNight(true, true);
    if (up.length < most()) peek();
    else after(1200, celebrate);
  } else {
    plant();
    const first = newPal(size.w * 0.31, size.horizon + (size.h - size.horizon) * 0.52);
    up.push(first);
    after(calm ? 0 : 200, () => first.el.classList.add('is-up'));
    peek({x: size.w * 0.72, y: size.horizon + (size.h - size.horizon) * 0.74});
  }
  root.classList.toggle('is-calm', calm);

  return {
    mute(next) {
      muted = next;
      if (next) sound.hush();
    },
    destroy() {
      if (up.length) left = {when: performance.now(), turn, step, place, touched, night, friends: up.map(({kind, at}) => ({kind, at}))};
      gone.abort();
      sizes?.disconnect();
      clearInterval(idle);
      clearTimeout(holding?.timer);
      timers.forEach(clearTimeout);
      sound.close();
      root.replaceChildren();
    },
  };
}
