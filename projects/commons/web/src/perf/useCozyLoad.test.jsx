import {act, renderHook} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {useCozyLoad} from './useCozyLoad.js';

beforeEach(() => { vi.useFakeTimers({toFake: ['performance', 'setTimeout', 'clearTimeout', 'Date']}); });
afterEach(() => { vi.useRealTimers(); });

it('times each stage of a load, and the one it is in up to now', () => {
  const {result, unmount} = renderHook(() => useCozyLoad());
  let tracker;
  act(() => { tracker = result.current.begin(); });
  act(() => { vi.advanceTimersByTime(200); tracker.stage('download'); });
  act(() => { vi.advanceTimersByTime(500); });
  expect(tracker.stageTimes()).toEqual({connect_ms: 200, download_ms: 500});
  act(() => { vi.advanceTimersByTime(100); tracker.progress({bytes: 10, bytesTotal: 20}); tracker.stage('warm'); });
  act(() => { vi.advanceTimersByTime(300); tracker.ready(); });
  vi.advanceTimersByTime(5000);
  expect(tracker.stageTimes()).toEqual({connect_ms: 200, download_ms: 600, warm_ms: 300});
  expect(result.current.load.status).toBe('ready');
  unmount();
});
