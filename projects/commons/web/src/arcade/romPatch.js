const MAX_GAME_BYTES = 32 * 1024 * 1024;
const MAX_WRITTEN_BYTES = 4 * MAX_GAME_BYTES;
const BROKEN = 'That patch file is damaged. Download it again.';
const WRONG_GAME = 'This patch is for a different game or version. Check which one the patch asks for.';

const CRC = Uint32Array.from({length: 256}, (_, value) => {
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xEDB88320 : value >>> 1;
  return value;
});

export function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let index = 0; index < bytes.length; index += 1) crc = CRC[(crc ^ bytes[index]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function output(size) {
  if (!(size > 0 && size <= MAX_GAME_BYTES)) throw new Error(BROKEN);
  return new Uint8Array(size);
}

class Reader {
  constructor(bytes, start, end) {Object.assign(this, {bytes, at: start, end});}
  get left() {return this.end - this.at;}
  byte() {
    if (this.at >= this.end) throw new Error(BROKEN);
    return this.bytes[this.at++];
  }
  big(count) {
    let value = 0;
    for (let index = 0; index < count; index += 1) value = value * 256 + this.byte();
    return value;
  }
  take(count) {
    if (count > this.left) throw new Error(BROKEN);
    this.at += count;
    return this.bytes.subarray(this.at - count, this.at);
  }
  number() {
    let value = 0;
    for (let shift = 1; shift <= 2 ** 42; shift *= 128) {
      const next = this.byte();
      value += (next & 0x7F) * shift;
      if (next & 0x80) return value;
      value += shift * 128;
    }
    throw new Error(BROKEN);
  }
}

function ips(game, patch) {
  const read = new Reader(patch, 5, patch.length);
  const writes = [];
  let size = game.length;
  let written = 0;
  for (;;) {
    const offset = read.big(3);
    if (offset === 0x454F46 && (read.left === 0 || read.left === 3)) break;
    const length = read.big(2);
    const run = length === 0 ? read.big(2) : 0;
    const data = length === 0 ? read.byte() : read.take(length);
    written += length || run;
    if (written > MAX_WRITTEN_BYTES) throw new Error(BROKEN);
    writes.push([offset, data, run]);
    size = Math.max(size, offset + (length || run));
  }
  const cut = read.left === 3 ? read.big(3) : size;
  const made = output(size);
  made.set(game);
  for (const [offset, data, run] of writes) {
    if (run) made.fill(data, offset, offset + run);
    else if (typeof data !== 'number') made.set(data, offset);
  }
  return made.slice(0, Math.min(cut, size));
}

function ups(read, game, made) {
  made.set(game.subarray(0, made.length));
  let at = 0;
  while (read.left > 0) {
    at += read.number();
    for (let change = read.byte(); change !== 0; change = read.byte()) {
      if (at < made.length) made[at] ^= change;
      at += 1;
    }
    at += 1;
  }
}

function bps(read, game, made) {
  read.take(read.number());
  let at = 0;
  const from = {2: 0, 3: 0};
  while (read.left > 0) {
    const packed = read.number();
    const kind = packed % 4;
    const length = Math.floor(packed / 4) + 1;
    if (at + length > made.length) throw new Error(BROKEN);
    if (kind === 0) {
      if (at + length > game.length) throw new Error(BROKEN);
      made.set(game.subarray(at, at + length), at);
    } else if (kind === 1) {
      made.set(read.take(length), at);
    } else {
      const move = read.number();
      const start = from[kind] + (move % 2 ? -1 : 1) * Math.floor(move / 2);
      const source = kind === 2 ? game : made;
      if (start < 0 || (kind === 2 ? start + length > game.length : start >= at)) throw new Error(BROKEN);
      for (let index = 0; index < length; index += 1) made[at + index] = source[start + index];
      from[kind] = start + length;
    }
    at += length;
  }
  if (at !== made.length) throw new Error(BROKEN);
}

// Returns the patched game, and whether the patch carried checksums that prove it is right.
export function applyPatch(game, patch) {
  const kind = String.fromCharCode(...patch.subarray(0, 5));
  if (kind === 'PATCH') return {game: ips(game, patch), checked: false};
  const apply = {UPS1: ups, BPS1: bps}[kind.slice(0, 4)];
  if (!apply) throw new Error('Choose a .ups, .bps or .ips patch. Unzip it first if it is in a zip file.');
  if (patch.length < 18) throw new Error(BROKEN);
  const sums = new DataView(patch.buffer, patch.byteOffset + patch.length - 12, 12);
  if (crc32(patch.subarray(0, -4)) !== sums.getUint32(8, true)) throw new Error(BROKEN);
  const before = crc32(game);
  if (before === sums.getUint32(4, true) && before !== sums.getUint32(0, true)) throw new Error('That game is already patched. Add it without the patch.');
  const read = new Reader(patch, 4, patch.length - 12);
  if (read.number() !== game.length || before !== sums.getUint32(0, true)) throw new Error(WRONG_GAME);
  const made = output(read.number());
  apply(read, game, made);
  if (crc32(made) !== sums.getUint32(4, true)) throw new Error(BROKEN);
  return {game: made, checked: true};
}
