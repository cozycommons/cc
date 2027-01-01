import { createClient } from "@cozy/app/client";
import { mountWithCanvas } from "@cozy/canvas/mount";
import { createAgent, registerTools } from "@ui-sdk/react/agent";
import { Button } from "@ui-sdk/react/button";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type app from "../src/app.ts";
import "./style.css";

const api = createClient<typeof app>();

function Counter() {
  const [count, setCount] = useState<number>();
  const [error, setError] = useState("");

  async function update(increment: boolean) {
    setError("");
    try {
      const result = increment ? await api.increment({ amount: 1 }) : await api.readCount({});
      setCount(result.count);
    } catch {
      setError(increment ? "Couldn’t confirm the change. Reload the count." : "Couldn’t load the count.");
    }
  }

  useEffect(() => { void update(false); }, []);

  return (
    <main>
      <h1>__TITLE__</h1>
      <output aria-label="Count">{count?.toLocaleString() ?? "—"}</output>
      <Button disabled={count === undefined && !error} onClick={() => update(!error)}>
        {error ? "Reload count" : "Add one"}
      </Button>
      {error && <p role="alert">{error}</p>}
    </main>
  );
}

const root = document.getElementById("root");
void mountWithCanvas({
  root,
  loadCanvas: () => import("./canvas.ts"),
  renderApp: () => {
    if (root) createRoot(root).render(<Counter />);
    if ("modelContext" in document) {
      registerTools(createAgent(), { allow: (step) => !step.confirm || window.confirm(step.confirm) });
    }
  },
});
