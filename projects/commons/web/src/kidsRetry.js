import {generate} from 'lean-qr/nano';
import {toSvgPath} from 'lean-qr/extras/svg';

// This screen also runs before React, fonts, images or the main stylesheet have loaded.
const meadow = `<svg aria-hidden="true" viewBox="0 0 500 125" preserveAspectRatio="none" style="position:absolute;bottom:0;left:0;width:100%;max-width:none;height:20%">
  <path fill="#b6de99" d="M0 17Q95 8 260 59T500 19V125H0"/>
  <path fill="#92cc87" d="M0 65Q98 90 267 42T500 33V125H0"/>
  <path fill="#76b880" d="M0 65Q90 42 258 84T500 68V125H0"/>
</svg>`;

const bear = `<svg aria-hidden="true" viewBox="0 0 300 210" style="display:block;width:min(76vw,35vh,290px);height:auto;margin:0 auto">
  <g fill="#fffdf5"><path d="M12 75q-10-20 15-21c6-28 40-26 45-3q24-1 19 24Z"/><path d="M218 53q-4-15 12-16c6-25 34-21 38 0q20 0 16 16Z"/></g>
  <ellipse cx="150" cy="190" rx="109" ry="10" fill="#78b9b8" opacity=".35"/>
  <g stroke="#744128" stroke-width="5" stroke-linejoin="round">
    <path fill="#ca7b45" d="M92 181Q87 109 149 115Q217 113 210 181Z"/>
    <circle cx="95" cy="63" r="30" fill="#c77841"/><circle cx="205" cy="63" r="30" fill="#c77841"/>
    <circle cx="95" cy="63" r="15" fill="#f4ae82" stroke="none"/><circle cx="205" cy="63" r="15" fill="#f4ae82" stroke="none"/>
    <path fill="#e49a59" d="M66 109C66 14 234 14 234 109C246 184 54 184 66 109Z"/>
    <path d="M148 42Q116 46 116 16Q144 13 148 42M148 42Q149 7 181 9Q180 38 148 42" fill="#7bbf64" stroke="#406f48" stroke-width="4"/>
    <path d="M89 167Q41 163 41 124C41 99 70 100 73 119L98 136" fill="#e49a59" stroke-linecap="round"/>
    <ellipse cx="56" cy="123" rx="9" ry="11" fill="#f9b299" stroke="none"/>
    <path d="M105 185Q67 192 74 169C82 141 122 157 116 178Q114 185 105 185M195 185Q233 192 226 169C218 141 178 157 184 178Q186 185 195 185" fill="#e49a59"/>
  </g>
  <g fill="#482d25"><ellipse cx="112" cy="96" rx="7" ry="10"/><ellipse cx="188" cy="96" rx="7" ry="10"/></g>
  <g fill="white"><circle cx="114" cy="92" r="2.6"/><circle cx="190" cy="92" r="2.6"/></g>
  <g fill="#ef8170"><ellipse cx="95" cy="113" rx="13" ry="7"/><ellipse cx="205" cy="113" rx="13" ry="7"/></g>
  <ellipse cx="150" cy="119" rx="33" ry="25" fill="#fff0ce"/>
  <path fill="#492e26" d="M139 108Q150 101 161 108Q164 114 150 120Q136 114 139 108"/>
  <path d="M150 118v5m-12 2q6 8 12-2q6 10 12 2" stroke="#492e26" stroke-width="3.5" stroke-linecap="round" fill="none"/>
  <path fill="#ffbc36" d="M39 81q2 14 14 15q-12 2-14 16q-3-14-14-16q11-1 14-15M258 85q3 20 18 22q-15 1-18 21q-4-20-19-21q15-2 19-22"/>
</svg>`;

export const isKids = pathname => /^\/arcade\/kids\/?$/i.test(pathname);

export function showKidsRetry(root, compact, retry, offline) {
  root.style.cssText = 'animation:none;opacity:1;position:fixed;inset:0;z-index:2147483647;display:block;place-items:normal;overflow:auto;margin:0;padding:0;max-width:none;background:linear-gradient(#9cdef4,#e8f9f5 74%);color:#3b3028;text-align:center;font:800 24px ui-rounded,"Arial Rounded MT Bold",system-ui,sans-serif';
  root.innerHTML = `<span style="position:relative;display:grid;width:100%;box-sizing:border-box;min-height:100%;align-content:center;padding:28px 12px 106px">
    ${meadow}
    <span style="position:relative">${bear}
      <span style="display:block;margin:8px auto 20px;line-height:1.25;max-width:21ch">${!compact ? 'Loading your games' : offline ? 'We need internet to play.' : 'Let’s give it another go!'}</span>
      <button type="button" style="border:3px solid #774622;border-radius:45px;background:#ffca56;color:#442a1c;padding:12px 40px;font:inherit;cursor:pointer;box-shadow:0 4px #774622">Try again</button>
    </span>
    <button type="button" aria-label="Copy game report" style="position:absolute;bottom:max(10px,env(safe-area-inset-bottom));right:12px;background:#e9f7df;border:none;border-radius:13px;padding:0;cursor:pointer"></button>
  </span>`;
  const [again, stamp] = root.querySelectorAll('button');
  const bearSvg = root.querySelector('span > svg');
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (!calm && bearSvg?.animate) {
    bearSvg.animate([{transform: 'translateY(0)'}, {transform: 'translateY(-7px)'}], {duration: 1500, direction: 'alternate', iterations: Infinity, easing: 'ease-in-out'});
  }
  if (!compact) {
    stamp.remove();
    const track = document.createElement('span');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', 'Loading games');
    track.style.cssText = 'display:block;margin:auto;width:min(66vw,236px);height:18px;border:3px solid #795539;border-radius:24px;background:#fffdf5;overflow:hidden;box-shadow:0 4px 12px rgba(73,46,38,.12)';
    const fill = document.createElement('span');
    fill.style.cssText = 'display:block;width:44%;height:100%;border-radius:20px;background:repeating-linear-gradient(-55deg,rgba(255,255,255,.28) 0 8px,transparent 8px 16px),#ffbb41';
    track.append(fill);
    again.replaceWith(track);
    if (!calm) {
      fill.animate?.([{transform: 'translateX(0)'}, {transform: 'translateX(128%)'}], {duration: 1100, direction: 'alternate', iterations: Infinity, easing: 'ease-in-out'});
    }
    return;
  }
  again.onclick = () => {
    showKidsRetry(root);
    retry();
  };
  const qr = generate(compact);
  stamp.innerHTML = `<svg aria-hidden="true" width="66" height="66" viewBox="0 0 ${qr.size + 8} ${qr.size + 8}" style="display:block" shape-rendering="crispEdges"><path transform="translate(4 4)" fill="#345d56" d="${toSvgPath(qr)}"/></svg>`;
  stamp.onclick = () => navigator.clipboard?.writeText(compact).catch(() => {});
}
