import { expect, test } from '@playwright/test';

test('WebMCP registers Workout tools and requires confirmation to discard', async ({ page }) => {
  await page.addInitScript(() => {
    const tools = new Map();
    Object.defineProperty(document, 'modelContext', {
      value: { async registerTool(tool) { tools.set(tool.name, tool); } },
    });
    window.workoutTools = tools;
  });
  await page.goto('/tests/browser/harness.html');
  await expect.poll(() => page.evaluate(() => [...window.workoutTools.keys()].sort())).toEqual(['act', 'query', 'snapshot']);

  const press = ref => page.evaluate(ref => window.workoutTools.get('act').execute({
    steps: [{ ref, action: 'press' }],
  }), ref);
  expect((await press('Review workout completion')).ok).toBe(true);
  expect((await press('Discard workout')).ok).toBe(true);

  const dialog = page.waitForEvent('dialog');
  const denied = press('Tap again to confirm discard');
  const refusal = await dialog;
  expect(refusal.message()).toBe('Discard this workout and its unsaved sets?');
  await refusal.dismiss();
  expect((await denied).ok).toBe(false);
  await expect(page.getByLabel('Finish result')).toBeEmpty();

  const nextDialog = page.waitForEvent('dialog');
  const accepted = press('Tap again to confirm discard');
  await (await nextDialog).accept();
  expect((await accepted).ok).toBe(true);
  await expect(page.getByLabel('Finish result')).toHaveText('discarded');
});
