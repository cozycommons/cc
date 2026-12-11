import { publicRoutes, singleton } from "@cozy/app/http";
import VitalAppDO from "./vital-do";
import week from "./week.json";

export { VitalAppDO };

interface Env {
  ASSETS: Fetcher;
  VITAL: DurableObjectNamespace<InstanceType<typeof VitalAppDO>>;
}

const noStore = { "Cache-Control": "no-store" };

export function createVitalWorker() {
  return publicRoutes<Env>({
    "/health": { GET: () => Response.json({ ok: true, app: "vital" }, { headers: noStore }) },
    "/api/vital/week": {
      GET: () => Response.json(week, { headers: { "Cache-Control": "public, max-age=300" } }),
    },
    "/api/vital/now": {
      async GET(_, env) {
        const live = await singleton(env.VITAL).fetch("https://vital.internal/now");
        const response = new Response(live.body, live);
        response.headers.set("Cache-Control", noStore["Cache-Control"]);
        return response;
      },
    },
  }, { head: true, rejectUnknownApi: true });
}

export default createVitalWorker();
