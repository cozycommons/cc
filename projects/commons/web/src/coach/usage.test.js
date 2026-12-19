import { afterEach, describe, expect, it } from 'vitest';
import {
  USAGE_KEY,
  USAGE_TTL_MS,
  clearUsage,
  installUsageCapture,
  readUsage,
  recordUsage,
  summarizeUsage,
  usageLabel,
  usageText,
  usageWhere,
} from './usage.js';

afterEach(() => {
  clearUsage();
  document.body.innerHTML = '';
});

describe('usage', () => {
  it('captures clicks on buttons with a digit-free label and the current view', () => {
    const stop = installUsageCapture(document);
    document.body.innerHTML = '<div><button aria-label="X-ray">x</button><button>Round 12 <b>clip</b></button><a href="#">link</a></div>';
    document.querySelector('button[aria-label]').click();
    document.querySelectorAll('button')[1].querySelector('b').click();
    document.querySelector('a').click();
    stop();
    document.querySelector('button[aria-label]').click();

    const events = readUsage();
    expect(events.map((e) => e.label)).toEqual(['X-ray', 'Round # clip']);
    expect(events[0].where).toBe('tab:matches');
  });

  it('skips clicks inside the usage panel', () => {
    const stop = installUsageCapture(document);
    document.body.innerHTML = '<div data-usage-skip><button>Copy summary</button></div>';
    document.querySelector('button').click();
    stop();
    expect(readUsage()).toEqual([]);
  });

  it('drops events older than the retention window', () => {
    const now = Date.now();
    recordUsage('click', 'Old', 'tab:queue', now - USAGE_TTL_MS - 1);
    recordUsage('click', 'New', 'tab:queue', now);
    expect(readUsage(now).map((e) => e.label)).toEqual(['New']);
    expect(JSON.parse(window.localStorage.getItem(USAGE_KEY))).toHaveLength(1);
  });

  it('summarizes counts per view and label for copying', () => {
    recordUsage('click', 'Flash Lab', 'viewer:study', 1000);
    recordUsage('click', 'Flash Lab', 'viewer:study', 2000);
    recordUsage('click', 'Radar', 'viewer:round', 3000);
    const events = readUsage(4000);
    expect(summarizeUsage(events)[0]).toMatchObject({ label: 'Flash Lab', count: 2, last: 2000 });
    expect(usageText(events, 4000)).toContain('2\tclick\tviewer:study\tFlash Lab');
  });

  it('labels views from the URL', () => {
    expect(usageWhere('?study=m1&mode=study')).toBe('viewer:study');
    expect(usageWhere('?map=bind')).toBe('viewer:lab');
    expect(usageWhere('?tab=trends')).toBe('tab:trends');
    const el = document.createElement('button');
    el.setAttribute('data-usage', 'Fight Study');
    el.textContent = 'ignored';
    expect(usageLabel(el)).toBe('Fight Study');
  });
});
