import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { computeFlowLayout, listProjects } from './index.js';
import { isTrustedCanvasOrigin } from './runtime.js';
import './canvas.css';

const VIEWPORTS = {
  mobile: { label: 'Mobile 390', width: 390, defaultHeight: 844 },
  desktop: { label: 'Desktop 1120', width: 1120, defaultHeight: 820 },
};

const COL_GAP = 96;
const ROW_GAP = 84;
const SWIMLANE_GAP = 140;
const SWIMLANE_PAD_TOP = 64;

function buildFrameUrl(screen, stateId, stateDef, frameId, baseUrl = '', { viewportHeight } = {}) {
  const base = screen.route || '/';
  const [pathname, existingQuery] = base.split('?');
  const params = new URLSearchParams(existingQuery || '');
  if (stateDef?.query) {
    for (const [k, v] of Object.entries(stateDef.query)) {
      params.set(k, String(v));
    }
  }
  const fixtureId = typeof stateDef?.fixture === 'string'
    ? stateDef.fixture
    : stateDef?.fixture?.id;
  if (fixtureId) params.set('__canvas_fixture', fixtureId);
  params.set('__canvas_frame', frameId);
  params.set('__canvas_screen', screen.id);
  params.set('__canvas_state', stateId);
  if (viewportHeight) params.set('__canvas_vh', String(viewportHeight));
  if (screen?.heightMode === 'viewport') params.set('__canvas_height_mode', 'viewport');
  return `${baseUrl}${pathname}?${params.toString()}`;
}

function resolveTargetOrigin(baseUrl) {
  if (baseUrl) {
    try {
      return new URL(baseUrl).origin;
    } catch {
      // fall through
    }
  }
  return typeof window !== 'undefined' ? window.location.origin : '*';
}

function loadLocal(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveLocal(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage errors
  }
}

