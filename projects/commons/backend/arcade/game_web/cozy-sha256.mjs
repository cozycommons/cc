// SHA-256 (FIPS 180-4). Web Crypto's digest needs the entire file in memory.
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotate = (x, n) => (x >>> n) | (x << (32 - n));

function compress(state, words, bytes, offset) {
  for (let i = 0; i < 16; i++, offset += 4) {
    words[i] = (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
  }
  for (let i = 16; i < 64; i++) {
    const x = words[i - 15], y = words[i - 2];
    const s0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3);
    const s1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10);
    words[i] = words[i - 16] + s0 + words[i - 7] + s1;
  }

  let a = state[0], b = state[1], c = state[2], d = state[3];
  let e = state[4], f = state[5], g = state[6], h = state[7];
  for (let i = 0; i < 64; i++) {
    const sum1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
    const sum0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
    const t1 = h + sum1 + ((e & f) ^ (~e & g)) + K[i] + words[i];
    const t2 = sum0 + ((a & b) ^ (a & c) ^ (b & c));
    h = g; g = f; f = e; e = (d + t1) | 0;
    d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  state[0] += a; state[1] += b; state[2] += c; state[3] += d;
  state[4] += e; state[5] += f; state[6] += g; state[7] += h;
}

function byteView(input) {
  return ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);
}

export function createSha256() {
  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);
  const tail = new Uint8Array(64);
  let length = 0;
  let hex;

  function update(input) {
    if (hex) throw new Error('SHA-256 already finalized');
    const bytes = byteView(input);
    const pending = length % 64;
    length += bytes.length;
    let offset = 0;
    if (pending) {
      offset = Math.min(64 - pending, bytes.length);
      tail.set(bytes.subarray(0, offset), pending);
      if (pending + offset < 64) return;
      compress(state, words, tail, 0);
    }
    for (; offset + 64 <= bytes.length; offset += 64) compress(state, words, bytes, offset);
    tail.set(bytes.subarray(offset));
  }

  function digestHex() {
    if (hex) return hex;
    const pending = length % 64;
    tail[pending] = 0x80;
    tail.fill(0, pending + 1);
    if (pending >= 56) {
      compress(state, words, tail, 0);
      tail.fill(0);
    }
    // The high word counts complete 512 MiB spans (2^32 bits each).
    const view = new DataView(tail.buffer);
    view.setUint32(56, Math.floor(length / 2 ** 29));
    view.setUint32(60, length * 8);
    compress(state, words, tail, 0);
    hex = Array.from(state, word => word.toString(16).padStart(8, '0')).join('');
    return hex;
  }

  return { update, digestHex };
}

export function hashBytes(bytes) {
  const hash = createSha256();
  hash.update(bytes);
  return hash.digestHex();
}

export async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle?.digest) return hashBytes(bytes);
  const digest = await subtle.digest('SHA-256', byteView(bytes));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function hashFile(file, { chunkBytes = 1024 * 1024, signal } = {}) {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1) throw new RangeError('Invalid chunk size');
  signal?.throwIfAborted();
  const hash = createSha256();
  for (let start = 0; start < file.size; start += chunkBytes) {
    const chunk = await file.slice(start, start + chunkBytes).arrayBuffer();
    signal?.throwIfAborted();
    hash.update(chunk);
  }
  return hash.digestHex();
}
