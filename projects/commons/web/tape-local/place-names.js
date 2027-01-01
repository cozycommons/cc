import * as THREE from "three";

// Bomb zones and the naming mode for a Source map's floor (geometry/source_places.py writes the file).
// The zones are hidden in first person. Naming mode tints the floor, floats names over it and lets the viewer type
// better ones, for a whole region or for one room-sized piece of it. The answers go to
// /api/place-names/<map> for the nav mesh's owner to apply.
const LIFT = 0.07, HEAD = 2.2;  // m: tint above the floor; kept above a selection's highest floor when cutting
const SHADES = [0.44, 0.56, 0.66, 0.5];

function wallBacks(places, W, walls) {
  if (!places?.length || !places[0].pieces) return null;
  const box = new THREE.Box3();
  for (const place of places) for (const piece of place.pieces) {
    for (const [, x0, y0, x1, y1] of piece.areas) {
      box.expandByPoint(W(x0, y0, 0)).expandByPoint(W(x1, y1, 0));
    }
  }
  let backs = false;
  return (p, cutFromAbove = false) => {
    // Source compiles away faces players can't see. Show the backs of room-facing
    // walls from outside the play area or above a cut. Props are closed shapes.
    const value = cutFromAbove || p.x < box.min.x || p.x > box.max.x || p.z < box.min.z || p.z > box.max.z;
    if (backs === value) return;
    backs = value;
    for (const wall of walls) {
      const m = wall.material;
      if (!m.lightMap) continue;
      m.userData.side ??= m.side;
      m.side = value ? THREE.DoubleSide : m.userData.side;
      m.needsUpdate = true;
    }
  };
}