export default function CanvasHost({ projects: propProjects }) {
  const projects = useMemo(() => propProjects || listProjects(), [propProjects]);
  const [projectId, setProjectId] = useState(projects[0]?.id || '');
  const [viewportKey, setViewportKey] = useState('mobile');
  const [heightMode, setHeightMode] = useState('full'); // 'full' | 'viewport'
  const [selectedFlowId, setSelectedFlowId] = useState(projects[0]?.flows?.[0]?.id || 'all');

  // Tool state: 'interact' (V, default — live screens), 'hand' (H), 'comment' (C)
  const [tool, setTool] = useState('interact');
  const [spaceHeld, setSpaceHeld] = useState(false);

  // Local DOM-anchored notes (persisted per project in localStorage)
  const [pins, setPins] = useState(() => loadLocal(`cozy-canvas:pins:${projects[0]?.id || ''}`, []));
  const [activePinId, setActivePinId] = useState(null);
  const [draftPin, setDraftPin] = useState(null);
  const [replyText, setReplyText] = useState('');
  const [showCommentsPanel, setShowCommentsPanel] = useState(false);
  const [showResolved, setShowResolved] = useState(false);

  const [frameHeights, setFrameHeights] = useState(() => new Map());
  const [frameRoutes, setFrameRoutes] = useState(() => new Map());
  const [frameResetKeys, setFrameResetKeys] = useState(() => new Map());
  const [pinRects, setPinRects] = useState(() => new Map()); // frameId -> Map(pinId -> { xPx, yPx, attached })
  const iframeRefs = useRef(new Map());
  const pendingPickRef = useRef(null);

  // Camera lives in a ref + direct DOM transform (via rAF) for 60fps panning without React re-renders
  const cameraRef = useRef({ x: 56, y: 56, scale: 0.72 });
  const [zoomPct, setZoomPct] = useState(72);
  const [isPanning, setIsPanning] = useState(false);
  const panStart = useRef(null);
  const viewportRef = useRef(null);
  const worldRef = useRef(null);
  const rafRef = useRef(null);
  const zoomLabelTimer = useRef(null);

  const activeTool = spaceHeld ? 'hand' : tool;

  const project = useMemo(
    () => projects.find((p) => p.id === projectId) || projects[0] || null,
    [projects, projectId],
  );

  const vp = VIEWPORTS[viewportKey];

  useEffect(() => {
    if (!project) return;
    setPins(loadLocal(`cozy-canvas:pins:${project.id}`, []));
    setActivePinId(null);
    setDraftPin(null);
  }, [project?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!project) return;
    saveLocal(`cozy-canvas:pins:${project.id}`, pins);
  }, [project, pins]);

  const applyCamera = useCallback((next, syncLabel = false) => {
    cameraRef.current = next;
    if (!rafRef.current) {
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        const c = cameraRef.current;
        if (worldRef.current) {
          worldRef.current.style.transform = `translate3d(${c.x}px, ${c.y}px, 0) scale(${c.scale})`;
        }
      });
    }
    if (syncLabel) {
      setZoomPct(Math.round(next.scale * 100));
    } else if (!zoomLabelTimer.current) {
      zoomLabelTimer.current = window.setTimeout(() => {
        zoomLabelTimer.current = null;
        setZoomPct(Math.round(cameraRef.current.scale * 100));
      }, 140);
    }
  }, []);

  const visibleFlows = useMemo(() => {
    if (!project) return [];
    if (selectedFlowId === 'all') return project.flows;
    return project.flows.filter((f) => f.id === selectedFlowId);
  }, [project, selectedFlowId]);

  const swimlanes = useMemo(() => {
    let cursorY = 0;
    return visibleFlows.map((flow) => {
      const layout = computeFlowLayout(flow, {
        frameWidth: vp.width,
        colGap: COL_GAP,
        rowGap: ROW_GAP,
      });

      const rowHeights = new Map();
      for (const node of layout.nodes) {
        const fid = `${flow.id}::${node.id}::${viewportKey}`;
        const effectiveMode = heightMode === 'viewport' || node.screen?.heightMode === 'viewport'
          ? 'viewport'
          : 'full';
        const h = node.screen?.status === 'planned'
          ? 340
          : effectiveMode === 'viewport'
            ? vp.defaultHeight
            : Math.max(vp.defaultHeight, frameHeights.get(fid) || vp.defaultHeight);
        rowHeights.set(node.row, Math.max(rowHeights.get(node.row) || 0, h + 44));
      }

      const rowOffsets = new Map();
      let ry = SWIMLANE_PAD_TOP;
      for (let r = 0; r < layout.rows; r += 1) {
        rowOffsets.set(r, ry);
        ry += (rowHeights.get(r) || vp.defaultHeight) + ROW_GAP;
      }

      const nodes = layout.nodes.map((node) => {
        const fid = `${flow.id}::${node.id}::${viewportKey}`;
        const effectiveMode = heightMode === 'viewport' || node.screen?.heightMode === 'viewport'
          ? 'viewport'
          : 'full';
        const height = node.screen?.status === 'planned'
          ? 340
          : effectiveMode === 'viewport'
            ? vp.defaultHeight
            : Math.max(vp.defaultHeight, frameHeights.get(fid) || vp.defaultHeight);
        return {
          ...node,
          frameId: fid,
          effectiveHeightMode: effectiveMode,
          x: node.col * (vp.width + COL_GAP),
          y: rowOffsets.get(node.row) || SWIMLANE_PAD_TOP,
          width: vp.width,
          height,
        };
      });

      const laneHeight = Math.max(ry, 420);
      const laneTop = cursorY;
      cursorY += laneHeight + SWIMLANE_GAP;

      return { flow, nodes, edges: layout.edges, top: laneTop, height: laneHeight };
    });
  }, [visibleFlows, vp, viewportKey, heightMode, frameHeights]);

  // Sync runtime config (heightMode, viewportHeight) and DOM-anchored pins to each mounted iframe
  const syncFrames = useCallback(() => {
    const targetOrigin = resolveTargetOrigin(project?.baseUrl);
    for (const lane of swimlanes) {
      for (const node of lane.nodes) {
        if (node.screen?.status === 'planned') continue;
        const iframe = iframeRefs.current.get(node.frameId);
        if (!iframe?.contentWindow) continue;
        iframe.contentWindow.postMessage(
          {
            type: 'cozy-canvas:config',
            frameId: node.frameId,
            heightMode: node.effectiveHeightMode,
            viewportHeight: vp.defaultHeight,
          },
          targetOrigin,
        );
        const matching = pins.filter(
          (p) => p.screenId === node.screen.id && p.stateId === node.state && p.flowId === lane.flow.id,
        );
        iframe.contentWindow.postMessage(
          { type: 'cozy-canvas:sync-pins', frameId: node.frameId, pins: matching },
          targetOrigin,
        );
      }
    }
  }, [swimlanes, pins, project?.baseUrl, vp.defaultHeight]);

  useEffect(() => {
    syncFrames();
  }, [syncFrames]);

  const fitToScreen = useCallback(() => {
    const el = viewportRef.current;
    if (!el || !swimlanes.length) {
      applyCamera({ x: 56, y: 56, scale: viewportKey === 'mobile' ? 0.72 : 0.45 }, true);
      return;
    }
    let maxX = 0;
    let maxY = 0;
    for (const lane of swimlanes) {
      for (const node of lane.nodes) {
        maxX = Math.max(maxX, node.x + node.width);
        maxY = Math.max(maxY, lane.top + node.y + node.height);
      }
    }
    const pad = 72;
    const vw = el.clientWidth || 1200;
    const vh = el.clientHeight || 800;
    const scale = Math.min(Math.max(Math.min((vw - pad * 2) / Math.max(maxX, 400), (vh - pad * 2) / Math.max(maxY, 400)), 0.25), 0.92);
    applyCamera({ x: pad, y: 40, scale }, true);
  }, [swimlanes, viewportKey, applyCamera]);

  const zoomTo100 = useCallback(() => {
    applyCamera({ ...cameraRef.current, scale: 1 }, true);
  }, [applyCamera]);

  const applyWheelDelta = useCallback((deltaX, deltaY, isZoom, clientX, clientY) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    const prev = cameraRef.current;
    if (isZoom) {
      const factor = Math.exp(-deltaY * 0.0025);
      const nextScale = Math.min(Math.max(prev.scale * factor, 0.25), 1.5);
      const mx = clientX - rect.left;
      const my = clientY - rect.top;
      const ratio = nextScale / prev.scale;
      applyCamera({
        scale: nextScale,
        x: mx - (mx - prev.x) * ratio,
        y: my - (my - prev.y) * ratio,
      });
    } else {
      applyCamera({
        ...prev,
        x: prev.x - deltaX,
        y: prev.y - deltaY,
      });
    }
  }, [applyCamera]);

  const handleShortcut = useCallback((code, key, shiftKey = false) => {
    if (code === 'Space') {
      setSpaceHeld(true);
    } else if (key === 'Escape') {
      setTool('interact');
      setDraftPin(null);
      setActivePinId(null);
    } else if (key === 'v' || key === 'V') {
      setTool('interact');
    } else if (key === 'h' || key === 'H') {
      setTool('hand');
    } else if (key === 'c' || key === 'C') {
      setTool((t) => (t === 'comment' ? 'interact' : 'comment'));
    } else if (shiftKey && (key === '1' || key === '!')) {
      fitToScreen();
    } else if (shiftKey && (key === '0' || key === ')')) {
      zoomTo100();
    }
  }, [fitToScreen, zoomTo100]);

  useEffect(() => {
    const onMessage = (event) => {
      if (!isTrustedCanvasOrigin(event.origin)) return;
      const data = event.data;
      if (!data?.type) return;
      if (data.type === 'cozy-canvas:resize' && typeof data.frameId === 'string') {
        const next = Math.min(Math.max(Math.ceil(data.height), 320), 2400);
        setFrameHeights((prev) => {
          if (Math.abs((prev.get(data.frameId) || 0) - next) < 8) return prev;
          const copy = new Map(prev);
          copy.set(data.frameId, next);
          return copy;
        });
      } else if (data.type === 'cozy-canvas:route' && typeof data.frameId === 'string' && typeof data.pathname === 'string') {
        setFrameRoutes((prev) => {
          if (prev.get(data.frameId) === data.pathname) return prev;
          const copy = new Map(prev);
          copy.set(data.frameId, data.pathname);
          return copy;
        });
        syncFrames();
      } else if (data.type === 'cozy-canvas:picked' && pendingPickRef.current?.requestId === data.requestId) {
        const base = pendingPickRef.current.draft;
        pendingPickRef.current = null;
        setDraftPin({ ...base, anchor: data.anchor });
      } else if (data.type === 'cozy-canvas:pin-rects' && typeof data.frameId === 'string' && Array.isArray(data.positions)) {
        const posMap = new Map();
        for (const item of data.positions) {
          if (item && typeof item.id === 'string') posMap.set(item.id, item);
        }
        setPinRects((prev) => {
          const copy = new Map(prev);
          copy.set(data.frameId, posMap);
          return copy;
        });
      } else if (data.type === 'cozy-canvas:wheel') {
        const iframe = iframeRefs.current.get(data.frameId);
        const iframeRect = iframe?.getBoundingClientRect();
        const scale = cameraRef.current.scale;
        const cx = iframeRect ? iframeRect.left + data.clientX * scale : window.innerWidth / 2;
        const cy = iframeRect ? iframeRect.top + data.clientY * scale : window.innerHeight / 2;
        applyWheelDelta(data.deltaX, data.deltaY, data.ctrlKey || data.metaKey, cx, cy);
      } else if (data.type === 'cozy-canvas:keydown') {
        handleShortcut(data.code, data.key, data.shiftKey);
      } else if (data.type === 'cozy-canvas:keyup' && data.code === 'Space') {
        setSpaceHeld(false);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [applyWheelDelta, handleShortcut, syncFrames]);

  useEffect(() => {
    const onKeyDown = (e) => {
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.code === 'Space') e.preventDefault();
      if (!e.metaKey && !e.ctrlKey) {
        handleShortcut(e.code, e.key, e.shiftKey);
      }
    };
    const onKeyUp = (e) => {
      if (e.code === 'Space') setSpaceHeld(false);
    };
    const onBlur = () => setSpaceHeld(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [handleShortcut]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      applyWheelDelta(e.deltaX, e.deltaY, e.ctrlKey || e.metaKey, e.clientX, e.clientY);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [applyWheelDelta]);

  const handlePointerDown = (e) => {
    if (e.target.closest('.cc-pin, .cc-pin-popover, .cc-toolbar, .cc-dock, .cc-comments-panel, .cc-mini-btn')) return;
    if (activeTool === 'comment') return;
    const onHeader = Boolean(e.target.closest('.cc-artboard-header'));
    const onIframe = Boolean(e.target.closest('.cc-artboard-body'));
    if (e.button === 1 || activeTool === 'hand' || onHeader || !onIframe) {
      setIsPanning(true);
      const c = cameraRef.current;
      panStart.current = { x: e.clientX, y: e.clientY, camX: c.x, camY: c.y };
    }
  };

  const handlePointerMove = (e) => {
    if (!isPanning || !panStart.current) return;
    applyCamera({
      ...cameraRef.current,
      x: panStart.current.camX + (e.clientX - panStart.current.x),
      y: panStart.current.camY + (e.clientY - panStart.current.y),
    });
  };

  const handlePointerUp = () => {
    setIsPanning(false);
    panStart.current = null;
  };

  const handleArtboardClickForPin = (e, lane, node, stateDef) => {
    if (activeTool !== 'comment') return;
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const scale = cameraRef.current.scale || 1;
    const xPct = ((e.clientX - rect.left) / rect.width) * 100;
    const yPct = ((e.clientY - rect.top) / rect.height) * 100;
    const localX = (e.clientX - rect.left) / scale;
    const localY = (e.clientY - rect.top) / scale;
    const fixtureId = typeof stateDef?.fixture === 'string' ? stateDef.fixture : stateDef?.fixture?.id;

    const draft = {
      id: `pin-${Date.now()}`,
      projectId: project.id,
      frameId: node.frameId,
      flowId: lane.flow.id,
      flowTitle: lane.flow.title,
      screenId: node.screen.id,
      screenTitle: node.screen.title,
      stateId: node.state,
      route: node.screen.route,
      fixtureId,
      viewport: viewportKey,
      xPct,
      yPct,
      anchor: { selector: '', tag: '', text: '', component: null, offsetPct: { x: 50, y: 50 }, fallbackPct: { x: xPct, y: yPct } },
      note: '',
      replies: [],
      resolved: false,
      createdAt: Date.now(),
    };

    setActivePinId(null);
    const iframe = iframeRefs.current.get(node.frameId);
    if (iframe?.contentWindow && node.screen?.status !== 'planned') {
      const requestId = `pick-${Date.now()}`;
      pendingPickRef.current = { requestId, draft };
      iframe.contentWindow.postMessage(
        { type: 'cozy-canvas:pick', frameId: node.frameId, requestId, x: localX, y: localY },
        resolveTargetOrigin(project?.baseUrl),
      );
      window.setTimeout(() => {
        if (pendingPickRef.current?.requestId === requestId) {
          pendingPickRef.current = null;
          setDraftPin(draft);
        }
      }, 200);
    } else {
      setDraftPin(draft);
    }
  };

  const saveDraftPin = (e) => {
    e.preventDefault();
    if (!draftPin?.note.trim()) return;
    const saved = { ...draftPin, note: draftPin.note.trim() };
    setPins((prev) => [...prev, saved]);
    setDraftPin(null);
    setActivePinId(saved.id);
    setTool('interact');
  };

  const addReply = (pinId) => {
    if (!replyText.trim()) return;
    setPins((prev) => prev.map((p) => (
      p.id === pinId ? { ...p, replies: [...(p.replies || []), replyText.trim()] } : p
    )));
    setReplyText('');
  };

  const toggleResolvePin = (pinId) => {
    setPins((prev) => prev.map((p) => (p.id === pinId ? { ...p, resolved: !p.resolved } : p)));
    if (activePinId === pinId) setActivePinId(null);
  };

  const deletePin = (pinId) => {
    setPins((prev) => prev.filter((p) => p.id !== pinId));
    if (activePinId === pinId) setActivePinId(null);
  };

  const focusPin = (pin) => {
    if (selectedFlowId !== 'all' && selectedFlowId !== pin.flowId) {
      setSelectedFlowId(pin.flowId);
    }
    setActivePinId(pin.id);
    const lane = swimlanes.find((l) => l.flow.id === pin.flowId);
    const node = lane?.nodes.find((n) => n.frameId === pin.frameId || (n.screen.id === pin.screenId && n.state === pin.stateId));
    const el = viewportRef.current;
    if (lane && node && el) {
      const targetScale = Math.max(cameraRef.current.scale, 0.8);
      const liveRect = pinRects.get(node.frameId)?.get(pin.id);
      const px = liveRect?.attached ? liveRect.xPx : (node.width * pin.xPct) / 100;
      const py = liveRect?.attached ? liveRect.yPx : (node.height * pin.yPct) / 100;
      const targetX = node.x + px;
      const targetY = lane.top + node.y + py;
      applyCamera({
        scale: targetScale,
        x: el.clientWidth / 2 - targetX * targetScale,
        y: el.clientHeight / 2 - targetY * targetScale,
      }, true);
    }
  };

  const openPins = pins.filter((p) => !p.resolved);
  const visibleSidebarPins = showResolved ? pins : openPins;

  const resetFrame = (frameId) => {
    setFrameResetKeys((prev) => {
      const next = new Map(prev);
      next.set(frameId, (next.get(frameId) || 0) + 1);
      return next;
    });
    setFrameRoutes((prev) => {
      const next = new Map(prev);
      next.delete(frameId);
      return next;
    });
    setFrameHeights((prev) => {
      if (!prev.has(frameId)) return prev;
      const next = new Map(prev);
      next.delete(frameId);
      return next;
    });
  };

  const driftedFrameIds = useMemo(() => {
    const drifted = [];
    for (const lane of swimlanes) {
      for (const node of lane.nodes) {
        if (node.screen?.status === 'planned') continue;
        const intended = (node.screen.route || '/').split('?')[0];
        const actual = frameRoutes.get(node.frameId);
        if (actual && actual !== intended) drifted.push(node.frameId);
      }
    }
    return drifted;
  }, [swimlanes, frameRoutes]);

  const resetAllDrifted = () => {
    setFrameResetKeys((prev) => {
      const next = new Map(prev);
      for (const fid of driftedFrameIds) next.set(fid, (next.get(fid) || 0) + 1);
      return next;
    });
    setFrameRoutes((prev) => {
      const next = new Map(prev);
      for (const fid of driftedFrameIds) next.delete(fid);
      return next;
    });
    setFrameHeights((prev) => {
      const next = new Map(prev);
      for (const fid of driftedFrameIds) next.delete(fid);
      return next;
    });
  };

  if (!project) {
    return <div className="cc-canvas-empty">No canvas projects registered.</div>;
  }

  return (
    <div className={`cc-canvas-shell tool-${activeTool}${isPanning ? ' is-panning' : ''}`}>
      <header className="cc-toolbar">
        <div className="cc-toolbar-group">
          <span className="cc-brand">Cozy Canvas</span>
          <select
            className="cc-select"
            aria-label="Project"
            value={project.id}
            onChange={(e) => { setProjectId(e.target.value); setSelectedFlowId('all'); }}
          >
            {projects.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
          </select>
          <div className="cc-pills">
            <button
              type="button"
              className={`cc-pill${selectedFlowId === 'all' ? ' is-active' : ''}`}
              onClick={() => { setSelectedFlowId('all'); applyCamera({ x: 56, y: 40, scale: 0.52 }, true); }}
            >
              All flows ({project.flows.length})
            </button>
            {project.flows.map((f) => (
              <button
                key={f.id}
                type="button"
                className={`cc-pill${selectedFlowId === f.id ? ' is-active' : ''}`}
                onClick={() => { setSelectedFlowId(f.id); applyCamera({ x: 56, y: 48, scale: viewportKey === 'mobile' ? 0.72 : 0.45 }, true); }}
              >
                {f.title} ({f.steps.length})
              </button>
            ))}
          </div>
        </div>

        <div className="cc-toolbar-group">
          <div className="cc-segmented">
            {Object.entries(VIEWPORTS).map(([key, cfg]) => (
              <button
                key={key}
                type="button"
                className={viewportKey === key ? 'is-active' : ''}
                onClick={() => setViewportKey(key)}
              >
                {cfg.label}
              </button>
            ))}
          </div>
          <div className="cc-segmented">
            <button type="button" className={heightMode === 'full' ? 'is-active' : ''} onClick={() => setHeightMode('full')}>
              Full height
            </button>
            <button type="button" className={heightMode === 'viewport' ? 'is-active' : ''} onClick={() => setHeightMode('viewport')}>
              Viewport
            </button>
          </div>
          {driftedFrameIds.length > 0 && (
            <button
              type="button"
              className="cc-btn cc-drift-btn"
              onClick={resetAllDrifted}
              title="Restore navigated frames back to their intended screen"
            >
              ↺ Reset navigated ({driftedFrameIds.length})
            </button>
          )}
          <button
            type="button"
            className={`cc-btn${showCommentsPanel ? ' is-accent' : ''}`}
            onClick={() => setShowCommentsPanel((v) => !v)}
          >
            Notes ({openPins.length})
          </button>
          <div className="cc-zoom-controls">
            <button type="button" className="cc-btn" title="Zoom out" onClick={() => applyCamera({ ...cameraRef.current, scale: Math.max(0.25, cameraRef.current.scale - 0.12) }, true)}>−</button>
            <button type="button" className="cc-btn" title="Fit to screen (Shift+1)" onClick={fitToScreen}>{zoomPct}%</button>
            <button type="button" className="cc-btn" title="Zoom in" onClick={() => applyCamera({ ...cameraRef.current, scale: Math.min(1.5, cameraRef.current.scale + 0.12) }, true)}>+</button>
          </div>
        </div>
      </header>

      <main
        ref={viewportRef}
        className={`cc-viewport tool-${activeTool}${isPanning ? ' is-panning' : ''}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerUp}
      >
        <div
          ref={worldRef}
          className="cc-world"
          style={{ transform: `translate3d(${cameraRef.current.x}px, ${cameraRef.current.y}px, 0) scale(${cameraRef.current.scale})` }}
        >
          {swimlanes.map((lane) => {
            const nodeMap = new Map(lane.nodes.map((n) => [n.id, n]));
            return (
              <section
                key={lane.flow.id}
                className="cc-swimlane"
                style={{ top: lane.top, height: lane.height }}
              >
                <div className="cc-swimlane-header">
                  <h2>{lane.flow.title}</h2>
                  {lane.flow.description && <p>{lane.flow.description}</p>}
                </div>

                <svg className="cc-edges" width="6000" height={lane.height + 200}>
                  <defs>
                    <marker id={`arrow-${lane.flow.id}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                      <path d="M 0 1 L 10 5 L 0 9 z" fill="#7c7369" />
                    </marker>
                  </defs>
                  {lane.edges.map((edge, idx) => {
                    const from = nodeMap.get(edge.from);
                    const to = nodeMap.get(edge.to);
                    if (!from || !to) return null;
                    const isBranch = edge.kind === 'branch';
                    const x1 = isBranch ? from.x + from.width / 2 : from.x + from.width;
                    const y1 = isBranch ? from.y + from.height + 36 : from.y + 180;
                    const x2 = isBranch ? to.x + to.width / 2 : to.x - 6;
                    const y2 = isBranch ? to.y - 8 : to.y + 180;
                    const midX = (x1 + x2) / 2;
                    const midY = (y1 + y2) / 2;
                    const d = isBranch
                      ? `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`
                      : `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
                    return (
                      <g key={`${edge.from}-${edge.to}-${idx}`}>
                        <path
                          d={d}
                          fill="none"
                          stroke="#7c7369"
                          strokeWidth="2"
                          strokeDasharray={isBranch ? '6 5' : undefined}
                          markerEnd={`url(#arrow-${lane.flow.id})`}
                        />
                        {edge.label && (
                          <text x={midX} y={midY - 8} textAnchor="middle" className="cc-edge-label">
                            {edge.label}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </svg>

                {lane.nodes.map((node) => {
                  const screen = node.screen;
                  const stateDef = screen?.states?.[node.state] || {};
                  const isPlanned = screen?.status === 'planned';
                  const frameUrl = isPlanned
                    ? null
                    : buildFrameUrl(screen, node.state, stateDef, node.frameId, project.baseUrl, {
                      viewportHeight: vp.defaultHeight,
                    });
                  const intendedPath = (screen.route || '/').split('?')[0];
                  const actualPath = frameRoutes.get(node.frameId);
                  const isDrifted = Boolean(!isPlanned && actualPath && actualPath !== intendedPath);
                  const resetKey = frameResetKeys.get(node.frameId) || 0;
                  const framePins = pins.filter(
                    (p) => (!p.resolved || showResolved) && p.screenId === screen.id && p.stateId === node.state && p.flowId === lane.flow.id,
                  );

                  return (
                    <article
                      key={node.frameId}
                      className={`cc-artboard${isPlanned ? ' is-planned' : ''}${isDrifted ? ' is-drifted' : ''}`}
                      style={{ left: node.x, top: node.y, width: node.width }}
                    >
                      <div className="cc-artboard-header" title={`${screen.route} — drag header to pan`}>
                        <div className="cc-artboard-title">
                          <strong>{screen.title}</strong>
                          <span className="cc-state-badge">{node.state}</span>
                          {stateDef?.play && <span className="cc-meta-badge">play</span>}
                          {isDrifted && <span className="cc-drift-badge" title={`Navigated to ${actualPath}`}>→ {actualPath}</span>}
                        </div>
                        <div className="cc-artboard-actions">
                          {!isPlanned && (
                            <>
                              <button
                                type="button"
                                className={`cc-mini-btn${isDrifted ? ' is-drift' : ''}`}
                                onClick={() => resetFrame(node.frameId)}
                                title={`Reset to ${screen.route}`}
                              >
                                ↺{isDrifted ? ' Reset' : ''}
                              </button>
                              <a className="cc-mini-btn" href={frameUrl} target="_blank" rel="noreferrer" title="Open standalone tab">
                                ↗
                              </a>
                            </>
                          )}
                        </div>
                      </div>

                      {isPlanned ? (
                        <div
                          className="cc-planned-card"
                          style={{ height: node.height }}
                          onClick={(e) => handleArtboardClickForPin(e, lane, node, stateDef)}
                        >
                          <span className="cc-planned-tag">PLANNED SCREEN</span>
                          <h3>{screen.title}</h3>
                          <p>{screen.spec}</p>
                          <code>{screen.route}</code>
                        </div>
                      ) : (
                        <div
                          className="cc-artboard-body"
                          style={{ width: node.width, height: node.height }}
                          onClick={(e) => handleArtboardClickForPin(e, lane, node, stateDef)}
                        >
                          <iframe
                            key={resetKey}
                            ref={(el) => {
                              if (el) iframeRefs.current.set(node.frameId, el);
                              else iframeRefs.current.delete(node.frameId);
                            }}
                            onLoad={syncFrames}
                            title={`${screen.title} (${node.state})`}
                            src={frameUrl}
                            className="cc-iframe"
                            style={{ width: node.width, height: node.height }}
                          />

                          {(activeTool === 'comment' || activeTool === 'hand' || isPanning) && (
                            <div className="cc-artboard-overlay" />
                          )}

                          {framePins.map((pin) => {
                            const globalIndex = pins.findIndex((x) => x.id === pin.id) + 1;
                            const isOpen = activePinId === pin.id;
                            const livePos = pinRects.get(node.frameId)?.get(pin.id);
                            const hasSelector = Boolean(pin.anchor?.selector);
                            const isDetached = hasSelector && livePos && livePos.attached === false;
                            const posStyle = livePos?.attached
                              ? { left: `${livePos.xPx}px`, top: `${livePos.yPx}px` }
                              : { left: `${pin.xPct}%`, top: `${pin.yPct}%` };

                            return (
                              <div
                                key={pin.id}
                                className={`cc-pin${pin.resolved ? ' is-resolved' : ''}${isOpen ? ' is-open' : ''}${isDetached ? ' is-detached' : ''}`}
                                style={posStyle}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setActivePinId(isOpen ? null : pin.id);
                                  setReplyText('');
                                }}
                              >
                                <span className="cc-pin-dot">{pin.resolved ? '✓' : globalIndex}</span>
                                {isOpen && (
                                  <div className="cc-pin-card" onClick={(e) => e.stopPropagation()}>
                                    <div className="cc-pin-card-head">
                                      <span>#{globalIndex} · {pin.screenTitle} ({pin.stateId})</span>
                                      <div className="cc-pin-card-head-actions">
                                        <button type="button" className="cc-icon-btn" title={pin.resolved ? 'Reopen' : 'Resolve'} onClick={() => toggleResolvePin(pin.id)}>
                                          {pin.resolved ? '↺' : '✓'}
                                        </button>
                                        <button type="button" className="cc-icon-btn" title="Delete" onClick={() => deletePin(pin.id)}>
                                          ×
                                        </button>
                                      </div>
                                    </div>
                                    {pin.anchor?.selector && (
                                      <div className="cc-anchor-chip">
                                        {pin.anchor.component && <span className="cc-anchor-comp">&lt;{pin.anchor.component}&gt;</span>}
                                        {pin.anchor.text && <span className="cc-anchor-text">“{pin.anchor.text}”</span>}
                                        {isDetached && <span className="cc-anchor-detached">Target changed</span>}
                                      </div>
                                    )}
                                    <p className="cc-pin-note">{pin.note}</p>
                                    {(pin.replies || []).map((r, ri) => (
                                      <p key={ri} className="cc-pin-reply">{r}</p>
                                    ))}
                                    <form
                                      className="cc-pin-reply-form"
                                      onSubmit={(e) => { e.preventDefault(); addReply(pin.id); }}
                                    >
                                      <input
                                        placeholder="Reply…"
                                        value={replyText}
                                        onChange={(e) => setReplyText(e.target.value)}
                                      />
                                    </form>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </article>
                  );
                })}
              </section>
            );
          })}
        </div>

        {/* Draft note composer */}
        {draftPin && (
          <form className="cc-pin-popover" onSubmit={saveDraftPin}>
            <div className="cc-pin-popover-title">
              Note on <strong>{draftPin.screenTitle}</strong> <span className="cc-state-badge">{draftPin.stateId}</span>
            </div>
            {draftPin.anchor?.selector && (
              <div className="cc-anchor-preview">
                <span className="cc-anchor-label">Anchored to</span>
                {draftPin.anchor.component && <code>&lt;{draftPin.anchor.component}&gt;</code>}
                {draftPin.anchor.text && <span className="cc-anchor-text">“{draftPin.anchor.text}”</span>}
                <code className="cc-anchor-sel">{draftPin.anchor.selector}</code>
              </div>
            )}
            <textarea
              autoFocus
              rows={3}
              placeholder="Write a note on this element…"
              value={draftPin.note}
              onChange={(e) => setDraftPin({ ...draftPin, note: e.target.value })}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') saveDraftPin(e);
              }}
            />
            <div className="cc-pin-popover-actions">
              <span className="cc-hint">⌘↵ to post</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" className="cc-btn" onClick={() => setDraftPin(null)}>Cancel</button>
                <button type="submit" className="cc-btn is-accent">Post</button>
              </div>
            </div>
          </form>
        )}

        {/* Collapsible Notes Sidebar */}
        {showCommentsPanel && (
          <aside className="cc-comments-panel">
            <div className="cc-comments-head">
              <strong>Notes ({openPins.length})</strong>
              <label className="cc-checkbox">
                <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} />
                Resolved
              </label>
            </div>

            <div className="cc-comments-list">
              {visibleSidebarPins.length === 0 ? (
                <p className="cc-comments-empty">Press <code>C</code> or click Note in the dock to pin a note to any DOM element.</p>
              ) : (
                visibleSidebarPins.map((pin) => {
                  const idx = pins.findIndex((x) => x.id === pin.id) + 1;
                  return (
                    <div
                      key={pin.id}
                      className={`cc-comment-item${activePinId === pin.id ? ' is-active' : ''}${pin.resolved ? ' is-resolved' : ''}`}
                      onClick={() => focusPin(pin)}
                    >
                      <div className="cc-comment-item-meta">
                        <span className="cc-comment-num">#{idx}</span>
                        <span>{pin.screenTitle} · {pin.stateId}</span>
                      </div>
                      {pin.anchor?.component && (
                        <div className="cc-comment-item-anchor">
                          &lt;{pin.anchor.component}&gt; {pin.anchor.text ? `· “${pin.anchor.text}”` : ''}
                        </div>
                      )}
                      <p>{pin.note}</p>
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}

        {/* Figma-style Bottom Floating Tool Dock */}
        <nav className="cc-dock" aria-label="Canvas tools">
          <button
            type="button"
            className={`cc-dock-btn${activeTool === 'interact' ? ' is-active' : ''}`}
            onClick={() => setTool('interact')}
            title="Interact directly with live screens (V)"
          >
            <span>Interact</span>
            <kbd>V</kbd>
          </button>
          <button
            type="button"
            className={`cc-dock-btn${activeTool === 'hand' ? ' is-active' : ''}`}
            onClick={() => setTool('hand')}
            title="Pan canvas (H or hold Space)"
          >
            <span>Hand</span>
            <kbd>H</kbd>
          </button>
          <button
            type="button"
            className={`cc-dock-btn${activeTool === 'comment' ? ' is-active' : ''}`}
            onClick={() => setTool((t) => (t === 'comment' ? 'interact' : 'comment'))}
            title="Pin a note to any element (C)"
          >
            <span>Note</span>
            <kbd>C</kbd>
          </button>
          <span className="cc-dock-divider" />
          <button type="button" className="cc-dock-btn" onClick={fitToScreen} title="Fit flow to screen (Shift+1)">
            <span>Fit</span>
          </button>
          <button type="button" className="cc-dock-btn" onClick={zoomTo100} title="Zoom to 100% (Shift+0)">
            <span>100%</span>
          </button>
        </nav>
      </main>
    </div>
  );
}
