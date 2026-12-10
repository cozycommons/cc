import VitalAppDO from "./vital-do";
import week from "./week.json";

export { VitalAppDO };

interface Env {
  ASSETS: Fetcher;
  VITAL: DurableObjectNamespace<InstanceType<typeof VitalAppDO>>;
}

const noStore = { "Cache-Control": "no-store" };

export function createVitalWorker() {
  return {
    async fetch(request, env) {
      const { pathname } = new URL(request.url);
      const { method } = request;
      const isVitalRoute = pathname === "/health" || pathname === "/api/vital/now" || pathname === "/api/vital/week";
      let response;
      if (isVitalRoute && method !== "GET" && method !== "HEAD") {
        response = Response.json({ detail: "Method not allowed." }, {
          status: 405,
          headers: { ...noStore, Allow: "GET, HEAD" },
        });
      } else if (pathname === "/health") {
        response = Response.json({ ok: true, app: "vital" }, { headers: noStore });
      } else if (pathname === "/api/vital/week") {
        response = Response.json(week, { headers: { "Cache-Control": "public, max-age=300" } });
      } else if (pathname === "/api/vital/now") {
        const vital = env.VITAL.get(env.VITAL.idFromName("singleton"));
        const live = await vital.fetch("https://vital.internal/now");
        response = new Response(live.body, live);
        response.headers.set("Cache-Control", noStore["Cache-Control"]);
      } else if (pathname.startsWith("/api/")) {
        response = Response.json({ detail: "Not found." }, { status: 404, headers: noStore });
      } else {
        return env.ASSETS.fetch(request);
      }
      if (method !== "HEAD") return response;
      await response.body?.cancel();
      return new Response(null, response);
    },
  } satisfies ExportedHandler<Env>;
}

export default createVitalWorker();
