import { expect, it, vi } from 'vitest';
import { sharedImport } from './sharedImport.js';

it('asks for a script again, but never for a chunk whose stylesheet is missing', async () => {
  const script = vi.fn().mockRejectedValueOnce(new Error('Failed to fetch dynamically imported module: /a.js')).mockResolvedValue({ default: 'page' });
  const load = sharedImport(script);
  await expect(load()).rejects.toThrow('dynamically imported');
  await expect(load()).resolves.toEqual({ default: 'page' });
  await load();
  expect(script).toHaveBeenCalledTimes(2);

  // As Vite does: it remembers that it asked for the stylesheet, so a second import comes back without it.
  const styled = vi.fn().mockRejectedValueOnce(new Error('Unable to preload CSS for /a.css')).mockResolvedValue({ default: 'unstyled page' });
  const loadStyled = sharedImport(styled);
  await expect(loadStyled()).rejects.toThrow('preload CSS');
  await expect(loadStyled()).rejects.toThrow('preload CSS');
  expect(styled).toHaveBeenCalledOnce();
});
