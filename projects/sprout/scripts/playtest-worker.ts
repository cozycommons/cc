import worker, { SproutDO as LiveSprout, type Env } from "../src/worker";

export { SpeechBrokerDO, SproutAppDO, SproutTableDO } from "../src/worker";

/** The live object with a clock that each request sets. It is bundled only for the playtest. */
export class SproutDO extends LiveSprout {
  protected override now(request: Request): number {
    return Number(request.headers.get("X-Playtest-Now"));
  }
}

export default worker satisfies ExportedHandler<Env>;
