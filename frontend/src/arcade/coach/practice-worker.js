import {practicePlan} from './practice.js';

self.onmessage = event => {
  // A dedicated worker receives messages over its owner's implicit MessagePort.
  // The browser leaves origin and source at their empty defaults on this channel.
  if (event.origin !== '' || event.source !== null || !event.isTrusted) return;
  const {requestId, ...spawn} = event.data;
  self.postMessage({...practicePlan(spawn), requestId});
};
