import assert from 'node:assert/strict';

const nowPath = '/api/vital/now';
const unavailable = 'The VITAL headcount is unavailable right now.';

export function prepare({ state }) {
  const empty = state === 'empty';
  return {
    wranglerConfig: 'wrangler.verify.jsonc',
    wranglerVars: { VERIFY_FEED_MODE: empty ? 'empty' : 'seeded' },
    expectedHttpStatuses: empty ? [{ method: 'GET', path: nowPath, status: 503 }] : [],
  };
}

async function sampleCount(sql) {
  const result = await sql('SELECT COUNT(*) AS count FROM samples');
  assert.equal(result.via, 'sqlite-readonly');
  return result.rows[0].count;
}

export async function seed({ request, sql }) {
  const response = await request(nowPath);
  assert.equal(response.status, 200);
  const first = await response.json();
  assert.equal(first.people, 191);
  assert.match(first.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-0[45]:00$/);
  const weekResponse = await request('/api/vital/week');
  assert.equal(weekResponse.status, 200);
  const week = await weekResponse.json();
  const day = (new Date(first.at.slice(0, 10) + 'T00:00:00Z').getUTCDay() + 6) % 7;
  assert.equal(first.typical, week.hours[day][Number(first.at.slice(11, 13))] ?? null);
  assert.equal(await sampleCount(sql), 1);

  const cached = await request(nowPath);
  assert.equal(cached.status, 200);
  assert.deepEqual(await cached.json(), first);
  assert.equal(await sampleCount(sql), 1);
}

async function act(webmcp, ref, action, args) {
  const result = await webmcp.act([{ ref, action, args }]);
  assert.equal(result.ok, true, JSON.stringify(result.error));
}

async function findControl(webmcp, label, action) {
  const controls = await webmcp.query({ text: label });
  assert.ok(Array.isArray(controls));
  const control = controls.find(entry => entry.label === label && entry.actions.includes(action));
  assert.ok(control, `Could not find "${label}" with action "${action}": ${JSON.stringify(controls)}`);
  return control;
}

async function verifyTouch(driver, capture, day, empty) {
  const { page } = driver;
  await driver.setViewport(320, 740);
  const session = await page.context().newCDPSession(page);
  async function tap(control) {
    await control.scrollIntoViewIfNeeded();
    const box = await control.boundingBox();
    assert.ok(box);
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
    });
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  try {
    assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true);
    assert.equal((await driver.diagnostics()).overflow.overflowing, false);

    const tabs = await page.getByRole('tab').all();
    assert.equal(tabs.length, 7);
    const previous = page.getByRole('button', { name: 'Previous hour' });
    const next = page.getByRole('button', { name: 'Next hour' });
    for (const control of [...tabs, previous, next]) {
      const size = await control.boundingBox();
      assert.ok(size?.width >= 44 && size.height >= 44, 'Touch target must be at least 44 by 44px');
    }

    await tap(page.getByRole('tab', { name: day, exact: true }));
    await page.getByRole('tab', { name: day, selected: true }).waitFor();
    await tap(next);
    const hour = page.locator('.vt-chart__readout b');
    assert.equal(await hour.textContent(), '6 AM');
    await tap(next);
    assert.equal(await hour.textContent(), '7 AM');
    await tap(previous);
    assert.equal(await hour.textContent(), '6 AM');
    if (!empty) await capture('narrow-light');
  } finally {
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await session.detach();
  }
}

export async function verify({ driver, request, capture, sql, state }) {
  const { page, webmcp } = driver;
  const empty = state === 'empty';
  const document = await request('/');
  assert.equal(document.status, 200);
  const csp = document.headers.get('Content-Security-Policy');
  assert.ok(csp, 'Expected a Content-Security-Policy header on the document');
  const directives = csp.split(';').map(directive => directive.trim());
  for (const directive of ["script-src 'self'", "script-src-attr 'none'", "object-src 'none'"]) {
    assert.ok(directives.includes(directive), `Missing CSP directive: ${directive}`);
  }
  assert.equal(document.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(await webmcp.waitForTools(), true);

  if (empty) {
    await page.getByRole('alert').filter({ hasText: unavailable }).waitFor();
    assert.equal(await sampleCount(sql), 0);
  } else {
    await page.locator('.vt-live__count').getByText('191', { exact: true }).waitFor();
    assert.equal(await sampleCount(sql), 1);
  }

  const snapshot = await webmcp.snapshot();
  assert.ok(snapshot.some(control => control.label === 'Refresh'));
  const selected = await page.getByRole('tab', { selected: true }).getAttribute('aria-label');
  const next = selected === 'Monday' ? 'Tuesday' : 'Monday';
  const tabs = await findControl(webmcp, 'Day of the week', 'setValue');
  const choices = await webmcp.query({ within: 'Day of the week', text: next });
  assert.ok(choices[0]?.items?.some(item => item.label === next && item.value === next));
  await act(webmcp, tabs.ref, 'setValue', [next]);
  await page.getByRole('tab', { name: next, selected: true }).waitFor();
  await page.getByRole('group', { name: `Typical people by hour on ${next}` }).waitFor();

  const tableLabel = `${next} by hour`;
  const trigger = page.getByRole('button', { name: tableLabel });
  const table = page.getByRole('table', { name: `Typical counts on ${next}` });
  await trigger.waitFor();
  const disclosure = await findControl(webmcp, tableLabel, 'press');
  await act(webmcp, disclosure.ref, 'press');
  await table.waitFor();
  assert.equal(await table.getByRole('row').count(), 19);
  await act(webmcp, disclosure.ref, 'press');
  await table.waitFor({ state: 'hidden' });

  if (!empty) {
    const refresh = await findControl(webmcp, 'Refresh', 'press');
    const [response] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === nowPath && response.request().method() === 'GET'),
      act(webmcp, refresh.ref, 'press'),
    ]);
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).people, 191);
    assert.equal(await sampleCount(sql), 1);
  }

  if (!empty) {
    await act(webmcp, tabs.ref, 'setValue', [selected]);
    await page.getByRole('tab', { name: selected, selected: true }).waitFor();
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await capture('mobile-light', { viewport: { width: 390, height: 844 }, fullPage: true });
  if (!empty) {
    await page.emulateMedia({ colorScheme: 'dark' });
    await capture('mobile-dark', { viewport: { width: 390, height: 844 }, fullPage: true });
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await verifyTouch(driver, capture, next, empty);
  await act(webmcp, tabs.ref, 'setValue', [empty ? next : selected]);
  await capture('desktop-light', { viewport: { width: 1440, height: 900 }, fullPage: true });
  const { consoleErrors } = await driver.diagnostics();
  assert.deepEqual(consoleErrors.filter(error => /content security policy|content-security-policy/i.test(error.message)), []);
  return { selectedDay: next, webmcpRegistered: webmcp.available, samples: empty ? 0 : 1 };
}
