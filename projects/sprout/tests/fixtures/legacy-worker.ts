import type { LegacyLearner, LegacyTable } from "../../src/legacy";
import worker, { SproutAppDO as LiveLearner, SproutTableDO as LiveTable, type Env } from "../../src/worker";

export { SpeechBrokerDO, SproutDO } from "../../src/worker";

type Slow<T> = new (ctx: DurableObjectState, env: Env) => { fetch(request: Request): Promise<Response>; sealAndExportLegacy(id: string): Promise<T> };
/** An ID with this group gets a slow old object, so that requests overlap for sure. */
const wait = (id: string) => new Promise((resolve) => setTimeout(resolve, id.includes("-9000-") ? 250 : 0));

/** The live old objects, counting how often they are asked. `/break` makes one unable to answer until `/mend`. */
export class SproutAppDO extends (LiveLearner as unknown as Slow<LegacyLearner>) {
  private asked = 0;
  private broken = false;
  override async sealAndExportLegacy(id: string): Promise<LegacyLearner> {
    this.asked += 1;
    await wait(id);
    if (this.broken) throw new Error("no answer");
    return super.sealAndExportLegacy(id);
  }
  override async fetch(request: Request): Promise<Response> {
    if (/\/(?:break|mend)$/.test(request.url)) this.broken = request.url.endsWith("/break");
    return /\/(?:asked|break|mend)$/.test(request.url) ? Response.json(this.asked) : super.fetch(request);
  }
}

export class SproutTableDO extends (LiveTable as unknown as Slow<LegacyTable | null>) {
  private asked = 0;
  override async sealAndExportLegacy(id: string): Promise<LegacyTable | null> {
    this.asked += 1;
    await wait(id);
    return super.sealAndExportLegacy(id);
  }
  override async fetch(request: Request): Promise<Response> {
    return request.url.endsWith("/asked") ? Response.json(this.asked) : super.fetch(request);
  }
}

export default worker;
