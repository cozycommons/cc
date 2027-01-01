import { ORDER, WORLD_FX } from "./replay-layers.js";
import { mergeArms } from "./csgo-models.js";
import { boltCycle, drawDuration, verticalFov } from "./source-replay.js";
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

// Parts use +X forward, +Y up and +Z to the shooter's right.
function paint(g, color) {
  const c = new THREE.Color(color);
  const n = g.attributes.position.count;
  const rgb = new Float32Array(n * 3);
  for (let i = 0; i < rgb.length; i += 3) c.toArray(rgb, i);
  g.setAttribute("color", new THREE.BufferAttribute(rgb, 3));
  return g;
}

function box(xyz, size, color, tiltZ = 0, tiltY = 0, tiltX = 0) {
  const g = new THREE.BoxGeometry(size[0], size[1], size[2]);
  if (tiltX) g.rotateX(tiltX);
  if (tiltY) g.rotateY(tiltY);
  if (tiltZ) g.rotateZ(tiltZ);
  g.translate(xyz[0], xyz[1], xyz[2]);
  return paint(g, color);
}

function oval(xyz, size, color, tiltZ = 0, segs = 12) {
  const g = new THREE.SphereGeometry(0.5, segs, Math.max(8, Math.round(segs * 0.75)));
  g.scale(size[0], size[1], size[2]);
  if (tiltZ) g.rotateZ(tiltZ);
  g.translate(xyz[0], xyz[1], xyz[2]);
  return paint(g, color);
}

// Cylinder along Y by default; pass axis = "x" for barrels/suppressors/scopes along +X.
function cyl(xyz, rTop, rBot, len, color, axis = "y", tiltZ = 0, segs = 12) {
  const g = new THREE.CylinderGeometry(rTop, rBot, len, segs);
  if (axis === "x") g.rotateZ(-Math.PI / 2);
  else if (axis === "z") g.rotateX(Math.PI / 2);
  if (tiltZ) g.rotateZ(tiltZ);
  g.translate(xyz[0], xyz[1], xyz[2]);
  return paint(g, color);
}

const GUNMETAL = 0x353f4c;
const RECEIVER = 0x222a34;
const DARK = 0x151a22;
const POLYMER = 0x1e242d;
const RAIL = 0x586676;
const STEEL_HI = 0x8090a2;
const WOOD = 0x5b3f2b;
const GLOVE = 0x2b323d;
const SLEEVE = 0x1e242d;
const CUFF = 0x303945;
const OPTIC_GLASS = 0x43d4e8;

const AGENT_ACCENTS = {
  "kay/o": 0x4ef6ff,
  kayo: 0x4ef6ff,
  skye: 0x43d98c,
  jett: 0x7ad7ff,
  omen: 0x9b6dff,
  reyna: 0xe855c5,
  sage: 0x4ee8b8,
  phoenix: 0xff9f38,
  sova: 0x5c8eff,
  viper: 0x76e84b,
  killjoy: 0xf5d442,
  cypher: 0xdce4ee,
  brimstone: 0xe87b35,
  breach: 0xd96e34,
  raze: 0xff8b3d,
  yoru: 0x5a7dff,
  astra: 0xb56bff,
  chamber: 0xe6be6a,
  neon: 0x3bc4ff,
  fade: 0xc25478,
  harbor: 0x33c9c9,
  gekko: 0xa8eb3b,
  deadlock: 0x9fc2de,
  iso: 0xa878ff,
  clove: 0xf078b8,
  vyse: 0xb896e8,
  tejo: 0xe09c48,
  waylay: 0xf2d06b,
};

function agentAccent(agent, fallbackColor, me) {
  if (agent) {
    const key = String(agent).trim().toLowerCase();
    if (AGENT_ACCENTS[key] !== undefined) return AGENT_ACCENTS[key];
  }
  return me ? 0x6efce8 : fallbackColor;
}

const bodyMaterialBase = new THREE.MeshStandardMaterial({
  vertexColors: true,
  roughness: 0.78,
  metalness: 0.06,
});

const weaponMaterial = new THREE.MeshStandardMaterial({
  vertexColors: true,
  roughness: 0.56,
  metalness: 0.28,
  emissive: 0x11161c,
});

