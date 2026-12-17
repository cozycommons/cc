const statusBox = document.getElementById("msg");
const elBatch = document.getElementById("lab-batch");
const elItem = document.getElementById("lab-item");
const elPrev = document.getElementById("lab-prev");
const elNext = document.getElementById("lab-next");
const elAbGroup = document.getElementById("lab-ab-group");
const elArmA = document.getElementById("lab-arm-a");
const elArmB = document.getElementById("lab-arm-b");
const elBlind = document.getElementById("lab-blind");
const frame = document.getElementById("lab-frame");
const elVerdictRow = document.getElementById("lab-verdict-row");
const elMetrics = document.getElementById("lab-metrics");
const elRateStatus = document.getElementById("lab-rate-status");
const elNote = document.getElementById("lab-note");
const verdictBtns = [...document.querySelectorAll(".lab-verdict")];

function openingProgress() {
  const box = document.getElementById("opening");
  const label = box.querySelector("h2");
  const detail = box.querySelector("p");
  const meter = box.querySelector("progress");
  const count = box.querySelector("b");
  const elapsed = box.querySelector("time");
  const retryBtn = box.querySelector("button");
  const started = performance.now();
  let step = 0;
  let closed = false;
  retryBtn.onclick = () => location.reload();
  box.oncancel = (e) => e.preventDefault();
  box.showModal();
  const timer = setInterval(() => {
    const seconds = Math.floor((performance.now() - started) / 1000);
    elapsed.textContent = seconds + " s";
    if (seconds >= 15) retryBtn.hidden = false;
  }, 1000);
  function advance(n, title, description) {
    if (closed || n < step) return;
    step = n;
    label.textContent = title;
    detail.textContent = description;
    count.textContent = "Step " + n + " of 5";
    meter.value = n;
    meter.setAttribute("aria-valuetext", count.textContent + " - " + title);
  }
  advance(1, "Opening CS:GO Replay Lab", "Loading local batches and 3D viewer");
  return {
    advance,
    finish(error) {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      if (error) {
        label.textContent = "Could not open recording";
        detail.textContent = error;
        meter.hidden = true;
        retryBtn.hidden = false;
        retryBtn.focus();
      } else {
        box.close();
      }
    },
  };
}

