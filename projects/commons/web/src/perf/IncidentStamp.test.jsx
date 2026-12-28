import React from 'react';
import {render, screen} from '@testing-library/react';
import {afterEach, expect, it} from 'vitest';
import {decodePhotoCode} from '@cozy/perf/photoCode.mjs';
import IncidentStamp from './IncidentStamp.jsx';
import {makeIncident} from './incident.js';
import {readQr} from './readQr.js';

afterEach(() => { document.head.innerHTML = ''; });

it.each([
  ['chunk', 'chunk_load', '9e107d9d372bb682'], ['download', 'stalled', '4f3a91c07be2d568'], ['play', 'bad_data', 'ffffffffffffffff'], ['warm', 'http_5xx', '0123456789abcdef'],
])('draws a QR code that reads back as the code beside it (%s, %s)', (stage, errorClass, trace) => {
  document.head.innerHTML = '<meta name="cozy-build" content="5a7d1c7653f0">';
  const {code} = makeIncident(stage, errorClass, trace);
  const {container} = render(<IncidentStamp code={code} at={Date.UTC(2026, 11, 27, 14, 2)} />);
  const read = readQr(container.querySelector('svg'));
  expect(read).toBe(`${code} 14:02Z 5a7d1c7`);
  expect(screen.getByText(`${code} · 14:02 UTC · build 5a7d1c7`)).toBeVisible();
  expect(decodePhotoCode(read.slice(0, 12))).toMatchObject({ok: true, stage, errorClass, tracePrefix: trace.slice(0, 7)});
});
