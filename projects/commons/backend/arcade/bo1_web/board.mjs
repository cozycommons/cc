import { heapOf, memory } from './guest.mjs';

// Addresses in Black Ops 1 multiplayer, title update 11 (default_mp.xex).
const CLIENT_GAME = 0x82964ea0;
const CLIENT = { heardAt: 36 };

// The host's clock in the newest update from it. It stands still once the host is gone. 0 outside a match.
export function lastUpdate(game, heap = heapOf) {
  const from = memory(game, heap);
  const client = from?.pointer(CLIENT_GAME);
  return client ? from.whole(client + CLIENT.heardAt) : 0;
}
