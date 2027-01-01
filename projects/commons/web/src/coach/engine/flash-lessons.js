import { coachFetch } from "./coachBridge.js";
export const lessons = [
  {
    round: 0, cast: 10.54, side: "right", target: "Jett", ally: true,
    setup: "Watch where Jett goes as you flash right.",
    recap: "Your flash caught Jett just before she died.",
    question: "Jett is crossing in front of you. What would you call?",
    choices: [
      ["Flash now", "Jett is facing the corner and needs time to turn away."],
      ["Call it and wait", "Give Jett time to turn away before you throw."],
    ],
    watch: "Watch what Jett can see when the flash pops.",
    evidence: "Jett died 0.67 s into the blind. No enemy was blinded.",
    cue: "Try this call before Jett crosses.",
    practice: "“Jett, turn away, I’m flashing right. Go on the pop.”",
    takeaway: "If she’s already committed, hold the flash and follow her.",
  },
  {
    round: 5, cast: 10.88, side: "left", target: "Sage", late: true, shotDelay: 1.68,
    setup: "You flash left, then peek Sage. Watch when she gets her vision back.",
    recap: "You flashed left and Sage won the fight.",
    advice: "Try turning back toward the corner sooner.",
    question: "Had Sage recovered when you fired your first shot?",
    choices: [
      ["Recovered", "Yes, Sage recovered 0.18 s before your first shot."],
      ["Still blind", "Sage had already recovered 0.18 s before your first shot."],
    ],
    watch: "Follow the orange flash from Sage’s side.",
    evidence: "Sage recovered before you fired, then won the fight.",
    cue: "Watch the gap between the end of the blind and your first shot.",
    practice: "You fired 0.18 s after Sage recovered.",
    takeaway: "Now compare a faster turn against the same Sage in round 2.",
  },
  {
    round: 1, cast: 11.09, side: "left", target: "Sage", shotDelay: 0.86,
    setup: "Watch the blind timer as you turn toward Sage and fire.",
    recap: "You flashed left and won the fight against Sage.",
    advice: "Repeat that turn as the flash pops.",
    question: "Had Sage recovered when you fired your first shot?",
    choices: [
      ["Recovered", "Sage was still blind for another 0.64 s when you fired."],
      ["Still blind", "Right, Sage still had 0.64 s of blind left."],
    ],
    watch: "Watch when Sage loses vision.",
    evidence: "You fired with 0.64 s of blind left. The kill came after Sage recovered.",
    cue: "Watch your first shot against the blind timer.",
    practice: "You fired with 0.64 s of blind left.",
    takeaway: "Next round, check whether you fire before the blind ends.",
  },
];

// Match the recording without embedding an account or match identifier in the page.
export function evidence(round, lesson) {
  const me = Object.keys(round.players).find(id => round.players[id].me);
  const flash = round.flashes.find(f => f.player === me && f.kind === "phoenix_curveball_" + lesson.side &&
    Math.abs(f.t - lesson.cast) < 0.02);
  const hit = flash?.hits.find(h => round.players[h.player]?.agent === lesson.target &&
    (round.players[h.player].team === round.players[me].team) === !!lesson.ally);
  const kill = round.kills.find(k => lesson.ally ? k.victim === hit?.player :
    !lesson.late ? k.killer === me && k.victim === hit?.player :
    k.killer === hit?.player && k.victim === me);
  const shot = round.shots.find(s => s[1] === me && s[0] >= flash?.t)?.[0];
  if (!hit || !kill || !Number.isFinite(hit.t) || !Number.isFinite(kill.t) ||
      !round.tracks[me]?.length || !round.tracks[hit.player]?.length || hit.seconds !== 1.5 ||
      Math.abs(hit.t - flash.t - 0.6) > 0.02 ||
      Math.abs(kill.t - hit.t - (lesson.ally ? 0.67 : lesson.late ? 2.14 : 1.82)) > 0.01 ||
      (lesson.late && !round.shots.some(s => s[1] === me && s[0] >= shot && s[0] < kill.t &&
        s[12]?.some(h => h.victim === hit.player))) ||
      (lesson.ally && flash.hits.some(h => round.players[h.player].team !== round.players[me].team)) ||
      (!lesson.ally && !(Math.abs(shot - hit.t - lesson.shotDelay) < 0.01))) {
    throw new Error("This recording no longer matches the lesson.");
  }
  return { me, target: hit.player, pop: hit.t, end: hit.t + hit.seconds, kill: kill.t, shot };
}

