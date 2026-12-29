import { servePoppy } from '@/lib/pomi/poppy-route'

export const maxDuration = 40 // long poll of up to 25 seconds

/** GET: poll a Poppy 1.0 conversation (`cursor`, `wait`). */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return servePoppy(request, { kind: 'events', id: (await params).id })
}
