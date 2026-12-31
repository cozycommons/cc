import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { parseConfigFileTextToJson } from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "./index";
import { parseManifest } from "./manifest";

const host = "workout.cozycommons.dev";
const appUrl = `https://${host}`;
const manager = "https://apps.cozycommons.dev";
const secret = "test-edge-secret";
const user = "10000000-0000-4000-8000-000000000001";
const binding = vi.fn<(request: Request) => Promise<Response>>();
const managerFetch = vi.fn<typeof fetch>();
const env = {
  APPS_DOMAIN: "cozycommons.dev",
  APPS_MANAGER_URL: manager,
  APPS_EDGE_AUTH_SECRET: secret,
  WORKOUT: { fetch: binding },
};

function request(path = "/", init?: RequestInit) {
  vi.stubGlobal("fetch", managerFetch);
  return worker.fetch(new Request(appUrl + path, init), env);
}

const allow = { action: "allow", role: "owner", user_id: user, public_route: false };

afterEach(() => {
  managerFetch.mockReset();
  binding.mockReset();
});

describe("edge ingress", () => {
  it("uses the URL hostname, rejecting an unknown host despite caller-supplied host headers", async () => {
    vi.stubGlobal("fetch", managerFetch);
    const response = await worker.fetch(new Request("https://unknown.cozycommons.dev/", {
      headers: { Host: host, "X-Forwarded-Host": host, "X-Commons-Edge-Host": host },
    }), env);
    expect(response.status).toBe(404);
    expect(managerFetch).not.toHaveBeenCalled();
    expect(binding).not.toHaveBeenCalled();
  });

  it.each([
    ["/_admin/import", "POST"],
    ["/_admin/export", "GET"],
  ])("blocks %s before authorization or forwarding", async (path, method) => {
    const response = await request(path, { method });
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(managerFetch).not.toHaveBeenCalled();
    expect(binding).not.toHaveBeenCalled();
  });

  it("relays Commons paths with a trusted host and preserves method, query, body, redirect and cookies", async () => {
    const cookies = [
      "__Host-commons-session=new; Path=/; Secure",
      "__Host-commons-login=; Path=/; Secure; Max-Age=0",
    ];
    managerFetch.mockImplementation(async (input, init) => {
      const relay = new Request(input, init);
      expect(relay.url).toBe(manager + "/_commons/complete?code=one");
      expect(relay.redirect).toBe("manual");
      expect(relay.method).toBe("POST");
      expect(await relay.text()).toBe("form=data");
      expect(relay.headers.get("origin")).toBe(appUrl);
      expect(relay.headers.get("cookie")).toBe("__Host-commons-login=one; __Host-commons-session=old");
      expect(relay.headers.get("x-commons-edge-auth")).toBe(secret);
      expect(relay.headers.get("x-commons-edge-host")).toBe(host);
      for (const header of ["x-forwarded-host", "x-commons-apps-caller", "authorization", "host"]) {
        expect(relay.headers.has(header)).toBe(false);
      }
      const result = new Response(null, { status: 303, headers: { Location: "/" } });
      for (const cookie of cookies) result.headers.append("Set-Cookie", cookie);
      return result;
    });

    const response = await request("/_commons/complete?code=one", {
      method: "POST",
      body: "form=data",
      headers: {
        Host: "spoof.example",
        Cookie: "appearance=dark; __Host-commons-login=one; __Host-commons-session=old",
        Origin: appUrl,
        Authorization: "Bearer spoof",
        "X-Forwarded-Host": "spoof.example",
        "X-Commons-Edge-Host": "spoof.example",
        "X-Commons-Edge-Auth": "spoof",
        "X-Commons-Apps-Caller": "spoof",
      },
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/");
    expect(response.headers.getSetCookie()).toEqual(cookies);
    expect(binding).not.toHaveBeenCalled();
    expect(managerFetch).toHaveBeenCalledTimes(1);
  });

  it.each(["network rejection", "manager error", "malformed decision", "invalid allow"])(
    "fails closed on %s",
    async (failure) => {
      if (failure === "network rejection") managerFetch.mockRejectedValue(new Error("network"));
      if (failure === "manager error") managerFetch.mockResolvedValue(new Response("internal error", { status: 500 }));
      if (failure === "malformed decision") managerFetch.mockResolvedValue(new Response("{"));
      if (failure === "invalid allow") managerFetch.mockResolvedValue(Response.json({ ...allow, user_id: null }));
      const response = await request();
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.has("cdn-cache-control")).toBe(false);
      expect(response.headers.has("cloudflare-cdn-cache-control")).toBe(false);
      expect(response.headers.has("surrogate-control")).toBe(false);
      expect(binding).not.toHaveBeenCalled();
    },
  );

  it.each([502, 503, 504, "network"] as const)("retries the authorization check after a brief %s failure", async (failure) => {
    if (failure === "network") managerFetch.mockRejectedValueOnce(new Error("network"));
    else managerFetch.mockResolvedValueOnce(new Response("restarting", { status: failure }));
    managerFetch.mockResolvedValueOnce(Response.json(allow));
    binding.mockResolvedValue(new Response("app"));
    const response = await request("/save", { method: "POST", body: "one" });
    expect(response.status).toBe(200);
    expect(managerFetch).toHaveBeenCalledTimes(2);
    expect(managerFetch.mock.calls[0]?.[1]?.body).toBe(managerFetch.mock.calls[1]?.[1]?.body);
    expect(binding).toHaveBeenCalledTimes(1);
  });

  it.each([200, 401, 500])("does not repeat an authorization check answered with %s", async (status) => {
    managerFetch.mockResolvedValue(new Response("{", { status }));
    expect((await request()).status).toBe(503);
    expect(managerFetch).toHaveBeenCalledTimes(1);
  });

  it("never repeats an app or sign-in request", async () => {
    managerFetch.mockResolvedValueOnce(Response.json(allow));
    binding.mockRejectedValue(new Error("app"));
    expect((await request("/save", { method: "POST", body: "one" })).status).toBe(503);
    expect(binding).toHaveBeenCalledTimes(1);
    managerFetch.mockReset().mockRejectedValue(new Error("network"));
    expect((await request("/_commons/complete?code=one")).status).toBe(503);
    expect(managerFetch).toHaveBeenCalledTimes(1);
  });

  it("shows a page visit a waiting page that reloads itself, without echoing the address", async () => {
    managerFetch.mockResolvedValue(new Response("down", { status: 500 }));
    const response = await request("/road?x=%3Cscript%3E", { headers: { "Sec-Fetch-Dest": "document" } });
    const page = await response.text();
    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
    expect(response.headers.get("retry-after")).toBe("5");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page).toContain('<meta http-equiv="refresh" content="5">');
    expect(page).not.toMatch(/script|road/);
    expect(page).not.toContain(manager);
  });

  it("restarts a failed sign-in from the app's front page", async () => {
    managerFetch.mockResolvedValue(new Response("down", { status: 502 }));
    const page = await (await request("/_commons/complete?code=one", { headers: { Accept: "text/html" } })).text();
    expect(page).toContain('content="5;url=/"');
    expect(page).not.toContain("code=one");
  });

  it.each([
    ["GET", { "Sec-Fetch-Dest": "empty", Accept: "text/html" }],
    ["GET", { Accept: "application/json" }],
    ["POST", { "Sec-Fetch-Dest": "document" }],
  ])("keeps the plain 503 for a %s with %o", async (method, headers) => {
    managerFetch.mockResolvedValue(new Response("down", { status: 500 }));
    const response = await request("/api/data", { method, headers });
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("Service Unavailable");
  });

  it("fails closed when the manager request deadline fires", async () => {
    const signal = AbortSignal.abort(new DOMException("Timed out", "TimeoutError"));
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
    managerFetch.mockImplementation(async (_input, init) => {
      init?.signal?.throwIfAborted();
      return Response.json(allow);
    });
    const response = await request();
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(timeout).toHaveBeenCalledWith(8_000);
    expect(binding).not.toHaveBeenCalled();
  });

  it("asks a slow manager once, so the whole check stays inside one time limit", async () => {
    const clock = vi.spyOn(Date, "now");
    let now = 0;
    clock.mockImplementation(() => now);
    managerFetch.mockImplementation(async () => {
      now += 5_000;
      return new Response("Sign-in could not be checked", { status: 503 });
    });
    const response = await request("/api/data");
    clock.mockRestore();
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(managerFetch).toHaveBeenCalledTimes(1);
    expect(binding).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...allow, test_account: true }, "1"],
    [allow, null],
    [{ ...allow, test_account: false }, null],
    [{ ...allow, role: "public", user_id: null, public_route: true, test_account: true }, null],
  ])("marks a test account only on the manager's word: %o", async (decision, mark) => {
    managerFetch.mockResolvedValue(Response.json(decision));
    binding.mockResolvedValue(new Response("app"));
    await request("/api/data", { headers: { "X-Commons-App-Test-Account": "1" } });
    expect(binding.mock.calls[0]?.[0].headers.get("x-commons-app-test-account")).toBe(mark);
  });

  it("fails closed when the Commons relay receives a manager error", async () => {
    managerFetch.mockResolvedValue(new Response("internal error", { status: 502 }));
    const response = await request("/_commons/login");
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("1");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(binding).not.toHaveBeenCalled();
  });

  it("returns a private 302 to the manager's login location", async () => {
    managerFetch.mockResolvedValue(Response.json({ action: "redirect", location: "/_commons/login" }));
    const response = await request();
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/_commons/login");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(binding).not.toHaveBeenCalled();
  });

  it("rejects a redirect outside the app or manager origin", async () => {
    managerFetch.mockResolvedValue(Response.json({ action: "redirect", location: "//unrelated.test/login" }));
    expect((await request()).status).toBe(503);
    expect(binding).not.toHaveBeenCalled();
  });

  it.each([401, 403])("returns a private %s on denial", async (status) => {
    managerFetch.mockResolvedValue(Response.json({ action: "deny", status, detail: "App unavailable" }));
    const response = await request();
    expect(response.status).toBe(status);
    expect(await response.text()).toBe("App unavailable");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(binding).not.toHaveBeenCalled();
  });

  it("authorizes mutations with browser metadata and forwards only trusted identity and app cookies", async () => {
    managerFetch.mockImplementation(async (input, init) => {
      const check = new Request(input, init);
      expect(check.url).toBe(manager + "/api/internal/edge/authorize");
      expect(check.method).toBe("POST");
      expect(check.redirect).toBe("manual");
      expect(check.headers.get("x-commons-edge-auth")).toBe(secret);
      expect(await check.json()).toEqual({
        host, method: "POST", path: "/api", origin: appUrl, cookie: "__Host-commons-session=key",
        referer: appUrl + "/page", sec_fetch_site: "same-origin", sec_fetch_mode: "cors",
        sec_fetch_dest: "empty", upgrade: null,
      });
      return Response.json(allow);
    });
    binding.mockImplementation(async (forwarded) => {
      expect(forwarded.url).toBe(appUrl + "/api?item=1");
      expect(forwarded.method).toBe("POST");
      expect(forwarded.redirect).toBe("manual");
      expect(await forwarded.text()).toBe("payload");
      expect(forwarded.headers.get("host")).toBe(host);
      expect(forwarded.headers.get("cookie")).toBe("preferences=dark; __Host-app-session=local");
      expect(forwarded.headers.get("x-commons-app-role")).toBe("owner");
      expect(forwarded.headers.get("x-commons-app-user")).toBe(user);
      for (const header of ["authorization", "x-forwarded-host", "x-commons-edge-auth", "x-commons-edge-host", "x-commons-other"]) {
        expect(forwarded.headers.has(header)).toBe(false);
      }
      const response = new Response("app reply", { headers: {
        "Cache-Control": "public, max-age=86400",
        "Content-Security-Policy": "default-src 'self'",
        "Access-Control-Allow-Origin": "https://sibling.cozycommons.dev",
        "Access-Control-Allow-Credentials": "true",
      } });
      response.headers.append("Set-Cookie", "__Host-commons-session=spoof; Path=/; Secure");
      response.headers.append("Set-Cookie", "spoof=1; Domain=cozycommons.dev");
      response.headers.append("Set-Cookie", "spoof-ws=1; Domain =cozycommons.dev");
      response.headers.append("Set-Cookie", `exact=1; Domain=${host}; Path=/`);
      response.headers.append("Set-Cookie", "preferences=light; Path=/");
      return response;
    });

    const response = await request("/api?item=1", { method: "POST", body: "payload", headers: {
      "Host": "spoof.example",
      "Authorization": "Bearer spoof",
      "X-Forwarded-Host": "spoof.example",
      "X-Commons-Edge-Host": "spoof.example",
      "X-Commons-Edge-Auth": "spoof",
      "X-Commons-App-Role": "viewer",
      "X-Commons-App-User": "spoof",
      "X-Commons-Other": "spoof",
      "Cookie": "__Host-commons-session=key; __Host-commons-login=old; preferences=dark; __Host-app-session=local",
      "Origin": appUrl,
      "Referer": appUrl + "/page",
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
    } });
    expect(await response.text()).toBe("app reply");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'self', frame-ancestors 'self' https://cozycommons.dev");
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
    expect(response.headers.has("access-control-allow-credentials")).toBe(false);
    expect(response.headers.getSetCookie()).toEqual(["exact=1; Path=/", "preferences=light; Path=/"]);
    expect(binding).toHaveBeenCalledTimes(1);
  });

  it("rejects comma-joined Cookie headers on both relay and app paths", async () => {
    for (const path of ["/", "/_commons/login"]) {
      for (const cookie of [
        "preferences=dark, __Host-commons-session=key",
        "__Host-commons-session=key, preferences=dark",
      ]) {
        const response = await request(path, { headers: { Cookie: cookie } });
        expect(response.status).toBe(400);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.has("cdn-cache-control")).toBe(false);
      expect(response.headers.has("cloudflare-cdn-cache-control")).toBe(false);
      expect(response.headers.has("surrogate-control")).toBe(false);
      }
    }
    expect(managerFetch).not.toHaveBeenCalled();
    expect(binding).not.toHaveBeenCalled();
  });

  it("strips Domain attribute on public routes so cookies stay host-only", async () => {
    managerFetch.mockResolvedValue(Response.json({ action: "allow", role: "public", user_id: null, public_route: true }));
    binding.mockImplementation(async () => {
      const res = new Response("ok");
      res.headers.append("Set-Cookie", `theme=dark; Domain =.${host}; Path=/`);
      res.headers.append("Set-Cookie", "evil=1; Domain =cozycommons.dev; Path=/");
      return res;
    });
    const response = await request("/");
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual(["theme=dark; Path=/"]);
  });

  it.each([
    { method: "GET", cookie: null },
    { method: "POST", cookie: null },
    { method: "GET", cookie: "__Host-commons-session=expired" },
  ])("preserves anonymous public caching for %j", async ({ method, cookie }) => {
    managerFetch.mockImplementation(async (input, init) => {
      expect(await new Request(input, init).json()).toMatchObject({ method, cookie });
      return Response.json({ action: "allow", role: "public", user_id: null, public_route: true });
    });
    binding.mockImplementation(async (forwarded) => {
      expect(forwarded.method).toBe(method);
      expect(forwarded.headers.get("x-commons-app-role")).toBe("public");
      expect(forwarded.headers.has("x-commons-app-user")).toBe(false);
      expect(forwarded.headers.has("cookie")).toBe(false);
      return new Response("ok", { headers: {
        "Cache-Control": "public, max-age=60",
        "Vary": "Accept-Encoding, Cookie, cookie",
      } });
    });
    const headers = new Headers({ "X-Commons-App-User": "spoof" });
    if (cookie) headers.set("Cookie", cookie);
    const response = await request("/", { method, headers });
    expect(response.status).toBe(200);
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect(response.headers.get("vary")).toBe("Accept-Encoding, Cookie, Authorization");
    expect(response.headers.has("cross-origin-resource-policy")).toBe(false);
  });

  it("preserves wildcard Vary on anonymous public responses", async () => {
    managerFetch.mockResolvedValue(Response.json({ action: "allow", role: "public", user_id: null, public_route: true }));
    binding.mockResolvedValue(new Response("ok", { headers: { Vary: "*" } }));
    expect((await request("/")).headers.get("vary")).toBe("*");
  });

  it.each(["owner", "contributor", "member"])(
    "forwards public-route sessions with role %s and isolates the response", async (role) => {
      managerFetch.mockResolvedValue(Response.json({ ...allow, public_route: true, role }));
      binding.mockImplementation(async (forwarded) => {
        expect(forwarded.headers.get("x-commons-app-role")).toBe(role);
        expect(forwarded.headers.get("x-commons-app-user")).toBe(user);
        expect(forwarded.headers.has("cookie")).toBe(false);
        return new Response("signed in", { headers: {
          "Cache-Control": "public, max-age=60",
          "CDN-Cache-Control": "public, max-age=300",
          "Cloudflare-CDN-Cache-Control": "max-age=300",
          "Surrogate-Control": "max-age=300",
          "Cross-Origin-Resource-Policy": "cross-origin",
          "Referrer-Policy": "unsafe-url",
          "Access-Control-Allow-Origin": "https://sibling.cozycommons.dev",
          "Access-Control-Allow-Credentials": "true",
        } });
      });
      const response = await request("/", { headers: { Cookie: "__Host-commons-session=valid" } });
      expect(await response.text()).toBe("signed in");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.has("cdn-cache-control")).toBe(false);
      expect(response.headers.has("cloudflare-cdn-cache-control")).toBe(false);
      expect(response.headers.has("surrogate-control")).toBe(false);
      expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'self' https://cozycommons.dev");
      expect(response.headers.has("access-control-allow-origin")).toBe(false);
      expect(response.headers.has("access-control-allow-credentials")).toBe(false);
    },
  );

  it.each([
    { method: "POST", upgrade: null },
    { method: "GET", upgrade: "websocket" },
  ])("honors the manager's public-route Origin denial for %j", async ({ method, upgrade }) => {
    const origin = "https://sibling.cozycommons.dev";
    const cookie = "__Host-commons-session=valid";
    managerFetch.mockImplementation(async (input, init) => {
      expect(await new Request(input, init).json()).toMatchObject({ method, upgrade, origin, cookie });
      return Response.json({ action: "deny", status: 403, detail: "Origin denied" });
    });
    const headers = new Headers({ Origin: origin, Cookie: cookie });
    if (upgrade) headers.set("Upgrade", upgrade);
    const response = await request("/", { method, headers });
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("Origin denied");
    expect(binding).not.toHaveBeenCalled();
  });

  it.each([
    { ...allow, public_route: true, user_id: null },
    { ...allow, public_route: true, role: "public" },
    { ...allow, role: "public" },
    { ...allow, user_id: null },
  ])("fails closed on inconsistent allow decisions %j", async (decision) => {
    managerFetch.mockResolvedValue(Response.json(decision));
    const response = await request();
    expect(response.status).toBe(503);
    expect(binding).not.toHaveBeenCalled();
  });
});