// Let the viewer see the consequence before asking about the decision.
export function previewTiming(item, data) {
  return {
    start: item.cast - 2.4,
    end: data.kill + 0.45,
    rewind: item.ally ? item.cast - 0.12 : data.shot,
  };
}

export async function flashCourse({ load, view }) {
  const { files } = await (await coachFetch("/api/replays")).json();
  const match = files.find(f => f.imported && f.map === "Summit" && f.started_at === "2026-11-20T04:54:35.809Z");
  if (!match) throw new Error("Import the November 20 Summit replay to use these lessons.");
  const panel = document.createElement("section");
  panel.id = "course";
  panel.innerHTML = `
    <div class="course-top"><a href="/before-queue">‹ Practice</a><span></span><a id="explore">Explore ↗</a></div>
    <div id="course-view"></div>
    <div class="course-sheet">
      <div id="course-track"><i></i><b></b><em></em></div>
      <div id="shot-compare" hidden></div>
      <div id="course-status"></div>
      <div id="course-copy" aria-live="polite"><h1></h1><p></p></div>
      <div id="course-actions"></div>
      <nav aria-label="Lesson chapters"></nav>
    </div>`;
  document.body.append(panel);
  const get = selector => panel.querySelector(selector);
  const actions = get("#course-actions");
  const track = get("#course-track");
  const comparison = get("#shot-compare");
  for (const example of lessons.filter(l => l.shotDelay)) {
    const row = document.createElement("div");
    row.innerHTML = `<span>Round ${example.round + 1}</span><i><b></b></i><span>${example.shotDelay.toFixed(2)} s</span>`;
    row.querySelector("b").style.left = 100 * example.shotDelay / 2 + "%";
    comparison.append(row);
  }
  const chapters = ["Watch", "Review", "Their view", "Practice"];
  let index, item, data, phase, current, start, finish, running, player, rate, response, watched;
  const button = (label, action, host = actions) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.onclick = action;
    host.append(b);
    return b;
  };
  const guide = {
    start() {
      const step = Number(new URLSearchParams(location.search).get("step"));
      return open(Number.isInteger(step) && step >= 1 && step <= lessons.length ? step - 1 : 0);
    },
    casting(t, id) {
      return data?.flight && id === data.me && t >= item.cast - 0.72 && t <= data.pop;
    },
    annotate(ctx, t, w, h, project) {
      if (data?.flight && t >= item.cast - 0.72 && t <= data.pop + 0.45) {
        drawFlight(ctx, data, t, w, h, project, player === data.me);
      }
    },
    arrive() {
      current = guide.stop;
      running = false;
      if (phase === 0) {
        watched = true;
        return show(1);
      }
      render();
    },
    update(t) {
      if (!data) return;
      current = t;
      const fraction = phase === 1 ? 1 : (t - start) / (finish - start);
      get("#course-track b").style.width = Math.max(0, Math.min(100, fraction * 100)) + "%";
      const left = Math.min(data.end, data.kill) - t;
      const blind = t >= data.pop && left > 0;
      const event = t >= data.kill ? (item.ally ? "Jett fell" : item.late ? "Sage killed you" : "Sage fell") :
        blind ? item.target + " blinded · " + (data.end - t).toFixed(2) + " s left" :
        t >= data.end ? "Sage can see again" : t >= item.cast ? "Flash in flight" : "";
      const label = (player === data.me ? "Your view" : item.target + "’s view") +
        (phase === 1 ? "   /   Rewound" : event ? "   /   " + event : "");
      if (get("#course-view").textContent !== label) get("#course-view").textContent = label;
    },
  };
  async function open(i, compare = false) {
    index = i;
    item = lessons[i];
    data = null;
    watched = compare;
    guide.highlight = null;
    comparison.hidden = true;
    track.hidden = true;
    const url = new URL(location.href);
    if (i > 0) url.searchParams.set("step", String(i + 1));
    else url.searchParams.delete("step");
    history.replaceState(null, "", url);
    actions.replaceChildren();
    get("nav").replaceChildren();
    get("#course-view").textContent = "";
    get("h1").textContent = "Loading Summit…";
    get("p").textContent = get("#course-status").textContent = "";
    get(".course-top span").textContent = `Phoenix · Round ${item.round + 1} · ${i + 1}/3`;
    get("#explore").href = `/watch3d?replay=${match.match_id}&round=${item.round}&view=round&eyes=1&t=${item.cast - 2}`;
    try {
      const round = await load(match.match_id, item.round);
      const checked = evidence(round, item);
      const res = await coachFetch(`/api/replays/${match.match_id}/rounds/${item.round}/flashes`);
      const grade = (await res.json()).flashes.find(f => Math.abs(f.t - item.cast) < 0.02);
      const path = grade?.actual_path;
      if (!path || path.length < 2 || Math.abs(path.at(-1)[0] - checked.pop) > 0.03) {
        throw new Error("The Curveball flight could not be reconstructed.");
      }
      const target = round.tracks[checked.target].reduce((a, b) =>
        Math.abs(a[0] - checked.pop) < Math.abs(b[0] - checked.pop) ? a : b);
      checked.flight = { path, target, name: item.target, side: item.side };
      data = checked;
      response = compare ? "Compare your first shot with Sage’s recovery." : "";
      show(compare ? 3 : 0);
    } catch (error) {
      get("h1").textContent = "Lesson unavailable";
      get("p").textContent = error.message;
      button("Retry", () => open(i, compare));
    }
  }
  function show(step, other = false) {
    phase = step;
    player = (phase === 2) !== other ? data.target : data.me;
    const preview = previewTiming(item, data);
    start = [preview.start, preview.rewind, item.cast - 0.72, item.cast - 0.95][phase];
    finish = phase === 0 ? preview.end : phase === 1 ? preview.rewind : data.kill + 0.18;
    guide.stop = phase === 2 && !item.ally ? data.pop :
      phase === 3 ? (item.ally ? item.cast - 0.35 : data.shot) : finish;
    rate = phase === 0 ? 0.8 : !item.ally && phase === 2 ? 0.35 : 0.55;
    current = start;
    running = phase !== 1;
    const pct = t => phase < 2 ? 0 : 100 * (t - start) / (finish - start);
    const band = get("#course-track i");
    band.hidden = phase < 2;
    band.style.left = pct(data.pop) + "%";
    band.style.width = pct(Math.min(data.end, data.kill)) - pct(data.pop) + "%";
    const marker = get("#course-track em");
    marker.hidden = phase < 2 || item.ally;
    if (!marker.hidden) marker.style.left = pct(data.shot) + "%";
    view(player, current, running ? rate : 0);
    render();
  }
  function render() {
    const done = current >= finish;
    const cue = !done && current >= guide.stop;
    const popPause = cue && phase === 2;
    const shotPause = cue && phase === 3 && !item.ally;
    guide.highlight = player === data.me && (item.ally || shotPause || phase === 1) ? data.target : null;
    comparison.hidden = !shotPause;
    track.hidden = shotPause || phase === 1;
    if (shotPause) {
      for (const [i, row] of [...comparison.children].entries()) row.classList.toggle("selected", i === index - 1);
    }
    get("#course-status").textContent = (running ? (phase === 0 ? "Watching the full play" : "Slow replay") :
      popPause ? "Paused at the pop" : shotPause ? "Paused on your first shot" : cue ? "Paused before the throw" :
      phase === 1 ? (item.ally ? "Paused before your throw" : "Paused on your first shot") : done ? "Replay complete" : "Paused") +
      " · Curveball " + item.side + (phase >= 2 ? " · Mint shows the blind" + (!item.ally ? " · Pin marks your shot" : "") : "");
    get("h1").textContent = [item.setup, response || item.question, done ? item.evidence : item.watch, cue ? item.practice : done ? item.takeaway : item.cue][phase];
    get("p").textContent = phase === 2 && done ? response : "";
    if (phase === 1) get("p").textContent = response ? (item.advice || item.evidence) : item.recap;
    if (phase === 2 && !item.ally && !done) {
      get("h1").textContent = cue ? "Your flash blinded Sage for 1.5 seconds." :
        player === data.me ? "Watch the orange flash leave your view." : item.watch;
      if (cue) get("p").textContent = response;
    }
    if (shotPause) {
      get("#course-status").textContent = "Paused on your first shot · Green shows Sage’s blind";
      get("p").textContent = item.late ? "In round 2 you turned back sooner. Compare the two peeks." :
        "You fired 0.82 s sooner after the pop than in round 6.";
    }
    actions.replaceChildren();
    actions.classList.toggle("question", phase === 1 && !response);
    if (phase === 1) {
      if (!response) {
        for (const [choice, feedback] of item.choices) button(choice, () => { response = feedback; render(); });
        button("Show me", () => { response = item.ally ? item.takeaway : item.practice; render(); });
      } else {
        button("Watch " + item.target + "’s view", () => show(2));
      }
      button("Watch again", () => show(0));
    } else {
      if (done && phase === 2) button("Practice the timing", () => show(3));
      if (done && phase === 3) {
        if (item.late) button("Compare round 2 →", () => open(2, true));
        else if (index < 2) button("Next situation →", () => open(index + 1));
        else button("Finish practice", () => location.assign("/before-queue"));
      }
      if (popPause) button("Replay your throw", () => show(3));
      else if (!done) button(cue ? "Continue replay" : running ? "Pause" : "Resume", () => {
        if (cue) {
          guide.stop = finish;
          rate = 0.55;
        }
        running = !running;
        view(player, current, running ? rate : 0);
        render();
      });
      if (shotPause) button(item.late ? "Compare round 2" : "Compare round 6", () => open(item.late ? 2 : 1, true));
      button("Replay", () => show(phase, (phase === 2) !== (player === data.target)));
      if (phase > 1 && !shotPause) button(player === data.me ? item.target + "’s view" : "Your view", () => {
        player = player === data.me ? data.target : data.me;
        view(player, current, running ? rate : 0);
        render();
      });
    }
    get("nav").replaceChildren();
    chapters.forEach((label, i) => {
      const b = button(label, () => show(i), get("nav"));
      b.disabled = (i === 1 && !watched) || (i > 1 && !response);
      if (i === phase) b.setAttribute("aria-current", "step");
    });
  }
  return guide;
}