function hashSeed(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const state = {
  sources: [],
  feedback: {},
  sourceIdx: 0,
  itemIdx: 0,
  arm: "b", // "a" = baseline (OFF), "b" = candidate (ON)
  blind: false,
  blindFlip: new Map(),
  viewerReady: false,
};

function currentSource() {
  return state.sources[state.sourceIdx] || null;
}

function currentItems() {
  const src = currentSource();
  if (!src) return [];
  return src.kind === "ab" ? src.pairs : src.rounds;
}

function currentItem() {
  return currentItems()[state.itemIdx] || null;
}

function isSwappedForBlind(src, pair) {
  if (!state.blind || !src || !pair) return false;
  const key = `${src.id}:${pair.id}`;
  if (!state.blindFlip.has(key)) {
    state.blindFlip.set(key, (hashSeed(key) & 1) === 1);
  }
  return state.blindFlip.get(key);
}

function activeRoundId() {
  const src = currentSource();
  const item = currentItem();
  if (!src || !item) return null;
  if (src.kind === "demo") return item.id;
  return state.arm === "a" ? item.a : item.b;
}

function syncUrl() {
  const src = currentSource();
  const item = currentItem();
  const rid = activeRoundId();
  const url = new URL(location.href);
  url.searchParams.delete("game");
  if (src) url.searchParams.set("batch", src.id);
  if (item) url.searchParams.set("pair", item.id);
  if (src?.kind === "ab") url.searchParams.set("arm", state.arm);
  else url.searchParams.delete("arm");
  if (state.blind) url.searchParams.set("blind", "1");
  else url.searchParams.delete("blind");
  if (rid) url.searchParams.set("replay", rid);
  history.replaceState(history.state, "", url);
}

function renderSourceSelect() {
  elBatch.replaceChildren();
  const abGroup = document.createElement("optgroup");
  abGroup.label = "A/B Experiment Batches";
  const demoGroup = document.createElement("optgroup");
  demoGroup.label = "Recorded CS:GO Demos";
  state.sources.forEach((src, idx) => {
    const count = src.kind === "ab" ? src.pairs.length : src.rounds.length;
    const suffix = src.kind === "ab" ? `${count} pairs` : `${count} rounds`;
    const opt = new Option(`${src.title} (${suffix})`, String(idx), false, idx === state.sourceIdx);
    if (src.kind === "ab") abGroup.append(opt);
    else demoGroup.append(opt);
  });
  if (abGroup.children.length) elBatch.append(abGroup);
  if (demoGroup.children.length) elBatch.append(demoGroup);
}

function renderItemSelect() {
  const src = currentSource();
  const items = currentItems();
  elItem.replaceChildren();
  items.forEach((item, idx) => {
    let text;
    if (src.kind === "ab") {
      const fb = state.feedback[`${src.id}:${item.id}`];
      const mark = fb ? (fb.verdict === "better" ? " [+]" : fb.verdict === "worse" ? " [-]" : " [=]") : "";
      const sub = item.subtitle ? ` - ${item.subtitle}` : "";
      text = `${item.label}${sub}${mark}`;
    } else {
      const score = Array.isArray(item.scoreBefore) ? ` (${item.scoreBefore.join(":")})` : "";
      text = `Round ${(item.round ?? idx) + 1}${score} - ${item.kills ?? 0} kills`;
    }
    elItem.append(new Option(text, String(idx), false, idx === state.itemIdx));
  });
  elPrev.disabled = items.length <= 1;
  elNext.disabled = items.length <= 1;
}

function renderAbBar() {
  const src = currentSource();
  const item = currentItem();
  const isAb = src?.kind === "ab" && !!item;
  elAbGroup.hidden = !isAb;
  elVerdictRow.hidden = !isAb;
  if (!isAb) return;

  const swapped = isSwappedForBlind(src, item);
  const leftArm = swapped ? "b" : "a";
  const rightArm = swapped ? "a" : "b";

  elArmA.textContent = state.blind ? "Arm 1" : src.armALabel;
  elArmB.textContent = state.blind ? "Arm 2" : src.armBLabel;
  elArmA.dataset.arm = leftArm;
  elArmB.dataset.arm = rightArm;
  elArmA.className = "lab-seg-btn" + (state.blind ? " blind-on" : " arm-a");
  elArmB.className = "lab-seg-btn" + (state.blind ? " blind-on" : " arm-b");
  elArmA.setAttribute("aria-pressed", String(state.arm === leftArm));
  elArmB.setAttribute("aria-pressed", String(state.arm === rightArm));
  elBlind.setAttribute("aria-pressed", String(state.blind));

  renderMetricsAndVerdict(src, item);
}

function renderMetricsAndVerdict(src, pair) {
  elMetrics.replaceChildren();
  const addChip = (text, cls = "") => {
    const span = document.createElement("span");
    span.className = "lab-metric-chip" + (cls ? " " + cls : "");
    span.textContent = text;
    elMetrics.append(span);
  };

  if (state.blind) {
    addChip("Blind mode active: labels and stats hidden until you rate", "warn");
  } else {
    const m = pair.metrics || {};
    if (m.aKills != null && m.bKills != null) {
      addChip(`CT kills: ${m.aKills} vs ${m.bKills}`);
    }
    if (m.aDmgTaken != null && m.bDmgTaken != null) {
      const cls = m.bDmgTaken < m.aDmgTaken ? "good" : m.bDmgTaken > m.aDmgTaken ? "warn" : "";
      addChip(`Dmg taken: ${m.aDmgTaken} -> ${m.bDmgTaken}`, cls);
    }
    if (m.aAirShots != null && m.bAirShots != null) {
      const cls = m.bAirShots < m.aAirShots ? "good" : "";
      addChip(`Air shots: ${m.aAirShots} -> ${m.bAirShots}`, cls);
    }
    if (!elMetrics.children.length) {
      addChip(`OFF kills: ${pair.aMeta?.kills ?? 0}`);
      addChip(`ON kills: ${pair.bMeta?.kills ?? 0}`);
    }
  }

  const key = `${src.id}:${pair.id}`;
  const fb = state.feedback[key] || null;
  const ratedCount = src.pairs.filter(p => state.feedback[`${src.id}:${p.id}`]).length;
  elRateStatus.textContent = `${ratedCount}/${src.pairs.length} rated`;
  elNote.value = fb?.note || "";
  for (const btn of verdictBtns) {
    btn.setAttribute("aria-pressed", String(fb?.verdict === btn.dataset.verdict));
  }
}

async function openSelection({ preserveTime = false, preserveFollow = false, autoPlay = false } = {}) {
  const rid = activeRoundId();
  const item = currentItem();
  renderAbBar();
  syncUrl();
  if (!rid || !state.viewerReady || !frame.contentWindow.kayo3d?.loadSourceRound) return;
  try {
    await frame.contentWindow.kayo3d.loadSourceRound(rid, {
      preserveTime,
      preserveFollow,
      followName: preserveFollow ? undefined : item?.defaultFollow,
      eyes: preserveTime ? undefined : true,
      autoPlay,
    });
  } catch (err) {
    console.error(err);
    statusBox.textContent = "Could not load round: " + err.message;
  }
}

function flipArm() {
  const src = currentSource();
  if (!src || src.kind !== "ab") return;
  state.arm = state.arm === "a" ? "b" : "a";
  openSelection({ preserveTime: true, preserveFollow: true });
}

function stepItem(delta) {
  const items = currentItems();
  if (items.length <= 1) return;
  state.itemIdx = (state.itemIdx + delta + items.length) % items.length;
  renderItemSelect();
  openSelection({ preserveTime: false, preserveFollow: false });
}

async function submitVerdict(verdict) {
  const src = currentSource();
  const pair = currentItem();
  if (!src || src.kind !== "ab" || !pair) return;
  const payload = {
    batch: src.id,
    pair_id: pair.id,
    arm_a: pair.a,
    arm_b: pair.b,
    viewed_arm: state.arm,
    blind: state.blind,
    verdict,
    t: Number.isFinite(frame.contentWindow.kayo3d?.time) ? frame.contentWindow.kayo3d.time : null,
    follow: frame.contentWindow.kayo3d?.followName || "",
    note: elNote.value.trim(),
  };
  try {
    const res = await fetch("/api/csgo-lab/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error("Save failed (" + res.status + ")");
    const saved = await res.json();
    state.feedback[`${src.id}:${pair.id}`] = saved.entry;
    renderItemSelect();
    renderMetricsAndVerdict(src, pair);
    elRateStatus.textContent = `Saved (${verdict})`;
  } catch (err) {
    console.error(err);
    elRateStatus.textContent = "Save failed";
  }
}

elBatch.onchange = () => {
  state.sourceIdx = Number(elBatch.value) || 0;
  state.itemIdx = 0;
  renderItemSelect();
  openSelection({ preserveTime: false, preserveFollow: false });
};

elItem.onchange = () => {
  state.itemIdx = Number(elItem.value) || 0;
  openSelection({ preserveTime: false, preserveFollow: false });
};

elPrev.onclick = () => stepItem(-1);
elNext.onclick = () => stepItem(1);

elArmA.onclick = () => {
  const nextArm = elArmA.dataset.arm || "a";
  if (state.arm !== nextArm) {
    state.arm = nextArm;
    openSelection({ preserveTime: true, preserveFollow: true });
  }
};

elArmB.onclick = () => {
  const nextArm = elArmB.dataset.arm || "b";
  if (state.arm !== nextArm) {
    state.arm = nextArm;
    openSelection({ preserveTime: true, preserveFollow: true });
  }
};

elBlind.onclick = () => {
  state.blind = !state.blind;
  renderAbBar();
  syncUrl();
};

for (const btn of verdictBtns) {
  btn.onclick = () => submitVerdict(btn.dataset.verdict);
}

elNote.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    const active = verdictBtns.find(b => b.getAttribute("aria-pressed") === "true")?.dataset.verdict || "better";
    submitVerdict(active);
  }
});

