import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

interface Issue { id: string; severity: string; status: string; title: string }

async function loadIssues(): Promise<Issue[]> {
  const response = await fetch("/api/perf/inbox");
  if (!response.ok) throw new Error("The issues could not be loaded.");
  const { issues }: { issues: Issue[] } = await response.json();
  return issues;
}

function App() {
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { loadIssues().then(setIssues, (cause: Error) => setError(cause.message)); }, []);
  return (
    <main>
      <h1>Perf</h1>
      {error && <p role="alert">{error}</p>}
      {!issues && !error && <p role="status">Loading…</p>}
      {issues?.length === 0 && <p>Nothing needs attention.</p>}
      <ul>
        {issues?.map(({ id, severity, status, title }) => (
          <li key={id}><b>{id}</b> <span>{severity}</span> <span>{status}</span> {title}</li>
        ))}
      </ul>
    </main>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
