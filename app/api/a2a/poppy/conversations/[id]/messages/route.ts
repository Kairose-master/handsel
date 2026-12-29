import { servePoppy } from '@/lib/pomi/poppy-route'

/** POST: follow-up message in a Poppy 1.0 conversation. Held for owner approval. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return servePoppy(request, { kind: 'message', id: (await params).id })
}
