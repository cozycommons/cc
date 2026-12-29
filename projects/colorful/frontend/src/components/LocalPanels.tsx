import React, { useEffect, useState } from 'react';
import { HardDrive, RefreshCw, UploadCloud } from 'lucide-react';
import { exportGrkitRecipesTxt } from '../../../src/core/exporters.ts';
import { fingerprintRecipe, type RecipeV1 } from '../../../src/core/recipeV1.ts';
import type { ColorfulBridge, LocalCameraStatus, LocalCullSummary } from '../bridgeTypes.ts';
import { WebBlePanel } from './WebBlePanel.tsx';

interface LocalPanelProps {
  readonly bridge: ColorfulBridge;
  readonly recipe: RecipeV1;
  readonly onNotify: (message: string) => void;
}

export function LocalCullPanel({ bridge }: LocalPanelProps) {
  const [summary, setSummary] = useState<LocalCullSummary | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    if (!bridge.listCullSessions) return;
    setLoading(true);
    try {
      setSummary(await bridge.listCullSessions());
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, [bridge]);

  return (
    <section aria-label="Local cull bridge">
      <div className="cf-page-head">
        <h1 className="cf-page-title">Cull</h1>
        <button type="button" className="cf-btn cf-btn-sm" onClick={() => void refresh()}>
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </button>
      </div>

      <article className="cf-card">
        <div className="cf-card-head">
          <h2 className="cf-card-name">Loopback Cull Bridge</h2>
          <span className={`cf-badge ${summary?.connected ? 'cf-badge-success' : 'cf-badge-warning'}`}>
            {loading ? 'Checking' : summary?.connected ? 'Connected' : 'Standby'}
          </span>
        </div>
        {summary?.detail && <p style={{ marginTop: 10 }}>{summary.detail}</p>}
        {summary && summary.sessions.length > 0 && (
          <table className="cf-menu-table" style={{ marginTop: 12 }}>
            <tbody>
              {summary.sessions.map((session) => (
                <tr key={session.id}>
                  <td>{session.label}</td>
                  <td>
                    {session.picksCount} / {session.photoCount} picks
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </article>
    </section>
  );
}

export function LocalCameraPanel({ bridge, recipe, onNotify }: LocalPanelProps) {
  const [status, setStatus] = useState<LocalCameraStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [pushing, setPushing] = useState(false);

  const refresh = async () => {
    if (!bridge.getCameraStatus) return;
    setLoading(true);
    try {
      setStatus(await bridge.getCameraStatus());
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, [bridge]);

  const targetName = status?.targetLabel ?? 'Local Camera Bridge';
  const cameraBase = bridge.localCapabilities?.cameraBaseUrl?.replace(/\/$/, '') ?? '';
  const targetEndpoint = cameraBase ? `${cameraBase}/push` : 'local bridge';
  const pushConfirmText = `Send RECIPES.TXT for "${recipe.name}" (${recipe.look.effect}) to ${targetName} (${targetEndpoint})?`;

  const handlePush = async () => {
    if (!bridge.pushRecipeToCamera) return;
    if (!window.confirm(pushConfirmText)) {
      onNotify('Bridge push cancelled.');
      return;
    }
    setPushing(true);
    try {
      const grkit = exportGrkitRecipesTxt([recipe]);
      const result = await bridge.pushRecipeToCamera(recipe, grkit.content);
      onNotify(result.message);
    } finally {
      setPushing(false);
    }
  };

  return (
    <section aria-label="Local camera bridge">
      <div className="cf-page-head">
        <h1 className="cf-page-title">Camera</h1>
        <button type="button" className="cf-btn cf-btn-sm" onClick={() => void refresh()}>
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </button>
      </div>

      <article className="cf-card">
        <div className="cf-card-head">
          <h2 className="cf-card-name">
            <HardDrive size={16} aria-hidden="true" style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
            {targetName}
          </h2>
          <span className={`cf-badge ${status?.connected ? 'cf-badge-success' : 'cf-badge-warning'}`}>
            {loading ? 'Checking' : status?.connected ? 'Ready' : 'Standby'}
          </span>
        </div>

        {status?.detail && <p style={{ marginTop: 10 }}>{status.detail}</p>}

        <table className="cf-menu-table" style={{ marginTop: 12 }}>
          <tbody>
            <tr>
              <td>Active recipe</td>
              <td>{recipe.name}</td>
            </tr>
            <tr>
              <td>Fingerprint</td>
              <td>{fingerprintRecipe(recipe)}</td>
            </tr>
            <tr>
              <td>Bridge endpoint</td>
              <td>{status?.endpoint ?? bridge.localCapabilities?.cameraBaseUrl ?? 'Unavailable'}</td>
            </tr>
          </tbody>
        </table>

        <div className="cf-editor-actions" style={{ marginTop: 14 }}>
          <button
            type="button"
            className="cf-btn cf-btn-primary"
            disabled={pushing}
            data-agent-confirm={pushConfirmText}
            onClick={() => void handlePush()}
          >
            <UploadCloud size={14} aria-hidden="true" />
            {pushing ? 'Sending...' : 'Push RECIPES.TXT to bridge'}
          </button>
        </div>
      </article>

      <div style={{ marginTop: 16 }}>
        <WebBlePanel recipe={recipe} onNotify={onNotify} />
      </div>
    </section>
  );
}
