import { app } from './personal.mjs'
import { createWorker } from '../src/worker.ts'

const { worker, AppDO } = createWorker({ ...app, scope: 'singleton' })
export { worker as default, AppDO }
