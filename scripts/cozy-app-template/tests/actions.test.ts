import { startApp } from "@cozy/app/testing";
import { expect, test } from "vitest";

test("increments persist and invalid amounts leave the count unchanged", async () => {
  const app = await startApp();
  try {
    expect(await (await app.action("increment", { amount: 2 })).json()).toEqual({ count: 2 });
    expect((await app.action("increment", { amount: -1 })).status).toBe(400);
    expect(await (await app.action("readCount", {})).json()).toEqual({ count: 2 });
  } finally {
    await app.close();
  }
}, 15_000);
