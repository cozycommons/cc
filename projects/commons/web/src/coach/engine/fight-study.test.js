import { expect, test, vi } from 'vitest';
import { createStudy } from './fight-study.js';

test('Review stops the real study clock at sight, holds, shows the result and advances once', async () => {
  const hostEl = document.createElement('div');
  const stage = document.createElement('div');
  hostEl.innerHTML = '<button id="btn-audio"></button>';
  hostEl.append(stage);
  document.body.append(hostEl);
  const controller = new AbortController();
  vi.useFakeTimers();
  try {
    const round = {
      start: 0, end: 30, round: 0, rounds: [{}], shots: [], flashes: [],
      intel: { fights: [{ me: 'a', enemy: 'b', t: 11, kind: 'kill', enemy_agent: 'Jett' }] },
      players: { a: { me: true }, b: { agent: 'Jett' } },
      tracks: { a: [[10, 0, 0, 0, 0, -3.6]], b: [[10, 1000, 0, 0, 180, 0]] },
    };
    const clip = { round_num: 0, metrics_json: { t_in_round_ms: 11000, sight_in_round_ms: 10000 } };
    const onSight = vi.fn(), onEnd = vi.fn(), play = vi.fn(), seek = vi.fn();
    const load = vi.fn(async () => round);
    let request = { clip, onSight, onEnd, onError: message => { throw Error(message); } };
    const study = createStudy({
      stage, hostEl, signal: controller.signal, qs: new URLSearchParams(), visual: {},
      load, seek, play, view() {}, invalidate() {}, playlist: () => request,
    });
    await study.start();
    expect(onSight).toHaveBeenCalledWith('3.6° low');
    expect(seek).toHaveBeenLastCalledWith(8);
    expect(study.end).toBe(10);
    study.update(10, false);
    expect(document.getElementById('fs-view')).toHaveTextContent('Frozen at first sight');
    const label = vi.fn();
    const context = { save() {}, restore() {}, setLineDash() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillRect() {}, fillText: label };
    study.annotate(context, 10, 640, 360, () => ({ x: 330, y: 150 }));
    expect(label).toHaveBeenCalledWith('3.6° low', expect.any(Number), 165);
    play.mockClear();
    vi.advanceTimersByTime(1999);
    expect(play).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(play).toHaveBeenCalledWith(true);
    expect(study.end).toBeGreaterThan(11);
    study.update(study.end, false);
    study.update(study.end, false);
    expect(onEnd).toHaveBeenCalledTimes(1);
    request = { ...request };
    await study.reviewClip();
    expect(load).toHaveBeenCalledTimes(1);
    expect(study.end).toBe(10);
    study.update(10, false);
    controller.abort();
    play.mockClear();
    vi.advanceTimersByTime(2000);
    expect(play).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    hostEl.remove();
    vi.useRealTimers();
  }
});
