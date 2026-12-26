export const newTraceId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

export const requestIdFor = (trace, seq) => `cz-${trace}-${seq}`;

export function parseTraceFromRequestId(id) {
  const found = /^cz-([0-9a-f]{16})-(\d{1,6})$/.exec(id ?? '');
  return found && { trace: found[1], seq: Number(found[2]) };
}
