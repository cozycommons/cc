import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Apartment3DView from './Apartment3DView';
import { mountApartment3D } from './apartment3DScene';

vi.mock('./apartment3DScene', () => ({ mountApartment3D: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

it('switches between automatic and full-height walls without remounting the apartment', async () => {
  vi.stubGlobal('WebGLRenderingContext', class {});
  const setCutaway = vi.fn();
  mountApartment3D.mockReturnValue({ setCutaway, dispose: vi.fn(), update: vi.fn() });
  render(<Apartment3DView layout={{ rooms: [] }} devices={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Walls: Auto', pressed: false }));
  fireEvent.click(screen.getByRole('button', { name: 'Walls: Full', pressed: true }));
  expect(setCutaway.mock.calls).toEqual([['full'], ['auto']]);
  expect(mountApartment3D).toHaveBeenCalledOnce();
});