export async function showPlaces(mapName, { scene, renderer, camera, controls, W, $, map, gestures, onBeforeCamera, onOverlay, reference, viewpoint }, naming) {
  const res = await fetch("/api/csgo-places/" + encodeURIComponent(mapName) + (reference || naming ? "" : "?zones=1"));
  if (!res.ok && (reference || naming)) throw new Error("Missing CS:GO floor bounds (" + res.status + ").");
  if (!res.ok) return;
  const data = await res.json();
  const updateWallBacks = wallBacks(data.places, W, map.walls);
  if ((reference || naming) && !updateWallBacks) throw new Error("Missing CS:GO floor bounds.");
  if (reference) {
    onBeforeCamera(() => updateWallBacks(camera.position));
    return;
  }
  const flat = new THREE.Group();
  scene.add(flat);
  const shape = (points) => {
    const geo = new THREE.BufferGeometry().setFromPoints(points);
    geo.setIndex(Array.from({ length: points.length / 4 }, (_, i) => [0, 1, 2, 0, 2, 3].map(k => k + 4 * i)).flat());
    return geo;
  };
  const quad = (points, material) => new THREE.Mesh(shape(points), material);
  // Drawn just above the floor and pulled toward the camera, so the floor under it never flickers through.
  const paint = (color, opacity) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false,
    side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });

  // ---------- bomb zones: a filled outline on the floor and a lettered badge over it ----------
  const badges = [], zones = new THREE.Group();
  flat.add(zones);
  for (const z of data.zones) {
    const [x0, y0, floor] = z.min, [x1, y1] = z.max, h = floor + LIFT + 0.02, w = 0.15;
    const ring = [[x0, y0, x1, y0 + w], [x0, y1 - w, x1, y1], [x0, y0, x0 + w, y1], [x1 - w, y0, x1, y1]];
    const corners = ([a, b, c, d]) => [W(a, b, h), W(c, b, h), W(c, d, h), W(a, d, h)];
    const edge = quad(ring.flatMap(corners), paint(0xffc233, 0.95));
    edge.userData.zone = z.letter;
    zones.add(edge, quad(corners([x0, y0, x1, y1]), paint(0xffc233, 0.14)));
    const el = document.createElement("div");
    el.className = "lb zone";
    el.textContent = z.letter;
    el.title = "Bombsite " + z.letter;
    $("labels").append(el);
    badges.push({ el, at: W((x0 + x1) / 2, (y0 + y1) / 2, floor + 1.4), x: 0, y: 0, shown: false });
  }
  // The badges are drawn on every CS:GO round, with the Callouts box, and place names keep clear of them.
  const spot = new THREE.Vector3();
  onOverlay(() => {
    const r = renderer.domElement.getBoundingClientRect();
    zones.visible = !viewpoint();
    for (const b of badges) {
      spot.copy(b.at).project(camera);
      b.shown = zones.visible && $("calls").checked && spot.z < 1 && spot.z > -1;
      b.x = (spot.x + 1) / 2 * r.width; b.y = (1 - spot.y) / 2 * r.height;
      b.el.style.display = b.shown ? "flex" : "none";
      b.el.style.left = b.x + "px"; b.el.style.top = b.y + "px";
    }
  });
  if (!data.places?.length || !data.places[0].pieces) return;

  // ---------- regions and their pieces ----------
  // Where a patch of floor shows its name: the middle of the area nearest its centre of mass, so the label
  // is over its own floor even when the patch is L-shaped.
  const summary = (quads) => {
    const box = new THREE.Box3(), sum = new THREE.Vector3();
    let area = 0;
    for (const q of quads) { sum.addScaledVector(q.mid, q.size); area += q.size; for (const v of q.at) box.expandByPoint(v); }
    sum.divideScalar(area);
    const anchor = quads.reduce((b, q) => q.mid.distanceToSquared(sum) < b.mid.distanceToSquared(sum) ? q : b).mid.clone();
    return { anchor, top: box.max.y, reach: box.getSize(new THREE.Vector3()).length() / 2, box, size: area };
  };
  const label = () => {
    const el = document.createElement("div");
    el.className = "lb place";
    $("labels").append(el);
    return el;
  };
  const floorQuads = (rows) => rows.map(([, x0, y0, x1, y1, a, b, c, d]) => {
    const at = [W(x0, y0, a + LIFT), W(x1, y0, b + LIFT), W(x1, y1, c + LIFT), W(x0, y1, d + LIFT)];
    return { at, mid: at[0].clone().add(at[2]).multiplyScalar(0.5), size: (x1 - x0) * (y1 - y0) };
  });
  // A square is one nav area, the smallest floor that can carry a name. A piece is squares that share a name:
  // the exporter's room-sized patches (`base`), and the parts he cut out of them himself (`cuts`), which take
  // their squares away from the patches. build() lays them out as `pieces`.
  const whole = new THREE.Box3(), squares = new Map(), base = [];
  const regions = data.places.map((p, r) => {
    const all = [];
    for (const piece of p.pieces) {
      const quads = floorQuads(piece.areas);
      for (const [k, q] of quads.entries()) { q.id = piece.areas[k][0]; q.region = r; squares.set(q.id, q); }
      base.push({ kind: "piece", key: String(piece.key), region: r, own: null, shade: piece.shade, all: quads, quads, label: label() });
      all.push(...quads);
    }
    const s = summary(all);
    whole.union(s.box);
    return { kind: "region", old: p.name, name: p.name, done: false, pieces: [], ...s, label: label() };
  });
  let pieces = [], tints = [];
  const cuts = [];
  const newCut = (name, quads) => ({ kind: "piece", key: "cut" + Math.min(...quads.map(q => q.id)), cut: true, region: quads[0].region, own: name, shade: 2, quads, label: label() });

  // ---------- proposed callouts (geometry/source_callouts.py): swaths, the fight spaces in them, the spots in those ----------
  // Each group is a list of nav areas with a proposed name, the nearest name the game can store and why it exists.
  // A proposal stays marked proposed until he accepts it or types his own name; nothing is saved for him.
  const SUBS = { swaths: "Swaths", fights: "Fight spaces", spots: "Spots" };
  const proposal = await fetch("/api/csgo-callouts/" + encodeURIComponent(mapName)).then(r => r.ok ? r.json() : null).catch(() => null);
  const rect = new Map();
  for (const p of data.places) for (const piece of p.pieces) for (const a of piece.areas) rect.set(a[0], a);
  const calls = [];
  if (proposal?.nav_sha256 === data.nav_sha256) for (const sub of Object.keys(SUBS)) for (const g of proposal[sub] ?? []) {
    const quads = floorQuads(g.areas.filter(id => rect.has(id)).map(id => rect.get(id)));
    if (!quads.length) continue;
    const mesh = quad(quads.flatMap(q => q.at), paint(0xffffff, 0.5));
    mesh.userData.callout = calls.length;
    mesh.visible = false;
    flat.add(mesh);
    calls.push({ kind: "callout", sub, id: sub + ":" + g.key, proposed: g.name, name: g.name, done: false, game: g.game, reason: g.reason,
      ids: g.areas, quads, mesh, ...summary(quads), label: label() });
  }
  // The edge of a patch of squares as strips, so neighbouring pieces of one colour can be told apart. A side
  // of a square is an edge where no other square of the same patch lies against it.
  function outline(quads, half) {
    const strips = [];
    const sides = quads.flatMap(q => [0, 1, 2, 3].map(k => [q.at[k], q.at[(k + 1) % 4], q]));
    for (const [a, b, q] of sides) {
      const along = Math.abs(a.x - b.x) > Math.abs(a.z - b.z) ? "x" : "z", across = along === "x" ? "z" : "x";
      let open = [[Math.min(a[along], b[along]), Math.max(a[along], b[along])]];
      for (const [c, d, other] of sides) {
        if (other === q || Math.abs(c[across] - d[across]) > 0.01 || Math.abs(c[across] - a[across]) > 0.03 || Math.abs(c.y + d.y - a.y - b.y) > 2) continue;
        const lo = Math.min(c[along], d[along]), hi = Math.max(c[along], d[along]);
        open = open.flatMap(([s, e]) => hi <= s || lo >= e ? [[s, e]] : [[s, Math.max(s, lo)], [Math.min(e, hi), e]].filter(([u, v]) => v - u > 0.02));
      }
      for (const [s, e] of open) {
        const at = (t) => a.clone().lerp(b, (t - a[along]) / (b[along] - a[along])).setY(a.y + (b.y - a.y) * (t - a[along]) / (b[along] - a[along]) + 0.02);
        const u = at(s), v = at(e), w = new THREE.Vector3();
        w[across] = half;
        strips.push(u.clone().sub(w), v.clone().sub(w), v.clone().add(w), u.clone().add(w));
      }
    }
    return strips;
  }
  const edges = quad([], paint(0x05070a, 0.8));
  // While he cuts a part out: every square's own edge, and the squares picked so far in white.
  const grid = quad([...squares.values()].flatMap(q => outline([q], 0.025)), paint(0xffffff, 0.55));
  const chosen = quad([], paint(0xffffff, 0.8));
  grid.visible = chosen.visible = false;
  flat.add(edges, grid, chosen);
  whole.getCenter(map.center);
  // With no round to follow, start high enough to see every region.
  const span = whole.getSize(new THREE.Vector3());
  map.view = map.center.clone().add(new THREE.Vector3(0, Math.max(span.x, span.z) * 1.05, Math.max(span.x, span.z) * 0.3));

  const saved = await fetch("/api/place-names/" + encodeURIComponent(mapName)).then(r => r.json()).catch(() => ({}));
  for (const r of regions) if (saved.names?.[r.old]) { r.name = saved.names[r.old]; r.done = true; }
  for (const p of base) if (saved.pieces?.[p.key]) p.own = saved.pieces[p.key];
  const cutAway = new Set();
  for (const c of Array.isArray(saved.cuts) ? saved.cuts : []) {
    const quads = (c.areas ?? []).map(id => squares.get(id)).filter(q => q && !cutAway.has(q.id));
    for (const q of quads) cutAway.add(q.id);
    if (quads.length && c.name) cuts.push(newCut(c.name, quads));
  }
  for (const c of calls) if (saved.callouts?.[c.id]) { c.name = saved.callouts[c.id]; c.done = true; }
  const known = new Set(data.game_names);

  // ---------- state to screen ----------
  // The page reopens in the level it was left in, so pieces named last time are in view again.
  const recall = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
  const remember = (key, value) => { try { localStorage.setItem(key, value); } catch { /* private window: not kept */ } };
  const levels = calls.length ? ["region", "piece", "callout"] : ["region", "piece"];
  let on = false, level = levels.includes(recall("biden-place-level")) ? recall("biden-place-level") : "region", selected = null, cutY = Infinity, fly = null;
  let sub = SUBS[recall("biden-callout-level")] ? recall("biden-callout-level") : "swaths";
  if (!calls.length) document.querySelector('#place-level [data-level="callout"]')?.remove();
  const listOf = (kind) => kind === "region" ? regions : kind === "piece" ? pieces : calls;
  const showing = (it) => it.kind === level && (it.kind !== "callout" || it.sub === sub);
  const plane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
  // The cut applies to the map and the tints, not the sky box, which would otherwise go black overhead.
  const cuttable = [];
  scene.traverse(o => { if (o.isMesh && o.material.depthTest !== false) cuttable.push(o.material); });
  renderer.localClippingEnabled = true;
  // Lay the squares out as pieces again: at the start, and after a part is cut out or put back.
  function build() {
    for (const m of tints) { flat.remove(m); m.geometry.dispose(); m.material.dispose(); }
    const taken = new Set(cuts.flatMap(c => c.quads.map(q => q.id)));
    for (const p of base) { p.quads = p.all.filter(q => !taken.has(q.id)); if (!p.quads.length) p.label.style.display = "none"; }
    pieces = [...base, ...cuts].filter(p => p.quads.length);
    for (const r of regions) r.pieces = [];
    for (const [i, p] of pieces.entries()) {
      p.ids = p.quads.map(q => q.id);
      p.mesh = quad(p.quads.flatMap(q => q.at), paint(0xffffff, 0.5));
      p.mesh.userData.piece = i;
      flat.add(p.mesh);
      Object.assign(p, summary(p.quads));
      regions[p.region].pieces.push(i);
    }
    tints = pieces.map(p => p.mesh);
    edges.geometry.dispose();
    edges.geometry = shape(pieces.flatMap(p => outline(p.quads, 0.07)));
    setCut(cutY);
  }
  // A name behind a wall is hidden by comparing its distance with the map's at the same spot on screen. The
  // map's distances come from a small picture of the scene drawn a few times a second, each pixel holding how
  // far the surface is, which costs one cheap extra draw and no ray tests.
  const FAR = 400, SEEN_W = 192, SEEN_H = 108;
  const seen = new THREE.WebGLRenderTarget(SEEN_W, SEEN_H), seenPixels = new Uint8Array(SEEN_W * SEEN_H * 4);
  const depthLook = new THREE.ShaderMaterial({ clipping: true, uniforms: { far: { value: FAR } },
    vertexShader: `#include <common>
      #include <clipping_planes_pars_vertex>
      varying float vAway;
      void main() {
        #include <begin_vertex>
        #include <project_vertex>
        #include <clipping_planes_vertex>
        vAway = -mvPosition.z;
      }`,
    fragmentShader: `#include <clipping_planes_pars_fragment>
      uniform float far; varying float vAway;
      void main() {
        #include <clipping_planes_fragment>
        float d = clamp(vAway / far, 0.0, 1.0) * 255.0;
        gl_FragColor = vec4(floor(d) / 255.0, fract(d), 0.0, 1.0);
      }` });
  const skies = [], ink = new THREE.Color();
  scene.traverse(o => { if (o.isMesh && o.material.depthTest === false) skies.push(o); });
  let seenAt = 0, seenOk = false;
  const seenEye = new THREE.Matrix4(), seenProjection = new THREE.Matrix4(), hiddenByWall = new Set();
  function look() {
    const target = renderer.getRenderTarget(), alpha = renderer.getClearAlpha(), back = scene.background;
    renderer.getClearColor(ink);
    for (const s of skies) s.visible = false;
    scene.overrideMaterial = depthLook; scene.background = null;
    renderer.setRenderTarget(seen); renderer.setClearColor(0xffffff, 1); renderer.clear();
    renderer.render(scene, camera);
    renderer.readRenderTargetPixels(seen, 0, 0, SEEN_W, SEEN_H, seenPixels);
    scene.overrideMaterial = null; scene.background = back;
    for (const s of skies) s.visible = true;
    renderer.setRenderTarget(target); renderer.setClearColor(ink, alpha);
    seenEye.copy(camera.matrixWorld);
    seenProjection.copy(camera.projectionMatrix);
    seenOk = true;
  }
  // How far the map's surface is at a screen spot (-1..1 both ways): the furthest of the 3 by 3 pixels around it,
  // so a name beside a wall's edge does not flicker.
  function surface(x, y) {
    const px = Math.floor((x + 1) / 2 * SEEN_W), py = Math.floor((y + 1) / 2 * SEEN_H);
    let far = 0;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const k = 4 * (Math.min(Math.max(py + j, 0), SEEN_H - 1) * SEEN_W + Math.min(Math.max(px + i, 0), SEEN_W - 1));
      far = Math.max(far, (seenPixels[k] + seenPixels[k + 1] / 255) / 255 * FAR);
    }
    return far;
  }
  const nameOf = (p) => p.own ?? regions[p.region].name;
  const item = (s) => s && listOf(s.kind)[s.i];
  // Floor given the same name is one place, so it shares one colour, whatever region it started in.
  let hues = new Map();
  function colour(name, shade) {
    const key = name.toLowerCase();
    if (!hues.has(key)) hues.set(key, hues.size);
    return new THREE.Color().setHSL((hues.get(key) * 0.618034) % 1, 0.8, shade);
  }
  const css = (c) => "#" + c.getHexString();
  function answer() {
    const merged = {}, areas = {};
    for (const r of regions) (merged[r.name] ??= new Set()).add(r.old);
    for (const p of pieces) { if (p.own) (merged[p.own] ??= new Set()).add(regions[p.region].old); for (const id of p.ids) areas[id] = nameOf(p); }
    const used = new Set([...regions.map(r => r.name), ...pieces.filter(p => p.own).map(p => p.own)]);
    return {
      map: mapName, nav_sha256: data.nav_sha256,
      // names holds the regions he has checked; a region he has not looked at yet is listed, not guessed.
      names: Object.fromEntries(regions.filter(r => r.done).map(r => [r.old, r.name])),
      unchecked: regions.filter(r => !r.done).map(r => r.old),
      // A piece with its own name, by its lowest nav area number, with every nav area it covers.
      pieces: Object.fromEntries(pieces.filter(p => p.own && !p.cut).map(p => [p.key, { name: p.own, was: regions[p.region].old, areas: p.ids }])),
      // A part he cut out himself, with the regions its squares came from.
      cuts: cuts.map(c => ({ name: c.own, was: [...new Set(c.quads.map(q => regions[q.region].old))], areas: c.ids })),
      merged: Object.fromEntries(Object.entries(merged).filter(([, olds]) => olds.size > 1).map(([n, olds]) => [n, [...olds]])),
      // Proposed callouts he confirmed (as proposed) or renamed, with the nearest name a nav mesh can hold.
      callouts: Object.fromEntries(calls.filter(c => c.done).map(c => [c.id, { name: c.name, proposed: c.proposed, game: c.game, areas: c.ids }])),
      not_in_game_list: [...used].filter(n => !known.has(n)),
      areas,
    };
  }
  function refresh() {
    hues = new Map();
    for (const r of regions) colour(r.name, 0.5);
    const picked = item(selected);
    for (const [i, p] of pieces.entries()) {
      const chosen = selected && (selected.kind === "piece" ? selected.i === i : selected.i === p.region);
      const c = colour(nameOf(p), level === "piece" ? SHADES[p.shade] : 0.55);
      p.mesh.material.color.copy(c);
      p.mesh.material.opacity = chosen ? 0.72 : selected ? 0.38 : 0.55;
      p.label.textContent = nameOf(p);
      p.label.style.borderColor = css(c);
      p.label.classList.toggle("on", picked === p);
    }
    for (const r of regions) {
      r.label.textContent = r.name;
      r.label.style.borderColor = css(colour(r.name, 0.55));
      r.label.classList.toggle("on", picked === r);
    }
    for (const p of pieces) p.mesh.visible = on && level !== "callout";
    for (const [i, c] of calls.entries()) {
      const shown = on && showing(c), chosen = selected?.kind === "callout" && selected.i === i;
      c.mesh.visible = shown;
      if (!shown) continue;
      const col = colour(c.name, 0.5);
      c.mesh.material.color.copy(col);
      c.mesh.material.opacity = chosen ? 0.72 : selected ? 0.38 : c.done ? 0.55 : 0.42;
      c.label.textContent = c.name;
      c.label.style.borderColor = css(col);
      c.label.classList.toggle("on", picked === c);
      c.label.classList.toggle("proposed", !c.done);
    }
    $("callout-level").hidden = level !== "callout";
    for (const b of document.querySelectorAll("#callout-level button")) b.setAttribute("aria-pressed", String(b.dataset.sub === sub));
    if (level === "callout") {
      const mine = calls.map((c, i) => [c, i]).filter(([c]) => c.sub === sub);
      $("place-list").replaceChildren(...mine.map(([c, i]) => {
        const row = document.createElement("button");
        row.className = "place-row" + (selected?.kind === "callout" && selected.i === i ? " on" : "");
        const chip = document.createElement("i");
        chip.style.background = css(colour(c.name, 0.5));
        row.append(chip, c.name + (c.done ? (c.name === c.proposed ? " ✓" : " ✓ (proposed " + c.proposed + ")") : " · proposed"));
        row.onclick = () => select("callout", i);
        return row;
      }));
    } else $("place-list").replaceChildren(...regions.map((r, i) => {
      const row = document.createElement("button");
      row.className = "place-row" + (selected && (selected.kind === "region" ? selected.i === i : pieces[selected.i].region === i) ? " on" : "");
      const chip = document.createElement("i");
      chip.style.background = css(colour(r.name, 0.55));
      const own = r.pieces.filter(k => pieces[k].own).length;
      const note = level === "piece" ? " · " + own + " of " + r.pieces.length + " pieces named" : (r.name === r.old ? "" : " (was " + r.old + ")") + (r.done ? " ✓" : "");
      row.append(chip, r.name + note);
      // In pieces view a region's row opens its first piece that has no name of its own yet.
      row.onclick = () => level === "piece" && r.pieces.length ? select("piece", r.pieces.find(k => !pieces[k].own) ?? r.pieces[0]) : select("region", i);
      return row;
    }));
    const mine = calls.filter(c => c.sub === sub);
    const text = level === "callout" ? mine.filter(c => c.done).length + " of " + mine.length + " " + SUBS[sub].toLowerCase() + " confirmed"
      : level === "piece" ? pieces.filter(p => p.own).length + " of " + pieces.length + " pieces have their own name"
      : regions.filter(r => r.done).length + " of " + regions.length + " regions checked";
    $("place-count").textContent = text;
    $("places-toggle").textContent = text;
    $("place-json").value = JSON.stringify(answer(), null, 1);
    $("place-options").replaceChildren(...[...new Set([...regions.map(r => r.name), ...pieces.filter(p => p.own).map(p => p.own), ...calls.map(c => c.name), ...data.game_names])].map(n => new Option(n)));
    for (const b of document.querySelectorAll("#place-level button")) b.setAttribute("aria-pressed", String(b.dataset.level === level));
    edges.visible = on && level === "piece";
  }
  function setCut(y) {
    cutY = y;
    $("place-cut").value = Math.min(y, Number($("place-cut").max));
    plane.constant = y;
    const cutting = on && y < Number($("place-cut").max);
    for (const m of [...cuttable, ...tints.map(t => t.material)]) {
      if (!!m.clippingPlanes === cutting) continue;
      m.clippingPlanes = cutting ? [plane] : null;
      m.needsUpdate = true;
    }
    if (!!depthLook.clippingPlanes !== cutting) {
      depthLook.clippingPlanes = cutting ? [plane] : null;
      depthLook.needsUpdate = true;
    }
    seenAt = 0;
    seenOk = false;
    hiddenByWall.clear();
    cutOn = cutting;
  }
  let cutOn = false;
  // The nav squares tapped so far while he cuts a part out, and the cut being changed if that is how it started.
  let picking = null, editing = null;
  function showPicking() {
    const it = item(selected);
    document.body.classList.toggle("picking", !!picking);
    grid.visible = on && !!picking;
    chosen.geometry.dispose();
    chosen.geometry = shape(picking ? [...picking].flatMap(id => squares.get(id).at.map(v => v.clone().setY(v.y + 0.03))) : []);
    chosen.visible = on && !!picking && picking.size > 0;
    $("namer-cut").hidden = !!picking || !selected;
    $("namer-cut").textContent = it?.cut ? "Change its squares" : "Cut a part out";
    $("namer-back").hidden = !!picking || !it?.cut;
    $("namer-name").placeholder = picking ? "Name for this part" : "";
    if (picking) $("namer-hint").textContent = picking.size ? picking.size + (picking.size === 1 ? " square" : " squares") + " picked. Tap more, or type its name and press Save."
      : "Tap the squares of floor that belong together. A square is the smallest floor that can carry its own name.";
  }
  function dropCut(c) { cuts.splice(cuts.indexOf(c), 1); c.label.remove(); }
  // stay: keep the camera where it is, for a part he has just cut out and is still looking at.
  function select(kind, i, stay = false) {
    selected = { kind, i };
    picking = editing = null;
    const it = item(selected), name = kind === "piece" ? nameOf(it) : it.name;
    $("namer-form").hidden = false;
    $("namer-chip").style.background = css(colour(name, 0.55));
    $("namer-name").value = name;
    $("namer-accept").hidden = kind !== "callout" || it.done;
    $("namer-hint").textContent = it.cut ? "A part you cut out of " + regions[it.region].name + "."
      : kind === "piece" ? "Part of " + regions[it.region].name + ". Name it " + regions[it.region].name + " again to undo a name of its own."
      : kind === "callout" ? (it.done ? "Confirmed. " : "Proposed, not confirmed yet. ") + it.reason + " Nearest name the game can store: " + it.game + "." : "";
    showPicking();
    if (stay) { refresh(); return; }
    // Roofs and upper floors above the selection come off. Look down on it from the side the camera is on now.
    setCut(it.top + HEAD);
    const side = camera.position.clone().sub(controls.target).setY(0);
    if (side.lengthSq() < 0.01) side.set(0, 0, 1);
    // Far enough back to see what is around it, and further on a tall narrow screen.
    const small = kind === "piece" || (kind === "callout" && it.sub !== "swaths");
    const far = Math.min(Math.max(it.reach * (small ? 3 : 1.9), small ? 20 : 12), 75) * (camera.aspect < 1 ? 1.5 : 1);
    fly = { t: 0, target: it.anchor.clone(), eye: it.anchor.clone().addScaledVector(side.normalize(), far * 0.5).add(new THREE.Vector3(0, far * 0.85, 0)),
      fromTarget: controls.target.clone(), fromEye: camera.position.clone() };
    refresh();
    document.getElementById("place-editor").classList.remove("open");
    if (!matchMedia("(pointer: coarse)").matches) $("namer-name").select();
  }
  function deselect() {
    $("namer-form").hidden = true; $("namer-accept").hidden = true; $("namer-hint").textContent = "";
    selected = picking = editing = null;
    showPicking(); setCut(Infinity); refresh();
  }
  async function send() {
    const a = answer();
    const res = await fetch("/api/place-names/" + encodeURIComponent(mapName), { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ names: a.names, pieces: Object.fromEntries(Object.entries(a.pieces).map(([k, v]) => [k, v.name])),
        cuts: a.cuts.map(c => ({ name: c.name, areas: c.areas })), areas: a.areas,
        callouts: Object.fromEntries(Object.entries(a.callouts).map(([k, v]) => [k, v.name])), nav_sha256: a.nav_sha256 }) }).catch(() => null);
    $("place-saved").textContent = res?.ok ? "Saved at " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + "." : "Saving failed. Your names are still on this page; press Save again.";
    return !!res?.ok;
  }
  async function save() {
    const it = item(selected), name = $("namer-name").value.trim().replace(/\s+/g, " ").slice(0, 60);
    if (picking && !picking.size) { $("namer-hint").textContent = "Tap at least one square of floor first."; return; }
    if (!name) { $("namer-hint").textContent = "Type a name first."; return; }
    if (picking) {
      // The picked squares become a piece of their own, out of whatever pieces and earlier cuts held them.
      const ids = picking;
      if (editing) dropCut(editing);
      for (let i = cuts.length - 1; i >= 0; i--) {
        const c = cuts[i];
        c.quads = c.quads.filter(q => !ids.has(q.id));
        if (!c.quads.length) dropCut(c);
      }
      const cut = newCut(name, [...ids].map(id => squares.get(id)));
      cuts.push(cut);
      build();
      select("piece", pieces.indexOf(cut), true);
      await send();
      return;
    }
    if (selected.kind === "region" || selected.kind === "callout") { it.name = name; it.done = true; }
    else it.own = !it.cut && name.toLowerCase() === regions[it.region].name.toLowerCase() ? null : name;
    refresh();
    if (!await send()) return;
    // On to the next one not done: regions in list order, pieces through this region first and then the rest.
    if (selected.kind === "region") {
      const todo = regions.map((_, k) => (selected.i + 1 + k) % regions.length).find(k => !regions[k].done);
      if (todo === undefined) deselect(); else select("region", todo);
    } else if (selected.kind === "callout") {
      const todo = calls.map((_, k) => (selected.i + 1 + k) % calls.length).find(k => calls[k].sub === sub && !calls[k].done);
      if (todo === undefined) deselect(); else select("callout", todo);
    } else {
      const order = [...regions[it.region].pieces, ...pieces.keys()].filter(k => k !== selected.i);
      const todo = order.find(k => !pieces[k].own && k > selected.i && pieces[k].region === it.region) ?? order.find(k => !pieces[k].own);
      if (todo === undefined) deselect(); else select("piece", todo);
    }
  }
  function setOn(value) {
    on = value;
    document.body.classList.toggle("naming", on);
    if (!on) { $("namer-form").hidden = true; selected = picking = editing = null; }
    showPicking();
    setCut(on ? cutY : Infinity);
    refresh();
  }

  // ---------- controls ----------
  $("place-cut").min = whole.min.y + 1; $("place-cut").max = whole.max.y + HEAD + 0.5; $("place-cut").step = 0.1;
  $("place-cut").oninput = (e) => setCut(Number(e.target.value));
  $("naming").checked = naming;
  $("naming-wrap").hidden = false;
  $("naming").onchange = (e) => setOn(e.target.checked);
  $("namer-form").onsubmit = (e) => { e.preventDefault(); save(); };
  $("namer-skip").onclick = () => {
    if (selected.kind === "callout") {
      const next = calls.map((_, k) => (selected.i + 1 + k) % calls.length).find(k => calls[k].sub === sub);
      select("callout", next);
    } else select(selected.kind, (selected.i + 1) % listOf(selected.kind).length);
  };
  // One tap keeps the proposed name and marks it his.
  $("namer-accept").onclick = () => { $("namer-name").value = item(selected).name; save(); };
  for (const b of document.querySelectorAll("#callout-level button")) b.onclick = () => {
    sub = b.dataset.sub;
    remember("biden-callout-level", sub);
    if (selected?.kind === "callout") deselect(); else refresh();
  };
  $("namer-close").onclick = deselect;
  // Cutting works on the small pieces, whatever level he started from.
  $("namer-cut").onclick = () => {
    const it = item(selected);
    level = "piece";
    remember("biden-place-level", level);
    editing = it.cut ? it : null;
    picking = new Set(editing ? it.ids : []);
    $("namer-name").value = editing ? it.own : "";
    $("namer-accept").hidden = true;
    refresh();
    showPicking();
  };
  $("namer-back").onclick = async () => {
    dropCut(item(selected));
    build();
    deselect();
    await send();
  };
  for (const b of document.querySelectorAll("#place-level button")) b.onclick = () => {
    level = b.dataset.level;
    remember("biden-place-level", level);
    if (picking) { deselect(); return; }
    // Keep looking at the same floor: a region opens as its first piece, a piece as its region.
    if (selected && (selected.kind === "callout") !== (level === "callout")) deselect();
    else if (selected?.kind === "region" && level === "piece" && regions[selected.i].pieces.length) select("piece", regions[selected.i].pieces[0]);
    else if (selected?.kind === "piece" && level === "region") select("region", pieces[selected.i].region);
    else refresh();
  };
  $("places-toggle").onclick = () => document.getElementById("place-editor").classList.toggle("open");
  $("namer-name").oninput = (e) => {
    const v = e.target.value.trim();
    $("namer-hint").textContent = v && !known.has(v) && known.size ? "Not in the game's own list of place names, so the game can't show it. It still saves." : "";
  };
  $("place-copy").onclick = async () => {
    $("place-json").select();
    const ok = await navigator.clipboard?.writeText($("place-json").value).then(() => true, () => false);
    $("place-saved").textContent = ok ? "Copied." : "Select the text in the box and copy it.";
  };
  // Pick from the last rendered camera, including any wall adjustment, like the displayed labels.
  const ray = new THREE.Raycaster(), pickCamera = new THREE.PerspectiveCamera();
  let drawn = [];  // the names on screen in the last frame
  controls.addEventListener("start", () => { fly = null; });
  gestures.onTap(e => {
    if (!on) return;
    const r = renderer.domElement.getBoundingClientRect();
    // Names take no touches themselves, so a drag or pinch that starts on one still moves the camera.
    // A tap within 22 px of a name's middle line counts as a tap on it.
    const name = !picking && drawn.find(s => Math.abs(e.clientX - r.left - s.x) < s.half + 6 && Math.abs(e.clientY - r.top - s.y) < 22);
    if (name) { select(name.it.kind, listOf(name.it.kind).indexOf(name.it)); return; }
    ray.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2), pickCamera);
    // The raycaster does not skip hidden meshes, so only the floor of the level in view is tested.
    const floor = level === "callout" ? calls.filter(showing).map(c => c.mesh) : tints;
    const hits = ray.intersectObjects([...map.walls, ...floor], false).filter(h => h.point.y <= cutY + 0.01);
    // Coloured floor in plain sight wins. A tap on a roof has none in sight, so it takes the highest floor under it.
    const tinted = (h) => h?.object.userData.piece !== undefined || h?.object.userData.callout !== undefined;
    const hit = tinted(hits[0]) ? hits[0] : hits.find(tinted);
    if (hit?.object.userData.callout !== undefined) { select("callout", hit.object.userData.callout); return; }
    const i = hit?.object.userData.piece;
    if (picking) {
      // Two triangles a square, in the order the piece lists its squares.
      const q = i !== undefined && pieces[i].quads[Math.floor(hit.faceIndex / 2)];
      if (q) {
        if (picking.has(q.id)) picking.delete(q.id);
        else picking.add(q.id);
        showPicking();
      }
      return;
    }
    if (i === undefined) return;
    if (level === "piece") select("piece", i);
    else select("region", pieces[i].region);
  });

  // ---------- labels: nearest first, and one that would sit on another or repeat a name next to it is left out ----------
  const at = new THREE.Vector3(), away3 = new THREE.Vector3();
  onBeforeCamera(() => {
    if (fly) {
      fly.t = Math.min(1, fly.t + 0.07);
      const k = fly.t * fly.t * (3 - 2 * fly.t);
      controls.target.lerpVectors(fly.fromTarget, fly.target, k);
      camera.position.lerpVectors(fly.fromEye, fly.eye, k);
      if (fly.t === 1) fly = null;
    }
    updateWallBacks(camera.position, cutOn && camera.position.y > cutY);
  });
  onOverlay(() => {
    if (on) pickCamera.copy(camera);
    const r = renderer.domElement.getBoundingClientRect(), picked = item(selected), want = [];
    // Bomb zone badges are placed first, so no name lands on one.
    const shown = badges.filter(b => b.shown).map(b => ({ x: b.x, y: b.y, half: 18, text: "" }));
    // Walls hide names when the camera is among them or a cut has opened the roofs. From high above with
    // nothing cut, roofs would hide every indoor name, so there the names all show.
    const close = camera.position.distanceTo(controls.target);
    const walled = on && (close < 30 || cutY < Infinity);
    if (walled && performance.now() - seenAt > 250) { look(); seenAt = performance.now(); }
    // Keep the last visibility decision while moving, rather than testing new screen
    // positions against an old depth image and hiding unrelated labels.
    const useDepth = walled && seenOk && seenProjection.equals(camera.projectionMatrix) &&
      seenEye.elements.every((v, i) => Math.abs(v - camera.matrixWorld.elements[i]) < 1e-5);
    if (useDepth || !walled) hiddenByWall.clear();
    // Close to the ground the far names would crowd the view, so only near ones show.
    const reach = 1.6 * close + 12;
    for (const it of [...regions, ...pieces, ...calls]) {
      it.label.style.display = "none";
      if (!on || !showing(it) || it.anchor.y > cutY) continue;
      if (it !== picked && camera.position.distanceTo(it.anchor) > reach) continue;
      at.copy(it.anchor).setY(it.anchor.y + 1.2).project(camera);
      if (at.z > 1 || at.z < -1 || Math.abs(at.x) > 1.05 || Math.abs(at.y) > 1.05) continue;
      if (walled && it !== picked) {
        if (useDepth) {
          const away = -away3.copy(it.anchor).setY(it.anchor.y + 1.2).applyMatrix4(camera.matrixWorldInverse).z;
          if (surface(at.x, at.y) < away - 0.8) hiddenByWall.add(it);
        }
        if (hiddenByWall.has(it)) continue;
      }
      // The picked one first; then regions by floor area, biggest first, and pieces by distance, nearest first.
      const big = it.kind === "region" || it.sub === "swaths";
      want.push({ it, x: (at.x + 1) / 2 * r.width, y: (1 - at.y) / 2 * r.height, rank: it === picked ? -Infinity : big ? -it.size : camera.position.distanceToSquared(it.anchor) });
    }
    want.sort((a, b) => a.rank - b.rank);
    for (const w of want) {
      const text = w.it.label.textContent, half = text.length * 3.6 + 13;
      // A name that would sit on another moves up or down a line or two before it is given up on.
      const y = [0, -25, 25, -50, 50, -75, 75].map(dy => w.y + dy).find(y => !shown.some(s => Math.abs(s.x - w.x) < half + s.half + 2 && Math.abs(s.y - y) < 25));
      if (y === undefined || shown.some(s => s.text === text && Math.hypot(s.x - w.x, s.y - y) < 190)) continue;
      shown.push({ x: w.x, y, half, text, it: w.it });
      w.it.label.style.display = "";
      w.it.label.style.left = w.x + "px";
      w.it.label.style.top = y + "px";
    }
    drawn = shown.filter(s => s.it);
  });
  build();
  setOn(naming);
}