let sharedShadowMat = null;
function groundShadowMaterial() {
  if (sharedShadowMat) return sharedShadowMat;
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(32, 32, 4, 32, 32, 30);
  grad.addColorStop(0, "rgba(0, 0, 0, 0.55)");
  grad.addColorStop(0.55, "rgba(0, 0, 0, 0.28)");
  grad.addColorStop(1, "rgba(0, 0, 0, 0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  sharedShadowMat = new THREE.MeshBasicMaterial({
    map: tex,
    ...WORLD_FX,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  return sharedShadowMat;
}

const shadowGeo = new THREE.PlaneGeometry(0.92, 0.92);
shadowGeo.rotateX(-Math.PI / 2);

function weaponKind(name) {
  const n = String(name || "").toLowerCase();
  if (n.startsWith("ability_")) return n;
  if (/knife|melee|tactical knife|karambit|bayonet/.test(n)) return "knife";
  if (/operator|outlaw|marshal|awp|ssg|scar-20|g3sg1/.test(n)) return "sniper";
  if (/vandal|ak-47|ak47|galil/.test(n)) return "vandal";
  if (/phantom|m4a1|m4a4|aug|sg 553/.test(n)) return "phantom";
  if (/guardian|bulldog|warden|famas/.test(n)) return "guardian";
  if (/spectre|mp5|mp7|mp9|p90|ump/.test(n)) return "spectre";
  if (/stinger|mac-10|pp-bizon/.test(n)) return "stinger";
  if (/bucky|judge|shorty|nova|xm1014|mag-7|sawed/.test(n)) return "shotgun";
  if (/ares|odin|negev|m249/.test(n)) return "lmg";
  if (/sheriff|bandit|deagle|desert eagle|r8/.test(n)) return "sheriff";
  if (/ghost|usp/.test(n)) return "ghost";
  if (/classic|frenzy|glock|p2000|p250|five-seven|tec-9|cz75|dual/.test(n)) return "pistol";
  return "vandal";
}

const weaponCache = new Map();
let assetUsers = 0;

function releaseAssets() {
  if (--assetUsers) return;
  for (const weapon of weaponCache.values()) weapon.geometry.dispose();
  weaponCache.clear();
  weaponMaterial.dispose();
  shadowGeo.dispose();
  sharedShadowMat?.map.dispose();
  sharedShadowMat?.dispose();
  sharedShadowMat = null;
}

function buildWeapon(kind, withHands) {
  const parts = [];
  let tip = 0.48;

  if (withHands) {
    // Sleek faceted tactical glove & matte charcoal forearm (keeps focus on the weapon silhouette)
    parts.push(
      box([0.032, -0.095, 0.008], [0.088, 0.072, 0.074], GLOVE, -0.22),
      box([-0.035, -0.14, 0.036], [0.11, 0.068, 0.072], CUFF, -0.34),
      cyl([-0.155, -0.205, 0.078], 0.044, 0.052, 0.24, SLEEVE, "x", 0.38, 8)
    );
  }

  if (kind === "ability_flash") {
    tip = 0.24;
    // KAY/O FLASH/drive & tactical flash canister cradled in gloved grip
    parts.push(
      cyl([0.115, 0.018, -0.01], 0.044, 0.044, 0.165, GUNMETAL, "y", 0.22, 12),
      cyl([0.115, 0.018, -0.01], 0.047, 0.047, 0.052, 0x67e8f9, "y", 0.22, 12),
      cyl([0.10, 0.095, -0.01], 0.032, 0.038, 0.034, DARK, "y", 0.22, 10),
      box([0.152, 0.048, -0.01], [0.016, 0.115, 0.022], 0xeab308, 0.16),
      box([0.078, 0.108, 0.02], [0.032, 0.032, 0.008], STEEL_HI, 0.22)
    );
    if (withHands) {
      parts.push(
        box([0.065, 0.055, -0.088], [0.074, 0.064, 0.062], GLOVE, 0.14),
        cyl([-0.05, -0.035, -0.155], 0.038, 0.044, 0.20, SLEEVE, "x", 0.28, 8)
      );
    }
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "ability_blade") {
    tip = 0.36;
    // KAY/O ZERO/point radiant suppression throwing blade
    parts.push(
      cyl([0.04, -0.04, 0.0], 0.022, 0.024, 0.13, DARK, "y", -0.24, 10),
      box([0.065, 0.025, 0.0], [0.032, 0.022, 0.095], GUNMETAL, -0.24),
      // Dual-edge energy suppression blade
      box([0.17, 0.085, 0.0], [0.22, 0.046, 0.012], 0x38bdf8, 0.36),
      box([0.175, 0.088, 0.0], [0.18, 0.022, 0.016], 0xa78bfa, 0.36),
      box([0.275, 0.132, 0.0], [0.075, 0.026, 0.009], 0xe0f2fe, 0.52)
    );
    if (withHands) {
      parts.push(
        box([0.05, -0.04, -0.13], [0.072, 0.06, 0.06], GLOVE, 0.18),
        cyl([-0.08, -0.12, -0.20], 0.038, 0.044, 0.20, SLEEVE, "x", 0.32, 8)
      );
    }
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "ability_hawk") {
    tip = 0.28;
    // Skye Guiding Light emerald-gold hawk trinket
    parts.push(
      // Carved body + radiant emerald core
      oval([0.13, 0.04, -0.04], [0.13, 0.058, 0.068], 0x34d399, 0.14, 10),
      box([0.185, 0.052, -0.04], [0.055, 0.028, 0.034], 0xfde047, 0.18),
      // Swept sculpted wings
      box([0.12, 0.058, -0.135], [0.09, 0.016, 0.14], 0x10b981, 0.12, -0.28, 0.24),
      box([0.12, 0.058, 0.055], [0.09, 0.016, 0.14], 0x10b981, 0.12, 0.28, -0.24)
    );
    if (withHands) {
      parts.push(
        box([0.09, -0.025, -0.105], [0.078, 0.062, 0.066], GLOVE, 0.16),
        cyl([-0.04, -0.11, -0.17], 0.038, 0.044, 0.20, SLEEVE, "x", 0.34, 8)
      );
    }
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "ability_orb") {
    tip = 0.26;
    // Phoenix Curveball / radiant fire orb hovered above gloved palms
    parts.push(
      oval([0.125, 0.038, -0.035], [0.118, 0.118, 0.118], 0xfb923c, 0, 12),
      oval([0.125, 0.038, -0.035], [0.074, 0.074, 0.074], 0xfef08a, 0, 10),
      box([0.125, 0.085, -0.035], [0.045, 0.055, 0.045], 0xf97316, 0.45, 0.35)
    );
    if (withHands) {
      parts.push(
        box([0.085, -0.048, -0.005], [0.065, 0.024, 0.064], GLOVE, -0.35),
        box([0.09, -0.042, -0.092], [0.072, 0.054, 0.062], GLOVE, 0.15),
        cyl([-0.04, -0.12, -0.165], 0.038, 0.044, 0.20, SLEEVE, "x", 0.34, 8)
      );
    }
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "ability_wall") {
    tip = 0.28;
    // Sage Barrier Orb: crystalline jade-ice prism suspended between splayed palms
    parts.push(
      oval([0.135, 0.048, -0.045], [0.112, 0.112, 0.112], 0x5eead4, 0, 10),
      box([0.135, 0.048, -0.045], [0.128, 0.128, 0.128], 0x99f6e4, 0.78, 0.78, 0.35),
      box([0.135, 0.048, -0.045], [0.072, 0.155, 0.072], 0xe0fdfa, 0.22, 0.45)
    );
    if (withHands) {
      parts.push(
        box([0.095, -0.032, 0.022], [0.082, 0.030, 0.064], GLOVE, -0.25, 0.18),
        box([0.095, -0.032, -0.115], [0.082, 0.030, 0.064], GLOVE, -0.22, -0.18),
        cyl([-0.035, -0.115, -0.175], 0.038, 0.044, 0.21, SLEEVE, "x", 0.36, 8)
      );
    }
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "ability_smoke") {
    tip = 0.26;
    // Controller Dark Cover / Ruse / Cloudburst shadowed orb with tilted void ring
    parts.push(
      oval([0.13, 0.044, -0.04], [0.105, 0.105, 0.105], 0x5b3fa8, 0, 12),
      oval([0.13, 0.044, -0.04], [0.062, 0.062, 0.062], 0xc4b5fd, 0, 10),
      cyl([0.13, 0.044, -0.04], 0.082, 0.082, 0.016, 0x8b5cf6, "y", 0.42, 12)
    );
    if (withHands) {
      parts.push(
        box([0.088, -0.044, -0.008], [0.076, 0.028, 0.066], GLOVE, -0.30),
        box([0.088, -0.036, -0.105], [0.076, 0.042, 0.062], GLOVE, 0.18),
        cyl([-0.04, -0.115, -0.17], 0.038, 0.044, 0.20, SLEEVE, "x", 0.34, 8)
      );
    }
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "ability_rose") {
    tip = 0.27;
    // Vyse Arc Rose / Shear: obsidian & rose-gold metallic thorn blossom emitter
    parts.push(
      box([0.13, 0.042, -0.03], [0.092, 0.092, 0.092], 0x2e1c47, 0.78, 0.78),
      box([0.138, 0.048, -0.03], [0.065, 0.065, 0.065], 0xc084fc, 0.35, 0.4),
      box([0.175, 0.066, -0.03], [0.075, 0.016, 0.018], 0xf0abfc, 0.45),
      box([0.145, 0.096, -0.03], [0.018, 0.068, 0.018], 0xe879f9, -0.22)
    );
    if (withHands) {
      parts.push(
        box([0.085, -0.035, -0.095], [0.076, 0.056, 0.062], GLOVE, 0.20),
        cyl([-0.04, -0.115, -0.165], 0.038, 0.044, 0.20, SLEEVE, "x", 0.34, 8)
      );
    }
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "ability_rift") {
    tip = 0.27;
    // Yoru Blindside / Omen Shrouded Step dimensional cobalt rift core
    parts.push(
      oval([0.13, 0.044, -0.032], [0.098, 0.098, 0.098], 0x2563eb, 0, 12),
      oval([0.13, 0.044, -0.032], [0.056, 0.056, 0.056], 0x93c5fd, 0, 10),
      box([0.13, 0.044, -0.032], [0.145, 0.018, 0.022], 0x60a5fa, 0.55, 0.4),
      box([0.13, 0.044, -0.032], [0.022, 0.145, 0.018], 0x38bdf8, -0.45, 0.5)
    );
    if (withHands) {
      parts.push(
        box([0.085, -0.038, -0.095], [0.076, 0.054, 0.062], GLOVE, 0.22),
        cyl([-0.04, -0.115, -0.165], 0.038, 0.044, 0.20, SLEEVE, "x", 0.34, 8)
      );
    }
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "ability_molly") {
    tip = 0.26;
    // FRAG/ment / Hot Hands / Incendiary hazard canister
    parts.push(
      cyl([0.12, 0.018, -0.015], 0.052, 0.046, 0.125, RECEIVER, "y", 0.18, 8),
      cyl([0.12, 0.018, -0.015], 0.056, 0.056, 0.042, 0xf97316, "y", 0.18, 8),
      cyl([0.11, 0.082, -0.015], 0.028, 0.038, 0.024, 0xfef08a, "y", 0.18, 8)
    );
    if (withHands) {
      parts.push(
        box([0.075, 0.032, -0.095], [0.072, 0.06, 0.06], GLOVE, 0.18),
        cyl([-0.05, -0.055, -0.16], 0.038, 0.044, 0.20, SLEEVE, "x", 0.32, 8)
      );
    }
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "ability_cast") {
    tip = 0.24;
    // Open tactical cast gauntlet with radiant wrist emitter
    parts.push(
      oval([0.145, 0.03, -0.04], [0.082, 0.082, 0.082], 0x7dd3fc, 0, 10),
      box([0.09, -0.015, -0.02], [0.068, 0.032, 0.068], 0x38bdf8, 0.24)
    );
    if (withHands) {
      parts.push(
        box([0.105, -0.02, -0.01], [0.095, 0.034, 0.078], GLOVE, 0.28),
        box([0.01, -0.085, 0.025], [0.065, 0.032, 0.082], 0x38bdf8, -0.25),
        box([0.085, -0.015, -0.11], [0.086, 0.034, 0.074], GLOVE, 0.26),
        cyl([-0.045, -0.105, -0.17], 0.038, 0.044, 0.20, SLEEVE, "x", 0.36, 8)
      );
    }
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "knife") {
    tip = 0.28;
    parts.push(
      cyl([0.02, -0.055, 0.0], 0.022, 0.024, 0.13, DARK, "y", -0.35, 10),
      box([0.05, 0.012, 0.0], [0.025, 0.018, 0.068], GUNMETAL, -0.35),
      box([0.145, 0.055, 0.0], [0.19, 0.038, 0.008], STEEL_HI, 0.32),
      box([0.225, 0.088, 0.0], [0.075, 0.024, 0.006], 0xb8c6d4, 0.52),
      box([0.13, 0.048, 0.0], [0.12, 0.009, 0.011], DARK, 0.32)
    );
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "sheriff") {
    tip = 0.32;
    parts.push(
      box([0.03, -0.082, 0], [0.064, 0.135, 0.048], WOOD, -0.26),
      box([0.085, 0.004, 0], [0.14, 0.072, 0.052], RECEIVER),
      cyl([0.105, 0.005, 0], 0.039, 0.039, 0.082, STEEL_HI, "x", 0, 12),
      box([0.215, 0.018, 0], [0.165, 0.054, 0.042], GUNMETAL),
      box([0.215, 0.046, 0], [0.155, 0.013, 0.024], RAIL),
      cyl([0.295, 0.02, 0], 0.017, 0.017, 0.04, DARK, "x", 0, 10),
      box([0.285, 0.056, 0], [0.018, 0.018, 0.01], DARK)
    );
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "ghost" || kind === "pistol") {
    const suppressed = kind === "ghost";
    tip = suppressed ? 0.42 : 0.25;
    parts.push(
      box([0.038, -0.082, 0], [0.062, 0.135, 0.048], POLYMER, -0.22),
      box([0.115, 0.002, 0], [0.22, 0.058, 0.052], GUNMETAL),
      box([0.12, 0.034, 0], [0.205, 0.016, 0.046], STEEL_HI),
      box([0.145, -0.028, 0], [0.14, 0.022, 0.044], DARK),
      box([0.205, 0.048, 0], [0.016, 0.016, 0.012], 0x7ff5d4),
      box([0.025, 0.046, 0], [0.016, 0.015, 0.028], DARK)
    );
    if (suppressed) {
      parts.push(cyl([0.32, 0.01, 0], 0.022, 0.022, 0.20, DARK, "x", 0, 12));
    } else {
      parts.push(cyl([0.235, 0.012, 0], 0.014, 0.014, 0.03, DARK, "x", 0, 10));
    }
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  // Two-handed weapons: add sleek matte tactical support hand in first-person
  const addLeftHand = (x, y = -0.052, z = -0.028) => {
    if (!withHands) return;
    parts.push(
      box([x, y, z], [0.088, 0.066, 0.078], GLOVE, 0.06),
      box([x - 0.06, y - 0.035, z - 0.03], [0.07, 0.058, 0.068], CUFF, 0.28),
      cyl([x - 0.145, y - 0.10, z - 0.085], 0.042, 0.05, 0.22, SLEEVE, "x", 0.44, 8)
    );
  };

  if (kind === "vandal") {
    tip = 0.62;
    parts.push(
      // Stock & pistol grip
      box([-0.14, -0.022, 0], [0.24, 0.075, 0.056], POLYMER, 0.10),
      box([0.032, -0.088, 0], [0.062, 0.13, 0.052], DARK, -0.24),
      // Stepped AK receiver + dust cover
      box([0.145, 0.002, 0], [0.28, 0.082, 0.068], RECEIVER),
      box([0.13, 0.044, 0], [0.22, 0.024, 0.056], GUNMETAL),
      box([0.145, 0.056, 0], [0.17, 0.012, 0.036], RAIL),
      // Handguard + upper gas tube
      box([0.365, -0.002, 0], [0.18, 0.076, 0.066], DARK),
      cyl([0.37, 0.038, 0], 0.019, 0.019, 0.16, GUNMETAL, "x", 0, 10),
      // Barrel + front sight post + muzzle brake
      cyl([0.52, 0.012, 0], 0.015, 0.017, 0.18, GUNMETAL, "x", 0, 10),
      box([0.55, 0.048, 0], [0.022, 0.054, 0.018], DARK),
      cyl([0.60, 0.012, 0], 0.022, 0.019, 0.055, DARK, "x", 0, 10),
      // Signature curved banana magazine (two angled segments)
      box([0.185, -0.095, 0], [0.068, 0.115, 0.046], GUNMETAL, 0.14),
      box([0.212, -0.188, 0], [0.064, 0.11, 0.044], RECEIVER, 0.34),
      // Low-profile reflex optic
      box([0.115, 0.078, 0], [0.078, 0.036, 0.042], DARK),
      box([0.115, 0.078, 0], [0.012, 0.022, 0.028], OPTIC_GLASS)
    );
    addLeftHand(0.34, -0.056, -0.024);
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "phantom") {
    tip = 0.68;
    parts.push(
      // Sleek tactical stock + grip
      box([-0.14, -0.012, 0], [0.24, 0.078, 0.054], POLYMER, 0.04),
      box([0.032, -0.088, 0], [0.06, 0.13, 0.05], DARK, -0.22),
      // Modern flat-top receiver + continuous rail
      box([0.155, 0.004, 0], [0.30, 0.084, 0.064], RECEIVER),
      box([0.24, 0.048, 0], [0.42, 0.015, 0.044], RAIL),
      // Sleek ventilated handguard
      box([0.375, 0.002, 0], [0.19, 0.074, 0.062], GUNMETAL),
      // Integrated suppressor
      cyl([0.565, 0.01, 0], 0.026, 0.026, 0.24, DARK, "x", 0, 14),
      cyl([0.465, 0.01, 0], 0.029, 0.029, 0.03, STEEL_HI, "x", 0, 12),
      // Straight tactical magazine + angled foregrip
      box([0.185, -0.125, 0], [0.066, 0.18, 0.044], POLYMER, 0.08),
      box([0.365, -0.052, 0], [0.072, 0.038, 0.038], DARK, -0.28),
      // Holographic sight
      box([0.125, 0.076, 0], [0.095, 0.042, 0.048], DARK),
      box([0.125, 0.078, 0], [0.016, 0.024, 0.032], OPTIC_GLASS)
    );
    addLeftHand(0.355, -0.058, -0.024);
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "guardian") {
    tip = 0.72;
    parts.push(
      box([-0.15, -0.016, 0], [0.25, 0.076, 0.054], POLYMER, 0.06),
      box([0.032, -0.088, 0], [0.06, 0.128, 0.05], DARK, -0.22),
      box([0.19, 0.004, 0], [0.36, 0.08, 0.062], RECEIVER),
      box([0.27, 0.046, 0], [0.46, 0.014, 0.04], RAIL),
      box([0.44, 0.002, 0], [0.18, 0.066, 0.056], GUNMETAL),
      cyl([0.61, 0.012, 0], 0.016, 0.018, 0.22, DARK, "x", 0, 12),
      box([0.20, -0.105, 0], [0.074, 0.14, 0.044], POLYMER, 0.06),
      // Marksman scope
      cyl([0.15, 0.086, 0], 0.024, 0.022, 0.18, DARK, "x", 0, 12),
      box([0.11, 0.058, 0], [0.022, 0.03, 0.03], STEEL_HI),
      box([0.19, 0.058, 0], [0.022, 0.03, 0.03], STEEL_HI)
    );
    addLeftHand(0.39, -0.054, -0.024);
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "sniper") {
    tip = 0.90;
    parts.push(
      // Heavy sniper stock with cheek rest
      box([-0.18, -0.02, 0], [0.29, 0.086, 0.058], POLYMER, 0.04),
      box([-0.14, 0.036, 0], [0.14, 0.034, 0.052], DARK),
      box([0.028, -0.088, 0], [0.06, 0.13, 0.05], DARK, -0.24),
      // Heavy chassis receiver + bolt knob
      box([0.20, 0.004, 0], [0.38, 0.092, 0.072], RECEIVER),
      box([0.08, 0.015, 0.05], [0.02, 0.02, 0.045], STEEL_HI),
      box([0.46, 0.002, 0], [0.20, 0.072, 0.062], GUNMETAL),
      // Long heavy barrel + boxy muzzle brake
      cyl([0.70, 0.014, 0], 0.019, 0.023, 0.36, GUNMETAL, "x", 0, 12),
      box([0.875, 0.014, 0], [0.07, 0.044, 0.056], DARK),
      // Flush box magazine
      box([0.21, -0.092, 0], [0.092, 0.115, 0.048], DARK, 0.04),
      // Prominent telescopic scope with objective bell & rings
      cyl([0.19, 0.098, 0], 0.027, 0.025, 0.30, DARK, "x", 0, 14),
      cyl([0.355, 0.098, 0], 0.038, 0.028, 0.07, GUNMETAL, "x", 0, 14),
      cyl([0.04, 0.098, 0], 0.031, 0.027, 0.05, GUNMETAL, "x", 0, 12),
      cyl([0.39, 0.098, 0], 0.032, 0.032, 0.008, OPTIC_GLASS, "x", 0, 12),
      box([0.11, 0.064, 0], [0.024, 0.042, 0.034], STEEL_HI),
      box([0.26, 0.064, 0], [0.024, 0.042, 0.034], STEEL_HI)
    );
    addLeftHand(0.42, -0.056, -0.024);
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "spectre" || kind === "stinger") {
    const suppressed = kind === "spectre";
    tip = suppressed ? 0.50 : 0.40;
    parts.push(
      box([-0.10, -0.008, 0], [0.16, 0.062, 0.046], POLYMER, 0.05),
      box([0.03, -0.082, 0], [0.056, 0.12, 0.046], DARK, -0.2),
      box([0.145, 0.006, 0], [0.25, 0.082, 0.062], RECEIVER),
      box([0.15, 0.05, 0], [0.23, 0.014, 0.04], RAIL),
      // Slim extended SMG mag
      box([0.175, -0.125, 0], [0.046, 0.185, 0.038], GUNMETAL, 0.14),
      // Compact optic
      box([0.115, 0.072, 0], [0.068, 0.032, 0.038], DARK),
      suppressed
        ? cyl([0.38, 0.01, 0], 0.025, 0.025, 0.23, DARK, "x", 0, 14)
        : cyl([0.33, 0.01, 0], 0.018, 0.020, 0.13, GUNMETAL, "x", 0, 12)
    );
    addLeftHand(0.25, -0.055, -0.022);
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  if (kind === "shotgun") {
    tip = 0.62;
    parts.push(
      box([-0.14, -0.02, 0], [0.23, 0.082, 0.058], POLYMER, 0.08),
      box([0.03, -0.085, 0], [0.062, 0.125, 0.052], DARK, -0.24),
      box([0.18, 0.006, 0], [0.32, 0.092, 0.074], RECEIVER),
      cyl([0.46, 0.024, 0], 0.022, 0.024, 0.32, GUNMETAL, "x", 0, 12),
      cyl([0.43, -0.016, 0], 0.021, 0.021, 0.26, DARK, "x", 0, 12),
      box([0.36, -0.016, 0], [0.16, 0.068, 0.072], POLYMER)
    );
    addLeftHand(0.35, -0.06, -0.024);
    return { geometry: mergeGeometries(parts), tip, kind };
  }

  // LMG (Ares / Odin)
  tip = 0.72;
  parts.push(
    box([-0.15, -0.018, 0], [0.24, 0.095, 0.07], POLYMER, 0.06),
    box([0.03, -0.09, 0], [0.064, 0.13, 0.054], DARK, -0.22),
    box([0.20, 0.01, 0], [0.40, 0.115, 0.095], RECEIVER),
    box([0.21, -0.105, 0], [0.14, 0.135, 0.13], GUNMETAL),
    cyl([0.54, 0.018, 0], 0.028, 0.032, 0.34, DARK, "x", 0, 12),
    box([0.18, 0.08, 0], [0.22, 0.028, 0.05], RAIL)
  );
  addLeftHand(0.38, -0.068, -0.032);
  return { geometry: mergeGeometries(parts), tip, kind };
}

function getWeapon(name, withHands) {
  const kind = weaponKind(name);
  const key = kind + (withHands ? ":fp" : ":tp");
  let entry = weaponCache.get(key);
  if (!entry) {
    entry = buildWeapon(kind, withHands);
    weaponCache.set(key, entry);
  }
  return entry;
}

export function soldier(scene, color, eye, hip, me, options = {}) {
  const coat = bodyMaterialBase.clone();
  // Keep both passes in Three's opaque queue: world (0), hidden silhouettes (1),
  // lit bodies (2), then transparent surfaces. Custom blending leaves this order
  // intact. The first hidden fragment claims the sample, even where limbs overlap.
  const xrayMat = new THREE.ShaderMaterial({
    depthTest: true, depthFunc: THREE.GreaterDepth, depthWrite: false, side: THREE.FrontSide,
    stencilWrite: true, stencilFunc: THREE.EqualStencilFunc, stencilRef: 0,
    stencilZPass: THREE.IncrementStencilOp,
    blending: THREE.CustomBlending, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    uniforms: { teamColor: { value: new THREE.Color(options.xrayColor ?? color) } },
    vertexShader: `
      varying float facing;
      #include <skinning_pars_vertex>
      void main() {
        #include <beginnormal_vertex>
        #include <skinbase_vertex>
        #include <skinnormal_vertex>
        #include <begin_vertex>
        #include <skinning_vertex>
        #include <defaultnormal_vertex>
        #include <project_vertex>
        facing = dot(normalize(transformedNormal), normalize(-mvPosition.xyz));
      }`,
    fragmentShader: `
      uniform vec3 teamColor;
      varying float facing;
      void main() {
        float rim = 1. - smoothstep(.12, .48, abs(facing));
        gl_FragColor = vec4(teamColor, .42 + .48 * rim);
        #include <colorspace_fragment>
      }`,
  });
  const ownedGeos = [];
  const eyeDrop = options.eyeDrop ?? 0.36;
  const xrayMeshes = [];
  let xrayOn = false;

  const root = new THREE.Group();
  const rig = new THREE.Group();
  const torso = new THREE.Group();
  const head = new THREE.Group();
  const gunPivot = new THREE.Group();
  head.name = "Head pivot";
  head.position.y = eye;
  torso.name = "Torso";
  gunPivot.name = "Shoulders";
  rig.add(torso, head);
  root.add(rig);

  const baseCol = new THREE.Color(color);
  // Grounded matte charcoal-slate uniform with team-tinted ballistic panels (instant friend/foe readability without neon toy look)
  const jacketColor = baseCol.clone().lerp(new THREE.Color(0x27303c), 0.52).getHex();
  const darkUniform = baseCol.clone().lerp(new THREE.Color(0x181e26), 0.72).getHex();
  const vestColor = 0x1e252f;
  const trim = agentAccent(options.agent, color, me);
  const helmetColor = baseCol.clone().lerp(new THREE.Color(0x222933), 0.58).getHex();
  const visor = new THREE.Color(trim).lerp(new THREE.Color(0xeaf6ff), 0.36);
  const fill = baseCol.clone().multiplyScalar(0.018).add(new THREE.Color(0x10141a));

  const instances = [];
  function makeMesh(parent, parts, paired = false) {
    const geo = mergeGeometries(parts);
    ownedGeos.push(geo);
    const m = paired ? new THREE.InstancedMesh(geo, coat, 2) : new THREE.Mesh(geo, coat);
    const xm = paired ? new THREE.InstancedMesh(geo, xrayMat, 2) : new THREE.Mesh(geo, xrayMat);
    if (paired) {
      instances.push(m, xm);
      xm.instanceMatrix = m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      xm.boundingSphere = m.boundingSphere = new THREE.Sphere(new THREE.Vector3(), hip + 0.35);
    }
    m.renderOrder = ORDER.actor;
    options.trackMesh?.(m, "actors");
    parent.add(m);
    xm.renderOrder = ORDER.xray;
    options.trackMesh?.(xm, "xray");
    xm.visible = false;
    parent.add(xm);
    xrayMeshes.push(xm);
    return m;
  }

  makeMesh(torso, [
    // Athletic tapered chest + waist (matte team-tinted ballistic jacket)
    cyl([0, 0.30, 0], 0.18, 0.14, 0.44, jacketColor, "y", 0, 8),
    box([0, 0.43, 0], [0.27, 0.18, 0.42], jacketColor),
    // Pelvis / tactical belt + hip holster
    cyl([0, 0.03, 0], 0.15, 0.145, 0.16, darkUniform, "y", 0, 8),
    box([0, 0.06, 0], [0.30, 0.065, 0.35], DARK),
    box([0.02, -0.01, 0.19], [0.09, 0.14, 0.055], DARK, 0.12),
    // Tactical chest rig / plate carrier + mag pouches + crisp team/agent accent bar
    box([0.095, 0.31, 0], [0.13, 0.31, 0.30], vestColor),
    box([0.162, 0.22, -0.08], [0.038, 0.095, 0.058], DARK),
    box([0.162, 0.22, 0.0], [0.038, 0.095, 0.058], DARK),
    box([0.162, 0.22, 0.08], [0.038, 0.095, 0.058], DARK),
    box([0.166, 0.38, 0], [0.02, 0.032, 0.24], color),
    cyl([0, 0.54, 0], 0.096, 0.12, 0.11, DARK, "y", 0, 8),
    cyl([0, 0.585, 0], 0.099, 0.102, 0.022, jacketColor, "y", 0, 8),
    cyl([0, 0.62, 0], 0.068, 0.074, 0.14, vestColor, "y", 0, 8),
    // Compact tactical backpack / radio pack
    box([-0.152, 0.31, 0], [0.12, 0.31, 0.25], vestColor),
    box([-0.215, 0.39, -0.07], [0.028, 0.068, 0.048], trim),
  ]);
  makeMesh(head, [
    box([0, -0.015, 0], [0.18, 0.19, 0.175], DARK),
    box([-0.012, 0.052, 0], [0.225, 0.145, 0.215], helmetColor),
    box([0.089, 0.048, 0], [0.104, 0.025, 0.225], vestColor, -0.08),
    box([0.105, 0, 0], [0.042, 0.066, 0.195], DARK),
    box([0.124, 0, 0], [0.014, 0.029, 0.175], visor),
  ]);

  // Articulated upper + lower legs with knee pivot so stride & crouch bend naturally
  const thighLen = hip * 0.47;
  const shinLen = hip - thighLen;
  const toe = 0.165, sole = 0.24;
  const kneeToToe = Math.hypot(shinLen, toe);
  const bootAngle = Math.atan2(toe, shinLen);
  const soleTilt = 2 * (bootAngle - Math.atan2(toe, hip));
  const heelX = toe - sole * Math.cos(soleTilt), heelY = shinLen + sole * Math.sin(soleTilt);
  const kneeToHeel = Math.hypot(heelX, heelY), heelAngle = Math.atan2(heelX, heelY);
  const thighs = makeMesh(rig, [
    cyl([0, -thighLen * 0.5, 0], 0.095, 0.078, thighLen, darkUniform, "y", 0, 10),
    oval([0.015, -thighLen, 0], [0.135, 0.125, 0.13], vestColor, 0, 10),
  ], true);
  const shins = makeMesh(rig, [
    cyl([0, -shinLen * 0.44, 0], 0.076, 0.064, shinLen * 0.84, GUNMETAL, "y", 0, 10),
    box([-sole / 2, 0.065, 0], [sole, 0.13, 0.135], DARK).rotateZ(soleTilt).translate(toe, -shinLen, 0),
  ], true);
  thighs.name = "Thighs";
  shins.name = "Shins";
  const upper = new THREE.Matrix4(), lower = new THREE.Matrix4();

  function solveLeg(side, dx, dy, length, offset) {
    const bend = Math.acos(THREE.MathUtils.clamp(
      (dx * dx + dy * dy - thighLen * thighLen - length * length) / (2 * thighLen * length), -1, 1));
    const angle = Math.atan2(dx, dy) +
      Math.atan2(length * Math.sin(bend), thighLen + length * Math.cos(bend));
    upper.makeRotationZ(angle).setPosition(torso.position.x, torso.position.y, side * 0.112);
    lower.makeRotationZ(-bend - offset).setPosition(0, -thighLen, 0);
    return angle - bend - offset + soleTilt;
  }

  // Articulated two-handed stance + player's round weapon silhouette
  gunPivot.position.set(0, 0.46, 0.085);
  torso.add(gunPivot);
  makeMesh(gunPivot, [
    box([0, 0, -0.305], [0.17, 0.135, 0.12], vestColor),
    box([0, 0, 0.135], [0.17, 0.135, 0.12], vestColor),
    box([0.02, 0.018, -0.36], [0.115, 0.04, 0.032], color),
    box([0.02, 0.018, 0.19], [0.115, 0.04, 0.032], color),
    cyl([0.034, -0.112, 0.14], 0.068, 0.054, 0.255, jacketColor, "y", 0.30, 8),
    cyl([0, 0, 0], 0.052, 0.046, 0.225, vestColor, "x", 0.47, 8).rotateY(0.57).translate(0.145, -0.17, 0.08),
    box([0.23, -0.11, 0.02], [0.086, 0.078, 0.08], GLOVE),
    cyl([0.10, -0.092, -0.29], 0.068, 0.054, 0.29, jacketColor, "y", 0.82, 8),
    cyl([0, 0, 0], 0.052, 0.044, 0.365, vestColor, "x", 0.25, 8).rotateY(-0.78).translate(0.33, -0.14, -0.155),
    box([0.46, -0.09, -0.025], [0.086, 0.078, 0.08], GLOVE),
  ]);

  let weapon = options.weapon || "vandal", player, disposed = false;
  let shownWeapon = weapon;
  ++assetUsers;
  const gunMesh = new THREE.Mesh(getWeapon(weapon, false).geometry, weaponMaterial);
  gunMesh.position.set(0.20, -0.045, 0);
  gunMesh.renderOrder = ORDER.actor;
  options.trackMesh?.(gunMesh, "actors");
  gunPivot.add(gunMesh);

  const shadow = new THREE.Mesh(shadowGeo, groundShadowMaterial());
  shadow.name = "Contact shadow";
  shadow.renderOrder = ORDER.shadow;
  root.add(shadow);
  const up = new THREE.Vector3(0, 1, 0), normal = up.clone();
  const sample = new THREE.Vector3(Infinity, Infinity, Infinity);
  const ground = options.ground;
  let revision = -1, floor = 0;

  function groundShadow(drop, duck, fall) {
    shadow.visible = fall < 0.98;
    if (!shadow.visible) return;
    const { x, y, z } = root.position;
    const feet = y - hip + drop;
    let height = feet;
    if (ground) {
      if (revision !== ground.revision || Math.abs(sample.x - x) > 0.05 ||
          Math.abs(sample.z - z) > 0.05 || Math.abs(sample.y - feet) > 0.025) {
        sample.set(x, feet, z);
        revision = ground.revision;
        floor = ground.sample(x, feet, z, normal);
        shadow.quaternion.setFromUnitVectors(up, normal);
      }
      height = floor - ((x - sample.x) * normal.x + (z - sample.z) * normal.z) / normal.y;
    }
    shadow.position.y = height - y + 0.012;
    const size = (1 + 0.2 * duck) * (1 - 0.35 * fall);
    shadow.scale.set(size, 1, size);
  }

  scene.add(root);

  return {
    body: root, shadow,
    setWeapon(name) {
      if (weapon === name) return;
      weapon = shownWeapon = name;
      const next = getWeapon(name || "vandal", false);
      if (gunMesh.geometry !== next.geometry) gunMesh.geometry = next.geometry;
    },
    setXray(on) {
      const next = !!on;
      if (next === xrayOn) return;
      xrayOn = next;
      for (let i = 0; i < xrayMeshes.length; i++) xrayMeshes[i].visible = next;
    },
    pose(yaw, pitch, speed, t, duck, fall, blind, phaseAt, shotAge = Infinity, abilityAnim = null) {
      const drop = duck * eyeDrop;
      groundShadow(drop, duck, fall);
      const phase = phaseAt ? phaseAt(t) : t * 10;
      if (options.models) {
        if (!player) {
          player = options.models.player(options.team, xrayMat, options.trackMesh, gunMesh);
          if (player) {
            root.add(player.root);
            rig.visible = false;
          }
        }
        if (player) {
          player.pose(weapon, yaw, pitch, speed, phase, duck, fall, blind, xrayOn, hip);
          return;
        }
      }
      coat.emissive.setRGB(fill.r + blind * 0.85, fill.g + blind * 0.85, fill.b + blind * 0.78);
      rig.rotation.order = "YXZ";
      rig.rotation.y = -yaw * Math.PI / 180;
      rig.rotation.z = fall * 1.48;
      // The root follows the recorded eye. Lean around it, shifting the hips
      // back without lowering the visor a second time during a crouch.
      rig.position.y = -(hip - drop) * fall * 0.80;
      const aim = THREE.MathUtils.degToRad(pitch);
      head.rotation.z = THREE.MathUtils.clamp(aim, -1.05, 0.87) * (1 - fall);
      const lean = -0.23 * duck;
      torso.rotation.z = lean;
      torso.position.set(eye * Math.sin(lean), eye * (1 - Math.cos(lean)), 0);

      // 3rd-person ability throw/cast silhouette & arm wind-up/release telegraphing
      const activeCast = !fall && abilityAnim && abilityAnim.dt >= -0.46 && abilityAnim.dt <= 0.34 ? abilityAnim : null;
      const wantName = activeCast && activeCast.dt < 0.24 ? activeCast.kind : (weapon || "vandal");
      if (wantName !== shownWeapon) {
        gunMesh.geometry = getWeapon(wantName, false).geometry;
        shownWeapon = wantName;
      }

      const recoilKick = shotAge >= 0 && shotAge < 0.14 ? (1 - shotAge / 0.14) ** 2 : 0;
      let castPitch = 0;
      let castFwd = 0;
      let castLift = 0;
      if (activeCast) {
        const dt = activeCast.dt;
        if (dt < 0) {
          const w = THREE.MathUtils.smoothstep(dt, -0.44, 0);
          if (activeCast.style === "underhand") {
            castPitch = -0.38 * w;
            castLift = -0.05 * w;
            castFwd = -0.04 * w;
          } else if (activeCast.style === "wall_place" || activeCast.style === "smoke_cast" || activeCast.style === "snap_cast" || activeCast.style === "cast") {
            castPitch = 0.28 * w;
            castLift = 0.11 * w;
            castFwd = 0.05 * w;
          } else {
            castPitch = 0.62 * w;
            castLift = 0.12 * w;
            castFwd = -0.06 * w;
          }
        } else {
          const f = Math.min(1, dt / 0.28);
          const whip = Math.sin(Math.min(1, f * 1.7) * Math.PI * 0.5) * (1 - THREE.MathUtils.smoothstep(dt, 0.16, 0.34));
          castPitch = activeCast.style === "underhand" ? 0.42 * whip : -0.45 * whip;
          castFwd = 0.12 * whip;
          castLift = 0.06 * whip;
        }
      }
      gunPivot.position.x = -0.055 * recoilKick + castFwd;
      gunPivot.position.y = 0.46 + castLift;
      gunPivot.rotation.z = aim - lean + 0.11 * recoilKick + castPitch;

      const stride = THREE.MathUtils.smoothstep(speed, 0.15, 5.4) * (1 - 0.65 * duck);
      const swing = Math.sin(phase) * stride * 0.36;
      const lift = Math.cos(phase) * stride * 0.14;
      for (let i = 0; i < 2; i++) {
        const side = i ? 1 : -1;
        const dx = toe - torso.position.x + side * (swing + duck * 0.08);
        const dy = hip - drop + torso.position.y - Math.max(0, side * lift);
        // Pivot on the heel instead when a forward stride tips the toe up.
        if (solveLeg(side, dx, dy, kneeToToe, bootAngle) > 0) {
          solveLeg(side, dx - sole, dy, kneeToHeel, heelAngle);
        }
        thighs.setMatrixAt(i, upper);
        shins.setMatrixAt(i, lower.premultiply(upper));
      }
      thighs.instanceMatrix.needsUpdate = true;
      shins.instanceMatrix.needsUpdate = true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      scene.remove(root);
      releaseAssets();
      player?.dispose();
      for (const mesh of instances) mesh.dispose();
      coat.dispose();
      xrayMat.dispose();
      // Only dispose per-soldier merged geometries (never shared shadowGeo or cached weapon geometries)
      for (let i = 0; i < ownedGeos.length; i++) ownedGeos[i].dispose();
    },
  };
}

function createMuzzleFlash() {
  const group = new THREE.Group();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext("2d");
  const glow = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  glow.addColorStop(0, "#ffffec");
  glow.addColorStop(0.16, "#fff4a8ed");
  glow.addColorStop(0.38, "#ffad4099");
  glow.addColorStop(0.68, "#ff68172e");
  glow.addColorStop(1, "#ff500000");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 128, 128);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  function sprite(width, height) {
    const light = new THREE.Sprite(new THREE.SpriteMaterial({
      map, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false,
    }));
    light.scale.set(width, height, 1);
    group.add(light);
    return light;
  }
  sprite(0.17, 0.17);
  const lobe = sprite(0.36, 0.095);
  lobe.center.x = 0.36;
  lobe.position.x = 0.035;
  group.lobe = lobe;
  return group;
}

export function gunOverlay(renderer, models) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(models ? verticalFov(68) : 58, 1, 0.01, 4);
  scene.add(new THREE.HemisphereLight(0xebf4ff, 0x5c6675, 2.2));
  const key = new THREE.DirectionalLight(0xfff8ee, 2.1);
  key.position.set(-1.5, 3.5, 1.5);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x9bd2ff, 1.0);
  rim.position.set(2.5, 1.2, -2.0);
  scene.add(rim);

  const rig = new THREE.Group();
  scene.add(rig);
  ++assetUsers;
  let model;
  const flash = createMuzzleFlash();
  flash.visible = false;
  rig.add(flash);

  // Zero-allocation release glow sprite for first-person ability throws/casts
  const castGlowMat = new THREE.SpriteMaterial({
    map: flash.lobe.material.map,
    color: 0x7dd3fc,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
    transparent: true,
    opacity: 0,
  });
  const castGlow = new THREE.Sprite(castGlowMat);
  castGlow.visible = false;
  rig.add(castGlow);

  let lastKind = null, activeView = null, activeArms, merged;
  let lastAspect = -1;

  let disposed = false;
  function draw(aspect, name, age, state = null) {
    if (disposed) return;
    const ab = !models ? state?.abilityAnim || null : null;
    const drawName = ab && ab.dt < 0.28 ? ab.kind : name;
    const kind = weaponKind(drawName);
    const view = models?.view(drawName, state?.team);
    if (view !== activeView || activeArms !== view?.arms) {
      merged?.removeFromParent();
      activeArms = view?.arms;
      merged = mergeArms(view);
      if (merged) rig.add(merged);
      activeView?.scene.removeFromParent();
      activeView = view;
      if (model) model.visible = !view;
      if (view) {
        rig.add(view.scene);
        flash.position.fromArray(view.muzzle);
      }
      lastKind = null;
    }
    if (!view && kind !== lastKind) {
      const gun = getWeapon(drawName, true);
      if (!model) {
        model = new THREE.Mesh(gun.geometry, weaponMaterial);
        rig.add(model);
      } else model.geometry = gun.geometry;
      flash.position.set(gun.tip + 0.01, 0.012, 0);
      lastKind = kind;
    }
    if (Math.abs(aspect - lastAspect) > 1e-4) {
      camera.aspect = aspect;
      camera.updateProjectionMatrix();
      lastAspect = aspect;
    }

    const t = state?.t ?? 0;
    const speed = state?.speed ?? 0;
    const duck = state?.duck ?? 0;

    // Subtle recoil kick + recovery (kept gentle so viewmodel never obscures bullet landing marks)
    const suppressed = models && /^(?:weapon_)?(?:m4a1_silencer|usp_silencer|mp5sd|knife.*|c4|.*grenade|flashbang|decoy|molotov)$/i.test(name);
    const crisp = !suppressed && (view?.kind === "rifle" || view?.kind === "pistol");
    const kick = crisp ? 1.42 * Math.max(0, 1 - age / 0.16) ** 2 : Math.max(0, 1 - age / 0.14) ** 2;
    const recover = age < 0.22 ? Math.sin((age / 0.22) * Math.PI) * 0.004 : 0;

    // Subtle breathing sway + figure-8 walking bob
    const moveAmt = Math.min(1, speed / 5.4) * (1 - 0.45 * duck);
    const bobX = Math.sin(t * 9.5) * 0.007 * moveAmt + Math.sin(t * 1.6) * 0.0014;
    const bobY = Math.abs(Math.cos(t * 9.5)) * -0.0065 * moveAmt + Math.cos(t * 2.1) * 0.0012;

    rig.rotation.order = "YXZ";
    rig.rotation.x = -0.012 * kick + bobX * 0.2;

    if (view?.joints.size) {
      // The authored pose already includes the grip and aim direction.
      // Classic offsets are in Source inches (right, forward, up).
      const run = Math.min(1, speed / 6.35) * (1 - 0.55 * duck);
      const cycle = 2 * Math.PI * t / 0.98;
      const lateral = 0.012 * run * Math.sin(cycle);
      const lift = 0.009 * run * Math.sin(2 * cycle);
      const draw = 1 - THREE.MathUtils.smoothstep(state.deployAge, 0, drawDuration(view.kind));
      const pitch = Math.min(6, Math.max(-4, state.pitch));
      const yaw = Math.min(4, Math.max(-4, state.yaw));
      const drawDrop = view.kind === "knife" ? 0.045 : 0.12;
      const drawTilt = view.kind === "knife" ? 0.11 : 0.26;
      rig.position.set(0.0254 * Math.min(2.5, aspect * 1.55) + lateral - state.turn * 0.014 + 0.036 * Math.sin(draw * Math.PI),
        -0.0381 + lift - run * 0.018 + state.jump - state.look * 0.012 - draw * drawDrop,
        0.0508 * run + 0.023 * kick + 0.004 * pitch);
      rig.rotation.set(-0.011 * yaw + lateral - 0.11 * draw,
        Math.PI / 2 + state.turn * 0.038 - yaw * 0.006,
        0.027 * kick + pitch * 0.005 - state.look * 0.035 - draw * drawTilt, "YXZ");
    } else if (view) {
      const compact = view.kind === "pistol" || view.muzzle[0] < 0.3;
      rig.position.set(Math.min(0.176, aspect * 0.102) + bobX,
        (compact ? -0.126 : -0.154) + bobY - duck * 0.01 + recover,
        (compact ? -0.31 : -0.36) + 0.025 * kick);
      rig.rotation.y = Math.PI / 2 + Math.min(0.09, aspect * 0.055) + bobX * 0.35;
      rig.rotation.z = 0.032 + 0.055 * kick + bobY * 0.3;
    } else {
      let ax = 0, ay = 0, az = 0, aRotX = 0, aRotY = 0, aRotZ = 0;
      castGlow.visible = false;
      const mfx = state?.moveFx || null;
      if (mfx) {
        if (mfx.dash > 0.01) {
          const d = mfx.dash;
          az += 0.055 * d;
          ay -= 0.026 * d;
          aRotX += (mfx.bank || 0) * 0.24 * d;
          aRotZ -= 0.14 * d;
        }
        if (mfx.updraft > 0.01) {
          ay -= 0.036 * mfx.updraft;
          aRotZ -= 0.12 * mfx.updraft;
        }
        if (mfx.warp > 0.01) {
          az += 0.07 * mfx.warp;
          aRotZ -= 0.18 * mfx.warp;
        }
      }
      if (ab) {
        const dt = ab.dt;
        if (dt < 0) {
          // Phase 1: equip rise [-0.48 .. -0.24] + expressive wind-up / charge [-0.24 .. 0]
          const equip = THREE.MathUtils.smoothstep(dt, -0.48, -0.24);
          const wind = THREE.MathUtils.smoothstep(dt, -0.24, 0);
          ay -= (1 - equip) * 0.24;
          aRotZ -= (1 - equip) * 0.46;
          if (ab.style === "underhand") {
            ay -= 0.062 * wind;
            az += 0.055 * wind;
            aRotZ -= 0.36 * wind;
            aRotX += 0.18 * wind;
          } else if (ab.style === "curve_left" || ab.style === "curve_right") {
            const dir = ab.style === "curve_left" ? -1 : 1;
            ax += dir * 0.082 * wind;
            ay += 0.044 * wind;
            aRotY -= dir * 0.36 * wind;
            aRotX += dir * 0.38 * wind;
          } else if (ab.style === "blade") {
            ax += 0.045 * wind;
            ay += 0.105 * wind;
            az += 0.075 * wind;
            aRotZ += 0.56 * wind;
            aRotX -= 0.26 * wind;
          } else if (ab.style === "wall_place") {
            // Sage two-hand crystalline raise & hum before summoning the Barrier Orb wall
            ax -= 0.095 * equip;
            ay += 0.062 * wind + Math.sin(t * 26) * 0.004 * wind;
            az -= 0.035 * wind;
            aRotZ += 0.16 * wind;
          } else if (ab.style === "smoke_cast") {
            // Controller orb float & channel
            ax -= 0.082 * equip;
            ay += 0.052 * wind + Math.sin(t * 18) * 0.005 * wind;
            aRotY += 0.14 * wind;
            aRotZ += 0.20 * wind;
          } else if (ab.style === "snap_cast") {
            // Vyse Arc Rose / Breach Flashpoint / Omen TP crisp snap-draw
            ax -= 0.06 * wind;
            ay += 0.058 * wind;
            az += 0.045 * wind;
            aRotX -= 0.22 * wind;
            aRotZ += 0.28 * wind;
          } else if (ab.style === "rift_throw") {
            // Yoru Blindside spin-flick windup
            ax += 0.055 * wind;
            ay += 0.072 * wind;
            az += 0.06 * wind;
            aRotY -= 0.34 * wind;
            aRotZ += 0.44 * wind;
          } else if (ab.style === "cast") {
            ax -= 0.068 * wind;
            ay += 0.048 * wind;
            aRotZ += 0.24 * wind;
          } else {
            // Overhand throw wind-up
            ay += 0.088 * wind;
            az += 0.07 * wind;
            aRotZ += 0.45 * wind;
          }
          // Subtle pre-release charge glow as the ability primes
          if (wind > 0.2) {
            castGlow.visible = true;
            castGlowMat.color.setHex(ab.accent ?? 0x7dd3fc);
            castGlowMat.opacity = 0.38 * wind;
            castGlow.position.set(0.14, 0.04, -0.03);
            castGlow.scale.setScalar(0.11 + 0.07 * wind + 0.015 * Math.sin(t * 32));
          }
        } else if (dt < 0.28) {
          // Phase 2: crisp release snap & follow-through [0 .. +0.28]
          const f = dt / 0.28;
          const snap = Math.sin(Math.min(1, f * 1.9) * Math.PI * 0.5);
          const drop = THREE.MathUtils.smoothstep(dt, 0.15, 0.28);
          if (ab.style === "underhand") {
            ay += 0.088 * snap - 0.18 * drop;
            az -= 0.13 * snap;
            aRotZ += 0.46 * snap - 0.3 * drop;
          } else if (ab.style === "curve_left" || ab.style === "curve_right") {
            const dir = ab.style === "curve_left" ? -1 : 1;
            ax -= dir * 0.13 * snap;
            az -= 0.12 * snap;
            ay -= 0.16 * drop;
            aRotY += dir * 0.58 * snap;
            aRotX -= dir * 0.50 * snap;
          } else if (ab.style === "blade") {
            az -= 0.20 * snap;
            ay += 0.035 * (1 - snap) - 0.20 * drop;
            aRotZ -= 0.72 * snap;
            aRotX += 0.24 * snap;
          } else if (ab.style === "wall_place") {
            ax -= 0.095 * (1 - drop);
            az -= 0.14 * snap;
            ay += 0.085 * snap - 0.22 * drop;
            aRotZ -= 0.38 * snap;
          } else if (ab.style === "smoke_cast") {
            ax -= 0.085 * (1 - drop);
            az -= 0.12 * snap;
            ay += 0.055 * (1 - drop) - 0.18 * drop;
            aRotZ -= 0.30 * snap;
          } else if (ab.style === "snap_cast") {
            ax -= 0.07 * (1 - drop);
            az -= 0.15 * snap;
            ay += 0.04 * (1 - drop) - 0.18 * drop;
            aRotX += 0.32 * snap;
            aRotZ -= 0.42 * snap;
          } else if (ab.style === "rift_throw") {
            ax -= 0.09 * snap;
            az -= 0.16 * snap;
            ay -= 0.05 * snap + 0.18 * drop;
            aRotY += 0.52 * snap;
            aRotZ -= 0.60 * snap;
          } else if (ab.style === "cast") {
            ax -= 0.082 * (1 - drop);
            az -= 0.11 * snap;
            ay += 0.042 * (1 - drop) - 0.18 * drop;
            aRotZ -= 0.28 * snap;
          } else {
            // Overhand whip forward
            az -= 0.17 * snap;
            ay -= 0.065 * snap + 0.18 * drop;
            aRotZ -= 0.62 * snap;
          }
          if (dt < 0.16) {
            const gAmt = (1 - dt / 0.16) ** 1.5;
            castGlow.visible = true;
            castGlowMat.color.setHex(ab.accent ?? 0x7dd3fc);
            castGlowMat.opacity = 0.88 * gAmt;
            castGlow.position.set(0.16, 0.04, -0.02);
            castGlow.scale.setScalar(0.18 + 0.26 * (1 - gAmt));
          }
        } else {
          // Phase 3: smooth weapon re-equip [+0.28 .. +0.52]
          const back = 1 - THREE.MathUtils.smoothstep(dt, 0.28, 0.52);
          ay -= 0.20 * back;
          aRotZ -= 0.36 * back;
        }
      }
      rig.position.set(Math.min(0.245, aspect * 0.135) + bobX + ax,
        -0.175 + bobY - duck * 0.014 + recover + ay, -0.44 + 0.016 * kick + az);
      rig.rotation.x += aRotX;
      rig.rotation.y = 1.72 + bobX * 0.35 + aRotY;
      rig.rotation.z = 0.055 + 0.045 * kick + bobY * 0.3 + aRotZ;
    }
    const cycle = view && boltCycle(name, age, state?.shot, state?.states, t);
    if (cycle) {
      // The rig faces local +X. Roll around its barrel and dip the muzzle as the hands rise.
      rig.rotation.x += 0.14 * cycle.tilt;
      rig.rotation.z -= 0.045 * cycle.tilt;
      rig.position.y += 0.038 * cycle.tilt;
      rig.position.z += 0.054 * cycle.pull;
    }
    const showFlash = !suppressed && !(ab && ab.dt < 0.28) && (view ? view.muzzle[0] > 0 : kind !== "knife") && age < 0.04;
    flash.visible = showFlash;
    if (showFlash) {
      const fScale = 0.45 + 0.35 * (1 - age / 0.04);
      flash.scale.setScalar(fScale);
      flash.lobe.material.rotation = Math.PI * Math.sin((t - age) * 127.1);
    }

    const clear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      renderer.clearDepth();
      renderer.render(scene, camera);
    } finally {
      renderer.autoClear = clear;
    }
  }

  draw.dispose = () => {
    if (disposed) return;
    disposed = true;
    merged?.removeFromParent();
    activeView?.scene.removeFromParent();
    flash.lobe.material.map.dispose();
    for (const sprite of flash.children) sprite.material.dispose();
    castGlowMat.dispose();
    releaseAssets();
    scene.clear();
  };
  return draw;
}
