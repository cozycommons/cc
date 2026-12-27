import worker, { SproutAppDO as LiveSprout, type Env } from "../src/worker";

export { SpeechBrokerDO, SproutTableDO } from "../src/worker";

/** The live learner object with a clock each request sets. It is bundled only for the playtest. */
export class SproutAppDO extends LiveSprout {
  private clock = 0;

  protected override now(): number {
    return this.clock;
  }

  override async fetch(request: Request): Promise<Response> {
    this.clock = Number(request.headers.get("X-Playtest-Now"));
    return super.fetch(request);
  }
}

export default worker satisfies ExportedHandler<Env>;
