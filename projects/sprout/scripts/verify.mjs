import assert from "node:assert/strict";

const sections = ["Courses", "Shows", "Practice", "My phrases"];
export function prepare() {
  return {
    expectedHttpStatuses: ["/_commons/fridge/library", "/api/release/live"].map((path) => ({
      method: "GET",
      path,
      status: 404,
      count: 3,
    })),
  };
}

export async function verify({ driver, request, capture }) {
  const { page } = driver;
  const tab = (name) => page.getByRole("tab", { name, exact: true });
  const settled = (dialog) =>
    dialog.evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)));
  const loaded = () => page.waitForFunction(() => !document.querySelector(".sf-loading"), null, { timeout: 10_000 });
  await driver.goto("/");
  const setup = page.getByRole("dialog");
  await setup.waitFor();
  await settled(setup);
  await capture("onboarding");
  await setup.getByRole("button", { name: "Skip", exact: true }).click();
  await setup.waitFor({ state: "detached" });
  await tab("Library").waitFor();

  for (const main of ["Home", "Watch"]) {
    await tab(main).click();
    await loaded();
    await page.waitForFunction(() => [...document.images].every((image) => image.complete), null, { timeout: 5000 });
    await capture(main.toLowerCase());
  }
  await page.getByRole("tablist", { name: "Sprout sections" }).getByRole("tab", { name: "Words" }).click();
  await loaded();
  await capture("words");
  await tab("Graph").click();
  await loaded();
  await capture("graph");
  await tab("Library").click();
  for (const section of sections) {
    await tab(section).or(page.locator(".sf-shelves").getByRole("button", { name: section, exact: true })).click();
    await loaded();
    await capture(`library-${section.toLowerCase().replace(" ", "-")}`);
  }
  for (const surface of ["Library", "Watch"]) {
    await tab(surface).click();
    await page.getByRole("button", { name: "Display settings" }).click();
    await page.getByRole("dialog").waitFor();
    await settled(page.getByRole("dialog"));
    await capture(`display-${surface.toLowerCase()}`);
    await page.getByRole("button", { name: "Close display settings" }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
  }

  await page.getByRole("button", { name: "Display settings" }).click();
  await page.getByRole("switch", { name: "Tone shapes" }).click();
  await page.getByRole("radio", { name: "Characters" }).click();
  await assert.doesNotReject(async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const prefs = await (await request("/api/sprout/user-prefs")).json();
      if (prefs.display_opts.contours && prefs.reading_mode === "hanzi") return;
      await page.waitForTimeout(100);
    }
    throw new Error("Display settings were not saved");
  });
  await capture("display-saved");
  await driver.reload();
  await tab("Watch").waitFor();
  assert.equal(await tab("Watch").getAttribute("aria-selected"), "true");
  return { ok: true };
}
