export const STAGES = ['connect', 'auth', 'manifest', 'download', 'warm', 'ready', 'chunk', 'play'];
export const ERROR_CLASSES = [
  'unknown', 'timeout', 'stalled', 'offline', 'network', 'http_4xx', 'http_5xx', 'overloaded',
  'auth_expired', 'not_found', 'chunk_load', 'js_error', 'game_error', 'gpu', 'storage', 'bad_data',
];
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const LOOKALIKES = ['8B', '5S', '2Z', '0DQ', '17', '6CG', 'VWY', 'HMN', '4A', '3EF'];

const bits = (value, width) => value.toString(2).padStart(width, '0');
// GF(32), each place with its own weight: a typo or a swap changes the sum.
const checksum = (values) => values.reduce((sum, value) => {
  const next = (sum ^ value) << 1;
  return next > 31 ? next ^ 37 : next;
}, 0);
const valuesOf = (body) => [...body].map((symbol) => ALPHABET.indexOf(symbol));
const format = (body) => `CZ-${body.slice(0, 4)}-${body.slice(4)}`;
const isValid = (body) => {
  const values = valuesOf(body);
  return body.length === 8 && !values.includes(-1) && checksum(values.slice(0, 7)) === values[7];
};
const bodyOf = (code) => {
  const text = String(code ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  return (text.length > 8 ? text.replace(/^C[Z2]/, '') : text).replace(/[IL]/g, '1').replace(/O/g, '0');
};

export function encodePhotoCode({ stage, errorClass, trace }) {
  const at = STAGES.indexOf(stage);
  if (at < 0 || !/^[0-9a-f]{7}/.test(trace)) throw TypeError('Bad stage or trace');
  const all = bits(at, 3) + bits(Math.max(0, ERROR_CLASSES.indexOf(errorClass)), 4) + bits(parseInt(trace.slice(0, 7), 16), 28);
  const values = all.match(/.{5}/g).map((five) => parseInt(five, 2));
  return format([...values, checksum(values)].map((value) => ALPHABET[value]).join(''));
}

export function decodePhotoCode(code) {
  const body = bodyOf(code);
  const values = valuesOf(body);
  if (!isValid(body)) return { ok: false, reason: body.length !== 8 ? 'length' : values.includes(-1) ? 'symbol' : 'checksum' };
  const part = (from, to) => parseInt(values.map((value) => bits(value, 5)).join('').slice(from, to), 2);
  return {
    ok: true, stage: STAGES[part(0, 3)], errorClass: ERROR_CLASSES[part(3, 7)],
    tracePrefix: part(7, 35).toString(16).padStart(7, '0'), normalized: format(body),
  };
}

export function suggestPhotoCodes(rawCode, limit = 12) {
  const body = bodyOf(rawCode).replace(/U/g, 'V');
  if (isValid(body) || Math.abs(body.length - 8) > 1) return [];
  const put = (text, at, symbols, cut = 1) => text.slice(0, at) + symbols + text.slice(at + cut);
  const places = [...body].map((_, at) => at);
  const alike = (text) => places.flatMap((at) => LOOKALIKES.filter((group) => group.includes(text[at]))
    .flatMap((group) => [...group].map((symbol) => put(text, at, symbol))));
  const any = (cut) => [...places, body.length].flatMap((at) => [...ALPHABET].map((symbol) => put(body, at, symbol, cut)));
  const near = alike(body);
  const tries = [
    ...near, ...places.map((at) => put(body, at, (body[at + 1] ?? '') + body[at], 2)),
    ...(body.length === 8 ? near.flatMap(alike) : []), ...any(1), ...any(0), ...places.map((at) => put(body, at, '')),
  ];
  return [...new Set(tries.filter(isValid))].slice(0, limit).map(format);
}

export const formatIncidentStamp = ({ code, at = Date.now(), build }) => [
  code, `${new Date(at).toISOString().slice(11, 16)} UTC`, build && `build ${build.slice(0, 7)}`,
].filter(Boolean).join(' · ');

export function classifyError({ status, name, code, message } = {}) {
  if (globalThis.navigator?.onLine === false) return 'offline';
  if (status) {
    return { 401: 'auth_expired', 404: 'not_found', 429: 'overloaded', 503: 'overloaded' }[status]
      ?? (status < 500 ? 'http_4xx' : 'http_5xx');
  }
  if (code === 'timeout' || /Abort|Timeout/.test(name)) return 'timeout';
  if (/ChunkLoad|imported module|module script|preload CSS/i.test(name + message)) return 'chunk_load';
  if (/Quota/.test(name)) return 'storage';
  if (/Syntax/.test(name)) return 'bad_data';
  return /fetch|network|load failed/i.test(message) ? 'network' : 'unknown';
}
