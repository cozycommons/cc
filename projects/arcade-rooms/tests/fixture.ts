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
/** Whether every alarm rings in the very millisecond it was set for, which the runtime manages only now and then. */
let punctual = false;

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

  setPunctual(on: boolean) { punctual = on; }

  /** Setting the time that is ringing does nothing then, as in the runtime: to its storage that alarm has not changed. */
  override async alarm() {
    const due = this["alarmAt"];
    if (!punctual || due === null) return super.alarm();
    const { storage } = this.ctx;
    const { now } = Date;
    const setAlarm = storage.setAlarm.bind(storage);
    storage.setAlarm = async (at) => { if (Number(at) !== due) await setAlarm(at); };
    Date.now = () => due;
    // The handler has no `await`, so all of it runs before the clock goes on.
    try { return super.alarm(); } finally {
      Date.now = now;
      storage.setAlarm = setAlarm;
    }
  }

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

  getAlarm() { return this.ctx.storage.getAlarm(); }

  private closeBroken = false;

  breakClose() { this.closeBroken = true; }

  override async close(user: string, createdAt?: number) {
    if (this.closeBroken) throw new Error("Room unavailable");
    return super.close(user, createdAt);
  }

  ring() { return this.alarm(); }

  /** Everybody asks for the guest seat before the index has answered anybody. */
  async seatAll(users: string[]) {
    const replies = await Promise.all(users.map((user) => this.poll(user, "guest", 0)));
    return replies.map((reply) => ("refused" in reply ? reply.refused.status : 200));
  }
}
