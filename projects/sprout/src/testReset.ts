import { json } from "./storage";

export const testResetPath = "/api/sprout/test/reset";

/** The edge drops this header from every caller and adds it only when the Apps manager says so. */
export function refuseTestReset(request: Request): Response | null {
  const confirmed = request.headers.get("X-Commons-App-Test-Account") === "1";
  if (!confirmed || request.headers.get("X-Commons-App-Caller") === "mcp") return json({ detail: "Test accounts only" }, 403);
  return request.method === "POST" ? null : json({ detail: "Method Not Allowed" }, 405);
}
