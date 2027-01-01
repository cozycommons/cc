import { singleton } from '@cozy/app/http';
import { ColorfulDO, type ColorfulEnv } from './do.ts';
import { routeWorkerRequest } from './router.ts';

export { ColorfulDO };

export default {
  fetch(request: Request, env: ColorfulEnv): Promise<Response> {
    return routeWorkerRequest(request, {
      fetchAssets: (req) => env.ASSETS.fetch(req),
      fetchDo: (req) => singleton(env.COLORFUL).fetch(req),
    });
  },
} satisfies ExportedHandler<ColorfulEnv>;
