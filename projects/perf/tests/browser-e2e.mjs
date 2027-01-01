#!/usr/bin/env node
// The built page in a real Chrome, on the real Worker and object. A small proxy stands in for the app edge.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Miniflare } from "miniflare";
import { encodePhotoCode } from "../../../packages/cozy-perf/src/photoCode.mjs";
import { findChrome, openChrome } from "../../../packages/cozy-cli/src/chrome.mjs";
import { perfWorker } from "./runtime.ts";

const { values: options } = parseArgs({ options: { chrome: { type: "string" }, shots: { type: "string" }, dist: { type: "string" } } });
const DIST = resolve(options.dist ?? join(import.meta.dirname, "../frontend/dist"));
const USER = "10000000-0000-4000-8000-000000000001";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const [OLD, NEW] = ["a1b2c3d4".repeat(5), "e5f60718".repeat(5)];
const STUCK_TRACE = "4f3a91c07be2d568";
const CODE = encodePhotoCode({ stage: "download", errorClass: "stalled", trace: STUCK_TRACE });
const CRASH = {
  error_detail: "RuntimeError: Aborted(CompileError: expected magic word 00 61 73 6d) engine/love.js:1:20412", failed_asset: "engine/love.wasm",
  stack: "abort @ engine/love.js:1:20412\ninstantiateArrayBuffer @ engine/love.js:1:23107\ncreateWasm @ engine/love.js:1:24519\nboot @ index.html:88:14",
  breadcrumbs: [
    "+0.0s tap:truck-wash", "+0.1s session:ask", "+0.4s session:401 refresh", "+0.9s session:ok", "+1.0s frame:mounted", "+1.3s stage:connect", "+1.8s stage:download 14.2MB",
    "+9.6s offline", "+12.1s online", "+18.8s res-fail:engine/love.wasm", "+18.9s console.error:Aborted(CompileError)", "+21.9s stuck:download",
  ],
  device: "390x844 dpr=3 pwa=1 mem=4g conn=4g online=1",
};
const TYPO = CODE.replace(/.$/, (last) => (last === "7" ? "8" : "7"));
const VIEWS = [["/", "Inbox", ".issue"], ["/codes", "Codes", ".recent button"], ["/slos", "SLOs", ".slo"], ["/fridge", "Fridge & Compute", ".tail li"]];
const SIZES = { desktop: { width: 1280, height: 900, mobile: false }, mobile: { width: 390, height: 844, mobile: true } };

let made = 0;
const trace = () => `${(made += 1).toString(16).padStart(7, "0")}abcde0001`;

