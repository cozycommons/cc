import React, { useMemo, useState } from 'react';
import { driveThumbUrl } from './screening.js';

const SAMPLE_WIDTH = 32;
const SAMPLE_HEIGHT = 18;
const FLAT = 3.5;
const DARK_LUMA = 10;
const DARK_CONTRAST = 8;

let sampleContext = null;

function getSampleContext() {
  if (sampleContext) return sampleContext;
  const canvas = document.createElement('canvas');
  canvas.width = SAMPLE_WIDTH;
  canvas.height = SAMPLE_HEIGHT;
  sampleContext = canvas.getContext('2d', { willReadFrequently: true });
  return sampleContext;
}

function isBlank(image) {
  try {
    const context = getSampleContext();
    if (!context) return false;
    context.clearRect(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
    context.drawImage(image, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
    const { data } = context.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
    let sum = 0;
    let squares = 0;
    for (let i = 0; i < data.length; i += 4) {
      const luma = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      sum += luma;
      squares += luma * luma;
    }
    const mean = sum / (data.length / 4);
    const contrast = Math.sqrt(Math.max(0, squares / (data.length / 4) - mean * mean));
    return contrast < FLAT || (mean < DARK_LUMA && contrast < DARK_CONTRAST);
  } catch {
    return false;
  }
}

export default function DriveThumb({ src, ids = [], width, className, fallback = null, eager = false, fetchPriority }) {
  const idList = ids.join(' ');
  const key = `${src || ''} ${idList}`;
  const sources = useMemo(() => [
    { url: src },
    ...idList.split(' ').map((id) => ({ url: driveThumbUrl(id, width), drive: true })),
  ].filter((source) => source.url), [src, idList, width]);
  const [progress, setProgress] = useState({ key, at: 0 });
  const at = progress.key === key ? progress.at : 0;
  const source = sources[at];

  if (!source) return fallback;
  const advance = () => setProgress({ key, at: at + 1 });
  return (
    <img
      key={source.url}
      src={source.url}
      alt=""
      className={className}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      fetchPriority={fetchPriority}
      {...(source.drive ? { crossOrigin: 'anonymous', referrerPolicy: 'no-referrer' } : {})}
      onError={advance}
      onLoad={(event) => { if (source.drive && isBlank(event.currentTarget)) advance(); }}
    />
  );
}
