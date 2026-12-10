import { FeedUnavailableError, parseFeedResponse } from "./feed";
import { createVitalAppDO } from "./vital-do";
import { createVitalWorker } from "./worker";

export const VitalAppDO = createVitalAppDO(async (env) => {
  if ("VERIFY_FEED_MODE" in env && env.VERIFY_FEED_MODE === "seeded") {
    return parseFeedResponse(new Response("191\n", { status: 200 }));
  }
  throw new FeedUnavailableError();
});

export default createVitalWorker();
