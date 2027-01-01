import {afterEach, beforeEach, expect, it, vi} from 'vitest';

let started;
let now;
let context;

class FakeContext {
  constructor() {
    context = this;
    this.sampleRate = 8;
    this.state = 'running';
    this.suspend = vi.fn(async () => { this.state = 'suspended'; });
    this.resume = vi.fn(async () => { this.state = 'running'; });
  }
  get currentTime() { return now / 1000; }
  node(extra = {}) {
    const param = () => ({value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}});
    return {connect: (to) => to, gain: param(), frequency: param(), Q: param(), threshold: param(), ratio: param(), ...extra};
  }
  createGain() { return this.node(); }
  createDynamicsCompressor() { return this.node(); }
  createBiquadFilter() { return this.node(); }
  createBuffer() { return {getChannelData: () => new Float32Array(8)}; }
  source(type) {
    let from = 0;
    const node = this.node({type, start: (at) => { from = at; }, stop: (until) => { if (node.type) started.push([from, until]); }});
    return node;
  }
  // The oscillator that only wobbles another tone never sets a type, and makes no sound itself.
  createOscillator() { return this.source(''); }
  createBufferSource() { return this.source('noise'); }
}

const load = async () => { vi.resetModules(); return import('./kidsSounds.js'); };
const later = (ms) => { now += ms; };

beforeEach(() => {
  started = [];
  now = 1000;
  vi.stubGlobal('AudioContext', FakeContext);
  vi.spyOn(performance, 'now').mockImplementation(() => now);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('plays one cow for a fast row of taps, and another once it has finished', async () => {
  const {KIDS_SOUNDS} = await load();
  for (let i = 0; i < 20; i += 1) { KIDS_SOUNDS.cow(); later(20); }
  expect(started).toHaveLength(1);
  later(700);
  KIDS_SOUNDS.cow();
  expect(started).toHaveLength(2);
});

it('never has more than 16 tones at once however many things are tapped', async () => {
  const {KIDS_SOUNDS, playNote} = await load();
  for (let i = 0; i < 400; i += 1) {
    Object.values(KIDS_SOUNDS)[i % Object.keys(KIDS_SOUNDS).length]();
    playNote(i % 7);
    later(12);
  }
  const loudest = Math.max(...started.map(([at]) => started.filter(([from, until]) => from <= at && until - 0.02 > at).length));
  expect(loudest).toBeGreaterThan(4);
  expect(loudest).toBeLessThanOrEqual(16);
});

it('lets the tap that opens a game be heard, then goes quiet', async () => {
  const {KIDS_SOUNDS, quietKidsSound} = await load();
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
  KIDS_SOUNDS.open();
  quietKidsSound(900);
  expect(context.suspend).not.toHaveBeenCalled();
  vi.advanceTimersByTime(900);
  expect(context.suspend).toHaveBeenCalledTimes(1);
});

it('keeps playing when the child is back on the shelf before it went quiet, and stops at once when muted', async () => {
  const {KIDS_SOUNDS, quietKidsSound, setKidsMuted} = await load();
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
  KIDS_SOUNDS.open();
  quietKidsSound(900);
  KIDS_SOUNDS.pop();
  vi.advanceTimersByTime(2000);
  expect(context.suspend).not.toHaveBeenCalled();
  setKidsMuted(true);
  expect(context.suspend).toHaveBeenCalledTimes(1);
});
