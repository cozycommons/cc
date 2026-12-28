// The browser build keeps the game's memory in one block. Its numbers are big-endian, as on the console.
export const heapOf = () => globalThis.HEAPU8;

export function memory(game, heap) {
  const bytes = heap();
  if (!bytes || !game._rex_bo1_guest_ptr) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = (address, size) => {
    const place = address ? Number(game._rex_bo1_guest_ptr(address >>> 0)) : 0;
    return place > 0 && place + size <= bytes.byteLength ? place : 0;
  };
  const read = (size, get) => (address) => {
    const place = at(address, size);
    return place ? get(place) : 0;
  };
  return {
    byte: read(1, (place) => bytes[place]),
    short: read(2, (place) => view.getInt16(place)),
    whole: read(4, (place) => view.getInt32(place)),
    pointer: read(4, (place) => view.getUint32(place)),
    float: read(4, (place) => view.getFloat32(place)),
    write(address, value) {
      const place = at(address, 4);
      if (place) view.setInt32(place, value);
    },
    text(address, size) {
      const place = at(address, size);
      if (!place) return '';
      const end = bytes.subarray(place, place + size).indexOf(0);
      return String.fromCharCode(...bytes.subarray(place, place + (end < 0 ? size : end)));
    },
  };
}
