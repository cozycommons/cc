// The real Worker and the real objects, with limits that a test can shorten.
import { CoopIndexDO as RealIndex, CoopRoomDO as RealRoom, type CoopLimits } from "../src/coop";
import { ArcadeRoomHubDO as RealHub } from "../src/hub";
import worker from "../src/index";
import { LIMITS, type Limits } from "../src/protocol";

export default worker;

// Not in the hub, so that a test's settings outlive a crash of it.
let limits: Limits = LIMITS;
/** The start of the keys that cannot be saved. */
let broken: string | null = null;
/** Every key that was written. */
let written: string[] = [];

export class ArcadeRoomHubDO extends RealHub {
  protected override limits = limits;
  private readonly born = crypto.randomUUID();

  protected override get kv() {
    const { kv } = this.ctx.storage;
    return new Proxy(kv, { get: (_, name: keyof typeof kv) => (key: string, ...rest: [never]) => {
      if (name === "put") {
        if (broken !== null && key.startsWith(broken)) throw new Error("a test");
        written.push(key);
      }
      return (kv[name] as (key: string, ...rest: [never]) => unknown).call(kv, key, ...rest);
    } });
  }

  breakPuts(prefix: string | null) { broken = prefix; }

  /** What was written since the last call. */
  writes() {
    const keys = written;
    written = [];
    return keys;
  }

  setDelivery(delivery: Partial<ArcadeRoomHubDO["delivery"]>) { this.delivery = { ...this.delivery, ...delivery }; }

  setLimits(changes: Partial<Limits>) { this.limits = limits = { ...limits, ...changes }; }

  /** Changes when the object starts again, so a test can tell that it did. */
  instance() { return this.born; }

  keys() { return Array.from(this.ctx.storage.kv.list(), ([key]) => key); }

  /** Ends the object at once, with whatever it had not saved. */
  crash() { this.ctx.abort("a test"); }
}

export class CoopIndexDO extends RealIndex {
  setLimits(limits: Partial<CoopLimits>) { this.limits = { ...this.limits, ...limits }; }
}

export class CoopRoomDO extends RealRoom {
  setLimits(limits: Partial<CoopLimits>) { this.limits = { ...this.limits, ...limits }; }

  size() { return Array.from(this.ctx.storage.kv.list()).length; }

  ring() { return this.alarm(); }

  /** Everybody asks for the guest seat before the index has answered anybody. */
  async seatAll(users: string[]) {
    const replies = await Promise.all(users.map((user) => this.poll(user, "guest", 0)));
    return replies.map((reply) => ("refused" in reply ? reply.refused.status : 200));
  }
}