async function seed(perf, now) {
  let player = 0;
  const load = (extra) => ({
    v: 1, id: "0123456789abcdef", at: now, trace: trace(), stage: "ready", status: "ready", outcome: "painted", app: "commons", surface: "kids",
    game: "bath-time", build: OLD, cache: "hit", ready_ms: 800, first_frame_ms: 900, ...extra,
  });
  const failed = { ready_ms: undefined, first_frame_ms: undefined, status: "stuck", outcome: "stuck", stage: "download", error_class: "stalled", cache: "miss" };
  const at = async (time, events) => {
    await perf.setClock(time);
    await perf.ingest({ source: "browser", verified: true, invalid: 0, subject: (player += 1).toString(16).padStart(16, "0"), events: events.map((event) => ({ ...event, at: time })) });
  };
  const api = async (time, events) => {
    await perf.setClock(time);
    await perf.ingest({ source: "api", build: NEW, lost: 0, invalid: 0, events: events.map((event) => ({ v: 1, at: time, method: "GET", ...event })) });
  };

  for (let index = 0; index < 44; index += 1) {
    const ms = [620, 850, 1400, 2300, 3900][index % 5] + index * 7;
    await at(now - 20 * HOUR + index * 25 * MINUTE, [load({ build: index < 30 ? OLD : NEW, cache: ["hit", "hit", "partial", "miss"][index % 4], ready_ms: ms, first_frame_ms: ms + 60 })]);
  }
  for (const ms of [1200, 2100, 2600, 4800, 11_800]) await at(now - 3 * HOUR, [load({ game: "truck-wash", build: NEW, cache: "miss", ready_ms: ms, first_frame_ms: ms })]);
  await at(now - 2 * HOUR, [load({ app: "arcade", surface: "openbf", game: "conquest", cache: "evicted", build: NEW, ready_ms: 7200, first_frame_ms: 7400 })]);

  // It was fixed, and then came back on the next build.
  for (let index = 0; index < 3; index += 1) await at(now - 9 * HOUR + index * MINUTE, [load({ ...failed, game: "truck-wash" })]);
  await perf.setStatus("PERF-1", "resolved", OLD);
  await at(now - 50 * MINUTE, [load({ ...failed, game: "truck-wash", build: NEW })]);
  const stages = { connect_ms: 90, auth_ms: 160, manifest_ms: 420, download_ms: 21_400 };
  await at(now - 12 * MINUTE, [load({ ...failed, ...stages, game: "truck-wash", build: NEW, trace: STUCK_TRACE, photo_code: CODE, request_id: `cz-${STUCK_TRACE}-2`, ...CRASH })]);
  await api(now - 12 * MINUTE, [
    { event: "slow_request", route: "/arcade/kids/manifest", status: 200, duration_ms: 1900, request_id: `cz-${STUCK_TRACE}-1`, at: now - 12 * MINUTE - 19_500 },
    { event: "fridge_thaw", route: "/fridge/arcade/kids", status: 200, duration_ms: 16_300, queue_ms: 5200, first_byte_ms: 3900, transfer_ms: 7200, request_id: `cz-${STUCK_TRACE}-2` },
  ]);
  await api(now - 4 * MINUTE, [{ event: "slow_request", route: "/arcade/kids/later", status: 200, duration_ms: 2200, request_id: `cz-${STUCK_TRACE}-9` }]);
  const reloaded = { ...failed, game: "bath-time", stage: "warm", status: "error", outcome: "reloaded", error_class: "game_error", build: NEW };
  await at(now - 30 * MINUTE, [load(reloaded), load(reloaded)]);
  await at(now - 28 * MINUTE, [load({ ...failed, app: "arcade", surface: "bo1", game: "zombies", stage: "chunk", error_class: "chunk_load", status: "error", outcome: undefined, build: NEW })]);
  for (let index = 0; index < 4; index += 1) {
    await api(now - (20 - index) * MINUTE, [{ event: "server_error", route: "/fridge/library", status: 502, duration_ms: 90, error_type: "UpstreamError" }]);
  }
  for (const [index, transfer] of [2400, 6100, 9800].entries()) {
    await api(now - (18 - index) * MINUTE, [{ event: "fridge_thaw", route: "fridge thaw", status: 200, duration_ms: transfer + 1700, queue_ms: 300 * index, first_byte_ms: 1400, transfer_ms: transfer }]);
  }
  await api(now - 9 * MINUTE, [
    { event: "shed_request", route: "/arcade/package", status: 503, duration_ms: 4 }, { event: "slow_request", route: "/trips/overview", status: 200, duration_ms: 6400 },
  ]);
  await perf.ingest({ source: "browser", verified: false, invalid: 2, subject: "stranger", events: [load({ at: now })] });
  await perf.setClock(null);
}

