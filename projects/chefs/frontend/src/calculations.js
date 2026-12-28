let worker;
let nextId = 0;
const jobs = new Map();

function calculate(kind, value) {
  worker ??= new Worker(new URL('./roast.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data: { id, result, error } }) => {
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    if (error) job.reject(new Error(error));
    else job.resolve(result);
  };
  worker.onerror = () => {
    worker.terminate();
    worker = undefined;
    for (const job of jobs.values()) job.reject(new Error('Could not calculate this cook.'));
    jobs.clear();
  };
  const id = nextId++;
  return new Promise((resolve, reject) => {
    jobs.set(id, { resolve, reject });
    worker.postMessage({ id, kind, value });
  });
}

export const calculatePlan = (query) => calculate('plan', query);
export const calculateTuning = (payload) => calculate('tune', payload);
export const calculateForecast = (payload) => calculate('forecast', payload);
