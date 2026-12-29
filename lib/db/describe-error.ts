/**
 * What may be said about a failure that could come from the database.
 *
 * Driver errors quote things that must not reach a log or a screen: Drizzle's
 * message carries the query and its parameters (a session id among them), and
 * connection errors carry the host or the user name. Those are reduced to an
 * error code. Anything else keeps its message, without URLs. Import-free, so
 * code that never opens the database can use it.
 */
type Coded = { code?: unknown; query?: unknown; cause?: unknown }

const SQLSTATE = /^(?=.*\d)[0-9A-Z]{5}$/ // a digit, unlike EPIPE
/** SQLSTATE (`53300`), or Node's `ECONNREFUSED` and `ERR_INVALID_URL`. */
const CODE = /^(?:[0-9A-Z]{5}|E[A-Z0-9_]+)$/

/** `database` is certain; a bare network code could be any server's. */
function inspect(error: unknown): { code: string | null; database: boolean } {
  let code: string | null = null
  let database = false
  for (let e = error, depth = 0; typeof e === 'object' && e !== null && depth < 5; e = (e as Coded).cause, depth++) {
    const { code: found, query } = e as Coded
    if (typeof query === 'string') database = true
    if (typeof found === 'string' && CODE.test(found)) {
      code ??= found
      if (SQLSTATE.test(found)) database = true
    }
  }
  return { code, database }
}

/** One line for the log. */
export function describeError(error: unknown): string {
  const { code, database } = inspect(error)
  if (database || code) return `connection or query failed (${code ?? 'no code'})`
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
}

/** One line for the owner of a failed run, without any database detail. A model endpoint that is down keeps its own message. */
export function describeRunError(error: unknown): string {
  return inspect(error).database ? 'The database is unavailable.' : error instanceof Error ? error.message : String(error)
}
