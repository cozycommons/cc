import assert from 'node:assert/strict';

const benchId = 'bench_barbell';
const rowId = 'cable_row';
const discardMessage = 'Discard this workout and its unsaved sets?';

async function workoutRequest(request, path, method = 'GET', body) {
  const response = await request(path, { method, body });
  if (!response.ok) {
    throw new Error(`${method} ${path} returned HTTP ${response.status}: ${await response.text()}`);
  }
  return response.json();
}

export async function seed({ request, today }) {
  const exercises = await workoutRequest(request, '/workout/exercises/detail');
  const completedSets = [[benchId, 135], [rowId, 100]].flatMap(([id, weight]) => {
    const exercise = exercises.find(exercise => exercise.id === id);
    assert.ok(exercise, `Bundled Workout exercise ${id} is missing`);
    return [1, 2, 3].map(setNumber => ({
      exercise_id: exercise.id,
      set_number: setNumber,
      weight,
      weight_unit: 'lb',
      reps: 8,
      target_weight: weight,
      target_reps: 8,
    }));
  });

  await workoutRequest(request, '/workout/profile/settings', 'PUT', {
    working_time_per_set_seconds: 75,
    weekly_set_targets: {
      Chest: 9, Back: 9, Shoulders: 6, Arms: 6, Quads: 9, 'Hamstrings & glutes': 9, Calves: 6, Core: 6,
    },
  });
  await workoutRequest(request, '/workout/session/complete', 'POST', {
    session_id: `verification-lift-${today}`,
    completed_sets: completedSets,
    date: today,
    started_at: `${today}T08:00:00`,
    finished_at: `${today}T08:32:00`,
    note: 'Upper body strength',
    time_budget: 'low',
  });
  await workoutRequest(request, '/workout/activity/run', 'POST', {
    date: today,
    distance: 3.1,
    distance_unit: 'miles',
    duration_minutes: 29,
    note: 'Easy neighborhood loop',
  });
  const thaiDate = new Date(`${today}T12:00:00Z`);
  thaiDate.setUTCDate(thaiDate.getUTCDate() - 2);
  await workoutRequest(request, '/workout/activity/muay-thai', 'POST', {
    date: thaiDate.toISOString().slice(0, 10),
    duration_minutes: 60,
    session_type: 'technical',
    note: 'Footwork and pad rounds',
  });
  for (const id of [benchId, rowId]) {
    const exercise = await workoutRequest(request, `/workout/exercises/${encodeURIComponent(id)}`, 'PATCH', { favorite: true });
    assert.equal(exercise.favorite, true, `Favorite did not persist for ${id}`);
  }
}