// The camera turns away from the Curveball. Keep the throw and the target in
// a fixed overhead diagram even when the projected point leaves the screen.
function drawFlight(ctx, data, t, w, h, project, ownView) {
  const { path, target, name, side } = data.flight;
  const origin = path[0];
  const last = path.at(-1);
  const popped = t >= data.pop;
  const next = path.findIndex(p => p[0] > t);
  const a = path[next - 1] || (next === 0 ? origin : last);
  const b = path[next] || a;
  const f = a === b ? 0 : (t - a[0]) / (b[0] - a[0]);
  const point = a.map((v, i) => v + f * (b[i] - v));
  const orange = "#ffaf45";
  ctx.save();
  function dot(x, y, radius, color) {
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.fillStyle = color;
    ctx.fill();
  }
  function orb(x, y) {
    dot(x, y, popped ? 26 : 14, "#ff8d2655");
    dot(x, y, popped ? 14 : 8, orange);
    dot(x, y, popped ? 7 : 4, "#fffbe2");
  }
  const age = t - origin[0];
  const screen = project(point);
  if (ownView && age < 0.48) {
    drawToss(ctx, w, h, age, side, project(path[2] || last));
  }
  if ((!ownView || age >= 0.1) && age >= 0 && screen &&
      screen.x > 0 && screen.x < w && screen.y > 0 && screen.y < h) {
    orb(screen.x, screen.y);
  }
  if (age < 0 && ownView) {
    ctx.restore();
    return;
  }
  const scale = Math.min(1, w / 330, h / 440);
  ctx.translate(12, h < 560 ? 52 : 100);
  ctx.scale(scale, scale);
  ctx.fillStyle = "#061222ec";
  ctx.fillRect(0, 0, 238, 147);
  ctx.fillStyle = "#f7fafc";
  ctx.font = "bold 12px system-ui";
  ctx.fillText("Overhead · Estimated flash path", 119, 16);
  const xy = p => [112 + (origin[2] - p[2]) * 0.135, 124 - (p[1] - origin[1]) * 0.135];
  const [tx, ty] = xy(target);
  const [x, y] = xy(point);
  ctx.strokeStyle = orange;
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  for (const p of path) ctx.lineTo(...xy(p));
  ctx.stroke();
  ctx.setLineDash([]);
  dot(112, 124, 6, "#80f6d2");
  dot(tx, ty, 6, popped ? "#fffbe2" : "#ff737d");
  ctx.fillStyle = "white";
  ctx.fillText("You", 142, 124);
  ctx.fillText(name, tx, ty - 16);
  if (t >= origin[0]) orb(x, y);
  ctx.fillStyle = orange;
  ctx.fillText(popped ? "Pop" : "Flash", x - 33, y);
  ctx.restore();
}

