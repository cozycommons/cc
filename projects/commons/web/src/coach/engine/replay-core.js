import { coachFetch } from "./coachBridge.js";
import { soldier, gunOverlay } from "./replay-models.js";
import { csgoModels } from "./csgo-models.js";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { sandboxView } from "./sandbox-view.js";
import { viewerGestures } from "./viewer-gestures.js";
import { linkedMoment } from "./replay-link.js";
import { allowedEmbedOrigin, stateAt, burstVictim, nameplateSlot, blindWindows, bombAt, killTags, deployAge, punchAt, recoilAt,
  scopeFov, verticalFov, viewMotion, gaitTrack, weaponName, placeName } from "./source-replay.js";
import { createObserverHud } from "./observer-hud.js";
import { createFlashLab } from "./flash-lab.js";
import { blindOpacity, visualFlight } from "./flash-view.js";
import { createReplayAudio } from "./replay-audio.js";
import {
  classifyFlashAnim,
  classifyEventAbilityAnim,
  agentFxColor,
  indexMovementBursts,
  inferReviveTime,
  isKnifeRunSpeed,
} from "./ability-events.js";

const TEAM_COLOR = { CT: "#5ea8ff", T: "#f5b041" };
const VIEW_PUNCH = 2 * 0.45; // Source weapon_recoil_scale × view_recoil_tracking
const MAX_TRACERS = 128;
const MAX_FLASH_PTS = 128;
const RIFLE_RE = /vandal|phantom|guardian|bulldog|warden|operator|outlaw|marshal|ak-47|ak47|m4a1|m4a4|awp|ssg|aug|sg 553|famas|galil|rifle/i;

function weaponRank(name) {
  const n = String(name || "").toLowerCase();
  if (!n) return 0;
  if (/operator|outlaw|marshal|awp|ssg/.test(n)) return 6;
  if (/vandal|phantom|guardian|bulldog|warden|ak-47|ak47|m4a1|m4a4|aug|sg 553|famas|galil/.test(n)) return 5;
  if (/ares|odin|negev|m249|bucky|judge|nova|xm1014|mag-7/.test(n)) return 4;
  if (/spectre|stinger|mp5|mp7|mp9|p90|ump|mac-10|pp-bizon/.test(n)) return 3;
  if (/sheriff|bandit|ghost|deagle|desert eagle|usp|glock|classic|frenzy|p2000|p250|five-seven|tec-9/.test(n)) return 2;
  if (/knife|melee/.test(n)) return 1;
  return 2;
}

