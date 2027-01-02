import { useCallback, useEffect, useState } from "react";
import type { ObservedAthlete, SharingSettings } from "../src/app.ts";
import { Tiles } from "./Tiles.tsx";
import { api } from "./store.ts";

export function Observe({ sharing, onRefresh }: { sharing: SharingSettings; onRefresh: () => Promise<void> }) {
  const [name, setName] = useState(sharing.display_name || "Runner");
  const [visibility, setVisibility] = useState<SharingSettings["visibility"]>(sharing.visibility);
  const [shareSymptoms, setShareSymptoms] = useState(sharing.share_symptoms);
  const [athletes, setAthletes] = useState<ObservedAthlete[]>([]);
  const [msg, setMsg] = useState("");

  const loadFeed = useCallback(async () => {
    try {
      const res = await api.observeFeed({});
      setAthletes(res.athletes);
    } catch {
      setMsg("Could not load shared feed.");
    }
  }, []);

  useEffect(() => {
    void loadFeed();
  }, [loadFeed]);

  const saveSettings = async () => {
    setMsg("");
    try {
      await api.setSharing({
        display_name: name.trim() || "Runner",
        visibility,
        share_symptoms: shareSymptoms,
      });
      await onRefresh();
      await loadFeed();
      setMsg(visibility === "commons" ? "Now observable (read-only) by Commons friends." : "Set back to Private.");
    } catch {
      setMsg("Could not update sharing settings.");
    }
  };

  const cloneTemplate = async (ownerId: string, templateId: string) => {
    setMsg("");
    try {
      await api.copySharedTemplate({ owner_id: ownerId, template_id: templateId });
      await onRefresh();
      setMsg("Copied template into your Workout tab.");
    } catch {
      setMsg("Could not copy template.");
    }
  };

  return (
    <div className="panel">
      <section className="card left">
        <h2>Your sharing & observe mode</h2>
        <p className="sub">Runs parallel to Cozy Workout. Stay private, or share read-only so friends can observe your workouts and copy templates without touching your data.</p>
        <label className="field">Display name<input type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} /></label>
        <Tiles
          label="Who can observe your log?"
          value={visibility}
          onChange={setVisibility}
          items={[
            { key: "private", title: "Private", note: "only you" },
            { key: "commons", title: "Commons", note: "read-only" },
          ]}
        />
        {visibility === "commons" && (
          <label className="tick">
            <input type="checkbox" checked={shareSymptoms} onChange={(e) => setShareSymptoms(e.target.checked)} />
            Also share pain scores & session notes (off by default)
          </label>
        )}
        <button type="button" className="key gold" onClick={() => void saveSettings()}>Save sharing</button>
      </section>

      <section className="card left">
        <h2>Openly shared logs</h2>
        {!athletes.length && <p className="sub">No one has turned on Commons observe mode yet.</p>}
        {athletes.map((athlete) => (
          <div key={athlete.owner_id} className="observer-box">
            <div className="row-between">
              <strong>{athlete.display_name}</strong>
              <span className={`badge small mode-${athlete.mode}`}>{athlete.mode.toUpperCase()}</span>
            </div>
            <p className="sub">
              7d: {athlete.ledgers.sprint7dMeters}m sprints · {athlete.ledgers.barefoot7dMinutes}m zero-drop · {athlete.ledgers.climb7dSessions} climbs
            </p>
            {athlete.recent_activities.length > 0 && (
              <ol className="list">
                {athlete.recent_activities.slice(0, 4).map((a) => (
                  <li key={a.id}>
                    <span>{a.date.slice(5)} {a.title}</span>
                    <span>{a.distance_m ? `${(a.distance_m / 1000).toFixed(1)}k` : `${a.minutes}m`}</span>
                  </li>
                ))}
              </ol>
            )}
            {athlete.templates.length > 0 && (
              <div className="shared-templates">
                {athlete.templates.map((t) => (
                  <div key={t.id} className="row-between">
                    <span>{t.name} ({t.minutes}m)</span>
                    <button type="button" className="mini-key" onClick={() => void cloneTemplate(athlete.owner_id, t.id)}>Copy</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </section>
      {msg && <p className="sub" role="status">{msg}</p>}
    </div>
  );
}
