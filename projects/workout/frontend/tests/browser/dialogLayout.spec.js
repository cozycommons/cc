import { expect, test } from '@playwright/test';

const today = new Date().toISOString().slice(0, 10);

const twoExercises = [
  {
    id: 'bench_barbell',
    name: 'Bench Press',
    movement_pattern: 'horizontal_push',
    equipment: 'barbell',
    primary_muscles: ['Chest'],
    secondary_muscles: ['Arms'],
    target_sets: 3,
    target_reps: '8-12',
    target_weight: 135,
    weight_unit: 'lb',
    is_enabled: true,
    favorite: true,
  },
  {
    id: 'cable_row',
    name: 'Seated Cable Row',
    movement_pattern: 'horizontal_pull',
    equipment: 'cable',
    primary_muscles: ['Back'],
    secondary_muscles: ['Arms'],
    target_sets: 3,
    target_reps: '8-12',
    target_weight: 100,
    weight_unit: 'lb',
    is_enabled: true,
    favorite: false,
  },
];

async function mockWorkoutApi(page, exercises = twoExercises) {
  await page.route('**/fonts.googleapis.com/**', route => route.abort());
  await page.route('**/workout/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/workout/exercises')) {
      return route.fulfill({ json: exercises });
    }
    if (path === '/workout/calendar/month') {
      return route.fulfill({ json: { days: [{ date: today, activities: ['run'] }] } });
    }
    if (path === '/workout/activity/log') {
      return route.fulfill({
        json: [{ id: 'run-1', activity_type: 'run', date: today, distance: 3.1, distance_unit: 'miles', duration_minutes: 29 }],
      });
    }
    if (path === '/workout/calendar/weekly-summary') {
      return route.fulfill({ json: { muscle_groups: [] } });
    }
    if (path === '/workout/session/active') {
      return route.fulfill({ json: null });
    }
    return route.fulfill({ json: {} });
  });
}

async function assertCompactDialog(page, dialog, { maxHeightRatio = 0.65, expectedButtons } = {}) {
  const viewport = page.viewportSize();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box.y).toBeGreaterThanOrEqual(8);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - 8);
  expect(
    box.height,
    `Dialog height (${Math.round(box.height)}px) should shrink-wrap content, not stretch toward viewport height (${viewport.height}px)`,
  ).toBeLessThan(viewport.height * maxHeightRatio);

  const buttons = await dialog.locator('button').evaluateAll(elements =>
    elements
      .map(el => ({ text: el.textContent?.trim() || el.getAttribute('aria-label') || '', height: el.getBoundingClientRect().height }))
      .filter(entry => entry.height > 0),
  );
  if (expectedButtons) {
    expect(buttons.map(button => button.text)).toEqual(expectedButtons);
  }
  for (const button of buttons) {
    expect(button.height, `Button "${button.text}" height (${Math.round(button.height)}px) should stay a single-row tap target`).toBeGreaterThanOrEqual(40);
    expect(button.height, `Button "${button.text}" height (${Math.round(button.height)}px) should not stretch vertically`).toBeLessThanOrEqual(72);
  }
  return { box, buttons };
}

test('Finish workout alert dialog shrink-wraps content and keeps button heights compact', async ({ page }) => {
  await mockWorkoutApi(page);
  await page.goto('/tests/browser/harness.html');
  await page.getByRole('button', { name: 'Review workout completion' }).click();

  const dialog = page.getByRole('alertdialog', { name: 'Finish workout?' });
  await expect(dialog).toBeVisible();
  await assertCompactDialog(page, dialog, {
    maxHeightRatio: 0.55,
    expectedButtons: ['Save & finish', 'Discard workout', 'Keep going'],
  });
});

test('Delete exercise alert dialog shrink-wraps content and keeps Cancel/Delete buttons compact', async ({ page }) => {
  await mockWorkoutApi(page);
  await page.goto('/tests/browser/harness.html?activeSession');
  await page.locator('button[aria-label^="Options for"]').first().click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();

  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  const { buttons } = await assertCompactDialog(page, dialog, {
    maxHeightRatio: 0.5,
    expectedButtons: ['Cancel', 'Delete'],
  });
  expect(Math.abs(buttons[0].height - buttons[1].height)).toBeLessThanOrEqual(2);
});