export function runViewer(game, opening = null, options = {}) {
  const qs = new URLSearchParams(options.query ?? location.search);
  const hostEl = options.rootEl || document.body;
  const $ = (id) => {
    const esc = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id;
    return hostEl.querySelector(`#${esc}`) || document.getElementById(id);
  };
  const lifecycle = new AbortController();
  let disposed = false;
  let animId = 0;
  let modeSeq = 0;
  const guided = game.flashLessons && qs.get("lesson") === "flashes";
  let guide = null;
  const reference = !!game.sourceCamera && qs.has("map") && qs.has("cam") && !qs.has("replay");
  const embed = !reference && qs.get("embed") === "1";
  const embedStart = embed && qs.has("t") && Number.isFinite(Number(qs.get("t"))) ? Number(qs.get("t")) : null;
  const embedEnd = embed && qs.has("tEnd") && Number.isFinite(Number(qs.get("tEnd"))) ? Number(qs.get("tEnd")) : null;
  if (embed) {
    hostEl.classList.add("embed");
    if (qs.get("roster") === "1") hostEl.classList.add("embed-roster");
  }
  const autoStudy = qs.get("view") === "study" && !qs.has("round");
  let study = null;
  let studyInstance = null;
  let savedReplayPrefs = null;
  let quizStopAt = null;
  let studying = !game.source && !guided && !embed && qs.has("replay") &&
    (qs.get("view") === "study" || [...qs.keys()].every(k => k === "replay" || k === "round"));
  let matchId = qs.get("replay");  // a caught-spots tour (?caught=<map>) switches it per spot
  const { eyeHeight: EYE, halfHeight: BODY, unitsPerMetre } = game;
  // "Your eyes": the camera at your own eye, looking where your mouse pointed. On for a spray, or with ?eyes=1.
  let eyes = qs.has("eyes") ? qs.get("eyes") === "1" : !!game.defaultEyes?.(qs);
  let pov = "me";  // "me" or "killer" in key-moment mode
  const FOV_OVERVIEW = 50, FOV_EYES = game.verticalFov;
  const HEAD = 0.13;  // drawn head radius, m

  // Cached DOM elements used in the frame loop.
  const stage = $("stage");
  const labels = $("labels");
  const diagram = $("diagram");
  const ink = diagram.getContext("2d");
  const elPlay = $("play");
  const elPlayGlyph = $("play-glyph");
  const elSeek = $("seek");
  const elSeekWrap = $("seek-wrap");
  const elSeekFill = $("seek-fill");
  const elSeekPlayhead = $("seek-playhead");
  const elSeekTip = $("seek-tip");
  const elClock = $("clock");
  const elBarAudio = $("bar-audio");
  const elBarLoop = $("bar-loop");
  const elBarExpand = $("bar-expand");
  const elPrevEv = $("prev-ev");
  const elNextEv = $("next-ev");
  const elDrawer = $("tape-drawer");
  const elDrawerToggle = $("drawer-toggle");
  const elDrawerClose = $("drawer-close");
  const elDrawerTabEvents = $("drawer-tab-events");
  const elDrawerTabIntel = $("drawer-tab-intel");
  const elDrawerTabFlash = $("drawer-tab-flash");
  const elDrawerTabNotes = $("drawer-tab-notes");
  const elDrawerPaneEvents = $("drawer-pane-events");
  const elDrawerPaneIntel = $("drawer-pane-intel");
  const elDrawerPaneFlash = $("drawer-pane-flash");
  const elDrawerPaneNotes = $("drawer-pane-notes");
  const elShortcutsText = $("shortcuts-text");
  let loopRound = false;
  let scrubbing = false;
  let drawerOpen = false;
  let drawerTab = "events";
  let syncingDrawer = false;

  function setPlayButton(isPlaying) {
    const on = !!isPlaying;
    if (elPlayGlyph) {
      elPlayGlyph.setAttribute("d", on ? "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" : "M8 5v14l11-7z");
    } else if (elPlay) {
      elPlay.textContent = on ? "❚❚" : "▶";
    }
    if (elPlay) {
      elPlay.setAttribute("aria-label", on ? "Pause" : "Play");
      elPlay.title = on ? "Pause (Space)" : "Play (Space)";
      elPlay.classList.toggle("is-playing", on);
    }
  }
  const elFeed = $("feed");
  const elNames = $("names");
  const elCalls = $("calls");
  const elHud = $("hud");
  const elHudClock = $("hud-clock");
  const elHudUs = $("hud-us");
  const elHudThem = $("hud-them");
  const elHudFeed = $("hud-feed");
  const elHudPovTag = $("hud-pov-tag");
  const elHudAbility = $("hud-ability");
  const elHudSmoke = $("hud-smoke");
  let elHudSpeed = $("hud-speed");
  let createdHudSpeed = false;
  if (!elHudSpeed && elHud && typeof document !== "undefined") {
    elHudSpeed = document.createElement("div");
    elHudSpeed.id = "hud-speed";
    elHudSpeed.hidden = true;
    elHudSpeed.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:2;transition:opacity 70ms linear;";
    elHud.prepend(elHudSpeed);
    createdHudSpeed = true;
  }
  const elHudBlind = $("hud-blind");
  const elHudBlindTxt = $("hud-blind-txt");
  const elHudDeathVignette = $("hud-death-vignette");
  const elHudDeath = $("hud-death");
  const elHudDeathText = $("hud-death-text");
  const elHudDeathKiller = $("hud-death-killer");
  const elHudDeathRw = $("hud-death-rw");
  const elHudSprayVerdict = $("hud-spray-verdict");
  const elHudHorizon = $("hud-horizon");
  const elHudThreat = $("hud-threat");
  const elHudMove = $("hud-move");
  const elHudBurst = $("hud-burst");
  const elHudWeapon = $("hud-weapon");
  const csgoReplay = game.csgo && !reference;
  const elPunch = $("btn-punch");
  const displayWeapon = raw => game.source ? weaponName(raw) : raw;
  const displayPlace = raw => game.source ? placeName(raw) : raw;
  let punchOn = csgoReplay, overview = false, lastFollow = null;
  const elReticle = $("reticle");
  const elRoundEyes = $("round-eyes");
  const elRoundPov = $("round-pov");
  const elEyes = $("eyes");
  const elMomentPov = $("moment-pov");
  const elSlow = $("slow");
  const elSlowWrap = $("slow-wrap");
  const elAimline = $("aimline");
  const elClip = $("clip");
  const elReel = $("reel");
  const elLoopClip = $("loop-clip");
  const elMomentFilters = $("moment-filters");
  const elBtnXray = $("btn-xray");
  const elBtnRadar = $("btn-radar");
  const elBtnPip = $("btn-pip");
  const elBtnIntel = $("btn-intel");
  const elBtnQuiz = $("btn-quiz");
  const elBtnFlashLab = $("btn-flash-lab");
  const elBtnAudio = $("btn-audio");
  const elQuizCard = $("quiz-card");
  const elQuizTitle = $("quiz-title");
  const elQuizScore = $("quiz-score");
  const elQuizPrompt = $("quiz-prompt");
  const elQuizActions = $("quiz-actions");
  const elQuizReveal = $("quiz-reveal");
  const elQuizPlay = $("quiz-play");
  const elQuizGrade = $("quiz-grade");
  const elQuizHit = $("quiz-hit");
  const elQuizMiss = $("quiz-miss");
  const elPipFrame = $("pip-frame");
  const elPipLabel = $("pip-label");
  const elHudNotice = $("hud-notice");
  const elPausePill = $("hud-pause-pill");
  const elFlashCompareBar = $("flash-compare-bar");
  const elCoachCard = $("coach-card");
  const elCoachTag = $("coach-tag");
  const elCoachWhat = $("coach-what");
  const elCoachFix = $("coach-fix");
  const elCoachReplay = $("coach-replay");
  const elCoachAction = $("coach-action");
  const elCoachNext = $("coach-next");
  const elCoachClose = $("coach-close");
  const elClipProgress = $("clip-progress");
  const elClipProgressBar = $("clip-progress-bar");
  const elMomentStrip = $("moment-strip");

  // Round coordinates (z up) to scene metres (y up).
  // Swapping y and z is a mirror, which turns left-handed into right-handed.
  const invU = 1 / unitsPerMetre;
  const W = (x, y, z) => new THREE.Vector3(x * invU, z * invU, y * invU);
  const setW = (out, x, y, z) => out.set(x * invU, z * invU, y * invU);
  const dir = (yaw, pitch) => {
    const a = yaw * Math.PI / 180, p = pitch * Math.PI / 180, cp = Math.cos(p);
    return new THREE.Vector3(Math.cos(a) * cp, Math.sin(p), Math.sin(a) * cp);
  };
  const setDir = (out, yaw, pitch) => {
    const a = yaw * Math.PI / 180, p = pitch * Math.PI / 180, cp = Math.cos(p);
    return out.set(Math.cos(a) * cp, Math.sin(p), Math.sin(a) * cp);
  };

  // ---------- scene ----------
  // Phones and small screens skip ambient occlusion and use a smaller shadow map.
  const small = matchMedia("(pointer: coarse)").matches || Math.min(screen.width, screen.height) < 700;
  let stageW = Math.max(1, stage.clientWidth || 1);
  let stageH = Math.max(1, stage.clientHeight || 1);
  const baseDpr = () => (reference || small || stageW < 700) ? 1 : Math.min(devicePixelRatio || 1, 1.5);
  let adaptiveDpr = baseDpr();
  let currentDpr = adaptiveDpr;

  const renderer = new THREE.WebGLRenderer({ antialias: true, stencil: !reference, powerPreference: "high-performance" });
  renderer.info.autoReset = false;
  const counters = () => ({ calls: 0, triangles: 0 });
  const stats = { renders: 0, world: counters(), xray: counters(), actors: counters(),
    gun: counters(), pip: counters(), total: counters() };
  const work = renderer.info.render;
  function countPass(pass) {
    pass.calls = work.calls - stats.total.calls;
    pass.triangles = work.triangles - stats.total.triangles;
    stats.total.calls = work.calls;
    stats.total.triangles = work.triangles;
  }
  // The actor passes share a render list with the world. Measure submitted draws
  // after frustum culling. PiP gets its own inclusive count below.
  let measuringMain = false;
  const beforeMesh = counters();
  function trackMesh(mesh, pass) {
    mesh.onBeforeRender = () => {
      beforeMesh.calls = work.calls;
      beforeMesh.triangles = work.triangles;
    };
    mesh.onAfterRender = () => {
      if (!measuringMain) return;
      stats[pass].calls += work.calls - beforeMesh.calls;
      stats[pass].triangles += work.triangles - beforeMesh.triangles;
    };
  }
  renderer.setPixelRatio(currentDpr);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  stage.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b0d11);
  const camera = new THREE.PerspectiveCamera(FOV_OVERVIEW, 1, 0.1, 2000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.49;
  const beforeCamera = [], overlays = [];
  const gestures = viewerGestures(controls, camera, ray => {
    const hits = ray.intersectObjects(map.walls, false);
    return hits.find(h => h.object.visible && h.distance > camera.near &&
      !h.object.material.clippingPlanes?.some(p => p.distanceToPoint(h.point) < 0))?.point;
  });
  const sky = new THREE.HemisphereLight(0xdfe6ff, 0x30343c, 1.6);
  scene.add(sky);
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  sun.position.set(40, 80, 20);
  scene.add(sun, sun.target);
  // The full round keeps each map's own sun, shadows and sky. A key-moment shot looks straight down into
  // rooms, so it is lit evenly with no shadows, on a dark backdrop that can't be mistaken for floor.
  const full = {
    sun: 1.4,
    sky: 1.6,
    back: 0x0b0d11,
    sunColor: 0xffffff,
    skyColor: 0xdfe6ff,
    groundColor: 0x30343c,
    fog: undefined,
    skyDome: null,
  };
  const flatView = () => (!!moment || overview) && !eyes && !flashInspectMode && map.solid;
  function light() {
    if (reference) return;
    const flat = flatView();
    sun.intensity = flat ? 1.2 : full.sun;
    sun.color.set(flat ? 0xffffff : (full.sunColor ?? 0xffffff));
    sun.shadow.intensity = flat ? 0 : 0.65;
    sky.intensity = flat ? 3.8 : full.sky;
    sky.color.set(flat ? 0xdfe6ff : (full.skyColor ?? 0xdfe6ff));
    sky.groundColor.set(flat ? 0x8a9099 : (full.groundColor ?? 0x30343c));
    if (!map.hasBackdrop) {
      scene.background = new THREE.Color(flat ? 0x05070a : full.back);
      if (full.fog !== undefined) scene.fog = flat ? null : full.fog;
    }
    if (full.skyDome) full.skyDome.visible = !flat;
  }
  // Key-moment shots also cut the map away above the players, so no roof hides them while walls still stand
  // to head height. Each point of the map gets its own ceiling: the cut heights blended by distance, nearest
  // player winning, which keeps people on different floors all visible.
  const CUT = reference ? 16 : 28, HEADROOM = 1.9;  // points; m above a capsule centre (head, plus about a metre of wall)
  const cut = { at: { value: Array.from({ length: CUT }, () => new THREE.Vector3()) }, n: { value: 0 } };
  function cutaway(material) {
    material.onBeforeCompile = (shader) => {
      shader.uniforms.cutAt = cut.at; shader.uniforms.cutN = cut.n;
      shader.vertexShader = "varying vec3 vCut;\n" + shader.vertexShader.replace("#include <project_vertex>", `#include <project_vertex>
        vec4 cutPoint = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          cutPoint = instanceMatrix * cutPoint;
        #endif
        vCut = (modelMatrix * cutPoint).xyz;`);
      shader.fragmentShader = `uniform vec3 cutAt[${CUT}]; uniform int cutN; varying vec3 vCut;\n` + shader.fragmentShader.replace("void main() {", `void main() {
        if (cutN > 0) {
          float weight = 0.0, ceiling = 0.0;
          for (int i = 0; i < ${CUT}; i++) {
            vec2 d = vCut.xz - cutAt[i].xz;
            float k = i < cutN ? 1.0 / (dot(d, d) * dot(d, d) + 0.01) : 0.0;
            weight += k; ceiling += k * cutAt[i].y;
          }
          if (vCut.y > ceiling / weight) discard;
        }`);
    };
    return material;
  }

  let composer = null;
  // While following someone through real walls, draw from just in front of the first wall between them and the
  // camera. Only the drawn position moves; the orbit the user set is kept.
  // Raycast is cached and only rerun when camera or target actually moves.
  const ray = new THREE.Raycaster(), saved = new THREE.Vector3(), toCamera = new THREE.Vector3();
  const prevCamPos = new THREE.Vector3(NaN, NaN, NaN), prevTargetPos = new THREE.Vector3(NaN, NaN, NaN);
  const cachedHitPoint = new THREE.Vector3(), cachedHitDir = new THREE.Vector3();
  let hasCachedHit = false, prevWallCount = -1;

  const gunState = { t: 0, speed: 0, duck: 0 };

  // Observer features: X-ray silhouettes and Enemy's Eyes picture-in-picture viewport.
  let xrayOn = !reference && (qs.has("xray") ? qs.get("xray") !== "0" : true);
  let pipOn = false;
  let customPov = null;
  let activePipTarget = null;
  let pipRectH = 0;
  let lastPipHidden = true, lastPipRectKey = "", lastPipLabel = "";
  const pipCamera = new THREE.PerspectiveCamera(FOV_EYES, 16 / 9, 0.05, 2000);
  const pipEye = new THREE.Vector3(), pipDir = new THREE.Vector3(), pipLook = new THREE.Vector3();

  const snapCamera = new THREE.PerspectiveCamera(FOV_EYES, 16 / 9, 0.05, 2000);
  const SNAP_W = 480, SNAP_H = 270;

  function snapshotFromEye(pose, zoom = 1) {
    if (!pose || !stageW || !stageH) return "";
    const w = Math.min(stageW, Math.round((stageH * 16) / 9));
    const h = Math.round((w * 9) / 16);
    const ratio = renderer.getPixelRatio();
    const eye = W(pose.x, pose.y, pose.z);
    snapCamera.fov = (2 * Math.atan(Math.tan((FOV_EYES * Math.PI) / 360) / zoom) * 180) / Math.PI;
    snapCamera.updateProjectionMatrix();
    snapCamera.position.copy(eye);
    snapCamera.up.set(0, 1, 0);
    snapCamera.lookAt(eye.clone().add(dir(pose.yaw, pose.pitch)));
    snapCamera.updateMatrixWorld();
    renderer.setScissorTest(true);
    renderer.setViewport(0, 0, w, h);
    renderer.setScissor(0, 0, w, h);
    if (map.renderWorld) map.renderWorld(snapCamera);
    else renderer.render(scene, snapCamera);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, stageW, stageH);
    const out = document.createElement("canvas");
    out.width = SNAP_W;
    out.height = SNAP_H;
    const ink = out.getContext("2d");
    ink.drawImage(renderer.domElement, 0, (stageH - h) * ratio, w * ratio, h * ratio, 0, 0, SNAP_W, SNAP_H);
    frozenFrame = "";
    return out.toDataURL("image/jpeg", 0.86);
  }

  function hidePipOverlay() {
    pipRectH = 0;
    if (!lastPipHidden) {
      elPipFrame.hidden = true;
      lastPipHidden = true;
    }
  }

  function renderPip(vp) {
    if (reference || !pipOn || !vp || !activePipTarget || !R) {
      hidePipOverlay();
      return;
    }
    const track = getAimTrack(activePipTarget);
    const ek = evalAim(track, T);
    if (!ek) {
      hidePipOverlay();
      return;
    }
    const margin = 12;
    const pipW = Math.round(Math.max(150, Math.min(340, stageW * 0.26)));
    const pipH = Math.round((pipW * 9) / 16);
    if (stageW < pipW + margin * 2 || stageH < pipH + margin * 2) {
      hidePipOverlay();
      return;
    }
    pipRectH = pipH;
    const rectKey = `${pipW}x${pipH}`;
    if (rectKey !== lastPipRectKey) {
      elPipFrame.style.width = pipW + "px";
      elPipFrame.style.height = pipH + "px";
      lastPipRectKey = rectKey;
    }
    const isMeTarget = activePipTarget === (moment ? moment.me : meP);
    const labelTxt = `${isMeTarget ? "Your" : name(activePipTarget) + "'s"} eyes · click to swap`;
    if (labelTxt !== lastPipLabel) {
      elPipLabel.textContent = labelTxt;
      lastPipLabel = labelTxt;
    }
    if (lastPipHidden) {
      elPipFrame.hidden = false;
      lastPipHidden = false;
    }

    pipCamera.aspect = pipW / pipH;
    const zoom = csgoReplay && scopeFov(stateAt(R.states?.[activePipTarget], T));
    pipCamera.fov = zoom ? verticalFov(zoom) : FOV_EYES;
    pipCamera.updateProjectionMatrix();
    eyeInto(ek, pipEye);
    pipCamera.position.copy(pipEye);
    pipCamera.up.set(0, 1, 0);
    const punch = csgoReplay && punchOn && playerRecoil(activePipTarget, ek, lastShotAt(track.shots, T));
    setDir(pipDir, ek[4] + (punch ? VIEW_PUNCH * punch.yaw : 0), ek[5] + (punch ? VIEW_PUNCH * punch.pitch : 0));
    pipLook.copy(pipEye).add(pipDir);
    pipCamera.lookAt(pipLook);
    if (punch?.roll) pipCamera.rotateZ(punch.roll);
    pipCamera.updateMatrixWorld();

    const vpActor = actors.get(vp);
    const pipActor = actors.get(activePipTarget);
    const savedVpVis = vpActor?.body.visible;
    const savedPipVis = pipActor?.body.visible;
    if (vpActor && vpActor.hasPose) vpActor.body.visible = true;
    if (pipActor) pipActor.body.visible = false;

    const vx = Math.max(0, stageW - margin - pipW);
    const vy = Math.max(0, stageH - margin - pipH);
    renderer.setScissorTest(true);
    renderer.setViewport(vx, vy, pipW, pipH);
    renderer.setScissor(vx, vy, pipW, pipH);
    if (map.renderWorld) map.renderWorld(pipCamera);
    else renderer.render(scene, pipCamera);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, stageW, stageH);

    if (vpActor) vpActor.body.visible = savedVpVis;
    if (pipActor) pipActor.body.visible = savedPipVis;
  }

  function draw(skyOnly = false) {
    renderer.info.reset();
    stats.total.calls = stats.total.triangles = 0;
    stats.actors.calls = stats.actors.triangles = 0;
    stats.xray.calls = stats.xray.triangles = 0;
    let moved = false;
    const vp = viewpoint();
    if (!vp && !overview && !study?.tracking && (study || follow) && map.solid && map.walls.length) {
      const camMoved =
        camera.position.distanceToSquared(prevCamPos) > 1e-6 ||
        controls.target.distanceToSquared(prevTargetPos) > 1e-6 ||
        prevWallCount !== map.walls.length;
      if (camMoved) {
        prevCamPos.copy(camera.position);
        prevTargetPos.copy(controls.target);
        prevWallCount = map.walls.length;
        toCamera.subVectors(camera.position, controls.target);
        const reach = toCamera.length();
        if (reach > 1e-4) {
          toCamera.divideScalar(reach);
          ray.set(controls.target, toCamera);
          ray.far = reach;
          const hit = ray.intersectObjects(map.walls, false)[0];
          hasCachedHit = !!hit;
          if (hit) {
            cachedHitPoint.copy(hit.point);
            cachedHitDir.copy(toCamera);
          }
        } else {
          hasCachedHit = false;
        }
      }
      if (hasCachedHit) {
        saved.copy(camera.position);
        const margin = study ? Math.min(0.3, controls.target.distanceTo(cachedHitPoint) * 0.3) : 0.3;
        camera.position.copy(cachedHitPoint).addScaledVector(cachedHitDir, -margin);
        moved = true;
      }
    }
    // Pulled in close behind someone, their own body would fill the view.
    const body = moved && camera.position.distanceTo(controls.target) < 2 ? actors.get(follow)?.body : null;
    const shown = body?.visible;
    if (body) body.visible = false;
    camera.updateMatrixWorld();
    for (const update of overlays) update();
    measuringMain = true;
    const flat = flatView();
    if (map.renderWorld) map.renderWorld(camera, { cutaway: flat, flat, skyOnly });
    else if (!study && composer && !playing && !moment && !vp && stageW >= 700) composer.render();
    else renderer.render(scene, camera);
    measuringMain = false;
    countPass(stats.world);
    stats.world.calls -= stats.actors.calls + stats.xray.calls;
    stats.world.triangles -= stats.actors.triangles + stats.xray.triangles;
    if (vp && !scoped && !gunState.dead && !study?.tucked && !guide?.casting(T, vp) && !study?.casting(T)) drawGun(camera.aspect, heldWeapon, shotAge, gunState);
    if (body) body.visible = shown;
    if (moved) { camera.position.copy(saved); camera.updateMatrixWorld(); }
    countPass(stats.gun);
    renderPip(vp);
    countPass(stats.pip);
    stats.renders++;
  }

  async function loadSourceRound(id, { preserveTime, preserveFollow, followName, eyes: nextEyes, autoPlay } = {}) {
    if (!game.source || !id) return;
    const previousTime = T;
    const previousEyes = eyes;
    const previousOverview = overview;
    const playerName = preserveFollow && follow ? name(follow) : followName;
    ++openSeq;
    clearReelHold();
    await loadRound(undefined, id);
    if (disposed || R?.id !== id) return;
    const target = playerName && [...actors.keys()].find(pid => name(pid).toLowerCase() === playerName.toLowerCase());
    if (target) {
      follow = lastFollow = target;
      $("follow").value = target;
      hasFollowPos = false;
    }
    if (preserveTime) {
      overview = previousOverview;
      eyes = previousEyes;
      seek(Math.max(R.start, Math.min(R.end, previousTime)));
    }
    if (nextEyes != null) eyes = nextEyes;
    applyEyes();
    playing = Boolean(autoPlay);
    setPlayButton(playing);
    setPauseReason("");
    frozenFrame = "";
  }

  window.kayo3d = {
    loadSourceRound,
    get followName() { return follow ? name(follow) : ""; },
    get round() { return R; },
    scene, camera, controls, renderer, sun, sky, stats,
    modelsReady: () => models?.ready() ?? true,
    get pendingModels() { return models?.pending() ?? 0; },
    get composer() { return composer; }, set composer(c) { composer = c; },
    // Unmodified view angles for analytics, before camera recoil.
    aim: (t) => aimAt(t),
    get shots() { return myShots; },
    get line() { return elAimline.textContent; },
    get time() { return T; },
    get moment() { return moment; },
    get xray() { return xrayOn; },
    get pip() { return pipOn; },
    get radar() { return observerHud.radarOn; },
    get intel() { return observerHud.intelOn; },
    get quiz() { return quizOn; },
    get quizRevealed() { return quizRevealed; },
    get flashLab() { return flashLab; },
  };

  function applyDpr(next) {
    if (Math.abs(next - currentDpr) < 0.02) return;
    frozenFrame = "";
    currentDpr = next;
    renderer.setPixelRatio(currentDpr);
    renderer.setSize(stageW, stageH, false);
    composer?.setPixelRatio?.(currentDpr);
    composer?.setSize(stageW, stageH);
  }

  let redrawReference;
  function resize() {
    const r = stage.getBoundingClientRect();
    stageW = Math.max(1, r.width);
    stageH = Math.max(1, r.height);
    const maxDpr = baseDpr();
    adaptiveDpr = reference ? 1 : Math.min(adaptiveDpr, maxDpr);
    currentDpr = reference ? 1 : (playing ? adaptiveDpr : maxDpr);
    renderer.setPixelRatio(currentDpr);
    renderer.setSize(stageW, stageH, false);
    composer?.setPixelRatio?.(currentDpr);
    composer?.setSize(stageW, stageH);
    camera.aspect = stageW / stageH;
    if (viewpoint()) camera.fov = eyesFov();
    camera.updateProjectionMatrix();
    if (moment && !eyes) frameMoment();
    else if (overview) frameOverview();
    frozenFrame = "";
    redrawReference?.();
  }
  const stageResizeObserver = new ResizeObserver(resize);
  stageResizeObserver.observe(stage);

  // ---------- map ----------
  const map = game.createMap({
    scene, renderer, camera, controls, sun, full, small, light, enableAO, cutaway, cutCount: cut.n, gestures, reference,
    onBeforeCamera: fn => beforeCamera.push(fn), onOverlay: fn => overlays.push(fn), viewpoint: () => viewpoint(),
    invalidate: () => { frozenFrame = ""; }, W, EYE, $,
  });

  async function enableAO() {
    // Direct Three.js WebGL2 rendering without optional n8ao post-pass keeps frame pacing fast.
    return;
  }

  // ---------- round ----------
  let moments = [], moment = null, index = 0, clipStart = 0, clipEnd = 0, clipExit = null;
  let allMoments = [], lesson = null, topCount = 0, activeFilter = "top";
  let reelOn = false;
  let autoPlayOnOpen = !reference && qs.get("autoplay") === "1";
  let loopClip = false;
  let flashInspectMode = false;
  let reelHoldTimer = null;
  let actorsMatchKey = "";
  let frozenFrame = "";
  // OrbitControls emits changes through the last damping step. A two-finger
  // pinch moves the camera directly, outside OrbitControls.
  controls.addEventListener("change", () => { frozenFrame = ""; });
  renderer.domElement.addEventListener("pointermove", e => {
    if (e.pointerType === "touch") frozenFrame = "";
  });
  let openSeq = 0;
  let R = null, T = 0, playing = false, speed = 1, follow = null, myTeam = null, meP = null, roundKiller = null;
  const actors = new Map();  // puuid -> {body, pose, setWeapon, setXray, dispose, look, label, team, baseLabel, hasPose}
  let deathsByPlayer = new Map();  // puuid -> [{ kill, t, pose }]
  let fallsByPlayer = new Map();  // puuid -> { t, z }
  const aimTrackCache = new Map();  // puuid -> { keys, shots, defaultWeapon, clampT }
  let currentAimTrack = null;
  let indexedFlashes = [];
  let indexedTeleports = [];
  let indexedUpdrafts = [];
  const indexedAbilityAnims = new Map();
  const scratchAbilityAnim = { kind: "ability_flash", style: "overhand", accent: 0x7dd3fc, dt: 0 };
  const scratchActorAnim = { kind: "ability_flash", style: "overhand", accent: 0x7dd3fc, dt: 0 };
  const scratchMoveFx = { dash: 0, updraft: 0, warp: 0, bank: 0, accent: 0x68e8ff };

  function activeAbilityAnim(pid, t, recentShotAge, out = scratchAbilityAnim) {
    if (!pid || recentShotAge < 0.14) return null;
    const list = indexedAbilityAnims.get(pid);
    if (!list?.length) return null;
    let best = null;
    let bestAbs = Infinity;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const dt = t - item.t;
      if (dt < -0.48 || dt > 0.52) continue;
      const abs = Math.abs(dt);
      if (abs < bestAbs) {
        bestAbs = abs;
        best = item;
      }
    }
    if (!best) return null;
    out.kind = best.kind;
    out.style = best.style;
    out.accent = best.accent;
    out.dt = t - best.t;
    return out;
  }
  let feedRows = [];
  const radarPlayersScratch = [];
  const models = game.csgo && !reference ? csgoModels(() => { frozenFrame = ""; }) : null;
  const ringGeo = models && new THREE.RingGeometry(0.61, 0.90, 48).rotateX(-Math.PI / 2);
  const ringMats = models && Object.fromEntries(Object.entries(TEAM_COLOR).map(([team, color]) =>
    [team, new THREE.MeshBasicMaterial({ color, transparent: true, depthWrite: false, depthTest: false })]));
  const drawGun = gunOverlay(renderer, models);
  const sourceFx = game.sourceEffects?.(scene, models);
  let sourceBlinds = [], scoped = false;
  let shotAge = Infinity, heldWeapon = "rifle", defaultWeapon = "rifle";
  const fx = new THREE.Group();
  scene.add(fx);

  const observerHud = createObserverHud({
    radarWrap: $("obs-radar-wrap"),
    radarCanvas: $("obs-radar"),
    intelPanel: $("obs-intel"),
    seekPins: $("seek-pins"),
    btnRadar: elBtnRadar,
    btnIntel: elBtnIntel,
    isReference: reference,
    onInvalidate: () => { frozenFrame = ""; },
    onSeek: (targetT) => {
      if (!R) return;
      if (playing) {
        playing = false;
        setPlayButton(false);
        if (moment) elClip.textContent = "Play 5 seconds";
      }
      seek(targetT);
      setPauseReason(`Paused at ${clock(targetT)} · Space to play`);
    },
    onIntelToggle: (isOpen) => {
      if (syncingDrawer) return;
      if (isOpen) openDrawer("intel");
      else if (drawerOpen && drawerTab === "intel") closeDrawer();
      else syncDrawerUI();
    },
    onSwapToEnemy: (enemyId) => {
      if (!R || !enemyId || !R.tracks[enemyId]?.length) return;
      if (moment) {
        pov = enemyId === moment.me ? "me" : "killer";
        customPov = pov === "killer" ? enemyId : null;
        eyes = true;
      } else {
        follow = enemyId;
        $("follow").value = follow;
        eyes = true;
        hasFollowPos = false;
      }
      applyEyes();
    },
  });

  let sandbox = null;

  function resetOrbitDefaults() {
    if (sandbox) return;
    controls.maxPolarAngle = Math.PI * 0.49;
    controls.enableZoom = true;
    controls.enablePan = true;
    controls.rotateSpeed = 1.0;
  }

  const enableFlashLab = !!game.flashLessons && !reference;
  $("flash-keys").hidden = !enableFlashLab;
  const labEyeScratch = [];
  const flashLab = createFlashLab({
    scene,
    camera,
    controls,
    W,
    dir,
    unitsPerMetre,
    panel: $("flash-panel"),
    compareBar: elFlashCompareBar,
    btnToggle: elBtnFlashLab,
    matchId,
    enabled: enableFlashLab,
    onInvalidate: () => { frozenFrame = ""; },
    onSnapshot: snapshotFromEye,
    choosingSpot: () => !!sandbox?.picking,
    onInspectChange: (active) => {
      flashInspectMode = !!active;
      hostEl.classList.toggle("coach-open", !!active || (elCoachCard && !elCoachCard.hidden));
      if (active) {
        hideCoachCard();
      } else {
        resetOrbitDefaults();
      }
      controls.enabled = flashInspectMode || (!moment && !viewpoint());
      frozenFrame = "";
    },
    onSeek: (targetT, reason) => {
      if (!R) return;
      if (playing) {
        playing = false;
        setPlayButton(false);
        if (moment) elClip.textContent = "Replay slow";
      }
      seek(targetT);
      if (reason) setPauseReason(reason);
      else setPauseReason("");
      frozenFrame = "";
    },
    onLookFromEye: (pose) => {
      if (!pose) return;
      flashInspectMode = true;
      eyes = false;
      applyEyes();
      const origin = W(pose.x, pose.y, pose.z);
      const look = dir(pose.yaw, pose.pitch);
      camera.fov = eyesFov();
      camera.near = 0.05;
      camera.updateProjectionMatrix();
      camera.position.copy(origin);
      // Tiny pivot 0.25 m ahead of your exact eye so dragging turns your head in place without swinging into walls.
      controls.target.copy(origin).addScaledVector(look, 0.25);
      controls.enabled = true;
      controls.enableZoom = false;
      controls.enablePan = false;
      controls.rotateSpeed = -0.45;
      controls.maxPolarAngle = Math.PI - 0.01;
      controls.update();
      frozenFrame = "";
    },
    onOrbitPoint: (camW, targetW) => {
      if (!camW || !targetW) return;
      flashInspectMode = true;
      eyes = false;
      applyEyes();
      camera.fov = FOV_OVERVIEW;
      camera.near = 0.1;
      camera.updateProjectionMatrix();
      camera.position.copy(camW);
      controls.target.copy(targetW);
      controls.enabled = true;
      controls.enableZoom = true;
      controls.enablePan = true;
      controls.rotateSpeed = 0.85;
      controls.update();
      frozenFrame = "";
    },
    onTeleportCamera: (pose) => {
      if (!pose) return;
      if (sandbox) return sandbox.aim(W(pose.x, pose.y, pose.z), dir(pose.yaw, pose.pitch));
      flashInspectMode = true;
      eyes = false;
      applyEyes();
      const origin = W(pose.x, pose.y, pose.z);
      const look = dir(pose.yaw, pose.pitch);
      camera.position.copy(origin);
      controls.target.copy(origin).addScaledVector(look, 5);
      controls.enabled = true;
      resetOrbitDefaults();
      controls.maxPolarAngle = Math.PI - 0.01;
      controls.update();
      frozenFrame = "";
    },
    onReturnEyes: () => {
      flashInspectMode = false;
      resetOrbitDefaults();
      eyes = true;
      if (moment) {
        pov = "me";
        customPov = null;
      } else if (meP) {
        follow = meP;
        $("follow").value = meP;
        hasFollowPos = false;
      }
      applyEyes();
      setPauseReason("");
      if (moment && !playing && !quizOn) showCoachCard();
      frozenFrame = "";
    },
    onToggleOpen: (isOpen) => {
      if (!syncingDrawer) {
        if (isOpen) openDrawer("flash");
        else if (drawerOpen && drawerTab === "flash") closeDrawer();
        else syncDrawerUI();
      }
      if (!isOpen) setPauseReason("");
      frozenFrame = "";
    },
    onFlashesLoaded: () => {
      if (moment && elCoachCard && !elCoachCard.hidden && momentCategory(moment) === "flash") {
        showCoachCard();
      }
    },
    onGetPlayerEye: () => {
      const pid = (moment ? moment.me : null) || meP;
      if (!pid || !R?.tracks?.[pid]) return null;
      const s = sampleInto(R.tracks[pid], T, labEyeScratch);
      if (!s) return null;
      return { x: s[1], y: s[2], z: s[3] + 76, yaw: s[4], pitch: s[5] };
    },
  });

  const replayAudio = createReplayAudio({ btnToggle: elBtnAudio, isReference: reference });

  function syncBarAudio() {
    if (!elBarAudio || !elBtnAudio) return;
    elBarAudio.hidden = elBtnAudio.hidden;
    elBarAudio.setAttribute("aria-pressed", elBtnAudio.getAttribute("aria-pressed") || "false");
  }
  syncBarAudio();

  function updateShortcutsHelp() {
    if (!elShortcutsText) return;
    const parts = ["Space play/pause", "← → prev/next event", ", / . step 0.1 s"];
    if (observerHud.hasRoster) parts.push("1–0 pick player");
    if (!reference) parts.push("E flip POV", "X X-ray", "M radar", "P enemy PiP", "A sound", "L loop");
    if (observerHud.hasIntel) parts.push("I intel");
    if (enableFlashLab) parts.push("F Flash Lab", "T throw preview");
    parts.push("Esc close panel");
    elShortcutsText.textContent = parts.join(" · ") + ".";
  }

  function syncDrawerUI() {
    if (!elDrawer) return;
    const isMapOnly = hostEl.classList.contains("map-only");
    const canEvents = !isMapOnly && !!R;
    const canIntel = !isMapOnly && observerHud.hasIntel;
    const canFlash = enableFlashLab && !game.source;
    const canNotes = !isMapOnly && options.notesEnabled;
    const anyTab = canEvents || canIntel || canFlash || canNotes;

    if (elDrawerTabEvents) elDrawerTabEvents.hidden = !canEvents;
    if (elDrawerTabIntel) elDrawerTabIntel.hidden = !canIntel;
    if (elDrawerTabFlash) elDrawerTabFlash.hidden = !canFlash;
    if (elDrawerTabNotes) elDrawerTabNotes.hidden = !canNotes;

    if (drawerTab === "events" && !canEvents) drawerTab = canFlash ? "flash" : canIntel ? "intel" : "events";
    if (drawerTab === "intel" && !canIntel) drawerTab = canEvents ? "events" : canFlash ? "flash" : "events";
    if (drawerTab === "flash" && !canFlash) drawerTab = canEvents ? "events" : canIntel ? "intel" : "events";
    if (drawerTab === "notes" && !canNotes) drawerTab = canEvents ? "events" : canFlash ? "flash" : "events";

    const show = anyTab && drawerOpen && !studying && !embed && !reference && !guided;
    elDrawer.hidden = !show;
    hostEl.classList.toggle("drawer-open", show);
    if (elDrawerToggle) {
      elDrawerToggle.hidden = !anyTab || studying || embed || reference || guided;
      elDrawerToggle.setAttribute("aria-expanded", String(show));
      elDrawerToggle.classList.toggle("is-active", show);
      elDrawerToggle.textContent = show ? "Hide panel" : (isMapOnly && canFlash ? "Choose throw" : "Panel");
    }
    const tabs = [
      ["events", elDrawerTabEvents, elDrawerPaneEvents],
      ["intel", elDrawerTabIntel, elDrawerPaneIntel],
      ["flash", elDrawerTabFlash, elDrawerPaneFlash],
      ["notes", elDrawerTabNotes, elDrawerPaneNotes],
    ];
    for (const [id, tabBtn, pane] of tabs) {
      const active = drawerTab === id;
      if (tabBtn) tabBtn.setAttribute("aria-selected", String(active));
      if (pane) pane.hidden = !active;
    }
  }

  function openDrawer(tab = drawerTab) {
    const isMapOnly = hostEl.classList.contains("map-only");
    if (tab === "events" && isMapOnly) tab = "flash";
    if (tab === "intel" && !observerHud.hasIntel) tab = "events";
    if (tab === "flash" && (!enableFlashLab || game.source)) tab = "events";
    drawerTab = tab;
    drawerOpen = true;
    syncingDrawer = true;
    try {
      if (tab === "intel") {
        if (flashLab?.isOpen) flashLab.toggle(false);
        if (!observerHud.intelOn) observerHud.toggleIntel(true);
      } else if (tab === "flash") {
        if (observerHud.intelOn) observerHud.toggleIntel(false);
        if (flashLab && !flashLab.isOpen) flashLab.toggle(true, isMapOnly ? "lab" : undefined);
      } else {
        if (observerHud.intelOn) observerHud.toggleIntel(false);
        if (flashLab?.isOpen) flashLab.toggle(false);
      }
    } finally {
      syncingDrawer = false;
    }
    syncDrawerUI();
    resize();
    frozenFrame = "";
  }

  function closeDrawer() {
    drawerOpen = false;
    syncingDrawer = true;
    try {
      if (observerHud.intelOn) observerHud.toggleIntel(false);
      if (flashLab?.isOpen) flashLab.toggle(false);
    } finally {
      syncingDrawer = false;
    }
    syncDrawerUI();
    resize();
    frozenFrame = "";
  }

  if (elDrawerToggle) {
    elDrawerToggle.onclick = () => {
      if (drawerOpen) closeDrawer();
      else openDrawer(hostEl.classList.contains("map-only") ? "flash" : drawerTab);
    };
  }
  if (elDrawerClose) elDrawerClose.onclick = () => closeDrawer();
  for (const btn of [elDrawerTabEvents, elDrawerTabIntel, elDrawerTabFlash, elDrawerTabNotes]) {
    if (btn) btn.onclick = () => openDrawer(btn.dataset.drawer);
  }
  syncDrawerUI();

  let quizOn = !guided && !reference && qs.get("quiz") === "1";
  let quizRevealed = false;
  let quizPausedFor = "";
  let quizSaved = null;
  let quizHits = 0;
  let quizTotal = 0;

  function quizTarget() {
    if (reference || !R) return null;
    if (moment && typeof moment.t === "number") {
      return { key: `m:${index}:${moment.round}:${moment.t.toFixed(1)}`, t: moment.t };
    }
    const f = observerHud.activeFight();
    if (f && typeof f.t === "number") {
      return { key: `r:${R.round}:${f.t.toFixed(1)}`, t: f.t };
    }
    return null;
  }

  function updateQuizScore() {
    if (!elQuizScore) return;
    elQuizScore.textContent = quizTotal ? `${quizHits}/${quizTotal} called` : "";
  }

  function hideQuizCard() {
    if (elQuizCard) elQuizCard.hidden = true;
  }

  function restoreMomentSentence() {
    if (moment) $("sentence").textContent = clock(moment.t) + "  " + moment.sentence;
  }

  function armQuiz(jump = true) {
    if (!quizOn || reference || !R) {
      hideQuizCard();
      return;
    }
    const target = quizTarget();
    if (!target) {
      hideQuizCard();
      return;
    }
    quizRevealed = false;
    quizStopAt = null;
    quizPausedFor = target.key;
    xrayOn = false;
    pipOn = false;
    observerHud.toggleIntel(false);
    observerHud.toggleRadar(false);
    hostEl.classList.add("quiz-hidden");
    eyes = true;
    pov = "me";
    customPov = null;
    if (jump) {
      playing = false;
      setPlayButton(false);
      elClip.textContent = "Play 5 seconds";
      seek(Math.max(R.start, target.t - 2.0));
    }
    applyEyes();
    if (moment) $("sentence").textContent = "Quiz mode: read the clues before revealing.";
    if (elQuizCard) {
      elQuizTitle.textContent = `2 s before the fight (${clock(Math.max(R.start, target.t - 2.0))})`;
      elQuizPrompt.textContent = "Where is the enemy, what clue told you, and what is your play right now?";
      elQuizActions.hidden = false;
      elQuizGrade.hidden = true;
      updateQuizScore();
      elQuizCard.hidden = false;
    }
    frozenFrame = "";
    syncObserverButtons();
  }

  function revealQuiz() {
    if (!quizOn || quizRevealed) return;
    quizRevealed = true;
    quizStopAt = null;
    hostEl.classList.remove("quiz-hidden");
    restoreMomentSentence();
    xrayOn = true;
    observerHud.toggleIntel(true);
    if (quizSaved?.radarOn) observerHud.toggleRadar(true);
    if (activePipTarget) pipOn = true;
    if (elQuizCard) {
      elQuizTitle.textContent = "Revealed";
      elQuizPrompt.textContent = "Compare your read against X-ray, Enemy PiP, and the clues on the right.";
      elQuizActions.hidden = true;
      elQuizGrade.hidden = false;
      updateQuizScore();
      elQuizCard.hidden = false;
    }
    frozenFrame = "";
    syncObserverButtons();
  }

  function setQuizMode(next) {
    if (reference) return;
    const on = !!next;
    if (on === quizOn) return;
    quizOn = on;
    if (quizOn) {
      quizSaved = { xrayOn, pipOn, intelOn: observerHud.intelOn, radarOn: observerHud.radarOn };
      armQuiz(true);
    } else {
      quizRevealed = false;
      quizStopAt = null;
      quizPausedFor = "";
      hostEl.classList.remove("quiz-hidden");
      hideQuizCard();
      restoreMomentSentence();
      if (quizSaved) {
        xrayOn = quizSaved.xrayOn;
        pipOn = quizSaved.pipOn;
        if (quizSaved.intelOn) observerHud.toggleIntel(true);
        if (quizSaved.radarOn) observerHud.toggleRadar(true);
        quizSaved = null;
      }
      frozenFrame = "";
      syncObserverButtons();
    }
  }

  if (elBtnQuiz) elBtnQuiz.onclick = () => setQuizMode(!quizOn);
  if (elQuizReveal) elQuizReveal.onclick = () => revealQuiz();
  if (elQuizPlay) {
    elQuizPlay.onclick = () => {
      if (!R) return;
      const target = quizTarget();
      if (!target) return;
      playing = true;
      setPlayButton(true);
      quizStopAt = Math.min(R.end, target.t + 0.4);
      if (moment) {
        clipStart = Math.max(R.start, target.t - 2.0);
        clipEnd = quizStopAt;
        elClip.textContent = "Pause";
      }
      hideQuizCard();
      frozenFrame = "";
    };
  }
  if (elQuizHit) {
    elQuizHit.onclick = () => { quizHits++; quizTotal++; updateQuizScore(); hideQuizCard(); };
  }
  if (elQuizMiss) {
    elQuizMiss.onclick = () => { quizTotal++; updateQuizScore(); hideQuizCard(); };
  }

  function syncObserverButtons() {
    elPunch.hidden = !csgoReplay || !R || !actors.size;
    if (elBtnXray) {
      elBtnXray.hidden = reference || !R;
      elBtnXray.setAttribute("aria-pressed", String(xrayOn && !reference));
    }
    if (elBtnPip) {
      const vp = viewpoint();
      const canPip = !reference && !!R && !!vp && !!activePipTarget;
      elBtnPip.hidden = !canPip;
      elBtnPip.setAttribute("aria-pressed", String(canPip && pipOn));
    }
    if (elBtnQuiz) {
      const canQuiz = !reference && !!R && !!quizTarget();
      elBtnQuiz.hidden = !canQuiz;
      elBtnQuiz.setAttribute("aria-pressed", String(canQuiz && quizOn));
    }
  }

  function killerOfMoment() {
    if (!moment || !R) return null;
    const candidate =
      (moment.killer && moment.killer !== moment.me ? moment.killer : null) ||
      (moment.enemy && moment.enemy !== moment.me ? moment.enemy : null);
    return candidate && R.tracks[candidate]?.length ? candidate : null;
  }

  const viewpoint = () => {
    if (!eyes) return null;
    if (moment) {
      if (pov === "killer") {
        const k = (customPov && R?.tracks[customPov]?.length ? customPov : null) || killerOfMoment();
        if (k) return k;
      }
      return moment.me;
    }
    return follow;
  };

  function sampleInto(rows, t, out) {
    // rows: [t, x, y, z, yaw, pitch, duck?]; linear between 10 Hz samples, none across a gap.
    let lo = 0, hi = rows.length - 1;
    if (!rows.length || t < rows[0][0] || t > rows[hi][0]) return null;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (rows[mid][0] <= t) lo = mid; else hi = mid; }
    const a = rows[lo], b = rows[hi];
    if (b[0] - a[0] > 0.5) {
      if (t - a[0] >= 0.25) return null;
      out[0] = a[0]; out[1] = a[1]; out[2] = a[2]; out[3] = a[3]; out[4] = a[4]; out[5] = a[5]; out[6] = a[6] || 0;
      return out;
    }
    // Never linearly smear across a teleport discontinuity (>= 4.5 m jump): snap cleanly at b[0].
    if (Math.hypot(b[1] - a[1], b[2] - a[2]) >= 4.5 * unitsPerMetre) {
      const src = t < b[0] ? a : b;
      out[0] = t; out[1] = src[1]; out[2] = src[2]; out[3] = src[3]; out[4] = src[4]; out[5] = src[5]; out[6] = src[6] || 0;
      return out;
    }
    const f = b[0] === a[0] ? 0 : (t - a[0]) / (b[0] - a[0]);
    const dy = ((b[4] - a[4] + 540) % 360) - 180;
    out[0] = t;
    out[1] = a[1] + (b[1] - a[1]) * f;
    out[2] = a[2] + (b[2] - a[2]) * f;
    out[3] = a[3] + (b[3] - a[3]) * f;
    out[4] = a[4] + dy * f;
    out[5] = a[5] + (b[5] - a[5]) * f;
    out[6] = (a[6] || 0) + ((b[6] || 0) - (a[6] || 0)) * f;
    return out;
  }

  function sampleAt(rows, t) {
    return sampleInto(rows, t, [0, 0, 0, 0, 0, 0, 0]);
  }

  function deathAt(p, t) {
    const list = deathsByPlayer.get(p);
    if (!list) return null;
    let found = null;
    for (let i = 0; i < list.length; i++) {
      if (list[i].t <= t) found = list[i];
      else break;
    }
    if (!found) return null;
    // Genuine Sage Res / Clove Ult / Phoenix Run It Back return (pre-indexed once per round; never triggered by corpse drift).
    if (found.reviveT != null && t >= found.reviveT) return null;
    return found;
  }

  function upcomingDeath(p, t, maxAhead = 4.0) {
    const list = deathsByPlayer.get(p);
    if (!list) return null;
    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      if (d.t >= t - 0.4 && d.t - t <= maxAhead) return d;
    }
    return null;
  }

  const scratchPose = [0, 0, 0, 0, 0, 0, 0];
  const scratchPrev = [0, 0, 0, 0, 0, 0, 0];
  const scratchFoe = [0, 0, 0, 0, 0, 0, 0];
  const scratchFlashSample = [0, 0, 0, 0, 0, 0, 0];

  function poseInto(p, t, isDead, positions, out) {
    const frozen = positions?.[p];
    if (frozen) {
      const s = sampleInto(R.tracks[p], t, scratchPrev);
      out[0] = t; out[1] = frozen[0]; out[2] = frozen[1]; out[3] = frozen[2];
      out[4] = s ? s[4] : 0; out[5] = s ? s[5] : 0; out[6] = s ? s[6] : 0;
      return out;
    }
    if (isDead) return null;
    return sampleInto(R.tracks[p], t, out);
  }

  function setMomentCut() {
    let cuts = 0;
    const add = (p) => {
      if (cuts < CUT) cut.at.value[cuts++].copy(p).y += HEADROOM;
    };
    // Keep the paused shot's roof line throughout the clip, even when players move or die.
    for (const p of Object.values(moment.positions)) add(W(...p));
    for (const p of actors.keys()) {
      const s = poseInto(p, moment.t, !!deathAt(p, moment.t), moment.positions, scratchPose);
      if (s) add(W(s[1], s[2], s[3] - (map.solid ? 0 : EYE * unitsPerMetre)));
    }
    cut.n.value = cuts;
  }

  const name = (p) => R.players[p]?.name || "?";
  const ours = (p) => R.players[p]?.team === myTeam;
  const sameTeam = (a, b) => R.players[a]?.team === R.players[b]?.team;

  let catalog = null, loadSeq = 0;
  function replayURL(id) {
    const url = new URL(location.href);
    for (const k of ["map", "cam", "round", "view", "t", "follow", "autoplay"]) url.searchParams.delete(k);
    url.searchParams.set("replay", id);
    return url;
  }

  async function chooseRound(row) {
    $("round-picker").close();
    if (!R?.id || R.map !== row.map) {
      if (typeof options.onSelectRecording === "function") {
        options.onSelectRecording(row);
        return;
      }
      location.replace(replayURL(row.id));
      return;
    }
    ++openSeq;
    clearReelHold();
    try {
      await loadRound(row.round, row.id);
    } catch (e) {
      $("round").value = R.round;
      showError(e);
    }
  }

  async function listRounds() {
    const res = await coachFetch("/api/viewer-rounds");
    if (!res.ok) throw new Error("The round list is unavailable.");
    catalog = (await res.json()).rounds.filter(r => !r.game || r.game === "csgo");
    catalog.sort((a, b) => (a.stem || a.id).localeCompare(b.stem || b.id) || a.round - b.round);
    if (R) renderRoundOptions();
    const list = $("round-list");
    list.textContent = catalog.length ? "" : "There are no local rounds yet.";
    let previous;
    for (const r of catalog) {
      const demo = r.stem || r.id;
      if (previous !== demo) {
        const title = document.createElement("h3");
        title.textContent = r.map + " · " + demo;
        list.append(title);
        previous = demo;
      }
      const btn = document.createElement("button");
      const score = r.scoreBefore?.join(" – ") || "—";
      btn.textContent = "Round " + (r.round + 1) + "   ·   " + score + "   ·   " + r.kills + " kills   ·   " + r.moments + " moments";
      btn.dataset.id = r.id;
      btn.onclick = () => chooseRound(r);
      list.append(btn);
    }
  }

  function renderRoundOptions() {
    const rows = R.rounds.filter(r => !catalog || !r.id || r.n === R.round || catalog.some(c => c.id === r.id));
    $("round").replaceChildren(...rows.map(r => {
      const result = r.winner ? " · " + (game.source ? r.winner + " win" : r.winner === myTeam ? "won" : "lost") : "";
      return new Option("Round " + (r.n + 1) + result, r.n, false, r.n === R.round);
    }));
  }

  async function loadRound(n, id = matchId) {
    const seq = ++loadSeq;
    playing = false; setPlayButton(false); setPauseReason("");
    opening?.advance(2,"Reading the recording",Number.isInteger(n) ? "Round "+(n+1)+" · Player movement and events" : "Player movement and events");
    const round = await game.round(id, n);
    if (disposed || seq !== loadSeq) return;
    if (round.error) throw new Error(round.error);
    const context=[round.map,Number.isInteger(round.round)?"Round "+(round.round+1):""].filter(Boolean).join(" · ");
    opening?.advance(3,"Loading the map",context);
    await Promise.all([map.load(round), models?.preload(round)]);
    opening?.advance(4,"Setting up the replay",context);
    if (disposed || seq !== loadSeq) return;
    const switching = game.source && !!R;
    const roundChanged = R ? R.round !== round.round : autoStudy && round.round > 0;
    n = round.round;
    R = round;
    if (!game.source && roundChanged && matchId && !guided && !embed) {
      options.onRecordingChanged?.({ id: String(matchId).replace(/::r\d+$/, ""), round: n, map: round.map });
    }
    if (game.source && round.id) {
      if (switching || round.id !== matchId) {
        matchId = round.id;
        const canonicalId = String(matchId).replace(/::r\d+$/, "");
        if (typeof options.onRecordingChanged === "function") {
          options.onRecordingChanged({ id: canonicalId, round: n, map: round.map });
        } else {
          history.replaceState(history.state, "", replayURL(matchId));
        }
        for (const k of ["round", "t", "follow", "view"]) qs.delete(k);
      }
      sourceBlinds = blindWindows(R);
      allMoments = moments = R.moments || [];
      topCount = moments.length;
      activeFilter = "all";
      index = 0;
      if (switching) moment = null;
      hostEl.classList.add("gotv");
      $("msg").textContent = "";
      elSeek.step = "0.001";
    }
    scene.updateMatrixWorld();  // first-frame camera and label rays need the loaded map transforms
    const players = Object.values(R.players);
    myTeam = game.source ? "CT" : (players.find(p => p.me) ?? players[0])?.team;
    $("title").textContent = R.title ?? `${R.map} · round ${n + 1}`;
    const flat = game.flatLink?.(matchId, n);
    $("flat").hidden = !flat;
    if (flat) $("flat").href = flat;
    renderRoundOptions();

    // Pre-index per-player deaths & death poses once per round (zero per-frame Set/find/findLast).
    deathsByPlayer = new Map();
    fallsByPlayer = new Map();
    aimTrackCache.clear();
    const sortedKills = [...R.kills].sort((a, b) => a.t - b.t);
    for (const k of sortedKills) {
      const rows = R.tracks[k.victim];
      let pose = null;
      if (rows?.length) {
        pose = sampleAt(rows, k.t);
        if (!pose) {
          for (let i = rows.length - 1; i >= 0; i--) {
            if (rows[i][0] <= k.t) { pose = [...rows[i].slice(0, 6), rows[i][6] || 0]; break; }
          }
        }
      }
      const reviveT = game.source ? null : inferReviveTime(rows, k.t, R.end);
      let list = deathsByPlayer.get(k.victim);
      if (!list) { list = []; deathsByPlayer.set(k.victim, list); }
      list.push({ kill: k, t: k.t, pose, reviveT });
    }

    // Detect environmental fall-off-map events (e.g. Abyss void falls) from R.intel.falls
    // or fallback to track Z plunging > 4 m below the round's lowest played floor.
    if (Array.isArray(R.intel?.falls)) {
      for (const fl of R.intel.falls) {
        if (fl && fl.puuid && typeof fl.t === "number") {
          const prev = fallsByPlayer.get(fl.puuid);
          if (!prev || fl.t < prev.t) fallsByPlayer.set(fl.puuid, { t: fl.t, z: null });
        }
      }
    }
    const groundZs = [];
    for (const rows of Object.values(R.tracks)) {
      if (!rows || rows.length < 2) continue;
      for (let i = 1; i < rows.length; i++) {
        const dt = rows[i][0] - rows[i - 1][0];
        if (dt > 0.01 && dt <= 0.5) {
          const vz = Math.abs(rows[i][3] - rows[i - 1][3]) / (dt * unitsPerMetre);
          if (vz < 2.0) groundZs.push(rows[i][3]);
        }
      }
    }
    let minPlayedZ = -Infinity;
    if (groundZs.length) {
      groundZs.sort((a, b) => a - b);
      minPlayedZ = groundZs[Math.floor(groundZs.length * 0.02)];
    }
    const dropThreshold = 4 * unitsPerMetre;
    for (const [p, rows] of Object.entries(R.tracks)) {
      if (!rows?.length || fallsByPlayer.has(p)) continue;
      if (Number.isFinite(minPlayedZ)) {
        for (let i = 0; i < rows.length; i++) {
          if (rows[i][3] < minPlayedZ - dropThreshold) {
            fallsByPlayer.set(p, { t: rows[i][0], z: rows[i][3] });
            break;
          }
        }
      }
      if (!fallsByPlayer.has(p) && !deathsByPlayer.has(p) && rows.length >= 2) {
        const lastRow = rows[rows.length - 1];
        const prevRow = rows[rows.length - 2];
        const dt = lastRow[0] - prevRow[0];
        const vz = dt > 0.01 ? (lastRow[3] - prevRow[3]) / (dt * unitsPerMetre) : 0;
        const endedEarly = R.end - lastRow[0] > 1.5;
        if (endedEarly && (vz < -3.0 || (Number.isFinite(minPlayedZ) && lastRow[3] < minPlayedZ - 2.5 * unitsPerMetre))) {
          fallsByPlayer.set(p, { t: lastRow[0], z: lastRow[3] });
        }
      }
    }

    // Pre-index primary weapon fired per player for 3rd-person weapon silhouettes.
    const primaryWeapon = new Map();
    const considerWeapon = (p, w) => {
      if (!p || !w) return;
      const prev = primaryWeapon.get(p);
      if (!prev || weaponRank(w) > weaponRank(prev)) primaryWeapon.set(p, w);
    };
    for (const s of R.shots) considerWeapon(s[1], s[10]);
    for (const k of R.kills) considerWeapon(k.killer, k.weapon);

    // Pre-process flash paths once per round so frame() never allocates path arrays.
    indexedFlashes = R.flashes.filter(f => f.path?.length || f.pop || f.at).map((f) => {
      const pts = f.path?.length ? f.path : f.at
        ? [[f.t, f.at[0], f.at[1], f.z ?? f.at[2] ?? 0]]
        : [f.pop];
      const padded = pts.map((p) => [p[0], p[1], p[2], p[3], 0, 0, 0]);
      const end = f.pop || pts[pts.length - 1];
      return { f, pts, padded, end };
    });

    // Pre-index teleports & updraft/satchel bursts once per round for smooth scrub-safe FX.
    const bursts = !game.source ? indexMovementBursts(R.tracks, R.players, unitsPerMetre) : { teleports: [], updrafts: [] };
    indexedTeleports = bursts.teleports;
    indexedUpdrafts = bursts.updrafts;

    // Pre-index first-person & 3rd-person ability throw/cast windows per player once per round.
    indexedAbilityAnims.clear();
    if (!game.source) {
      const pushAnim = (pid, t, spec) => {
        if (!pid || !Number.isFinite(t)) return;
        let arr = indexedAbilityAnims.get(pid);
        if (!arr) { arr = []; indexedAbilityAnims.set(pid, arr); }
        arr.push({ t, ...spec });
      };
      for (const f of R.flashes || []) {
        const pid = f.player || f.puuid;
        if (pid && Number.isFinite(f.t)) pushAnim(pid, f.t, classifyFlashAnim(f.kind));
      }
      const explicitCastByKey = [];
      for (const ev of R.events || []) {
        if (!ev?.focus || !Number.isFinite(ev.t)) continue;
        if (ev.phase === "launch" || ev.phase === "cast") {
          const spec = classifyEventAbilityAnim(ev);
          pushAnim(ev.focus, ev.t, spec);
          explicitCastByKey.push({ pid: ev.focus, ability: ev.ability || "", t: ev.t });
        }
      }
      for (const ev of R.events || []) {
        if (!ev?.focus || !Number.isFinite(ev.t)) continue;
        if (ev.phase !== "scan" && ev.phase !== "zone") continue;
        const covered = explicitCastByKey.some(c => c.pid === ev.focus && Math.abs(ev.t - c.t) < 2.8);
        if (covered) continue;
        const spec = classifyEventAbilityAnim(ev);
        const lead = spec.kind === "ability_blade" ? 0.62
          : spec.kind === "ability_molly" ? 0.55
            : spec.kind === "ability_wall" ? 0.16
              : 0.22;
        pushAnim(ev.focus, Math.max(0, ev.t - lead), spec);
      }
      // Agent-initiated warps (Omen Shrouded Step / Ult, Yoru Gatecrash, Chamber Rendezvous) get a brief rift cast gesture.
      for (const tp of indexedTeleports) {
        const ag = String(tp.agent || "").toLowerCase();
        if (ag === "omen" || ag === "yoru" || ag === "chamber") {
          pushAnim(tp.pid, Math.max(0, tp.t - 0.16), {
            kind: "ability_rift",
            style: "snap_cast",
            accent: agentFxColor(tp.agent, 0x8b5cf6),
          });
        }
      }
      for (const arr of indexedAbilityAnims.values()) arr.sort((a, b) => a.t - b.t);
    }

    const nextMatchKey = `${R.roundInfo?.demoId || matchId || ""}:${R.map}`;
    const trackPids = Object.keys(R.players).filter((p) => R.tracks[p]?.length);
    const canReuseActors = actors.size > 0 && actorsMatchKey === nextMatchKey && actors.size === trackPids.length && trackPids.every((p) => actors.get(p)?.team === R.players[p].team);
    if (canReuseActors) {
      for (const [p, a] of actors) {
        const info = R.players[p];
        const hasTrack = !!(info && R.tracks[p]?.length);
        a.hasPose = false;
        a.body.visible = false;
        a.look.visible = false;
        if (hasTrack) {
          a.team = info.team;
          a.baseLabel = info.me ? `${info.name} (you)` : info.name;
          a.label.className = "lb" + (info.me ? " me" : "");
          a.label.style.color = csgoReplay ? TEAM_COLOR[info.team] : info.team === myTeam ? "#a4cdff" : "#ffaaaa";
          a.defaultWeapon = primaryWeapon.get(p) || "vandal";
          a.setWeapon?.(a.defaultWeapon);
        }
      }
    } else {
      for (const a of actors.values()) {
        a.dispose();
        scene.remove(a.look);
        a.look.geometry.dispose();
        a.look.material.dispose();
        a.label.remove();
      }
      actors.clear();
      for (const [p, info] of Object.entries(R.players)) {
        if (!R.tracks[p]?.length) continue;
        const color = csgoReplay ? TEAM_COLOR[info.team] : info.me ? 0x28e6c5 : info.team === myTeam ? 0x3b8ce0 : 0xe64553;
        const xrayColor = csgoReplay ? color : info.team === myTeam ? 0x38e2d4 : 0xff4d5e;
        const rig = soldier(scene, color, EYE, BODY, info.me, {
          agent: info.agent || info.name,
          weapon: primaryWeapon.get(p) || "vandal",
          xrayColor, trackMesh, models, team: info.team,
        });
        const lookGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
        const look = new THREE.Line(lookGeo, new THREE.LineBasicMaterial({ color }));
        look.renderOrder = 3;
        look.frustumCulled = false;
        scene.add(look);
        const label = document.createElement("div");
        label.className = "lb" + (info.me ? " me" : "");
        label.style.color = csgoReplay ? TEAM_COLOR[info.team] : info.team === myTeam ? "#a4cdff" : "#ffaaaa";
        label.textContent = info.me ? `${info.name} (you)` : info.name;
        labels.append(label);
        const ring = models && new THREE.Mesh(ringGeo, ringMats[info.team]);
        if (ring) {
          ring.name = "Ground ring";
          ring.renderOrder = 8;
          ring.visible = false;
          rig.body.add(ring);
        }
        actors.set(p, { ...rig, ring, look, label, defaultWeapon: primaryWeapon.get(p) || "vandal", team: info.team, baseLabel: label.textContent, hasPose: false });
      }
      actorsMatchKey = nextMatchKey;
    }
    if (csgoReplay) {
      for (const [id, actor] of actors) actor.phaseAt = gaitTrack(id, R.tracks[id]);
    }
    meP = Object.keys(R.players).find((p) => R.players[p].me) || null;
    const myDeath = meP ? deathsByPlayer.get(meP)?.[0] : null;
    roundKiller = myDeath && myDeath.kill.killer !== meP && actors.has(myDeath.kill.killer) ? myDeath.kill.killer : null;

    const resolvePlayer = (query) => {
      if (!query) return null;
      if (actors.has(query)) return query;
      const lower = String(query).toLowerCase();
      return [...actors.keys()].find(id => name(id).toLowerCase() === lower) || null;
    };
    const linked = qs.get("view") === "round" && Number(qs.get("round")) === n;
    const candidates = game.source ? [resolvePlayer(qs.get("follow")), follow, meP, R.moments?.[0]?.me, trackPids[0]]
      : [linked && resolvePlayer(qs.get("follow")), meP];
    follow = candidates.find(p => actors.has(p)) || null;
    lastFollow = follow;
    $("follow").replaceChildren(new Option("Free camera", ""), ...[...actors.keys()].map(p =>
      new Option(name(p) + (R.players[p].me ? " (you)" : ""), p, false, p === follow)));

    elSeek.min = R.start; elSeek.max = R.end;
    feed();
    resetHudDiffs();
    observerHud.setRound(R, { source: game.source, csgo: game.csgo, unitsPerMetre, myTeam, meP, fallbackMinimap: map.minimap });
    hostEl.classList.toggle("gotv", observerHud.hasRoster);
    if (!game.source && !embed && !guided && !studying) {
      const link = $("study-link");
      link.hidden = false;
      if (typeof options.onOpenStudy === "function") {
        link.onclick = () => options.onOpenStudy({ round: n, t: Number(T.toFixed(2)), playing });
      } else {
        link.href = "/watch3d?" + new URLSearchParams({ replay: matchId, round: n, view: "study" });
        link.onclick = () => { link.href = link.href.split("&t=")[0] + "&t=" + T.toFixed(2); };
      }
    }
    if (embed && qs.get("radar") !== "1") observerHud.toggleRadar(false);
    else if (qs.get("radar") === "0") observerHud.toggleRadar(false);
    else if (qs.get("radar") === "1") observerHud.toggleRadar(true);
    replayAudio.setRound(R, { unitsPerMetre });
    syncBarAudio();
    updateShortcutsHelp();
    syncDrawerUI();
    // Fight Study uses the recorded events and requests physics only on Change throw.
    if (flashLab && !studying) {
      flashLab.setRound(R);
      if (qs.get("lab") === "1" && !flashLab.isOpen) flashLab.toggle(true, "lab");
      else if (qs.get("flashes") === "1" && !flashLab.isOpen) flashLab.toggle(true, "grade");
    }
    const want = qs.has("t") && (game.source || Number(qs.get("round")) === n) ? Number(qs.get("t")) : 0;
    seek(want);
    placeCamera();
    if (switching) setMode(false);
    else if (!moment) applyEyes();
    if (quizOn && !moment) armQuiz(true);
    else if (!quizOn) hideQuizCard();
    syncObserverButtons();
    emitEmbedState(false);
  }

  // Embed postMessage bridge (for bot-evidence /bots/ and other local tailnet hosts).
  let lastEmbedTimeMs = 0;
  function embedPayload(ended = false) {
    return {
      type: "biden:state",
      ready: !!R,
      t: T,
      playing,
      ended,
      rate: speed,
      start: embedStart ?? (R?.start ?? 0),
      end: embedEnd ?? (R?.end ?? 0),
      follow,
      eyes,
      xray: xrayOn,
      radar: observerHud.radarOn,
      roundId: R?.id || matchId || null,
      map: R?.map || null,
      players: R ? Object.entries(R.players).map(([id, info]) => ({ id, name: info.name, team: info.team })) : [],
    };
  }
  function emitEmbedState(ended = false) {
    if (!embed || window.parent === window) return;
    window.parent.postMessage(embedPayload(ended), "*");
  }
  if (embed) {
    window.addEventListener("message", (event) => {
      if (!allowedEmbedOrigin(event.origin, location.origin)) return;
      const msg = event.data;
      if (!msg || msg.type !== "biden:cmd" || !R) return;
      const minT = embedStart ?? R.start;
      const maxT = embedEnd ?? R.end;
      if (msg.cmd === "seek" && Number.isFinite(Number(msg.t))) {
        seek(Math.max(R.start, Math.min(R.end, Number(msg.t))));
        emitEmbedState(false);
      } else if (msg.cmd === "play") {
        if (T >= maxT - 0.02) seek(minT);
        playing = true;
        setPlayButton(true);
        frozenFrame = "";
        emitEmbedState(false);
      } else if (msg.cmd === "pause") {
        playing = false;
        setPlayButton(false);
        frozenFrame = "";
        emitEmbedState(false);
      } else if (msg.cmd === "rate" && Number.isFinite(Number(msg.rate))) {
        speed = Math.max(0.1, Math.min(4, Number(msg.rate)));
        $("speed").value = String(speed);
        emitEmbedState(false);
      } else if (msg.cmd === "follow") {
        const q = msg.player;
        if (!q) {
          follow = null;
          eyes = false;
        } else {
          const hit = actors.has(q) ? q : [...actors.keys()].find(id => name(id).toLowerCase() === String(q).toLowerCase());
          if (hit) {
            follow = hit;
            if (msg.eyes !== undefined) eyes = !!msg.eyes;
          }
        }
        $("follow").value = follow || "";
        hasFollowPos = false;
        applyEyes();
        emitEmbedState(false);
      } else if (msg.cmd === "eyes") {
        eyes = !!msg.eyes;
        applyEyes();
        emitEmbedState(false);
      } else if (msg.cmd === "xray") {
        xrayOn = !!msg.on;
        frozenFrame = "";
        syncObserverButtons();
        emitEmbedState(false);
      } else if (msg.cmd === "radar") {
        observerHud.toggleRadar(!!msg.on);
        frozenFrame = "";
        emitEmbedState(false);
      } else if (msg.cmd === "ping") {
        emitEmbedState(false);
      }
    }, { signal: lifecycle.signal });
  }

  function escapeText(value) {
    return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  }
  const feedClass = id => ours(id) ? "us" : "them";
  function feed() {
    const items = [
      ...R.kills.map((k) => {
        const victimHtml = `<b class="${feedClass(k.victim)}">${escapeText(name(k.victim))}${R.players[k.victim]?.me ? " (you)" : ""}</b>`;
        const bodyHtml = !k.killer
          ? `${victimHtml} eliminated · ${escapeText(displayWeapon(k.weapon) || "Non-bullet")}`
          : `<b class="${feedClass(k.killer)}">${escapeText(name(k.killer))}${R.players[k.killer]?.me ? " (you)" : ""}</b> killed ${victimHtml} · ${escapeText(displayWeapon(k.weapon) || "?")}`;
        return {
          t: k.t,
          focus: game.source ? k.killer : k.ability_kill && k.victim,
          html: `${bodyHtml}${game.source && killTags(k) ? " · " + killTags(k) : ""}${k.callout?.trim() ? " · " + escapeText(displayPlace(k.callout)) : ""}`,
        };
      }),
      ...R.flashes.flatMap((f) => [
        { t: f.t, focus: f.label && f.player,
          html: `${escapeText(name(f.player))}${R.players[f.player]?.me ? " (you)" : ""}${f.label ? " · " + escapeText(f.label) : " threw a flash."}` },
        ...(f.hits ?? []).filter(h => h.t != null).map(h => ({ t: h.t, focus: f.label && f.player,
          html: `${escapeText(name(f.player))} blinded ${escapeText(name(h.player))} for ${Number(h.seconds)}s.${h.followup ? " " + escapeText(h.followup) : ""}` })),
      ]),
      ...R.events.map(e => ({ t: e.t, focus: e.focus, html: escapeText(e.text) })),
    ].sort((a, b) => a.t - b.t);
    elFeed.innerHTML = items.map((e) => `<div class="ev" data-t="${Number(e.t)}">${clock(e.t)} ${e.html}</div>`).join("") || `<div class="muted">Nothing happened this round.</div>`;
    feedRows = [];
    for (const el of elFeed.children) {
      if (el.dataset.t === undefined) continue;
      const t = Number(el.dataset.t);
      feedRows.push({ el, t, past: false });
      const focus = items[feedRows.length - 1].focus;
      el.onclick = () => {
        if (!R) return;
        playing = false;
        setPlayButton(false);
        seek(t);
        if (!moment && focus && actors.has(focus) && R.tracks[focus]?.length) {
          follow = focus;
          $("follow").value = focus;
          eyes = true;
          hasFollowPos = false;
          applyEyes();
        }
        setPauseReason(`Paused at ${clock(t)} · Space to play`);
      };
    }
  }

  const clock = (t) => {
    const neg = t < -0.005 ? "−" : "";
    const s = Math.max(0, Math.round(Math.abs(t)));
    return `${neg}${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  };
  const clockPrecise = (t) => {
    const neg = t < -0.005 ? "−" : "";
    const a = Math.abs(t);
    return `${neg}${String(Math.floor(a / 60)).padStart(2, "0")}:${(a % 60).toFixed(2).padStart(5, "0")}`;
  };

  function jumpEvent(dir) {
    if (!R) return;
    const events = observerHud.timelineEvents?.length
      ? observerHud.timelineEvents
      : feedRows.map((row) => ({ t: row.t }));
    const list = dir > 0 ? events : [...events].reverse();
    const hit = list.find((ev) => (ev.t - T) * dir > 0.15);
    const targetT = hit ? hit.t : (dir > 0 ? R.end : R.start);
    playing = false;
    setPlayButton(false);
    seek(targetT);
    setPauseReason(hit?.title ? `Paused · ${hit.title}` : `Paused at ${clockPrecise(T)} · Space to play`);
  }

  function seek(t) {
    if (!R) return;
    T = Math.min(Math.max(t, R.start), R.end);
    frozenFrame = "";
  }

  function stepBy(delta) {
    if (!R) return;
    if (playing) {
      playing = false;
      setPlayButton(false);
      if (moment) elClip.textContent = "Play 5 seconds";
    }
    seek(T + delta);
    setPauseReason(`Paused at ${clockPrecise(T)} · Space to play`);
  }

  function placeCamera() {
    // The followed player's position now, or their last one if they're dead or not spawned yet.
    const rows = follow ? R.tracks[follow] : null;
    const s = rows && (sampleAt(rows, T) || rows.reduce((b, r) => Math.abs(r[0] - T) < Math.abs(b[0] - T) ? r : b));
    const target = s ? W(s[1], s[2], s[3]) : map.center.clone();
    controls.target.copy(target);
    // A map opened with nobody on it has its own overview.
    if (!s && map.view) { camera.position.copy(map.view); controls.update(); return; }
    // Real walls hide a high chase camera, so with game geometry sit just behind and above the player.
    const [behind, above] = map.solid ? [4, 2.5] : [14, 12];
    const back = s ? dir(s[4], 0).multiplyScalar(-behind) : new THREE.Vector3(0, 0, 20);
    camera.position.copy(target).add(back).add(new THREE.Vector3(0, above, 0));
    controls.update();
  }

  // ---------- pooled FX & zero-alloc scratch ----------
  const tracerPositions = new Float32Array(MAX_TRACERS * 6);
  const tracerAttr = new THREE.BufferAttribute(tracerPositions, 3);
  tracerAttr.setUsage(THREE.DynamicDrawUsage);
  const tracerGeo = new THREE.BufferGeometry();
  tracerGeo.setAttribute("position", tracerAttr);
  tracerGeo.setDrawRange(0, 0);
  const tracer = new THREE.LineSegments(tracerGeo, new THREE.LineBasicMaterial({ color: 0xffe08a, transparent: true, opacity: 0.85 }));
  tracer.frustumCulled = false;
  fx.add(tracer);
  let prevTracerCount = 0;

  const flashGeo = new THREE.SphereGeometry(0.18, 10, 8);
  const flashBallMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const popGeo = new THREE.SphereGeometry(1, 16, 12);
  const flashLineMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.6 });

  const flashBallPool = [];
  const popBurstPool = [];
  const flashLinePool = [];
  // Pooled 3D tactical utility meshes (smokes, solid Sage/Vyse wall blocks, mollies, KAY/O knife pulse): zero per-frame allocations.
  const smokeGeo = new THREE.SphereGeometry(1, 24, 16);
  const smokeRimGeo = new THREE.RingGeometry(0.94, 1.0, 32);
  smokeRimGeo.rotateX(-Math.PI / 2);
  // Wall segment anchored at floor y=0 (grows upward cleanly without sinking):
  // local X = wall normal (thickness 1.18 m), local Y = height (3.10 m), local Z = span (scaled to 2.66 m for gapless Sage walls).
  const wallGeo = new THREE.BoxGeometry(1.18, 3.10, 1);
  wallGeo.translate(0, 1.55, 0);
  const wallEdgesGeo = new THREE.EdgesGeometry(wallGeo);
  const wallBaseGeo = new THREE.BoxGeometry(1.30, 0.22, 1.01);
  wallBaseGeo.translate(0, 0.09, 0);
  const wallCapGeo = new THREE.BoxGeometry(0.92, 0.26, 0.94);
  wallCapGeo.translate(0, 3.16, 0);
  const wallShellGeo = new THREE.BoxGeometry(1.24, 3.14, 1.015);
  wallShellGeo.translate(0, 1.57, 0);
  const wallShardGeo = new THREE.OctahedronGeometry(0.32, 0);
  const mollyGeo = new THREE.CircleGeometry(1, 24);
  mollyGeo.rotateX(-Math.PI / 2);
  const mollyRingGeo = new THREE.RingGeometry(0.86, 1.0, 28);
  mollyRingGeo.rotateX(-Math.PI / 2);
  const knifeGeo = new THREE.SphereGeometry(1, 18, 12);
  const knifeSpireGeo = new THREE.ConeGeometry(0.08, 0.55, 6);
  const knifeRingGeo = new THREE.RingGeometry(0.92, 1.0, 32);
  knifeRingGeo.rotateX(-Math.PI / 2);
  // Expanding 3D throw/cast ring, footstep echo ring, impact spark ring, directional dash ribbons & warp pillars (zero per-frame allocs)
  const castRingGeo = new THREE.RingGeometry(0.45, 0.62, 24);
  castRingGeo.rotateX(-Math.PI / 2);
  const stepRingGeo = new THREE.RingGeometry(0.86, 1.0, 24);
  stepRingGeo.rotateX(-Math.PI / 2);
  const impactRingGeo = new THREE.RingGeometry(0.55, 1.0, 16);
  const dashGhostGeo = new THREE.CapsuleGeometry(0.18, 0.88, 4, 8);
  const dashStreakGeo = new THREE.ConeGeometry(0.16, 1.25, 6, 1, true);
  dashStreakGeo.rotateX(Math.PI / 2);
  const warpPillarGeo = new THREE.CylinderGeometry(0.42, 0.58, 2.55, 16, 1, true);
  warpPillarGeo.translate(0, 1.275, 0);
  const warpCoreGeo = new THREE.CylinderGeometry(0.14, 0.22, 2.75, 10, 1, true);
  warpCoreGeo.translate(0, 1.375, 0);
  const activeSmokes = [];
  const warpPillarPool = [];
  const warpArcPool = [];
  const wallShardPool = [];
  let lastSmokeBg = "";
  let lastSmokeHidden = true;
  let lastSpeedBg = "";
  let lastSpeedHidden = true;
  let lastVpFov = NaN;
  // Shared additive radial glow texture for 3rd-person muzzle flashes & bullet impact sparks
  const worldGlowCanvas = document.createElement("canvas");
  worldGlowCanvas.width = worldGlowCanvas.height = 64;
  const wgCtx = worldGlowCanvas.getContext("2d");
  if (wgCtx) {
    const g = wgCtx.createRadialGradient(32, 32, 0, 32, 32, 32);
    g.addColorStop(0, "rgba(255,255,240,1)");
    g.addColorStop(0.24, "rgba(255,220,130,0.92)");
    g.addColorStop(0.55, "rgba(255,140,48,0.42)");
    g.addColorStop(1, "rgba(255,90,10,0)");
    wgCtx.fillStyle = g;
    wgCtx.fillRect(0, 0, 64, 64);
  }
  const worldGlowTex = new THREE.CanvasTexture(worldGlowCanvas);
  worldGlowTex.colorSpace = THREE.SRGBColorSpace;
  const smokePool = [], wallPool = [], mollyPool = [], knifePool = [], castRingPool = [], dashGhostPool = [];
  const worldMuzzlePool = [], impactSparkPool = [], stepRingPool = [];
  const lastShotByActor = new Map();
  // Reusable 3D Planted Spike model + pulsing site countdown beacon
  const spikeGroup = new THREE.Group();
  const spikeBase = new THREE.Mesh(
    new THREE.CylinderGeometry(0.14, 0.24, 0.24, 6),
    new THREE.MeshStandardMaterial({ color: 0x222831, roughness: 0.45, metalness: 0.65 }),
  );
  spikeBase.position.y = 0.12;
  const spikeCoreMat = new THREE.MeshStandardMaterial({
    color: 0xffc857, emissive: 0xff6b35, emissiveIntensity: 0.9, roughness: 0.25, metalness: 0.35,
  });
  const spikeCore = new THREE.Mesh(new THREE.OctahedronGeometry(0.13, 0), spikeCoreMat);
  spikeCore.position.y = 0.36;
  const spikeBeaconMat = new THREE.MeshBasicMaterial({
    color: 0xff7043, transparent: true, opacity: 0.72, side: THREE.DoubleSide, depthWrite: false,
  });
  const spikeBeacon = new THREE.Mesh(stepRingGeo, spikeBeaconMat);
  spikeBeacon.position.y = 0.04;
  spikeGroup.add(spikeBase, spikeCore, spikeBeacon);
  spikeGroup.visible = false;
  fx.add(spikeGroup);
  function getWorldMuzzleSprite(idx) {
    if (!worldMuzzlePool[idx]) {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({
        map: worldGlowTex, color: 0xfff2c6, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false,
      }));
      s.visible = false;
      fx.add(s);
      worldMuzzlePool[idx] = s;
    }
    return worldMuzzlePool[idx];
  }
  function getImpactSpark(idx) {
    if (!impactSparkPool[idx]) {
      const grp = new THREE.Group();
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: worldGlowTex, color: 0xffc864, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false,
      }));
      const ring = new THREE.Mesh(impactRingGeo, new THREE.MeshBasicMaterial({
        color: 0xffd27a, transparent: true, opacity: 0.8, side: THREE.DoubleSide, depthWrite: false,
      }));
      grp.add(sprite, ring);
      grp.visible = false;
      fx.add(grp);
      impactSparkPool[idx] = { grp, sprite, ring };
    }
    return impactSparkPool[idx];
  }
  function getStepRingMesh(idx) {
    if (!stepRingPool[idx]) {
      const m = new THREE.Mesh(stepRingGeo, new THREE.MeshBasicMaterial({
        color: 0xe6dccb, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false,
      }));
      m.visible = false;
      fx.add(m);
      stepRingPool[idx] = m;
    }
    return stepRingPool[idx];
  }
  function getCastRingMesh(idx) {
    if (!castRingPool[idx]) {
      const m = new THREE.Mesh(castRingGeo, new THREE.MeshBasicMaterial({
        color: 0xffe77a, transparent: true, opacity: 0.75, side: THREE.DoubleSide, depthWrite: false,
      }));
      m.visible = false;
      fx.add(m);
      castRingPool[idx] = m;
    }
    return castRingPool[idx];
  }
  function getDashGhostMesh(idx) {
    if (!dashGhostPool[idx]) {
      const grp = new THREE.Group();
      const body = new THREE.Mesh(dashGhostGeo, new THREE.MeshBasicMaterial({
        color: 0x7ad7ff, transparent: true, opacity: 0.34, depthWrite: false,
      }));
      const streak = new THREE.Mesh(dashStreakGeo, new THREE.MeshBasicMaterial({
        color: 0xbef5ff, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending,
      }));
      streak.position.z = -0.35;
      grp.add(body, streak);
      grp.visible = false;
      fx.add(grp);
      dashGhostPool[idx] = { grp, body, streak };
    }
    return dashGhostPool[idx];
  }
  function getWarpPillarMesh(idx) {
    if (!warpPillarPool[idx]) {
      const grp = new THREE.Group();
      const outer = new THREE.Mesh(warpPillarGeo, new THREE.MeshBasicMaterial({
        color: 0x8b6eff, transparent: true, opacity: 0.48, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending,
      }));
      const core = new THREE.Mesh(warpCoreGeo, new THREE.MeshBasicMaterial({
        color: 0xe2d9ff, transparent: true, opacity: 0.72, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending,
      }));
      const ring = new THREE.Mesh(castRingGeo, new THREE.MeshBasicMaterial({
        color: 0xa78bfa, transparent: true, opacity: 0.75, side: THREE.DoubleSide, depthWrite: false,
      }));
      ring.position.y = 0.06;
      grp.add(outer, core, ring);
      grp.visible = false;
      fx.add(grp);
      warpPillarPool[idx] = { grp, outer, core, ring };
    }
    return warpPillarPool[idx];
  }
  function getWarpArcLine(idx) {
    if (!warpArcPool[idx]) {
      const pts = new Float32Array(13 * 3);
      const geo = new THREE.BufferGeometry();
      const attr = new THREE.BufferAttribute(pts, 3);
      attr.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute("position", attr);
      const mat = new THREE.LineBasicMaterial({
        color: 0xa78bfa, transparent: true, opacity: 0.65, depthWrite: false, blending: THREE.AdditiveBlending,
      });
      const line = new THREE.Line(geo, mat);
      line.frustumCulled = false;
      line.visible = false;
      fx.add(line);
      warpArcPool[idx] = line;
    }
    return warpArcPool[idx];
  }
  const SHARD_VECS = [
    [1.45, 2.2, -0.75], [-1.35, 2.5, -0.55], [1.25, 1.8, 0.25],
    [-1.45, 2.1, 0.65], [1.15, 2.7, 0.82], [-1.15, 1.5, -0.18],
  ];
  function getWallShardCluster(idx) {
    if (!wallShardPool[idx]) {
      const grp = new THREE.Group();
      const mat = new THREE.MeshStandardMaterial({
        color: 0xbdf8ff, emissive: 0x3bc2d4, emissiveIntensity: 0.55, roughness: 0.25, metalness: 0.12, transparent: true, opacity: 0.9,
      });
      const shards = SHARD_VECS.map((_, sIdx) => {
        const m = new THREE.Mesh(wallShardGeo, mat);
        m.scale.set(0.75 + (sIdx % 3) * 0.28, 1.15 - (sIdx % 2) * 0.3, 0.65 + (sIdx % 2) * 0.35);
        grp.add(m);
        return m;
      });
      grp.visible = false;
      fx.add(grp);
      wallShardPool[idx] = { grp, shards, mat };
    }
    return wallShardPool[idx];
  }
  function getSmokeMesh(idx) {
    if (!smokePool[idx]) {
      const grp = new THREE.Group();
      const dome = new THREE.Mesh(smokeGeo, new THREE.MeshStandardMaterial({
        color: 0x7c8a9e, roughness: 0.92, metalness: 0.0, transparent: true, opacity: 0.88, side: THREE.DoubleSide, depthWrite: false,
      }));
      const core = new THREE.Mesh(smokeGeo, new THREE.MeshStandardMaterial({
        color: 0x4b5563, roughness: 0.96, metalness: 0.0, transparent: true, opacity: 0.65, side: THREE.FrontSide, depthWrite: false,
      }));
      const rim = new THREE.Mesh(smokeRimGeo, new THREE.MeshBasicMaterial({
        color: 0xdce8fa, transparent: true, opacity: 0.82, side: THREE.DoubleSide, depthWrite: false,
      }));
      grp.add(dome, core, rim);
      grp.visible = false;
      fx.add(grp);
      smokePool[idx] = { grp, dome, core, rim };
    }
    return smokePool[idx];
  }
  function getWallMesh(idx) {
    if (!wallPool[idx]) {
      const grp = new THREE.Group();
      const mat = new THREE.MeshStandardMaterial({
        color: 0x82e8ef,
        emissive: 0x16444f,
        emissiveIntensity: 0.42,
        roughness: 0.34,
        metalness: 0.14,
        transparent: false,
        opacity: 1.0,
        depthWrite: true,
      });
      const baseMat = new THREE.MeshStandardMaterial({
        color: 0x2d6878,
        emissive: 0x0e2a33,
        emissiveIntensity: 0.35,
        roughness: 0.62,
        metalness: 0.18,
      });
      const capMat = new THREE.MeshStandardMaterial({
        color: 0xc2f9fd,
        emissive: 0x257482,
        emissiveIntensity: 0.55,
        roughness: 0.22,
        metalness: 0.18,
      });
      const shellMat = new THREE.MeshBasicMaterial({
        color: 0xaef6fc,
        transparent: true,
        opacity: 0.14,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const block = new THREE.Mesh(wallGeo, mat);
      const base = new THREE.Mesh(wallBaseGeo, baseMat);
      const cap = new THREE.Mesh(wallCapGeo, capMat);
      const shell = new THREE.Mesh(wallShellGeo, shellMat);
      const edges = new THREE.LineSegments(
        wallEdgesGeo,
        new THREE.LineBasicMaterial({ color: 0x1e6070, transparent: true, opacity: 0.9 }),
      );
      grp.add(block, base, cap, shell, edges);
      grp.visible = false;
      fx.add(grp);
      wallPool[idx] = { grp, block, base, cap, shell, mat, baseMat, capMat, shellMat, edges };
    }
    return wallPool[idx];
  }
  function getMollyMesh(idx) {
    if (!mollyPool[idx]) {
      const grp = new THREE.Group();
      const core = new THREE.Mesh(mollyGeo, new THREE.MeshBasicMaterial({
        color: 0xff6e28, transparent: true, opacity: 0.34, side: THREE.DoubleSide, depthWrite: false,
      }));
      const ring = new THREE.Mesh(mollyRingGeo, new THREE.MeshBasicMaterial({
        color: 0xffcb66, transparent: true, opacity: 0.72, side: THREE.DoubleSide, depthWrite: false,
      }));
      ring.position.y = 0.03;
      grp.add(core, ring);
      grp.visible = false;
      fx.add(grp);
      mollyPool[idx] = { grp, core, ring };
    }
    return mollyPool[idx];
  }
  function getKnifeMesh(idx) {
    if (!knifePool[idx]) {
      const grp = new THREE.Group();
      const pulse = new THREE.Mesh(knifeGeo, new THREE.MeshBasicMaterial({
        color: 0x6ec1ff, transparent: true, opacity: 0.14, wireframe: true, depthWrite: false,
      }));
      const ring = new THREE.Mesh(knifeRingGeo, new THREE.MeshBasicMaterial({
        color: 0x7ad7ff, transparent: true, opacity: 0.7, side: THREE.DoubleSide, depthWrite: false,
      }));
      const spire = new THREE.Mesh(knifeSpireGeo, new THREE.MeshStandardMaterial({
        color: 0x6ce5ff, emissive: 0x1b6d8a, emissiveIntensity: 0.8, roughness: 0.3, metalness: 0.5,
      }));
      spire.position.y = 0.28;
      grp.add(pulse, ring, spire);
      grp.visible = false;
      fx.add(grp);
      knifePool[idx] = { grp, pulse, ring, spire };
    }
    return knifePool[idx];
  }

  function getFlashBall(i) {
    let m = flashBallPool[i];
    if (!m) {
      m = new THREE.Mesh(flashGeo, flashBallMat);
      m.renderOrder = 3;
      m.visible = false;
      fx.add(m);
      flashBallPool[i] = m;
    }
    return m;
  }

  function getPopBurst(i) {
    let m = popBurstPool[i];
    if (!m) {
      m = new THREE.Mesh(popGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false }));
      m.visible = false;
      fx.add(m);
      popBurstPool[i] = m;
    }
    return m;
  }

  function getFlashLine(i) {
    let l = flashLinePool[i];
    if (!l) {
      const pos = new Float32Array(MAX_FLASH_PTS * 3);
      const attr = new THREE.BufferAttribute(pos, 3);
      attr.setUsage(THREE.DynamicDrawUsage);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", attr);
      geo.setDrawRange(0, 0);
      l = new THREE.Line(geo, flashLineMat);
      l.frustumCulled = false;
      l.visible = false;
      fx.add(l);
      flashLinePool[i] = l;
    }
    return l;
  }

  // Scratch vectors reused every frame.
  const projVec = new THREE.Vector3();
  const labelPoint = new THREE.Vector3();
  const eyeScratch = new THREE.Vector3();
  const dirScratch = new THREE.Vector3();
  const endScratch = new THREE.Vector3();
  const segA = new THREE.Vector3();
  const segB = new THREE.Vector3();
  const segDir = new THREE.Vector3();
  const lastFollowPos = new THREE.Vector3();
  const followDelta = new THREE.Vector3();
  let hasFollowPos = false;

  // Label projection with cached stage size, GPU-composited translate3d, and <0.5px write skipping.
  const labelStates = new WeakMap();
  function getLabelState(el) {
    let st = labelStates.get(el);
    if (!st) {
      const cy = el.classList.contains("place") || el.classList.contains("zone") ? "-50%" : "-100%";
      st = { vis: null, x: NaN, y: NaN, cy };
      labelStates.set(el, st);
    }
    return st;
  }

  function hideLabel(el) {
    const st = getLabelState(el);
    if (st.vis !== false) {
      el.style.display = "none";
      st.vis = false;
    }
  }

  // Test only on-screen nameplates against solid map meshes. Try the last
  // blocker first, and sample both shoulders when the head is behind cover.
  const sight = new THREE.Raycaster(), sightDir = new THREE.Vector3(), hits = [];
  function blocked(a, side) {
    sightDir.subVectors(a.body.position, camera.position);
    sightDir.y += side ? 0.48 : EYE;
    if (side) {
      const x = sightDir.x, z = sightDir.z;
      const offset = side * 0.22 / (Math.hypot(x, z) || 1);
      sightDir.x += z * offset;
      sightDir.z -= x * offset;
    }
    sight.near = camera.near;
    const dist = sightDir.length() - 0.05;
    sight.far = dist;
    sight.set(camera.position, sightDir.normalize());
    // Active smoke spheres occlude non-X-ray nameplates cleanly
    for (let i = 0; i < activeSmokes.length; i++) {
      const sm = activeSmokes[i];
      const ox = sm.x - camera.position.x;
      const oy = sm.y - camera.position.y;
      const oz = sm.z - camera.position.z;
      const proj = ox * sightDir.x + oy * sightDir.y + oz * sightDir.z;
      if (proj < 0 || proj > dist) continue;
      const dx = ox - sightDir.x * proj;
      const dy = oy - sightDir.y * proj;
      const dz = oz - sightDir.z * proj;
      if (dx * dx + dy * dy + dz * dz < sm.r * sm.r) return true;
    }
    hits.length = 0;
    if (a.blocker?.visible && sight.intersectObject(a.blocker, false, hits).length) return true;
    for (const wall of map.walls) {
      if (wall === a.blocker || !wall.visible) continue;
      if (sight.intersectObject(wall, false, hits).length) {
        a.blocker = wall;
        return true;
      }
    }
    return false;
  }

  function occluded(a) {
    const pos = a.body.position;
    const cache = a.sight ??= { eye: new THREE.Vector3(), target: new THREE.Vector3() };
    if (cache.walls === map.walls.length &&
        ((cache.eye.equals(camera.position) && cache.target.equals(pos)) ||
         (playing && T >= cache.t && T - cache.t < 0.1))) return cache.hidden;
    cache.eye.copy(camera.position);
    cache.target.copy(pos);
    cache.t = T;
    cache.walls = map.walls.length;
    cache.hidden = blocked(a, 0) && blocked(a, -1) && blocked(a, 1);
    return cache.hidden;
  }

  const placedNames = [];
  function project(v, el, actor, player = false) {
    projVec.copy(v).project(camera);
    const st = getLabelState(el);
    if (projVec.z > 1 || projVec.z < -1) {
      if (st.vis !== false) { el.style.display = "none"; st.vis = false; }
      return;
    }
    let x = (projVec.x + 1) * 0.5 * stageW;
    let y = (1 - projVec.y) * 0.5 * stageH;
    if (x < -120 || x > stageW + 120 || y < -60 || y > stageH + 60) {
      if (st.vis !== false) { el.style.display = "none"; st.vis = false; }
      return;
    }
    if (actor && occluded(actor)) { hideLabel(el); return; }
    if (st.vis !== true) { el.style.display = ""; st.vis = true; }
    if (player && csgoReplay) {
      if (st.text !== el.textContent) {
        st.text = el.textContent;
        st.width = el.offsetWidth + 2;
        st.height = el.offsetHeight + 2;
      }
      const slot = nameplateSlot(x, y, st.width, st.height, stageW, stageH, placedNames);
      if (!slot) { hideLabel(el); return; }
      placedNames.push(slot);
      el.classList.toggle("shifted", slot.shift > 20);
      if (slot.shift > 20) {
        const down = slot.y > y + st.height;
        el.style.setProperty("--tick-y", down ? "0%" : "100%");
        el.style.setProperty("--tick-angle", Math.atan2(y - slot.y + (down ? st.height : 0), x - slot.x) + "rad");
      }
      x = slot.x;
      y = slot.y;
    }
    if (!(Math.abs(x - st.x) < 0.5 && Math.abs(y - st.y) < 0.5)) {
      st.x = x; st.y = y;
      el.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0) translate(-50%,${st.cy})`;
    }
  }

  const timers = [];
  overlays.push(() => {
    if (!csgoReplay) return;
    let i = 0;
    for (const { g, color } of sourceFx.areas) {
      let el = timers[i++];
      if (!el) {
        el = document.createElement("div");
        el.className = "lb utility-time";
        labels.append(el);
        timers.push(el);
      }
      const text = Math.ceil(g.end - T) + "s";
      if (el.textContent !== text) el.textContent = text;
      el.style.color = color;
      setW(labelPoint, ...g.at);
      labelPoint.y += 0.6;
      project(labelPoint, el);
    }
    for (; i < timers.length; i++) hideLabel(timers[i]);
  });

  const callLabels = [];
  overlays.push(() => {
    if (!R || moment) return;
    placedNames.length = 0;
    const showNames = elNames.checked;
    const checkWalls = !xrayOn && map.walls.length && !$("naming")?.checked;
    let order = actors;
    if (csgoReplay && showNames) {
      const radar = $("obs-radar-wrap").getBoundingClientRect();
      if (radar.width && radar.height) {
        const rect = stage.getBoundingClientRect();
        placedNames.push({ left: radar.left - rect.left, right: radar.right - rect.left,
          top: radar.top - rect.top, bottom: radar.bottom - rect.top });
      }
      if (viewpoint()) placedNames.push({ left: stageW / 2 - 46, right: stageW / 2 + 46,
        top: stageH / 2 - 46, bottom: stageH / 2 + 46 });
      // Reserve projected player bodies so labels do not cover nearby silhouettes.
      const footPoint = new THREE.Vector3();
      for (const [, a] of actors) {
        if (!a.body.visible || a.dead) continue;
        labelPoint.copy(a.body.position);
        labelPoint.y += EYE + 0.06;
        projVec.copy(labelPoint).project(camera);
        if (projVec.z > 1 || projVec.z < -1) continue;
        const hx = (projVec.x + 1) * 0.5 * stageW;
        const hy = (1 - projVec.y) * 0.5 * stageH;
        footPoint.copy(a.body.position);
        footPoint.y += 0.25;
        projVec.copy(footPoint).project(camera);
        if (projVec.z > 1 || projVec.z < -1) continue;
        const fy = (1 - projVec.y) * 0.5 * stageH;
        const bodyH = Math.max(14, Math.min(240, fy - hy));
        const halfW = Math.max(8, Math.min(28, bodyH * 0.22));
        placedNames.push({ left: hx - halfW, right: hx + halfW, top: hy + 2, bottom: hy + bodyH });
      }
      const distance = a => a.body.position.distanceToSquared(camera.position);
      order = [...actors].sort(([, a], [, b]) => a.dead - b.dead || distance(a) - distance(b));
    }
    for (const [id, a] of order) {
      if (showNames && a.body.visible) {
        labelPoint.copy(a.body.position);
        labelPoint.y += EYE + (csgoReplay ? 0.28 : 0.5);
        project(labelPoint, a.label, checkWalls && id !== follow ? a : null, true);
      } else {
        hideLabel(a.label);
      }
    }
    const showCalls = !viewpoint() && elCalls.checked;
    const cs = map.callouts;
    for (let i = 0; i < cs.length; i++) {
      const c = cs[i];
      let el = callLabels[i];
      if (!el) {
        el = callLabels[i] = document.createElement("div");
        el.className = "lb call";
        labels.prepend(el);
      }
      if (el.textContent !== c.name) el.textContent = c.name;
      if (showCalls) project(c.at, el);
      else hideLabel(el);
    }
    for (let i = cs.length; i < callLabels.length; i++) hideLabel(callLabels[i]);
  });

  // Diffed HUD/DOM state so writes only occur when values actually change.
  let lastSeekVal = NaN, lastClockStr = "";
  let lastHudClock = "", lastHudUs = -1, lastHudThem = -1, lastHudFeed = "";
  let lastReticleClass = "", lastMoveText = "", lastMoveClass = "";
  let lastBurstHidden = true, lastBurstText = "", lastBurstClass = "";
  let lastWeaponHidden = true, lastWeaponText = "";
  let lastThreatHidden = true, lastThreatText = "", lastThreatClass = "";
  let lastBlindHidden = true, lastBlindText = "", lastBlindAlpha = -1;
  let lastHorizonHidden = true, lastHorizonClass = "", lastHorizonY = NaN;
  let lastPovTagHidden = true, lastPovTagText = "";
  let lastNoticeHidden = true, lastNoticeText = "";
  let pauseReason = "";
  let lastClipProgHidden = true, lastClipProgVal = -1;
  let lastDeathHidden = true, lastDeathText = "", lastDeathKiller = "";
  let lastVerdictHidden = true, lastVerdictText = "", lastVerdictClass = "";
  let deathPausedKey = "";

  function resetHudDiffs() {
    // Switching POV reuses the DOM. The previous player's overlays can still be visible.
    lastSeekVal = NaN; lastClockStr = "";
    lastHudClock = ""; lastHudUs = -1; lastHudThem = -1; lastHudFeed = elHudFeed.innerHTML;
    lastReticleClass = elReticle.className; lastMoveText = ""; lastMoveClass = "";
    lastBurstHidden = elHudBurst.hidden; lastBurstText = ""; lastBurstClass = "";
    lastWeaponHidden = elHudWeapon.hidden; lastWeaponText = "";
    lastThreatHidden = elHudThreat.hidden; lastThreatText = ""; lastThreatClass = "";
    lastBlindHidden = elHudBlind.hidden; lastBlindText = ""; lastBlindAlpha = -1;
    lastHorizonHidden = elHudHorizon.hidden; lastHorizonClass = ""; lastHorizonY = NaN;
    lastPovTagHidden = elHudPovTag.hidden; lastPovTagText = "";
    lastNoticeHidden = elHudNotice.hidden; lastNoticeText = "";
    lastClipProgHidden = elClipProgress.hidden; lastClipProgVal = -1;
    lastDeathHidden = elHudDeath.hidden; lastDeathText = ""; lastDeathKiller = "";
    lastVerdictHidden = elHudSprayVerdict.hidden; lastVerdictText = ""; lastVerdictClass = "";
    deathPausedKey = "";
  }

  function exitEventFor(p, fromT = -Infinity) {
    if (!p || !R) return null;
    const fall = fallsByPlayer.get(p);
    const validFall = fall && fall.t >= fromT - 0.5 ? fall : null;
    const deaths = deathsByPlayer.get(p) || [];
    let validDeath = null;
    for (let i = 0; i < deaths.length; i++) {
      if (deaths[i].t >= fromT - 0.5) { validDeath = deaths[i]; break; }
    }
    if (validFall && (!validDeath || validFall.t <= validDeath.t + 1.5)) {
      return { kind: "fall", t: validFall.t, label: "Fell off map" };
    }
    if (validDeath) {
      const k = validDeath.kill.killer;
      const lbl = k && k !== p ? `Eliminated by ${name(k)}` : "Eliminated";
      return { kind: "death", t: validDeath.t, killer: k, label: lbl };
    }
    return null;
  }

  function setPauseReason(text) {
    const next = !reference && text ? String(text) : "";
    if (next === pauseReason) return;
    pauseReason = next;
    if (elPausePill) {
      elPausePill.hidden = !next;
      elPausePill.textContent = next;
    }
  }

  function setHudNotice(text) {
    const show = !!text && !reference;
    if (show !== !lastNoticeHidden) {
      elHudNotice.hidden = !show;
      lastNoticeHidden = !show;
    }
    if (show && text !== lastNoticeText) {
      elHudNotice.textContent = text;
      lastNoticeText = text;
    }
  }

  function lastShotAt(shots, t) {
    if (!shots.length || t < shots[0].t) return null;
    let lo = 0, hi = shots.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (shots[mid].t <= t) lo = mid;
      else hi = mid - 1;
    }
    return shots[lo];
  }

  // ?fps=1 shows frames per second and the slowest frame of the last second, to read on the device itself.
  const fps = qs.get("fps") === "1" ? stage.appendChild(Object.assign(document.createElement("div"), { id: "fps" })) : null;
  let fpsFrom = performance.now(), fpsCount = 0, fpsWorst = 0, fpsLast = fpsFrom;
  let last = performance.now();
  let emaFrameMs = 16, slowDprSec = 0, fastDprSec = 0;

  // Scratch maps reused each frame for active blinds.
  const blind = new Map();
  const blindSec = new Map();

  let flashVisual;
  const gameFlights=new WeakMap();
  function gameFlight(f,kind) {
    if (!gameFlights.has(f)) gameFlights.set(f,visualFlight(f,kind));
    return gameFlights.get(f);
  }
  function positionFlashes(trial) {
    flashVisual?.hide();
    const selected=study?.gameFlash;
    // Flashes: pooled balls, pop bursts, and trajectory lines (zero per-frame allocations).
    let ballIdx = 0, popIdx = 0, lineIdx = 0;
    for (let i = 0; i < indexedFlashes.length; i++) {
      const entry = indexedFlashes[i];
      const { f, pts, padded, end } = trial && entry.f===trial.source ? trial : entry;
      if (T < f.t || T > end[0] + 0.5) continue;
      if (selected===entry.f && flashVisual) {
        // The illustrated hand carries the flash past the eye until the first stable sample.
        if (study.casting(T) && T-f.t<.1) continue;
        flashVisual.update(gameFlight(f,trial?.f===f ? study.trialKind : entry.f.kind),T,camera,stageW);
        continue;
      }
      if (T <= end[0]) {
        // Count flown points without allocating a filtered array.
        let count = 0;
        for (let j = 0; j < pts.length && count < MAX_FLASH_PTS; j++) {
          if (pts[j][0] <= T) count++;
          else break;
        }
        if (count > 1) {
          const line = getFlashLine(lineIdx++);
          const posArr = line.geometry.attributes.position.array;
          for (let j = 0; j < count; j++) {
            const pt = pts[j];
            const k = j * 3;
            posArr[k] = pt[1] * invU;
            posArr[k + 1] = pt[3] * invU;
            posArr[k + 2] = pt[2] * invU;
          }
          line.geometry.setDrawRange(0, count);
          line.geometry.attributes.position.needsUpdate = true;
          line.visible = true;
        }
        const s = sampleInto(padded, T, scratchFlashSample) || (count > 0 ? padded[count - 1] : padded[0]);
        const ball = getFlashBall(ballIdx++);
        setW(ball.position, s[1], s[2], s[3]);
        ball.visible = true;
      } else if (f.pop) {
        const k = (T - end[0]) / 0.5;
        const burst = getPopBurst(popIdx++);
        setW(burst.position, end[1], end[2], end[3]);
        burst.scale.setScalar(0.5 + 3 * k);
        burst.material.opacity = 0.7 * (1 - k);
        burst.visible = true;
      }
    }
    for (let i = ballIdx; i < flashBallPool.length; i++) flashBallPool[i].visible = false;
    for (let i = popIdx; i < popBurstPool.length; i++) popBurstPool[i].visible = false;
    for (let i = lineIdx; i < flashLinePool.length; i++) flashLinePool[i].visible = false;

  }

  // Both panels use this renderer and round clock. Capture the trial first,
  // restoring the recorded flight and view before the normal presentation.
  const trialPosition=new THREE.Vector3(), trialRotation=new THREE.Quaternion();
  function drawTrial(trial) {
    trialPosition.copy(camera.position);
    trialRotation.copy(camera.quaternion);
    try {
      const pose=trial.pose(T);
      if (pose) {
        setW(camera.position,pose[1],pose[2],pose[3]+76);
        camera.lookAt(endScratch.copy(camera.position).add(setDir(dirScratch,pose[4],pose[5])));
      }
      positionFlashes(trial);
      draw();
      const sample = !playing && sampleInto(trial.padded, T, scratchFlashSample);
      const marker = sample && setW(projVec, sample[1], sample[2], sample[3]).project(camera);
      trial.capture(renderer.domElement,T,marker);
    } finally {
      camera.position.copy(trialPosition);
      camera.quaternion.copy(trialRotation);
      camera.updateMatrixWorld();
      positionFlashes();
    }
  }

  function frame(now) {
    if (disposed) return;
    animId = requestAnimationFrame(frame);
    const frameMs = now - fpsLast;
    fpsLast = now;
    if (fps) {
      fpsCount++; fpsWorst = Math.max(fpsWorst, frameMs);
      if (now - fpsFrom >= 1000) {
        fps.textContent = Math.round(fpsCount * 1000 / (now - fpsFrom)) + " fps · slowest " + Math.round(fpsWorst) + " ms";
        fpsFrom = now; fpsCount = 0; fpsWorst = 0;
      }
    }

    // Lightweight adaptive DPR scaling during active playback (with hysteresis, never in reference mode).
    if (!reference) {
      const maxDpr = baseDpr();
      if (playing && maxDpr > 1.01) {
        if (frameMs > 0 && frameMs < 200) {
          emaFrameMs = emaFrameMs * 0.9 + frameMs * 0.1;
          if (emaFrameMs > 22) {
            slowDprSec += frameMs * 0.001;
            fastDprSec = 0;
            if (slowDprSec >= 0.8 && adaptiveDpr > 1.0) {
              adaptiveDpr = Math.max(1.0, Math.round((adaptiveDpr - 0.25) * 100) / 100);
              applyDpr(adaptiveDpr);
              slowDprSec = 0;
              emaFrameMs = 16;
            }
          } else if (emaFrameMs < 13 && adaptiveDpr < maxDpr) {
            fastDprSec += frameMs * 0.001;
            slowDprSec = 0;
            if (fastDprSec >= 3.0) {
              adaptiveDpr = Math.min(maxDpr, Math.round((adaptiveDpr + 0.25) * 100) / 100);
              applyDpr(adaptiveDpr);
              fastDprSec = 0;
            }
          } else {
            slowDprSec = Math.max(0, slowDprSec - frameMs * 0.0005);
            fastDprSec = 0;
          }
        }
      } else if (!playing && currentDpr !== maxDpr) {
        applyDpr(maxDpr);
      }
    }

    const elapsed = (now - last) / 1000;
    const dt = Math.min(elapsed, 0.1);
    last = now;
    const flashAnimActive = flashLab?.tick(dt);
    const inActionSlow = !!(moment && playing && Math.abs(T - moment.t) <= 0.75);
    if (playing) {
      if (inActionSlow) setPauseReason("0.35× slow-mo · watching the key moment");
      else if (pauseReason) setPauseReason("");
    }
    const playRate = moment
      ? (inActionSlow ? 0.35 : (eyes && elSlow.checked ? 0.5 : 1))
      : study?.slow(T) ? speed * .5 : speed;
    if (moment && playing && T + dt * playRate >= clipEnd) {
      if (loopClip) {
        startClipPlayback();
      } else if (reelOn && index + 1 < moments.length) {
        playing = false;
        seek(moment.t);
        elClip.textContent = "Replay slow";
        showCoachCard();
        setPauseReason(`Next clip (${index + 2}/${moments.length}) · Space to pause`);
        clearReelHold();
        const holdSeq = openSeq;
        reelHoldTimer = setTimeout(() => {
          reelHoldTimer = null;
          if (!reelOn || !moment || holdSeq !== openSeq) return;
          if (index + 1 < moments.length) openMoment(index + 1, { autoPlay: true }).catch(showError);
        }, 1400);
      } else {
        playing = false;
        seek(moment.t);
        elClip.textContent = "Replay slow";
        if (reelOn) {
          reelOn = false;
          syncReelButtons();
        }
        setPauseReason("");
        showCoachCard();
      }
    }
    if (R && playing) {
      T += dt * playRate;
      if (study && T >= study.end) {
        if (study.loop) seek(study.begin);
        else { T = study.end; playing = false; }
      }
      if (guide && T >= guide.stop) {
        T = guide.stop;
        playing = false;
        guide.arrive();
      }
      if (quizOn && !quizRevealed) {
        if (quizStopAt != null && T >= quizStopAt) {
          T = quizStopAt;
          quizStopAt = null;
          playing = false;
          setPlayButton(false);
          elClip.textContent = "Play 5 seconds";
          revealQuiz();
        } else {
          const qt = quizTarget();
          if (qt && qt.key !== quizPausedFor && T >= qt.t - 2.0 && T < qt.t) {
            T = Math.max(R.start, qt.t - 2.0);
            playing = false;
            setPlayButton(false);
            elClip.textContent = "Play 5 seconds";
            armQuiz(false);
          }
        }
      }
      if (embed && embedEnd != null && T >= embedEnd) {
        T = embedEnd; playing = false; setPlayButton(false);
        emitEmbedState(true);
      } else if (T >= R.end) {
        if (loopRound && !moment && !embed) {
          T = R.start;
          frozenFrame = "";
        } else {
          T = R.end; playing = false; setPlayButton(false);
          setPauseReason("Round ended · Space to replay");
          emitEmbedState(true);
        }
      } else if (embed && window.parent !== window && now - lastEmbedTimeMs >= 45) {
        lastEmbedTimeMs = now;
        window.parent.postMessage({ type: "biden:time", t: T, playing: true }, "*");
      }
    }
    // Subtle clip progress bar while a 5-second clip plays.
    const showProg = !!(moment && playing && clipEnd > clipStart);
    if (showProg !== !lastClipProgHidden) {
      elClipProgress.hidden = !showProg;
      lastClipProgHidden = !showProg;
    }
    if (showProg) {
      const frac = Math.max(0, Math.min(1, (T - clipStart) / Math.max(0.1, clipEnd - clipStart)));
      if (Math.abs(frac - lastClipProgVal) >= 0.004) {
        elClipProgressBar.style.transform = `scaleX(${frac.toFixed(3)})`;
        lastClipProgVal = frac;
      }
    }
    if (!R) {
      controls.update();
      if (sandbox && !flashAnimActive && frozenFrame === "sandbox") return;
      draw();
      frozenFrame = sandbox && !flashAnimActive ? "sandbox" : "";
      return;
    }
    const idle = !playing && !flashInspectMode && !flashAnimActive && !guide && !$("naming")?.checked;
    const key = idle ? `${index}/${T.toFixed(3)}/${eyes}/${pov}/${customPov || ""}/${xrayOn}/${pipOn}/${elNames.checked}/${elCalls.checked}/${observerHud.radarOn}/${observerHud.intelOn}/${window.kayo3d.fullView || 0}` : "";
    if (key && key === frozenFrame) return;
    frozenFrame = key;

    // Diffed seek ribbon, playhead, clock and event feed updates.
    if (!playing || Math.abs(T - lastSeekVal) >= 0.05 || Number.isNaN(lastSeekVal)) {
      elSeek.value = T;
      const span = Math.max(0.01, (R.end ?? 1) - (R.start ?? 0));
      const pct = Math.max(0, Math.min(100, ((T - (R.start ?? 0)) / span) * 100));
      const pctStr = `${pct.toFixed(2)}%`;
      elSeek.style.setProperty("--seek-pct", pctStr);
      if (elSeekFill) elSeekFill.style.width = pctStr;
      if (elSeekPlayhead) elSeekPlayhead.style.left = pctStr;
      lastSeekVal = T;
    }
    const clockStr = `${(!playing || scrubbing) ? clockPrecise(T) : clock(T)} / ${clock(R.end ?? 0)}`;
    if (clockStr !== lastClockStr) {
      elClock.textContent = clockStr;
      lastClockStr = clockStr;
    }
    for (let i = 0; i < feedRows.length; i++) {
      const row = feedRows[i];
      const isPast = row.t > T;
      if (isPast !== row.past) {
        row.past = isPast;
        row.el.classList.toggle("past", isPast);
      }
    }

    blind.clear();
    blindSec.clear();
    const practice = study?.practice;
    for (let i = 0; i < R.flashes.length; i++) {
      const f = practice && practice.source===R.flashes[i] ? practice.f : R.flashes[i];
      for (let j = 0; j < (f.hits?.length ?? 0); j++) {
        const h = f.hits[j];
        const t0 = h.t;
        if (t0 == null) continue;
        if (T >= t0 && T < t0 + h.seconds) {
          const rem = t0 + h.seconds - T;
          const frac = rem / h.seconds;
          if (frac > (blind.get(h.player) || 0)) blind.set(h.player, frac);
          if (rem > (blindSec.get(h.player) || 0)) blindSec.set(h.player, rem);
        }
      }
    }

    for (const b of sourceBlinds) {
      const remaining = b.t + b.seconds - T;
      if (T >= b.t && remaining > (blindSec.get(b.victim) || 0)) {
        blindSec.set(b.victim, remaining);
        blind.set(b.victim, Math.min(1, remaining / Math.min(1.5, b.seconds)));
      }
    }
    const bomb = game.source ? bombAt(R, T) : null;
    const vp = viewpoint();
    sourceFx?.update(R, T, bomb, csgoReplay && !vp ? TEAM_COLOR : null);
    const frozenPositions = (!game.source && !playing && moment && Math.abs(T - moment.t) < 0.02) ? moment.positions : null;
    let aliveUs = 0, aliveThem = 0;
    let radarIdx = 0, vpState = null;
    if (overview) cut.n.value = 0;

    // Pre-scan most recent shot per actor within [T - 0.15, T] for responsive 3rd-person recoil kick
    lastShotByActor.clear();
    const shotsAll = R.shots || [];
    for (let i = 0; i < shotsAll.length; i++) {
      const sh = shotsAll[i];
      if (!game.source && !sh[10]) continue;
      const st = sh[0];
      if (st > T) continue;
      if (T - st <= 0.15) {
        const prevT = lastShotByActor.get(sh[1]);
        if (prevT === undefined || st > prevT) lastShotByActor.set(sh[1], st);
      }
    }

    let stepRingIdx = 0;
    for (const [p, a] of actors) {
      const rows = R.tracks[p];
      const death = deathAt(p, T);
      const fall = fallsByPlayer.get(p);
      const isFallen = !!fall && T >= fall.t + 0.35;
      const state = R.states?.[p] ? stateAt(R.states[p], T) : null;
      if (p === vp) vpState = state;
      const isDead = game.source ? (!!death || state?.hp === 0) : (!!death || isFallen);
      if (game.source || state?.weapon) {
        a.setWeapon(state?.weapon || a.defaultWeapon);
      } else if (!isDead) {
        const actorLast = lastShotByActor.get(p);
        const actorAge = actorLast !== undefined ? T - actorLast : Infinity;
        const knifeOut = isKnifeRunSpeed(rows, T, R.players[p]?.agent, actorAge, unitsPerMetre);
        a.setWeapon(knifeOut ? "knife" : a.defaultWeapon);
      }
      if (!isDead) {
        if (a.team === myTeam) aliveUs++;
        else aliveThem++;
      }
      // Source tracks stop on the sample just before death or the round boundary.
      const tail = game.source && rows.at(-1);
      const s = poseInto(p, T, !!death, frozenPositions, scratchPose) || death?.pose ||
        (tail && T > tail[0] && T - tail[0] <= 0.25 ? tail : null);
      const label = (isDead ? "× " : "") + a.baseLabel;
      if (a.label.textContent !== label) a.label.textContent = label;
      const visible = !!s;
      a.hasPose = visible;
      a.dead = isDead;
      a.body.visible = visible;
      if (a.ring) {
        a.ring.visible = !vp && !isDead;
        a.ring.position.y = -BODY + 0.045 + (s?.[6] || 0) * 18 * 0.0254;
      }
      a.look.visible = visible && !moment && !vp && !isDead;
      a.setXray?.(xrayOn && !reference && !isDead);
      if (study?.coverage) a.body.visible = visible && p === vp;
      else if (p === vp) a.body.visible = false;  // you don't see your own body

      let rEntry = radarPlayersScratch[radarIdx];
      if (!rEntry) {
        rEntry = { id: "", pos: [0, 0], yaw: 0, dead: false, me: false, ours: false };
        radarPlayersScratch[radarIdx] = rEntry;
      }
      rEntry.id = p;
      rEntry.state = state;
      rEntry.feet = s ? s[3] - BODY + crouchDrop(s[6]) : undefined;
      rEntry.dead = isDead;
      rEntry.me = p === meP;
      rEntry.ours = a.team === myTeam;
      if (s) {
        rEntry.pos[0] = s[1];
        rEntry.pos[1] = s[2];
        rEntry.yaw = s[4];
      } else {
        rEntry.pos[0] = NaN;
        rEntry.pos[1] = NaN;
      }
      radarIdx++;

      if (!s) continue;

      eyeInto(s, eyeScratch);
      a.body.position.set(eyeScratch.x, eyeScratch.y - EYE, eyeScratch.z);
      if (a.look.visible) {
        setDir(dirScratch, s[4], s[5]);
        endScratch.copy(eyeScratch).addScaledVector(dirScratch, 4);
        const posAttr = a.look.geometry.attributes.position;
        posAttr.setXYZ(0, eyeScratch.x, eyeScratch.y, eyeScratch.z);
        posAttr.setXYZ(1, endScratch.x, endScratch.y, endScratch.z);
        posAttr.needsUpdate = true;
      }
      const prev = !isDead && sampleInto(rows, T - 0.1, scratchPrev);
      const moveSpeed = prev ? Math.hypot(s[1] - prev[1], s[2] - prev[2]) / (0.1 * unitsPerMetre) : 0;
      const actorLastShot = lastShotByActor.get(p);
      const actorShotAge = actorLastShot !== undefined ? T - actorLastShot : Infinity;
      const actorAbilityAnim = !csgoReplay && !isDead ? activeAbilityAnim(p, T, actorShotAge, scratchActorAnim) : null;
      a.pose(s[4], s[5], moveSpeed, T, s[6] || 0, death ? Math.min(1, (T - death.t) / 0.38) : 0, study?.gameFlash ? 0 : blind.get(p) || 0, a.phaseAt, actorShotAge, actorAbilityAnim);
      // Subtle 3D floor footstep ripples for running actors in observer / 3rd-person view
      if (!vp && !reference && !isDead && moveSpeed > 4.2 && stepRingIdx < 12) {
        const stepPhase = ((T + (p.charCodeAt(0) % 7) * 0.13) % 0.44) / 0.44;
        const sr = getStepRingMesh(stepRingIdx++);
        sr.position.set(a.body.position.x, a.body.position.y - BODY + 0.04, a.body.position.z);
        sr.scale.setScalar(0.35 + stepPhase * 1.45);
        sr.material.color.setHex(a.team === myTeam ? 0x8be4d8 : 0xff9a8b);
        sr.material.opacity = 0.34 * (1 - stepPhase);
        sr.visible = true;
      }
      if (overview && !isDead && cut.n.value < CUT) {
        cut.at.value[cut.n.value++].copy(a.body.position).y += HEADROOM;
      }
      if (p === follow && !overview) {
        if (hasFollowPos) {
          followDelta.subVectors(eyeScratch, lastFollowPos);
          controls.target.add(followDelta);
          camera.position.add(followDelta);
        }
        lastFollowPos.copy(eyeScratch);
        hasFollowPos = true;
      }
    }
    // A corridor can be a storey above the closest living player. Keep its
    // floor beneath active utility without uncovering the roof above it.
    if (overview) {
      for (const { g } of sourceFx.areas) {
        if (cut.n.value >= CUT) break;
        const [x, y, z] = g.at;
        setW(cut.at.value[cut.n.value++], x, y, z + 0.4);
      }
    }
    radarPlayersScratch.length = radarIdx;
    if (!follow || !actors.get(follow)?.body.visible) hasFollowPos = false;

    for (let i = stepRingIdx; i < stepRingPool.length; i++) stepRingPool[i].visible = false;

    // Shots: pre-allocated tracer buffer + 3rd-person muzzle flashes + bullet impact sparks (zero per-frame allocs).
    const pausedShots = vp && !playing && !guided && !diagram.hidden ? (moment ? stillBurst() : burstNear(T)) : null;
    let segCount = 0;
    let mfIdx = 0;
    let impIdx = 0;
    const shots = R.shots;
    const tMin = T - 0.18;
    for (let i = 0; i < shots.length; i++) {
      const sh = shots[i];
      if (!game.source && !sh[10]) continue;
      const st = sh[0];
      if (st > T || st < tMin) continue;
      const age = T - st;
      if (csgoReplay && sh[1] === vp && pausedShots?.length) continue;
      setW(segA, sh[2], sh[3], sh[4]);
      setDir(segDir, sh[5], sh[6]);
      if (csgoReplay && sh[1] === vp) segA.addScaledVector(segDir, 1.2);

      // 3rd-person muzzle flash burst at weapon barrel offset (0.055 s)
      if (!reference && sh[1] !== vp && age <= 0.055 && mfIdx < 16) {
        const mf = getWorldMuzzleSprite(mfIdx++);
        mf.position.copy(segA).addScaledVector(segDir, 0.62);
        mf.position.y -= 0.14;
        const frac = 1 - age / 0.055;
        mf.scale.setScalar(0.32 + 0.36 * frac);
        mf.material.opacity = 0.92 * frac;
        mf.visible = true;
      }

      const impacts = sh[12];
      if (impacts?.length) {
        for (const impact of impacts) {
          setW(segB, ...impact.at);
          if (age <= 0.15 && segCount < MAX_TRACERS) {
            tracerAttr.setXYZ(segCount * 2, segA.x, segA.y, segA.z);
            tracerAttr.setXYZ(segCount * 2 + 1, segB.x, segB.y, segB.z);
            segCount++;
          }
          if (!reference && impIdx < 24) {
            const sp = getImpactSpark(impIdx++);
            const frac = age / 0.18;
            const isHead = String(impact.part || "").toLowerCase() === "head";
            sp.grp.position.copy(segB);
            sp.sprite.scale.setScalar((isHead ? 0.44 : 0.28) * (1 - frac * 0.5));
            sp.sprite.material.color.setHex(isHead ? 0xfff094 : 0xffb85c);
            sp.sprite.material.opacity = (isHead ? 0.96 : 0.78) * (1 - frac);
            sp.ring.scale.setScalar((isHead ? 0.14 : 0.08) + frac * (isHead ? 0.48 : 0.28));
            sp.ring.material.color.setHex(isHead ? 0xff6e5e : 0xffd27a);
            sp.ring.material.opacity = 0.82 * (1 - frac);
            sp.ring.lookAt(camera.position);
            sp.grp.visible = true;
          }
        }
      } else if (age <= 0.15 && segCount < MAX_TRACERS) {
        segB.copy(segA).addScaledVector(segDir, 30);
        tracerAttr.setXYZ(segCount * 2, segA.x, segA.y, segA.z);
        tracerAttr.setXYZ(segCount * 2 + 1, segB.x, segB.y, segB.z);
        segCount++;
      }
    }
    for (let i = mfIdx; i < worldMuzzlePool.length; i++) worldMuzzlePool[i].visible = false;
    for (let i = impIdx; i < impactSparkPool.length; i++) impactSparkPool[i].grp.visible = false;
    if (segCount > 0 || prevTracerCount > 0) {
      tracerGeo.setDrawRange(0, segCount * 2);
      tracerAttr.needsUpdate = true;
      prevTracerCount = segCount;
    }

    positionFlashes(practice);

    // Tactical utility in 3D (smokes, solid gapless Sage/Vyse crystalline walls + shatter shards, mollies, KAY/O knife pulse).
    let smIdx = 0, wlIdx = 0, shIdx = 0, mlIdx = 0, knIdx = 0, wpIdx = 0, waIdx = 0;
    activeSmokes.length = 0;
    let smokeOverlayDepth = 0, smokeOverlayCol = 0x5c6678;
    const utilList = R.utility || [];
    for (let i = 0; i < utilList.length; i++) {
      const u = utilList[i];
      const shatterEnd = u.kind === "wall" && u.broken_at != null ? u.broken_at + 0.50 : u.end;
      if (T < u.t || T > Math.min(u.end, shatterEnd) || !Array.isArray(u.at)) continue;
      const rem = Math.max(0, u.end - T);
      const fade = rem < 1.0 ? Math.max(0.15, rem) : 1.0;
      const rM = Math.max(0.5, u.radius ? u.radius * invU : 4.2);
      const uz = u.z ?? u.at[2] ?? 0;
      if (u.kind === "smoke") {
        const sm = getSmokeMesh(smIdx++);
        setW(sm.grp.position, u.at[0], u.at[1], uz);
        sm.dome.scale.setScalar(rM);
        sm.core.scale.setScalar(rM * 0.78);
        sm.rim.scale.setScalar(rM);
        sm.rim.position.y = -Math.min(1.4, rM * 0.35);
        const col = u.agent === "Clove" ? 0xa65c96
          : u.agent === "Omen" ? 0x6856a4
            : u.agent === "Astra" ? 0x7d54c4
              : u.agent === "Viper" ? 0x3ba870
                : u.agent === "Harbor" ? 0x469bb8
                  : 0x7c8a9e;
        sm.dome.material.color.setHex(col);
        sm.core.material.color.setHex(col).multiplyScalar(0.55);
        const camDist = camera.position.distanceTo(sm.grp.position);
        const camInside = camDist < rM + 0.6;
        if (camDist < rM - 0.1) {
          const depth = Math.min(1, (rM - camDist) / Math.max(0.8, rM * 0.45)) * fade;
          if (depth > smokeOverlayDepth) {
            smokeOverlayDepth = depth;
            smokeOverlayCol = col;
          }
        }
        activeSmokes.push({ x: sm.grp.position.x, y: sm.grp.position.y, z: sm.grp.position.z, r: rM * 0.92 });
        const baseOpacity = camInside ? 0.24 : xrayOn ? 0.56 : 0.88;
        sm.dome.material.opacity = baseOpacity * fade;
        sm.core.material.opacity = (camInside ? 0.12 : xrayOn ? 0.38 : 0.72) * fade;
        sm.rim.material.opacity = 0.82 * fade;
        sm.grp.visible = true;
      } else if (u.kind === "wall") {
        const isVyse = u.agent === "Vyse";
        const isBreaking = u.broken_at != null && T >= u.broken_at;
        const shatterAge = isBreaking ? Math.max(0, T - u.broken_at) : 0;
        const shatterFrac = isBreaking ? Math.min(1, shatterAge / 0.50) : 0;
        const wallRotY = -((u.yaw || 0) * Math.PI) / 180;
        // Solid block remains visible until shatter collapses it quickly (0..0.22 s); shards burst outward over 0..0.50 s.
        if (!isBreaking || shatterFrac < 0.48) {
          const wm = getWallMesh(wlIdx++);
          const collapse = isBreaking ? Math.max(0.05, 1 - (shatterFrac / 0.48) * 0.95) : 1.0;
          const riseRaw = Math.min(1, Math.max(0.08, (T - u.t) / 0.42));
          const rise = isBreaking ? collapse : 1 - (1 - riseRaw) * (1 - riseRaw);
          setW(wm.grp.position, u.at[0], u.at[1], uz);
          // Sage real segments sit 2.60 m center-to-center: 2.66 m span eliminates hairline gaps completely.
          const spanW = isVyse ? Math.max(5.4, rM * 1.75) : Math.max(2.66, rM);
          const thickW = isVyse ? 0.38 : 1.02;
          wm.grp.scale.set(thickW, rise * (isVyse ? 1.03 : 1.0), spanW);
          wm.grp.rotation.set(0, wallRotY, 0);

          const age = Math.max(0, T - u.t);
          const fortifying = !isVyse && !isBreaking && age < 3.3;
          const fortPulse = fortifying ? 0.5 + 0.5 * Math.sin(age * 9.5) : 0;
          wm.mat.color.setHex(isBreaking ? 0xd9fbff : isVyse ? 0x42226e : fortifying ? 0x9cf4fa : 0x7be2ec);
          wm.mat.emissive.setHex(isBreaking ? 0x62d9e8 : isVyse ? 0x5c2496 : fortifying ? 0x267584 : 0x15434f);
          wm.mat.emissiveIntensity = isBreaking ? 0.95 : fortifying ? 0.55 + 0.25 * fortPulse : 0.38;
          wm.baseMat.color.setHex(isVyse ? 0x23103c : 0x2a6575);
          wm.capMat.color.setHex(isVyse ? 0xd896ff : fortifying ? 0xe4feff : 0xbcf6fc);
          wm.capMat.emissive.setHex(isVyse ? 0x8b35d1 : 0x257584);
          wm.shellMat.color.setHex(isBreaking ? 0xffffff : isVyse ? 0xd98cff : 0xaef6fc);
          wm.shellMat.opacity = isBreaking ? 0.55 * collapse : fortifying ? 0.24 + 0.14 * fortPulse : 0.11 * fade;
          wm.edges.material.color.setHex(isVyse ? 0xc084fc : fortifying ? 0xc8fbff : 0x1d5f6f);

          // Keep core depthWrite=true whenever solid or fortifying so overlapping Sage blocks never Z-sort inside-out!
          const wallAlpha = isBreaking ? Math.max(0.08, collapse) : fade;
          const fading = wallAlpha < 0.98;
          if (wm.mat.transparent !== fading) {
            wm.mat.transparent = fading;
            wm.mat.depthWrite = !fading;
            wm.mat.needsUpdate = true;
          }
          wm.mat.opacity = fading ? wallAlpha : 1.0;
          wm.edges.material.opacity = 0.88 * wallAlpha;
          wm.grp.visible = true;
        }
        if (isBreaking && !reference && shIdx < 12) {
          const sc = getWallShardCluster(shIdx++);
          setW(sc.grp.position, u.at[0], u.at[1], uz);
          sc.grp.rotation.set(0, wallRotY, 0);
          sc.mat.color.setHex(isVyse ? 0xd896ff : 0xc6fbff);
          sc.mat.emissive.setHex(isVyse ? 0x7e22ce : 0x32b7cc);
          sc.mat.opacity = Math.max(0, 1 - shatterFrac * 1.05);
          for (let s = 0; s < sc.shards.length; s++) {
            const v = SHARD_VECS[s];
            const sh = sc.shards[s];
            const sy = Math.max(0.15, 0.75 + (s % 3) * 0.85 + v[1] * shatterAge - 4.9 * shatterAge * shatterAge);
            sh.position.set(v[0] * shatterAge * 1.45, sy, v[2] * (1 + shatterAge * 1.2));
            sh.rotation.set(shatterAge * (4.5 + s), shatterAge * (3.2 + s * 0.7), shatterAge * 2.8);
          }
          sc.grp.visible = true;
        }
      } else if (u.kind === "molly" || u.kind === "slow") {
        const mm = getMollyMesh(mlIdx++);
        const isSlow = u.kind === "slow" || u.agent === "Sage";
        const isToxic = u.agent === "Viper";
        const isShadow = u.agent === "Fade" || u.agent === "Astra";
        const col = isSlow ? 0x7be6f0 : isToxic ? 0x45d88a : isShadow ? 0x9b7cff : 0xff7b36;
        const flicker = isSlow ? 1.0 : (0.88 + 0.12 * Math.sin(T * 12 + i * 1.7));
        setW(mm.grp.position, u.at[0], u.at[1], uz + 0.10 * unitsPerMetre);
        mm.grp.scale.setScalar(rM);
        mm.core.material.color.setHex(col);
        mm.ring.material.color.setHex(col);
        mm.core.material.opacity = (isSlow ? 0.30 : 0.36) * fade * flicker;
        mm.ring.material.opacity = 0.78 * fade * flicker;
        mm.grp.visible = true;
      } else if (u.kind === "knife") {
        const km = getKnifeMesh(knIdx++);
        const frac = Math.min(1, Math.max(0.08, (T - u.t) / Math.max(0.4, u.end - u.t)));
        setW(km.grp.position, u.at[0], u.at[1], uz);
        km.pulse.scale.setScalar(rM * frac);
        km.pulse.material.opacity = 0.18 * (1 - frac * 0.75);
        km.ring.scale.setScalar(rM * frac);
        km.ring.material.opacity = 0.72 * (1 - frac * 0.7);
        km.grp.visible = true;
      }
    }
    for (let i = smIdx; i < smokePool.length; i++) smokePool[i].grp.visible = false;
    for (let i = wlIdx; i < wallPool.length; i++) wallPool[i].grp.visible = false;
    for (let i = shIdx; i < wallShardPool.length; i++) wallShardPool[i].grp.visible = false;
    for (let i = mlIdx; i < mollyPool.length; i++) mollyPool[i].grp.visible = false;
    for (let i = knIdx; i < knifePool.length; i++) knifePool[i].grp.visible = false;

    // First-person smoke-interior fog overlay when viewed camera is inside a smoke sphere
    if (elHudSmoke) {
      const showSmokeFog = !reference && !!vp && smokeOverlayDepth > 0.02;
      if (showSmokeFog !== !lastSmokeHidden) {
        elHudSmoke.hidden = !showSmokeFog;
        lastSmokeHidden = !showSmokeFog;
      }
      if (showSmokeFog) {
        const rr = (smokeOverlayCol >> 16) & 255;
        const gg = (smokeOverlayCol >> 8) & 255;
        const bb = smokeOverlayCol & 255;
        const aMax = xrayOn ? 0.52 : 0.86;
        const a = (smokeOverlayDepth * aMax).toFixed(2);
        const edgeA = Math.min(0.95, smokeOverlayDepth * aMax + 0.14).toFixed(2);
        const bg = `radial-gradient(circle at 50% 50%, rgba(${rr},${gg},${bb},${a}) 0%, rgba(${Math.round(rr * 0.45)},${Math.round(gg * 0.45)},${Math.round(bb * 0.45)},${edgeA}) 100%)`;
        if (bg !== lastSmokeBg) {
          elHudSmoke.style.background = bg;
          lastSmokeBg = bg;
        }
      }
    }

    // 3D Planted Spike + pulsing countdown beacon (VALORANT rounds)
    let plantedSpike = null, spikeDefused = false;
    for (let i = 0; i < (R.spike || []).length; i++) {
      const sp = R.spike[i];
      if (!sp || sp.t > T) continue;
      if (sp.kind === "plant" && Array.isArray(sp.at)) plantedSpike = sp;
      else if (sp.kind === "defuse") spikeDefused = true;
    }
    if (plantedSpike && !reference) {
      const plantAge = Math.max(0, T - plantedSpike.t);
      const sz = plantedSpike.z ?? (plantedSpike.at[2] ?? 0);
      setW(spikeGroup.position, plantedSpike.at[0], plantedSpike.at[1], sz);
      spikeCore.rotation.y = T * (spikeDefused ? 0.8 : 2.6);
      if (spikeDefused) {
        spikeCoreMat.color.setHex(0x6cf5e8);
        spikeCoreMat.emissive.setHex(0x28c7b8);
        spikeBeaconMat.color.setHex(0x6cf5e8);
        spikeBeacon.scale.setScalar(0.65);
        spikeBeaconMat.opacity = 0.45;
      } else {
        const rate = plantAge > 35 ? 6.0 : plantAge > 20 ? 3.2 : 1.6;
        const pulse = (T * rate) % 1;
        spikeCoreMat.color.setHex(0xffd268);
        spikeCoreMat.emissive.setHex(plantAge > 35 ? 0xff2e2e : 0xff6b35);
        spikeBeaconMat.color.setHex(plantAge > 35 ? 0xff4040 : 0xff8c42);
        spikeBeacon.scale.setScalar(0.35 + pulse * 1.9);
        spikeBeaconMat.opacity = 0.78 * (1 - pulse);
      }
      spikeGroup.visible = true;
    } else {
      spikeGroup.visible = false;
    }

    // 3D Ability throw/cast rings (flash casts, smoke/molly/wall spawns) — 0.55 s expanding pulse
    let crIdx = 0;
    const CAST_RING_LIFE = 0.55;
    for (let i = 0; i < (R.flashes || []).length; i++) {
      const f = R.flashes[i];
      const age = T - f.t;
      if (age < 0 || age > CAST_RING_LIFE || !Array.isArray(f.at)) continue;
      const frac = age / CAST_RING_LIFE;
      const ring = getCastRingMesh(crIdx++);
      setW(ring.position, f.at[0], f.at[1], (f.z ?? 120) - 0.5 * unitsPerMetre);
      ring.scale.setScalar(0.6 + frac * 2.2);
      ring.material.color.setHex(0xffe77a);
      ring.material.opacity = 0.82 * (1 - frac);
      ring.visible = true;
    }
    for (let i = 0; i < utilList.length; i++) {
      const u = utilList[i];
      const age = T - u.t;
      if (age < 0 || age > CAST_RING_LIFE || !Array.isArray(u.at)) continue;
      const frac = age / CAST_RING_LIFE;
      const ring = getCastRingMesh(crIdx++);
      setW(ring.position, u.at[0], u.at[1], (u.z ?? 0) + 0.15 * unitsPerMetre);
      ring.scale.setScalar(0.8 + frac * 3.0);
      ring.material.color.setHex(
        u.kind === "wall" ? 0x7ee6ee : u.kind === "molly" ? 0xff8438 : u.kind === "knife" ? 0x68c4ff : 0xa88ef0,
      );
      ring.material.opacity = 0.72 * (1 - frac);
      ring.visible = true;
    }
    for (let i = crIdx; i < castRingPool.length; i++) castRingPool[i].visible = false;

    // Pre-indexed Teleport warp pillars + connecting phase arc + Updraft/Satchel launch rings + Directional dash ribbons
    let dgIdx = 0;
    scratchMoveFx.dash = 0;
    scratchMoveFx.updraft = 0;
    scratchMoveFx.warp = 0;
    scratchMoveFx.bank = 0;
    scratchMoveFx.accent = 0x68e8ff;
    if (!reference && !study?.coverage) {
      // 1) Pre-indexed teleports persist cleanly over [tp.t .. tp.t + 0.68 s] (scrub-safe & pause-safe)
      for (let i = 0; i < indexedTeleports.length; i++) {
        const tp = indexedTeleports[i];
        const age = T - tp.t;
        if (age < 0 || age > 0.68) continue;
        const frac = age / 0.68;
        const tpCol = agentFxColor(tp.agent, tp.team === myTeam ? 0x7c6cff : 0xe86c9a);
        if (tp.pid === vp && age <= 0.40) {
          const wAmt = 1 - age / 0.40;
          if (wAmt > scratchMoveFx.warp) {
            scratchMoveFx.warp = wAmt;
            scratchMoveFx.accent = tpCol;
          }
        }
        if (wpIdx < 12) {
          // Departure implosion pillar (contracts inward over 0..0.55 s)
          if (age <= 0.55) {
            const df = age / 0.55;
            const pFrom = getWarpPillarMesh(wpIdx++);
            setW(pFrom.grp.position, tp.from[0], tp.from[1], tp.from[2] - BODY * unitsPerMetre);
            const rScale = Math.max(0.18, 1.18 * (1 - df * 0.78));
            pFrom.grp.scale.set(rScale, 1 + df * 0.25, rScale);
            pFrom.outer.material.color.setHex(tpCol);
            pFrom.outer.material.opacity = 0.50 * (1 - df);
            pFrom.core.material.opacity = 0.68 * (1 - df);
            pFrom.ring.material.color.setHex(tpCol);
            pFrom.ring.scale.setScalar(1.9 * (1 - df * 0.7));
            pFrom.ring.material.opacity = 0.78 * (1 - df);
            pFrom.grp.visible = true;
          }
          // Arrival materialization pillar (expands & settles over 0..0.68 s)
          if (wpIdx < 12) {
            const pTo = getWarpPillarMesh(wpIdx++);
            setW(pTo.grp.position, tp.to[0], tp.to[1], tp.to[2] - BODY * unitsPerMetre);
            const rScale = 0.52 + frac * 0.92;
            pTo.grp.scale.set(rScale, Math.max(0.35, 1.15 - frac * 0.5), rScale);
            pTo.outer.material.color.setHex(tpCol);
            pTo.outer.material.opacity = 0.58 * (1 - frac);
            pTo.core.material.opacity = 0.82 * (1 - frac) ** 1.4;
            pTo.ring.material.color.setHex(tpCol);
            pTo.ring.scale.setScalar(0.75 + frac * 2.4);
            pTo.ring.material.opacity = 0.84 * (1 - frac);
            pTo.grp.visible = true;
          }
        }
        // Subtle connecting phase-warp arc for tactical short/medium teleports (<= 36 m)
        if (tp.distM <= 36 && age <= 0.46 && waIdx < 6) {
          const arc = getWarpArcLine(waIdx++);
          const posArr = arc.geometry.attributes.position.array;
          setW(segA, tp.from[0], tp.from[1], tp.from[2]);
          setW(segB, tp.to[0], tp.to[1], tp.to[2]);
          const lift = Math.min(3.2, 0.8 + tp.distM * 0.14);
          for (let k = 0; k <= 12; k++) {
            const u = k / 12;
            const idx3 = k * 3;
            posArr[idx3] = segA.x + (segB.x - segA.x) * u;
            posArr[idx3 + 1] = segA.y + (segB.y - segA.y) * u + Math.sin(u * Math.PI) * lift;
            posArr[idx3 + 2] = segA.z + (segB.z - segA.z) * u;
          }
          arc.geometry.attributes.position.needsUpdate = true;
          arc.material.color.setHex(tpCol);
          arc.material.opacity = 0.62 * (1 - age / 0.46);
          arc.visible = true;
        }
      }

      // 2) Pre-indexed Updraft / Satchel launch vortex rings (0..0.52 s)
      for (let i = 0; i < indexedUpdrafts.length; i++) {
        const up = indexedUpdrafts[i];
        const age = T - up.t;
        if (age < 0 || age > 0.52) continue;
        const frac = age / 0.52;
        const upCol = agentFxColor(up.agent, up.team === myTeam ? 0x9cf2ff : 0xffa67a);
        if (up.pid === vp) {
          const uAmt = Math.sin(Math.min(1, frac * 2.2) * Math.PI * 0.5) * (1 - frac * 0.85);
          if (uAmt > scratchMoveFx.updraft) {
            scratchMoveFx.updraft = uAmt;
            scratchMoveFx.accent = upCol;
          }
        }
        // Two staggered ascending wind/blast rings
        for (let r = 0; r < 2 && crIdx < 28; r++) {
          const rf = Math.max(0, Math.min(1, (age - r * 0.08) / 0.44));
          if (rf <= 0 || rf >= 1) continue;
          const ring = getCastRingMesh(crIdx++);
          setW(ring.position, up.at[0], up.at[1], up.at[2] - 0.72 * unitsPerMetre + (rf * 1.45 + r * 0.25) * unitsPerMetre);
          ring.scale.setScalar(0.85 + rf * 2.1);
          ring.material.color.setHex(upCol);
          ring.material.opacity = 0.76 * (1 - rf);
          ring.visible = true;
        }
      }

      // 3) High-speed directional dash / Neon slide / satchel streaks (3rd-person ribbons + 1st-person POV feel)
      for (const [p, a] of actors) {
        if (a.dead || !a.hasPose) continue;
        const rows = R.tracks[p];
        if (!rows?.length) continue;
        const cur = sampleInto(rows, T, scratchPrev);
        if (!cur) continue;
        const prev = sampleInto(rows, T - 0.1, scratchFoe);
        if (!prev) continue;
        const vx = (cur[1] - prev[1]) * invU / 0.1;
        const vy = (cur[2] - prev[2]) * invU / 0.1;
        const vzMps = (cur[3] - prev[3]) * invU / 0.1;
        const speedMps = Math.hypot(vx, vy);

        // Ignore void falls (vz < -5.2) and teleport spikes (> 28 m/s).
        if (vzMps < -5.2 || speedMps > 28.0) continue;

        const ag = R.players?.[p]?.agent || "";
        const trailCol = agentFxColor(ag, a.team === myTeam ? 0x68e8ff : 0xff7082);

        if (p === vp) {
          if (speedMps >= 8.2) {
            const dAmt = Math.min(1, (speedMps - 7.8) / 7.5);
            scratchMoveFx.dash = dAmt;
            scratchMoveFx.accent = trailCol;
            // Lateral velocity relative to viewer's look heading for subtle dash bank tilt
            const lookRad = (cur[4] * Math.PI) / 180;
            const rightX = -Math.sin(lookRad);
            const rightY = Math.cos(lookRad);
            const lat = (vx * rightX + vy * rightY) / Math.max(1, speedMps);
            scratchMoveFx.bank = Math.max(-1, Math.min(1, lat));
          }
          if (vzMps >= 5.2) {
            scratchMoveFx.updraft = Math.max(scratchMoveFx.updraft, Math.min(1, (vzMps - 4.5) / 4.5));
            scratchMoveFx.accent = trailCol;
          }
          continue;
        }

        if (!a.body.visible || speedMps < 8.2) continue;
        const moveYaw = Math.atan2(vx, vy);
        for (let step = 1; step <= 4 && dgIdx < 28; step++) {
          const past = sampleInto(rows, T - step * 0.048, scratchFoe);
          if (!past) continue;
          const gm = getDashGhostMesh(dgIdx++);
          setW(gm.grp.position, past[1], past[2], past[3] - 0.10 * unitsPerMetre);
          gm.grp.rotation.set(0, moveYaw, 0);
          const sc = 1 - step * 0.14;
          gm.grp.scale.set(sc, sc, 0.9 + Math.min(1.1, (speedMps - 7.5) * 0.08));
          gm.body.material.color.setHex(trailCol);
          gm.body.material.opacity = 0.34 * (1 - step * 0.20);
          gm.streak.material.color.setHex(trailCol);
          gm.streak.material.opacity = 0.56 * (1 - step * 0.21);
          gm.grp.visible = true;
        }
      }
    }
    for (let i = dgIdx; i < dashGhostPool.length; i++) dashGhostPool[i].grp.visible = false;
    for (let i = wpIdx; i < warpPillarPool.length; i++) warpPillarPool[i].grp.visible = false;
    for (let i = waIdx; i < warpArcPool.length; i++) warpArcPool[i].visible = false;
    for (let i = crIdx; i < castRingPool.length; i++) castRingPool[i].visible = false;

    let kNow = null;
    if (vp) {
      const shot = lastShotAt(myShots, T);
      shotAge = shot ? T - shot.t : Infinity;
      const baseHeldWeapon = vpState?.weapon || shot?.weapon || defaultWeapon;
      gunState.dead = !!deathAt(vp, T) || (csgoReplay && vpState?.hp === 0);
      const vpKnifeRun = !csgoReplay && !gunState.dead && !vpState?.weapon &&
        isKnifeRunSpeed(R.tracks[vp], T, R.players[vp]?.agent, shotAge, unitsPerMetre);
      heldWeapon = vpKnifeRun ? "knife" : baseHeldWeapon;
      const zoom = csgoReplay && !gunState.dead ? scopeFov(vpState) : null;
      scoped = csgoReplay ? !!zoom : !!vpState?.scoped && !gunState.dead && /^(operator|marshal|outlaw|awp|ssg08|scar20|g3sg1)$/i.test(heldWeapon);
      elHud.classList.toggle("scoped", scoped);
      elHud.classList.toggle("acog", !!zoom && /^(weapon_)?(aug|sg556)$/i.test(heldWeapon));
      if (csgoReplay) {
        const fov = zoom ? verticalFov(zoom) : eyesFov();
        if (camera.fov !== fov) {
          camera.fov = fov;
          camera.updateProjectionMatrix();
        }
      } else if (!reference) {
        const baseFov = scoped ? Math.max(24, eyesFov() * 0.48) : eyesFov();
        const fovKick = scoped ? 0 : Math.min(7.5, scratchMoveFx.dash * 6.5 + scratchMoveFx.updraft * 4.2) - scratchMoveFx.warp * 6.0;
        const targetFov = Math.max(24, Math.min(92, baseFov + fovKick));
        if (Math.abs(targetFov - camera.fov) > 0.08 || Number.isNaN(lastVpFov)) {
          camera.fov = targetFov;
          camera.updateProjectionMatrix();
          lastVpFov = targetFov;
        }
      }
      kNow = placeEyes(vp, shot);
      for (const update of beforeCamera) update();
      if (sourceFx && kNow) {
        for (const [id, actor] of actors) {
          if (id !== vp && actor.body.visible && sourceFx.obscures(camera.position, actor.body.position)) {
            actor.body.visible = false;
          }
        }
      }
      const vpSpeed = kNow ? speedOfAim(T, kNow) : 0;
      gunState.t = T;
      gunState.speed = vpSpeed;
      gunState.duck = kNow ? (kNow[6] || 0) : 0;
      gunState.abilityAnim = !csgoReplay ? activeAbilityAnim(vp, T, shotAge, scratchAbilityAnim) : null;
      gunState.moveFx = !csgoReplay && !gunState.dead ? scratchMoveFx : null;
      if (elHudSpeed) {
        const fxMag = !reference && !gunState.dead
          ? Math.max(scratchMoveFx.dash * 0.85, scratchMoveFx.updraft * 0.72, scratchMoveFx.warp)
          : 0;
        const showSpeed = fxMag > 0.04;
        if (showSpeed !== !lastSpeedHidden) {
          elHudSpeed.hidden = !showSpeed;
          lastSpeedHidden = !showSpeed;
        }
        if (showSpeed) {
          const ac = scratchMoveFx.accent;
          const r = (ac >> 16) & 255;
          const g = (ac >> 8) & 255;
          const b = ac & 255;
          const q = Math.round(fxMag * 20) / 20;
          const edgeA = (q * (scratchMoveFx.warp > 0.1 ? 0.56 : 0.34)).toFixed(2);
          const bg = `radial-gradient(ellipse at 50% 50%, rgba(${r},${g},${b},0) 56%, rgba(${r},${g},${b},${edgeA}) 100%)`;
          if (bg !== lastSpeedBg) {
            elHudSpeed.style.background = bg;
            lastSpeedBg = bg;
          }
        }
      }
      if (csgoReplay && kNow) {
        gunState.team = R.players[vp].team;
        gunState.deployAge = deployAge(R.states?.[vp], T);
        gunState.shot = shot;
        gunState.states = R.states?.[vp] || null;
        Object.assign(gunState, viewMotion(aimAt, T, kNow));
        const gap = Math.min(5, vpSpeed * 0.85) + Math.min(4, Math.hypot(gunState.pitch, gunState.yaw));
        elReticle.style.width = elReticle.style.height = scoped ? "" : (19 + 2 * Math.round(gap)) + "px";
      }
      activePipTarget = pipTargetId(vp, kNow);
      syncObserverButtons();
      if (moment && !playing) {
        const line = aimLine();
        if (elAimline.textContent !== line) elAimline.textContent = line;
      }
      const target = csgoReplay && kNow && shotAge <= 2
        ? burstTarget(vp, kNow, pausedShots && !moment ? pausedShots : burstNear(T)) : null;
      drawEyes(vp, kNow, pausedShots, target);
      updateFirstPersonHud(vp, kNow, shot, vpSpeed, aliveUs, aliveThem, clockStr, vpState, target);
      // In full-round Your Eyes playback, pause 1.2 s after your death so you see the drop & banner instead of an empty frozen room.
      if (!study && !guided && !moment && playing) {
        const vd = deathAt(vp, T);
        if (vd && T >= vd.t + 1.2) {
          const dKey = `${R.round}:${vp}:${vd.t}`;
          if (dKey !== deathPausedKey) {
            deathPausedKey = dKey;
            playing = false;
            setPlayButton(false);
            setPauseReason("Paused after death · Space to continue");
          }
        }
      }
    } else {
      activePipTarget = null;
      syncObserverButtons();
      for (const update of beforeCamera) update();
      controls.update();
      if (moment && !flashInspectMode) drawDiagram();
    }

    // Fall-off / elimination HUD notice during clips and round playback.
    let notice = "";
    const subj = vp || (moment ? moment.me : follow);
    if (moment && playing && clipExit && T >= clipExit.t) {
      notice = clipExit.label;
    } else if (moment && !playing && subj) {
      const fl = fallsByPlayer.get(subj);
      if (fl && Math.abs(T - fl.t) <= 1.2) notice = "Fell off map";
    } else if (!moment && subj) {
      const ex = exitEventFor(subj, T - 2.5);
      if (ex && T >= ex.t && T <= ex.t + 2.5) notice = ex.label;
    }
    setHudNotice(notice);

    observerHud.update(T, {
      vp: vp || follow || (moment ? moment.me : null),
      activeEnemy: activePipTarget || momentTargetId() || observerHud.activeFight()?.enemy || roundKiller,
      moment,
      players: radarPlayersScratch, bomb,
    });
    const audioListener = kNow ? { x: kNow[1], y: kNow[2], yaw: kNow[4] } : null;
    guide?.update(T);
    study?.update(T, playing);
    if (study?.hiddenPlayer && actors.has(study.hiddenPlayer)) actors.get(study.hiddenPlayer).body.visible = false;
    const actual=study?.gameFlash;
    const altAudio=practice || (actual && study.trialAudio && study.trial);
    const listening=altAudio?.pose?.(T);
    const listener=listening ? {x:listening[1],y:listening[2],yaw:listening[4]} : audioListener;
    replayAudio.update(T, playing, playRate, listener, vp || follow || (moment ? moment.me : meP),
      actual, actual && gameFlight(altAudio ? altAudio.f : actual,altAudio ? study.trialKind : actual.kind));
    if (study?.trial) drawTrial(study.trial);
    draw();
    study?.detail(renderer.domElement, ink, stageW, stageH);
    if (firstFramePending) {
      firstFramePending = false;
      opening.finish();
      opening = null;
    }
  }

  function pipTargetId(vp, kNow) {
    if (!vp || !R) return null;
    // Spectator demos have no local player. Use the followed player's opponent.
    const meId = moment ? moment.me : meP;
    if (meId && meId !== vp && R.tracks[meId]?.length) return meId;
    const candidates = [
      moment?.enemy,
      moment?.killer,
      observerHud.activeFight()?.enemy,
      roundKiller,
      nearestThreatFor(vp, kNow)?.id,
    ];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (c && c !== vp && R.tracks[c]?.length) return c;
    }
    return null;
  }

  function speedOfAim(t, kNow) {
    const prev = aimAt(t - 0.1);
    if (!prev || !kNow) return 0;
    const dt = kNow[0] - prev[0];
    if (dt < 0.02) return 0;
    return Math.hypot(kNow[1] - prev[1], kNow[2] - prev[2]) / (dt * unitsPerMetre);
  }

  function nearestThreatFor(vp, kNow) {
    // 1. In moment mode, prioritize the moment's opponent (or "me" when viewing the killer's eyes).
    if (moment) {
      const target = vp === moment.me
        ? (moment.enemy || (moment.killer && moment.killer !== moment.me ? moment.killer : null))
        : moment.me;
      if (target && target !== vp) {
        const pos = poseForTarget(target);
        if (pos) return { id: target, pos };
      }
    }
    // 2. If the viewed player is about to die (within 4 s), highlight their killer.
    const nextD = upcomingDeath(vp, T, 4.0);
    if (nextD && nextD.kill.killer !== vp) {
      const pos = poseForTarget(nextD.kill.killer);
      if (pos) return { id: nextD.kill.killer, pos };
    }
    // 3. Otherwise, nearest living enemy within 40 m.
    if (!kNow) return null;
    let bestId = null, bestDistSq = 40 * unitsPerMetre * 40 * unitsPerMetre;
    let bestPos = null;
    for (const [p] of actors) {
      if (p === vp || sameTeam(p, vp) || deathAt(p, T)) continue;
      const s = sampleInto(R.tracks[p], T, scratchFoe);
      if (!s) continue;
      const dx = s[1] - kNow[1], dy = s[2] - kNow[2], dz = s[3] - kNow[3];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestId = p;
        bestPos = [s[1], s[2], s[3], s[6] || 0];
      }
    }
    return bestId ? { id: bestId, pos: bestPos } : null;
  }

  function poseForTarget(id) {
    if (!id) return null;
    const rows = R.tracks[id];
    const s = rows && sampleInto(rows, T, scratchFoe);
    if (s) return [s[1], s[2], s[3], s[6] || 0];
    if (!playing && moment?.positions?.[id]) return moment.positions[id];
    const d = deathAt(id, T);
    if (d && T - d.t < 0.6 && d.pose) return [d.pose[1], d.pose[2], d.pose[3], d.pose[6] || 0];
    return null;
  }

  function burstTarget(vp, k, burst) {
    const victim = burstVictim(R, vp, burst, T);
    const from = headOf([k[1], k[2], k[3], k[6]]);
    const distance = to => Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]) * invU;
    const pos = poseForTarget(victim);
    if (pos) return { id: victim, metres: distance(headOf(pos)) };

    let best = null;
    for (const [id, actor] of actors) {
      if (actor.dead || sameTeam(id, vp)) continue;
      const p = poseForTarget(id);
      if (!p) continue;
      const to = headOf(p);
      if (offBy(k[4], k[5], ...anglesTo(from, to))[2] >= 22) continue;
      const metres = distance(to);
      if (!best || metres < best.metres) best = { id, metres };
    }
    return best;
  }

  function updateFirstPersonHud(vp, k, shot, vpSpeed, aliveUs, aliveThem, clockStr, vpState, target) {
    if (clockStr !== lastHudClock) { elHudClock.textContent = clockStr; lastHudClock = clockStr; }
    if (aliveUs !== lastHudUs) { elHudUs.textContent = aliveUs; lastHudUs = aliveUs; }
    if (aliveThem !== lastHudThem) { elHudThem.textContent = aliveThem; lastHudThem = aliveThem; }

    // Kill feed (last 5 s, max 2 lines)
    let feedText = "";
    const feedName = id => `<b class="${feedClass(id)}">${escapeText(name(id))}</b>`;
    let shownKills = 0;
    for (let i = R.kills.length - 1; i >= 0 && shownKills < 2; i--) {
      const kl = R.kills[i];
      if (kl.t <= T && kl.t > T - 5) {
        const pair = kl.killer
          ? feedName(kl.killer) + "  ›  " + feedName(kl.victim)
          : feedName(kl.victim) + " eliminated";
        const line = [pair, game.source && escapeText(displayWeapon(kl.weapon)), game.source && killTags(kl)].filter(Boolean).join(" · ");
        feedText = shownKills ? line + "\n" + feedText : line;
        shownKills++;
      }
    }
    if (feedText !== lastHudFeed) { elHudFeed.innerHTML = feedText; lastHudFeed = feedText; }

    const hit = game.source && R.damage?.findLast(d => d.t <= T && d.t > T - 0.65 && (d.attacker === vp || d.victim === vp));
    const damage = $("hud-damage").firstElementChild;
    const text = hit ? (hit.victim === vp ? "−" + hit.damage + " HP" : hit.damage + " damage") +
      (hit.part === "head" ? " · Headshot" : "") : "";
    if (damage.textContent !== text) damage.textContent = text;
    const retClass = hit?.attacker === vp && T - hit.t < 0.2 ? (hit.part === "head" ? "headshot" : "hit")
      : shotAge < 0.20 && shot?.hit ? (shot.head ? "headshot" : "hit") : "";
    if (retClass !== lastReticleClass) { elReticle.className = retClass; lastReticleClass = retClass; }

    // POV badge when viewing someone other than yourself (e.g. Killer's eyes)
    const isMe = moment ? vp === moment.me : vp === meP;
    const showPovTag = game.source || !isMe;
    if (showPovTag !== !lastPovTagHidden) { elHudPovTag.hidden = !showPovTag; lastPovTagHidden = !showPovTag; }
    if (showPovTag) {
      if (csgoReplay) elHudPovTag.dataset.team = R.players[vp].team;
      const povTxt = game.source ? [name(vp), displayPlace(vpState?.place)].filter(Boolean).join(" · ") : `Viewing ${name(vp)}'s eyes`;
      if (povTxt !== lastPovTagText) { elHudPovTag.textContent = povTxt; lastPovTagText = povTxt; }
    }

    const cue = study?.coverage ? "" : game.abilityCue?.(R.events, vp, T) || "";
    if (elHudAbility.textContent !== cue) {
      elHudAbility.textContent = cue;
      elHudAbility.hidden = !cue;
    }

    // Translucent flashblind edge vignette when viewed player is blinded
    const bVal = blind.get(vp) || 0;
    const bSec = blindSec.get(vp) || 0;
    const showBlind = !study?.tucked && bVal > 0.01;
    const gameBlind=!!study?.gameFlash;
    elHudBlind.style.opacity=gameBlind && showBlind ? String(blindOpacity(bSec,bSec/bVal)) : "";
    if (showBlind !== !lastBlindHidden) { elHudBlind.hidden = !showBlind; lastBlindHidden = !showBlind; }
    if (showBlind) {
      const a = Math.min(1, bVal * 1.15);
      const qAlpha = Math.round(a * 40) / 40;
      if (qAlpha !== lastBlindAlpha) {
        const centerA = (0.12 * qAlpha).toFixed(2);
        const midA = (0.28 * qAlpha).toFixed(2);
        const edgeA = (0.72 * qAlpha).toFixed(2);
        elHudBlind.style.background = game.source ? `rgba(255,255,255,${qAlpha})` : `radial-gradient(circle at 50% 50%, rgba(255,253,235,${centerA}) 0%, rgba(255,250,220,${midA}) 54%, rgba(255,252,240,${edgeA}) 100%)`;
        lastBlindAlpha = qAlpha;
      }
      const bTxt = `Blinded · ${bSec.toFixed(1)}s`;
      if (bTxt !== lastBlindText) { elHudBlindTxt.textContent = bTxt; lastBlindText = bTxt; }
    }

    // Head-height horizon ticks flanking the reticle (when looking within +-25 deg of level)
    const pitch = k ? k[5] + (csgoReplay ? VIEW_PUNCH * gunState.pitch : 0) : 99;
    const showHorizon = Math.abs(pitch) <= 25;
    if (showHorizon !== !lastHorizonHidden) { elHudHorizon.hidden = !showHorizon; lastHorizonHidden = !showHorizon; }
    if (showHorizon) {
      const hClass = Math.abs(pitch) <= 2.5 ? "level" : "off";
      if (hClass !== lastHorizonClass) { elHudHorizon.className = hClass; lastHorizonClass = hClass; }
      const rawY = (Math.tan(pitch * Math.PI / 180) / Math.tan(camera.fov * Math.PI / 360)) * (stageH * 0.5);
      const clampedY = Math.max(-stageH * 0.35, Math.min(stageH * 0.35, rawY));
      if (Math.abs(clampedY - lastHorizonY) >= 0.5 || Number.isNaN(lastHorizonY)) {
        elHudHorizon.style.transform = `translate3d(-50%, calc(-50% + ${clampedY.toFixed(1)}px), 0)`;
        lastHorizonY = clampedY;
      }
    }

    // Movement / stopping badge
    const isRifle = RIFLE_RE.test(heldWeapon);
    const movingFiring = vpSpeed >= 1.5 && shotAge < 0.25 && isRifle;
    const moveText = vpSpeed < 1.5
      ? "STILL"
      : movingFiring
        ? `MOVING ${vpSpeed.toFixed(1)} m/s · FIRING`
        : `MOVING ${vpSpeed.toFixed(1)} m/s`;
    const moveClass = vpSpeed < 1.5 ? "hud-pill good" : movingFiring ? "hud-pill bad" : "hud-pill warn";
    if (moveText !== lastMoveText) { elHudMove.textContent = moveText; lastMoveText = moveText; }
    if (moveClass !== lastMoveClass) { elHudMove.className = moveClass; lastMoveClass = moveClass; }

    // The impending killer may be a different player from the one being hit.
    const vpDeath = deathAt(vp, T);
    const vpDeadLong = !!vpDeath && T - vpDeath.t > 0.6;
    const threat = vpDeadLong ? null : nearestThreatFor(vp, k);
    let threatDistM = null;
    if (threat && k) {
      const from = headOf([k[1], k[2], k[3], k[6]]);
      const to = headOf(threat.pos);
      threatDistM = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]) * invU;
      const [toYaw] = anglesTo(from, to);
      // Increasing yaw turns right in viewer space, so (toYaw - yaw) > 0 means enemy is to your right.
      const enemyRightDeg = (((toYaw - k[4] + 540) % 360 + 360) % 360 - 180);
      const absDeg = Math.abs(enemyRightDeg);
      const minAngle = moment?.enemy ? 22 : 28;
      const showThreat = absDeg > minAngle && threatDistM <= 45;
      if (showThreat !== !lastThreatHidden) { elHudThreat.hidden = !showThreat; lastThreatHidden = !showThreat; }
      if (showThreat) {
        const isRight = enemyRightDeg > 0;
        const team = csgoReplay && R.players[threat.id]?.team;
        const tClass = (isRight ? "right" : "left") + (TEAM_COLOR[team] ? " " + team : "");
        const tText = isRight
          ? `▶ ${name(threat.id)} · ${Math.round(absDeg)}° right · ${Math.round(threatDistM)} m`
          : `◀ ${name(threat.id)} · ${Math.round(absDeg)}° left · ${Math.round(threatDistM)} m`;
        if (tClass !== lastThreatClass) { elHudThreat.className = tClass; lastThreatClass = tClass; }
        if (tText !== lastThreatText) { elHudThreat.textContent = tText; lastThreatText = tText; }
      }
    } else if (!lastThreatHidden) {
      elHudThreat.hidden = true;
      lastThreatHidden = true;
    }

    // Live Burst & Distance badge (reinforces Gunfight card: <= 5 bullets past 20 m)
    const showBurst = !!shot && shotAge < 0.85;
    if (showBurst !== !lastBurstHidden) { elHudBurst.hidden = !showBurst; lastBurstHidden = !showBurst; }
    if (showBurst) {
      let bText = `Burst ${shot.n}`;
      const metres = target?.metres ?? threatDistM;
      if (metres != null) bText += ` · ${csgoReplay ? metres.toFixed(1) : Math.round(metres)} m`;
      if (shot.damageText) bText += ` · ${shot.damageText}`;
      let bClass = "hud-pill good";
      if (metres != null && metres >= 20 && isRifle) {
        if (shot.n >= 7) bClass = "hud-pill bad";
        else if (shot.n > 5) bClass = "hud-pill warn";
      }
      if (bText !== lastBurstText) { elHudBurst.textContent = bText; lastBurstText = bText; }
      if (bClass !== lastBurstClass) { elHudBurst.className = bClass; lastBurstClass = bClass; }
    }

    // Death vignette & Eliminated banner with instant Killer's eyes and Rewind buttons
    const showDeath = !!vpDeath;
    if (showDeath !== !lastDeathHidden) {
      elHudDeathVignette.hidden = !showDeath;
      elHudDeath.hidden = !showDeath;
      lastDeathHidden = !showDeath;
    }
    if (showDeath) {
      const dk = vpDeath.kill || {};
      const fallEv = fallsByPlayer.get(vp);
      const isFall = !!fallEv && Math.abs(vpDeath.t - fallEv.t) <= 2.0;
      const kId = !isFall && dk.killer && dk.killer !== vp && R.tracks[dk.killer]?.length ? dk.killer : "";
      const headTxt = dk.head || dk.headshot ? " (Headshot)" : "";
      const wepTxt = dk.weapon && dk.weapon !== "Unknown" ? ` · ${displayWeapon(dk.weapon)}` : "";
      const who = vp === meP ? "Eliminated" : `${name(vp)} eliminated`;
      const dText = isFall
        ? `${vp === meP ? "You" : name(vp)} fell off the map`
        : dk.killer
          ? `${who} by ${kId ? name(kId) : "enemy"}${wepTxt}${headTxt}`
          : `${who}${wepTxt}`;
      if (dText !== lastDeathText) {
        elHudDeathText.textContent = dText;
        lastDeathText = dText;
      }
      if (kId !== lastDeathKiller) {
        elHudDeathKiller.hidden = !kId;
        if (kId) elHudDeathKiller.textContent = `Watch ${name(kId)}'s eyes`;
        elHudDeathKiller.dataset.killer = kId;
        elHudDeathKiller.dataset.t = String(Math.max(R.start, vpDeath.t - 2.2));
        lastDeathKiller = kId;
      }
      elHudDeathRw.dataset.t = String(Math.max(R.start, vpDeath.t - 3.0));
    }

    // Held weapon label
    const showWeapon = heldWeapon && heldWeapon !== "rifle";
    if (showWeapon !== !lastWeaponHidden) { elHudWeapon.hidden = !showWeapon; lastWeaponHidden = !showWeapon; }
    if (showWeapon && heldWeapon !== lastWeaponText) {
      elHudWeapon.textContent = displayWeapon(heldWeapon);
      lastWeaponText = heldWeapon;
    }
  }

  // ---------- your eyes ----------
  // Your aim through the round as [t, x, y, z, yaw, pitch] keys: the 10 Hz movement samples plus the exact
  // mouse aim at each shot you fired (shots are recorded at full rate). Yaw is unwrapped so it never jumps.
  let _aimKeys = [], myShots = [];

  function getAimTrack(playerId) {
    if (!playerId || !R) return null;
    const cached = aimTrackCache.get(playerId);
    if (cached) return cached;
    const rows = R.tracks[playerId];
    if (!rows?.length) return null;
    const fired = R.shots.filter((s) => s[1] === playerId && (game.source || s[10]));
    const exact = [];
    for (const s of fired) {
      if (s[7] == null || (exact.length && s[0] - exact[exact.length - 1][0] < 0.03)) continue;
      const at = sampleAt(rows, s[0]);
      if (at) exact.push([s[0], at[1], at[2], at[3], s[7], s[8], at[6] || 0]);
    }
    let i = 0;
    const kept = rows.filter((r) => {
      while (i < exact.length && exact[i][0] < r[0] - 0.03) i++;
      return !(i < exact.length && Math.abs(exact[i][0] - r[0]) <= 0.03) && !(i && Math.abs(exact[i - 1][0] - r[0]) <= 0.03);
    }).map(r => [...r.slice(0, 6), r[6] || 0]);
    const keys = [...kept, ...exact].sort((a, b) => a[0] - b[0]);
    for (let k = 1; k < keys.length; k++) {
      const turn = ((keys[k][4] - keys[k - 1][4] + 540) % 360 + 360) % 360 - 180;
      keys[k][4] = keys[k - 1][4] + turn;
    }
    // Bullets are numbered within a run of fire, the same 0.35 s gap aimkit uses to split sprays.
    let n = 0, burst = -1, before = -9, defWeapon = "rifle";
    const shots = fired.map(([t, , x, y, z, yaw, pitch, viewYaw, viewPitch, hit, weapon, head, impacts]) => {
      if (t - before > 0.35) { n = 0; burst++; }
      before = t;
      if (weapon && defWeapon === "rifle") defWeapon = weapon;
      return {
        t, at: [x, y, z], yaw, pitch,
        viewYaw: viewYaw != null ? viewYaw : yaw,
        viewPitch: viewPitch != null ? viewPitch : pitch,
        weapon, head, hit: hit === null ? null : !!hit, n: ++n, burst, impacts,
        damageText: damageLabel(impacts),
      };
    });
    const fall = fallsByPlayer.get(playerId);
    const clampT = fall ? fall.t + 0.35 : null;
    const ticks = csgoReplay && rows.some(row => row[7] != null && row[8] != null) ? rows : null;
    const track = { keys, shots, ticks, defaultWeapon: defWeapon, clampT };
    aimTrackCache.set(playerId, track);
    return track;
  }

  function buildAim() {
    _aimKeys = []; myShots = []; defaultWeapon = "rifle"; currentAimTrack = null;
    const track = getAimTrack(viewpoint());
    if (!track) return;
    currentAimTrack = track;
    _aimKeys = track.keys;
    myShots = track.shots;
    defaultWeapon = track.defaultWeapon;
  }

  function evalAim(track, t) {
    const view = evalView(track, t);
    const punch = track?.ticks && view && punchAt(track.ticks, t);
    return punch ? [...view, ...punch] : view;
  }

  // Monotone cubic keeps flicks from overshooting. Hold the last key across
  // large gaps and clamp at a fall so the camera doesn't follow into the void.
  function evalView(track, t) {
    const K = track?.keys;
    if (!K?.length) return null;
    const tc = track.clampT != null ? Math.min(t, track.clampT) : t;
    if (tc <= K[0][0]) return K[0];
    if (tc >= K[K.length - 1][0]) return K[K.length - 1];
    let lo = 0, hi = K.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (K[mid][0] <= tc) lo = mid; else hi = mid; }
    const a = K[lo], b = K[hi], h = b[0] - a[0];
    if (h <= 0) return a;
    const tpJump = 4.5 * unitsPerMetre;
    const stepDist2d = Math.hypot(b[1] - a[1], b[2] - a[2]);
    // Snap cleanly across teleport jumps instead of flying the POV camera through solid walls.
    if (stepDist2d >= tpJump) return tc < b[0] ? a : b;
    if (h > 0.5) {
      if (h > 3.0 || stepDist2d > 3 * unitsPerMetre) return a;
      const f = (tc - a[0]) / h;
      return [
        tc,
        a[1] + (b[1] - a[1]) * f,
        a[2] + (b[2] - a[2]) * f,
        a[3] + (b[3] - a[3]) * f,
        a[4] + (b[4] - a[4]) * f,
        a[5] + (b[5] - a[5]) * f,
        (a[6] || 0) + ((b[6] || 0) - (a[6] || 0)) * f,
      ];
    }
    const prevKey = K[lo - 1];
    const nextKey = K[hi + 1];
    const p = prevKey && a[0] - prevKey[0] <= 0.5 && Math.hypot(a[1] - prevKey[1], a[2] - prevKey[2]) < tpJump ? prevKey : null;
    const q = nextKey && nextKey[0] - b[0] <= 0.5 && Math.hypot(nextKey[1] - b[1], nextKey[2] - b[2]) < tpJump ? nextKey : null;
    const f = (tc - a[0]) / h, f2 = f * f, f3 = f2 * f;
    const slope = (d0, h0, d1, h1) => d0 * d1 <= 0 ? 0 : (3 * (h0 + h1)) / ((2 * h1 + h0) / d0 + (h1 + 2 * h0) / d1);
    const out = [tc];
    for (let c = 1; c <= 5; c++) {
      const d = (b[c] - a[c]) / h;
      const m0 = p ? slope((a[c] - p[c]) / (a[0] - p[0]), a[0] - p[0], d, h) : d;
      const m1 = q ? slope(d, h, (q[c] - b[c]) / (q[0] - b[0]), q[0] - b[0]) : d;
      out.push((2 * f3 - 3 * f2 + 1) * a[c] + (f3 - 2 * f2 + f) * h * m0 + (3 * f2 - 2 * f3) * b[c] + (f3 - f2) * h * m1);
    }
    out.push((a[6] || 0) * (1 - f) + (b[6] || 0) * f);
    return out;
  }

  function aimAt(t) {
    return evalAim(currentAimTrack, t);
  }
  const crouchDrop = duck => (duck || 0) * (game.crouchEyeDrop || 0) * unitsPerMetre;
  const eyeInto = (k, out) => setW(out, k[1], k[2], k[3] + (map.solid ? EYE * unitsPerMetre - crouchDrop(k[6]) : 0));

  function playerRecoil(vp, k, shot) {
    const hit = R.damage?.findLast(d => d.victim === vp && d.t <= T && d.t > T - 0.65);
    const armor = hit && stateAt(R.states?.[vp], hit.t)?.armor;
    return recoilAt(T, k.length > 8 ? k.slice(7) : null, shot, hit, armor);
  }

  function placeEyes(vp, shot) {
    const vd = !study?.coverage && deathAt(vp, T);
    // Clamp POV camera at the exact dying frame while dead so post-death ragdoll rows never slide the camera or snap pitch to 0.
    const aimT = vd ? vd.t : T;
    const k = study ? study.aim(aimAt(aimT), aimT) : aimAt(aimT);
    if (!k) return null;
    eyeInto(k, eyeScratch);
    if (vd) {
      // Smoothly drop camera toward the floor with a subtle roll tilt when eliminated.
      const f = Math.min(1, Math.max(0, (T - vd.t) / 0.45));
      const ease = 1 - (1 - f) * (1 - f);
      eyeScratch.y -= 0.92 * ease;
      const roll = 0.24 * ease;
      camera.up.set(Math.sin(roll), Math.cos(roll), 0);
    } else {
      camera.up.set(0, 1, 0);
    }
    camera.position.copy(eyeScratch);
    let yaw = k[4], pitch = k[5], roll = 0;
    if (csgoReplay) {
      const recoil = playerRecoil(vp, k, shot);
      $("hud-damage").style.setProperty("--pulse", 0.38 * recoil.pulse);
      gunState.yaw = punchOn ? recoil.yaw : 0;
      gunState.pitch = punchOn ? recoil.pitch : 0;
      yaw += VIEW_PUNCH * gunState.yaw;
      pitch += VIEW_PUNCH * gunState.pitch;
      if (punchOn) roll = recoil.roll;
    } else if (!vd && !reference && scratchMoveFx.dash > 0.05) {
      roll = -scratchMoveFx.bank * scratchMoveFx.dash * 0.038;
    }
    setDir(dirScratch, yaw, pitch);
    endScratch.copy(eyeScratch).add(dirScratch);
    camera.lookAt(endScratch);
    if (roll) camera.rotateZ(roll);
    camera.updateMatrixWorld();
    return k;
  }

  // Angles in the round coordinate system (z up). A head is EYE above a capsule centre.
  const headOf = (c) => [c[0], c[1], c[2] + (map.solid ? EYE * unitsPerMetre - crouchDrop(c[3]) : 0)];
  function anglesTo(from, to) {
    const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2];
    return [Math.atan2(dy, dx) * 180 / Math.PI, Math.atan2(dz, Math.hypot(dx, dy)) * 180 / Math.PI];
  }
  // Show one numbered mark per trigger pull, preferring the featured opponent for multi-hit shots.
  function impactFor(shot, target) {
    return shot.impacts?.find(h => h.victim === target) ?? shot.impacts?.[0];
  }
  function damageLabel(impacts) {
    if (!impacts?.length) return "";
    if (impacts.length > 1) {
      const total = impacts.reduce((sum, hit) => sum + hit.damage, 0);
      return `${total} damage across ${impacts.length} impacts`;
    }
    const [hit] = impacts;
    return `${name(hit.victim)} ${hit.part} · ${hit.damage} damage${hit.wall ? " through cover" : ""}`;
  }
  // How far a direction is from a target direction: [right, up, total] in degrees.
  function offBy(yaw, pitch, toYaw, toPitch) {
    const right = (((yaw - toYaw + 540) % 360 + 360) % 360 - 180) * Math.cos(toPitch * Math.PI / 180), up = pitch - toPitch;
    return [right, up, Math.hypot(right, up)];
  }
  function momentTargetId() {
    if (!moment) return null;
    if (pov === "killer" && killerOfMoment()) return moment.me;
    return moment.enemy || (moment.killer && moment.killer !== moment.me ? moment.killer : null);
  }
  // Where the viewed opponent's capsule centre was at t: from their movement, or the moment's own still.
  function foeAt(t) {
    const target = momentTargetId();
    const s = target && R.tracks[target] && sampleAt(R.tracks[target], t);
    return s ? [s[1], s[2], s[3], s[6]] : (target && moment.positions[target]) || null;
  }
  // The run of fire the still frame shows: the one at the moment, or the nearest within the 5 second clip.
  function stillBurst() {
    let best = null, gap = 2.5;
    for (const b of new Set(myShots.map((s) => s.burst))) {
      const run = myShots.filter((s) => s.burst === b);
      const d = Math.max(run[0].t - moment.t, moment.t - run[run.length - 1].t, 0);
      if (d < gap || (d === gap && !best)) { best = run; gap = d; }
    }
    return (best || []).filter(s => s.t <= T);
  }
  const median = (v) => { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const sideWords = (right, up) => Math.abs(right) >= Math.abs(up) ? (right > 0 ? "to the right of" : "to the left of") : (up > 0 ? "above" : "below");
  // One plain line with your own number for this moment.
  function aimLine() {
    const vp = viewpoint();
    const isKillerView = pov === "killer" && vp && vp !== moment.me;
    const targetId = momentTargetId();
    const foe = targetId ? (targetId === moment.me ? "your" : name(targetId) + "'s") : null;
    const k = aimAt(moment.t);
    if (!foe || !k) return "No enemy was close enough to measure your crosshair against here.";
    if (!isKillerView && moment.aim && moment.view) {
      const [right, up, total] = offBy(...moment.view, ...anglesTo(headOf(moment.positions[moment.me]), moment.aim));
      return `Your crosshair was ${Math.round(total)}° ${sideWords(right, up)} ${name(moment.enemy)}'s head when ${name(moment.enemy)} came into view.`;
    }
    const run = stillBurst();
    const offs = run.map(s => {
      const c = foeAt(s.t);
      const impact = impactFor(s, targetId);
      const direction = impact ? anglesTo(s.at, impact.at) : [s.yaw, s.pitch];
      return c && offBy(...direction, ...anglesTo(s.at, headOf(c)));
    });
    // A first bullet more than 15 degrees from this enemy was fired at someone else, so it says nothing here.
    const aimed = offs[0] && offs[0][2] <= 15;
    const late = offs.slice(6).filter(Boolean);
    const subj = isKillerView ? `${name(vp)}'s` : "Your";
    const result = run.some(s => s.hit === null) ? "Hit data is unavailable."
      : `${run.filter(s => s.hit).length} of ${run.length} ${run.length === 1 ? "shot" : "shots"} registered damage.`;
    if (aimed && late.length) {
      const up = median(late.map((o) => o[1]));
      return `Bullets 7 to ${run.length} tracked ${Math.abs(up).toFixed(1)}° ${up < 0 ? "under" : "over"} ${foe} head. ${result}`;
    }
    if (aimed) {
      const [right, up, total] = offs[0];
      return `${subj} first bullet went ${total.toFixed(1)}° ${sideWords(right, up)} ${foe} head. ${result}`;
    }
    const c = foeAt(moment.t);
    if (!c) return "No enemy was close enough to measure your crosshair against here.";
    const [right, up, total] = offBy(k[4], k[5], ...anglesTo(headOf([k[1], k[2], k[3], k[6]]), headOf(c)));
    return `${subj} crosshair was ${Math.round(total)}° ${sideWords(right, up)} ${foe} head at this moment.`;
  }

  function setSprayVerdict(text, cls = "") {
    const hide = !text;
    if (hide !== lastVerdictHidden) { elHudSprayVerdict.hidden = hide; lastVerdictHidden = hide; }
    if (!hide) {
      if (text !== lastVerdictText) { elHudSprayVerdict.textContent = text; lastVerdictText = text; }
      if (cls !== lastVerdictClass) { elHudSprayVerdict.className = cls; lastVerdictClass = cls; }
    }
  }

  function burstNear(t) {
    const latest = lastShotAt(myShots, t);
    return latest && t - latest.t <= 2 ? myShots.filter(s => s.burst === latest.burst && s.t <= t) : [];
  }

  function drawEyes(vp, kNow, pausedShots, target) {
    const w = stageW, h = stageH, ratio = currentDpr;
    if (!w || !h) return;
    const dw = Math.round(w * ratio), dh = Math.round(h * ratio);
    if (diagram.width !== dw || diagram.height !== dh) {
      diagram.width = dw; diagram.height = dh;
    }
    ink.setTransform(ratio, 0, 0, ratio, 0, 0); ink.clearRect(0, 0, w, h);
    const px = (v) => {
      projVec.copy(v).project(camera);
      return projVec.z > 1 || projVec.z < -1 ? null : { x: (projVec.x + 1) * w * 0.5, y: (1 - projVec.y) * h * 0.5 };
    };
    const perMetre = (h / 2) / Math.tan(camera.fov * Math.PI / 360);  // pixels per metre at 1 m straight ahead
    ink.font = "bold 13px system-ui"; ink.textAlign = "center"; ink.textBaseline = "middle";
    if (study) {
      study.annotate(ink, T, w, h, point => px(W(...point)), perMetre);
      return;
    }
    if (guided) {
      ink.fillStyle = "#81ffe1";
      ink.fillRect(w / 2 - 2, h / 2 - 2, 4, 4);
      guide?.annotate(ink, T, w, h, point => px(W(...point.slice(1))));
      const actor = actors.get(guide?.highlight);
      if (actor?.body.visible) {
        labelPoint.copy(actor.body.position);
        labelPoint.y += EYE;
        const at = px(labelPoint);
        if (at) {
          const radius = Math.max(14, 0.24 * perMetre / labelPoint.distanceTo(camera.position));
          ink.strokeStyle = "#81ffe1";
          ink.lineWidth = 2;
          ink.beginPath();
          ink.arc(at.x, at.y, radius, 0, Math.PI * 2);
          ink.stroke();
          ink.fillText(name(guide.highlight), at.x, at.y - radius - 14);
        }
      }
      return;
    }
    // Pick the active opponent in either key-moment mode or full-round Your Eyes view.
    const targetId = moment
      ? momentTargetId()
      : (target?.id || activePipTarget || observerHud.activeFight()?.enemy || roundKiller || (vp && kNow ? nearestThreatFor(vp, kNow)?.id : null));
    const foe = targetId && actors.get(targetId);
    if (moment && foe?.body.visible) {
      labelPoint.copy(foe.body.position); labelPoint.y += EYE;
      const at = px(labelPoint);
      if (at) {
        const r = Math.max(6, HEAD * perMetre / labelPoint.distanceTo(camera.position));
        ink.strokeStyle = "#ffffff"; ink.lineWidth = 2; ink.beginPath(); ink.arc(at.x, at.y, r, 0, Math.PI * 2); ink.stroke();
        ink.fillStyle = "#ffffff";
        ink.fillText(targetId === moment.me ? "Your head" : name(targetId) + "'s head", at.x, at.y - r - 12);
      }
    }
    if (moment && pov !== "killer" && moment.aim) {
      setW(labelPoint, ...moment.aim);
      const at = px(labelPoint);
      if (at) {
        ink.strokeStyle = "#7ee0a0"; ink.lineWidth = 2; ink.setLineDash([5, 4]); ink.beginPath(); ink.arc(at.x, at.y, 16, 0, Math.PI * 2); ink.stroke(); ink.setLineDash([]);
        ink.fillStyle = "#7ee0a0"; ink.fillText("Hold here", at.x, at.y + 30);
      }
    }
    const targetPosAt = (t) => {
      if (moment) return foeAt(t);
      if (!targetId || !R?.tracks?.[targetId]) return null;
      const row = sampleAt(R.tracks[targetId], t);
      return row ? [row[1], row[2], row[3], row[6] || 0] : null;
    };
    // Project recorded impacts directly. Without an impact the shot angle gives a direction only.
    const shown = playing
      ? myShots.filter((s) => s.t <= T && s.t > T - 1.6)
      : pausedShots || [];
    const mark = (x, y, s, r, head, estimated) => {
      if (estimated) {
        ink.beginPath(); ink.arc(x, y, Math.min(4, r), 0, Math.PI * 2);
        ink.strokeStyle = "rgba(235,242,255,0.55)"; ink.lineWidth = 1.3; ink.stroke();
        return;
      }
      ink.beginPath(); ink.arc(x, y, r, 0, Math.PI * 2);
      ink.fillStyle = s.hit ? (head ? "#ffd166" : "#69e8a8") : "#1d0d10cc"; ink.fill();
      ink.strokeStyle = s.hit === null ? "#cbd0d5" : s.hit ? "#0a2417" : "#ff737d"; ink.lineWidth = r > 5 ? 2 : 1.5; ink.stroke();
      if (r > 5) { ink.font = "bold 10px system-ui"; ink.fillStyle = s.hit ? "#0a2417" : "#eee"; ink.fillText(s.n, x, y + 0.5); }
    };
    const marks = shown.map((s) => {
      const c = targetPosAt(s.t);
      setW(segA, s.at[0], s.at[1], s.at[2]);
      let reach = 20;
      if (c) {
        const ch = headOf(c);
        setW(endScratch, ch[0], ch[1], ch[2]);
        reach = Math.max(1, endScratch.distanceTo(segA));
      }
      const impact = impactFor(s, targetId);
      if (impact) {
        setW(segB, ...impact.at);
        reach = segB.distanceTo(segA);
      } else {
        setDir(segDir, s.yaw, s.pitch);
        segB.copy(segA).addScaledVector(segDir, reach);
      }
      const at = px(segB);
      // Also project where your mouse (viewYaw, viewPitch) was aimed before recoil kicked the bullet.
      setDir(segDir, s.viewYaw, s.viewPitch);
      segB.copy(segA).addScaledVector(segDir, reach);
      const aimAtPx = px(segB);
      const recoilDeg = Math.hypot(((s.yaw - s.viewYaw + 540) % 360) - 180, s.pitch - s.viewPitch);
      const aimOff = c ? offBy(s.viewYaw, s.viewPitch, ...anglesTo(s.at, headOf(c))) : null;
      const direction = impact ? anglesTo(s.at, impact.at) : [s.yaw, s.pitch];
      return { s, reach, at, aimAtPx, recoilDeg, aimOff, estimated: csgoReplay && !impact, head: impact ? impact.part === "head" : s.head,
        off: c && offBy(...direction, ...anglesTo(s.at, headOf(c))) };
    });
    // Keep the full run for the verdict, but give only its last four shots stems.
    const older = csgoReplay && pausedShots ? Math.max(0, marks.length - 4) : 0;
    if (older) {
      ink.save();
      ink.globalAlpha = 0.25;
      for (const { at, s } of marks.slice(0, older)) {
        if (!at) continue;
        ink.fillStyle = s.hit === null ? "#cbd0d5" : s.hit ? "#69e8a8" : "#ff737d";
        ink.beginPath(); ink.arc(at.x, at.y, 2.5, 0, Math.PI * 2); ink.fill();
      }
      ink.restore();
    }
    const recent = older ? marks.slice(older) : marks;
    const seen = recent.filter(m => m.at);
    // Draw subtle cyan-to-orange recoil stems so you immediately see mouse aim vs. recoil kick.
    for (const m of seen) {
      if (m.aimAtPx && m.recoilDeg >= 0.6) {
        ink.strokeStyle = "rgba(255, 198, 92, 0.55)";
        ink.lineWidth = 1.4;
        ink.beginPath();
        ink.moveTo(m.aimAtPx.x, m.aimAtPx.y);
        ink.lineTo(m.at.x, m.at.y);
        ink.stroke();
        ink.fillStyle = "rgba(130, 232, 255, 0.75)";
        ink.beginPath();
        ink.arc(m.aimAtPx.x, m.aimAtPx.y, 2.5, 0, Math.PI * 2);
        ink.fill();
      }
    }
    const tight = seen.length > 1 && Math.max(...seen.map((m) => m.at.x)) - Math.min(...seen.map((m) => m.at.x)) < 22 * seen.length
      && Math.max(...seen.map((m) => m.at.y)) - Math.min(...seen.map((m) => m.at.y)) < 22 * seen.length;
    for (const m of seen) mark(m.at.x, m.at.y, m.s, tight ? 5 : 9, m.head, m.estimated);

    // Aim vs. Recoil plain-English verdict pill for the active burst.
    if (marks.some(m => m.s.hit === null)) {
      setSprayVerdict("Hit data is unavailable for this replay.");
    } else if (marks.length) {
      const burst = marks.filter(m => m.s.burst === marks.at(-1).s.burst);
      const first = burst[0];
      const hits = burst.filter(m => m.s.hit).length;
      const maxRec = Math.max(...burst.map(m => m.recoilDeg));
      // A spray can transfer between enemies. Don't grade shot one against the last victim.
      const firstVictim = csgoReplay && first.s.hit && burstVictim(R, vp, [first.s], first.s.t);
      const aimDeg = firstVictim && firstVictim !== targetId ? null : first.aimOff?.[2];
      const aimTxt = first.s.n === 1 && aimDeg != null && aimDeg <= 20 ? `${aimDeg.toFixed(1)}° off head` : null;
      if (aimTxt && aimDeg > 3.5 && hits === 0) {
        setSprayVerdict(`Shot 1 was ${aimTxt} · ${hits}/${burst.length} hit`, "aim");
      } else if (maxRec >= 2.2 && burst.length >= 4) {
        const prefix = aimTxt ? `Shot 1 was ${aimTxt} · ` : "";
        setSprayVerdict(`${prefix}Peak recoil ${maxRec.toFixed(1)}° · ${hits}/${burst.length} hit`, "recoil");
      } else if (hits > 0) {
        const prefix = aimTxt ? `Shot 1 was ${aimTxt} · ` : "";
        setSprayVerdict(`${prefix}${hits}/${burst.length} hit${maxRec >= 1.0 ? ` · recoil ${maxRec.toFixed(1)}°` : ""}`, "clean");
      } else if (aimTxt) {
        setSprayVerdict(`Shot 1 was ${aimTxt} · 0/${burst.length} hit`, "aim");
      } else {
        setSprayVerdict("");
      }
    } else {
      setSprayVerdict("");
    }

    const near = moment ? recent.filter(m => m.off) : [];
    if (moment && near.length && tight && targetId) {
      // The close-up: every bullet by its angle from the head, with the head drawn to the same scale.
      const topOffset = pipOn && activePipTarget && pipRectH > 0 ? pipRectH + 24 : 12;
      const size = Math.round(Math.min(340, w * 0.42, (h - topOffset - 40) * 0.85, h * 0.6));
      const x0 = w - size - 12, y0 = topOffset, mid = size / 2;
      const headDeg = Math.atan(HEAD / median(near.map((m) => m.reach))) * 180 / Math.PI;
      const span = 1.2 * Math.max(1, headDeg * 2, ...near.map((m) => Math.max(Math.abs(m.off[0]), Math.abs(m.off[1]))));
      const k = (mid - 14) / span;  // pixels per degree
      ink.fillStyle = "#0b0d11e6"; ink.strokeStyle = "#3a4152"; ink.lineWidth = 1;
      ink.beginPath(); ink.roundRect(x0, y0, size, size, 8); ink.fill(); ink.stroke();
      ink.save(); ink.beginPath(); ink.roundRect(x0, y0, size, size, 8); ink.clip();
      for (const m of near) mark(x0 + mid + m.off[0] * k, y0 + mid - m.off[1] * k, m.s, 9, m.head, m.estimated);
      const hr = Math.max(3, headDeg * k);
      ink.strokeStyle = "#ffffff"; ink.lineWidth = 2; ink.beginPath(); ink.arc(x0 + mid, y0 + mid, hr, 0, Math.PI * 2);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { ink.moveTo(x0 + mid + dx * (hr + 4), y0 + mid + dy * (hr + 4)); ink.lineTo(x0 + mid + dx * (hr + 14), y0 + mid + dy * (hr + 14)); }
      ink.stroke();
      ink.restore();
      ink.font = "bold 12px system-ui"; ink.fillStyle = "#e6e8ee"; ink.textAlign = "left";
      const targetLabel = targetId === moment.me ? "your head" : name(targetId) + "'s head";
      ink.fillText("Close-up around " + targetLabel + " (white circle)", x0 + 10, y0 + 14);
      const step = span > 6 ? 5 : 1;
      ink.strokeStyle = "#e6e8ee"; ink.lineWidth = 2; ink.beginPath(); ink.moveTo(x0 + 10, y0 + size - 12); ink.lineTo(x0 + 10 + step * k, y0 + size - 12); ink.stroke();
      ink.font = "12px system-ui"; ink.fillText(step + "°", x0 + 16 + step * k, y0 + size - 12);
      ink.textAlign = "center";
    }
    if (moment && shown.length) {
      ink.font = "13px system-ui"; ink.textAlign = "left";
      const owner = pov === "killer" ? name(viewpoint()) + "'s" : "your";
      const text = marks.some(m => m.estimated)
        ? "Hollow circles show estimated shot directions. This replay has no impact coordinates for those shots."
        : shown.some(s => s.hit === null)
        ? "Gray marks show shot directions. This replay has no hit data."
        : `Each mark shows one of ${owner} shots. Green and gold show hits. Red shows the direction of shots without recorded damage.`;
      ink.fillStyle = "#000a"; ink.fillRect(8, h - 32, ink.measureText(text).width + 16, 24);
      ink.fillStyle = "#e6e8ee"; ink.fillText(text, 16, h - 20);
    }
    ink.textAlign = "start"; ink.textBaseline = "alphabetic";
  }

  // Switch the camera, bodies and controls between the overview and first-person eyes.
  function eyesFov() {
    if (csgoReplay) return FOV_EYES;
    return 2 * Math.atan(Math.tan(FOV_EYES * Math.PI / 360) * (16 / 9) / camera.aspect) * 180 / Math.PI;
  }
  function applyEyes() {
    const vp = viewpoint();
    const on = !!vp;
    if (follow) lastFollow = follow;
    if (moment || on || !follow) overview = false;
    elHud.hidden = !on;
    diagram.hidden = flashInspectMode || !(moment || on);
    if (!on) {
      elHudDeathVignette.hidden = true;
      elHudDeath.hidden = true;
      elHudSprayVerdict.hidden = true;
      if (elHudSpeed) { elHudSpeed.hidden = true; lastSpeedHidden = true; }
      lastVpFov = NaN;
    }
    controls.enabled = flashInspectMode || (!moment && !on);
    elRoundEyes.hidden = !!moment || !(follow || (csgoReplay && lastFollow));
    elRoundEyes.textContent = on ? "Overview" : "Your eyes";
    if (csgoReplay) {
      elRoundEyes.setAttribute("aria-pressed", String(on));
      elRoundEyes.title = on ? "Show overview (O)" : "Watch the selected player (O)";
    }

    // Full-round 1-click Killer's eyes / Your eyes switch
    const canRoundPov = !moment && !!roundKiller && !!meP;
    elRoundPov.hidden = !canRoundPov;
    if (canRoundPov) {
      const onKiller = on && follow === roundKiller;
      elRoundPov.textContent = onKiller ? "Your eyes" : "Killer's eyes";
      elRoundPov.setAttribute("aria-pressed", String(onKiller));
    }

    // Moment 1-click Killer's eyes / Your eyes switch
    const mKiller = killerOfMoment();
    elMomentPov.hidden = !moment || !mKiller;
    if (moment && mKiller) {
      const onKiller = on && pov === "killer";
      elMomentPov.textContent = onKiller ? "Your eyes" : "Killer's eyes";
      elMomentPov.setAttribute("aria-pressed", String(onKiller));
    }

    camera.fov = on ? eyesFov() : FOV_OVERVIEW; camera.near = on ? 0.05 : 0.1; camera.updateProjectionMatrix();
    elEyes.textContent = eyes ? "Overview" : "Your eyes";
    elEyes.setAttribute("aria-pressed", String(eyes));
    elSlowWrap.hidden = elAimline.hidden = !(on && moment);
    resetHudDiffs();
    light();
    if (on || flashInspectMode) { if (on) buildAim(); cut.n.value = 0; if (on && moment) elAimline.textContent = aimLine(); }
    else if (moment) { setMomentCut(); frameMoment(); }
    else if (overview) frameOverview();
    else if (follow) placeCamera();
    else cut.n.value = 0;
    activePipTarget = on ? pipTargetId(vp, aimAt(T)) : null;
    syncObserverButtons();
    frozenFrame = "";
  }

  function frameMoment() {
    const points = Object.values(moment.positions).map(p => W(...p));
    if (moment.aim) points.push(W(...moment.aim));
    frameGroup(points, moment.bullets);
  }

  function frameOverview() {
    const points = [];
    for (const id of actors.keys()) {
      if (deathAt(id, T) || stateAt(R.states?.[id], T)?.hp === 0) continue;
      const row = sampleAt(R.tracks[id], T);
      if (row) points.push(W(row[1], row[2], row[3]));
    }
    camera.up.set(0, 1, 0);
    if (points.length) frameGroup(points, false);
    else placeCamera();
  }

  // Frame the longest side of the group along the longer side of the viewport.
  function frameGroup(points, sideOn) {
    const box = new THREE.Box3().setFromPoints(points);
    const center = box.getCenter(new THREE.Vector3());
    let along = new THREE.Vector3(1, 0, 0);
    for (const a of points) for (const b of points) {
      const d = a.clone().sub(b); d.y = 0;
      if (d.lengthSq() > along.lengthSq()) along = d;
    }
    along.normalize();
    const offset = camera.aspect >= 1 ? new THREE.Vector3(-along.z, 0, along.x) : along;
    // A spray is seen side-on and low, so bullets going over or under the head show as height.
    offset.y = sideOn ? 0.25 : 1.65; offset.normalize();
    const marginX = Math.min(0.42, 106 / Math.max(stageW, 1));
    let distance = 7;
    controls.target.copy(center);
    for (let i = 0; i < 48; i++, distance *= 1.12) {
      camera.position.copy(center).addScaledVector(offset, distance);
      camera.lookAt(center); camera.updateMatrixWorld();
      if (points.every(p => {
        const q = projVec.copy(p).project(camera);
        return q.z > -1 && q.z < 1 && Math.abs(q.x) < 1 - 2 * marginX && Math.abs(q.y) < 0.67;
      })) break;
    }
    controls.update();
  }

  function drawDiagram() {
    const w = stageW, h = stageH, ratio = currentDpr;
    if (!w || !h) return;
    const dw = Math.round(w * ratio), dh = Math.round(h * ratio);
    if (diagram.width !== dw || diagram.height !== dh) {
      diagram.width = dw; diagram.height = dh;
    }
    ink.setTransform(ratio, 0, 0, ratio, 0, 0); ink.clearRect(0, 0, w, h);
    const points = new Map();
    for (const [id, xyz] of Object.entries(moment.positions)) {
      const actor = actors.get(id);
      const atKill = id === moment.victim && T >= moment.t && T < moment.t + 0.4;
      if (playing && !actor?.body.visible && !atKill) continue;
      const pos = playing && actor?.body.visible ? actor.body.position.clone() : W(...xyz);
      const at = projVec.copy(pos).project(camera);
      points.set(id, { x: (at.x + 1) * w / 2, y: (1 - at.y) * h / 2, pos });
    }
    function line(a, b, color, dash) {
      ink.strokeStyle = color; ink.lineWidth = 3; ink.setLineDash(dash);
      ink.beginPath(); ink.moveTo(a.x, a.y); ink.lineTo(b.x, b.y); ink.stroke(); ink.setLineDash([]);
    }
    const me = points.get(moment.me), mate = points.get(moment.mate);
    const killer = points.get(moment.killer), victim = points.get(moment.victim);
    if (me && mate) line(me, mate, "#9ed6ff", [6, 5]);
    if (killer && victim && (!playing || (T >= moment.t && T < moment.t + 0.4))) {
      line(killer, victim, "#ffce55", []);
      const angle = Math.atan2(victim.y - killer.y, victim.x - killer.x);
      const tip = { x: victim.x - 8 * Math.cos(angle), y: victim.y - 8 * Math.sin(angle) };
      for (const delta of [-0.5, 0.5]) line(tip, { x: tip.x - 12 * Math.cos(angle + delta), y: tip.y - 12 * Math.sin(angle + delta) }, "#ffce55", []);
    }
    const boxes = [];
    function tag(text, anchor, color, distance = false) {
      ink.font = "bold 15px system-ui";
      const width = ink.measureText(text).width + 16, height = 26;
      let best, lowest = Infinity;
      for (const dy of [-30, 30, -60, 60, -90, 90]) for (const dx of [0, -width / 2, width / 2]) {
        const x = Math.max(3, Math.min(w - width - 3, anchor.x + dx - width / 2));
        const y = Math.max(3, Math.min(h - height - 3, anchor.y + dy - height / 2));
        const overlaps = boxes.filter(b => x < b.x + b.width + 3 && x + width > b.x - 3 && y < b.y + b.height + 3 && y + height > b.y - 3).length;
        const covers = [...points.values()].filter(p => p.x > x - 8 && p.x < x + width + 8 && p.y > y - 8 && p.y < y + height + 8).length;
        const score = 1000 * (overlaps + covers) + Math.abs(dy) + Math.abs(dx);
        if (score < lowest) { best = { x, y, width, height }; lowest = score; }
      }
      const { x, y } = best; boxes.push(best);
      line(anchor, { x: Math.max(x, Math.min(x + width, anchor.x)), y: Math.max(y, Math.min(y + height, anchor.y)) }, color, []);
      ink.fillStyle = distance ? "#17314b" : "#101823"; ink.beginPath(); ink.roundRect(x, y, width, height, 5); ink.fill();
      ink.fillStyle = color; ink.fillText(text, x + 8, y + 18);
    }
    for (const [id, p] of points) {
      const blue = ours(id), color = csgoReplay ? TEAM_COLOR[R.players[id]?.team] : blue ? "#a6d4ff" : "#ffb2ac";
      ink.beginPath(); ink.arc(p.x, p.y, id === moment.me ? 7 : 5, 0, Math.PI * 2);
      ink.fillStyle = csgoReplay ? color : blue ? "#1576de" : "#d93640"; ink.fill(); ink.strokeStyle = "white"; ink.lineWidth = 2; ink.stroke();
      tag((id === moment.me ? "You · " : "") + name(id), p, color);
    }
    if (moment.aim && me) {
      // Where the crosshair should have been: the head-height middle of where enemies appeared here,
      // and where it was: the same distance along your view at first sight.
      const eye = W(...moment.positions[moment.me]).add(new THREE.Vector3(0, EYE, 0));
      const hold = W(...moment.aim), reach = hold.distanceTo(eye);
      const was = eye.clone().add(dir(...moment.view).multiplyScalar(reach));
      const px = (v) => { const q = projVec.copy(v).project(camera); return { x: (q.x + 1) * w / 2, y: (1 - q.y) * h / 2 }; };
      const e = px(eye), a = px(hold), b = px(was);
      line(e, b, "#ff8a80", [4, 5]); line(e, a, "#7ee0a0", [8, 5]);
      ink.strokeStyle = "#7ee0a0"; ink.lineWidth = 3; ink.beginPath(); ink.arc(a.x, a.y, 10, 0, Math.PI * 2); ink.stroke();
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) line({ x: a.x + dx * 5, y: a.y + dy * 5 }, { x: a.x + dx * 15, y: a.y + dy * 15 }, "#7ee0a0", []);
      tag("Hold here, head height", a, "#7ee0a0");
      tag(`Your crosshair, ${moment.worst_deg}° off`, b, "#ff8a80");
    }
    if (moment.bullets && me) {
      // Each bullet from your eye along where it went (recoil included, spread not), as far as the target:
      // green hit someone, red missed. The circle is the target's head when you fired the first one.
      const px = (v) => { const q = projVec.copy(v).project(camera); return { x: (q.x + 1) * w / 2, y: (1 - q.y) * h / 2 }; };
      const ends = moment.bullets.map(([x, y, z, yaw, pitch, hit, reach]) => {
        const eye = W(x, y, z), end = eye.clone().add(dir(yaw, pitch).multiplyScalar(reach * invU));
        const e = px(eye), b = px(end);
        ink.strokeStyle = hit ? "#7ee0a0" : "#ff8a80"; ink.lineWidth = 2; ink.beginPath(); ink.moveTo(e.x, e.y); ink.lineTo(b.x, b.y); ink.stroke();
        return b;
      });
      const foe = moment.positions[moment.enemy];
      if (foe) {
        const head = px(W(...foe).add(new THREE.Vector3(0, EYE, 0)));
        ink.strokeStyle = "#ffffff"; ink.lineWidth = 2; ink.beginPath(); ink.arc(head.x, head.y, 9, 0, Math.PI * 2); ink.stroke();
      }
      tag("Bullet 1", ends[0], "#d5eaff");
      tag("Bullet " + ends.length, ends[ends.length - 1], "#d5eaff");
    }
    if (me && mate) {
      const d = playing ? Math.hypot(me.pos.x - mate.pos.x, me.pos.z - mate.pos.z) : moment.distance_m;
      tag(d.toFixed(1) + " m, " + (d <= moment.trade_m ? "in trade range" : "too far to trade"),
        { x: (me.x + mate.x) / 2, y: (me.y + mate.y) / 2 }, "#d5eaff", true);
    }
  }

  function clearReelHold() {
    if (reelHoldTimer != null) {
      clearTimeout(reelHoldTimer);
      reelHoldTimer = null;
    }
  }

  function syncReelButtons() {
    if (elReel) {
      elReel.setAttribute("aria-pressed", String(reelOn));
      elReel.textContent = reelOn ? "Auto-reel: on" : "Auto-reel";
    }
    if (elLoopClip) {
      elLoopClip.setAttribute("aria-pressed", String(loopClip));
      elLoopClip.textContent = loopClip ? "Loop: on" : "Loop";
    }
  }

  function hideCoachCard() {
    if (elCoachCard) elCoachCard.hidden = true;
    hostEl.classList.toggle("coach-open", flashInspectMode);
  }

  function coachTakeaway(m) {
    const cat = momentCategory(m);
    const agent = m.agent || (R?.players?.[m.me]?.agent) || "";
    const agentPrefix = agent ? `${agent} · ` : "";
    if (cat === "spray") {
      return {
        tag: `${agentPrefix}Far spray · Clip ${index + 1} of ${moments.length}`,
        what: m.sentence,
        fix: "Release left-click after 5 bullets, take 2 steps to reset recoil, then burst again.",
      };
    }
    if (cat === "movement") {
      return {
        tag: `${agentPrefix}Moving shot 1 · Clip ${index + 1} of ${moments.length}`,
        what: m.sentence,
        fix: "Let your feet stop completely before firing bullet 1 so your first shot lands dead center.",
      };
    }
    if (cat === "flash" && flashLab) {
      const nearestFl = (flashLab.flashes || []).reduce((best, f) =>
        !best || Math.abs(f.t - m.t) < Math.abs(best.t - m.t) ? f : best, null);
      const alt = nearestFl?.alternative;
      const flKind = nearestFl?.kind || m.flash_kind || `${agent || "Agent"} flash`;
      const isPhoenix = /phoenix/i.test(flKind) || /phoenix/i.test(agent);
      const isSkye = /skye/i.test(flKind) || /skye/i.test(agent);
      const fallbackFix = isPhoenix
        ? "Phoenix Curveball pops in 0.6 s tight around the edge. Step closer to the corner and curve away from teammates."
        : isSkye
          ? "Guide the Skye bird high over teammates or pop it around cover so only enemies face the flash."
          : "Check who could peek when the flash popped. No alternative was verified for this throw.";
      return {
        tag: `${flKind} · Clip ${index + 1} of ${moments.length}`,
        what: nearestFl?.reason || m.sentence,
        fix: alt ? `Better KAY/O throw: ${alt.summary}` : fallbackFix,
        hasAlt: !!alt,
        flKind,
      };
    }
    if (cat === "untraded" || cat === "trade") {
      return {
        tag: `${agentPrefix}Solo macro · Clip ${index + 1} of ${moments.length}`,
        what: m.sentence,
        fix: "When up a man, stay within 12 m of a teammate or hold an off-angle until they can trade you.",
      };
    }
    if (cat === "entry") {
      return {
        tag: `${agentPrefix}Site entry · Clip ${index + 1} of ${moments.length}`,
        what: m.sentence,
        fix: "Wait 1–2 seconds for a teammate to reach the choke so your entry can be traded.",
      };
    }
    return {
      tag: `${agentPrefix}${m.source || "Key moment"} · Clip ${index + 1} of ${moments.length}`,
      what: m.sentence,
      fix: "Watch your spacing and crosshair height before taking this duel, then compare from your opponent's eyes.",
    };
  }

  function showCoachCard() {
    if (!elCoachCard || !moment || reference || quizOn || flashInspectMode) return;
    const info = coachTakeaway(moment);
    elCoachTag.textContent = info.tag;
    elCoachWhat.textContent = info.what;
    elCoachFix.textContent = info.fix;
    const cat = momentCategory(moment);
    const killerId = killerOfMoment();
    if (cat === "flash" && flashLab) {
      elCoachAction.hidden = false;
      elCoachAction.textContent = info.hasAlt ? "Watch better green throw" : "See throw in Orbit 3D";
      elCoachAction.onclick = async () => {
        elCoachAction.textContent = "Loading 3D throw...";
        const ok = await flashLab.openBestComparison(moment.t);
        if (!ok) {
          elCoachAction.textContent = "Open Flash Lab";
          flashLab.toggle(true, "grade");
        }
      };
    } else if (killerId) {
      elCoachAction.hidden = false;
      elCoachAction.textContent = pov === "killer" ? "Back to Your eyes" : `Watch ${name(killerId)}'s eyes`;
      elCoachAction.onclick = () => {
        elMomentPov.click();
        startClipPlayback();
      };
    } else {
      elCoachAction.hidden = true;
    }
    elCoachNext.textContent = index + 1 < moments.length ? "Got it → Next" : "Done · Replay first";
    elCoachCard.hidden = false;
    hostEl.classList.add("coach-open");
  }

  if (elCoachReplay) elCoachReplay.onclick = () => startClipPlayback();
  if (elCoachClose) elCoachClose.onclick = () => hideCoachCard();
  if (elCoachNext) {
    elCoachNext.onclick = () => {
      if (index + 1 < moments.length) openMoment(index + 1, { autoPlay: true }).catch(showError);
      else openMoment(0, { autoPlay: true }).catch(showError);
    };
  }

  function startClipPlayback() {
    if (!moment || !R) return;
    clearReelHold();
    if (flashInspectMode) {
      flashLab.clear3d();
      eyes = true;
      applyEyes();
    }
    hideCoachCard();
    const start = Math.max(R.start, game.source && moment.start != null ? moment.start : Math.min(moment.t - 1.8, R.end - 4));
    let end = Math.min(R.end, game.source && moment.end != null ? moment.end : moment.t + 1.4);
    const subj = viewpoint() || moment.me;
    const exit = exitEventFor(subj, start);
    if (exit && exit.t <= end) end = Math.min(end, exit.t + 0.7);
    clipStart = start;
    clipEnd = Math.max(start + 0.8, end);
    clipExit = exit;
    seek(start);
    playing = true;
    elClip.textContent = "Pause";
    setPauseReason("");
    frozenFrame = "";
  }

  function momentCategory(m) {
    if (!m) return "other";
    if (m.category) return m.category;
    const src = String(m.source || "");
    const hab = String(m.habit || "");
    if (hab === "flash" || /flash/i.test(src)) return "flash";
    if (hab === "far_spray" || m.bullets || /spray/i.test(src)) return "spray";
    if (hab === "moving_shot") return "movement";
    if (hab === "missed_trade" || hab === "untraded" || /trade/i.test(src)) return "trade";
    if (hab === "site_alone" || /entry/i.test(src)) return "entry";
    if (m.victim && m.victim === m.me) return "death";
    return "other";
  }

  function filteredMomentsFor(key) {
    if (key === "top") return allMoments.slice(0, topCount || allMoments.length);
    if (key === "all") return allMoments.slice();
    if (key.startsWith("agent:")) {
      const targetAgent = key.slice(6);
      return allMoments.filter((m) => (m.agent || "") === targetAgent);
    }
    return allMoments.filter((m) => momentCategory(m) === key);
  }

  function renderMomentFilters() {
    if (!elMomentFilters) return;
    if (allMoments.length <= 1) {
      elMomentFilters.hidden = true;
      return;
    }
    const labelsMap = {
      spray: "Far sprays",
      flash: "Flashes",
      movement: "Moving shot 1",
      untraded: "Untraded",
      trade: "Trades",
      death: "Deaths",
      entry: "Site entries",
    };
    const counts = new Map();
    for (const m of allMoments) {
      const c = momentCategory(m);
      counts.set(c, (counts.get(c) || 0) + 1);
    }
    const tabs = [];
    if (topCount > 0 && topCount < allMoments.length) {
      tabs.push(["top", `Top lesson (${topCount})`]);
    }
    tabs.push(["all", `All (${allMoments.length})`]);
    for (const key of ["spray", "flash", "untraded", "movement", "trade", "death", "entry"]) {
      const n = counts.get(key) || 0;
      if (n > 0 && n < allMoments.length) tabs.push([key, `${labelsMap[key]} (${n})`]);
    }
    const agentCounts = new Map();
    for (const m of allMoments) {
      if (m.agent) agentCounts.set(m.agent, (agentCounts.get(m.agent) || 0) + 1);
    }
    if (agentCounts.size >= 2) {
      for (const [ag, n] of [...agentCounts.entries()].sort((a, b) => b[1] - a[1])) {
        tabs.push([`agent:${ag}`, `${ag} (${n})`]);
      }
    }
    if (tabs.length <= 1) {
      elMomentFilters.hidden = true;
      return;
    }
    elMomentFilters.hidden = false;
    elMomentFilters.textContent = "";
    const frag = document.createDocumentFragment();
    for (const [key, label] of tabs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "filter-pill" + (key === activeFilter ? " active" : "");
      btn.textContent = label;
      btn.onclick = () => {
        if (key === activeFilter) return;
        const nextList = filteredMomentsFor(key);
        if (!nextList.length) return;
        const keepAuto = playing || reelOn;
        activeFilter = key;
        moments = nextList;
        renderMomentFilters();
        openMoment(0, { autoPlay: keepAuto }).catch(showError);
      };
      frag.appendChild(btn);
    }
    elMomentFilters.appendChild(frag);
  }

  let firstFramePending = false;
  function showError(e) {
    const detail = e?.message || String(e || 'Unknown error');
    if (options.playlist) return options.playlist()?.onError(detail);
    if (opening && !R) {
      opening.fail?.("Could not open 3D view", detail);
    } else {
      opening?.finish();
    }
    $("msg").textContent = "Could not load this replay: " + detail;
  }
  function setMode(active) {
    clearReelHold();
    hostEl.classList.toggle("moments", active);
    hostEl.classList.toggle("focus-clean", active && !game.source);
    for (const el of ["story", "moment-nav", "diagram"]) $(el).hidden = !active;
    if (game.source && !active && moments.length) {
      $("moment-nav").hidden = false;
      renderMomentStrip();
    }
    $("mode").hidden = !moments.length || (!active && typeof options.onOpenStudy === "function");
    $("mode").textContent = active ? "Full round" : "Key moments";
    controls.enabled = flashInspectMode || !active;
    playing = false; hasFollowPos = false;
    setPlayButton(false); elClip.textContent = "Replay slow";
    if (!active) hideCoachCard();
    frozenFrame = "";
    if (!active) {
      reelOn = false;
      loopClip = false;
      syncReelButtons();
      if (flashInspectMode) flashLab.clear3d();
      // Leaving your eyes for the full round: orbit around a point just ahead of where you were looking.
      if (moment && eyes) controls.target.copy(camera.position).add(camera.getWorldDirection(new THREE.Vector3()).multiplyScalar(5));
      moment = null; pov = "me"; customPov = null; cut.n.value = 0; setPauseReason(""); applyEyes();
    }
    light();
  }

  function renderMomentStrip() {
    if (!elMomentStrip) return;
    elMomentStrip.textContent = "";
    if (!moments.length) return;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < moments.length; i++) {
      const m = moments[i];
      const btn = document.createElement("button");
      btn.type = "button";
      const selected = i === index && (!game.source || moment || Math.abs(T - m.t) < 0.001);
      btn.className = "clip-pill" + (selected ? " active" : "");
      if (selected) btn.setAttribute("aria-current", "true");
      btn.dataset.i = String(i);
      if (game.source) {
        btn.textContent = [clock(m.t), m.kind?.toUpperCase(), name(m.me)].filter(Boolean).join(" · ");
        btn.title = m.sentence || btn.textContent;
        btn.onclick = () => {
          if (moment) { openMoment(i, { autoPlay: playing || reelOn }).catch(showError); return; }
          index = i;
          seek(m.t);
          if (m.me && actors.has(m.me)) {
            follow = m.me;
            $("follow").value = follow;
            eyes = true;
            hasFollowPos = false;
            applyEyes();
          }
          renderMomentStrip();
        };
        frag.appendChild(btn);
        continue;
      }
      const shortTag = m.source ? String(m.source).split("·")[0].trim() : "";
      const agentTag = m.agent ? ` · ${m.agent}` : "";
      const pillText = m.agent && m.map
        ? `${i + 1} · ${m.map} · ${m.agent} R${m.round + 1}`
        : (shortTag && shortTag.length <= 14
            ? `${i + 1} · R${m.round + 1} · ${shortTag}${agentTag}`
            : `${i + 1} · R${m.round + 1}${agentTag}`);
      btn.textContent = pillText;
      btn.title = `${m.source || "Moment"} · Round ${m.round + 1} at ${clock(m.t)}`;
      btn.onclick = () => openMoment(i, { autoPlay: playing || reelOn }).catch(showError);
      frag.appendChild(btn);
    }
    elMomentStrip.appendChild(frag);
    const activePill = elMomentStrip.querySelector(".clip-pill.active");
    activePill?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  function prefetchAdjacentMoments(i) {
    if (!game.prefetchRound) return;
    for (const ni of [i + 1, i + 2, i + 3, i - 1]) {
      const m = moments[ni];
      if (!m) continue;
      const targetMatch = m.match_id || matchId;
      if (targetMatch && (targetMatch !== matchId || m.round !== R?.round)) {
        game.prefetchRound(targetMatch, m.round);
      }
    }
  }

  async function openMoment(i, opts = {}) {
    if (i < 0 || i >= moments.length) return;
    clearReelHold();
    hideCoachCard();
    if (flashInspectMode) flashLab.clear3d();
    const token = ++openSeq;
    const chosen = moments[i];
    index = i;
    renderMomentStrip();
    try {
      const other = chosen.match_id && chosen.match_id !== matchId;
      if (other) matchId = chosen.match_id;
      if (other || R?.round !== chosen.round) await loadRound(chosen.round);
      if (token !== openSeq) return;
      index = i; moment = chosen; pov = "me"; customPov = null; follow = null; $("follow").value = "";
      observerHud.resetManualFight();
      setMode(true); seek(moment.t); applyEyes();
      $("credit").textContent = moment.source + (moment.aim ? " · Spot " : " · Clip ") + (i + 1) + " of " + moments.length + (lesson && moment.habit === lesson.habit ? " · Biggest cost this game: " + lesson.label.toLowerCase() + ", " + lesson.rounds.toFixed(2) + " rounds" : "");
      $("all").hidden = moments.length === allMoments.length;
      $("sentence").textContent = clock(moment.t) + "  " + moment.sentence;
      const names = Object.keys(moment.positions).map(id => (id === moment.me ? "You, " : "") + name(id));
      diagram.setAttribute("role", "img");
      diagram.setAttribute("aria-label", names.join("; ") + (moment.mate ? ". Nearest teammate: " + moment.distance_m.toFixed(1) + " metres." : ""));
      renderMomentFilters();
      renderMomentStrip();
      syncReelButtons();
      resize();
      if (quizOn) {
        setPauseReason("");
        armQuiz(true);
      } else if (opts.autoPlay || reelOn) {
        startClipPlayback();
      } else {
        setPauseReason("");
        showCoachCard();
      }
      // Prefetch next 3 clips + previous clip in the background so switching feels instant.
      prefetchAdjacentMoments(i);
    } finally {
      if (token === openSeq) {
        $("prev").disabled = index === 0; $("next").disabled = index === moments.length - 1;
        elClip.disabled = $("mode").disabled = false;
      }
    }
  }
  $("prev").onclick = () => openMoment(index - 1, { autoPlay: playing || reelOn }).catch(showError);
  $("all").onclick = () => {
    activeFilter = "all";
    moments = allMoments;
    renderMomentFilters();
    openMoment(Math.max(0, moments.indexOf(moment)), { autoPlay: playing || reelOn }).catch(showError);
  };
  $("next").onclick = () => openMoment(index + 1, { autoPlay: playing || reelOn }).catch(showError);
  $("mode").onclick = () => { if (moment) { setMode(false); } else openMoment(index).catch(showError); };
  elRoundEyes.onclick = elEyes.onclick = () => {
    if (csgoReplay && !moment && !follow && lastFollow) {
      follow = lastFollow;
      $("follow").value = follow;
    }
    eyes = !eyes;
    overview = csgoReplay && !eyes && !moment && !!follow;
    if (!eyes && !csgoReplay) { pov = "me"; customPov = null; }
    if (!eyes && csgoReplay && !quizOn) {
      xrayOn = true;
      observerHud.toggleRadar(true);
    }
    applyEyes();
  };
  elPunch.onclick = () => {
    punchOn = !punchOn;
    elPunch.setAttribute("aria-pressed", String(punchOn));
    frozenFrame = "";
  };
  elMomentPov.onclick = () => {
    if (!killerOfMoment()) return;
    if (eyes && pov === "killer") {
      pov = "me";
      customPov = null;
    } else {
      eyes = true;
      pov = "killer";
      customPov = null;
    }
    applyEyes();
  };
  elBtnXray.onclick = () => {
    if (reference) return;
    xrayOn = !xrayOn;
    syncObserverButtons();
    frozenFrame = "";
  };
  elBtnPip.onclick = () => {
    if (reference || !viewpoint() || !activePipTarget) return;
    pipOn = !pipOn;
    if (!pipOn) hidePipOverlay();
    syncObserverButtons();
    frozenFrame = "";
  };
  elPipFrame.onclick = () => {
    if (!activePipTarget || !R) return;
    const next = activePipTarget;
    if (moment) {
      if (next === moment.me) {
        pov = "me";
        customPov = null;
      } else {
        pov = "killer";
        customPov = next;
      }
      eyes = true;
    } else {
      follow = next;
      $("follow").value = follow;
      eyes = true;
      hasFollowPos = false;
    }
    applyEyes();
  };
  elRoundPov.onclick = () => {
    if (!roundKiller || !meP) return;
    if (eyes && follow === roundKiller) {
      follow = meP;
    } else {
      follow = roundKiller;
      eyes = true;
    }
    $("follow").value = follow || "";
    hasFollowPos = false;
    applyEyes();
  };
  elSlow.onchange = () => { frozenFrame = ""; };
  elClip.onclick = () => {
    if (playing || reelHoldTimer != null) {
      clearReelHold();
      if (reelOn) { reelOn = false; syncReelButtons(); }
      playing = false;
      elClip.textContent = "Replay slow";
      setPauseReason("");
      showCoachCard();
      return;
    }
    startClipPlayback();
  };
  if (elReel) {
    elReel.onclick = () => {
      if (!moment || !moments.length) return;
      reelOn = !reelOn;
      if (reelOn) {
        loopClip = false;
        syncReelButtons();
        if (!playing) startClipPlayback();
      } else {
        clearReelHold();
        syncReelButtons();
        if (!playing) setPauseReason("Reel paused · Space to play 5 s · G to resume reel");
      }
    };
  }
  if (elLoopClip) {
    elLoopClip.onclick = () => {
      if (!moment) return;
      loopClip = !loopClip;
      if (loopClip) {
        reelOn = false;
        clearReelHold();
        if (!playing) startClipPlayback();
      }
      syncReelButtons();
    };
  }

  async function ensureStudyInstance() {
    if (studyInstance) return studyInstance;
    const [{ createStudy }, { createStudyScene }, { createFlashVisual }] = await Promise.all([
      import("./fight-study.js"), import("./study-scene.js"), import("./flash-visual.js"),
    ]);
    if (disposed) return null;
    if (!flashVisual) flashVisual = createFlashVisual(THREE, fx, setW);
    studyInstance = createStudy({
      qs, stage, hostEl, signal: lifecycle.signal, onBack: options.onBack, onToggleFullTools: options.onToggleFullTools, onShare: options.onShare,
      playlist: options.playlist, initialClip: options.initialClip,
      visual: createStudyScene({scene, camera, W, controls, walls: () => map.walls}),
      async load(n) {
        await loadRound(n);
        if (qs.has("trial")) opening?.advance(4,"Preparing the flash comparison","Checking the flight and player viewpoints");
        if (disposed) return;
        const current = R;
        if (n + 1 < R.rounds.length && !navigator.connection?.saveData) {
          map.details.then(() => {
            if (R === current && !document.hidden) game.prefetchRound(matchId, n + 1);
          });
        }
        observerHud.toggleRadar(false);
        resize();
        return R;
      },
      compare({ end, stop, opponent, eye }) {
        if (!map.solid || !map.walls.length) return null;
        const target = opponent.clone().add(eye);
        const blocked = point => {
          const from = point.clone().add(eye);
          const delta = target.clone().sub(from);
          const ray = new THREE.Raycaster(from, delta.normalize(), 0.01, from.distanceTo(target) - 0.01);
          return !!ray.intersectObjects(map.walls, false).length;
        };
        return { before: blocked(end), after: blocked(stop) };
      },
      time: () => T, isPlaying: () => playing,
      play(on) { playing = on; setPlayButton(playing); frozenFrame = ""; },
      seek, rate(value) { speed = value; },
      invalidate() { frozenFrame = ""; },
      view(player) {
        follow = player;
        eyes = !!player;
        overview = false;
        camera.up.set(0, 1, 0);
        applyEyes();
        controls.enabled = false;
      },
    });
    return studyInstance;
  }

  async function setViewerMode(nextMode) {
    if (disposed || game.source || !R) return;
    const seq = ++modeSeq;
    const wantStudy = nextMode === "study";
    if (wantStudy === studying) {
      if (!wantStudy && nextMode === "lab" && flashLab && !flashLab.isOpen) flashLab.toggle(true, "lab");
      return;
    }
    const keepT = T;
    const keepPlaying = playing;
    if (wantStudy) {
      savedReplayPrefs = {
        xrayOn,
        pipOn,
        names: elNames.checked,
        calls: elCalls.checked,
        radarOn: observerHud.radarOn,
        intelOn: observerHud.intelOn,
      };
      if (flashLab?.isOpen) flashLab.toggle(false);
      if (quizOn) setQuizMode(false);
      observerHud.toggleRadar(false);
      observerHud.toggleIntel(false);
      xrayOn = pipOn = false;
      elNames.checked = elCalls.checked = false;
      const inst = await ensureStudyInstance();
      if (!inst || disposed || seq !== modeSeq) return;
      studying = true;
      study = inst;
      hostEl.classList.add("study");
      syncDrawerUI();
      study.activate(R, { t: keepT, playing: keepPlaying });
      resize();
      frozenFrame = "";
    } else {
      study?.deactivate();
      study = null;
      studying = false;
      hostEl.classList.remove("study");
      if (savedReplayPrefs) {
        xrayOn = savedReplayPrefs.xrayOn;
        pipOn = savedReplayPrefs.pipOn;
        elNames.checked = savedReplayPrefs.names;
        elCalls.checked = savedReplayPrefs.calls;
        observerHud.toggleRadar(savedReplayPrefs.radarOn);
        observerHud.toggleIntel(savedReplayPrefs.intelOn);
        savedReplayPrefs = null;
      } else {
        elNames.checked = elCalls.checked = true;
        observerHud.toggleRadar(window.innerWidth >= 840);
      }
      controls.enabled = true;
      eyes = true;
      applyEyes();
      seek(keepT);
      playing = keepPlaying;
      setPlayButton(playing);
      if (flashLab) {
        flashLab.setRound(R);
        if (nextMode === "lab" && !flashLab.isOpen) flashLab.toggle(true, "lab");
      }
      syncObserverButtons();
      syncDrawerUI();
      resize();
      frozenFrame = "";
    }
  }

  async function start() {
    if (studying) {
      hostEl.classList.add("study");
      xrayOn = pipOn = quizOn = false;
      elNames.checked = elCalls.checked = false;
      study = await ensureStudyInstance();
      if (!study || disposed) return;
      if (autoStudy) {
        const { moments } = await game.moments(matchId, qs);
        if (disposed) return;
        const first = moments?.find(m => m.killer && m.victim && m.killer !== m.victim &&
          m.positions?.[m.killer] && m.positions?.[m.victim]);
        if (first) qs.set("round", String(first.round));
      }
      await study.start();
      resize();
      return;
    }
    if (guided) {
      hostEl.classList.add("guided");
      resize();
      xrayOn = false;
      const { flashCourse } = await game.flashLessons();
      if (disposed) return;
      guide = await flashCourse({
        async load(id, round) {
          playing = false;
          matchId = id;
          await loadRound(round);
          setMode(false);
          return R;
        },
        view(player, t, rate) {
          eyes = true;
          follow = player;
          seek(t);
          applyEyes();
          playing = rate > 0;
          speed = rate || 1;
        },
      });
      if (disposed) return;
      return guide.start();
    }
    opening?.advance(2,"Reading the recording","Finding rounds and key moments");
    const data = await game.moments(matchId, qs);
    if (disposed) return;
    if (data.title) $("title").textContent = data.title;
    if (data.message) { $("msg").textContent = data.message; return; }
    allMoments = data.moments;
    lesson = data.lesson;
    topCount = data.top || allMoments.length;
    activeFilter = topCount < allMoments.length ? "top" : "all";
    moments = filteredMomentsFor(activeFilter);
    if (data.index != null) return openMoment(data.index, { autoPlay: autoPlayOnOpen });
    const n = Number(qs.get("round")), t = Number(qs.get("t"));
    if (!game.source && !qs.has("round") && moments.length) return openMoment(0, { autoPlay: autoPlayOnOpen });
    if (!embed && qs.has("t") && qs.get("view") !== "round") {
      // A link may point past the top few: search every moment, and show them all if it does.
      const i = linkedMoment(allMoments, n, t);
      if (i >= 0) {
        if (i >= moments.length) { activeFilter = "all"; moments = allMoments; }
        return openMoment(i);
      }
    }
    await loadRound(game.source && !qs.has("round") ? undefined : n);
    if (disposed) return;
    setMode(false);
    if (autoPlayOnOpen && !embed) elPlay.click();
    if (game.expectMoments && !qs.has("round") && !moments.length) $("msg").textContent = "There are no measured moments for this game yet.";
  }

  // ---------- controls ----------
  elPlay.onclick = () => {
    if (!R) return;
    if (T >= R.end) seek(R.start);
    playing = !playing;
    setPlayButton(playing);
    setPauseReason(playing ? "" : "Paused · Space to resume");
  };
  if (elPrevEv) elPrevEv.onclick = () => jumpEvent(-1);
  if (elNextEv) elNextEv.onclick = () => jumpEvent(1);
  if (elBarAudio) {
    elBarAudio.onclick = () => {
      replayAudio.toggle();
      syncBarAudio();
    };
  }
  if (elBarLoop) {
    elBarLoop.onclick = () => {
      loopRound = !loopRound;
      elBarLoop.setAttribute("aria-pressed", String(loopRound));
    };
  }
  if (elBarExpand) {
    elBarExpand.onclick = () => {
      const exp = hostEl.classList.toggle("expanded");
      elBarExpand.setAttribute("aria-pressed", String(exp));
      resize();
    };
  }
  if (elSeekWrap && elSeekTip) {
    const updateTip = (clientX) => {
      if (!R) { elSeekTip.hidden = true; return; }
      const rect = elSeekWrap.getBoundingClientRect();
      if (!rect.width) return;
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const hoverT = (R.start ?? 0) + frac * Math.max(0.01, (R.end ?? 1) - (R.start ?? 0));
      const events = observerHud.timelineEvents || [];
      let near = null;
      let bestDt = 1.6;
      for (let i = 0; i < events.length; i++) {
        const dt = Math.abs(events[i].t - hoverT);
        if (dt < bestDt) { bestDt = dt; near = events[i]; }
      }
      const desc = near ? near.title.replace(/^\d+:\d+\s*·\s*/, "") : "";
      elSeekTip.textContent = desc ? `${clockPrecise(hoverT)} · ${desc}` : clockPrecise(hoverT);
      elSeekTip.style.left = `${(frac * 100).toFixed(2)}%`;
      elSeekTip.hidden = false;
    };
    elSeekWrap.addEventListener("pointermove", (e) => updateTip(e.clientX), { signal: lifecycle.signal });
    elSeekWrap.addEventListener("pointerleave", () => { if (!scrubbing) elSeekTip.hidden = true; }, { signal: lifecycle.signal });
  }
  if (elHudDeathRw) {
    elHudDeathRw.onclick = () => {
      const targetT = Number(elHudDeathRw.dataset.t);
      if (Number.isFinite(targetT)) {
        deathPausedKey = "";
        seek(targetT);
        playing = true;
        setPlayButton(true);
        frozenFrame = "";
      }
    };
  }
  if (elHudDeathKiller) {
    elHudDeathKiller.onclick = () => {
      const kId = elHudDeathKiller.dataset.killer;
      const targetT = Number(elHudDeathKiller.dataset.t);
      if (!kId || !R?.tracks?.[kId]?.length) return;
      deathPausedKey = "";
      if (moment) {
        pov = "killer";
        customPov = kId;
        eyes = true;
      } else {
        follow = kId;
        $("follow").value = follow;
        eyes = true;
        hasFollowPos = false;
      }
      applyEyes();
      if (Number.isFinite(targetT)) seek(targetT);
      playing = true;
      setPlayButton(true);
      frozenFrame = "";
    };
  }
  $("rw3").onclick = () => {
    if (!R) return;
    playing = false;
    setPlayButton(false);
    seek(T - 3);
    setPauseReason(`Paused at ${clockPrecise(T)} · Space to play`);
  };
  $("step-back").onclick = () => stepBy(-0.1);
  $("step-fwd").onclick = () => stepBy(0.1);
  $("speed").onchange = (e) => { speed = Number(e.target.value); e.target.blur(); };
  elSeek.addEventListener("pointerdown", () => { scrubbing = true; }, { signal: lifecycle.signal });
  addEventListener("pointerup", () => {
    if (scrubbing) {
      scrubbing = false;
      if (elSeekTip) elSeekTip.hidden = true;
      elSeek.blur();
    }
  }, { signal: lifecycle.signal });
  elSeek.oninput = (e) => {
    if (!R) return;
    if (playing) {
      playing = false;
      setPlayButton(false);
    }
    seek(Number(e.target.value));
    setPauseReason(`Paused at ${clockPrecise(T)} · Space to play`);
  };
  $("round").onchange = (e) => {
    const n = Number(e.target.value);
    if (studying && study) {
      study.openRound(n);
      e.target.blur();
      return;
    }
    if (game.source) {
      const row = R.rounds.find(r => r.n === n);
      chooseRound({ id: row.id || matchId, round: n, map: R.map });
      e.target.blur();
    } else {
      loadRound(n).catch(showError);
      e.target.blur();
    }
  };
  $("follow").onchange = (e) => {
    follow = e.target.value || null;
    if (csgoReplay && !follow) eyes = false;
    overview = false;
    hasFollowPos = false;
    applyEyes();
    e.target.blur();
  };
  addEventListener("keydown", (e) => {
    if (guided || studying) return;
    if ($("round-picker")?.open) return;
    if (e.key === "Escape") {
      if (flashInspectMode) {
        e.preventDefault();
        flashLab.clear3d();
        flashInspectMode = false;
        resetOrbitDefaults();
        eyes = true;
        applyEyes();
        if (moment && !playing && !quizOn) showCoachCard();
        return;
      }
      if (drawerOpen) { e.preventDefault(); closeDrawer(); return; }
      if (hostEl.classList.contains("expanded")) {
        e.preventDefault();
        hostEl.classList.remove("expanded");
        elBarExpand?.setAttribute("aria-pressed", "false");
        resize();
        return;
      }
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT") return;
    if (!reference) {
      const k = e.key.toLowerCase();
      if (flashLab && k === "f") { e.preventDefault(); flashLab.toggle(); frozenFrame = ""; return; }
      if (k === "t" && flashLab?.isOpen) { e.preventDefault(); flashLab.runLabSimulate(); return; }
    }
    if (!R) return;
    if ((game.source || observerHud.hasRoster) && /^[0-9]$/.test(e.key)) {
      e.preventDefault();
      observerHud.selectSlot(e.key);
      return;
    }
    if (e.key === "," || e.code === "Comma") { e.preventDefault(); stepBy(-0.1); return; }
    if (e.key === "." || e.code === "Period") { e.preventDefault(); stepBy(0.1); return; }
    if (!reference) {
      const k = e.key.toLowerCase();
      if (k === "o" && csgoReplay && (moment || follow || lastFollow)) {
        e.preventDefault();
        if (!e.repeat) elRoundEyes.click();
        return;
      }
      if (k === "x") { e.preventDefault(); elBtnXray?.click(); return; }
      if (k === "m") { e.preventDefault(); observerHud.toggleRadar(); frozenFrame = ""; return; }
      if (k === "i") { e.preventDefault(); observerHud.toggleIntel(); frozenFrame = ""; return; }
      if (k === "p") { e.preventDefault(); elBtnPip?.click(); return; }
      if (k === "q") { e.preventDefault(); setQuizMode(!quizOn); return; }
      if (k === "r" && quizOn && !quizRevealed) { e.preventDefault(); revealQuiz(); return; }
      if (k === "a") { e.preventDefault(); replayAudio.toggle(); syncBarAudio(); return; }
      if (k === "l" && !moment && elBarLoop) { e.preventDefault(); elBarLoop.click(); return; }
      if (k === "n" && options.notesEnabled) {
        e.preventDefault();
        if (drawerOpen && drawerTab === "notes") closeDrawer();
        else {
          openDrawer("notes");
          hostEl.querySelector("#note-text")?.focus();
        }
        return;
      }
    }
    if (e.target.closest?.("button,summary,a") && !e.target.closest(".player-card")) return;
    if (moment) {
      const mk = e.key.toLowerCase();
      if (e.key === "Enter" && elCoachCard && !elCoachCard.hidden) {
        e.preventDefault();
        elCoachNext?.click();
        return;
      }
      if (e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        if (idx < moments.length) { e.preventDefault(); openMoment(idx, { autoPlay: playing || reelOn }).catch(showError); return; }
      }
      if (e.code === "Space" && e.shiftKey) { e.preventDefault(); elReel?.click(); return; }
      if (mk === "g") { e.preventDefault(); elReel?.click(); return; }
      if (mk === "l") { e.preventDefault(); elLoopClip?.click(); return; }
      if (mk === "v") { e.preventDefault(); elSlow.checked = !elSlow.checked; frozenFrame = ""; return; }
      if (mk === "e") {
        e.preventDefault();
        if (!eyes) { elEyes.click(); }
        else if (killerOfMoment()) { elMomentPov.click(); }
        else { elEyes.click(); }
        return;
      }
      if (e.code === "Space") { e.preventDefault(); elClip.click(); return; }
      if (e.code === "ArrowLeft" || mk === "j") { e.preventDefault(); $("prev").click(); return; }
      if (e.code === "ArrowRight" || mk === "k") { e.preventDefault(); $("next").click(); return; }
      return;
    }
    if (e.key.toLowerCase() === "e" && !reference) {
      e.preventDefault();
      if (roundKiller && eyes) elRoundPov.click();
      else elRoundEyes.click();
      return;
    }
    if (e.code === "Space") { e.preventDefault(); elPlay.click(); }
    if (e.code === "ArrowLeft") { e.preventDefault(); if (e.shiftKey) stepBy(-0.1); else jumpEvent(-1); }
    if (e.code === "ArrowRight") { e.preventDefault(); if (e.shiftKey) stepBy(0.1); else jumpEvent(1); }
  }, { signal: lifecycle.signal });

  if (reference) {
    hostEl.classList.add("reference");
    controls.enabled = false;
    controls.disconnect();
    const pose = (value, drawNow = true) => {
      const { eye, angles, verticalFov } = game.sourceCamera(value);
      camera.position.copy(W(...eye));
      camera.lookAt(camera.position.clone().add(dir(...angles)));
      camera.fov = verticalFov;
      camera.updateProjectionMatrix();
      for (const update of beforeCamera) update();
      if (drawNow) draw();
    };
    // The headless runner reuses the decoded map and reads the canvas in the same
    // task as the draw. This avoids a fixed wait and preserveDrawingBuffer.
    window.kayo3d.reference = (async () => {
      await map.load({ map: qs.get("map"), tracks: {} });
      resize();
      pose(qs.get("cam"));
      redrawReference = draw;
      return {
        pose,
        png(skyOnly = false) {
          draw(skyOnly);
          return renderer.domElement.toDataURL("image/png");
        },
      };
    })();
    window.kayo3d.reference.catch(showError);
    return;
  }
  if (game.csgo) {
    $("browse-rounds").hidden = false;
    $("browse-rounds").onclick = () => {
      for (const btn of $("round-list").querySelectorAll("button")) btn.setAttribute("aria-current", String(btn.dataset.id === matchId));
      $("round-picker").showModal();
    };
    listRounds().catch(e => { $("round-list").textContent = e.message; });
  }
  resize();
  animId = requestAnimationFrame(frame);
  const standaloneMap = !guided && !matchId && !game.hasTour?.(qs) ? qs.get("map") : null;
  if (standaloneMap) {
    hostEl.classList.add("map-only");
    (async () => {
      opening?.advance(2, `Loading ${standaloneMap}`, "Streaming 3D map geometry");
      $("title").textContent = game.source ? `${standaloneMap} · 3D Map` : `${standaloneMap} · 3D Flash Lab`;
      $("round").hidden = true;
      $("study-link").hidden = true;
      await map.load({ map: standaloneMap, tracks: {} });
      if (disposed) return;
      scene.updateMatrixWorld();
      const center = map.center || new THREE.Vector3(0, 2, 0);
      controls.target.copy(center);
      camera.position.set(center.x + 18, center.y + 18, center.z + 18);
      controls.update();
      if (flashLab && !game.source) {
        flashLab.setRound(
          { map: standaloneMap, round: -1, players: {}, tracks: {}, flashes: [] },
          { autoThrowId: qs.get("throw") || null },
        );
        openDrawer("flash");
        resize();
        if (map.solid && map.walls.length) {
          sandbox = sandboxView({
            camera, controls, map, stage, gestures, cut, eyeHeight: BODY + EYE,
            fov: eyesFov, reset: flashLab.clearPreview,
          });
          flashLab.clearPreview();
        }
      } else {
        syncDrawerUI();
      }
      $("msg").textContent = "";
      opening?.finish();
    })().catch((err) => { if (!disposed) showError(err); });
  } else if (!guided && !matchId && !game.hasTour?.(qs)) {
    hostEl.classList.add("map-only");
    $("msg").innerHTML = `Open a round from Tape or choose a 3D map.`;
    opening?.finish();
  } else start().then(() => {
    if (!opening || disposed) return;
    if (!R) { opening.finish(); return; }
    opening.advance(5,"Drawing the first frame","Preparing playback");
    firstFramePending = true;
    frozenFrame = "";
  }).catch((err) => { if (!disposed) showError(err); });

  const kayo3dHandle = window.kayo3d;
  function dispose() {
    if (disposed) return;
    disposed = true;
    loadSeq++;
    modeSeq++;
    lifecycle.abort();
    stageResizeObserver.disconnect();
    if (animId) cancelAnimationFrame(animId);
    if (reelHoldTimer) clearTimeout(reelHoldTimer);
    if (window.kayo3d === kayo3dHandle) delete window.kayo3d;
    try { studyInstance?.deactivate?.(); } catch {}
    try { map?.dispose?.(); } catch {}
    try { sourceFx?.dispose?.(); } catch {}
    sandbox?.dispose();
    try { flashLab?.dispose?.(); } catch {}
    try {
      scene.traverse((o) => {
        o.geometry?.dispose?.();
        for (const m of [o.material].flat()) m?.dispose?.();
      });
    } catch {}
    try { worldGlowTex.dispose(); } catch {}
    try { controls.dispose(); } catch {}
    try { replayAudio?.dispose?.(); } catch {}
    try {
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    } catch {}
    if (createdHudSpeed && elHudSpeed) elHudSpeed.remove();
    hostEl.querySelector("#fs-shell")?.remove();
    hostEl.classList.remove("study", "moments", "guided", "gotv", "embed", "embed-roster", "reference", "focus-clean", "coach-open", "map-only", "quiz-hidden", "drawer-open", "expanded");
  }
  dispose.reviewClip = () => study?.reviewClip();
  dispose.dispose = dispose;
  dispose.setViewerMode = setViewerMode;
  dispose.getShareState = () => {
    if (study && studying) return study.getShareState();
    return {
      round: R?.round ?? 0,
      t: Number(T.toFixed(2)),
      mode: flashLab?.isOpen && flashLab?.tab === "lab" ? "lab" : "round",
    };
  };
  dispose.seek = seek;
  dispose.jumpTo = async (roundNum, tSec) => {
    if (disposed) return;
    const targetRound = Number(roundNum);
    const targetT = Number(tSec);
    if (moment) setMode(false);
    if (R && Number.isInteger(targetRound) && targetRound !== R.round) {
      await loadRound(targetRound);
      if (disposed) return;
    }
    if (R && Number.isFinite(targetT)) {
      playing = false;
      setPlayButton(false);
      seek(targetT);
      setPauseReason(`Jumped to ${clockPrecise(T)} · Space to play`);
    }
  };
  dispose.play = (on) => {
    if (!R) return;
    playing = !!on;
    setPlayButton(playing);
    frozenFrame = "";
  };
  return dispose;
}
