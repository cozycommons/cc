// Client-side 1-bedroom NYC apartment physics & automation sandbox.
// Mirrors the outbound telemetry contract served by GET /smart-home/state so
// the full layout, layers, timeline scrubber, and voice parser can be tested
// interactively without touching any live home LAN or backend database.

export const DEFAULT_SANDBOX_LAYOUT = {
  rooms: [
    { id: 'living_room', name: 'Living / Office', x: 4, y: 6, w: 46, h: 60 },
    { id: 'kitchen', name: 'Kitchen', x: 4, y: 68, w: 28, h: 26 },
    { id: 'entry', name: 'Entry', x: 34, y: 68, w: 16, h: 26 },
    { id: 'bedroom', name: 'Bedroom', x: 52, y: 6, w: 44, h: 60 },
    { id: 'bath', name: 'Bath', x: 52, y: 68, w: 44, h: 26 },
  ],
};

function baseDevices() {
  return [
    { entity_id: 'switch.office_light', name: 'Office Light', room: 'living_room', category: 'plug', state: 'on', hardware_status: 'live', x_pct: 12, y_pct: 30, attributes: { watts: 18 } },
    { entity_id: 'switch.living_room_corner_lamp', name: 'Living Corner Lamp', room: 'living_room', category: 'plug', state: 'on', hardware_status: 'live', x_pct: 42, y_pct: 29, attributes: { watts: 14 } },
    { entity_id: 'switch.kitchen_cooking', name: 'Kitchen Cooking Plug', room: 'kitchen', category: 'plug', state: 'off', hardware_status: 'live', x_pct: 25, y_pct: 80, attributes: { watts: 0 } },
    { entity_id: 'media_player.living_room', name: 'Sonos Living Room', room: 'living_room', category: 'media', state: 'idle', hardware_status: 'live', x_pct: 26, y_pct: 55, attributes: { volume: 35 } },
    { entity_id: 'light.living_overhead_1', name: 'Living Overhead 1', room: 'living_room', category: 'light', state: 'on', hardware_status: 'simulated', x_pct: 24, y_pct: 36, attributes: { brightness: 82, kelvin: 3800 } },
    { entity_id: 'light.living_overhead_2', name: 'Living Overhead 2', room: 'living_room', category: 'light', state: 'on', hardware_status: 'simulated', x_pct: 36, y_pct: 40, attributes: { brightness: 82, kelvin: 3800 } },
    { entity_id: 'light.kitchen_overhead', name: 'Kitchen Overhead', room: 'kitchen', category: 'light', state: 'off', hardware_status: 'simulated', x_pct: 17, y_pct: 87, attributes: { brightness: 0, kelvin: 3600 } },
    { entity_id: 'light.entry_pendant', name: 'Entry Pendant', room: 'entry', category: 'light', state: 'off', hardware_status: 'simulated', x_pct: 45, y_pct: 83, attributes: { brightness: 0, kelvin: 3000 } },
    { entity_id: 'light.bedroom_overhead', name: 'Bedroom Overhead', room: 'bedroom', category: 'light', state: 'off', hardware_status: 'simulated', x_pct: 72, y_pct: 34, attributes: { brightness: 0, kelvin: 2700 } },
    { entity_id: 'light.bedroom_nightstand', name: 'Bedroom Nightstand', room: 'bedroom', category: 'light', state: 'off', hardware_status: 'simulated', x_pct: 86, y_pct: 52, attributes: { brightness: 0, kelvin: 2400 } },
    { entity_id: 'light.bath_vanity', name: 'Bath Vanity', room: 'bath', category: 'light', state: 'off', hardware_status: 'simulated', x_pct: 76, y_pct: 83, attributes: { brightness: 0, kelvin: 3200 } },
    { entity_id: 'climate.living_ptac', name: 'Living PTAC', room: 'living_room', category: 'climate', state: 'idle', hardware_status: 'simulated', x_pct: 28, y_pct: 18, attributes: { target_f: 70, current_f: 70.1, kw: 0 } },
    { entity_id: 'climate.bedroom_ptac', name: 'Bedroom PTAC', room: 'bedroom', category: 'climate', state: 'idle', hardware_status: 'simulated', x_pct: 74, y_pct: 18, attributes: { target_f: 68, current_f: 68.2, kw: 0 } },
    { entity_id: 'sensor.air_quality', name: 'Air Quality Sensor', room: 'living_room', category: 'air_quality', state: 'good', hardware_status: 'simulated', x_pct: 33, y_pct: 51, attributes: { co2_ppm: 640, pm25: 5.2, rh: 41 } },
    { entity_id: 'fan.air_purifier', name: 'Air Purifier', room: 'living_room', category: 'air_quality', state: 'low', hardware_status: 'simulated', x_pct: 12, y_pct: 55, attributes: { speed: 'low' } },
    { entity_id: 'binary_sensor.living_window', name: 'Living Window', room: 'living_room', category: 'window', state: 'closed', hardware_status: 'simulated', x_pct: 44, y_pct: 18, attributes: { open_minutes: 0 } },
    { entity_id: 'binary_sensor.bedroom_window', name: 'Bedroom Window', room: 'bedroom', category: 'window', state: 'closed', hardware_status: 'simulated', x_pct: 89, y_pct: 18, attributes: { open_minutes: 0 } },
    { entity_id: 'binary_sensor.entry_door', name: 'Entry Door', room: 'entry', category: 'window', state: 'closed', hardware_status: 'simulated', x_pct: 41, y_pct: 91, attributes: {} },
    { entity_id: 'binary_sensor.kitchen_sink_leak', name: 'Kitchen Sink Leak', room: 'kitchen', category: 'leak', state: 'dry', hardware_status: 'simulated', x_pct: 10, y_pct: 82, attributes: {} },
    { entity_id: 'binary_sensor.bath_sink_leak', name: 'Bath Sink Leak', room: 'bath', category: 'leak', state: 'dry', hardware_status: 'simulated', x_pct: 61, y_pct: 84, attributes: {} },
    { entity_id: 'binary_sensor.ptac_pan_leak', name: 'PTAC Drip Pan', room: 'living_room', category: 'leak', state: 'dry', hardware_status: 'simulated', x_pct: 15, y_pct: 18, attributes: {} },
    { entity_id: 'binary_sensor.living_presence', name: 'Living mmWave', room: 'living_room', category: 'presence', state: 'occupied', hardware_status: 'simulated', x_pct: 19, y_pct: 45, attributes: {} },
    { entity_id: 'vacuum.apartment_bot', name: 'Robot Vacuum', room: 'entry', category: 'vacuum', state: 'docked', hardware_status: 'simulated', x_pct: 39, y_pct: 80, attributes: { battery: 100 } },
  ];
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function circadianKelvin(hour) {
  if (hour >= 7 && hour < 17) return 4200;
  if (hour >= 17 && hour < 21) return 3000;
  return 2400;
}

function outdoorWinterTempF(hour) {
  // Typical NYC January diurnal curve: 26°F at 5am, 38°F at 3pm
  const phase = ((hour - 5) / 24) * Math.PI * 2;
  return round1(32 - 6 * Math.cos(phase));
}

function updateDevice(devices, entityId, patch) {
  return devices.map((d) => {
    if (d.entity_id !== entityId) return d;
    return {
      ...d,
      ...patch,
      attributes: patch.attributes ? { ...d.attributes, ...patch.attributes } : d.attributes,
    };
  });
}

function pushEvent(events, ts, title, detail, severity = 'info') {
  return [...events.slice(-49), { ts, title, detail, severity }];
}

function stepPhysics(sim, minutes) {
  const steps = Math.max(1, Math.round(minutes / 15));
  const dtHours = (minutes / steps) / 60;
  let {
    clockMs,
    homeMode,
    anyoneHome,
    sleeveSealed,
    livingTempF,
    bedroomTempF,
    livingTargetF,
    bedroomTargetF,
    co2Ppm,
    pm25Ugm3,
    humidityPct,
    smartKwh,
    naiveKwh,
    livingWindowOpen,
    bedroomWindowOpen,
    cooking,
    leakActive,
    vacuumState,
    vacuumCleanedToday,
    devices,
    history,
    events,
  } = sim;

  for (let i = 0; i < steps; i += 1) {
    clockMs += (minutes / steps) * 60_000;
    const d = new Date(clockMs);
    const hour = d.getUTCHours() + d.getUTCMinutes() / 60;
    const outF = outdoorWinterTempF(hour);
    const ts = d.toISOString();

    const baseUa = sleeveSealed ? 0.065 : 0.115;
    const livingUa = baseUa + (livingWindowOpen ? 0.24 : 0);
    const bedUa = baseUa + (bedroomWindowOpen ? 0.22 : 0);

    // Passive heat loss toward outdoor temp + internal body/plug gain
    const internalGain = anyoneHome ? 0.35 : 0.05;
    livingTempF += (-(livingTempF - outF) * livingUa + internalGain) * dtHours;
    bedroomTempF += (-(bedroomTempF - outF) * bedUa + (anyoneHome ? 0.15 : 0.02)) * dtHours;

    // Window interlock pauses PTAC when open
    let livingPtacState = 'idle';
    let bedPtacState = 'idle';
    let livingKw = 0;
    let bedKw = 0;

    if (!livingWindowOpen && sim.livingHvacMode !== 'off' && livingTempF < livingTargetF - 0.4) {
      const heat = Math.min(livingTargetF - livingTempF + 0.3, 4.2 * dtHours);
      livingTempF += heat;
      livingPtacState = 'heating';
      livingKw = 1.65;
      smartKwh += livingKw * (heat / (4.2 * dtHours)) * dtHours;
    }
    if (!bedroomWindowOpen && sim.bedroomHvacMode !== 'off' && bedroomTempF < bedroomTargetF - 0.4) {
      const heat = Math.min(bedroomTargetF - bedroomTempF + 0.3, 3.8 * dtHours);
      bedroomTempF += heat;
      bedPtacState = 'heating';
      bedKw = 1.35;
      smartKwh += bedKw * (heat / (3.8 * dtHours)) * dtHours;
    }

    // Parallel naive baseline (unsealed sleeves, constant 71°F both rooms 24/7, no window interlock)
    const naiveLossLiving = Math.max(0, 71 - outF) * 0.115 * dtHours;
    const naiveLossBed = Math.max(0, 71 - outF) * 0.115 * dtHours;
    naiveKwh += ((naiveLossLiving / 4.2) * 1.65 + (naiveLossBed / 3.8) * 1.35) * dtHours * 4;

    // Air quality physics
    const occCo2 = anyoneHome ? 125 : 0;
    const ventRate = (livingWindowOpen || bedroomWindowOpen) ? 1.8 : (sleeveSealed ? 0.26 : 0.38);
    co2Ppm = clamp(co2Ppm + (occCo2 - (co2Ppm - 420) * ventRate) * dtHours, 420, 2200);

    const purifierRate = pm25Ugm3 > 25 ? 2.8 : 1.1;
    const cookInput = cooking ? 180 : 4;
    pm25Ugm3 = clamp(pm25Ugm3 + (cookInput - (pm25Ugm3 - 4.5) * purifierRate) * dtHours, 3.5, 160);
    if (cooking && i === steps - 1) {
      cooking = false;
    }

    humidityPct = clamp(humidityPct + ((anyoneHome ? 1.5 : 0.2) - (humidityPct - 28) * ventRate * 0.6) * dtHours, 22, 65);

    if (vacuumState === 'cleaning' && minutes >= 45) {
      vacuumState = 'docked';
      vacuumCleanedToday = true;
      events = pushEvent(events, ts, 'Robot Vacuum docked', '1-bed run complete (42 min)', 'info');
    }

    const purifierSpeed = sim.purifierManual
      ? sim.purifierManual
      : (pm25Ugm3 >= 35 ? 'turbo' : pm25Ugm3 >= 15 ? 'medium' : 'low');
    const aqState = co2Ppm >= 1200 || pm25Ugm3 >= 35 ? 'alert' : 'good';

    const livingOff = sim.livingHvacMode === 'off';
    const bedOff = sim.bedroomHvacMode === 'off';
    devices = updateDevice(devices, 'climate.living_ptac', {
      state: livingOff ? 'off' : (livingWindowOpen ? 'paused_window' : livingPtacState),
      attributes: {
        target_f: livingTargetF,
        current_f: round1(livingTempF),
        kw: livingOff ? 0 : livingKw,
        hvac_mode: livingOff ? 'off' : 'heat',
      },
    });
    devices = updateDevice(devices, 'climate.bedroom_ptac', {
      state: bedOff ? 'off' : (bedroomWindowOpen ? 'paused_window' : bedPtacState),
      attributes: {
        target_f: bedroomTargetF,
        current_f: round1(bedroomTempF),
        kw: bedOff ? 0 : bedKw,
        hvac_mode: bedOff ? 'off' : 'heat',
      },
    });
    devices = updateDevice(devices, 'sensor.air_quality', {
      state: aqState,
      attributes: { co2_ppm: Math.round(co2Ppm), pm25: round1(pm25Ugm3), rh: Math.round(humidityPct) },
    });
    devices = updateDevice(devices, 'fan.air_purifier', {
      state: purifierSpeed,
      attributes: { speed: purifierSpeed },
    });
    devices = updateDevice(devices, 'vacuum.apartment_bot', {
      state: vacuumState,
      attributes: { battery: vacuumState === 'cleaning' ? 76 : 100 },
    });
    devices = updateDevice(devices, 'binary_sensor.living_presence', {
      state: anyoneHome ? 'occupied' : 'clear',
    });

    history = [
      ...history.slice(-47),
      {
        ts,
        outdoor_temp_f: outF,
        living_room_temp_f: round1(livingTempF),
        bedroom_temp_f: round1(bedroomTempF),
        co2_ppm: Math.round(co2Ppm),
        humidity_pct: Math.round(humidityPct),
        pm25_ugm3: round1(pm25Ugm3),
      },
    ];
  }

  return {
    ...sim,
    clockMs,
    homeMode,
    anyoneHome,
    sleeveSealed,
    livingTempF: round1(livingTempF),
    bedroomTempF: round1(bedroomTempF),
    livingTargetF,
    bedroomTargetF,
    co2Ppm: Math.round(co2Ppm),
    pm25Ugm3: round1(pm25Ugm3),
    humidityPct: Math.round(humidityPct),
    smartKwh: round1(smartKwh),
    naiveKwh: round1(Math.max(naiveKwh, smartKwh + 0.1)),
    livingWindowOpen,
    bedroomWindowOpen,
    cooking,
    leakActive,
    vacuumState,
    vacuumCleanedToday,
    devices,
    history,
    events,
  };
}

export function buildRoomSummary(devices, summary) {
  const map = {};
  for (const dev of devices) {
    if (!map[dev.room]) {
      map[dev.room] = {
        temp_f: null,
        lights_on: 0,
        active_leaks: 0,
        open_windows: 0,
        device_count: 0,
      };
    }
    const entry = map[dev.room];
    entry.device_count += 1;
    if ((dev.category === 'light' || dev.category === 'plug') && dev.state === 'on') {
      entry.lights_on += 1;
    }
    if (dev.category === 'leak' && dev.state === 'wet') {
      entry.active_leaks += 1;
    }
    if (dev.category === 'window' && dev.state === 'open') {
      entry.open_windows += 1;
    }
    if (dev.category === 'climate' && typeof dev.attributes?.current_f === 'number') {
      entry.temp_f = dev.attributes.current_f;
    }
  }
  if (summary) {
    if (map.living_room && map.living_room.temp_f == null && typeof summary.living_room_temp_f === 'number') {
      map.living_room.temp_f = summary.living_room_temp_f;
    }
    if (map.bedroom && map.bedroom.temp_f == null && typeof summary.bedroom_temp_f === 'number') {
      map.bedroom.temp_f = summary.bedroom_temp_f;
    }
  }
  return map;
}

export function sandboxToApiState(sim, layoutOverride = null, pinsOverride = null) {
  const layout = layoutOverride || sim.layout;
  const pins = pinsOverride || sim.pins || {};
  const devices = sim.devices.map((d) => (pins[d.entity_id] ? { ...d, ...pins[d.entity_id] } : d));
  const liveCount = devices.filter((d) => d.hardware_status === 'live').length;
  const savedKwh = round1(Math.max(sim.naiveKwh - sim.smartKwh, 0));
  const savingsPct = sim.naiveKwh > 0 ? round1((savedKwh / sim.naiveKwh) * 100) : 0;
  const savedUsd = round1(savedKwh * 0.34); // NYC ConEd ~$0.34/kWh
  const outF = outdoorWinterTempF(new Date(sim.clockMs).getUTCHours());
  const activeLeaks = devices.filter((d) => d.category === 'leak' && d.state === 'wet').length;

  const summary = {
    home_mode: sim.homeMode,
    anyone_home: sim.anyoneHome,
    guest_mode: false,
    sleeve_sealed: sim.sleeveSealed,
    outdoor_temp_f: outF,
    living_room_temp_f: sim.livingTempF,
    bedroom_temp_f: sim.bedroomTempF,
    co2_ppm: sim.co2Ppm,
    pm25_ugm3: sim.pm25Ugm3,
    humidity_pct: sim.humidityPct,
    active_leaks: activeLeaks,
    vacuum_state: sim.vacuumState,
    hardware_live: liveCount,
    hardware_total: devices.length,
    energy: {
      smart_kwh: sim.smartKwh,
      naive_kwh: sim.naiveKwh,
      saved_kwh: savedKwh,
      savings_pct: savingsPct,
      saved_usd: savedUsd,
    },
  };

  const roomSummary = buildRoomSummary(devices, summary);
  return {
    profile: {
      id: 'sandbox-1bed',
      name: 'NYC 1-Bed Sandbox',
      layout,
      device_pins: pins,
      has_ingest_token: false,
      ingest_token_prefix: null,
    },
    snapshot: {
      source_mode: 'simulated',
      received_at: new Date(sim.clockMs).toISOString(),
      summary,
      room_summary: roomSummary,
      devices,
      history: sim.history,
      events: sim.events,
    },
    room_summary: roomSummary,
  };
}

export function createSandboxSim() {
  const startClock = Date.UTC(2026, 0, 15, 7, 0, 0);
  let sim = {
    clockMs: startClock,
    layout: structuredClone(DEFAULT_SANDBOX_LAYOUT),
    pins: {},
    homeMode: 'Home',
    anyoneHome: true,
    sleeveSealed: true,
    livingTempF: 69.4,
    bedroomTempF: 67.6,
    livingTargetF: 70,
    bedroomTargetF: 68,
    livingHvacMode: 'heat',
    bedroomHvacMode: 'heat',
    purifierManual: null,
    co2Ppm: 620,
    pm25Ugm3: 5.1,
    humidityPct: 40,
    smartKwh: 8.4,
    naiveKwh: 14.8,
    livingWindowOpen: false,
    bedroomWindowOpen: false,
    cooking: false,
    leakActive: false,
    vacuumState: 'docked',
    vacuumCleanedToday: false,
    devices: baseDevices(),
    history: [],
    events: [
      {
        ts: new Date(startClock).toISOString(),
        title: 'Sandbox twin initialized',
        detail: 'NYC winter baseline active with PTAC sleeve seal enabled',
        severity: 'info',
      },
    ],
  };

  // Pre-seed 8 hours of realistic morning history so charts and scrubber work immediately
  for (let h = 0; h < 8; h += 1) {
    sim = stepPhysics(sim, 30);
  }
  return sim;
}

export function applySandboxAction(sim, action) {
  const ts = new Date(sim.clockMs).toISOString();
  const next = {
    ...sim,
    devices: sim.devices.map((d) => ({ ...d, attributes: { ...d.attributes } })),
    events: [...sim.events],
    history: [...sim.history],
  };

  switch (action) {
    case 'leave': {
      next.homeMode = 'Away';
      next.anyoneHome = false;
      next.livingTargetF = 58;
      next.bedroomTargetF = 58;
      next.devices = next.devices.map((d) =>
        (d.category === 'light' || d.category === 'plug')
          ? { ...d, state: 'off', attributes: { ...d.attributes, brightness: 0, watts: 0 } }
          : d,
      );
      if (!next.vacuumCleanedToday) {
        next.vacuumState = 'cleaning';
        next.events = pushEvent(next.events, ts, 'Away mode (+10m grace)', 'PTACs set to 58°F, lights off, vacuum dispatched', 'info');
      } else {
        next.events = pushEvent(next.events, ts, 'Away mode (+10m grace)', 'PTACs set to 58°F, lights off', 'info');
      }
      return stepPhysics(next, 15);
    }
    case 'arrive': {
      const kelvin = circadianKelvin(new Date(next.clockMs).getUTCHours());
      next.homeMode = 'Home';
      next.anyoneHome = true;
      next.livingTargetF = 70;
      next.bedroomTargetF = 68;
      next.devices = updateDevice(next.devices, 'switch.living_room_corner_lamp', { state: 'on', attributes: { watts: 14 } });
      next.devices = updateDevice(next.devices, 'light.entry_pendant', { state: 'on', attributes: { brightness: 65, kelvin } });
      next.devices = updateDevice(next.devices, 'light.living_overhead_1', { state: 'on', attributes: { brightness: 80, kelvin } });
      if (next.vacuumState === 'cleaning') {
        next.vacuumState = 'docked';
      }
      next.events = pushEvent(next.events, ts, 'Arrived home', `Restored 70°/68°F and ${kelvin}K lighting`, 'info');
      return stepPhysics(next, 15);
    }
    case 'work': {
      next.homeMode = 'Work';
      next.anyoneHome = true;
      next.livingTargetF = 70;
      next.bedroomTargetF = 65;
      next.devices = updateDevice(next.devices, 'switch.office_light', { state: 'on', attributes: { watts: 18 } });
      next.devices = updateDevice(next.devices, 'light.living_overhead_1', { state: 'on', attributes: { brightness: 90, kelvin: 4200 } });
      next.devices = updateDevice(next.devices, 'light.living_overhead_2', { state: 'on', attributes: { brightness: 90, kelvin: 4200 } });
      next.events = pushEvent(next.events, ts, 'Work scene', 'Office light ON, living lamps 4200K, bedroom 65°F', 'info');
      return stepPhysics(next, 15);
    }
    case 'movie': {
      next.homeMode = 'Movie';
      next.anyoneHome = true;
      next.devices = updateDevice(next.devices, 'switch.office_light', { state: 'off', attributes: { watts: 0 } });
      next.devices = updateDevice(next.devices, 'light.living_overhead_1', { state: 'on', attributes: { brightness: 18, kelvin: 2400 } });
      next.devices = updateDevice(next.devices, 'light.living_overhead_2', { state: 'off', attributes: { brightness: 0 } });
      next.devices = updateDevice(next.devices, 'media_player.living_room', { state: 'playing', attributes: { volume: 48 } });
      next.events = pushEvent(next.events, ts, 'Movie scene', 'Living lights dimmed to 18% warm, Sonos playing', 'info');
      return stepPhysics(next, 15);
    }
    case 'goodnight': {
      next.homeMode = 'Sleep';
      next.anyoneHome = true;
      next.livingTargetF = 62;
      next.bedroomTargetF = 66;
      next.devices = next.devices.map((d) =>
        (d.category === 'light' || d.category === 'plug')
          ? { ...d, state: 'off', attributes: { ...d.attributes, brightness: 0, watts: 0 } }
          : d,
      );
      next.devices = updateDevice(next.devices, 'media_player.living_room', { state: 'idle', attributes: { volume: 25 } });
      next.events = pushEvent(next.events, ts, 'Goodnight routine', 'All lights off, bedroom 66°F, living 62°F', 'info');
      return stepPhysics(next, 15);
    }
    case 'cook': {
      next.cooking = true;
      next.pm25Ugm3 = 88;
      next.devices = updateDevice(next.devices, 'switch.kitchen_cooking', { state: 'on', attributes: { watts: 1150 } });
      next.devices = updateDevice(next.devices, 'light.kitchen_overhead', { state: 'on', attributes: { brightness: 100, kelvin: 4000 } });
      next.events = pushEvent(next.events, ts, 'Cooking PM2.5 spike', 'PM2.5 hit 88 ug/m3, air purifier set to Turbo', 'warning');
      return stepPhysics(next, 15);
    }
    case 'toggle_window': {
      next.livingWindowOpen = !next.livingWindowOpen;
      next.devices = updateDevice(next.devices, 'binary_sensor.living_window', {
        state: next.livingWindowOpen ? 'open' : 'closed',
        attributes: { open_minutes: next.livingWindowOpen ? 3 : 0 },
      });
      next.events = pushEvent(
        next.events,
        ts,
        next.livingWindowOpen ? 'Living window opened' : 'Living window closed',
        next.livingWindowOpen ? 'Living PTAC paused by window interlock' : 'Living PTAC resumed normal schedule',
        next.livingWindowOpen ? 'warning' : 'info',
      );
      return stepPhysics(next, 15);
    }
    case 'toggle_leak': {
      next.leakActive = !next.leakActive;
      next.devices = updateDevice(next.devices, 'binary_sensor.kitchen_sink_leak', {
        state: next.leakActive ? 'wet' : 'dry',
      });
      next.events = pushEvent(
        next.events,
        ts,
        next.leakActive ? 'LEAK: Kitchen sink wet' : 'Kitchen sink leak cleared',
        next.leakActive ? 'Sonos alert chime played and push alert fired' : 'Sensor back to dry',
        next.leakActive ? 'critical' : 'info',
      );
      return next;
    }
    case 'toggle_seal': {
      next.sleeveSealed = !next.sleeveSealed;
      next.events = pushEvent(
        next.events,
        ts,
        next.sleeveSealed ? 'PTAC sleeve seal enabled' : 'PTAC sleeve seal removed',
        next.sleeveSealed ? 'Infiltration reduced ($25 weatherstripping)' : 'Drafty NYC PTAC sleeve active',
        'info',
      );
      return stepPhysics(next, 30);
    }
    case 'step_hour':
      return stepPhysics(next, 60);
    case 'run_day': {
      let cur = applySandboxAction(next, 'work');
      cur = stepPhysics(cur, 180);
      cur = applySandboxAction(cur, 'leave');
      cur = stepPhysics(cur, 360);
      cur = applySandboxAction(cur, 'arrive');
      cur = applySandboxAction(cur, 'cook');
      cur = stepPhysics(cur, 90);
      cur = applySandboxAction(cur, 'movie');
      cur = stepPhysics(cur, 120);
      cur = applySandboxAction(cur, 'goodnight');
      cur = stepPhysics(cur, 300);
      return cur;
    }
    case 'reset':
      return createSandboxSim();
    default:
      return next;
  }
}

export function runSandboxVoice(sim, rawCommand) {
  const text = (rawCommand || '').trim();
  const cmd = text.toLowerCase();
  const ts = new Date(sim.clockMs).toISOString();
  const sttMs = 680 + (text.length * 7) % 110;
  const intentMs = 14 + (text.length % 19);
  const totalMs = sttMs + intentMs;

  if (!cmd) {
    return { nextSim: sim, reply: 'Enter a voice command to test.', sttMs: 0, intentMs: 0, totalMs: 0 };
  }

  let nextSim = sim;
  let reply = '';

  const tempMatch = cmd.match(/(bedroom|living|office).*?(\d{2})/);
  if (tempMatch) {
    const roomKey = tempMatch[1] === 'bedroom' ? 'bedroom' : 'living';
    const target = clamp(Number(tempMatch[2]), 55, 78);
    nextSim = {
      ...sim,
      livingTargetF: roomKey === 'living' ? target : sim.livingTargetF,
      bedroomTargetF: roomKey === 'bedroom' ? target : sim.bedroomTargetF,
      events: pushEvent(sim.events, ts, `Voice: ${roomKey} ${target}°F`, `"${text}" (${totalMs} ms local)`, 'info'),
    };
    nextSim = stepPhysics(nextSim, 15);
    reply = `Set ${roomKey === 'bedroom' ? 'Bedroom' : 'Living Room'} PTAC to ${target}°F.`;
  } else if (cmd.includes('goodnight') || cmd.includes('sleep') || cmd.includes('bedtime')) {
    nextSim = applySandboxAction(sim, 'goodnight');
    reply = 'Goodnight routine running. Lights off and bedroom set to 66°F.';
  } else if (cmd.includes('movie')) {
    nextSim = applySandboxAction(sim, 'movie');
    reply = 'Movie mode enabled. Living room dimmed to warm 18%.';
  } else if (cmd.includes('work')) {
    nextSim = applySandboxAction(sim, 'work');
    reply = 'Work mode active. Office light on and living lamps set to 4200K.';
  } else if (cmd.includes('leaving') || cmd.includes('leave') || cmd.includes('away')) {
    nextSim = applySandboxAction(sim, 'leave');
    reply = 'Away mode active. PTACs lowered to 58°F and lights switched off.';
  } else if (cmd.includes('home') || cmd.includes('arrive')) {
    nextSim = applySandboxAction(sim, 'arrive');
    reply = 'Welcome home. Restored living room to 70°F.';
  } else if (cmd.includes('office') && (cmd.includes('off') || cmd.includes('on'))) {
    const state = cmd.includes('off') ? 'off' : 'on';
    nextSim = {
      ...sim,
      devices: updateDevice(sim.devices, 'switch.office_light', { state, attributes: { watts: state === 'on' ? 18 : 0 } }),
      events: pushEvent(sim.events, ts, `Voice: Office Light ${state.toUpperCase()}`, `"${text}" (${totalMs} ms local)`, 'info'),
    };
    reply = `Turned Office Light ${state}.`;
  } else if (cmd.includes('lamp') && (cmd.includes('off') || cmd.includes('on'))) {
    const state = cmd.includes('off') ? 'off' : 'on';
    nextSim = {
      ...sim,
      devices: updateDevice(sim.devices, 'switch.living_room_corner_lamp', { state, attributes: { watts: state === 'on' ? 14 : 0 } }),
      events: pushEvent(sim.events, ts, `Voice: Corner Lamp ${state.toUpperCase()}`, `"${text}" (${totalMs} ms local)`, 'info'),
    };
    reply = `Turned Living Corner Lamp ${state}.`;
  } else if (cmd.includes('vacuum')) {
    const start = !cmd.includes('dock') && !cmd.includes('stop');
    nextSim = {
      ...sim,
      vacuumState: start ? 'cleaning' : 'docked',
      devices: updateDevice(sim.devices, 'vacuum.apartment_bot', { state: start ? 'cleaning' : 'docked' }),
      events: pushEvent(sim.events, ts, `Voice: Vacuum ${start ? 'started' : 'docked'}`, `"${text}" (${totalMs} ms local)`, 'info'),
    };
    reply = start ? 'Started robot vacuum cleaning run.' : 'Sending robot vacuum back to dock.';
  } else if (cmd.includes('leak')) {
    const leaks = sim.devices.filter((d) => d.category === 'leak' && d.state === 'wet');
    reply = leaks.length
      ? `Alert: ${leaks.map((l) => l.name).join(', ')} reporting wet.`
      : 'All three leak sensors are dry.';
  } else if (cmd.includes('cook')) {
    nextSim = applySandboxAction(sim, 'cook');
    reply = 'Kitchen cooking plug on. Purifier watching PM2.5.';
  } else if (cmd.includes('window')) {
    nextSim = applySandboxAction(sim, 'toggle_window');
    reply = nextSim.livingWindowOpen ? 'Living window open; PTAC paused.' : 'Living window closed; PTAC resumed.';
  } else {
    reply = `Living ${sim.livingTempF}°F, bedroom ${sim.bedroomTempF}°F, CO2 ${sim.co2Ppm} ppm, ${sim.leakActive ? '1 active leak' : 'all dry'}.`;
  }

  return { nextSim, reply, sttMs, intentMs, totalMs };
}

export function toggleSandboxDevice(sim, entityId) {
  const dev = sim.devices.find((d) => d.entity_id === entityId);
  if (!dev) return sim;
  const ts = new Date(sim.clockMs).toISOString();
  const next = {
    ...sim,
    devices: sim.devices.map((d) => ({ ...d, attributes: { ...d.attributes } })),
    events: [...sim.events],
    history: [...sim.history],
  };

  if (dev.category === 'light' || dev.category === 'plug') {
    const turnOn = dev.state !== 'on';
    const kelvin = circadianKelvin(new Date(next.clockMs).getUTCHours());
    next.devices = updateDevice(next.devices, entityId, {
      state: turnOn ? 'on' : 'off',
      attributes: dev.category === 'light'
        ? { brightness: turnOn ? 85 : 0, kelvin }
        : { watts: turnOn ? 18 : 0 },
    });
    next.events = pushEvent(next.events, ts, `${dev.name} ${turnOn ? 'ON' : 'OFF'}`, 'Toggled from 3D apartment view', 'info');
    return next;
  }

  if (dev.category === 'window') {
    if (entityId === 'binary_sensor.living_window') {
      return applySandboxAction(next, 'toggle_window');
    }
    const open = dev.state !== 'open';
    if (entityId === 'binary_sensor.bedroom_window') {
      next.bedroomWindowOpen = open;
    }
    next.devices = updateDevice(next.devices, entityId, {
      state: open ? 'open' : 'closed',
      attributes: { open_minutes: open ? 2 : 0 },
    });
    next.events = pushEvent(
      next.events,
      ts,
      `${dev.name} ${open ? 'opened' : 'closed'}`,
      open ? 'Contact sensor triggered' : 'Contact closed',
      open ? 'warning' : 'info',
    );
    return stepPhysics(next, 15);
  }

  if (dev.category === 'leak') {
    if (entityId === 'binary_sensor.kitchen_sink_leak') {
      return applySandboxAction(next, 'toggle_leak');
    }
    const wet = dev.state !== 'wet';
    next.devices = updateDevice(next.devices, entityId, { state: wet ? 'wet' : 'dry' });
    next.leakActive = next.devices.some((d) => d.category === 'leak' && d.state === 'wet');
    next.events = pushEvent(
      next.events,
      ts,
      wet ? `LEAK: ${dev.name} wet` : `${dev.name} dry`,
      wet ? 'Instant alert pushed and Sonos chime played' : 'Sensor cleared',
      wet ? 'critical' : 'info',
    );
    return next;
  }

  if (dev.category === 'vacuum') {
    const start = dev.state !== 'cleaning';
    next.vacuumState = start ? 'cleaning' : 'docked';
    next.devices = updateDevice(next.devices, entityId, {
      state: next.vacuumState,
      attributes: { battery: start ? 84 : 100 },
    });
    next.events = pushEvent(
      next.events,
      ts,
      start ? 'Robot Vacuum cleaning' : 'Robot Vacuum returning to dock',
      start ? 'Dispatching 1-bed floor run' : 'Charging at entry dock',
      'info',
    );
    return next;
  }

  if (dev.category === 'media') {
    const playing = dev.state !== 'playing';
    next.devices = updateDevice(next.devices, entityId, {
      state: playing ? 'playing' : 'idle',
      attributes: { volume: playing ? 42 : 30 },
    });
    next.events = pushEvent(next.events, ts, `Sonos ${playing ? 'playing' : 'paused'}`, 'Living room audio', 'info');
    return next;
  }

  return next;
}

export function stepSandboxPtac(sim, entityId, deltaF) {
  const ts = new Date(sim.clockMs).toISOString();
  const isBed = entityId === 'climate.bedroom_ptac';
  const nextTarget = clamp((isBed ? sim.bedroomTargetF : sim.livingTargetF) + deltaF, 55, 78);
  const next = {
    ...sim,
    livingTargetF: isBed ? sim.livingTargetF : nextTarget,
    bedroomTargetF: isBed ? nextTarget : sim.bedroomTargetF,
    livingHvacMode: isBed ? sim.livingHvacMode : 'heat',
    bedroomHvacMode: isBed ? 'heat' : sim.bedroomHvacMode,
    events: pushEvent(
      sim.events,
      ts,
      `${isBed ? 'Bedroom' : 'Living'} PTAC set to ${nextTarget}°F`,
      'Updated target temperature',
      'info',
    ),
  };
  return stepPhysics(next, 15);
}

export function setSandboxLight(sim, entityId, { on, brightnessPct, kelvin } = {}) {
  const dev = sim.devices.find((d) => d.entity_id === entityId);
  if (!dev) return sim;
  const ts = new Date(sim.clockMs).toISOString();
  const turnOn = on === undefined ? dev.state === 'on' : Boolean(on);
  const nextKelvin = kelvin !== undefined
    ? clamp(Math.round(kelvin), 2200, 5000)
    : (dev.attributes?.kelvin ?? circadianKelvin(new Date(sim.clockMs).getUTCHours()));
  const nextBrightness = turnOn
    ? clamp(Math.round(brightnessPct ?? (dev.attributes?.brightness > 0 ? dev.attributes.brightness : 85)), 5, 100)
    : 0;
  const nextAttributes = dev.category === 'light'
    ? { brightness: nextBrightness, kelvin: nextKelvin }
    : { watts: turnOn ? 18 : 0 };
  return {
    ...sim,
    devices: updateDevice(sim.devices, entityId, {
      state: turnOn ? 'on' : 'off',
      attributes: nextAttributes,
    }),
    events: pushEvent(
      sim.events,
      ts,
      `${dev.name} ${turnOn ? 'ON' : 'OFF'}`,
      dev.category === 'light' && turnOn ? `${nextBrightness}% · ${nextKelvin}K` : 'Updated state',
      'info',
    ),
  };
}

export function setSandboxRoomLights(sim, roomId, turnOn) {
  const ts = new Date(sim.clockMs).toISOString();
  const kelvin = circadianKelvin(new Date(sim.clockMs).getUTCHours());
  const normalized = roomId === 'bathroom' ? 'bath' : roomId;
  const matches = (d) => (d.room === roomId || d.room === normalized)
    && (d.category === 'light' || (d.category === 'plug' && /\b(light|lamp)\b/i.test(d.name)));
  const devices = sim.devices.map((d) => {
    if (!matches(d)) return d;
    if (d.category === 'light') {
      return {
        ...d,
        state: turnOn ? 'on' : 'off',
        attributes: {
          ...d.attributes,
          brightness: turnOn ? (d.attributes?.brightness > 0 ? d.attributes.brightness : 85) : 0,
          kelvin: d.attributes?.kelvin ?? kelvin,
        },
      };
    }
    return {
      ...d,
      state: turnOn ? 'on' : 'off',
      attributes: { ...d.attributes, watts: turnOn ? 18 : 0 },
    };
  });
  return {
    ...sim,
    devices,
    events: pushEvent(sim.events, ts, `Room lights ${turnOn ? 'ON' : 'OFF'}`, roomId.replace('_', ' '), 'info'),
  };
}

export function setSandboxClimate(sim, entityId, { temperature, hvacMode } = {}) {
  const ts = new Date(sim.clockMs).toISOString();
  const isBed = entityId === 'climate.bedroom_ptac';
  const nextTarget = temperature === undefined
    ? (isBed ? sim.bedroomTargetF : sim.livingTargetF)
    : clamp(Math.round(temperature), 55, 78);
  const nextMode = hvacMode ?? (temperature !== undefined ? 'heat' : (isBed ? sim.bedroomHvacMode : sim.livingHvacMode));
  const next = {
    ...sim,
    livingTargetF: isBed ? sim.livingTargetF : nextTarget,
    bedroomTargetF: isBed ? nextTarget : sim.bedroomTargetF,
    livingHvacMode: isBed ? sim.livingHvacMode : nextMode,
    bedroomHvacMode: isBed ? nextMode : sim.bedroomHvacMode,
    events: pushEvent(
      sim.events,
      ts,
      `${isBed ? 'Bedroom' : 'Living'} PTAC ${nextMode === 'off' ? 'OFF' : `${nextTarget}°F`}`,
      'Updated climate control',
      'info',
    ),
  };
  return stepPhysics(next, 15);
}

export function setSandboxMedia(sim, entityId, { playing, volume } = {}) {
  const dev = sim.devices.find((d) => d.entity_id === entityId);
  if (!dev) return sim;
  const ts = new Date(sim.clockMs).toISOString();
  const nextPlaying = playing === undefined ? dev.state === 'playing' : Boolean(playing);
  const nextVolume = volume === undefined
    ? (dev.attributes?.volume ?? 35)
    : clamp(Math.round(volume), 0, 100);
  return {
    ...sim,
    devices: updateDevice(sim.devices, entityId, {
      state: nextPlaying ? 'playing' : 'idle',
      attributes: { volume: nextVolume },
    }),
    events: pushEvent(sim.events, ts, `${dev.name} ${nextPlaying ? 'playing' : 'paused'}`, `Volume ${nextVolume}%`, 'info'),
  };
}

export function setSandboxPurifier(sim, entityId, speed) {
  const allowed = new Set(['low', 'medium', 'turbo']);
  if (!allowed.has(speed)) return sim;
  const ts = new Date(sim.clockMs).toISOString();
  return {
    ...sim,
    purifierManual: speed,
    devices: updateDevice(sim.devices, entityId, {
      state: speed,
      attributes: { speed },
    }),
    events: pushEvent(sim.events, ts, `Air Purifier ${speed}`, 'Updated fan speed', 'info'),
  };
}

