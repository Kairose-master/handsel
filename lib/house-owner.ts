import { and, eq, isNull } from 'drizzle-orm'
import { user } from '@/lib/db/schema'
import { HOUSE_EMAIL } from '@/lib/reserved-emails'

/**
 * The house account's row, and only the one the server made: it has no
 * password. A row with this address and a password was signed up by a person,
 * so it does not match, and creating the real one then fails on the unique
 * email instead of attaching platform wallets to a stranger's login.
 */
export const isHouseOwner = () => and(eq(user.email, HOUSE_EMAIL), isNull(user.password))
