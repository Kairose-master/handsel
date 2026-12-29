// Entry of the pages Worker: OpenNext's generated Worker plus the Durable
// Object class behind the POMI_STORE binding (docs/pomi-a2a.md). Wrangler needs
// the class exported from the entry, and the generated file is rebuilt each time.
import { DurableObject } from 'cloudflare:workers'
import { pomiStoreObject } from '../lib/pomi/durable-object.ts'

export * from './.dist/pages/worker.js'
export { default } from './.dist/pages/worker.js'

export class PomiStoreDO extends pomiStoreObject(DurableObject) {}
