import { servePoppy } from '@/lib/pomi/poppy-route'

/** POST: start a Poppy 1.0 conversation. Held for owner approval. */
export async function POST(request: Request) {
  return servePoppy(request, { kind: 'start' })
}
