// Entry of the api Worker: OpenNext's generated Worker plus the Durable Object
// class behind the TRUST_STORE binding (lib/trust/storage.ts). Wrangler needs
// the class exported from the entry, and the generated file is rebuilt each time.
import { DurableObject } from 'cloudflare:workers'
import { trustStoreObject } from '../lib/trust/durable-object.ts'

export * from './.dist/api/worker.js'
export { default } from './.dist/api/worker.js'

export class TrustStoreDO extends trustStoreObject(DurableObject) {}
