# ORGANIZATION SECURITY — AGENT NOTES

What an organization's owner asks of its members' sign-ins, and where it is enforced. Reasoning:
[docs/agents/organization-security.md](../../../docs/agents/organization-security.md).

## WHERE IT HOLDS

- **One judge**: `rules.ts#judgeSignIn` (pure). One reader: `access-reader.ts` (raw D1, 10 s memory per isolate for a sign-in that passed, a refusal
  always on a fresh read). Never decide a rule anywhere else.
- **Three doors, and every way in passes one**: `src/server.ts#judged` (RPC, batch, socket upgrade and re-authentication, ticket mint, API keys, and every
  HTTP route through `resolveIdentity`); `auth/organization-access-guard.ts` (better-auth's own `/api/auth/*`); `acp/http.ts#deviceAccessRefusal` (a paired
  computer's signed posts, asked after the signature). A new entry point that resolves a person itself asks one of them.
- Work for a person who is not there asks `access-rows.ts#judgeAccount` (over `ctx.db`, the same judge): messenger messages (`messenger/webhooks.ts`, dropped like a
  paused connection's) and a computer's gateway tokens (`acp/gateway-token-eligibility.ts`, re-checked when a rule is saved). Scheduled runs do not: nobody signs in for them.
- It also ends what a bearer outlives: a JWT whose session row is gone, or an account that is suspended, stops within the reader's memory.
- **The rules hold for the whole account**, not only in the organization's space: a member's own chats of the organization sit among the others.
- An unreadable table answers 503 (`AccessUnavailableError`), never a pass and never a refusal. A stored rule this build does not know is judged as `strong`.

## WHERE FROM, AND HOW LONG

- `ipRanges` and `sessionMaxHours` are judged before the sign-in rule, in `rules.ts`. The facts are remembered, the address is not: every `AccessSubject` names the one of
  its request. `null` (unknown) passes no list; `undefined` only where there is no request of the person's (messenger, `judgeAccount`).
- **The address comes from `request-address.ts` alone**, never from `cf-connecting-ip` or a forwarded header read elsewhere. A Worker of ours that calls the backend for a
  person (the web Worker, the gateway) sends it signed (`packages/client-address`); one that forgets makes its callers unknown, so refused.
- Length counts from `authenticatedAt`: use, a second factor or a replaced session never extends it, and an app's grant has the time of the sign-in that approved it.
- Way back in for a wrong list: an owner with a second factor of the last hour, from anywhere, in a session only. So a session refused for its address or age may not
  set two-factor up, and leaves the organization only with a second factor proved now (`WAYS_AROUND` in the guard): both would undo the rule for a stolen sign-in.
- A list is saved only from an address in it, by an owner with a second factor, and the guard lets no owner of a listed organization remove their last one (`OWNER_NEEDS_SECOND_FACTOR`). The owner sees their own (`clientAddress`, a claim the Worker adds to a web sign-in's identity). Nothing stores or logs it.

## ANSWERS

- A refusal is a 403 `ORGANIZATION_ACCESS_REFUSED`, never `UNAUTHORIZED` (clients read that as signed out). The public API answers its own `forbidden`; a paired
  computer gets a 403 `access_refused`, never the 401 that makes it forget its secret; an app's token route adds `reason: "organization_rule"`.
- A refused caller may run only `REFUSED_CALLER_FUNCTIONS` (`refused-caller.ts`) and `OPEN_PATHS` (the guard). Both are allow-lists: keep them so.
- The Worker puts the refusals on the identity as `accessRefusals`; `getMySignInStanding` answers them back.

## WHAT A SESSION PROVES

- `session.signInMethod`, `authenticatedAt`, `secondFactorAt`, `secondFactorKind` are written by the guard's session hook, from the route that made the session.
  A new sign-in route goes in `METHOD_BY_PATH`, or its sessions prove nothing. An app's grant inherits them through its code (`extension-grant.ts`); a session
  better-auth replaces keeps them.
- better-auth asks for the second factor on password sign-in only, and does not lock a code checked inside an open session: the guard counts those.
- A remembered device is not a second factor. A code counts only while the account still has two-factor on.
- An administrator of the installation acting as a person is exempt: the access is theirs, and recorded as such.

## SINGLE SIGN-ON AND DOMAINS

- The provider is `@better-auth/sso` behind `auth/organization-sso.ts`. **Never serve the plugin's own management routes** (any admin, any domain); ours need an
  owner, their own session, the flag and a proved domain. One provider per organization, `org-sso-<organizationId>`; its row's secrets are encrypted at rest.
- A provider may sign in only an address of a domain the organization PROVED, and only a MEMBER; an open invitation is enough to create an account, never to open one that was
  there (an owner can invite any address alone), and an installation administrator's account never opens. Judged in the `user`, `account` and `session` create hooks, so on every
  sign-in. It vouches for the address, not for the invitation: invite-only holds. None of its tokens is stored.
- `domain-recheck.ts` asks DNS daily and takes a domain back after a week without its record; "no answer" never counts.
- `domain-store.ts` writes domains, from the owner's own web sign-in; `verifiedDomain` is unique (one organization per domain) and `syncProviderDomains` keeps the provider's list to the proved ones.
  Domains match exactly, never by suffix. `domainOfEmail` is the one reading of an address.
- Rule `sso`: a covered member needs this organization's provider; an owner may use a second factor (its provider can be down); anybody it cannot sign in is held to `strong`,
  as is everybody while there is no working provider. Another organization's single sign-on never counts.
- SAML answers are bound to the browser that asked by our own `sso_request` cookie: the plugin skips that check.
- `xml-crypto` must stay on `@xmldom/xmldom` 0.8 (`pnpm-workspace.yaml`): with 0.9 every SAML signature check throws.

## USER PROVISIONING (`scim/`)

- `/scim/v2` (`scim/http.ts`) answers to one token per organization, stored by its hash; everything it does is inside that organization. Wire format in `scim/resource.ts` (pure).
- A SCIM user is not an account. ACTIVE lets the address join (`auth/domain-join.ts` JOIN_SQL and `auth/domain-membership.ts` read it before the owner's switch). INACTIVE or
  deleted closes the account behind it, but only a MEMBER's: `scim/store.ts#applyAccess` writes the row, then `auth/account-access.ts` ends the membership and queues the rest.
- **The row is what keeps an account closed**: the reader refuses it (`closedBy`, reason `closed`) while the organization is there and proves the domain. So a deleted user's row
  stays, with `deletedAt`. Never an installation administrator's account.
- Closing takes hold of a member of now, never an installation administrator. The jobs that end credentials, and the pause of everything (`chat/pause-scope.ts#pauseClosedAccount`), ask
  `access-rows.ts#isClosedByDirectory` first, with every condition of the reader. Nothing of the person's work is deleted: a mistake in the directory has to be undoable.
- Work that runs without the person asks `access-rows.ts#isAccountClosed` (suspended or closed) at the door that starts it: `runHeadlessAgent`, `tasks/account.ts`, a queued or resumed chat run
  (`chat/execute.ts`), the claims of eval cases, sub-agent runs and memory import batches, and the sweeps of routines and watchers. A new kind of background run asks it too. A claim that a sweep looks at again
  asks `accountClosure` instead, as a workflow step does: `"directory"` holds the work for the pause on its way, `"suspension"` ends it. Whether a suspension still stands is `suspension.ts#isSuspended` alone.
- A suspension sets no pause: a slot is skipped and the row stays on, a queued run ends with the reason, and nothing is kept to run when it ends. `banUser` queues
  three jobs, so that none rolls another back: `acp/gateway-token-eligibility.ts#revokeTokensOfClosedAccount` (the shard's tick runs it too), `chat/pause-scope.ts#stopSuspendedAccount` (replies) and `auth/account-access.ts#endSignInsOfSuspendedAccount` (a page a run). A claim never waits for a pause that is not there yet, unless a
  sweep looks at it again (a workflow step, a task's round): the directory may open the account before the pause is set.

## AUDIT LOG

- Written only while `organizationSecurity.auditLogSince` is set: an organization that never turned it on keeps nothing. Every kind is in `audit-kinds.ts`, and
  the web app must have words for it (`describe-audit.ts`, held by its type and test).
- **Ids and fixed words only.** `from` and `to` pass `isFixedWord`; a setting's change names the field, never the value. No name, address, title, key or IP (a company domain is allowed). Names, and an
  invitation's address, are looked up when an owner reads.
- From a mutation: `recordAuditEvent` (one organization) or `recordAccountAuditEvent` (every organization of a person), after the effect; neither throws.
  better-auth's routes: `auth/organization-audit.ts` (`ROUTES`), which reads what the route answered; a new route that changes a member, a team or a credential goes there.
- Support acting for a person is `support` or `viaSupport`, never which administrator.
- Read only through `audit-log.ts` (`requireOwner` on the primary, the active organization's index). Erasing an account pseudonymises; organization delete and 12 months remove.

## SETTINGS

- A rule is set by an action (the flag is an outbound question) and written by `settings.ts#saveRules`, which re-reads the owner role and the owner's own web
  session on the primary, refuses a rule that session would not pass (`WOULD_LOCK_OUT`), and any revision but the one the screen saw.
- **A flag (`features.ts`) decides who may set a rule, never whether a set rule holds**, and clearing one never needs it. Off by default; an operator opens
  features for a whole installation with `ORGANIZATION_SECURITY_FEATURES`.
- **The plan is a second condition, asked after the flag, never by enforcement.** With `TEAM_PLAN_LIMITS` on, setting up or tightening a feature, and reading the usage view or the audit log, call `requireTeamPlan` in the write or read after the owner proof; taking back, loosening, removing, repairing and recording never do (`tightensRules` in `settings.ts`; reasoning and the table in `docs/agents/organization-security.md`). A new setter or reader of an organization's security state asks it; `rules.ts`, `access-*.ts` and `audit-record.ts` must not.
- Way back in for a sole owner without a second factor: `resetOrganizationSecurity` (platform admin, audited).
- A new table here: `erase.ts` (queued erase and daily sweep), `lib/rls/policies.ts`, `docs/security/authz-matrix.md`, and the GDPR export and erasure if it names a person.
