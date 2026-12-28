// @cozy/canvas — Minimal code-derived screen canvas SDK.
// Three primitives: defineFixture, defineScreen, defineFlow (+ defineProject).

const registry = {
  fixtures: new Map(),
  screens: new Map(),
  flows: new Map(),
  projects: new Map(),
};

/**
 * Create a JSON Response with status/headers (MSW-compatible shape).
 */
export function json(body, init = {}) {
  const headers = new Headers(init.headers || {});
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    headers,
  });
}

function compilePattern(pattern) {
  // Supports exact paths, wildcard prefixes ('*/dice/games'), and :param segments.
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/:([a-zA-Z0-9_]+)/g, '(?<$1>[^/?#]+)');
  return new RegExp(`^${escaped}$`);
}

function makeHandler(method, pattern, resolver) {
  const regex = compilePattern(pattern);
  const hasOrigin = /^https?:\/\//i.test(pattern) || pattern.startsWith('*');
  return {
    method: method.toUpperCase(),
    pattern,
    match(reqMethod, urlObj) {
      if (reqMethod.toUpperCase() !== method.toUpperCase()) return null;
      const target = hasOrigin
        ? `${urlObj.origin}${urlObj.pathname}`
        : urlObj.pathname;
      const m = regex.exec(target);
      return m ? (m.groups || {}) : null;
    },
    resolver,
  };
}

export const http = {
  get: (pattern, resolver) => makeHandler('GET', pattern, resolver),
  post: (pattern, resolver) => makeHandler('POST', pattern, resolver),
  put: (pattern, resolver) => makeHandler('PUT', pattern, resolver),
  patch: (pattern, resolver) => makeHandler('PATCH', pattern, resolver),
  delete: (pattern, resolver) => makeHandler('DELETE', pattern, resolver),
};

/**
 * Define a named API + auth fixture.
 */
export function defineFixture(id, config = {}) {
  const fixture = {
    id,
    label: config.label || id,
    auth: config.auth ?? null,
    handlers: Array.isArray(config.handlers) ? [...config.handlers] : [],
    storage: config.storage || null,
    now: config.now ?? null,
  };
  registry.fixtures.set(id, fixture);
  return fixture;
}

/**
 * Extend an existing fixture. Overrides win over base handlers (prepended).
 */
export function extendFixture(base, id, overrides = {}) {
  return defineFixture(id, {
    label: overrides.label || id,
    auth: overrides.auth !== undefined ? overrides.auth : base.auth,
    handlers: [...(overrides.handlers || []), ...(base.handlers || [])],
    storage: overrides.storage !== undefined ? { ...base.storage, ...overrides.storage } : base.storage,
    now: overrides.now !== undefined ? overrides.now : base.now,
  });
}

/**
 * Define a screen and its notable states.
 * States may share the same route and vary by fixture, query, or `play` interaction.
 */
export function defineScreen(id, config) {
  const screen = {
    id,
    title: config.title || id,
    route: config.route || '/',
    status: config.status || 'live', // 'live' | 'planned'
    spec: config.spec || '',
    defaultViewport: config.defaultViewport || null,
    heightMode: config.heightMode || null, // 'viewport' | 'full' | null (inherit)
    states: config.states || { default: {} },
  };
  registry.screens.set(id, screen);
  return screen;
}

/**
 * Define a curated user story / flow of (screen, state) steps.
 */
export function defineFlow(id, config) {
  const flow = {
    id,
    title: config.title || id,
    description: config.description || '',
    steps: config.steps || [],
  };
  registry.flows.set(id, flow);
  return flow;
}

/**
 * Group flows + standalone screens under a project.
 */
export function defineProject(id, config) {
  const project = {
    id,
    title: config.title || id,
    description: config.description || '',
    baseUrl: config.baseUrl ? config.baseUrl.replace(/\/+$/, '') : '',
    flows: config.flows || [],
    screens: config.screens || [],
  };
  registry.projects.set(id, project);
  return project;
}

export function getFixture(id) {
  return registry.fixtures.get(id) || null;
}

export function getScreen(id) {
  return registry.screens.get(id) || null;
}

export function listProjects() {
  return Array.from(registry.projects.values());
}

export function clearCanvasRegistry() {
  registry.fixtures.clear();
  registry.screens.clear();
  registry.flows.clear();
  registry.projects.clear();
}

/**
 * Deterministic swimlane layout for a flow:
 * - X axis: primary step progression (main happy path)
 * - Y axis: branches / alternate states stacked cleanly under their parent column
 */
export function computeFlowLayout(flow, { frameWidth = 390, colGap = 96, rowGap = 72 } = {}) {
  const steps = flow.steps.map((step, index) => ({
    ...step,
    id: step.id || `${step.screen?.id || 'step'}-${step.state || 'default'}-${index}`,
    state: step.state || 'default',
  }));

  const byId = new Map(steps.map((s) => [s.id, s]));
  const edges = [];

  for (const step of steps) {
    if (step.next && byId.has(step.next)) {
      edges.push({ from: step.id, to: step.next, label: step.nextLabel || '', kind: 'primary' });
    }
    if (Array.isArray(step.transitions)) {
      for (const t of step.transitions) {
        if (byId.has(t.to)) {
          edges.push({ from: step.id, to: t.to, label: t.label || '', kind: t.kind || 'primary' });
        }
      }
    }
  }

  // Assign grid coordinates (col, row) via BFS from roots
  const incoming = new Map(steps.map((s) => [s.id, 0]));
  for (const e of edges) {
    incoming.set(e.to, (incoming.get(e.to) || 0) + 1);
  }

  const placed = new Map(); // id -> { col, row }
  const occupied = new Set(); // "col:row"

  const claim = (id, col, startRow = 0) => {
    let row = startRow;
    while (occupied.has(`${col}:${row}`)) row += 1;
    occupied.add(`${col}:${row}`);
    placed.set(id, { col, row });
    return { col, row };
  };

  const roots = steps.filter((s) => (incoming.get(s.id) || 0) === 0);
  const queue = [];

  for (const root of roots.length ? roots : steps.slice(0, 1)) {
    if (!placed.has(root.id)) {
      claim(root.id, 0, 0);
      queue.push(root.id);
    }
  }

  while (queue.length > 0) {
    const currentId = queue.shift();
    const pos = placed.get(currentId);
    const outgoing = edges.filter((e) => e.from === currentId);
    for (const edge of outgoing) {
      if (placed.has(edge.to)) continue;
      if (edge.kind === 'branch') {
        // Branches stack underneath the current column (or next column if specified)
        claim(edge.to, pos.col, pos.row + 1);
      } else {
        claim(edge.to, pos.col + 1, pos.row);
      }
      queue.push(edge.to);
    }
  }

  // Place any unlinked steps sequentially to the right
  let maxCol = Math.max(-1, ...Array.from(placed.values()).map((p) => p.col));
  for (const step of steps) {
    if (!placed.has(step.id)) {
      maxCol += 1;
      claim(step.id, maxCol, 0);
    }
  }

  const nodes = steps.map((step) => {
    const { col, row } = placed.get(step.id);
    return {
      ...step,
      col,
      row,
      x: col * (frameWidth + colGap),
      y: row * (680 + rowGap),
    };
  });

  const maxColFinal = Math.max(0, ...nodes.map((n) => n.col));
  const maxRowFinal = Math.max(0, ...nodes.map((n) => n.row));

  return {
    nodes,
    edges,
    cols: maxColFinal + 1,
    rows: maxRowFinal + 1,
  };
}
