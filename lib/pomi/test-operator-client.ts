/**
 * Command-line caller that signs as Handsel's test operator. Runs on a
 * developer's machine and is imported by no route. Usage: docs/pomi-a2a.md.
 *
 *   HANDSEL_BASE=https://<host> POPPY_TEST_OPERATOR_PRIVATE_JWK=... \
 *     node_modules/.bin/tsx lib/pomi/test-operator-client.ts discover
 *                                                            start <text>
 *                                                            say <conversation> <text>
 *                                                            events <conversation> [cursor]
 */
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { operatorAt, TEST_OPERATOR_KEY } from './test-operator'
import type { PrivateEcJwk } from './vendor/jws'
import type { PoppyDiscoveryDocument, PoppyEventsResponse, PoppyOperator } from './vendor/poppy'

type Answer<T> = { status: number; body: T & { error?: string } }

export function testOperatorClient(input: { base: string; operator: PoppyOperator; subject?: string; fetchFn?: typeof fetch }) {
  const { origin, protocol } = new URL(input.base)
  if (protocol !== 'https:') throw new Error('HANDSEL_BASE must be an https URL')
  const { operator, subject = 'handsel-test-user', fetchFn = fetch } = input

  async function call<T>(method: 'GET' | 'POST', url: string, body?: unknown): Promise<Answer<T>> {
    const response = await fetchFn(url, {
      method,
      redirect: 'manual',
      headers: {
        accept: 'application/json',
        'user-agent': 'handsel-test-operator/1.0',
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...operator.signRequest({ subject, audience: origin, method, url }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json() }
  }

  async function discover(): Promise<Answer<PoppyDiscoveryDocument>> {
    const response = await fetchFn(`${origin}/.well-known/poppy.json`, { redirect: 'manual', headers: { accept: 'application/json' } })
    return { status: response.status, body: await response.json() }
  }

  async function endpoint(): Promise<string> {
    const { status, body } = await discover()
    const url = body.agent?.protocols.find((p) => p.type === 'poppy')?.endpoint
    if (status !== 200 || !url) throw new Error(`Discovery answered ${status}`)
    if (new URL(url).origin !== origin) throw new Error('Discovery names another host')
    return url
  }

  const message = (text: string, id: string) => ({ id, message: { author: { type: 'agent' }, text } })
  return {
    discover,
    start: async (text: string, id: string = randomUUID()) =>
      call<{ conversation_id: string }>('POST', await endpoint(), message(text, id)),
    say: async (conversation: string, text: string, id: string = randomUUID()) =>
      call<{ conversation_id: string }>('POST', `${await endpoint()}/${encodeURIComponent(conversation)}/messages`, message(text, id)),
    events: async (conversation: string, cursor?: string) =>
      call<PoppyEventsResponse>(
        'GET',
        `${await endpoint()}/${encodeURIComponent(conversation)}/events${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
      ),
  }
}

async function main([command, first, second]: string[]) {
  const base = process.env.HANDSEL_BASE
  const key = process.env[TEST_OPERATOR_KEY]
  if (!base || !key) throw new Error(`Set HANDSEL_BASE and ${TEST_OPERATOR_KEY}`)
  let jwk: PrivateEcJwk
  try {
    jwk = JSON.parse(key)
  } catch {
    throw new Error(`${TEST_OPERATOR_KEY} is not JSON`) // the parser's own message can quote the key
  }
  const client = testOperatorClient({ base, operator: operatorAt(new URL(base).origin, jwk) })
  if (command === 'discover') return client.discover()
  if (command === 'start' && first) return client.start(first)
  if (command === 'say' && first && second) return client.say(first, second)
  if (command === 'events' && first) return client.events(first, second)
  throw new Error('Commands: discover | start <text> | say <conversation> <text> | events <conversation> [cursor]')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (answer) => {
      console.log(JSON.stringify(answer, null, 2))
      if (answer.status !== 200) process.exitCode = 1
    },
    (error) => {
      console.error(error instanceof Error ? error.message : error)
      process.exitCode = 1
    },
  )
}
