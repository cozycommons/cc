export const STALE_AFTER_MS = 10 * 60_000;
export const STUFFY_CO2_PPM = 1200;

const UNREACHABLE = new Set(['unavailable', 'unknown']);
const NUMBER_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];

const isLight = (device) => device.category === 'light'
  || (device.category === 'plug' && /\b(light|lamp)\b/i.test(device.name));
const roomKey = (id) => (id === 'bath' ? 'bathroom' : id);
const inRoom = (device, room) => roomKey(device.room) === roomKey(room.id);
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);

function lightingProfile(lightsOn) {
  if (!lightsOn.length) return { brightness: 0, kelvin: 3000 };
  let totalBrightness = 0;
  let totalKelvin = 0;
  for (const device of lightsOn) {
    const pct = isNumber(device.attributes?.brightness) ? device.attributes.brightness : 75;
    const kelvin = isNumber(device.attributes?.kelvin) ? device.attributes.kelvin : 3000;
    totalBrightness += Math.max(0.15, Math.min(1, pct / 100));
    totalKelvin += kelvin;
  }
  return {
    brightness: totalBrightness / lightsOn.length,
    kelvin: Math.round(totalKelvin / lightsOn.length),
  };
}

export function joinNames(names) {
  if (names.length < 2) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

function temperatureOf(room, devices, summary) {
  for (const { category, attributes = {} } of devices) {
    if (category !== 'climate') continue;
    const value = [attributes.current_f, attributes.current_temp_f, attributes.current_temperature, attributes.temp_f]
      .find(isNumber);
    if (value !== undefined) return Math.round(value);
  }
  const fallback = summary?.[`${room.id}_temp_f`];
  return isNumber(fallback) ? Math.round(fallback) : null;
}

function describeRoom(devices, lightsOn) {
  const parts = [];
  const lights = devices.filter(isLight);
  if (lightsOn.length) parts.push(`${joinNames(lightsOn.map((d) => d.name))} ${lightsOn.length === 1 ? 'is' : 'are'} on.`);
  else if (lights.some((d) => d.state === 'off')) parts.push('Lights off.');

  for (const device of devices) {
    if (device.category === 'leak' && device.state === 'wet') parts.push(`${device.name} detected water.`);
    if (device.category === 'window' && ['open', 'closed'].includes(device.state)) parts.push(`${device.name} is ${device.state}.`);
    if (device.category === 'vacuum' && !UNREACHABLE.has(device.state)) parts.push(`${device.name} is ${device.state.replaceAll('_', ' ')}.`);
    if (UNREACHABLE.has(device.state)) parts.push(`${device.name} is not responding.`);
  }
  const leakSensors = devices.filter((d) => d.category === 'leak');
  if (leakSensors.length && leakSensors.every((d) => d.state === 'dry')) parts.push('No leaks.');
  return parts.join(' ') || 'No devices here yet.';
}

function timeSince(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}

export function readHome(state, now = Date.now()) {
  const layout = state?.profile?.layout?.rooms ?? [];
  const snapshot = state?.snapshot ?? null;
  const devices = snapshot?.devices ?? [];
  const summary = snapshot?.summary ?? {};

  const rooms = layout.map((room) => {
    const own = devices.filter((device) => inRoom(device, room));
    const lights = own.filter(isLight);
    const lightsOn = lights.filter((device) => device.state === 'on');
    const light = lightingProfile(lightsOn);
    return {
      ...room,
      devices: own,
      lightsCount: lights.length,
      lightsOnCount: lightsOn.length,
      lit: lightsOn.length > 0,
      brightness: light.brightness,
      kelvin: light.kelvin,
      wet: own.some((device) => device.category === 'leak' && device.state === 'wet'),
      heating: own.some((device) => device.category === 'climate' && device.state === 'heating'),
      windowOpen: own.some((device) => device.category === 'window' && device.state === 'open'),
      playing: own.some((device) => device.category === 'media' && device.state === 'playing'),
      vacuumCleaning: own.some((device) => device.category === 'vacuum' && device.state === 'cleaning'),
      temperature: temperatureOf(room, own, summary),
      detail: describeRoom(own, lightsOn),
    };
  });
  if (!snapshot) {
    return {
      rooms,
      connected: false,
      stale: false,
      urgent: false,
      headline: '',
      updated: '',
      alerts: [],
      source: null,
      mode: null,
      outdoorTemp: null,
      co2: null,
      pm25: null,
      humidity: null,
    };
  }

  const age = Math.max(0, now - Date.parse(snapshot.received_at ?? snapshot.captured_at));
  const stale = !(age <= STALE_AFTER_MS);
  const wet = devices.filter((device) => device.category === 'leak' && device.state === 'wet');
  const leakSensors = devices.filter((device) => device.category === 'leak');
  const silent = devices.filter((device) => UNREACHABLE.has(device.state));
  const lightCount = devices.filter((device) => isLight(device) && device.state === 'on').length;

  const alerts = [];
  if (isNumber(summary.co2_ppm) && summary.co2_ppm >= STUFFY_CO2_PPM) alerts.push('The air is stuffy. Open a window for a few minutes.');
  if (silent.length) alerts.push(`${joinNames(silent.map((device) => device.name))} ${silent.length === 1 ? 'is' : 'are'} not responding.`);

  const facts = [];
  if (devices.some(isLight)) {
    facts.push(lightCount ? `${NUMBER_WORDS[lightCount]?.toLowerCase() ?? lightCount} ${lightCount === 1 ? 'light' : 'lights'} on` : 'lights off');
  }
  const measured = rooms.find((room) => room.id === 'bedroom' && room.temperature !== null)
    ?? rooms.find((room) => room.temperature !== null);
  if (measured) facts.push(`${measured.name.toLowerCase()} ${measured.temperature}°`);
  if (leakSensors.length && leakSensors.every((device) => device.state === 'dry')) facts.push('no leaks');

  let headline = capitalize(facts.join(', ')) || 'Your home is connected';
  if (stale) headline = 'Your home has stopped sending updates';
  if (wet.length) headline = `${stale ? 'Water was detected' : 'Water detected'}: ${joinNames(wet.map((device) => device.name))}`;
  if (wet.length && stale) alerts.unshift('Your home has stopped sending updates.');

  return {
    rooms,
    connected: true,
    stale,
    urgent: wet.length > 0,
    headline,
    updated: Number.isFinite(age) ? `${stale ? 'Last updated' : 'Updated'} ${timeSince(age)}` : 'Update time unknown',
    alerts,
    source: snapshot.source_mode,
    mode: summary.home_mode ?? null,
    outdoorTemp: isNumber(summary.outdoor_temp_f) ? Math.round(summary.outdoor_temp_f) : null,
    co2: isNumber(summary.co2_ppm) ? Math.round(summary.co2_ppm) : null,
    pm25: isNumber(summary.pm25_ugm3) ? Math.round(summary.pm25_ugm3) : null,
    humidity: isNumber(summary.humidity_pct) ? Math.round(summary.humidity_pct) : null,
  };
}
