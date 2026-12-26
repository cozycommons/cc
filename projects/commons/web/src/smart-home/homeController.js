// Home Assistant-shaped control adapter.
//
// Every interactive control in SmartHomeApp calls `callService(domain, service, data)`
// using standard Home Assistant service names and payloads. Today the stub controller
// executes those calls against the local apartment physics engine; later, swapping to
// real Home Assistant calls (WebSocket or REST proxy) only replaces this adapter.

import {
  applySandboxAction,
  createSandboxSim,
  sandboxToApiState,
  setSandboxClimate,
  setSandboxLight,
  setSandboxMedia,
  setSandboxPurifier,
  setSandboxRoomLights,
  toggleSandboxDevice,
} from './sandboxEngine.js';
import { remapDevicesToLayout } from './layoutSchema.js';

export const SCENE_CATALOG = [
  { id: 'scene.home', action: 'arrive', mode: 'Home', label: 'Home' },
  { id: 'scene.work', action: 'work', mode: 'Work', label: 'Work' },
  { id: 'scene.movie', action: 'movie', mode: 'Movie', label: 'Movie' },
  { id: 'scene.cook', action: 'cook', mode: null, label: 'Cook' },
  { id: 'scene.sleep', action: 'goodnight', mode: 'Sleep', label: 'Sleep' },
  { id: 'scene.away', action: 'leave', mode: 'Away', label: 'Away' },
];

const SCENE_ACTIONS = Object.fromEntries(SCENE_CATALOG.map((scene) => [scene.id, scene.action]));

export function createStubHomeController(initialLayout = null, initialPins = null) {
  let sim = createSandboxSim();
  if (initialLayout?.rooms?.length) {
    const pins = initialPins ? { ...initialPins } : {};
    sim = {
      ...sim,
      layout: structuredClone(initialLayout),
      pins,
      devices: remapDevicesToLayout(sim.devices, initialLayout, pins),
    };
  }
  const listeners = new Set();

  function getState() {
    const raw = sandboxToApiState(sim);
    const remapped = remapDevicesToLayout(raw.snapshot.devices, raw.profile.layout, raw.profile.device_pins);
    return {
      ...raw,
      snapshot: {
        ...raw.snapshot,
        devices: remapped,
        captured_at: raw.snapshot.received_at,
        received_at: new Date().toISOString(),
      },
    };
  }

  function emit() {
    const state = getState();
    for (const listener of listeners) listener(state);
    return state;
  }

  function apply(nextSim) {
    sim = nextSim;
    return emit();
  }

  function setLayout(layout, pins = undefined) {
    if (!layout?.rooms?.length) return getState();
    const nextPins = pins === undefined ? (sim.pins || {}) : { ...pins };
    const nextLayout = structuredClone(layout);
    return apply({
      ...sim,
      layout: nextLayout,
      pins: nextPins,
      devices: remapDevicesToLayout(sim.devices, nextLayout, nextPins),
    });
  }

  async function callService(domain, service, data = {}) {
    const entityId = data.entity_id;

    if (domain === 'scene' && service === 'turn_on') {
      const action = SCENE_ACTIONS[entityId];
      if (!action) return getState();
      return apply(applySandboxAction(sim, action));
    }

    if (domain === 'light') {
      if (data.area_id && (service === 'turn_on' || service === 'turn_off')) {
        return apply(setSandboxRoomLights(sim, data.area_id, service === 'turn_on'));
      }
      if (!entityId) return getState();
      if (service === 'toggle') return apply(toggleSandboxDevice(sim, entityId));
      return apply(
        setSandboxLight(sim, entityId, {
          on: service === 'turn_on',
          brightnessPct: data.brightness_pct,
          kelvin: data.color_temp_kelvin,
        }),
      );
    }

    if (domain === 'switch') {
      if (!entityId) return getState();
      if (service === 'toggle') return apply(toggleSandboxDevice(sim, entityId));
      return apply(setSandboxLight(sim, entityId, { on: service === 'turn_on' }));
    }

    if (domain === 'climate') {
      if (!entityId) return getState();
      if (service === 'set_temperature') {
        return apply(setSandboxClimate(sim, entityId, { temperature: data.temperature }));
      }
      if (service === 'set_hvac_mode') {
        return apply(setSandboxClimate(sim, entityId, { hvacMode: data.hvac_mode }));
      }
    }

    if (domain === 'media_player') {
      if (!entityId) return getState();
      if (service === 'media_play_pause') {
        return apply(toggleSandboxDevice(sim, entityId));
      }
      if (service === 'volume_set') {
        return apply(setSandboxMedia(sim, entityId, { volume: Math.round((data.volume_level ?? 0) * 100) }));
      }
    }

    if (domain === 'vacuum') {
      if (!entityId) return getState();
      const dev = sim.devices.find((item) => item.entity_id === entityId);
      if (!dev) return getState();
      if (service === 'start' && dev.state !== 'cleaning') {
        return apply(toggleSandboxDevice(sim, entityId));
      }
      if (service === 'return_to_base' && dev.state === 'cleaning') {
        return apply(toggleSandboxDevice(sim, entityId));
      }
      return getState();
    }

    if (domain === 'fan' && service === 'set_preset_mode') {
      if (!entityId) return getState();
      return apply(setSandboxPurifier(sim, entityId, data.preset_mode));
    }

    return getState();
  }

  return {
    kind: 'stub',
    canControl: true,
    getState,
    setLayout,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    callService,
    simulate: {
      toggleSensor: (entityId) => apply(toggleSandboxDevice(sim, entityId)),
      stepHour: () => apply(applySandboxAction(sim, 'step_hour')),
      reset: () => {
        const prevLayout = sim.layout;
        const prevPins = sim.pins;
        const fresh = createSandboxSim();
        if (!prevLayout?.rooms?.length) return apply(fresh);
        return apply({
          ...fresh,
          layout: structuredClone(prevLayout),
          pins: prevPins ? { ...prevPins } : {},
          devices: remapDevicesToLayout(fresh.devices, prevLayout, prevPins || {}),
        });
      },
    },
  };
}
