import { createWorker } from "@cozy/app/worker";
import app from "./app.ts";

const { worker, AppDO } = createWorker(app);
export { AppDO };
export default worker;
