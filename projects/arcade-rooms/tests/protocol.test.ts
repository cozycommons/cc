import { describe, expect, test } from "vitest";
import { isSigned, readTicket, signRequest } from "../src/auth";
import { declaredSize, frame, hasFrame, joinBytes, judge, parse, payloadSize, readEnd, takeFrame } from "../src/protocol";
import { Stream } from "../src/room";
import { ticket } from "./runtime";
import vectors from "./vectors.json";

const { secret, claims } = vectors;
const now = vectors.now * 1000;

describe("tickets and signatures, as rooms_worker.py makes them", () => {
  test("the shared vectors hold in both directions", async () => {
    expect(await readTicket(vectors.ticket, "room", secret, now)).toEqual(claims);
    for (const { method, target, body, header } of vectors.signed) {
      expect(await signRequest(secret, method, target, body, now)).toBe(header);
      expect(await isSigned(header, secret, method, target, body, now)).toBe(true);
    }
  });

  test("a signed co-op ticket is valid only for co-op and before expiry", async () => {
    const { ticket, claims } = vectors.coop;
    expect(await readTicket(ticket, "coop", secret, now)).toEqual(claims);
    expect(await readTicket(ticket, "room", secret, now)).toBeNull();
    expect(await readTicket(ticket, "coop", secret, claims.exp * 1000)).toBeNull();
  });

  test("a ticket is refused when it is old, of another kind, changed or malformed", async () => {
    const read = (value: string, kind: "room" | "coop" = "room", at = Date.now()) => readTicket(value, kind, secret, at);
    expect(await read(ticket())).not.toBeNull();
    expect(await readTicket(vectors.ticket, "room", secret, claims.exp * 1000)).toBeNull();
    expect(await read(ticket(), "coop")).toBeNull();
    expect(await read(ticket({}, "another-secret-0123456789abcdef-0123"))).toBeNull();
    const [head, payload, mac] = ticket().split(".");
    const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), sub: "someone-else" })).toString("base64url");
    for (const value of ["", "rt1", `${head}.${other}.${mac}`, `rt2.${payload}.${mac}`, `${head}.${payload}.${mac}x`, `${head}.${payload}`]) expect(await read(value)).toBeNull();
    for (const bad of [{ v: 2 }, { sub: "" }, { sub: 7 }, { sub: "x".repeat(65) }, { guest: "no" }, { exp: "soon" }, { exp: 1e99 }, { name: null }]) expect(await read(ticket(bad))).toBeNull();
  });

  test("a signature holds for one call, for five minutes", async () => {
    const [{ method, target, header }] = vectors.signed;
    const check = (at = now, what = target, body = "", verb = method, value: string | null = header) => isSigned(value, secret, verb, what, body, at);
    expect(await check(now + 299_000)).toBe(true);
    expect(await check(now + 301_000)).toBe(false);
    expect(await check(now - 301_000)).toBe(false);
    expect(await check(now, `${target}0`)).toBe(false);
    expect(await check(now, target, "x")).toBe(false);
    expect(await check(now, target, "", "POST")).toBe(false);
    for (const value of [null, "", "v1=00", header.replace("t=", "t=1")]) expect(await check(now, target, "", method, value)).toBe(false);
  });
});

describe("the envelope", () => {
  test("only an object with a string type is one", () => {
    expect(parse('{"t":"ping"}')).toEqual({ t: "ping" });
    for (const text of ["", "not json", "[]", "null", '"t"', '{"no":"type"}', '{"t":1}']) expect(parse(text)).toBeNull();
  });

  test("frames split and join anywhere", () => {
    const both = joinBytes(frame('{"t":"ping"}'), frame("é"));
    expect(declaredSize(both.subarray(0, 3))).toBeNull();
    expect(hasFrame(both.subarray(0, 15))).toBe(false);
    const first = takeFrame(both, declaredSize(both)!);
    expect(first.text).toBe('{"t":"ping"}');
    expect(declaredSize(first.rest)).toBe(2);
    expect(takeFrame(first.rest, 2)).toMatchObject({ text: "é" });
    expect(takeFrame(new Uint8Array([0, 0, 0, 1, 0xff]), 1).text).toBeNull();
  });

  test("base64 is strict", () => {
    for (const [data, size] of [["", 0], ["AA==", 1], ["AAA=", 2], ["AAAA", 3]] as const) expect(payloadSize(data)).toBe(size);
    for (const data of ["A", "AA", "AAA", "AA=A", "====", "not base64!", "AAA_", "AAAA\n"]) expect(payloadSize(data)).toBeNull();
  });
});

test.each([
  [{ reason: "topout", t: 10 }, { reason: "won" }, "lose"],
  [{ reason: "won" }, { reason: "ko", t: 9 }, "win"],
  [{ reason: "quit" }, { reason: "won" }, "lose"],
  [{ reason: "topout", t: 10 }, { reason: "topout", t: 20 }, "lose"],
  [{ reason: "ko", t: 20 }, { reason: "topout", t: 20 }, "draw"],
  [{ reason: "time", kod: 1 }, { reason: "time", kod: 0 }, "lose"],
  [{ reason: "time", kod: 2, sent: 5 }, { reason: "time", kod: 2, sent: 3 }, "win"],
  [{ reason: "time", sent: 5, height: 4 }, { reason: "time", sent: 5, height: 6 }, "win"],
  [{ reason: "time", sent: "5", height: null }, { reason: "time" }, "draw"],
  [{ reason: "time", sent: true }, { reason: "time", sent: 1.9 }, "draw"],
])("judge agrees with rooms.py from both sides: %j against %j", (mine, theirs, outcome) => {
  expect(judge(readEnd(mine), readEnd(theirs))).toBe(outcome);
  expect(judge(readEnd(theirs), readEnd(mine))).toBe({ win: "lose", lose: "win", draw: "draw" }[outcome]);
});

test("a stream counts what is still owed after any acknowledgement", () => {
  const stream = new Stream();
  for (const data of ["aaaa", "bb", "cccccc"]) stream.push(data);
  expect([0, 1, 2, 3].map((seq) => stream.bytesAfter(seq))).toEqual([12, 8, 6, 0]);
  stream.trim(1);
  expect(stream.after(0).map(({ seq }) => seq)).toEqual([2, 3]);
  expect([1, 2, 3].map((seq) => stream.bytesAfter(seq))).toEqual([8, 6, 0]);
  stream.trim(3);
  expect([stream.log.length, stream.bytesAfter(3), stream.sent]).toEqual([0, 0, 3]);
});
