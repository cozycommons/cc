// For tests: reads a QR code of version 2 (25 modules) back from the SVG on the screen, as a phone would from a photo.
// It checks every module that holds data and has no error correction, so one wrong module gives other text.
const SIZE = 25;
const ALPHANUMERIC = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const MASKS = [
  (y, x) => (y + x) % 2, (y) => y % 2, (y, x) => x % 3, (y, x) => (y + x) % 3, (y, x) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2,
  (y, x) => ((y * x) % 2) + ((y * x) % 3), (y, x) => (((y * x) % 2) + ((y * x) % 3)) % 2, (y, x) => (((y + x) % 2) + ((y * x) % 3)) % 2,
];
const isFixed = (y, x) => (y < 9 && (x < 9 || x > 16)) || (y > 16 && x < 9) || y === 6 || x === 6 || (y > 15 && y < 21 && x > 15 && x < 21);

export function readQr(svg) {
  if (svg.getAttribute('viewBox') !== `0 0 ${SIZE + 8} ${SIZE + 8}`) throw new Error('Not a version 2 code with its quiet zone');
  const edges = svg.querySelector('path').getAttribute('d').split('Z').filter(Boolean).flatMap((shape) => {
    const points = shape.slice(1).split('L').map((point) => point.split(' ').map(Number));
    return points.map((point, at) => [point, points[(at + 1) % points.length]]);
  }).filter(([[from], [to]]) => from === to);
  const dark = (y, x) => edges.filter(([[at, a], [, b]]) => at <= x && Math.min(a, b) <= y && Math.max(a, b) > y).length % 2;
  const format = [0, 1, 2, 3, 4].reduce((sum, x) => sum * 2 + dark(8, x), 0) ^ 0b10101;
  const mask = MASKS[format & 7];

  let bits = '';
  for (let right = SIZE - 1, up = true; right > 0; right -= right === 8 ? 3 : 2, up = !up) {
    for (let step = 0; step < SIZE; step += 1) {
      const y = up ? SIZE - 1 - step : step;
      for (const x of [right, right - 1]) if (!isFixed(y, x)) bits += dark(y, x) ^ (mask(y, x) === 0 ? 1 : 0);
    }
  }
  const take = (count) => {
    const value = parseInt(bits.slice(0, count), 2);
    bits = bits.slice(count);
    return value;
  };
  let text = '';
  for (let mode = take(4); mode; mode = take(4)) {
    if (mode === 4) for (let left = take(8); left; left -= 1) text += String.fromCharCode(take(8));
    // Which character set follows. It is UTF-8, and the text is plain.
    else if (mode === 7) take(8);
    else if (mode === 2) {
      let left = take(9);
      for (; left > 1; left -= 2) {
        const pair = take(11);
        text += ALPHANUMERIC[Math.floor(pair / 45)] + ALPHANUMERIC[pair % 45];
      }
      if (left) text += ALPHANUMERIC[take(6)];
    } else throw new Error(`Mode ${mode} is not one this reads`);
  }
  return text;
}
