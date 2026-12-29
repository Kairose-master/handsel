#!/usr/bin/env node
/**
 * Make the ADMIN_EMAIL account the superadmin. Being able to write to the
 * database is the credential; no HTTP route does this.
 *
 *   node scripts/provision-superadmin.mjs                  # report only
 *   node scripts/provision-superadmin.mjs --apply          # asks for a password
 *   node scripts/provision-superadmin.mjs --apply --github # no password, GitHub sign-in only
 *
 * Reads DATABASE_URL and ADMIN_EMAIL from the environment. The password is
 * typed by the operator, or piped with --password-stdin. It is never taken
 * from the command line and never printed.
 *
 * An existing row may have been signed up by someone else, so applying also
 * replaces its password and revokes every session, GitHub link and OAuth
 * token. Its agents and history stay. See docs/admin-provisioning.md.
 */
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import bcrypt from 'bcryptjs'
import pg from 'pg'

/** Credentials that outlive a password change. The last three tables may not exist yet. */
export const CREDENTIAL_TABLES = [
  ['session', 'userid'],
  ['github_identities', 'user_id'],
  ['oauth_codes', 'user_id'],
  ['oauth_tokens', 'user_id'],
]

export function passwordProblem(password) {
  if (password.length < 12) return 'The password must be at least 12 characters.'
  if (Buffer.byteLength(password) > 72) return 'The password must be at most 72 bytes; bcrypt ignores the rest.'
  return null
}

export async function inspectSuperAdmin(client, email) {
  const { rows } = await client.query(
    'SELECT id, emailverified AS verified, password IS NOT NULL AS "hasPassword" FROM "user" WHERE email = $1',
    [email],
  )
  return rows[0] ?? null
}

/** `password` null means GitHub sign-in only. All or nothing. */
export async function provisionSuperAdmin(client, { email, password }) {
  if (!email) throw new Error('ADMIN_EMAIL is not set.')
  const problem = password === null ? null : passwordProblem(password)
  if (problem) throw new Error(problem)
  const hash = password === null ? null : await bcrypt.hash(password, 12)

  await client.query('BEGIN')
  try {
    const { rows } = await client.query(
      `INSERT INTO "user" (id, name, email, emailverified, password) VALUES ($1, 'Operator', $2, true, $3)
       ON CONFLICT (email) DO UPDATE SET emailverified = true, password = EXCLUDED.password, updatedat = now()
       RETURNING id`,
      [randomUUID(), email, hash],
    )
    const id = rows[0].id
    const revoked = {}
    for (const [table, column] of CREDENTIAL_TABLES) {
      const found = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [`public.${table}`])
      if (!found.rows[0].present) continue
      revoked[table] = (await client.query(`DELETE FROM "${table}" WHERE ${column} = $1`, [id])).rowCount
    }
    await client.query('COMMIT')
    return { id, revoked }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

async function readStdin() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text.replace(/\r?\n$/, '')
}

async function promptPassword() {
  if (!process.stdin.isTTY) throw new Error('No terminal to ask for a password. Pipe it with --password-stdin.')
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() })
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true })
  const ask = (label) => {
    process.stderr.write(label)
    return new Promise((resolve) => rl.question('', (answer) => { process.stderr.write('\n'); resolve(answer) }))
  }
  try {
    const first = await ask('New superadmin password: ')
    if (first !== (await ask('Again: '))) throw new Error('The passwords do not match.')
    return first
  } finally {
    rl.close()
  }
}

async function main(args) {
  const unknown = args.filter((a) => !['--apply', '--github', '--password-stdin'].includes(a))
  if (unknown.length) throw new Error('Unknown option. Use --apply, --github or --password-stdin.')
  const email = process.env.ADMIN_EMAIL
  if (!process.env.DATABASE_URL || !email) throw new Error('Set DATABASE_URL and ADMIN_EMAIL.')
  if (email !== email.trim()) throw new Error('ADMIN_EMAIL has surrounding spaces, so no account can match it.')
  if (args.includes('--github') && email !== email.toLowerCase()) {
    throw new Error('GitHub sign-in looks the address up in lowercase. Make ADMIN_EMAIL lowercase first.')
  }

  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    const row = await inspectSuperAdmin(client, email)
    console.log(row
      ? `The ADMIN_EMAIL account exists. verified=${row.verified} password=${row.hasPassword ? 'set' : 'none'}`
      : 'The ADMIN_EMAIL account does not exist yet.')
    if (!args.includes('--apply')) {
      console.log('Nothing was changed. Add --apply to verify it, replace its password and revoke its sessions and tokens.')
      return
    }
    const password = args.includes('--github') ? null : args.includes('--password-stdin') ? await readStdin() : await promptPassword()
    const { revoked } = await provisionSuperAdmin(client, { email, password })
    console.log(`Done. This account is the superadmin where ADMIN_EMAIL is the same address. Revoked: ${JSON.stringify(revoked)}`)
  } finally {
    await client.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Provisioning failed.')
    process.exit(1)
  })
}