function handleKeys(e) {
  const tag = e.target?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (frame.contentDocument?.getElementById("round-picker")?.open) return;
  if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (currentSource()?.kind === "ab") {
      e.preventDefault();
      flipArm();
    }
    return;
  }
  if (e.key === "[") { e.preventDefault(); stepItem(-1); return; }
  if (e.key === "]") { e.preventDefault(); stepItem(1); return; }
  if (e.key.toLowerCase() === "b" && currentSource()?.kind === "ab") {
    e.preventDefault();
    elBlind.click();
  }
}
window.addEventListener("keydown", handleKeys);

async function boot() {
  const opening = openingProgress();
  try {
    const res = await fetch("/api/csgo-lab/batches");
    if (!res.ok) throw new Error("Batch list unavailable (" + res.status + ").");
    const data = await res.json();
    state.feedback = data.feedback || {};
    state.sources = [...(data.batches || []), ...(data.demos || [])];

    const qs = new URLSearchParams(location.search);
    state.blind = qs.get("blind") === "1";
    if (qs.get("arm") === "a" || qs.get("arm") === "b") state.arm = qs.get("arm");

    const wantReplay = qs.get("replay");
    const wantBatch = qs.get("batch");
    const wantPair = qs.get("pair");

    if (wantBatch) {
      const idx = state.sources.findIndex(s => s.id === wantBatch);
      if (idx >= 0) state.sourceIdx = idx;
    } else if (wantReplay) {
      for (let i = 0; i < state.sources.length; i++) {
        const src = state.sources[i];
        if (src.kind === "ab") {
          const pIdx = src.pairs.findIndex(p => p.a === wantReplay || p.b === wantReplay);
          if (pIdx >= 0) {
            state.sourceIdx = i;
            state.itemIdx = pIdx;
            state.arm = src.pairs[pIdx].a === wantReplay ? "a" : "b";
            break;
          }
        } else {
          const rIdx = src.rounds.findIndex(r => r.id === wantReplay);
          if (rIdx >= 0) {
            state.sourceIdx = i;
            state.itemIdx = rIdx;
            break;
          }
        }
      }
    }

    if (wantPair) {
      const items = currentItems();
      const idx = items.findIndex(it => it.id === wantPair);
      if (idx >= 0) state.itemIdx = idx;
    }

    renderSourceSelect();
    renderItemSelect();
    renderAbBar();

    const initialReplay = activeRoundId() || wantReplay;
    if (!initialReplay) {
      opening.finish();
      statusBox.textContent = "No CS:GO recordings found in viewer-rounds yet.";
      return;
    }

    // Ensure replay-core boots with replay=<id>&eyes=1&radar=1 cleanly.
    const bootUrl = new URL(location.href);
    bootUrl.searchParams.set("replay", initialReplay);
    if (!bootUrl.searchParams.has("eyes")) bootUrl.searchParams.set("eyes", "1");
    if (!bootUrl.searchParams.has("radar")) bootUrl.searchParams.set("radar", "1");
    const firstItem = currentItem();
    if (!bootUrl.searchParams.has("follow") && firstItem?.defaultFollow) {
      bootUrl.searchParams.set("follow", firstItem.defaultFollow);
    }
    history.replaceState(history.state, "", bootUrl);

    const url = new URL("/watch3d", location.origin);
    url.search = bootUrl.search;
    url.searchParams.set("game", "csgo");
    frame.addEventListener("load", () => {
      frame.contentWindow.addEventListener("keydown", handleKeys);
      state.viewerReady = true;
      syncUrl();
      opening.finish();
    });
    frame.src = url.href;
  } catch (err) {
    console.error(err);
    opening.finish(err.message || "Could not open CS:GO Replay Lab.");
  }
}

boot();