// Illustrate the release in the HUD. All motion is a function of replay time
// so the same pose survives pauses, rewinds and playback speed changes.
export function tossPose(age) {
  const ease = (start, end) => {
    const u = Math.max(0, Math.min(1, (age - start) / (end - start)));
    return u * u * (3 - 2 * u);
  };
  const lift = ease(-0.72, -0.4);
  const pull = ease(-0.4, -0.16);
  const flick = ease(-0.16, 0.08);
  const drop = ease(0.04, 0.48);
  return {
    x: 0.24 + 0.05 * pull - 0.2 * flick + 0.19 * drop,
    y: 0.59 + 0.6 * (1 - lift + drop) + 0.045 * pull - 0.105 * flick + 0.11 * ease(0, 0.14),
    rotation: 0.15 + 0.32 * pull - 0.86 * flick + 0.28 * drop,
    spread: ease(-0.05, 0.09),
    release: ease(0, 0.1),
  };
}

export function drawToss(ctx, w, h, age, side, destination) {
  const pose = tossPose(age);
  const sign = side === "left" ? 1 : -1;
  const scale = Math.min(w / 470, h / 570, 1.65);
  const x = w * (0.5 + sign * pose.x);
  const y = h * pose.y;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale * sign, scale);
  ctx.rotate(pose.rotation);
  ctx.lineCap = ctx.lineJoin = "round";
  const shape = (path, color, edge = "#071321") => {
    const part = new Path2D(path);
    ctx.lineWidth = 2;
    ctx.strokeStyle = edge;
    ctx.stroke(part);
    ctx.fillStyle = color;
    ctx.fill(part);
  };
  // Sleeve and cuff lead into the heel of the palm.
  shape("M-24 42 L37 28 L310 510 L85 550 Z", "#18283b");
  shape("M-20 55 L-7 56 L151 498 L94 490 Z", "#415572");
  shape("M-29 32 L33 21 L44 51 L-19 66 Z", "#101b2a");
  shape("M-25 43 L36 32 L38 37 L-23 48 Z", "#65dcca");
  const open = pose.spread;
  function finger(bx, by, mx, my, tx, ty, r) {
    for (const [width, color] of [[r + 3, "#08121e"], [r, "#35465b"], [r * 0.48, "#53677c"]]) {
      ctx.lineWidth = width;
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(mx, my);
      ctx.lineTo(tx, ty);
      ctx.stroke();
    }
    ctx.strokeStyle = "#17243b";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(mx - 5, my + 2);
    ctx.lineTo(mx + 5, my - 2);
    ctx.stroke();
    ctx.strokeStyle = "#ffba65";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(mx - 5, my);
    ctx.lineTo(tx - 5, ty);
    ctx.stroke();
  }
  finger(-17, -9, -28-open*18, -46, -16-open*45, -67-open*15, 17);
  finger(0, -12, 4, -54, 6-open*21, -77-open*18, 18);
  finger(15, -9, 24+open*7, -49, 20+open*14, -69-open*14, 17);
  finger(27, -3, 39+open*9, -34, 36+open*29, -50-open*10, 15);
  shape("M-28 -12 Q-3 -29 33 -12 L35 7 L24 29 L-16 39 Q-39 19 -28 -12Z", "#33465a");
  shape("M-17 1 L18 -8 L23 4 L8 22 L-12 23 Z", "#1b2b3d");
  shape("M-13 8 L3 10 L14 -3 L6 16 L-8 16Z", "#ffac57");
  if (age < 0.1) {
    ctx.save();
    const u = pose.release;
    // Bridge the illustrated grip to the first stable projected path sample.
    ctx.rotate(-pose.rotation);
    const grip = age > 0 ? tossPose(0) : pose;
    const gripX = (grip.x - pose.x) * w / scale + 46 * Math.sin(grip.rotation);
    const gripY = (grip.y - pose.y) * h / scale - 46 * Math.cos(grip.rotation);
    const toX = ((destination?.x ?? w / 2) - x) / (scale * sign);
    const toY = ((destination?.y ?? h / 2) - y) / scale;
    ctx.translate(gripX + (toX - gripX) * u, gripY + (toY - gripY) * u - 160 * u * (1 - u));
    const radius = 27 * (1 - u) + 8 * u / scale;
    const glow = ctx.createRadialGradient(0,0,0,0,0,radius*2.5);
    for (const [stop, color] of [[0,"#ffffff"],[0.23,"#fffbc7"],[0.36,"#ffc14a"],[0.4,"#ff7628"],[0.42,"#ff782977"],[1,"#ff772000"]]) glow.addColorStop(stop,color);
    ctx.fillStyle = glow;
    ctx.fillRect(-80,-80,160,160);
    ctx.strokeStyle = "#ffe289";
    ctx.lineWidth = 2;
    for (const angle of [0,Math.PI]) {
      ctx.beginPath();
      ctx.arc(0,0,radius*1.18,angle+age*9,angle+age*9+2);
      ctx.stroke();
    }
    ctx.restore();
  }
  finger(-21, 16, -42-open*12, -6, -27-open*43, -29+open*24, 20);
  ctx.restore();
}
