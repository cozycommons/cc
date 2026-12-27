import { getUrl } from '../api.js';

async function json(response, fallback) {
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(typeof body?.detail === 'string' ? body.detail : fallback);
  return body;
}

export async function calculatePlan(query) {
  return json(await fetch(`${getUrl()}/chefs/roast/plan?${query}`), 'Could not plan the cook.');
}

export async function calculateTuning(payload) {
  return json(await fetch(`${getUrl()}/chefs/roast/tune`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }), 'Could not tune to this oven.');
}

export async function calculateForecast(payload) {
  return json(await fetch(`${getUrl()}/chefs/roast/forecast`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }), 'Could not update the estimate.');
}
