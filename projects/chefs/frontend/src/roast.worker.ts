import { roastForecast, roastPlan, roastTune } from '../../src/roast.ts';

self.onmessage = ({ data }) => {
  try {
    const result = data.kind === 'plan' ? roastPlan(data.value)
      : data.kind === 'forecast' ? roastForecast(data.value) : roastTune(data.value);
    self.postMessage({ id: data.id, result });
  } catch (error) {
    self.postMessage({ id: data.id, error: error instanceof Error ? error.message : 'Could not calculate this cook.' });
  }
};
