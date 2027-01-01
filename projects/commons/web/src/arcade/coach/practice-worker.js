import wasmUrl from './tetris-engine.wasm?url';
import {createWasmCoach, serveCoach} from './wasm-coach.js';

const serve = serveCoach(createWasmCoach(async () => {
  const response = await fetch(wasmUrl);
  if (!response.ok) throw new Error('The coach engine did not load.');
  return response.arrayBuffer();
}), reply => self.postMessage(reply));

self.onmessage = event => {
  // A dedicated worker receives messages over its owner's implicit MessagePort.
  // The browser leaves origin and source at their empty defaults on this channel.
  if (event.origin !== '' || event.source !== null || !event.isTrusted) return;
  serve(event.data);
};
