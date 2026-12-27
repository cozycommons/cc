import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import Plan3DView from './Plan3DView';
import { mountPlan3D } from './plan3DScene';

vi.mock('./plan3DScene', () => ({ mountPlan3D: vi.fn() }));
const scene = Object.freeze({ elements: [], rooms: [] });
let api;
beforeEach(() => {
  api = { update: vi.fn(), dispose: vi.fn(), setCameraPreset: vi.fn(), setCutaway: vi.fn(), fitBounds: vi.fn(), focusSelected: vi.fn() };
  mountPlan3D.mockReset().mockImplementation((container, props, callbacks) => {
    callbacks.onRooms([{ id: 'r', name: 'Bedroom' }]);
    return api;
  });
});

it('uses read-only controls, forwards selection and updates the scene without remounting', async () => {
  const onSelect = vi.fn();
  const view = render(<Plan3DView scene={scene} selectedId="seat" onSelect={onSelect} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Overview' }));
  fireEvent.click(screen.getByRole('button', { name: 'Top' }));
  fireEvent.click(screen.getByRole('button', { name: 'Fit' }));
  const walls = screen.getByRole('button', { name: 'Walls: Auto', pressed: false });
  expect(walls).toHaveAttribute('title', 'Show all walls at full height');
  fireEvent.click(walls);
  expect(screen.getByRole('button', { name: 'Walls: Full', pressed: true })).toHaveAttribute('title', 'Automatically lower camera-facing walls');
  fireEvent.click(walls);
  expect(api.setCutaway.mock.calls).toEqual([['full'], ['auto']]);
  fireEvent.click(screen.getByRole('button', { name: 'Focus selected' }));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'r' } });
  expect(api.setCameraPreset.mock.calls).toEqual([['overview'], ['top'], ['r']]);
  expect(api.fitBounds).toHaveBeenCalledOnce();
  expect(api.focusSelected).toHaveBeenCalledOnce();
  const [, props, callbacks] = mountPlan3D.mock.calls[0];
  expect(props).not.toHaveProperty('setScene');
  callbacks.onSelect('bed');
  expect(onSelect).toHaveBeenCalledWith('bed');
  view.rerender(<Plan3DView scene={{ ...scene }} selectedId="bed" onSelect={onSelect} />);
  expect(api.update).toHaveBeenCalledWith({ scene, selectedId: 'bed' });
  expect(mountPlan3D).toHaveBeenCalledOnce();
  view.unmount();
  expect(api.dispose).toHaveBeenCalledOnce();
});

it('offers a retry and a 2D exit when unavailable or interrupted', async () => {
  mountPlan3D.mockImplementationOnce(() => { throw new Error('WebGL'); });
  const onBack = vi.fn();
  render(<Plan3DView scene={scene} onBack={onBack} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(mountPlan3D).toHaveBeenCalledTimes(2));
  const callbacks = mountPlan3D.mock.calls[1][2];
  act(() => callbacks.onContextLost());
  fireEvent.click(screen.getByRole('button', { name: 'Back to 2D plan' }));
  expect(onBack).toHaveBeenCalledOnce();
  act(() => callbacks.onContextRestored());
  expect(screen.getByRole('button', { name: 'Top' })).toBeEnabled();
});