test('Calendar delete activity alert dialog shrink-wraps content and keeps buttons compact', async ({ page }) => {
  await mockWorkoutApi(page);
  await page.goto('/tests/browser/harness.html?app');
  await page.getByRole('button', { name: /Calendar$/ }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();

  const dialog = page.getByRole('alertdialog', { name: 'Delete activity?' });
  await expect(dialog).toBeVisible();
  await assertCompactDialog(page, dialog, {
    maxHeightRatio: 0.5,
    expectedButtons: ['Cancel', 'Delete activity'],
  });
});

test('Add exercise dialog shrink-wraps short lists', async ({ page }) => {
  await mockWorkoutApi(page, twoExercises);
  await page.goto('/tests/browser/harness.html');
  await page.getByRole('button', { name: 'Add exercise', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'Add exercise' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('2 exercises found')).toBeVisible();
  const viewport = page.viewportSize();
  const shortBox = await dialog.boundingBox();
  expect(shortBox.height).toBeLessThan(viewport.height * 0.75);
});

test('Add exercise dialog stays within the viewport and scrolls long lists', async ({ page }) => {
  const manyExercises = Array.from({ length: 30 }, (_, index) => ({
    ...twoExercises[index % 2],
    id: `ex_${index}`,
    name: `Exercise ${index + 1}`,
  }));
  await mockWorkoutApi(page, manyExercises);
  await page.goto('/tests/browser/harness.html');
  await page.getByRole('button', { name: 'Add exercise', exact: true }).click();

  const longDialog = page.getByRole('dialog', { name: 'Add exercise' });
  await expect(longDialog).toBeVisible();
  await expect(longDialog.getByText('30 exercises found')).toBeVisible();
  const viewport = page.viewportSize();
  const longBox = await longDialog.boundingBox();
  expect(longBox.y).toBeGreaterThanOrEqual(0);
  expect(longBox.y + longBox.height).toBeLessThanOrEqual(viewport.height + 1);
  const scrollable = await longDialog.evaluate(el => el.scrollHeight > el.clientHeight);
  expect(scrollable).toBe(true);
});

test('New exercise dialog keeps title and footer buttons visible while scrolling on short viewports', async ({ page }) => {
  await mockWorkoutApi(page);
  await page.setViewportSize({ width: 390, height: 500 });
  await page.goto('/tests/browser/harness.html?app');
  await page.getByRole('button', { name: /Library$/ }).click();
  await page.getByRole('button', { name: 'New exercise', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'New exercise' });
  await expect(dialog).toBeVisible();

  const metrics = await dialog.evaluate(el => {
    const dialogRect = el.getBoundingClientRect();
    const titleRect = el.querySelector('h2').getBoundingClientRect();
    const fieldset = el.querySelector('fieldset');
    const buttons = [...el.querySelectorAll('button')].map(button => {
      const rect = button.getBoundingClientRect();
      return {
        text: button.textContent?.trim(),
        height: rect.height,
        insideDialog: rect.top >= dialogRect.top - 1 && rect.bottom <= dialogRect.bottom + 1,
      };
    });
    return {
      dialogTop: dialogRect.top,
      dialogBottom: dialogRect.bottom,
      titleHeight: titleRect.height,
      fieldsetScrolls: fieldset.scrollHeight > fieldset.clientHeight,
      buttons,
    };
  });

  expect(metrics.dialogTop).toBeGreaterThanOrEqual(8);
  expect(metrics.dialogBottom).toBeLessThanOrEqual(500 - 8);
  expect(metrics.titleHeight).toBeGreaterThanOrEqual(24);
  expect(metrics.fieldsetScrolls).toBe(true);
  for (const button of metrics.buttons) {
    expect(button.insideDialog, `Button "${button.text}" should remain inside dialog bounds`).toBe(true);
    expect(button.height).toBeGreaterThanOrEqual(40);
    expect(button.height).toBeLessThanOrEqual(72);
  }
});
