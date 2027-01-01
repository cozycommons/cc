import { z } from 'zod';
import { HomeError, isObject, type Snapshot } from './home.ts';

export const setupMessage = 'Open Smart Home to pair a bridge. For a simulator run python3 projects/home-bridge/bridge.py mock';
export const offlineMessage = 'Home is offline. Readings are last-known. Restart the existing bridge, then call get_home().';
const entity = /^(?:light|switch)\.[a-z][a-z0-9_]*$/;
export const commandLifetime = 30_000;
const claimLifetime = 15_000;
const freshFor = 90_000;

export type Desired = 'on' | 'off';
export type Outcomes = Record<string, string>;
export interface Intent {
  entity_ids: string[];
  state: Desired;
  idempotency_key: string;
  brightness_pct: number | null;
  client_id: string | null;
}
export interface Command {
  id: string;
  idempotency_key: string;
  source_mode: 'simulated' | 'live';
  entity_ids: string[];
  desired: Desired;
  brightness_pct: number | null;
  client_id: string | null;
  state: 'queued' | 'claimed' | 'done' | 'failed';
  outcomes: Outcomes | null;
  created_at: string;
  expires_at: string;
  claimed_at: string | null;
  finished_at: string | null;
}

const entityId = z.string().max(120).regex(entity);
const syncBody = z.strictObject({
  mode: z.enum(['simulated', 'live']),
  results: z.array(z.strictObject({
    id: z.guid(),
    outcomes: z.record(entityId, z.enum(['on', 'off', 'refused', 'unreachable', 'error']))
      .refine((outcomes) => Object.keys(outcomes).length <= 10),
  })).max(10).default([]),
});
export type Sync = z.infer<typeof syncBody>;

export function parseSync(raw: unknown): Sync {
  const parsed = syncBody.safeParse(raw);
  if (!parsed.success) throw new HomeError('Invalid bridge sync body.');
  return parsed.data;
}

export function parseIntent(raw: unknown): Intent {
  if (!isObject(raw) || Object.keys(raw).some((key) =>
    !['entity_ids', 'state', 'idempotency_key', 'brightness_pct', 'client_id'].includes(key))) {
    throw new HomeError('Invalid command.');
  }
  const { entity_ids: ids, state, idempotency_key: key, brightness_pct: brightness = null, client_id: client = null } = raw;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 10) throw new HomeError('Choose 1 to 10 devices.', 422, 'device_count');
  if (!ids.every((id): id is string => entityId.safeParse(id).success)) {
    throw new HomeError('Use exact light or switch entity IDs.', 422, 'device_ids');
  }
  if (new Set(ids).size !== ids.length) throw new HomeError('Choose each device only once.', 422, 'duplicate_ids');
  if (state !== 'on' && state !== 'off') throw new HomeError('State must be on or off.', 422, 'invalid_state');
  if (brightness !== null && (typeof brightness !== 'number' || !Number.isInteger(brightness) || brightness < 1 ||
      brightness > 100 || state !== 'on' || !ids.every((id) => id.startsWith('light.')))) {
    throw new HomeError('Brightness requires an integer from 1 to 100 and only lights turning on.', 422, 'invalid_brightness');
  }
  if (typeof key !== 'string' || !key || key.length > 200 || key.includes('\0')) {
    throw new HomeError('Use an idempotency_key of 1 to 200 characters.', 422, 'invalid_key');
  }
  if (client !== null && (typeof client !== 'string' || client.length > 200)) throw new HomeError('Invalid client_id.');
  return { entity_ids: ids, state, idempotency_key: key, brightness_pct: brightness, client_id: client };
}

const succeeded = (command: Command, outcomes: Outcomes) =>
  command.entity_ids.every((id) => Object.hasOwn(outcomes, id) && outcomes[id] === command.desired);

export function commandStatus(command: Command, now: number) {
  switch (command.state) {
    case 'done': return succeeded(command, command.outcomes ?? {}) ? 'done' : 'failed';
    case 'failed': return 'failed';
    case 'queued': return Date.parse(command.expires_at) <= now ? 'expired' : 'pending';
    case 'claimed': {
      const age = command.claimed_at ? now - Date.parse(command.claimed_at) : NaN;
      return age >= 0 && age <= claimLifetime ? 'pending' : 'unconfirmed';
    }
  }
}

/** The bridge's report for a claimed command, limited to the devices it asked about. */
export function settle(command: Command, reported: Outcomes) {
  const outcomes = Object.fromEntries(Object.entries(reported).filter(([id]) => command.entity_ids.includes(id)));
  return { outcomes, state: succeeded(command, outcomes) ? 'done' as const : 'failed' as const };
}

export function assertReplay(command: Command, intent: Intent, now: number) {
  if (JSON.stringify([command.entity_ids, command.desired, command.brightness_pct]) !==
      JSON.stringify([intent.entity_ids, intent.state, intent.brightness_pct])) {
    throw new HomeError('Idempotency conflict. This key was already used with different arguments.', 409, 'key_conflict');
  }
  if (Date.parse(command.created_at) < now - 10 * 60_000) {
    throw new HomeError('This request is over 10 minutes old. Use a fresh idempotency_key.', 409, 'key_expired');
  }
}

/** Checks a request against the last snapshot and says which bridge mode must claim it. */
export function commandSource(snapshot: Snapshot | null, intent: Intent, now: number): Command['source_mode'] {
  if (!snapshot) throw new HomeError(setupMessage, 409, 'setup_required');
  const age = now - Date.parse(snapshot.received_at);
  if (!(age >= 0 && age <= freshFor)) throw new HomeError(offlineMessage, 409, 'home_offline');
  const matches = snapshot.devices.filter((device) => intent.entity_ids.some((id) => id === device.entity_id));
  if (new Set(matches.map((device) => device.entity_id)).size !== intent.entity_ids.length) {
    throw new HomeError('One or more devices are not in your home.', 409, 'unknown_device');
  }
  if (matches.length !== intent.entity_ids.length) {
    throw new HomeError('Duplicate device IDs in snapshot. Check your bridge.', 409, 'ambiguous_device');
  }
  for (const device of matches) {
    const control = isObject(device.attributes) ? device.attributes.control : null;
    if (control !== 'off' && control !== 'on_off') {
      throw new HomeError('Device is read-only. Check your local bridge allowlist.', 409, 'read_only');
    }
    if (control === 'off' && intent.state === 'on') {
      throw new HomeError('Your local bridge allows turning this device off only.', 409, 'off_only');
    }
  }
  return snapshot.source_mode === 'simulated' || matches.every((device) => device.hardware_status === 'simulated')
    ? 'simulated' : 'live';
}

export function commandView(command: Command, now: number) {
  const { id, idempotency_key, entity_ids, desired, brightness_pct, created_at, expires_at, finished_at } = command;
  return {
    id, idempotency_key, entity_ids, state: desired, brightness_pct,
    status: commandStatus(command, now), simulated: command.source_mode === 'simulated',
    results: command.outcomes ?? {}, created_at, expires_at, finished_at,
  };
}
