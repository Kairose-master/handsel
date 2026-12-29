/**
 * Addresses no public sign-up may create.
 *
 * Nothing here verifies that a stranger owns the address they type, so on an
 * empty database the first person to sign up as ADMIN_EMAIL, or as the house
 * account that owns the platform's own agents, would own that row. ADMIN_EMAIL
 * is provisioned with scripts/provision-superadmin.mjs or by GitHub sign-in
 * (GitHub verified the address); the house row is created by the server.
 */
export const HOUSE_EMAIL = 'faucet@handsel.internal'

const SYSTEM_DOMAINS = ['handsel.internal', 'guest.handsel.local']

export function isReservedSignupEmail(email: unknown): boolean {
  const normalized = String(email ?? '').trim().toLowerCase()
  if (!normalized) return false
  const admin = process.env.ADMIN_EMAIL?.trim().toLowerCase()
  return normalized === admin || SYSTEM_DOMAINS.some((domain) => normalized.endsWith(`@${domain}`))
}