export async function verify({ driver, request, sql, capture, today, userId, state }) {
  const { page, webmcp } = driver;
  assert.ok(userId, 'Workout verification requires a synthetic signed-in user');
  const health = await workoutRequest(request, '/workout/health');
  assert.equal(health.status, 'ok', 'Workout health check failed');
  assert.equal(health.user_id, userId, 'Workout health resolved a different account');
  await webmcp.waitForTools();
  const tools = await webmcp.tools();
  for (const name of ['snapshot', 'query', 'act']) {
    assert.ok(tools.includes(name), `Workout did not register the WebMCP ${name} tool`);
  }

  async function act(ref, action, args) {
    const result = await webmcp.act([{ ref, action, args }]);
    assert.equal(result.ok, true, `WebMCP ${action} on "${ref}" failed: ${result.error?.message}`);
  }
  async function findButtonRef(label) {
    const buttons = await webmcp.query({ text: label, kind: 'button' });
    assert.ok(Array.isArray(buttons), `WebMCP could not query "${label}" buttons`);
    const button = buttons.find(control => control.label === label && control.actions.includes('press'));
    assert.ok(button, `WebMCP cannot discover the "${label}" button`);
    return button.ref;
  }
  const press = ref => act(ref, 'press');
  const startWorkout = page.getByRole('button', { name: 'Start workout', exact: true });
  const finishWorkout = page.locator('#finish-workout');
  const waitForTheme = (theme, palette) => page.locator(`html[data-theme="${theme}"][data-palette="${palette}"]`).waitFor();

  const initialViewport = page.viewportSize() ?? { width: 390, height: 844 };
  await startWorkout.waitFor();
  await waitForTheme('light', 'default');
  const builderControls = await webmcp.snapshot();
  const discoverableLabels = new Set(builderControls.flatMap(control => [
    control.label, ...(control.items ?? []).map(item => item.label),
  ]));
  for (const label of ['30m', '45m', '60m', 'Custom', 'Start workout']) {
    assert.ok(discoverableLabels.has(label), `Session Builder WebMCP snapshot is missing "${label}"`);
  }
  await capture('01-session-mobile-light');

  await press('Start workout');
  await finishWorkout.waitFor();
  await page.getByRole('button', { name: 'Done', exact: true }).first().waitFor();
  await press(await findButtonRef('Done'));
  await page.getByRole('button', { name: 'Mark set 1 not done' }).waitFor();
  await page.getByRole('button', { name: 'End rest', exact: true }).waitFor();
  await capture('02-active-mobile-light');

  async function assertCompactOverlay(roleName, label) {
    const dialog = page.getByRole(roleName).first();
    await dialog.waitFor();
    const box = await dialog.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(box, `${label} dialog has no bounding box`);
    assert.ok(
      box.height < viewport.height * 0.65,
      `${label} height (${Math.round(box.height)}px) should stay compact in a ${viewport.height}px viewport`,
    );
    const buttonHeights = await dialog.locator('button').evaluateAll(elements =>
      elements.map(el => ({ text: el.textContent?.trim(), height: Math.round(el.getBoundingClientRect().height) }))
        .filter(entry => entry.height > 0),
    );
    for (const button of buttonHeights) {
      assert.ok(button.height <= 72, `${label} button "${button.text}" stretched to ${button.height}px`);
    }
  }

  await page.locator('button[aria-label^="Options for"]').first().click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await assertCompactOverlay('alertdialog', 'Delete exercise');
  await capture('02b-delete-exercise-modal-mobile-light');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  await press('Add exercise');
  await page.getByRole('dialog', { name: 'Add exercise' }).waitFor();
  await capture('02c-add-exercise-modal-mobile-light');
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  await press('Review workout completion');
  await assertCompactOverlay('alertdialog', 'Finish workout');
  await capture('02d-finish-modal-mobile-light');
  await press('Discard workout');
  const discard = [{ ref: 'Tap again to confirm discard', action: 'press' }];
  const refusal = await webmcp.act(discard, { confirm: { expectMessage: discardMessage, accept: false } });
  assert.equal(refusal.ok, false, 'WebMCP discard unexpectedly succeeded after refusing confirmation');
  assert.deepEqual(refusal.dialog, { seen: true, type: 'confirm', message: discardMessage, accepted: false });
  await finishWorkout.waitFor();
  await page.getByRole('button', { name: discard[0].ref }).waitFor();
  const acceptance = await webmcp.act(discard, { confirm: { expectMessage: discardMessage, accept: true } });
  assert.equal(acceptance.ok, true, `WebMCP discard failed after accepting confirmation: ${JSON.stringify(acceptance)}`);
  assert.deepEqual(acceptance.dialog, { seen: true, type: 'confirm', message: discardMessage, accepted: true });
  await startWorkout.waitFor();

  await press('Library');
  const librarySearchLabel = 'Search exercise library';
  const librarySearch = page.getByRole('searchbox', { name: librarySearchLabel });
  const clearLibrarySearch = page.getByRole('button', { name: 'Clear library search' });
  const bench = page.getByRole('heading', { name: 'Bench Press', exact: true });
  const row = page.getByRole('heading', { name: 'Seated Cable Row', exact: true });
  await bench.waitFor();
  await row.waitFor();
  if (state === 'seeded') {
    await page.getByRole('button', { name: 'Favorite Bench Press', pressed: true }).waitFor();
  }
  await capture('03-library-mobile-light');
  await act(librarySearchLabel, 'setValue', ['bench']);
  assert.equal(await librarySearch.inputValue(), 'bench', 'WebMCP did not enter the library search');
  await row.waitFor({ state: 'hidden' });
  await bench.waitFor();
  await clearLibrarySearch.waitFor();
  await act(librarySearchLabel, 'clear');
  await row.waitFor();
  assert.equal(await librarySearch.inputValue(), '', 'WebMCP did not clear the library search');

  await press('Calendar');
  const dateLabel = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
  }).format(new Date(`${today}T12:00:00Z`));
  const selectedDate = page.getByRole('heading', { name: dateLabel, exact: true });
  const todayButton = page.locator('button[aria-current="date"][aria-pressed="true"]');
  await todayButton.waitFor();
  await selectedDate.waitFor();
  assert.equal(await page.getByText('Select a day to see its activities.').count(), 0, 'Calendar did not open with today selected');
  if (state === 'seeded') {
    await page.getByText('29 min · 3.1 mi', { exact: true }).waitFor();
    await page.getByText(/32 min · 6 sets/).waitFor();
    await page.getByRole('button', { name: 'Exercise breakdown for Chest' }).waitFor();
  } else {
    await page.getByText('Rest day — no activity logged.', { exact: true }).waitFor();
  }
  await page.getByText('Loading calendar…', { exact: true }).waitFor({ state: 'hidden' });
  const { via, rows } = await sql('SELECT COUNT(*) AS count FROM workout_rows', { mode: 'read' });
  assert.equal(via, 'direct-sql', 'Workout verification requires the live SQL endpoint');
  const sqlRowsCount = rows[0].count;
  if (state === 'seeded') assert.ok(sqlRowsCount > 0, 'Seeded Workout has no persisted rows');
  await capture('04-calendar-mobile-light');
  await driver.setViewport(1440, 900);
  await capture('05-calendar-desktop-light');

  await driver.setViewport(initialViewport.width, initialViewport.height);
  await press('Profile');
  await page.getByRole('switch', { name: 'Dark mode', exact: true }).waitFor();
  await capture('06-profile-mobile-light');
  await act('Dark mode', 'setChecked', [true]);
  await waitForTheme('dark', 'default');
  await press('Session');
  await startWorkout.waitFor();
  await capture('07-session-mobile-dark');

  await press('Profile');
  await page.getByRole('switch', { name: 'Dark mode', exact: true }).waitFor();
  await act('Dark mode', 'setChecked', [false]);
  await act('Jaycee mode', 'setChecked', [true]);
  await waitForTheme('light', 'jaycee');
  await press('Session');
  await startWorkout.waitFor();
  await capture('08-session-mobile-jaycee');

  async function checkOverflow(screen) {
    const { overflow } = await driver.diagnostics();
    assert.equal(overflow.hasOverflow ?? overflow.overflowing, false, `${screen} overflows at 360×740`);
  }

  await driver.setViewport(360, 740);
  await checkOverflow('Session');
  await press('Calendar');
  await selectedDate.waitFor();
  await checkOverflow('Calendar');
  for (const activity of ['Lift', 'Muay Thai', 'Run']) {
    await press(await findButtonRef(activity));
    await page.getByRole('button', { name: activity, exact: true, pressed: true }).waitFor();
    await page.getByRole('button', { name: `Save ${activity}`, exact: false }).waitFor();
  }
  await press(await findButtonRef('Run'));
  await page.getByRole('button', { name: 'Save run', exact: true }).waitFor({ state: 'hidden' });

  return {
    verifiedJourneys: ['Session Builder', 'Active Workout', 'Exercise Library', 'Calendar', 'Profile and themes'],
    webmcpDiscardRefusalVerified: true,
    webmcpDiscardAcceptVerified: true,
    constrained360Overflow: false,
    sqlRowsCount,
  };
}
