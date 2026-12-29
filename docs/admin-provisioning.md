# Admin access and how to provision it

## Who is the superadmin

An account is the superadmin only when both are true:

1. its email is exactly `ADMIN_EMAIL` (case-sensitive), and
2. its row has `emailverified = true`.

`isSuperAdmin` in `lib/admin.ts` is the only place this is decided. The admin
APIs and server actions that need the superadmin all call it.

Password sign-up never checks that the person owns the address and always
stores `emailverified = false`. Signing up first therefore gives no admin
rights, even on an empty database. No route promotes the first user.

| Who can set `emailverified = true` | How |
|---|---|
| GitHub sign-in | Creates a new account with the address GitHub verified |
| An operator who can write to the database | `scripts/provision-superadmin.mjs` |
| The server itself | The house account only. It has no password |

GitHub sign-in does **not** verify an account that already exists: someone else
may have set its password.

The public sign-up forms refuse `ADMIN_EMAIL`, `*@handsel.internal` and
`*@guest.handsel.local`, with the same answer as an address that is taken.

## Provisioning, on a new database

1. Create the tables.
2. Choose one:
   - **GitHub:** when GitHub sign-in is configured, sign in with the GitHub
     account whose primary verified email is `ADMIN_EMAIL`. Use a lowercase
     `ADMIN_EMAIL`. If the account already exists, use the script.
   - **Script:** put `DATABASE_URL` and `ADMIN_EMAIL` in the environment of one
     shell without writing them into a file in this repository, then run:

```sh
node scripts/provision-superadmin.mjs           # report only, changes nothing
node scripts/provision-superadmin.mjs --apply   # asks for a password twice, without echo
```

`--apply --github` stores no password, so only GitHub sign-in works.
`--password-stdin` reads the password from a password manager's output.

3. Sign in and open `/admin/access`.

## An operator account that already exists

Its row says `emailverified = false` if it was made with a password, so **it
loses superadmin access when this version is deployed** until the script has
run. The script works against the old version too: run it before deploying.

Applying it to an existing account replaces the password and deletes its
sessions, GitHub link and OAuth tokens. Reconnect MCP clients and GitHub
afterwards. Agents, balances and history stay. If somebody else had signed up
with the address, review the agents on the account before using them.

Until then, the operator's agents are also not used as credit trust anchors
(`lib/credit-engine/trust-rank-server.ts`).

## Permissions for other people

The superadmin grants single permissions at `/admin/access` by email address.
That does not check the address is verified. Before granting, ask the person to
confirm that the account is theirs.
