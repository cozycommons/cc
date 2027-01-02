// Zero-dependency PNG decoder/encoder and frame pixel-health analyzer for MW2 WebGPU verification.
import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePngRgba(input) {
  const buf = input instanceof Uint8Array ? input : Buffer.from(input);
  if (buf.length < 33) throw new Error('PNG buffer too small');
  for (let i = 0; i < 8; i += 1) {
    if (buf[i] !== PNG_SIG[i]) throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      buf[offset + 4],
      buf[offset + 5],
      buf[offset + 6],
      buf[offset + 7],
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error(`Truncated PNG chunk: ${type}`);

    if (type === 'IHDR') {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!width || !height) throw new Error('Missing PNG IHDR dimensions');
  if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth: ${bitDepth}`);
  if (interlace !== 0) throw new Error(`Unsupported interlaced PNG: ${interlace}`);

  const channelsByColorType = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = channelsByColorType[colorType];
  if (!bpp) throw new Error(`Unsupported PNG color type: ${colorType}`);

  const compressed = Buffer.concat(idatChunks);
  const raw = inflateSync(compressed);
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) {
    throw new Error('Decompressed PNG scanlines shorter than expected');
  }

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const sample = raw[srcRow + x];
      const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
      const b = y > 0 ? recon[prevRow + x] : 0;
      const c = x >= bpp && y > 0 ? recon[prevRow + x - bpp] : 0;
      let val;
      if (filter === 0) val = sample;
      else if (filter === 1) val = (sample + a) & 0xff;
      else if (filter === 2) val = (sample + b) & 0xff;
      else if (filter === 3) val = (sample + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (sample + paethPredictor(a, b, c)) & 0xff;
      else throw new Error(`Unsupported PNG filter type: ${filter}`);
      recon[dstRow + x] = val;
    }
  }

  if (colorType === 6) {
    return { width, height, rgba: recon };
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i += 1, p += 4) {
    const s = i * bpp;
    if (colorType === 2) {
      rgba[p] = recon[s];
      rgba[p + 1] = recon[s + 1];
      rgba[p + 2] = recon[s + 2];
      rgba[p + 3] = 255;
    } else if (colorType === 0) {
      const g = recon[s];
      rgba[p] = g;
      rgba[p + 1] = g;
      rgba[p + 2] = g;
      rgba[p + 3] = 255;
    } else if (colorType === 4) {
      const g = recon[s];
      rgba[p] = g;
      rgba[p + 1] = g;
      rgba[p + 2] = g;
      rgba[p + 3] = recon[s + 1];
    }
  }
  return { width, height, rgba };
}

function makePngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBytes, data, crcBuf]);
}

export function encodePngRgba(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter None
    const rowSlice = rgba.subarray(y * stride, (y + 1) * stride);
    raw.set(rowSlice, y * (stride + 1) + 1);
  }
  const compressed = deflateSync(raw);
  return Buffer.concat([
    Buffer.from(PNG_SIG),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function resolveFrame(frameOrPng) {
  if (frameOrPng instanceof Uint8Array || Buffer.isBuffer(frameOrPng)) {
    return decodePngRgba(frameOrPng);
  }
  if (frameOrPng && typeof frameOrPng.width === 'number' && typeof frameOrPng.height === 'number' && frameOrPng.rgba) {
    return frameOrPng;
  }
  throw new Error('Expected a PNG Buffer/Uint8Array or { width, height, rgba } frame');
}

export function analyzeFramePixels(frameOrPng) {
  const { width, height, rgba } = resolveFrame(frameOrPng);
  const totalPixels = width * height;
  if (totalPixels === 0) throw new Error('Empty frame');

  const skyRows = Math.max(1, Math.floor(height * 0.25));
  const skyPixels = skyRows * width;

  let lumaSum = 0;
  let lumaSqSum = 0;
  let skyLumaSum = 0;
  let spreadSum = 0;
  let nearBlackCount = 0;
  let skyNearBlackCount = 0;

  for (let y = 0; y < height; y += 1) {
    const inSky = y < skyRows;
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);

      lumaSum += luma;
      lumaSqSum += luma * luma;
      spreadSum += (maxC - minC);
      if (luma < 10) nearBlackCount += 1;
      if (inSky) {
        skyLumaSum += luma;
        if (luma < 12) skyNearBlackCount += 1;
      }
    }
  }

  const meanLuma = lumaSum / totalPixels;
  const variance = Math.max(0, (lumaSqSum / totalPixels) - (meanLuma * meanLuma));
  const lumaStdDev = Math.sqrt(variance);
  const skyLuma = skyLumaSum / skyPixels;
  const channelSpread = spreadSum / totalPixels;
  const nearBlackPct = nearBlackCount / totalPixels;
  const skyNearBlackPct = skyNearBlackCount / skyPixels;

  return {
    width,
    height,
    meanLuma: Number(meanLuma.toFixed(2)),
    lumaStdDev: Number(lumaStdDev.toFixed(2)),
    skyLuma: Number(skyLuma.toFixed(2)),
    channelSpread: Number(channelSpread.toFixed(2)),
    nearBlackPct: Number(nearBlackPct.toFixed(4)),
    skyNearBlackPct: Number(skyNearBlackPct.toFixed(4)),
    isGameplayHealthy: meanLuma > 35 && channelSpread > 8 && skyLuma > 35,
    isPreMatchSkyHealthy: skyLuma >= 12,
  };
}

export function analyzeSmearSequence(framesOrPngs, { minSkyLuma = 12 } = {}) {
  if (!Array.isArray(framesOrPngs) || framesOrPngs.length === 0) {
    return { smeared: false, reason: 'no_frames', skyMinLuma: null, frames: [], transitions: [] };
  }

  const decoded = framesOrPngs.map(resolveFrame);
  const stats = decoded.map(analyzeFramePixels);
  const skyMinLuma = Math.min(...stats.map((s) => s.skyLuma));

  const transitions = [];
  let smeared = false;
  let reason = 'clean';

  if (skyMinLuma < minSkyLuma) {
    smeared = true;
    reason = `pitch_black_sky (min skyLuma=${skyMinLuma} < ${minSkyLuma})`;
  }

  for (let i = 1; i < decoded.length; i += 1) {
    const prev = decoded[i - 1];
    const next = decoded[i];
    if (prev.width !== next.width || prev.height !== next.height) continue;

    const total = prev.width * prev.height;
    let changed = 0;
    let brightened = 0;
    let darkened = 0;
    let newlyPaintedOverBlack = 0;

    for (let p = 0; p < total; p += 1) {
      const idx = p * 4;
      const lPrev = 0.2126 * prev.rgba[idx] + 0.7152 * prev.rgba[idx + 1] + 0.0722 * prev.rgba[idx + 2];
      const lNext = 0.2126 * next.rgba[idx] + 0.7152 * next.rgba[idx + 1] + 0.0722 * next.rgba[idx + 2];
      const diff = lNext - lPrev;
      if (Math.abs(diff) > 18) {
        changed += 1;
        if (diff > 18) {
          brightened += 1;
          if (lPrev < 12 && lNext > 35) newlyPaintedOverBlack += 1;
        } else {
          darkened += 1;
        }
      }
    }

    const changedPct = changed / total;
    const additiveRatio = changed > 0 ? brightened / changed : 0;
    const darkPrev = stats[i - 1].skyLuma < 20 || stats[i - 1].nearBlackPct > 0.35;
    const trailSmear = changedPct > 0.005 && additiveRatio > 0.92 && (darkPrev || newlyPaintedOverBlack / Math.max(1, brightened) > 0.5);

    transitions.push({
      from: i - 1,
      to: i,
      changedPct: Number(changedPct.toFixed(4)),
      additiveRatio: Number(additiveRatio.toFixed(4)),
      brightened,
      darkened,
      newlyPaintedOverBlack,
      trailSmear,
    });

    if (trailSmear && !smeared) {
      smeared = true;
      reason = `hud_smear_trail (frame ${i - 1}->${i}: additiveRatio=${additiveRatio.toFixed(3)}, changedPct=${changedPct.toFixed(4)})`;
    }
  }

  return {
    smeared,
    reason,
    skyMinLuma: Number(skyMinLuma.toFixed(2)),
    frames: stats,
    transitions,
  };
}
