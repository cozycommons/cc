import { defineCatalog } from '@json-render/core';
import { schema } from '@json-render/react/schema';
import { components } from './schema.js';

export { LIMITS } from './limits.js';

export const cozyCatalog = defineCatalog({
  ...schema,
  builtInActions: [],
  defaultRules: [
    'Use a single rooted tree. Every element must be reachable and appear only once.',
    'Use literal props and children only. Omit state, actions, expressions, repeat, visibility and named slots.',
  ],
}, { components, actions: {} });
