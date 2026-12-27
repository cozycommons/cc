import { expect, test, vi } from "vitest";
import { createObserverHud } from "./observer-hud.js";

test.each([60, 120, 144])("Source radar limits continuous %i Hz playback and immediately reflects changes", hz => {
  const root = document.createElement("div");
  for (const id of ["gotv", "team-CT", "team-T", "gotv-score", "gotv-alive", "gotv-result", "gotv-bomb"]) {
    const el = document.createElement("div");
    el.id = id;
    root.append(el);
  }
  document.body.append(root);
  try {
    const clearRect = vi.fn();
    const radarCanvas = { style: {}, getContext: () => ({ clearRect, setTransform() {}, fillRect() {} }) };
    const hud = createObserverHud({ radarCanvas, radarWrap: document.createElement("div") });
    const round = { id: "test", players: {}, tracks: {}, end: 100, minimap: { xm: 1, ym: 1, xa: 0, ya: 0 } };
    hud.setRound(round, { source: true });
    hud.toggleRadar(true);
    const state = { now: 0, playing: true, vp: "a", players: [] };
    for (let i = 0; i < hz; i++) {
      state.now = 1000 * i / hz;
      hud.update(i / hz * 0.25, state);
    }
    const draws = clearRect.mock.calls.length;
    expect(draws).toBeGreaterThanOrEqual(20);
    expect(draws).toBeLessThanOrEqual(30);
    hud.invalidate();
    hud.update(43, state);
    expect(clearRect).toHaveBeenCalledTimes(draws + 1);
    state.vp = "b";
    hud.update(43, state);
    expect(clearRect).toHaveBeenCalledTimes(draws + 2);
    state.playing = false;
    hud.update(43, state);
    hud.update(43, state);
    expect(clearRect).toHaveBeenCalledTimes(draws + 3);
    hud.update(42, state);
    expect(clearRect).toHaveBeenCalledTimes(draws + 4);
    hud.setRound({ ...round, id: "second" }, { source: true });
    hud.update(42, state);
    expect(clearRect).toHaveBeenCalledTimes(draws + 5);
  } finally {
    root.remove();
  }
});
