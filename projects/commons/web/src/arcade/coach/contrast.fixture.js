import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import postcss from 'postcss';

const stylesheet = postcss.parse(readFileSync(resolve(process.cwd(), 'src/arcade/arcade.css'), 'utf8'));

const highest = scores => scores.reduce((best, score) => {
  const at = score.findIndex((n, i) => n !== best[i]);
  return at >= 0 && score[at] > best[at] ? score : best;
}, [0, 0, 0]);

function specificity(selector) {
  const total = [0, 0, 0];
  const add = score => score.forEach((n, i) => {total[i] += n;});
  let rest = selector;
  // The innermost group goes first, so nested ones collapse outwards.
  for (let group; (group = /:(is|not|has|where)\(([^()]*)\)/.exec(rest));) {
    if (group[1] !== 'where') add(highest(postcss.list.comma(group[2]).map(specificity)));
    rest = rest.replace(group[0], '');
  }
  const count = pattern => {
    let found = 0;
    rest = rest.replace(pattern, () => {found += 1; return ' ';});
    return found;
  };
  const elements = count(/::[\w-]+/g);
  const classes = count(/\[[^\]]*\]/g) + count(/\.[\w-]+/g);
  add([count(/#[\w-]+/g), classes + count(/:[\w-]+(\([^()]*\))?/g), elements + count(/[a-z][\w-]*/gi)]);
  return total;
}

const rules = stylesheet.nodes.filter(({type}) => type === 'rule').flatMap(rule => rule.selectors
  .filter(selector => !/::|:(hover|active|focus|before|after)/.test(selector))
  .map(selector => ({selector, score: specificity(selector), declarations: rule.nodes.filter(({type}) => type === 'decl')})));

// jsdom neither ranks rules by specificity nor resolves var(), so this does both.
function declared(element, ...names) {
  let found = null;
  for (const {selector, score, declarations} of rules) {
    if (found && highest([found.score, score]) === found.score && String(found.score) !== String(score)) continue;
    const match = declarations.findLast(({prop}) => names.includes(prop));
    if (match && element.matches(selector)) found = {score, value: match.value};
  }
  return found?.value ?? null;
}

function inherited(element, name) {
  for (let at = element; at; at = at.parentElement) {
    const value = declared(at, name);
    if (value && value !== 'inherit') return resolved(at, value);
  }
  return null;
}

const resolved = (element, value) => value.replace(/var\((--[\w-]+)[^()]*\)/g, (_, name) => inherited(element, name));

function luminance(color) {
  const hex = {white: 'ffffff', black: '000000'}[color] ?? color.slice(1).replace(/^(.)(.)(.)$/, '$1$1$2$2$3$3');
  if (!/^[\da-f]{6}$/i.test(hex)) throw new Error(`Cannot read the color ${color}`);
  return [0, 2, 4].map(at => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
}

function contrast(element) {
  let at = element, back = null;
  for (; at && !back; at = at.parentElement) {
    const value = declared(at, 'background', 'background-color');
    if (value && value !== 'none') back = resolved(at, value);
  }
  const [low, high] = [luminance(inherited(element, 'color')), luminance(back)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

/** The contrast of every element under `root` that holds text, by its words, from arcade.css. */
export function textContrasts(root) {
  const holders = [...root.querySelectorAll('*')].filter(element => !element.closest('svg') &&
    [...element.childNodes].some(({nodeType, nodeValue}) => nodeType === Node.TEXT_NODE && nodeValue.trim()));
  return holders.map(element => ({text: element.textContent, ratio: contrast(element)}));
}