/** Adds the headers of the app edge, and the page's own ones, as in production. */
async function startEdge(upstream, state) {
  const target = new URL(upstream);
  const csp = /Content-Security-Policy: (.*)/.exec(readFileSync(join(DIST, "_headers"), "utf8"))[1];
  const headersOf = (request) => ({ ...request.headers, host: target.host, "x-commons-app-user": USER, "x-commons-app-role": state.role });
  const server = http.createServer((request, response) => {
    if (request.url === "/_commons/logout") {
      state.signedOut += 1;
      response.writeHead(request.method === "POST" && request.headers.origin === state.origin ? 204 : 403).end();
      return;
    }
    const passed = http.request({ host: target.hostname, port: target.port, path: request.url, method: request.method, headers: headersOf(request) }, (answer) => {
      state.requests.push({ path: request.url, method: request.method, status: answer.statusCode, asked: request.headers["if-none-match"] ?? null });
      response.writeHead(answer.statusCode, { ...answer.headers, ...(request.url.startsWith("/api/") ? {} : { "content-security-policy": csp }) });
      answer.pipe(response);
    });
    passed.on("error", () => response.destroy());
    request.pipe(passed);
  });
  server.on("upgrade", (request, client, head) => {
    const upstreamSocket = net.connect(Number(target.port), target.hostname, () => {
      const lines = Object.entries(headersOf(request)).map(([name, value]) => `${name}: ${value}`);
      upstreamSocket.write(`GET ${request.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      upstreamSocket.write(head);
      client.pipe(upstreamSocket).pipe(client);
    });
    for (const [one, other] of [[client, upstreamSocket], [upstreamSocket, client]]) {
      one.on("error", () => other.destroy());
      one.on("close", () => other.destroy());
    }
  });
  await new Promise((done) => { server.listen(0, "127.0.0.1", done); });
  state.origin = `http://127.0.0.1:${server.address().port}`;
  return server;
}

async function openPage(chrome, state) {
  const problems = [];
  const answers = [];
  chrome.listen(({ method, params }) => {
    if (method === "Runtime.exceptionThrown") problems.push(`uncaught: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`);
    if (method === "Runtime.consoleAPICalled" && ["error", "warning", "assert"].includes(params.type)) problems.push(`console: ${params.args.map(({ value, description }) => value ?? description).join(" ")}`);
    if (method === "Log.entryAdded" && params.entry.level === "error") problems.push(`log: ${params.entry.text} ${params.entry.url ?? ""}`);
    if (method === "Network.responseReceived") {
      answers.push({ url: params.response.url, status: params.response.status });
      if (params.response.status >= 400) problems.push(`${params.response.status}: ${params.response.url}`);
    }
    // A detail that is no longer wanted is cancelled by the page itself.
    if (method === "Network.loadingFailed" && !params.canceled) problems.push(`network: ${params.errorText}`);
  });
  for (const domain of ["Runtime", "Log", "Network", "Page"]) await chrome.page(`${domain}.enable`);
  const run = async (expression) => {
    const { result, exceptionDetails } = await chrome.page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const call = async (fn, ...args) => {
    const { result: globalObj } = await chrome.page("Runtime.evaluate", { expression: "globalThis" });
    const { result, exceptionDetails } = await chrome.page("Runtime.callFunctionOn", {
      objectId: globalObj.objectId,
      functionDeclaration: fn.toString(),
      arguments: args.map((value) => ({ value })),
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const untilFn = async (what, fn, ...args) => {
    const end = Date.now() + 15_000;
    while (Date.now() < end) {
      const value = await call(fn, ...args).catch(() => null);
      if (value) return value;
      await new Promise((done) => { setTimeout(done, 40); });
    }
    throw new Error(`Never saw: ${what}\nOn the page: ${await run("document.body.innerText.slice(0, 1500)")}\nProblems: ${problems.join("\n")}`);
  };
  const until = async (expression, what = expression) => {
    const end = Date.now() + 15_000;
    while (Date.now() < end) {
      const reply = await chrome.page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: false, userGesture: true }).catch(() => null);
      const res = reply && !reply.exceptionDetails ? reply.result : null;
      if (res && (res.subtype === "node" || (res.type === "object" && res.subtype !== "null") || Boolean(res.value))) return true;
      await new Promise((done) => { setTimeout(done, 40); });
    }
    throw new Error(`Never saw: ${what}\nOn the page: ${await run("document.body.innerText.slice(0, 1500)")}\nProblems: ${problems.join("\n")}`);
  };
  const press = async (key, modifiers = 0) => {
    const text = key.length === 1 && !modifiers ? key : undefined;
    const code = key.length === 1 ? `Key${key.toUpperCase()}` : key;
    const keyCode = { Enter: 13, Escape: 27 }[key] ?? key.toUpperCase().charCodeAt(0);
    for (const type of ["keyDown", "keyUp"]) await chrome.page("Input.dispatchKeyEvent", { type, key, code, modifiers, windowsVirtualKeyCode: keyCode, ...(type === "keyDown" && key === "Enter" ? { text: "\r" } : type === "keyDown" && text ? { text } : {}) });
  };
  const clickBox = async (what, fn, ...args) => {
    const box = await untilFn(what, fn, ...args);
    for (const type of ["mousePressed", "mouseReleased"]) await chrome.page("Input.dispatchMouseEvent", { type, ...box, button: "left", clickCount: 1 });
  };
  const click = async (selector) => clickBox(`something to click: ${selector}`, (sel) => {
    const found = document.querySelector(sel);
    if (!found) return null;
    found.scrollIntoView({ block: "center" });
    const { x, y, width, height } = found.getBoundingClientRect();
    return width && height ? { x: x + width / 2, y: y + height / 2 } : null;
  }, selector);
  const clickButton = async (label) => clickBox(`button: ${label}`, (wanted) => {
    const found = [...document.querySelectorAll("button, a")].find((each) => each.textContent.trim().startsWith(wanted) && each.getClientRects().length);
    if (!found) return null;
    found.scrollIntoView({ block: "center" });
    const { x, y, width, height } = found.getBoundingClientRect();
    return width && height ? { x: x + width / 2, y: y + height / 2 } : null;
  }, label);
  return {
    problems, answers, run, call, until, untilFn, press, click, clickButton,
    write: (text) => chrome.page("Input.insertText", { text }),
    open: async (path) => {
      await chrome.page("Page.navigate", { url: state.origin + path });
      await untilFn(`the page at ${path}`, (wanted) => location.pathname === wanted && Boolean(document.querySelector("main h1")), path);
    },
    resize: ({ width, height, mobile }) => chrome.page("Emulation.setDeviceMetricsOverride", { width, height, mobile, deviceScaleFactor: mobile ? 2 : 1 }),
    shot: async (name) => {
      if (!options.shots) return;
      const { data } = await chrome.page("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(options.shots, `${name}.png`), Buffer.from(data, "base64"));
    },
    fits: async (where) => {
      const wide = await run(`["html", "main", ".list-pane", ".inspector", ".rail", ".palette"].flatMap((name) => [...document.querySelectorAll(name)]
        .filter((each) => each.getClientRects().length && each.scrollWidth > each.clientWidth + 1).map((each) => name + " " + each.scrollWidth + " > " + each.clientWidth))`);
      assert.deepEqual(wide, [], `${where} is wider than its place`);
      const cut = await run(`[...document.querySelectorAll("main *, .rail *")].filter((each) => {
        if (!each.getClientRects().length || each.closest(".scroll, svg, .sr-only, .tail")) return false;
        const { left, right } = each.getBoundingClientRect();
        return left < -1 || right > innerWidth + 1;
      }).map((each) => each.tagName + "." + each.className).slice(0, 5)`);
      assert.deepEqual(cut, [], `${where} has parts outside the screen`);
    },
  };
}

const done = [];
async function step(name, check) {
  await check();
  done.push(name);
  console.log(`ok  ${name}`);
}

async function everyView(page, size) {
  for (const [path, title, some] of VIEWS) {
    await step(`${size}: ${title} shows data and fits`, async () => {
      await page.open(path);
      await page.untilFn(`${title} at ${size}`, (t, sel) => document.querySelector("h1")?.textContent === t && Boolean(document.querySelector(sel)), title, some);
      await page.fits(`${title} at ${size}`);
      await page.shot(`${size}-${title.split(" ")[0].toLowerCase()}`);
    });
  }
}

async function desktop(page, state, perf) {
  await step("desktop: J opens the first issue, with its evidence and commands", async () => {
    await page.open("/");
    await page.until("document.querySelectorAll('.issue').length >= 4");
    assert.match(await page.run("document.querySelector('.issue').innerText"), /REGRESSED/);
    await page.press("j");
    await page.until("location.pathname === '/issues/PERF-1' && document.querySelector('.inspector .launch')");
    const text = await page.run("document.querySelector('.inspector').innerText");
    for (const wanted of [/cozy perf repro PERF-1/, new RegExp(`cozy perf verify PERF-1 --sha ${NEW.slice(0, 12)}`), new RegExp(`cz-${STUCK_TRACE}-2`), /5 users/]) assert.match(text, wanted);
    await page.fits("An open issue at desktop");
    await page.shot("desktop-issue");
  });
  await step("desktop: E resolves it through the real route, and a reload still shows that", async () => {
    const before = Number(await page.run("document.querySelector('.badge').textContent"));
    await page.press("e");
    await page.until("document.querySelector('.inspector [data-status=resolved]') && document.querySelector('.notice').innerText.includes('PERF-1 is now resolved')");
    assert.ok(state.requests.some(({ path, method, status }) => path === "/api/perf/issues/PERF-1/status" && method === "POST" && status === 200));
    assert.equal((await perf.issue("PERF-1")).issue.status, "resolved");
    assert.equal(Number(await page.run("document.querySelector('.badge').textContent")), before - 1);
    await page.open("/issues/PERF-1");
    await page.until("document.querySelector('.inspector [data-status=resolved]')");
    assert.equal(Number(await page.run("document.querySelector('.badge').textContent")), before - 1);
  });
  await step("desktop: J leaves the resolved issue, Escape closes the next one", async () => {
    await page.press("j");
    await page.until("location.pathname !== '/issues/PERF-1' && document.querySelector('.inspector .evidence')");
    assert.equal(await page.run("[...document.querySelectorAll('.issue')].some((each) => each.innerText.includes('PERF-1'))"), false);
    await page.press("Escape");
    await page.until("location.pathname === '/' && !document.querySelector('.inspector .evidence')");
  });
  await step("desktop: Reopen puts it back", async () => {
    await page.open("/issues/PERF-1");
    await page.clickButton("Reopen");
    await page.until("document.querySelector('.inspector [data-status=new]')");
    assert.equal((await perf.issue("PERF-1")).issue.status, "new");
  });
  await step("desktop: Cmd-K takes a photo code to its waterfall", async () => {
    await page.open("/slos");
    await page.press("k", process.platform === "darwin" ? 4 : 2);
    await page.until("document.activeElement.closest('.palette')");
    await page.write(CODE.toLowerCase());
    await page.untilFn("palette code", (wanted) => Boolean(document.querySelector(".palette [data-highlighted]")?.innerText.includes(wanted)), CODE);
    await page.fits("The palette");
    await page.shot("desktop-palette");
    await page.press("Enter");
    await page.untilFn("code waterfall", (wanted) => location.pathname === `/codes/${wanted}` && Boolean(document.querySelector(".launch [data-slot=waterfall-bar]")), CODE);
    const rows = await page.run("[...document.querySelectorAll('.launch [data-slot=waterfall-row]')].map((each) => each.innerText.replace(/\\s+/g, ' ').trim())");
    for (const wanted of ["connect 90 ms", "download 21.4 s", "queue 5.2 s", "first byte 3.9 s", "transfer 7.2 s", "/arcade/kids/manifest"]) {
      assert.ok(rows.some((row) => row.includes(wanted)), `${wanted} in ${JSON.stringify(rows)}`);
    }
    assert.ok(!rows.some((row) => row.includes("/later")), "a request from long after is not on the timeline");
    assert.match(await page.run("document.querySelector('.launch').innerText"), /1 more request came over a minute before or after: \/arcade\/kids\/later/);
    await page.fits("A waterfall at desktop");
    const crash = await page.run("document.querySelector('.crash').innerText");
    for (const part of [CRASH.error_detail, CRASH.failed_asset, CRASH.device, "boot @ index.html:88:14", "res-fail:engine/love.wasm"]) assert.ok(crash.includes(part), part);
    await page.shot("desktop-waterfall");
  });
  await step("desktop: a slow launch strip for few loads, a p99 bar for many", async () => {
    await page.open("/slos");
    await page.untilFn("truck-wash card", (name) => Boolean(document.querySelector(`.slo[aria-label="${name}"]`)), "truck-wash");
    const sloStats = await page.call((first, second) => {
      const a = document.querySelector(`.slo[aria-label="${first}"]`);
      const b = document.querySelector(`.slo[aria-label="${second}"]`);
      return {
        counts: [a.querySelectorAll(".dot").length, Boolean(a.querySelector(".spread")), Boolean(b.querySelector(".spread")), b.querySelectorAll(".dot").length],
        firstText: a.innerText,
        secondText: b.innerText,
      };
    }, "truck-wash", "bath-time");
    assert.deepEqual(sloStats.counts, [5, false, true, 0]);
    assert.match(sloStats.secondText, /n=44/);
    assert.match(sloStats.firstText, /< 30 samples, showing raw launches/);
  });
  await step("desktop: the tail is live, stops while hidden and comes back", async () => {
    await page.open("/fridge");
    await page.until("document.querySelector('.panel .live').dataset.state === 'live'");
    const before = await page.run("Number(document.querySelector('.counts b').textContent)");
    await perf.ingest({ source: "api", build: NEW, lost: 0, invalid: 0, events: [{ v: 1, at: Date.now() + 1000, event: "slow_request", route: "/live/one", status: 200, duration_ms: 5100 }] });
    await page.until("document.querySelector('.tail').innerText.includes('/live/one')");
    assert.equal(await page.run("Number(document.querySelector('.counts b').textContent)"), before + 1);
    const hide = (hidden) => page.call((value) => { Object.defineProperty(document, "hidden", { configurable: true, value }); document.dispatchEvent(new Event("visibilitychange")); }, hidden);
    const open = async () => (await perf.sockets()).filter((socket) => socket === 1).length;
    await hide(true);
    await page.until("document.querySelector('.panel .live').dataset.state === 'hidden'");
    const end = Date.now() + 4000;
    while (await open() && Date.now() < end) await new Promise((next) => { setTimeout(next, 50); });
    assert.equal(await open(), 0, "the hidden page let go of its socket");
    await hide(false);
    await page.until("document.querySelector('.panel .live').dataset.state === 'live'");
    await page.clickButton("Pause");
    await page.until("document.querySelector('.panel .live').dataset.state === 'paused'");
    await page.clickButton("Resume");
    await page.until("document.querySelector('.panel .live').dataset.state === 'live'");
  });
  await step("desktop: the second look at the summary is a 304", async () => {
    state.requests.length = 0;
    await page.open("/");
    await page.click(".rail-foot .live");
    await page.until("document.querySelector('.rail-foot .live').dataset.answer === 'same'");
    const looks = state.requests.filter(({ path }) => path === "/api/perf/snapshot");
    assert.deepEqual(looks.map(({ status, asked }) => [status, asked !== null]), [[200, false], [304, true]]);
  });
  await step("desktop: someone who may only read sees no buttons that change an issue", async () => {
    state.role = "member";
    await page.open("/issues/PERF-1");
    await page.until("document.querySelector('.evidence').innerText.includes('You can read this')");
    assert.equal(await page.run("document.querySelectorAll('.actions').length"), 0);
    state.requests.length = 0;
    await page.press("e");
    await page.until("document.querySelector('.notice').innerText.includes('contributor')");
    assert.equal(state.requests.some(({ method }) => method === "POST"), false);
    state.role = "owner";
  });
}

async function mobile(page, state) {
  await step("mobile: tap an issue, read it, go back", async () => {
    await page.open("/");
    await page.click(".issue");
    await page.until("document.querySelector('.inspector .launch') && !document.querySelector('.list-pane').getClientRects().length");
    await page.fits("An open issue at mobile");
    await page.shot("mobile-issue");
    await page.clickButton("Issues");
    await page.until("document.querySelector('.list-pane').getClientRects().length");
  });
  await step("mobile: a typo gives a suggestion, and a tap on it the waterfall", async () => {
    await page.open("/codes");
    await page.click(".code-field input");
    await page.write(TYPO);
    await page.until(`document.querySelector('.code-says').innerText.includes('One character is wrong')`);
    await page.clickButton(CODE);
    await page.until("document.querySelector('.launch [data-slot=waterfall-bar]')");
    await page.fits("A waterfall at mobile");
    await page.shot("mobile-waterfall");
  });
  await step("mobile: the palette opens, and sign out asks the edge", async () => {
    await page.click(".search");
    await page.until("document.querySelector('.palette [data-slot=command-item]')");
    await page.fits("The palette at mobile");
    await page.shot("mobile-palette");
    await page.press("Escape");
    await page.until("!document.querySelector('.palette [data-slot=command-item]')?.getClientRects().length");
    await page.click(".account button");
    await page.until("location.pathname === '/' && document.querySelector('.issue')");
    assert.equal(state.signedOut, 1);
  });
}

if (!existsSync(join(DIST, "index.html"))) throw new Error("Build the page first: npm run build:frontend");
if (options.shots) mkdirSync(options.shots, { recursive: true });
const state = { role: "owner", origin: "", requests: [], signedOut: 0 };
const started = Date.now();
const worker = await perfWorker();
worker.config.assets = { directory: DIST, notFoundHandling: "single-page-application", runWorkerFirst: ["/health", "/api/*", "/_admin/*"], hasUserWorker: true };
worker.config.env.ASSETS = { type: "assets" };
const runtime = new Miniflare({ cf: false, workers: [worker] });
let edge;
let chrome;
try {
  const address = await runtime.ready;
  const { PERF } = await runtime.getBindings();
  const perf = PERF.getByName("singleton");
  await seed(perf, Date.now());
  edge = await startEdge(address, state);
  chrome = await openChrome(findChrome(options.chrome));
  const page = await openPage(chrome, state);
  for (const [name, size] of Object.entries(SIZES)) {
    await page.resize(size);
    await everyView(page, name);
    await (name === "desktop" ? desktop : mobile)(page, state, perf);
  }
  await step("no console error, uncaught exception or failed request in any of it", () => assert.deepEqual(page.problems, []));
  console.log(`${done.length} passed in ${((Date.now() - started) / 1000).toFixed(1)} s`);
} finally {
  await chrome?.close();
  edge?.closeAllConnections();
  edge?.close();
  await runtime.dispose();
}
