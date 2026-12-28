import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createWasmCoach, serveCoach} from './wasm-coach.js';

export const loadBytes = () => readFile(resolve(process.cwd(), 'src/arcade/coach/tetris-engine.wasm'));

/** A coach worker around the shipped .wasm, on this thread. */
export function engineWorker(coach = createWasmCoach(loadBytes)) {
  let open = 0;
  const worker = {
    replies: [],
    postMessage(message) {open += 1; serve(structuredClone(message));},
    terminate() {},
    async idle() {
      do await new Promise(done => setTimeout(done)); while (open);
    },
  };
  const serve = serveCoach(coach, data => {
    open -= 1;
    worker.replies.push(data);
    worker.onmessage?.({data});
  });
  return worker;
}