describe("MCP caller authorization", () => {
  it.each(["mcp", "browser", undefined])("uses only the manager's %s caller decision", async (caller) => {
    managerFetch.mockImplementation(async (input, init) => {
      const relay = new Request(input, init);
      expect(relay.url).toBe(manager + "/api/internal/edge/authorize");
      expect(await relay.json()).toMatchObject({
        authorization: "Bearer user-token",
        apps_caller: "mcp-secret",
      });
      return Response.json({ ...allow, caller });
    });
    binding.mockImplementation(async (forwarded) => {
      expect(forwarded.headers.get("authorization")).toBeNull();
      expect(forwarded.headers.get("x-commons-apps-caller")).toBeNull();
      expect(forwarded.headers.get("x-commons-app-caller")).toBe(caller === "mcp" ? "mcp" : null);
      expect(forwarded.headers.get("x-commons-app-user")).toBe(user);
      return Response.json({});
    });
    const response = await request("/api/workout/sql", {
      method: "POST",
      headers: { Authorization: "Bearer user-token", "X-Commons-Apps-Caller": "mcp-secret",
        "X-Commons-App-Caller": "spoofed" },
    });
    expect(response.status).toBe(200);
    expect(binding).toHaveBeenCalledOnce();
  });

  it.each(["member", "owner"])("forwards authenticated public-route MCP callers with role %s", async (role) => {
    managerFetch.mockResolvedValue(Response.json({ ...allow, role, public_route: true, caller: "mcp" }));
    binding.mockImplementation(async (forwarded) => {
      expect(forwarded.headers.get("x-commons-app-caller")).toBe("mcp");
      expect(forwarded.headers.get("x-commons-app-user")).toBe(user);
      expect(forwarded.headers.get("x-commons-app-role")).toBe(role);
      return Response.json({});
    });
    const response = await request("/", {
      headers: { Authorization: "Bearer user-token", "X-Commons-Apps-Caller": "mcp-secret" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("forwards a device bridge token on a public route while still stripping Authorization", async () => {
    managerFetch.mockImplementation(async (input, init) => {
      const payload = await new Request(input, init).text();
      expect(payload).not.toContain("cch_");
      return Response.json({ action: "allow", role: "public", user_id: null, public_route: true });
    });
    const smartHome = vi.fn<(request: Request) => Promise<Response>>(async (forwarded) => {
      expect(forwarded.headers.get("x-cozy-bridge-token")).toBe("cch_device");
      expect(forwarded.headers.has("authorization")).toBe(false);
      expect(forwarded.headers.get("x-commons-app-role")).toBe("public");
      expect(forwarded.headers.has("x-commons-app-user")).toBe(false);
      return Response.json({ commands: [] });
    });
    vi.stubGlobal("fetch", managerFetch);
    const response = await worker.fetch(new Request("https://smart-home.cozycommons.dev/api/smart-home/bridge/sync", {
      method: "POST",
      body: "{}",
      headers: { "X-Cozy-Bridge-Token": "cch_device", Authorization: "Bearer cch_device", "X-Commons-App-User": user },
    }), { ...env, SMART_HOME: { fetch: smartHome } });
    expect(response.status).toBe(200);
    expect(smartHome).toHaveBeenCalledOnce();
  });

  it("rejects a public-route MCP decision without an identity", async () => {
    managerFetch.mockResolvedValue(Response.json({
      ...allow, user_id: null, role: "public", public_route: true, caller: "mcp",
    }));
    const response = await request("/", {
      headers: { Authorization: "Bearer user-token", "X-Commons-Apps-Caller": "mcp-secret" },
    });
    expect(response.status).toBe(503);
    expect(binding).not.toHaveBeenCalled();
  });

  it.each<Record<string, string>>([{ Authorization: "Bearer user-token" }, { "X-Commons-Apps-Caller": "mcp-secret" }, {}])(
    "strips a browser's spoof and withholds incomplete credentials %j", async (credentials) => {
      managerFetch.mockImplementation(async (input, init) => {
        const payload = await new Request(input, init).json();
        expect(payload).not.toHaveProperty("authorization");
        expect(payload).not.toHaveProperty("apps_caller");
        return Response.json(allow);
      });
      binding.mockImplementation(async (forwarded) => {
        expect(forwarded.headers.get("x-commons-app-caller")).toBeNull();
        return new Response(null, { status: 404 });
      });
      const response = await request("/api/workout/sql", {
        method: "POST",
        headers: { ...credentials, "X-Commons-App-Caller": "mcp" },
      });
      expect(response.status).toBe(404);
      expect(binding).toHaveBeenCalledOnce();
    },
  );
});

function readWrangler(url: URL) {
  const { config, error } = parseConfigFileTextToJson(url.pathname, readFileSync(url, "utf8"));
  expect(error).toBeUndefined();
  return config;
}


function expectEdgeParity(apps: ReturnType<typeof parseManifest>, config: unknown) {
  expect(config).toMatchObject({
    workers_dev: false,
    preview_urls: false,
    services: expect.arrayContaining(apps.map((app) => ({ binding: app.binding, service: app.slug }))),
    routes: expect.arrayContaining(apps.map((app) =>
      expect.toSatisfy((route: { pattern: string; custom_domain?: boolean; zone_name?: string } | null) =>
        (route?.pattern === app.host && route.custom_domain === true) ||
        (route?.pattern === `${app.host}/*` && route.zone_name === "cozycommons.dev" && route.custom_domain !== true)
      ),
    )),
  });
  expect(config).toHaveProperty("services.length", apps.length);
  expect(config).toHaveProperty("routes.length", apps.length);
}

function expectPrivateWorker(slug: string, config: unknown) {
  expect(config).toMatchObject({ name: slug, workers_dev: false, preview_urls: false });
  expect(config).not.toHaveProperty("route");
  expect(config).not.toHaveProperty("routes");
}

it("matches the declared Cozy Apps, private Workers, service bindings and edge routes", () => {
  const manifest: unknown = JSON.parse(readFileSync(new URL("../apps.json", import.meta.url), "utf8"));
  const apps = parseManifest(manifest);
  expectEdgeParity(apps, readWrangler(new URL("../wrangler.jsonc", import.meta.url)));
  for (const app of apps) {
    expectPrivateWorker(app.slug, readWrangler(new URL(`../../../../${app.project_dir}/wrangler.jsonc`, import.meta.url)));
  }
});

const workout = {
  slug: "workout", host, binding: "WORKOUT", project_dir: "projects/workout",
  owner: user, visibility: "private",
};

it.each(["route", "routes"])("rejects a private Worker with %s", (key) => {
  expect(() => expectPrivateWorker("workout", {
    name: "workout", workers_dev: false, preview_urls: false, [key]: [],
  })).toThrow();
});

it.each([
  { services: [{ binding: "STALE", service: "stale" }] },
  { routes: [{ pattern: "stale.cozycommons.dev", custom_domain: true }] },
])("rejects stale edge configuration %j", (stale) => {
  expect(() => expectEdgeParity(parseManifest({ apps: [workout] }), {
    workers_dev: false,
    preview_urls: false,
    services: [{ binding: "WORKOUT", service: "workout" }, ...(stale.services ?? [])],
    routes: [{ pattern: host, custom_domain: true }, ...(stale.routes ?? [])],
  })).toThrow();
});

it.each(["cc-app-edge", "api", "www", "chat", "admin", "apps", "arcade-rooms", "perf-ingest"])("rejects reserved slug %s", (slug) => {
  expect(() => parseManifest({ apps: [{
    ...workout, slug, host: `${slug}.cozycommons.dev`, project_dir: `projects/${slug}`,
  }] })).toThrow(/Reserved Cozy App slug/);
});

it.each([
  { slug: "bad--slug" }, { host: "WORKOUT.cozycommons.dev" }, { project_dir: "projects/other" },
  { binding: "workout" }, { owner: "invalid" }, { visibility: "members" }, { visibility: "contributors" },
])("rejects invalid manifest fields %j", (invalid) => {
  expect(() => parseManifest({ apps: [{ ...workout, ...invalid }] })).toThrow();
});

it("rejects duplicate slugs, hosts and bindings", () => {
  expect(() => parseManifest({ apps: [workout, workout] })).toThrow(/Duplicate Cozy App slug/);
  expect(() => parseManifest({ apps: [workout, {
    ...workout, slug: "second", host: "second.cozycommons.dev", project_dir: "projects/second",
  }] })).toThrow(/Duplicate Cozy App binding/);
});

describe("immutable private blob caching exception", () => {
  const sha = "a".repeat(64);
  const immutable = "private, max-age=31536000, immutable";

  it.each([
    [`/api/blobs/app/${sha}`, 200],
    [`/api/blobs/app/${sha}`, 206],
    [`/api/blobs/me/${sha}`, 200],
    [`/api/blobs/me/${sha}`, 206],
  ])("preserves exact immutable Cache-Control on %s (%i) while stripping CDN/CORS headers", async (path, status) => {
    managerFetch.mockResolvedValue(Response.json(allow));
    binding.mockResolvedValue(new Response("bytes", {
      status,
      headers: {
        "Cache-Control": immutable,
        "CDN-Cache-Control": "public, max-age=60",
        "Access-Control-Allow-Origin": "*",
      },
    }));

    const response = await request(path);
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe(immutable);
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(response.headers.has("cdn-cache-control")).toBe(false);
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
  });

  it.each([
    [`/api/blobs/app/${sha}/extra`, 200, immutable],
    [`/api/blobs/app/${sha}`, 404, immutable],
    [`/api/blobs/app/${sha}`, 200, "private, max-age=31536000"],
    [`/api/blobs/app/not-a-sha`, 200, immutable],
    [`/api/release/live`, 200, immutable],
  ])("forces private, no-store on %s (%i, %s)", async (path, status, cacheControl) => {
    managerFetch.mockResolvedValue(Response.json(allow));
    binding.mockResolvedValue(new Response("x", { status, headers: { "Cache-Control": cacheControl } }));

    const response = await request(path);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});

describe("build files of a public app", () => {
  const file = "/assets/index-BUkpEhwE.js";
  const anonymous = { action: "allow", role: "public", user_id: null, public_route: true };
  const signedIn = { headers: { cookie: "__Host-commons-session=live; theme=dark" } };
  const script = () => new Response("code", { headers: { "Content-Type": "text/javascript", "Cache-Control": "public, max-age=0, must-revalidate" } });
  const sprout = (path: string, init: RequestInit) => {
    vi.stubGlobal("fetch", managerFetch);
    return worker.fetch(new Request("https://sprout.cozycommons.dev" + path, init), { ...env, SPROUT: { fetch: binding } });
  };
  const askedCookies = () => managerFetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).cookie);

  it("are fetched without the sign-in and kept by the browser", async () => {
    managerFetch.mockResolvedValue(Response.json(anonymous));
    binding.mockResolvedValue(script());
    const response = await sprout(file, signedIn);
    expect(await response.text()).toBe("code");
    expect(askedCookies()).toEqual([null]);
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.has("vary")).toBe(false);
    const forwarded = binding.mock.calls[0]?.[0];
    expect(forwarded?.headers.has("x-commons-app-user")).toBe(false);
    expect(forwarded?.headers.get("cookie")).toBe("theme=dark");
  });

  it("fall back to the sign-in when the owner has made the app private", async () => {
    managerFetch
      .mockResolvedValueOnce(Response.json({ action: "redirect", location: "/_commons/login" }))
      .mockResolvedValueOnce(Response.json(allow));
    binding.mockResolvedValue(script());
    const response = await sprout(file, signedIn);
    expect(response.status).toBe(200);
    expect(askedCookies()).toEqual([null, "__Host-commons-session=live"]);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it.each([
    ["signed out", {}, () => Response.json({ action: "deny", status: 403, detail: "Private" }), 403],
    ["in maintenance", signedIn, () => new Response("", { status: 500 }), 503],
  ])("are asked about once when a second answer would be the same (%s)", async (_, init, answer, status) => {
    managerFetch.mockImplementation(async () => answer());
    expect((await sprout(file, init)).status).toBe(status);
    expect(askedCookies()).toEqual([null]);
  });

  it("never keep the page that stands in for a missing file", async () => {
    managerFetch.mockResolvedValue(Response.json(anonymous));
    binding.mockResolvedValue(new Response("<!doctype html>", {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=0, must-revalidate" },
    }));
    const response = await sprout(file, signedIn);
    expect(response.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate, no-transform");
  });

  it.each([
    ["/assets/logo.svg", signedIn],
    ["/api/assets/index-BUkpEhwE.js", signedIn],
    [file, { ...signedIn, method: "POST" }],
  ])("are the only requests asked about without the sign-in (%s)", async (path, init) => {
    managerFetch.mockResolvedValue(Response.json({ ...allow, public_route: true }));
    binding.mockResolvedValue(script());
    const response = await sprout(path, init);
    expect(askedCookies()).toEqual(["__Host-commons-session=live"]);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("of a private app always need the sign-in", async () => {
    managerFetch.mockResolvedValue(Response.json(allow));
    binding.mockResolvedValue(script());
    const response = await request(file, signedIn);
    expect(askedCookies()).toEqual(["__Host-commons-session=live"]);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});

describe("pages Cloudflare may not add scripts to", () => {
  const html = (cache?: string) => new Response("<!doctype html>", {
    headers: { "Content-Type": "text/html; charset=utf-8", ...(cache && { "Cache-Control": cache }) },
  });

  it.each([
    ["public, max-age=0, must-revalidate", "public, max-age=0, must-revalidate, no-transform"],
    [undefined, "no-transform"],
  ])("marks a public page that sends %s", async (cache, expected) => {
    managerFetch.mockResolvedValue(Response.json({ action: "allow", role: "public", user_id: null, public_route: true }));
    binding.mockResolvedValue(html(cache));
    const response = await request();
    expect(response.headers.get("cache-control")).toBe(expected);
    expect(await response.text()).toBe("<!doctype html>");
  });

  it("marks a signed-in page and still keeps it private", async () => {
    managerFetch.mockResolvedValue(Response.json(allow));
    binding.mockResolvedValue(html("public, max-age=60"));
    expect((await request()).headers.get("cache-control")).toBe("private, no-store, no-transform");
  });

  it("marks the shared sign-in page and keeps its cookies", async () => {
    const page = html("private, no-store");
    page.headers.append("Set-Cookie", "__Host-commons-login=one; Path=/; Secure");
    managerFetch.mockResolvedValue(page);
    const response = await request("/_commons/login");
    expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
    expect(response.headers.getSetCookie()).toEqual(["__Host-commons-login=one; Path=/; Secure"]);
  });

  it("leaves scripts and data alone, so Cloudflare can still compress them", async () => {
    managerFetch.mockResolvedValue(Response.json({ action: "allow", role: "public", user_id: null, public_route: true }));
    binding.mockResolvedValue(new Response("code", { headers: { "Content-Type": "text/javascript", "Cache-Control": "public, max-age=60" } }));
    expect((await request("/app.js")).headers.get("cache-control")).toBe("public, max-age=60");
  });
});
