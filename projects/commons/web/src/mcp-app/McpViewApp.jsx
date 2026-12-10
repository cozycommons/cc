import React, { useEffect, useState } from 'react';
import { App } from '@modelcontextprotocol/ext-apps';
import CozyView from '../json-render/CozyView.jsx';
import { validateSpec } from '../json-render/validate.js';

const invalidView = <p role="alert">This result could not be displayed.</p>;

export default function McpViewApp() {
  const [view, setView] = useState({ status: 'waiting' });
  const [theme, setTheme] = useState();

  useEffect(() => {
    const app = new App({ name: 'Cozy Commons View', version: '1.0.0' }, {}, { autoResize: false });
    let active = true;
    let stopResize;
    const connectionFailed = () => {
      if (active) setView({ status: 'unavailable' });
    };
    const updateTheme = context => {
      if (active && (context?.theme === 'light' || context?.theme === 'dark')) setTheme(context.theme);
    };

    app.onerror = connectionFailed;
    app.onhostcontextchanged = updateTheme;
    app.ontoolresult = result => {
      if (!active) return;
      const structured = result?.structuredContent;
      const raw = structured && Object.hasOwn(structured, 'spec')
        ? structured.spec
        : result?.content?.find(block => block.type === 'text')?.text;
      const validated = result?.isError ? null : validateSpec(raw);
      setView(validated?.ok ? { status: 'ready', raw } : { status: 'invalid' });
    };

    app.connect().then(() => {
      if (!active) return;
      updateTheme(app.getHostContext());
      stopResize = app.setupSizeChangedNotifications();
    }).catch(connectionFailed);

    return () => {
      active = false;
      stopResize?.();
      app.ontoolresult = undefined;
      app.onhostcontextchanged = undefined;
      app.onerror = undefined;
      void app.close().catch(() => {});
    };
  }, []);

  return <main className="commons-theme mcp-view" data-theme={theme}>
    {view.status === 'waiting' && <p role="status">Waiting for the tool result…</p>}
    {view.status === 'unavailable' && <p role="alert">The view could not connect to its host.</p>}
    {view.status === 'invalid' && invalidView}
    {view.status === 'ready' && <CozyView raw={view.raw} fallback={invalidView} />}
  </main>;
}
