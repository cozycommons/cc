import { mountWithCanvas } from "@cozy/canvas/mount";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

type PingState = { count: number; last_ping_at: string | null };

async function fetchPing(method: "GET" | "POST"): Promise<PingState> {
  const response = await fetch("/api/ping", { method });
  if (!response.ok) throw new Error("Ping request failed");

  const data: unknown = await response.json();
  if (typeof data === "object" && data !== null &&
      "count" in data && typeof data.count === "number" &&
      "last_ping_at" in data && (typeof data.last_ping_at === "string" || data.last_ping_at === null)) {
    return { count: data.count, last_ping_at: data.last_ping_at };
  }
  throw new Error("Invalid ping response");
}

function App() {
  const [state, setState] = useState<PingState>();
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");

  async function update(method: "GET" | "POST") {
    setPending(true);
    setError("");
    try {
      setState(await fetchPing(method));
    } catch {
      setError(method === "GET" ? "Couldn’t load the count." : "Couldn’t confirm the ping.");
    } finally {
      setPending(false);
    }
  }

  useEffect(() => { void update("GET"); }, []);

  return (
    <main>
      <h1>Ping</h1>
      <dl aria-live="polite">
        <dt>Total pings</dt>
        <dd className="count">{state?.count.toLocaleString() ?? "—"}</dd>
        <dt>Last ping</dt>
        <dd>{state?.last_ping_at
          ? <time dateTime={state.last_ping_at}>{new Date(state.last_ping_at).toLocaleString()}</time>
          : state ? "Never" : "—"}</dd>
      </dl>
      <button type="button" disabled={pending} onClick={() => void update(state ? "POST" : "GET")}>
        {state || !error ? "Ping" : "Retry"}
      </button>
      {error && <p role="alert">{error}</p>}
    </main>
  );
}

const root = document.getElementById("root");
void mountWithCanvas({
  root,
  loadCanvas: () => import("./canvas.ts"),
  renderApp: () => {
    if (root) createRoot(root).render(<App />);
  },
});
