import * as z from "zod/mini";

import manifest from "../apps.json";
import { parseManifest } from "./manifest";
import { unavailable } from "./waiting";

const apps = new Map(parseManifest(manifest).map((app) => [app.host, app]));

type Env = {
  APPS_MANAGER_URL: string;
  APPS_DOMAIN: string;
  APPS_EDGE_AUTH_SECRET: string;
  [binding: string]: string | Pick<Fetcher, "fetch"> | undefined;
};

const edgeAuth = "X-Commons-Edge-Auth";
const edgeHost = "X-Commons-Edge-Host";
const privateCache = { "Cache-Control": "private, no-store" };
// The manager answers within 5 seconds, so it is always heard. A repeat starts within 2 seconds or not at all.
const managerTimeoutMs = 8_000;
const authorizeRetryMs = [250, 750];
const retryWindowMs = 2_000;
// The edge sends a relayed request once, so the browser may repeat it soon.
const relayRetryS = 1;
const sessionCookie = "__Host-commons-session";
const loginCookie = "__Host-commons-login";

const decisionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("redirect"), location: z.string() }),
  z.object({ action: z.literal("deny"), status: z.literal([401, 403]), detail: z.string() }),
  z.object({
    action: z.literal("allow"),
    role: z.enum(["owner", "contributor", "member", "public"]),
    user_id: z.nullable(z.uuid()),
    public_route: z.boolean(),
    caller: z.optional(z.enum(["browser", "mcp"])),
    test_account: z.optional(z.boolean()),
  }),
]);

function badRequest() {
  return new Response("Bad Request", { status: 400, headers: privateCache });
}

function cookieName(pair: string) {
  return pair.slice(0, pair.indexOf("=")).trim();
}

const cookieToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function isPlatformCookie(name: string) {
  const lower = name.toLowerCase();
  return lower.startsWith("__host-commons-") || lower === "_port_auth" || lower === "_token";
}

function hasAmbiguousCookieHeader(request: Request) {
  return request.headers.get("cookie")?.includes(",") ?? false;
}

function selectCookies(raw: string | null, include: (name: string) => boolean) {
  return raw?.split(";").map((pair) => pair.trim())
    .filter((pair) => pair.includes("=") && include(cookieName(pair))).join("; ") || null;
}

function outboundHeaders(request: Request, includeCookie: (name: string) => boolean) {
  const headers = new Headers(request.headers);
  for (const name of request.headers.keys()) {
    if (name.startsWith("x-commons-") || name.startsWith("x-forwarded-") ||
        name === "forwarded" || name === "authorization" || name === "proxy-authorization") {
      headers.delete(name);
    }
  }
  const cookie = selectCookies(headers.get("cookie"), includeCookie);
  if (cookie) headers.set("cookie", cookie);
  else headers.delete("cookie");
  return headers;
}

async function relay(request: Request, url: URL, manager: URL, secret: string) {
  const headers = outboundHeaders(request, (name) => name === sessionCookie || name === loginCookie);
  headers.delete("host");
  headers.set(edgeAuth, secret);
  headers.set(edgeHost, url.hostname.toLowerCase());
  const target = new URL(manager.origin);
  target.pathname = url.pathname;
  target.search = url.search;
  const response = await fetch(new Request(target, request), {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(managerTimeoutMs),
  });
  return response.status >= 500 ? unavailable(request, relayRetryS) : response;
}

