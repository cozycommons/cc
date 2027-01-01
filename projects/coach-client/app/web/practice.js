(() => {
  const labels = {"early call": "Early call", leaning: "Leaning", solid: "Solid"};
  const titles = {
    range: [["First-shot headshots", "headshot", "%"], ["Time to kill", "kill_s", "s"], ["Crosshair off the head", "off_deg", "°"]],
    deathmatch: [["K/D", "kd", ""], ["Headshot share of hits", "headshot", "%"], ["Facing your killer", "facing", "%"]],
    ranked: [["Gunfights won", "duel", "%"], ["Crosshair off at first sight", "off_deg", "°"]],
  };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"})[c]);
  const format = (value, unit) => value == null ? "n/a" : unit === "%" ? `${Math.round(value * 100)}%`
    : value.toFixed(unit === "°" ? 1 : 2) + (unit === "s" ? " s" : unit);
  const day = (iso) => new Intl.DateTimeFormat(undefined, {month: "short", day: "numeric", timeZone: "UTC"}).format(new Date(iso));
  const pips = (n, cls) => `<span class="practice-pips ${cls}" aria-hidden="true">${"<i></i>".repeat(Math.min(n, 12))}</span>`;

  function scale(metric, unit) {
    if (metric.now == null && metric.before == null) return "";
    const top = unit === "%" ? 1 : Math.max(2, Math.ceil(Math.max(metric.now ?? 0, metric.before ?? 0)));
    const dot = (value, cls) => value == null ? "" : `<i class="${cls}" style="left:${100 * value / top}%"></i>`;
    return `<div class="practice-scale" aria-hidden="true">
      <div>${dot(metric.before, "practice-before")}${dot(metric.now, "practice-now")}</div>
      <span>${format(0, unit)}</span><span>${format(top, unit)}</span></div>`;
  }

  function card(kind, title, data, prompt, note = "") {
    if (!data.now_n && !data.before_n) {
      return `<article class="practice-card"><h3>${title}</h3><p>${prompt}</p></article>`;
    }
    const [primary] = titles[kind], metric = data.metrics[primary[1]];
    const e = metric.evidence, level = Object.keys(labels).indexOf(e.label) + 1;
    const entries = titles[kind].map(([name, key, unit]) => {
      const {now, before} = data.metrics[key];
      return `<tr><th scope="row">${name}</th><td>${format(now, unit)}</td><td>${format(before, unit)}</td></tr>`;
    }).join("");
    const count = (n, cls) => `${n} ${kind === "range" ? n === 1 ? "run" : "runs" : n === 1 ? "game" : "games"} ${pips(n, cls)}`;
    const confidence = `<div class="practice-confidence" title="${esc(e.say)}">
      <span class="practice-steps" aria-hidden="true">${"<i class='on'></i>".repeat(level)}${"<i></i>".repeat(3 - level)}</span>
      <span>${labels[e.label]} for ${primary[0].toLowerCase()}</span></div>`;
    return `<article class="practice-card"><h3>${title}</h3>
      <table><thead><tr><th scope="col">Measure</th><th scope="col" class="practice-now">This week</th>
      <th scope="col" class="practice-before">Earlier</th></tr></thead>
      <tbody>${entries}<tr><th scope="row">Sample</th><td>${count(data.now_n, "practice-now")}</td>
      <td>${count(data.before_n, "practice-before")}</td></tr></tbody></table>
      ${scale(metric, primary[2])}${confidence}${note ? `<p>${note}</p>` : ""}</article>`;
  }

  function render(data) {
    const header = "<h2>Practice</h2>";
    const rangePrompt = data.range_status === "disabled" ? "No practice range source is configured."
      : data.range_status === "unavailable" ? "Range results could not be loaded."
      : "Finish a run in the practice range.";
    const dmPrompt = "Play a Valorant Deathmatch. It will sync after you close the game.";
    const {range, ranked, deathmatch: dm} = data;
    if (!(range.now_n + range.before_n + dm.now_n + dm.before_n)) {
      return `${header}<p>${rangePrompt} ${dmPrompt} Your practice and ranked duels will show up here side by side.</p>`;
    }
    const dmMetric = dm.metrics;
    const missing = [["headshot", "shot totals"], ["facing", "your view angle"]]
      .filter(([k]) => dmMetric[k].now == null && dmMetric[k].before == null).map(([, desc]) => desc);
    const last = data.deathmatch_games[0];
    let dmNote = missing.length ? `Henrik did not report ${missing.join(" or ")} for these games.` : "";
    if (last?.distance_m != null) {
      const weapon = Object.keys(last.weapons)[0];
      dmNote += ` In the latest game, your median kill distance was ${last.distance_m.toFixed(1)} m${weapon ? ` and most kills were with the ${esc(weapon)}` : ""}.`;
    }
    if (dmMetric.facing.now != null || dmMetric.facing.before != null) {
      dmNote += ` Facing means within ${data.facing_deg}° of your killer when you died, for deaths with a recorded view angle.`;
    }
    const change = (m) => m.now == null || m.before == null ? null
      : Math.round(m.now * 100) - Math.round(m.before * 100);
    const swing = change(ranked.metrics.duel);
    let read = "Play ranked in both periods to see whether your duel win rate moved.";
    if (swing === 0) read = "Your ranked duel win rate is unchanged to the nearest percentage point.";
    else if (swing != null) {
      read = `Your ranked duel win rate is ${Math.abs(swing)} percentage ${Math.abs(swing) === 1 ? "point" : "points"} ${swing > 0 ? "higher" : "lower"} this week.`;
      const shifts = [
        ["Your range first-shot headshot rate", change(range.metrics.headshot)],
        ["Your Deathmatch K/D", change(dmMetric.kd)],
      ].filter(([, delta]) => delta != null);
      if (!shifts.length) read += " There are no practice results in both periods to compare with it yet.";
      else {
        for (const [name, delta] of shifts) {
          const verb = delta === 0 ? "stayed the same" : delta > 0 ? "went up" : "went down";
          read += ` ${name} ${verb}${Math.sign(delta) === Math.sign(swing) ? " too" : ""}.`;
        }
        read += " These numbers cannot tell us whether practice caused your ranked change.";
      }
    }
    return `${header}<p>${read}</p>
      <p class="practice-period">The last 7 days started ${day(data.week_start)}. Earlier covers the ${data.previous_weeks} weeks before that, starting ${day(data.previous_start)}.</p>
      <div class="practice-grid">
        ${card("range", "Practice range", range, rangePrompt, data.range_status === "stale" ? "Showing the last range results Tape could load." : "Time to kill counts only reps where you made the kill.")}
        ${card("deathmatch", "Deathmatch", dm, dmPrompt, dmNote)}
        ${card("ranked", "Ranked", ranked, "Play a competitive game to start tracking your ranked gunfights.", "Crosshair angle comes from replays with first-sight data within 30 m.")}
      </div>`;
  }

  let practice;
  window.fillPractice = (box) => {
    if (!box) return;
    box.innerHTML = "<h2>Practice</h2><p>Loading your practice results.</p>";
    practice ??= fetch("/api/practice").then((res) => {
      if (!res.ok) throw Error(res.status);
      return res.json();
    });
    practice.then((data) => { box.innerHTML = render(data); }).catch(() => {
      practice = null;
      box.innerHTML = "<h2>Practice</h2><p>Refresh the page to try loading your practice results again.</p>";
    });
  };
})();
