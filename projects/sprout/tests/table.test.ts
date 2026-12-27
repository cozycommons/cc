import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TableDetail, TableInvite } from "../src/contracts/table.ts";
import { dayIn, tableRoutes } from "../src/routes/table";
import type { SproutStorage } from "../src/storage";
import { bundleWorker, sproutWorker } from "./runtime";

const user = (n: number) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;

test("one table that cannot answer does not hide the others", async () => {
  const ids = [1, 2].map((n) => `20000000-0000-4000-8000-00000000000${n}`);
  const storage = {
    query: () => ids.map((table_id) => ({ table_id, name: "", joined_at: "2026-12-24T00:00:00.000Z" })),
  } as unknown as SproutStorage;
  const tables = {
    getByName: (name: string) => ({
      fetch: async () => {
        if (name.endsWith("1")) throw new Error("Durable Object reset");
        return Response.json({ id: ids[1], name: "Sunday yum cha", tz: "UTC" });
      },
    }),
  };
  const response = await tableRoutes({
    request: new Request("https://sprout.test/api/sprout/tables"),
    path: "/api/sprout/tables",
    method: "GET",
    userId: user(1),
    storage,
    services: { tables },
    now: Date.now,
  } as unknown as Parameters<typeof tableRoutes>[0]);
  expect(await response?.json()).toMatchObject({ tables: [{ id: ids[1], name: "Sunday yum cha" }] });
});

describe("shared table", () => {
  let runtime: Miniflare;
  let table: TableDetail;
  let invite: TableInvite;

  beforeAll(async () => {
    runtime = new Miniflare({ cf: false, workers: [sproutWorker(await bundleWorker("src/worker.ts"), {})] });
    await runtime.ready;
  }, 20_000);

  afterAll(async () => {
    await runtime?.dispose();
  });

  async function call(who: number, method: string, path: string, body?: unknown) {
    const response = await runtime.dispatchFetch(new URL(`/api/sprout/tables${path}`, "https://sprout.test"), {
      method,
      headers: { "X-Commons-App-User": user(who), "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  }

  const join = (who: number, token = invite.token) =>
    call(who, "POST", "/join", { token, displayName: `Guest ${who}`, avatarId: "panda" });
  const names = async (who: number) =>
    ((await call(who, "GET", "")).body as { tables: { name: string }[] }).tables.map((entry) => entry.name);
  const bites = [1, 2, 3].map((slot) => ({ slot, biteId: `dish-${slot}`, title: `Dish ${slot}` }));

  test("six can sit, a seventh is refused and strangers see nothing", async () => {
    const created = await call(1, "POST", "", {
      name: "Sunday yum cha",
      tz: "America/Los_Angeles",
      displayName: "Ma",
      avatarId: "red-panda",
    });
    expect(created.status).toBe(201);
    table = TableDetail.parse(created.body);
    expect(table.members).toMatchObject([{ userId: user(1), seat: 1, avatarId: "red-panda" }]);
    expect(table.day).toBe(dayIn("America/Los_Angeles", Date.now()));

    invite = TableInvite.parse((await call(1, "POST", `/${table.id}/invite`)).body);
    expect((await call(2, "GET", `/${table.id}`)).status).toBe(403);
    expect((await join(2, `${table.id}.${"A".repeat(43)}`)).status).toBe(403);
    expect((await call(2, "POST", `/${table.id}/invite`)).status).toBe(403);

    for (let who = 2; who <= 6; who += 1) expect((await join(who)).status).toBe(200);
    expect((await join(7)).status).toBe(409);
    expect((await join(3)).status).toBe(200);
    expect((await call(7, "GET", `/${table.id}`)).status).toBe(403);
    expect(await names(7)).toEqual([]);
    expect(await names(2)).toEqual(["Sunday yum cha"]);

    const seats = TableDetail.parse((await call(1, "GET", `/${table.id}`)).body).members.map((member) => member.seat);
    expect(seats).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("the day's dishes lock once, even when there are only two, and finishing twice counts once", async () => {
    const day = table.day;
    const done = { day, slot: 1, score: 1 };
    expect((await call(1, "POST", `/${table.id}/completions`, done)).status).toBe(409);

    expect((await call(1, "POST", `/${table.id}/bites`, { day, bites: [] })).status).toBe(422);
    expect((await call(1, "POST", `/${table.id}/bites`, { day, bites: bites.slice(0, 2) })).status).toBe(200);
    const late = bites.map((bite) => ({ ...bite, biteId: `other-${bite.slot}` }));
    const locked = TableDetail.parse((await call(2, "POST", `/${table.id}/bites`, { day, bites: late })).body);
    expect(locked.bites.map((bite) => bite.biteId)).toEqual(["dish-1", "dish-2"]);
    expect((await call(7, "POST", `/${table.id}/bites`, { day, bites })).status).toBe(403);

    await call(2, "POST", `/${table.id}/completions`, done);
    const again = TableDetail.parse(
      (await call(2, "POST", `/${table.id}/completions`, { ...done, score: 0 })).body,
    );
    expect(again.completions).toMatchObject([{ slot: 1, userId: user(2), score: 1 }]);
    expect(again.completions).toHaveLength(1);
    expect((await call(2, "POST", `/${table.id}/completions`, { ...done, day: "2000-01-01" })).status).toBe(409);
    expect((await call(7, "POST", `/${table.id}/completions`, done)).status).toBe(403);
  });

  test("a new link replaces the old one and leaving frees the seat", async () => {
    const old = invite.token;
    expect((await call(4, "DELETE", `/${table.id}/membership`)).status).toBe(200);
    expect(await names(4)).toEqual([]);
    invite = TableInvite.parse((await call(1, "POST", `/${table.id}/invite`)).body);
    expect((await join(7, old)).status).toBe(403);
    const seated = TableDetail.parse((await join(7)).body);
    expect(seated.members.find((member) => member.userId === user(7))?.seat).toBe(4);
  });

  test("the day follows the table's time zone", () => {
    const instant = Date.parse("2026-12-24T03:00:00Z");
    expect(dayIn("America/Los_Angeles", instant)).toBe("2026-12-23");
    expect(dayIn("Asia/Hong_Kong", instant)).toBe("2026-12-24");
  });
});
