import React, { useState } from 'react';
import { clearUsage, readUsage, summarizeUsage, usageText } from './usage.js';

export default function UsagePanel() {
  const [events, setEvents] = useState([]);
  const [copied, setCopied] = useState(false);
  const rows = summarizeUsage(events);

  async function copy() {
    try {
      await navigator.clipboard.writeText(usageText(readUsage()));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <details
      className="coach-usage"
      data-usage-skip
      onToggle={(e) => {
        if (e.currentTarget.open) setEvents(readUsage());
      }}
    >
      <summary>Usage on this device</summary>
      <p className="coach-meta">
        Clicks on this page from the last 30 days. They stay in this browser and are never sent anywhere. Copy them to share.
      </p>
      <div className="coach-usage-actions">
        <button type="button" className="coach-btn coach-btn-sm" onClick={copy}>
          {copied ? 'Copied' : 'Copy summary'}
        </button>
        <button
          type="button"
          className="coach-btn coach-btn-sm"
          onClick={() => {
            clearUsage();
            setEvents([]);
          }}
        >
          Clear
        </button>
      </div>
      {rows.length ? (
        <table className="coach-usage-table">
          <thead>
            <tr>
              <th>Clicks</th>
              <th>Where</th>
              <th>What</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 40).map((r) => (
              <tr key={`${r.where}|${r.label}`}>
                <td>{r.count}</td>
                <td>{r.where}</td>
                <td>{r.label}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="coach-meta">Nothing recorded yet.</p>
      )}
    </details>
  );
}