async function askManager(target: URL, init: RequestInit) {
  const started = Date.now();
  const signal = AbortSignal.timeout(managerTimeoutMs);
  for (const wait of authorizeRetryMs) {
    const late = () => signal.aborted || Date.now() - started + wait > retryWindowMs;
    try {
      const response = await fetch(target, { ...init, signal });
      if (![502, 503, 504].includes(response.status) || late()) return response;
      await response.body?.cancel();
    } catch (error) {
      if (late()) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return fetch(target, { ...init, signal });
}

const buildFilePath = /^\/assets\/[\w.-]+-[\w-]{8}\.[a-z0-9]+$/;
const buildFileCache = "public, max-age=31536000, immutable";

function isBuildFile(request: Request, pathname: string) {
  return (request.method === "GET" || request.method === "HEAD") && buildFilePath.test(pathname) &&
    !request.headers.has("authorization") && !request.headers.has("upgrade");
}

function withoutCookies(request: Request) {
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  return new Request(request, { headers });
}

async function authorize(request: Request, url: URL, manager: URL, secret: string) {
  const authorization = request.headers.get("authorization");
  const appsCaller = request.headers.get("x-commons-apps-caller");
  const credentials = authorization !== null && appsCaller !== null
    ? { authorization, apps_caller: appsCaller }
    : {};
  const response = await askManager(new URL("/api/internal/edge/authorize", manager), {
    method: "POST",
    headers: { [edgeAuth]: secret, "Content-Type": "application/json" },
    body: JSON.stringify({
      ...credentials,
      host: url.hostname.toLowerCase(),
      method: request.method,
      path: url.pathname,
      origin: request.headers.get("origin"),
      cookie: selectCookies(request.headers.get("cookie"), (name) => name === sessionCookie),
      referer: request.headers.get("referer"),
      sec_fetch_site: request.headers.get("sec-fetch-site"),
      sec_fetch_mode: request.headers.get("sec-fetch-mode"),
      sec_fetch_dest: request.headers.get("sec-fetch-dest"),
      upgrade: request.headers.get("upgrade"),
    }),
    redirect: "manual",
  });
  if (!response.ok) return null;
  const body: unknown = await response.json();
  const decision = decisionSchema.safeParse(body);
  if (!decision.success) return null;
  if (decision.data.action === "allow" && decision.data.caller === "mcp" &&
      (!authorization || !appsCaller || decision.data.user_id === null)) return null;
  return decision.data;
}

function safeRedirect(location: string, app: URL, manager: URL) {
  const target = new URL(location, app);
  return !target.username && !target.password &&
    (target.origin === app.origin || target.origin === manager.origin);
}

function filterSetCookie(cookie: string, host: string): string | null {
  const [pair, ...attributes] = cookie.split(";");
  if (!pair || !pair.includes("=")) return null;
  const name = cookieName(pair);
  if (!cookieToken.test(name) || isPlatformCookie(name)) return null;
  const kept = [pair];
  for (const attribute of attributes) {
    const eq = attribute.indexOf("=");
    const attrName = (eq === -1 ? attribute : attribute.slice(0, eq)).trim().toLowerCase();
    if (attrName === "domain") {
      const value = eq === -1 ? "" : attribute.slice(eq + 1).trim().toLowerCase().replace(/^\./, "");
      if (value !== host) return null;
      continue;
    }
    kept.push(attribute);
  }
  return kept.join(";");
}

const immutableBlobPath = /^\/api\/blobs\/(?:app|me)\/[0-9a-f]{64}$/;
const immutableBlobCache = "private, max-age=31536000, immutable";

function appResponse(response: Response, host: string, cacheablePublic: boolean, buildFile: boolean, pathname: string) {
  const cookies = response.headers.getSetCookie();
  const appCookies: string[] = [];
  let cookiesChanged = false;
  for (const cookie of cookies) {
    const filtered = filterSetCookie(cookie, host);
    if (filtered === null) {
      cookiesChanged = true;
    } else {
      if (filtered !== cookie) cookiesChanged = true;
      appCookies.push(filtered);
    }
  }
  const outgoing = new Response(response.body, response);
  if (cookiesChanged) {
    outgoing.headers.delete("set-cookie");
    for (const cookie of appCookies) outgoing.headers.append("set-cookie", cookie);
  }
  if (cacheablePublic && buildFile && response.ok && !response.headers.get("Content-Type")?.startsWith("text/html")) {
    outgoing.headers.set("Cache-Control", buildFileCache);
  } else if (cacheablePublic) {
    const vary = new Map<string, string>();
    for (const token of (outgoing.headers.get("Vary") ?? "").split(",")) {
      const field = token.trim();
      if (field && !vary.has(field.toLowerCase())) vary.set(field.toLowerCase(), field);
    }
    if (!vary.has("*")) {
      for (const field of ["Cookie", "Authorization"]) {
        if (!vary.has(field.toLowerCase())) vary.set(field.toLowerCase(), field);
      }
      outgoing.headers.set("Vary", [...vary.values()].join(", "));
    }
  } else {
    const keepImmutableBlob =
      immutableBlobPath.test(pathname) &&
      (response.status === 200 || response.status === 206) &&
      response.headers.get("Cache-Control") === immutableBlobCache;
    if (!keepImmutableBlob) {
      outgoing.headers.set("Cache-Control", privateCache["Cache-Control"]);
    }
    outgoing.headers.set("Cross-Origin-Resource-Policy", "same-origin");
    outgoing.headers.set("Referrer-Policy", "no-referrer");
    outgoing.headers.append("Content-Security-Policy", "frame-ancestors 'self' https://cozycommons.dev");
    for (const header of ["CDN-Cache-Control", "Cloudflare-CDN-Cache-Control", "Surrogate-Control"]) {
      outgoing.headers.delete(header);
    }
    const corsHeaders: string[] = [];
    for (const header of outgoing.headers.keys()) {
      if (header.startsWith("access-control-")) corsHeaders.push(header);
    }
    for (const header of corsHeaders) outgoing.headers.delete(header);
  }
  return outgoing;
}

// Cloudflare adds its Web Analytics script to any page it may rewrite. Cozy sites only use their own analytics.
function keepOutsideScriptsOut(response: Response) {
  if (!response.headers.get("Content-Type")?.toLowerCase().startsWith("text/html")) return response;
  const page = new Response(response.body, response);
  const cache = page.headers.get("Cache-Control");
  page.headers.set("Cache-Control", cache ? `${cache}, no-transform` : "no-transform");
  return page;
}

async function serve(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/_admin" || url.pathname.startsWith("/_admin/")) {
    return new Response("Not Found", { status: 404, headers: privateCache });
  }
  const host = url.hostname.toLowerCase();
  const app = apps.get(host);
  if (!app || !host.endsWith(`.${env.APPS_DOMAIN}`)) {
    return new Response("Not Found", { status: 404 });
  }
  const secret = env.APPS_EDGE_AUTH_SECRET;
  if (!secret) return unavailable(request);
  if (hasAmbiguousCookieHeader(request)) return badRequest();

  try {
    const manager = new URL(env.APPS_MANAGER_URL);
    if (url.pathname.startsWith("/_commons/")) return await relay(request, url, manager, secret);

    const buildFile = app.visibility === "public" && isBuildFile(request, url.pathname);
    let decision = await authorize(buildFile ? withoutCookies(request) : request, url, manager, secret);
    if (buildFile && decision && decision.action !== "allow" && request.headers.has("cookie")) {
      decision = await authorize(request, url, manager, secret);
    }
    if (!decision) return unavailable(request);
    switch (decision.action) {
      case "redirect":
        if (!safeRedirect(decision.location, url, manager)) return unavailable(request);
        return new Response(null, {
          status: 302,
          headers: { ...privateCache, Location: decision.location },
        });
      case "deny":
        return new Response(decision.detail, { status: decision.status, headers: privateCache });
      case "allow": {
        const anonymous = decision.role === "public";
        if (anonymous !== (decision.user_id === null) || (anonymous && !decision.public_route)) return unavailable(request);
        const headers = outboundHeaders(request, (name) => !isPlatformCookie(name));
        headers.set("host", url.host);
        headers.set("X-Commons-App-Role", decision.role);
        if (decision.caller === "mcp") headers.set("X-Commons-App-Caller", "mcp");
        if (decision.user_id) headers.set("X-Commons-App-User", decision.user_id);
        if (decision.user_id && decision.test_account && decision.caller !== "mcp") {
          headers.set("X-Commons-App-Test-Account", "1");
        }
        const forwarded = new Request(request, { headers, redirect: "manual" });
        const service = env[app.binding];
        if (!service || typeof service === "string") return unavailable(request);
        const response = await service.fetch(forwarded);
        const cacheablePublic = decision.public_route && decision.user_id === null;
        return appResponse(response, host, cacheablePublic, buildFile, url.pathname);
      }
    }
  } catch {
    return unavailable(request, url.pathname.startsWith("/_commons/") ? relayRetryS : undefined);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return keepOutsideScriptsOut(await serve(request, env));
  },
};
