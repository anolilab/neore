# Authorization matrix

The living review artifact for **who may call what** on the backend. Every
client-reachable procedure in `backend/lunora/_generated/api.ts` has exactly one
row below, and `backend/lunora/authz-matrix.guard.test.ts` fails when a
procedure is added, removed or renamed without this file following — so a new
procedure cannot ship without someone having looked at its authorization.

**Why it matters here more than usual.** A user's rows live on their own
shard, which `authorizeShard` opens to them and to anyone they granted a thread
or page — so a collaborator reaches EVERY procedure on the owner's shard, and
`__root__` is open to all (per-user-sharding.md). The procedure's own
check below is therefore the PRIMARY control.
Row-level security (next section) sits underneath it as defence in depth: it
refuses a caller with no connection to a row at all, but does not know which
permission a grant carries — read vs. write vs. admin stays the procedure's job.

Audit: 2026-09-23 · 426 public procedures (+ HTTP routes below) ·
338 ok · 70 fixed · 18 accepted · 0 open.

## How to read and maintain it

- **builder** — from `lib/crpc.ts`. `query` / `mutation` / `action` are the BARE
  generated builders: no auth middleware at all, the handler resolves identity
  itself (`getAuthUserIdentity`). `publicQuery` / `publicAction` are
  unauthenticated by design. `optionalAuth*` may run with `ctx.user = null`.
  `auth*` admit anonymous (guest) users too. `admin*` require `isAdmin`.
  `+ RL` = a `rateLimit(...)` middleware.
- **resources** — tables the handler touches directly (derived from the source;
  helpers it calls may touch more).
- **ownership check** — what stands between a caller-supplied id and another
  user's row. `thread access` = `resolveThreadReadAccess` (owner or live grant;
  `isPublic` is only ever the redacted projection). `org membership` = the id
  must be the caller's active organization (`assertOwnOrganizationId`,
  `validateOrganizationAccess`) or a proven `member` row.
- **status** — `ok`; **fixed** (severity) in this audit, pinned by
  `backend/lunora/authz-regressions.test.ts`; `accepted` with the reason;
  `open` with severity — a known gap not fixed yet.

Adding a procedure: review it against the checklist below, add its row, and run
`pnpm vitest run lunora/authz-matrix.guard.test.ts` in `backend/`. A bare
`query`/`mutation`/`action` or a `public*`/`optionalAuth*` builder must ALSO be
added to the no-auth-middleware allowlist in that test, deliberately.

Checklist per procedure:

1. Every id from args (`ctx.db.get(args.x)`, `withIndex(... args.x)`) is compared
   with `ctx.user.userId` (or passed through a shared access helper) BEFORE any
   read of the row is returned or any write happens.
2. `userId` / `organizationId` never come from args for a write; an org id from
   args is checked for membership before it scopes a read.
3. A list keyed by an arg-supplied user or org id checks that id.
4. Public/optional procedures return a projection, never a full row.
5. Writes that reach a paid provider or fan out to the scheduler are rate-limited.
6. Admin-only effects sit on an `admin*` builder.

## Row-level security

Every client-reachable query and mutation runs its handler behind
`rls(POLICIES)` (`backend/lunora/lib/rls/`), applied by the builders in
`lib/crpc.ts` after their auth middleware — the bare `query`/`mutation` of
`agent/*` and `auth/functions.ts` included. `lib/rls/rls.guard.test.ts` fails
when a client-reachable procedure lacks it. A procedure that FORGETS its check
still cannot read or write a stranger's row: `lib/rls/rls.test.ts` pins that
with test-only procedures that check nothing.

| who | sees / writes |
| --- | --- |
| internal functions (scheduler, jobs queue, crons, workflows) | every row — built without the middleware; system code |
| `admin*` builders | every row — the admin role, checked first, is the control |
| actions | nothing directly — they reach data through `runQuery`/`runMutation`; no action touches `ctx.db` (guarded) |
| everyone else | their own rows, plus rows of resources an access helper ADMITTED for this request |

**Admission.** Policies cannot look grants up (they are synchronous), so the
helpers that already decide sharing record their decision in `ctx.rlsScope`:
`resolveThreadReadAccess` / `requireOwnedThread` / `admitOwnedThread` (owner,
live grant, or the public redacted view), `resolvePageAccess` /
`requireOwnedPage` / `admitGrantedPages` (owner or `pageAccess` grant), the
share-token reads (`getPublicThread`, `getPublicPage`), `acceptPageInvite` (the
token's invite), org membership checks (`admitOrganization`), the group chat's
participant skills and a thread's attached knowledge files. A decision reads
past RLS through `systemDb(ctx)`; every file that does is listed in the guard.

| rule | tables |
| --- | --- |
| owner (`userId` = caller) | `account`, `aiUserPreferences`, `bots`, `browserExtensions`, `browserHumanChecks`, `browserSessions`, `chatImportJobs`, `codingAgentRuns`, `documentVersions`, `embeddings_1024`, `embeddings_128`, `embeddings_1408`, `embeddings_1536`, `embeddings_256`, `embeddings_512`, `embeddings_768`, `evalCases`, `evalDatasets`, `evalResults`, `evalRuns`, `folders`, `gatewayNotifications`, `gatewayUsageDeductions`, `gdprAuditLog`, `gdprConsent`, `gdprRequests`, `goals`, `knowledgeChunks`, `knowledgeCollectionLinks`, `mcpServerGrants`, `memories`, `memoryDigests`, `memoryImportBatches`, `memoryImportJobs`, `memoryReflectionState`, `messengerConnections`, `oauthStates`, `presentations`, `requestedSecrets`, `sandboxSessions`, `session`, `skillInvocations`, `systemPromptPresets`, `taskRuns`, `taskSuggestions`, `tasks`, `temporaryThreads`, `threadGoals`, `threadPins`, `threadRelationships`, `threadTags`, `threadVariables`, `toolApprovalRuns`, `triggers`, `twoFactor`, `usageBackfill`, `usageDaily`, `usageOrganizationReplies`, `usageReplies`, `userConnectors`, `userSettings`, `userSkills`, `workflowExecutions`, `workflowPresence`, `workflowVersions` |
| thread-scoped: own rows, or any row of an admitted thread; writes need a write grant | `threads` (by `_id`; `update` write grant, `delete` admin), `messages`, `streamingMessages`, `persistentStreams`, `documents`, `followupSuggestions` |
| thread grants | `threadAccess` (own grant, or any member of an admitted thread reads; admins write), `threadAccessRevisions` (own rows only; written only by the internal grant mutations; erased with a chat deleted for good and with either user's account), `threadInvites` (owner/admin grantees only) |
| page-scoped | `pages` (own or admitted; `update` needs comment+), `pageComments`, `pageVersions`, `pagePresence`, `pageFavorites` (own rows or any row of a page the caller is a member of), `pageAccess` (own grant, page admins manage), `pageInvites` (page admins, or the bearer of the token) |
| files | `files` (own, or on a chat the caller has a full grant on), `chatFileAccess` (reads open — grants name only file + user; writes own) |
| organization-shared | `prompts` (own or active/proven org), `userVariableDefaults` (same; org admins write), `skills` (own, public, org-shared, or admitted participant; org admins write org skills), `projects` (own, public gallery, or proven org), `knowledgeCollections` (own or active/proven org; owner writes) |
| auth | `user` (reads open — collaborators' names; writes self or admin), `session`, `account`, `twoFactor` (owner) |

**Deliberately unpoliced** — each listed in `UNPOLICED_TABLES`; the guard fails
for a schema table that is neither policed nor listed:

| table | why |
| --- | --- |
| `actionCache` | server-side cache of computed values; no user column |
| `apikey` | better-auth's own table, reached through its adapter and `verifyApiKey` |
| `auditLog` | admin-only audit trail (`admin*` procedures) |
| `browserActions` | no owner column; read only after the parent browser session's owner check |
| `changelogCache` | public changelog cache |
| `chatFileThreads` | derived index of which of the owner's chats hold a chat file; read only as a yes/no by the lock gate, never returned, written by `changeMessageFiles` and the chat-file backfill (`agent/file-link-backfill.ts`), and deleted directly by `deleteChatFileLinksForThread` (permanent thread delete) and `eraseChatFileThreadsForUser` (account erasure) |
| `chatFiles` | content-addressed and SHARED (same bytes, one row) — no owner; access is the `chatFileAccess` grant |
| `cleanupConfigs` | admin-only configuration |
| `cleanupLogs` | admin-only logs |
| `connectorDefinitions` | global connector catalog |
| `cronRuns` | cron slot claims; system only |
| `payment_customers` | `@lunora/payment` store (Creem customers per organization); written and read only by `ctx.payments` on `__root__` |
| `documentHistory` | audit trail written by triggers; no client read |
| `emails` | outbound mail log; system only |
| `payment_events` | `@lunora/payment` webhook claim log; system only |
| `payment_referenceRevisions` | `@lunora/payment` per-reference grant counter (unused: `singleSubscriptionPerReference` is off); system only, erased with the subject |
| `idempotencyClaims` | internal claims; no client access |
| `invitation` | better-auth organization invitations; org-scoped, checked by org role |
| `jwks` | better-auth signing keys |
| `member` | organization membership; org-scoped, read to PROVE membership |
| `memberCredits` | org billing rows managed by org and platform admins |
| `nodeExecutions` | no owner column; internal only |
| `organization` | better-auth organizations; org-scoped |
| `payment_sessions` | `@lunora/payment` store (Creem checkouts); system only |
| `payment_usageEvents` | `@lunora/payment` usage metering (unused: Creem has none); system only |
| `persistentChunks` | no owner column; read through HTTP actions keyed by a verified stream token |
| `playgroundApiKeys` | internal only |
| `presentationSlides` | no owner column; every access follows the parent presentation's owner check |
| `projectKnowledge` | link rows with no owner column; every access follows the project's owner check |
| `promptHistory` | `userId` is the EDITOR of an org-shared prompt; read under the prompt's rule |
| `rateLimit` | better-auth rate limiter |
| `rateLimits` | rate-limit counters written by every procedure's rate-limit middleware |
| `sandboxActions` | no owner column; internal only |
| `signUpInvitation` | invite-only registration; admin and seed route only |
| `skillFiles` | internal only |
| `skillHistory` | `userId` is the EDITOR (an org admin edits another member's skill); read under the skill's rule |
| `skillRatings` | public ratings of public skills, aggregated across users |
| `skillStats` | per-skill counters with no owner, bumped by any user of a public skill |
| `streamDeltas` | no owner column; read by `streamId` only after the parent `streamingMessages` row passed its policy |
| `payment_subscriptions` | `@lunora/payment` store (Creem subscriptions per organization); system only — the tier lands on `organization` |
| `team` | better-auth teams; org-scoped |
| `teamMember` | better-auth team membership; org-scoped |
| `teamSettings` | org-scoped settings, checked by org role |
| `threadKnowledge` | link rows with no owner column; every access follows a thread access check |
| `triggerExecutions` | no owner column; every access follows the parent trigger's owner check |
| `verification` | better-auth verification tokens |

## Procedures

| procedure | kind | builder | resources | ownership check | status |
| --- | --- | --- | --- | --- | --- |
| `acp_functions.getHostSession` | query | authQuery | acpSessions, persistentStreams | row.userId == caller AND row.threadId == arg | ok — new; a stranger's or non-host thread id answers null; no device id of anyone else, no path; `lastEndReason` is read off the caller's own last stream |
| `acp_functions.listHostSessions` | query | authQuery | acpSessions | caller-scoped (ctx.user) | ok — new; labels, status and the capability report only; paths never reach the backend |
| `acp_functions.getThreadCapabilities` | query | authQuery | threads, acpSessions | `resolveThreadReadAccess` (owner or live grant, unlocked); on the host branch only, AND session.userId == caller | ok — new; a stranger's, locked, public-only or missing thread answers null; a host thread is never shared, so its report is the owner's alone; the local-browser answer reads only the owner's own endpoints, a grantee gets the cloud declaration |
| `acp_remote.answerHostPermission` | mutation | authMutation + RL | threads, persistentStreams, persistentChunks, acpSessions, deviceCalls | thread.userId == caller AND runner host; the request must be waiting in the thread's live stream; the option must be one the agent offered of kind allow-once or reject-once | ok — new; queues a signed `acp_permission_answer` the computer checks again (first answer wins, "always" refused in Rust); never an option the agent did not offer; chat text cannot reach it |
| `acp_remote.cancelHostTurn` | mutation | authMutation + RL | threads, persistentStreams, acpSessions, deviceCalls | thread.userId == caller AND runner host | ok — new; ends the caller's own live host stream, withdraws a prompt the computer has not acknowledged and queues a signed `acp_cancel`; a stranger's or cloud thread id is NOT_FOUND |
| `acp_remote.getHostPendingPermissions` | query | authQuery | threads, persistentStreams, persistentChunks | thread.userId == caller AND runner host | ok — new; the owner's thread only (anyone else gets an empty list); lists only allow-once and reject-once options, no "always" |
| `acp_remote.getProjectRunnerDefault` | query | authQuery | projects, devices, userSettings | project readable by the caller (owner, or a member of its organization); the runner comes from the project row (personal) or the caller's own settings (organization), and is returned only while the device is the caller's, paired, still offers the pair and may be used in the project (`devices/lib/scope.ts`) | ok — new; returns the computer, agent and folder id the caller's last host thread in the project used (the web picker does not read it yet); never another member's default; a stale one is null |
| `acp_remote.setHostOption` | mutation | authMutation + RL | threads, acpSessions, deviceCalls | thread.userId == caller AND runner host; the option and the value must be listed in the agent state the session row holds; a mode is never changed from here (a call with no option id, or naming an option whose category is `mode` in any letter case, is refused with BAD_REQUEST, and the computer refuses it again); one open change per thread | ok — new; queues a signed `acp_set_config` the computer checks again and the agent answers; the call names the session, the option and the value only, so it carries no text; an unpaired or offline device, an ended session and a second change in flight are refused with a reason; a stranger's or cloud thread id is NOT_FOUND |
| `acp_remote.startHostSession` | mutation | authMutation + RL | devices, acpSessions, threads, deviceCalls | device.userId == caller; the (agent, folder) pair must be in the device's signed `acpOffers`; claim-once `host-start` | ok — new; creates the caller's own thread and session (filed under a project only when the caller may write to it and the computer may be used in it, the client's project choice never trusted; a computer limited to some projects refuses a start in none of them, marked `HOST_START_OUT_OF_SCOPE`; and then remembers the pair there once the agent opens; a personal project only for its owner) and queues a signed `acp_start` the computer refuses unless the user approved the pair in its local window; no path or command line is ever in the call |
| `admin_audit_log.getAuditLogEntry` | query | adminQuery | auditLog | admin role | ok |
| `admin_audit_log.getAuditLogs` | query | adminQuery | auditLog | admin role | ok |
| `admin_audit_log.getAuditLogStats` | query | adminQuery | — | admin role | ok |
| `admin_cleanup.executeCleanup` | action | adminAction | — | admin role | ok |
| `admin_cleanup.getCleanupConfig` | query | adminQuery | cleanupConfigs | admin role | ok |
| `admin_cleanup.getShardFootprint` | action | adminAction | — | admin role; reads each shard through internal `measureShardPage` and returns counts only: totals, a breakdown by thread group and age band, and the largest thread and shard sizes as bare numbers (no thread id or shard key) | ok |
| `admin_cleanup.listCleanupLogs` | query | adminQuery | cleanupLogs | admin role | ok |
| `admin_cleanup.previewCleanup` | query | adminQuery | cleanupConfigs | admin role | ok |
| `admin_cleanup.updateCleanupConfig` | mutation | adminMutation | cleanupConfigs | admin role | ok |
| `admin_gateway_analytics.getGatewayAnalytics` | action | adminAction | — | admin role | ok |
| `admin_gateway_analytics.getProviderCacheReadingsForAdmin` | action | adminAction | — | admin role; the gateway checks the caller against `GATEWAY_ADMIN_USER_IDS` again; token counts by hour and model only, no user or thread | ok |
| `agent_branches.editAssistantReply` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `agent_branches.switchBranch` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `agent_document_history.getVersion` | query | query | documents, threads | identity (self-resolved); thread read grant from the primary (owner or member; lock proof) when a thread id is given, else the author under their read grant; the version is read past RLS once admitted | ok |
| `agent_document_history.listVersions` | query | query | documents, threads | identity (self-resolved); thread read grant from the primary (owner or member; lock proof) when a thread id is given, else the author under their read grant; the versions are read past RLS once admitted | ok |
| `agent_documents.getDocument` | query | query | documents | identity (self-resolved); with a thread id, its read grant (owner or member; lock proof) and the document of that thread; without one, the author's own document under the author's read grant | ok |
| `agent_documents.getDocumentByMessage` | query | query | — | identity (self-resolved); row.userId == caller | ok |
| `agent_documents.getDocumentsByThread` | query | query | threads | identity (self-resolved); thread read grant (owner or member; lock proof) | ok |
| `agent_documents.updateDocument` | mutation | authMutation | documentVersions, documents, threads | identity (self-resolved); row.userId == caller, and the document's own thread's write grant from the primary (owner or the author's grant); the thread id routes the call only | accepted — author with the write grant; no rate limit, `v.any()` commit/contentJson (low) |
| `agent_messages.listMessagesByThreadId` | query | query | — | thread access (owner/grant); identity (self-resolved) | ok |
| `agent_projects.getProject` | query | query | projects | identity (self-resolved); row.userId == caller | **fixed** (low) — owner-only; public projects are served by the gallery projection |
| `agent_projects.listPinnedProjects` | query | query | projects | identity; org membership | **fixed** (high) — org branch requires membership |
| `agent_projects.listProjects` | query | query | — | identity; org membership | **fixed** (high) — org branch requires membership — any org's projects (context, share tokens) were listable |
| `agent_projects.listThreadsByProject` | query | query | projects | identity (self-resolved); row.userId == caller | ok |
| `agent_streams.list` | query | query | threads | thread access (owner/grant) | **fixed** (medium) — `isPublic` no longer grants raw stream rows |
| `agent_streams.listDeltas` | query | query | streamingMessages, threads | thread access (owner/grant) | **fixed** (medium) — `isPublic` no longer grants raw deltas |
| `agent_thread_lock.changeThreadPasscode` | mutation | authMutation | threadPasscodes, threads | refused while impersonating; owner only (`requireOwnedThreadIgnoringLock`); identity (self-resolved); rate limit `threadLock/unlock`; current passcode verified, failures counted on the row | ok — a wrong passcode is a result, so the failure count commits |
| `agent_thread_lock.enableThreadLock` | mutation | authMutation | threadPasscodes, threads, threadAccess | refused while impersonating (a lock withdraws the guest link and held notes); owner only; refuses a shared or public chat; rate limit `threadLock/unlock` | ok — the passcode is hashed (PBKDF2-SHA256, 600k, per-row salt) and never stored |
| `agent_thread_lock.lockThread` | mutation | authMutation | threadPasscodes, threads | refused while impersonating (a lock withdraws the guest link and held notes); owner only; rotates the epoch so every outstanding proof stops working | ok |
| `agent_thread_search.searchThreadsByMeaning` | action | authAction + RL | threads, embeddings_1024 | identity (self-resolved); vectors searched under the caller's user key only; threads re-read and kept only when owned, not deleted, not temporary and not locked; optional `archivedOnly` only narrows the caller's own results; throws `FORBIDDEN` (`data.code` `MEANING_SEARCH_REFUSED`) before any embedding or vector read when the caller's model rules refuse the embedding model | ok |
| `agent_thread_lock.removeThreadPasscode` | mutation | authMutation | threadPasscodes, threads | refused while impersonating; owner only; needs the passcode; rate limit `threadLock/unlock` | ok |
| `agent_thread_lock.unlockThread` | mutation | authMutation | threadPasscodes, threads | owner only, impersonating admin included (it changes nothing about the chat and only proves the passcode for reading); rate limit `threadLock/unlock`; per-chat backoff from the 5th failure, capped at 1 h | ok — returns a 30-minute proof bound to the current epoch |
| `agent_threads.getChildThreads` | query | query | threadRelationships, threads | identity (self-resolved); row.userId == caller | ok |
| `agent_threads.getTemporaryThread` | query | query | temporaryThreads, threads | identity (self-resolved); row.userId == caller | ok |
| `agent_threads.getTemporaryThreads` | query | query | — | identity (self-resolved); row.userId == caller | ok |
| `agent_threads.getTemporaryThreadsByThreadIds` | query | query | threads | identity (self-resolved); row.userId == caller | ok |
| `agent_threads.getThread` | query | query | threads | thread access (owner/grant); identity (self-resolved) | ok |
| `agent_threads.getThreadListDataBatch` | query | query | — | identity (self-resolved); row.userId == caller | ok |
| `agent_threads.getThreadRelationship` | query | query | threadRelationships, threads | identity (self-resolved); row.userId == caller | ok |
| `agent_threads.getThreadUsage` | query | query | threads | identity (self-resolved); row.userId == caller | ok |
| `agent_threads.listPinnedThreads` | query | query | — | identity (self-resolved); row.userId == caller | ok |
| `agent_threads.listThreadOrders` | query | query | — | identity (self-resolved); row.userId == caller | ok |
| `agent_threads.listThreadsByUserId` | query | query | — | identity (self-resolved); row.userId == caller | ok |
| `agent_threads.searchThreadsByTitleAndSummary` | query | query | — | identity (self-resolved); row.userId == caller | ok |
| `agent_threads.searchThreadTitles` | query | query | — | identity (self-resolved); scoped to caller | ok |
| `agent_workflow_executions.get` | query | query | workflowExecutions | identity (self-resolved); row.userId == caller | ok |
| `agent_workflow_executions.listByProject` | query | query | projects | identity (self-resolved); row.userId == caller | ok |
| `auth_admin.banUser` | mutation | adminMutation | user | admin role; row.userId == caller | ok |
| `auth_admin.checkUserAdminStatus` | query | adminQuery | user | admin role | ok |
| `auth_admin.getAllUsers` | query | adminQuery | user | admin role | ok |
| `auth_admin.getDashboardStats` | query | adminQuery | user | admin role | ok |
| `auth_admin.getUserBanStatus` | query | adminQuery | user | admin role | ok |
| `auth_admin.grantAdminByEmail` | mutation | adminMutation | user | admin role | ok |
| `auth_admin.isCurrentUserAdmin` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `auth_admin.isImpersonating` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `auth_admin.listUserSessions` | query | adminQuery | session, user | admin role | ok |
| `auth_admin.logImpersonationStart` | mutation | adminMutation | user | admin role | ok |
| `auth_admin.logImpersonationStop` | mutation | adminMutation | user | admin role | ok |
| `auth_admin.revokeAdminByEmail` | mutation | adminMutation | user | admin role | ok |
| `auth_admin.revokeAllUserSessions` | mutation | adminMutation | session, user | admin role; row.userId == caller | ok |
| `auth_admin.searchUsers` | query | adminQuery | user | admin role | ok |
| `auth_admin.unbanUser` | mutation | adminMutation | user | admin role | ok |
| `auth_admin.updateUserRole` | mutation | adminMutation | user | admin role; row.userId == caller | ok |
| `auth_api_keys.createScopedApiKey` | action | authAction + RL | — | caller-scoped (ctx.user); refused to an API key, a guest, and while impersonating (a key carries no impersonation mark, so it would pass every impersonation guard) | ok |
| `auth_billing.getBillingInfo` | query | authQuery | — | caller-scoped (ctx.user) | **fixed** (low) — members get the plan and credit allowance only; contact e-mail, models and Creem ids are owner-only |
| `auth_billing.getMemberCredits` | query | authQuery | memberCredits | caller-scoped (ctx.user) | **fixed** (low) — another member's credits need owner/admin |
| `auth_billing.listMemberCredits` | query | authQuery | member, memberCredits, user | caller-scoped (ctx.user) | ok |
| `auth_billing.setMemberCreditOverride` | mutation | adminMutation + RL | memberCredits | admin role; org membership/role | **fixed** (medium) — now `adminMutation` (platform admin), org id explicit |
| `auth_billing.setOrganizationBillingTier` | mutation | adminMutation + RL | organization | admin role | ok — new; platform admin only (billing runs in a separate system) |
| `auth_billing.updateBillingSettings` | mutation | authMutation + RL | organization | caller-scoped (ctx.user) | **fixed** (medium) — owner sets contact e-mail and models only; tier/credits moved to `setOrganizationBillingTier` |
| `auth_functions.getAIUserPreferences` | query | query | — | identity (self-resolved); own row, ciphertext redacted | ok |
| `auth_functions.getCurrentUser` | query | query | — | identity (self-resolved); self | ok |
| `auth_functions.getSessionUserQuery` | query | query | — | identity (self-resolved); self | ok |
| `auth_functions.getPaidModelAccess` | query | authQuery | user, member, organization | caller-scoped (ctx.user); a boolean about the caller's own plan | ok — new |
| `auth_functions.getUserSettings` | query | query | — | identity (self-resolved); own row | ok |
| `auth_functions.hasPassword` | query | query | account | session; self | ok |
| `auth_functions.initializeUserSettings` | mutation | authMutation | userSettings | caller-scoped (ctx.user) | ok |
| `auth_functions.keepPersonalization` | mutation | authMutation + RL | userSettings | caller-scoped (ctx.user); FORBIDDEN while impersonating; CONFLICT unless `seen` matches every stored personalization field | ok — new; drops only `personalizationByImpersonator` from the caller's own row ("Keep as mine"); an own edit never clears it |
| `auth_functions.updateAIUserPreferences` | mutation | authMutation | — | identity (self-resolved); own row; BYOK RL | ok |
| `auth_functions.setSubAgentRole` | mutation | authMutation + RL | userSettings | caller-scoped (ctx.user); one role per call; a model the sub-agent rule refuses is refused | ok — new |
| `auth_functions.updateUserSettings` | mutation | authMutation | — | identity (self-resolved); input excludes userId | ok |
| `auth_setup_steps.setSetupStepSkipped` | mutation | authMutation + RL | userSettings | caller-scoped (ctx.user); one step id, applied to the stored list | ok — new |
| `auth_invitations.createInvitation` | action | adminAction | — | admin role | ok |
| `auth_invitations.listInvitations` | action | adminAction | — | admin role | ok |
| `auth_invitations.pruneInvitations` | action | adminAction | — | admin role | ok |
| `auth_invitations.revokeInvitation` | action | adminAction | — | admin role | ok |
| `auth_organization.checkSlug` | query | authQuery | — | none needed (boolean) | ok |
| `auth_organization.listOrganizations` | query | authQuery | — | org membership/role | ok |
| `auth_organization.listUserInvitations` | query | authQuery | invitation | caller-scoped (ctx.user) | ok |
| `auth_organization_policy.getOrganizationPolicy` | query | authQuery | organizationPolicies | org membership/role | ok — new; any member reads the active organization's policy (id from the verified session, never args); `null` for no organization or no policy |
| `auth_organization_policy.setOrganizationPolicy` | mutation | authMutation + RL | organizationPolicies | org membership/role | ok — new; active-organization owner only (the rule `updateBillingSettings` applies); document parsed by `parseOrganizationPolicy`, nothing invalid is stored |
| `auth_team.addTeamMember` | mutation | authMutation + RL | member, team, teamMember | caller-scoped (ctx.user) | **fixed** (medium) — org owner/admin or team admin; any org member could add anyone |
| `auth_team.createTeam` | mutation | authMutation + RL | team | caller-scoped (ctx.user) | ok |
| `auth_team.deleteTeam` | mutation | authMutation + RL | team, teamMember | caller-scoped (ctx.user) | ok |
| `auth_team.getMyTeams` | query | authQuery | team, teamMember | caller-scoped (ctx.user) | ok |
| `auth_team.getTeam` | query | authQuery | team, teamMember | caller-scoped (ctx.user) | ok |
| `auth_team.getTeamSettings` | query | authQuery | organization, team, teamMember, teamSettings | caller-scoped (ctx.user) | ok |
| `auth_team.leaveTeam` | mutation | authMutation + RL | team, teamMember | caller-scoped (ctx.user) | ok |
| `auth_team.listTeamMembers` | query | authQuery | team, teamMember | caller-scoped (ctx.user) | ok |
| `auth_team.listTeams` | query | authQuery | team, teamMember | caller-scoped (ctx.user) | ok |
| `auth_team.removeTeamMember` | mutation | authMutation + RL | team, teamMember | caller-scoped (ctx.user) | **fixed** (medium) — org owner/admin or team admin |
| `auth_team.setActiveTeam` | mutation | authMutation + RL | session, team, teamMember | caller-scoped (ctx.user) | ok |
| `auth_team.updateTeam` | mutation | authMutation + RL | team | caller-scoped (ctx.user) | ok |
| `auth_team.updateTeamMemberRole` | mutation | authMutation + RL | team, teamMember | org membership/role | ok |
| `auth_team.updateTeamSettings` | mutation | authMutation + RL | team, teamSettings | org membership/role | ok |
| `billing_checkout.createCheckout` | action | authAction + RL | payment_customers (`ctx.payments` facade) | `pro`: reference = caller's own user id, guests refused; `team`: active org, owner only (`billingOrganizationOf`; admins have `billing: read`), and the facade's `authorize` (`billing/authorize.ts`) re-checks the reference against the caller's own id or an owner `member` row; the paid webhook records the payer as `creemPurchaserId` (checkout metadata); `interval` only selects between two server-configured product ids, never a client-supplied one | ok — new; Pro is per user so one seat cannot cover an org |
| `billing_checkout.getBillingOptions` | query | authQuery | — | any signed-in user; returns only whether each plan's yearly product is configured (two booleans, no ids) | ok |
| `billing_checkout.getMyPlan` | query | authQuery | user | caller-scoped (ctx.user) — own row only | ok — new |
| `billing_checkout.getTeamPlansIPay` | query | authQuery | organization, member (count) | caller-scoped: organizations whose `creemPurchaserId` is the caller (indexed); returns name + member count only, for the delete-account warning | ok — new |
| `billing_checkout.openCustomerPortal` | action | authAction + RL | user, organization (customer id) | `user`: caller's own row; `organization`: active org owner AND the recorded purchaser (`creemPurchaserId`) — the org's Creem customer is the purchaser's own | ok — new; portal for the caller's own Pro or their org's Team only |
| `bots_functions.createBot` | mutation | authMutation + RL | bots | caller-scoped (ctx.user); model checked against the catalog; a permission mode or tool selection is refused while impersonating; a tool selection is capped and normalized, and must name servers by their stable key | ok |
| `bots_functions.deleteBot` | mutation | authMutation + RL | bots | row.userId == caller | ok |
| `bots_functions.keepBotInstructions` | mutation | authMutation + RL | bots | row.userId == caller (else NOT_FOUND); FORBIDDEN while impersonating; CONFLICT unless `seen` matches the stored name and instructions | ok — new; drops only `instructionsByImpersonator` ("Keep as mine"); an own edit never clears it |
| `bots_functions.listBots` | query | authQuery | bots | caller-scoped (ctx.user) | ok |
| `bots_functions.updateBot` | mutation | authMutation + RL | bots | row.userId == caller; model checked against the catalog; a permission mode or tool selection change is refused while impersonating; a tool selection is capped and normalized, and must name servers by their stable key | ok |
| `browser_live_view.getThreadBrowser` | query | authQuery | threads, threadAccess, threadAccessRevisions, browserSessions | `resolveThreadReadAccess` full (owner or live grant), checked at each read; a non-reader, a locked chat or a trashed one (to everyone, its owner included) answers `kind: "denied"`, no `unlockProof` taken; a reader with no browser running answers `kind: "none"`; both hold only the server clock `now` (so a client orders them against a live push) and, on `none`, a grantee's own `accessUntil` (their grant's end, as on `running`, so a client never shows the chat past it whichever answer is newest), never anything of the thread or its browser; every answer to someone who is not the owner carries `revision`, their own grant's revision as the read saw it (on a denial, the last one their grant had, from `threadAccessRevisions`, which a removal advances; none when they never had one or the chat was deleted for good), so a client drops a replica's read older than a removal; the owner's answers carry none; then the owner's session row past RLS (`systemDb`) | ok — new; returns only the page URL, when the browser is reaped and the server's clock (`now`, so a client tells a lapsed lease without reading again), never the provider session id or connect URL; `control` says only whether the lease is the caller's (`byYou`) and when it ends; with the optional `claim` input (a view's own claim), `byClaim` is true only when the caller holds the lease, it is not handed back, and that claim names it (or the claim a renewal replaces, `renewing`), so it says nothing about anyone else's lease; `claimIds`, only when the lease is the caller's: the public names of the claims naming it (a truncated SHA-256 of each claim, never a claim, which is the handle `keepControl`/`handBack` take), so the caller's other tab sees a takeover at once |
| `browser_live_view.openLiveView` | action | authAction + RL | threads, threadAccess, browserSessions | the same decision as `getThreadBrowser` (`getReaderBrowser`, one query): a non-reader or locked chat is refused (NOT_FOUND), no `unlockProof` taken; a trashed chat, or a closed, idle-past-reap, extension or unkept session, answers `ended` before the provider is asked; `controlled` while another person holds control (the card closes a view already open then, since the provider cannot revoke one) | ok — new; mints a read-only provider live view (connect deadline 60 s) with the platform token, which never leaves the server; the URL must be on the live view origin; nothing is stored or written |
| `browser_live_view.takeControl` | action | authAction + RL (`browser/liveView`; `browser/control` for a `leaseOnly` take, which mints nothing) | threads, threadAccess, browserSessions | FORBIDDEN while impersonating (the browser is signed in to the owner's sites); `claimControl` (internal mutation, one transaction): the same thread decision as `openLiveView`, grant from the primary, AND permission `write` or owner (a read-only grantee: FORBIDDEN; a non-reader or locked chat: NOT_FOUND); refused (`taken`) while another person holds control, (`held`, only with the optional `exclusive` input a phone sends) while another of the caller's own views holds it, not handed back (a lease its `renews` claim names, or whose `controlView` its `view` name matches, is its own; every claim writes `controlView`); with the optional `leaseOnly` input (the phone, which frames no view) nothing is minted and the answer carries no `url` or `connectBy`, and (`busy`) while an agent action holds the browser (`inUseHolds`, or `reapedHolds` for one on a browser the row reads as reaped); after the provider mints, the same decision is read again from the primary (`getReaderBrowser`): a grant removed or lowered, a lease handed back, taken over or lapsed, or a browser replaced meanwhile gets no URL | ok — new; writes only the `control` lease and, on a fresh claim, its count (`controlClaims`, which a frame read compares around its shot) (an opaque holder, HMAC-SHA256 of session id and caller id under `STORAGE_SIGNING_SECRET`, never the caller's id, since a collaborator's account deletion never reaches the owner's shard; a fresh `claim` per claim; 2 min idle) on the owner's session row past RLS; a deploy without that secret takes no lease (`unavailable`); mints an INTERACTIVE provider view with the platform token, returned only to the caller with the lease's `claim` (the view's handle for `keepControl`, `handBack`, `navigateInControl`), its public name `claimId`, and a `release` token for `POST /browser/release` (HMAC-SHA256 under `STORAGE_SIGNING_SECRET` over the thread owner's shard (the shard serving the claim, never the session row's `userId`, which names whoever opened the browser), the thread and that claim; absent on a deploy without the secret); a failed fresh claim is dropped only while its `claim` is current and not handed back, putting back an unread earlier hand back (`dropControlClaim`); a renewal keeps the claim it replaces as `renewing` while it mints, so the open view goes on, then drops it once the re-read passes (`settleControlClaim`) or makes it the claim again if the mint fails (ends the lease with the reason that view gave, handed back or left, if it closed meanwhile). A renewal that names the claim of the view it refreshes (optional `renews`, equal to the claim it replaced) and whose view closed meanwhile gets no URL either: `settleControlClaim` ends the lease the way that view closed, so a closed card never leaves the agent held off until the idle timeout; one naming no claim (another of the person's tabs taking over) settles as before. The provider cannot revoke a connected view: ending the lease stops `keepControl`/`navigateInControl` and lets the agent act, and the card must close the frame; a former holder who keeps it open still reaches the page until the browser goes |
| `browser_live_view.keepControl` | mutation | authMutation + RL (`browser/control`) | threads, threadAccess, browserSessions | FORBIDDEN while impersonating; the same decision (primary) AND write AND the lease's holder is the caller's (`controlHolder`), is the caller's `claim` (not an older tab's; while a renewal of theirs is minted, also the claim it replaces, `renewing`, until it settles), and has not lapsed | ok — new; only moves the caller's own lease's end forward and stamps the browser's activity (a person's view keeps it alive); `null` otherwise |
| `browser_live_view.handBack` | mutation | authMutation | browserSessions | the lease's holder is the caller's (`controlHolder`), is the caller's `claim` (an older tab of theirs never ends a newer tab's lease: one closing under `renewing` while a renewal is minted only records how it closed, `renewingEnded`, and the lease ends if that renewal fails or, when it is that view's own renewal, once it settles), and has not lapsed; a resend of a hand back that already landed (the lease's `claim` is the one passed, ended `handed_back` or `left`, holder the caller's) skips the lapse check; no thread decision (it only ends the caller's own lease), no rate limit; open while impersonating, so a lease can always be ended | ok — new; answers a boolean: `true` when that claim's lease is handed back now, also for such a resend, which writes nothing; `false` otherwise (no lease, another person's, another of the caller's tabs took over, lapsed, or a view closing under `renewing`), so it reveals nothing about a lease the caller does not hold; ends the caller's own lease and stamps the browser's activity (its idle window starts then), or, while the person's page still loads, at that navigation's deadline; no page can be opened on it after (`beginControlNavigation` refuses a handed-back lease) |
| `browser_live_view.navigateInControl` | action | authAction + RL (`browser/control`) | threads, threadAccess, browserSessions, aiUserPreferences | FORBIDDEN while impersonating (an opened page would be audited as the owner's); `beginControlNavigation` (internal mutation): the same thread decision (primary) AND write AND the caller holds the lease under the `claim` passed (or `renewing`, while a renewal is minted), not handed back, with no page of theirs still loading; the URL passes `validateDomain` with the thread OWNER's browser setting (off refuses) and domain lists, then the renderer's own SSRF guard on every request including redirects (the lists are not a boundary for a person, who can follow any link in the view) | ok — new; navigates the thread's browser through the renderer; `logAction` records the audit row (the address typed as `target`, `actor` `owner` or `collaborator`, never a user id, read only by the session owner through `getBrowserActions`) on the session the navigation began on, and a browser the renderer replaced or closed (which ends the lease), never the person's page on the session row; answers `closed` when that row was closed or moved to another browser meanwhile, or the renderer opened the page in a new browser; the page hold (`navigatingUntil`) outlasts the renderer call, which is cut off before the hold ends and not sent once it has |
| `browser_frame.readBrowserFrame` | action | authAction + RL (`browser/frame`) | threads, threadAccess, browserSessions | the same decision as `openLiveView` (`getReaderBrowser`, grant from the primary): a non-reader or locked chat is refused (NOT_FOUND), no `unlockProof` taken; a trashed chat, or a closed, idle-past-reap, extension or unkept session, answers `ended` before the renderer is asked; `controlled` while another person holds control (they may be typing a password); after the shot the same decision is read again, and a grant removed, a browser replaced or taken over by another person meanwhile gets no frame | ok — new; a JPEG of the viewport (capped at `MAX_FRAME_BASE64`), its size and the server's clock, never the provider session id, the page URL or title (the status carries the URL); the renderer only reconnects to the row's browser (`reconnectOnly`: a reaped one answers `ended` and nothing is launched), and nothing is written: no activity stamp, no hold, no audit row, so a watching client never holds the agent off and never moves the row's idle clock (once the row reads the browser as reaped, the read answers `ended` without asking the renderer) |
| `browser_human_check_card.getHumanCheck` | query | authQuery | threads, threadAccess, threadAccessRevisions, browserHumanChecks | `resolveThreadReadAccess` full (owner or live grant), checked at each read; a locked or trashed chat or a non-reader answers `kind: "none"` with only the server clock `now` (one answer for all of them, so it tells nothing apart); a full reader of the thread whose ask id is of another thread or of no ask (a branched chat's copied result) gets `kind: "elsewhere"` with `now` and their own grant's `accessUntil` (the same for both, so it tells nothing of the other thread); every answer to someone who is not the owner carries their own grant's `revision`, as on `getThreadBrowser`; then the owner's ask row past RLS (`systemDb`), read by this thread's unique key for the result's `site` and reply `run` (`by_threadId_site_run`, one row at most) and kept only when its id is the result's, never by id alone, so another thread's row never enters the live read set | ok — new; returns only the ask's site (the host the agent's browser was on), its state (`open`, `done`, `declined`, `expired` once an unanswered ask is older than `HUMAN_CHECK_HAND_BACK_WINDOW_MS`), `canResolve` (open, write permission or owner, not impersonating), `expiresAt`, a grantee's `accessUntil` (the grant's end, so a live answer is not shown past it) and the server clock `now`; never the browser's session id, connect URL or anything typed |
| `browser_human_check_card.resolveHumanCheck` | mutation | authMutation + RL (`browser/control`) | threads, threadAccess, browserHumanChecks | FORBIDDEN while impersonating (the answer acts for the owner's browser), like taking control; the same thread decision with the grant from the primary AND permission `write` or owner, and the ask must be that thread's on the named `site` and `run`, read by that thread's unique key (else FORBIDDEN) | ok — new; sets `resolution` (`done` or `declined`) and `resolvedAt` once on the owner's ask row past RLS, in one transaction: an answered or expired ask is left as it is and reported (`changed: false`), so of two answers at once one wins; a decline is told to the agent for the rest of that reply (the run's own row: a navigate to the site is refused, and any result on it says so), and a later reply may ask again; the agent reads the answer only through internal queries (`humanCheckAnswer`) |
| `changelog_functions.getChangelogs` | action | publicAction | — | none (public) | accepted — public by design; cached with a module cooldown |
| `chat_agent_switch.switchThreadAgent` | action | authAction + RL | threads, messages, idempotencyClaims | thread WRITE grant (`requireThreadPermission`, the right a collaborator has to pick a send's model), checked in `planAgentSwitch` and again in `commitAgentSwitch`, the only two internal functions it calls (both take the caller's `userId` from `ctx.user`, never from args); an enabled, paid-plan-checked chat model only; refused while a reply streams, and on bot, group and media threads; a switch to or from a coding agent on a paired computer (`acp_switch.commitHostSwitch`, the one other internal function it calls, taking the caller's `userId` from `ctx.user`) is the OWNER's alone (a write grant is not enough), needs the (agent, folder) pair in the target computer's own `acpOffers` (written only from its signed manifest, so a switch creates no consent) and that computer online and the caller's, never summarises or charges, and makes a new `continuation`-linked thread when the runner changes (cloud to host, host to cloud) while the source stays untouched, or opens the next session in the same thread (host to host); the handoff is built from the thread's own rows and a summary through the gateway before anything is written, after the plan has read the daily allowance and `beginSwitchSummary` has taken a per-thread claim and counted the call against its own rate limit; one mutation takes the claim-once on the caller's `clientId`, charges the round (`chargeRound`) and writes the divider through `agent/table-writes.ts`, refusing a path that moved since the plan | ok |
| `chat_agent_switch.previewAgentSwitch` | query | authQuery | threads, messages | same write-grant and refusal checks as the switch; read only, returns token estimates for the confirm step | ok |
| `chat_context_reset.clearContext` | action | authAction + RL | threads, messages, acpSessions | thread WRITE grant (`gateThreadAction`), then the owner alone (`requireThreadPermission` in the internal mutation, which takes the caller's `userId` from `ctx.user`); refused while a reply streams, and on group chats. A coding-agent thread clears through `acp_switch.clearHostSession` (the owner alone, the same agent, folder and computer, a new session in the same thread, the session it cleared ended). Writes only the reset row and the thread flag; no model call, no charge | ok |
| `chat_ask_user.answerAskUser` | mutation | authMutation + RL | toolApprovalRuns, threads | thread owner only (as `respondToToolApproval`); the request must be an `askUser` call on the latest turn | ok |
| `chat_request_secret.answerSecretRequest` | mutation | authMutation + RL (`chat/stream`; `byok/save` for a provider key) | toolApprovalRuns, threads, requestedSecrets | thread owner only (as `respondToToolApproval`); the request must be a `requestSecret` call on the latest turn; the value is bound to the destination in that call's stored input and capped for it, and for an MCP header to the server's address as it is when the answer arrives (the card's `expectedUrl`, required, must equal it or the save is refused and nothing is stored); encrypted before it is written, owner-scoped by RLS, and returned to no one — a request denied because its pause was abandoned (Stop, or a new message) is refused with `TOOL_REQUEST_ABANDONED` and stores nothing; the run resumes with an opaque reference. The consumers (`consumeSecret*`) are internal: the agent's tool passes the run's own user and thread | ok — new |
| `chat_autocomplete.suggestCompletion` | action | authAction + RL | userSettings | caller-scoped (ctx.user); refuses unless the caller's own opt-in setting is on; the draft comes from the caller and is sent to the utility model as JSON data; reads no thread | ok |
| `chat_aside.askAside` | action | authAction + RL | threads, messages, persistentStreams, persistentChunks | thread READ gate (a locked chat needs its `unlockProof`; no grant answers not-found); read-only snapshot of the thread's active path through an internal query that runs after the gate; a coding-agent thread sends the question alone, never its messages; a thread on a custom endpoint the caller cannot reach (deleted, a collaborator's account, or `local-browser`) is REFUSED, never rerouted to a hosted model; the daily text quota is charged only right before the model call, at the caller's tier, on the shard the call names (the thread owner's for a collaborator, as `/chat/start`); returns an HMAC token (`STORAGE_SIGNING_SECRET`) over (userId, threadId, question, answer); nothing is written to the thread | ok |
| `chat_aside.addAsideToThread` | mutation | authMutation + RL | messages, threads, idempotencyClaims | thread WRITE gate (a locked chat needs its `unlockProof`) AND thread.userId == caller: the text becomes an assistant row that later runs read as the model's own, so a write-grant collaborator is refused (as `saveLocalTurn` does) AND the answer must carry the token `askAside` signed for exactly this (userId, threadId, question, answer), so the owner cannot post free text; worker threads refused; refused (CONFLICT) while a live (unexpired) reply is running; once per `entryId` (claim-once, taken after every other check; a repeat answers `ASIDE_ALREADY_ADDED`); writes ONE assistant row marked `agentName` "Side question" and opening with that heading; text capped | ok |
| `chat_compaction.compactThread` | action | authAction + RL | threads, messages, persistentStreams, threadContextSummaries, idempotencyClaims | thread WRITE gate (a locked chat needs its `unlockProof`; no grant answers not-found) AND thread.userId == caller, checked again inside the claiming mutation (`not_owner`): the summary it stores becomes the history later runs read as the thread's, so a write-grant collaborator is refused; deleted, temporary, locked, stateless, host-run and group threads are refused (`unavailable`); refused while a live (unexpired) reply is running (`busy`); the cut is claim-once (`thread-compaction` scope) and released when the model call fails; the daily text quota is charged only right before the first model call; stores a `threadContextSummaries` row (`kind: "compact"`) with the untrusted-source taint of the rows it folded; never changes or deletes a message | ok |
| `chat_compaction.getCompactionStatus` | query | authQuery | threads, messages, threadContextSummaries | thread READ gate (a locked chat needs its `unlockProof`; no grant answers not-found); read-only estimate of the next request's tokens, the newest row's time and the standing compaction's time; `canCompact` is true only for the owner of a thread that keeps history; not live (read on demand) | ok |
| `chat_import_functions.cancelImportJob` | mutation | authMutation | chatImportJobs | row.userId == caller | ok |
| `chat_import_functions.restartImportJob` | mutation | authMutation + RL | chatImportJobs | row.userId == caller; only the caller's newest import, if it is a failed, uncancelled job that still holds its kept file (`isRestartable`), and no import already processing | ok |
| `chat_import_functions.getImportStatus` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `chat_import_functions.startImportJob` | mutation | authMutation + RL | chatImportJobs | key rebuilt under the CALLER's CHAT staging prefix from `uploadId` (`uploads/<userId>/<uploadId>`) — never caller-chosen, so a reference-media upload cannot be named; the read (`steps.ts#processImportFile`) asserts chat JSON within the document cap before reading | **fixed** (high) — any r2Key was read and then deleted; later a `files` row the caller owned, now ownership by construction (`lib/upload-route.ts`) |
| `chat_composite.getThreadListData` | query | liteAuthQuery | — | caller-scoped (ctx.user) | ok |
| `chat_composite.getThreadPaneState` | query | liteAuthQuery | threads | delegated access (`resolveThreadReadAccess`): a non-owner (grantee, or any viewer of an unlocked shared/public thread) gets the title (redacted as `getThread`); goal, relationship and child threads are owner-only (null / []); a locked chat shows the stub title and needs its `unlockProof` for any content | ok |
| `chat_composite.getThreadWithData` | query | liteAuthQuery | threads | thread access (owner/grant) | ok |
| `chat_rate_limit_retry.retryRateLimitedRun` | mutation | authMutation + RL | persistentStreams | thread access (owner/grant, write), as `abortThreadStream`; resumes only a stream of that thread that is paused on a rate limit | ok |
| `chat_resume.latestResumableThread` | query | liteAuthQuery | — | caller-scoped (ctx.user), reads only the caller's own threads | ok |
| `chat_custom_providers.deleteCustomProvider` | mutation | authMutation + RL | — | caller-scoped (ctx.user) | ok |
| `chat_custom_providers.listCustomProviders` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `chat_custom_providers.probeCustomProvider` | action | authAction + RL | — | caller-scoped (ctx.user) | ok |
| `chat_custom_providers.saveCustomProvider` | mutation | authMutation + RL | aiUserPreferences | caller-scoped (ctx.user) | ok |
| `chat_follows_functions.getThreadFollow` | query | authQuery | threadFollows, threads | thread access (owner/grant, read; `requireThreadPermission`) | ok |
| `chat_follows_functions.setThreadFollow` | mutation | authMutation + RL | threadFollows, threads | thread access (owner/grant, read); row is the caller's own | ok |
| `chat_functions.abortStreamByMessageId` | mutation | authMutation | threads | thread access (owner/grant) | ok |
| `chat_functions.abortThreadStream` | mutation | authMutation + RL | threads | thread access (owner/grant, write) | ok |
| `chat_functions.branchThread` | action | authAction + RL | threads | row.userId == caller | ok |
| `chat_functions.convertTemporaryToPermanent` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `chat_functions.createExtensionPairing` | mutation | authMutation + RL | — | caller-scoped (ctx.user) | ok |
| `chat_functions.createThread` | mutation | authMutation + RL | projects, teamMember | org membership/role; row.userId == caller; botId must be a bot the caller owns; the new chat takes the bot's permission mode, except `full` while impersonating | **fixed** (low) — organizationId must be the active org |
| `chat_functions.createThreadRelationshipPublic` | mutation | authMutation + RL | threads | row.userId == caller (both ends); always writes a `comparison` link (a request naming no type too), never `branch`, `side` or `continuation` (the server's own records of a copy, which the past-chat search trusts) | **fixed** (critical) — both threads must be the caller's; a link to a stranger's thread was a read grant on it |
| `chat_functions.currentSentPrompt` | query | authQuery | messages, threads | row.userId == caller (one message read by id via `typedPromptRow`, the search's server-only row shape; returns its current typed words (`typedText`) and not-typed mark only when it is the caller's own typed prompt in their own thread that is not locked, trashed, deleted for good (`deletingAt`) or temporary, else null) | ok |
| `chat_functions.deleteThread` | mutation | authMutation + RL | threads | refused while impersonating; row.userId == caller; the public API route (`DELETE /api/v1/threads/{id}`) refuses a host-run thread with 409 before calling it | ok |
| `chat_functions.deleteThreads` | mutation | authMutation + RL | — | refused while impersonating (the whole call); row.userId == caller | ok |
| `chat_functions.generateSummary` | action | authAction + RL | threads | thread access (owner/grant) | **fixed** (low) — write access (it overwrites the summary) |
| `chat_functions.getAllThreadRelationships` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `chat_functions.getAnonymousMessageLimit` | query | publicQuery | — | identity (self-resolved) | accepted — public by design; caller's own counter |
| `chat_functions.getBrowserActions` | query | authQuery | browserActions | row.userId == caller | ok — returns `actor`: whether the owner or a collaborator in control did an action (absent: the agent), to the session's owner only |
| `chat_functions.getBrowserExtensions` | query | authQuery | browserExtensions | caller-scoped (ctx.user) | ok |
| `chat_functions.getBrowserSession` | query | authQuery | threads | row.userId == caller | ok |
| `chat_functions.getBrowserSettings` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `chat_functions.getCachedFollowupSuggestions` | query | authQuery | threads | thread access (owner/grant) | ok |
| `chat_functions.getChildThreads` | query | authQuery | threads | row.userId == caller | **fixed** (high) — children filtered to the caller's own |
| `chat_functions.getFullThreadForExport` | query | authQuery | threads | row.userId == caller | **fixed** (critical) — parent messages read only when the caller owns the parent |
| `chat_functions.getMessageRateLimit` | query | optionalAuthQuery | — | caller's own counter | ok |
| `chat_functions.getPinnedThreads` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `chat_functions.getStreamingThreadIds` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `chat_functions.getTemporaryThreads` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `chat_functions.getThread` | query | optionalAuthQuery | threads | thread access (owner/grant) | ok |
| `chat_functions.getThreadMessages` | query | authQuery | threads | thread access (owner/grant) | ok |
| `chat_functions.getThreadOrders` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `chat_functions.getThreads` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `chat_functions.getThreadTemporaryStatus` | query | liteAuthQuery | threads | row.userId == caller | ok |
| `chat_functions.getThreadUIMessages` | query | liteAuthQuery | threads | thread access (owner/grant) | ok |
| `chat_functions.getToolOutput` | query | liteAuthQuery | threads | full access only (owner/grant, not redacted or locked); row must belong to the thread | ok |
| `chat_functions.listMCPToolsMeta` | action | authAction + RL | — | caller-scoped (ctx.user) | **fixed** (medium) — SSRF guard on saved server URLs |
| `chat_functions.makeThreadTemporary` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `chat_functions.pinThread` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `chat_functions.revokeExtension` | mutation | authMutation + RL | — | caller-scoped (ctx.user) | ok |
| `chat_functions.searchMessages` | query | authQuery | — | thread access (owner/grant); row.userId == caller | ok |
| `chat_functions.searchSentPrompts` | query | authQuery | messages, threadRelationships, threads | row.userId == caller (the caller's own rows of the `typed_text_search` index via `typedTextSearch`, which drops locked threads and returns the search's server-only row shape, never the client message doc (`typedText` is not in `vMessageDocFields`; `publicMessage` strips it from every message read); trashed, deleted-for-good (`deletingAt`), temporary and other people's threads dropped via `getThreadInternal` + `isThreadLocked` + `deletingAt` + `isTemporary`; `threadRelationships` read by those own thread ids, owner-policed, at most `SENT_PROMPT_LINEAGE_READS` per search, only to list a branch's copied prompt once) | ok |
| `chat_functions.searchThreads` | query | liteAuthQuery | — | caller-scoped (ctx.user) | ok |
| `chat_functions.softDeleteThread` | mutation | authMutation + RL | threads | refused while impersonating (trashing withdraws the guest link and held notes); row.userId == caller | ok |
| `chat_functions.terminateBrowserSession` | mutation | authMutation + RL | — | row.userId == caller | ok |
| `chat_functions.testMCPServerConnection` | action | authAction + RL | — | caller-scoped (ctx.user) | **fixed** (medium) — SSRF guard (`assertSafeMcpUrl`) on the URL |
| `chat_functions.undoDeleteThread` | action | authAction + RL | threads | refused while impersonating; row.userId == caller (checked before the drain and the restore, which run as separate transactions) | ok |
| `chat_functions.unpinThread` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `chat_functions.updateBrowserSettings` | mutation | authMutation + RL | aiUserPreferences | caller-scoped (ctx.user) | ok |
| `chat_functions.setBrowserClickMode` | mutation | authMutation + RL | aiUserPreferences | caller-scoped (ctx.user) | ok — new; chooses how the caller's agent clicks (`browserClickMode`); a real-click mode (`pointer`, `all`) is refused while impersonating (`refuseImpersonation`), going back to `page` is not |
| `chat_functions.updateThread` | action | authAction + RL | threads | thread access (owner/grant); a `status` change (archive, which withdraws the guest link and held notes, or unarchive) is refused while impersonating | accepted — admin grantees may edit by design |
| `chat_functions.regenerateThreadTitle` | action | authAction + RL | threads | admin access (owner), as the rename | overwrites the title and bills the requester, as the summary does; refuses a locked, a host-run and a deleted thread |
| `chat_functions.updateThreadDictationLanguage` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `chat_functions.updateThreadLanguage` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `chat_functions.updateThreadMode` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `chat_functions.updateThreadOrder` | mutation | authMutation + RL | — | row.userId == caller | ok |
| `chat_functions.updateThreadVisibility` | mutation | authMutation + RL | threads | row.userId == caller | **fixed** (low) — share token minted server-side; the caller-chosen one is gone |
| `chat_functions.validateThreadExists` | query | optionalAuthQuery | threads | row.userId == caller | ok |
| `chat_group_functions.createGroupChat` | mutation | authMutation + RL | threads | skill access | ok |
| `chat_goals_functions.clearPinnedGoal` | mutation | authMutation + RL | threads | row.userId == caller (requireOwnedThread, lock proof); refused while impersonating | ok — new |
| `chat_goals_functions.getPinnedGoal` | query | authQuery | threads | row.userId == caller, else null; locked chat needs the read gate's proof | ok — new |
| `chat_goals_functions.getThreadGoal` | query | authQuery | threads, threadGoals | thread read gate (lock proof); goal row.userId == caller | ok |
| `chat_goals_functions.setPinnedGoal` | mutation | authMutation + RL | threads | row.userId == caller (requireOwnedThread, lock proof); refused while impersonating | ok — new |
| `chat_group_functions.createGroupChatFromTemplate` | mutation | authMutation + RL | threads, skills, userSkills, skillStats, skillHistory | caller-scoped (ctx.user): template is a server-side constant; persona skills are read/created only under the caller's own `userId` (free-plan skill limit applied), then the same skill-access gate as `createGroupChat` | ok — new |
| `chat_group_functions.getGroupChat` | query | authQuery | threads | thread access (owner/grant) | ok |
| `chat_group_functions.listGroupCandidates` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `chat_group_functions.stopGroupTurn` | mutation | authMutation + RL | threads | thread access (owner/grant) | ok |
| `chat_group_functions.updateGroupChat` | mutation | authMutation + RL | threads | skill access; row.userId == caller; adding participants to a host-run thread is refused | ok |
| `chat_link_preview.getLinkPreview` | action | authAction + RL (on cache miss) | actionCache | no per-user data: public page metadata keyed by URL; SSRF guard (`validateDomain` per redirect hop, `fetchWithTimeout`), 5s deadline, 256 KB body cap | ok |
| `chat_local_models.saveLocalTurn` | mutation | authMutation + RL | messages, threads | caller-scoped (ctx.user); the prompt is saved marked as not typed (`lib/not-typed-text.ts`) when it names a `draftFrom`, an admin is impersonating or a browser extension's grant sends it, and an edit keeps the mark of the prompt it replaces | ok |
| `chat_mcp_registry.listMcpRegistryServers` | action | authAction + RL | — | fixed public registry | ok |
| `chat_guest_links.createGuestLink` | mutation | authMutation + RL | threads, threadGuestLinks, threadGuestMessages, shardRoutes | refused while impersonating; thread OWNER only (`requireOwnedThread` with no unlock proof, so a locked chat is always refused; a grantee is refused); locked, trashed, temporary, archived, host-run and worker threads refused; refuses while notes wait unless `discardWaiting`; each refusal names its reason in `data.code` (`GUEST_LINK_NOT_ALLOWED`, `GUEST_NOTES_WAITING`; the review procedures `GUEST_NOTE_GONE`, `GUEST_LINK_ENDED`, `GUEST_NOTE_BEING_SENT`); replaces any earlier link, whose routes go in a job after the write commits; the token is returned once (with the link's id, which is not secret) and only its hash is stored | ok |
| `chat_guest_links.dismissHeldGuestMessage` | mutation | authMutation + RL | threadGuestMessages, threadGuestLinks, threads, idempotencyClaims | refused while impersonating; row.userId == caller and thread OWNER (locked chat needs its proof); live link; deletes a HELD note only; a sent note is kept and answered `sent`, one being sent is refused. A send with no record past its 5-min lease is first settled: marked sent when its tagged message is in the thread, freed otherwise | ok |
| `chat_guest_links.getGuestLink` | query | authQuery | threads, threadGuestLinks, threadGuestMessages | thread OWNER only (locked chat needs its proof); never returns the link token; returns the link's id (not secret) | ok |
| `chat_guest_links.getGuestView` | action | publicAction | shardRoutes → threadGuestLinks, threadGuestMessages (owner shard) | link token + the browser's guest token (both stored as hashes, compared in constant time) | accepted — public by design; returns only the guest's own messages and their status, nothing of the thread. Unknown, lapsed and unbound links answer `null` alike; per-IP limit and a limit per link and presented guest token |
| `chat_guest_links.postGuestMessage` | action | publicAction | shardRoutes → threadGuestLinks, threadGuestMessages, idempotencyClaims (owner shard) | link token; the first browser binds the link with the token it names (64 hex, else a server-minted one) and must present it afterwards; stored as a hash, compared in constant time | accepted — public by design; its only effect is one HELD row (text capped, held and total rows per link capped, link 24 h); it schedules nothing and reaches no model. Refused on a deleted, archived, temporary, locked, host-run or worker thread. A `requestId` retry (`guest-post` claims, after the browser check) writes no second note and no second charge; the same id with other text is refused. Per-IP limit, and a per-link limit charged on the owner's shard only after the browser check |
| `chat_guest_links.revokeGuestLink` | mutation | authMutation + RL | threads, threadGuestLinks, threadGuestMessages, shardRoutes | refused while impersonating; thread OWNER only (works on a locked chat, so the owner can always withdraw); deletes no waiting note the owner did not confirm by id (`confirmedNotes`, none by default; the ids are only compared with the thread's own notes): with one unconfirmed, refused as `GUEST_NOTES_WAITING` carrying the count now waiting, nothing deleted; names the link it means (`linkId`): a live link that is not that one (replaced in another tab) is refused as `GUEST_LINK_ENDED`, nothing deleted; the reads and the delete are one transaction; routes go in a job after the write commits | ok |
| `chat_guest_links.sendHeldGuestMessage` | mutation | authMutation + RL | threadGuestMessages, threadGuestLinks, threads, idempotencyClaims | refused while impersonating; row.userId == caller and thread OWNER (locked chat needs its proof); live link; returns a HELD note's text to the owner's client; a sent note is answered `sent`, one being sent is refused; writes nothing but the settle of a lapsed send (as Dismiss). The text reaches a model only through `/chat/start` with `guestMessageId`, marked as guest text, which marks the note sent and refuses a session an admin is impersonating with (403 `GUEST_NOTE_IMPERSONATING`) | ok |
| `chat_pins_functions.createDocumentPin` | mutation | authMutation + RL | threadPins, threads, documents | thread gate (read, grant read from the primary) + document of that thread | ok — one pin per user and document; the thread gate runs for every caller |
| `chat_pins_functions.createPin` | mutation | authMutation + RL | threadPins, threads | caller-scoped (ctx.user) | accepted — writes only the caller's own rows |
| `chat_pins_functions.deletePin` | mutation | authMutation + RL | — | row.userId == caller | ok |
| `chat_pins_functions.getThreadPins` | query | authQuery | threads | caller-scoped (ctx.user); thread gate (read grant from the primary, lock proof) for every thread, so a revoked grant reads none | ok |
| `chat_pins_functions.updatePinNote` | mutation | authMutation + RL | — | row.userId == caller | ok |
| `chat_pins_functions.updatePinSelectedText` | mutation | authMutation + RL | — | row.userId == caller | ok |
| `chat_prompt_outline.getThreadPromptOutline` | query | liteAuthQuery | messages, threads | thread read access (`resolveThreadReadAccess`: owner or live grantee); a locked chat is refused without its proof; a public viewer without a grant gets an empty outline; bounded scan, reads text only | ok |
| `chat_side_chat.createSideChat` | action | authAction + RL | threads, threadRelationships, messages, documentHistory | row.userId == caller and an admin grant (`gateThreadAction`); refused for a locked, deleted, archived, temporary, public, host-run, group, non-text or custom-endpoint parent. Reads the parent and copies only its settled rows into a new thread of the caller; writes nothing to the parent | ok |
| `chat_sharing.acceptThreadInvite` | mutation | authMutation + RL | — | caller-scoped (ctx.user) | accepted — the token is a bearer link; it is no longer visible to non-admins. Refused (CONFLICT) while the chat's owner is a merging guest; a mark that lands after the grant write takes that write back first (`undoInviteGrant`: the grant it created removed, a raised role restored, only while the row still holds what the accept wrote), so a refused invite stays pending with no grant it gave |
| `chat_sharing.createThreadInvite` | mutation | authMutation + RL | threads | caller-scoped (ctx.user); a host-run thread (`runner == "host"`) is refused | ok |
| `chat_sharing.getPublicThread` | action | publicAction | shardRoutes → threads (owner shard) | share token | accepted — public by design; share token + allow-list projection. An action: resolves the token's owner shard (`shardRoutes`) and reads there as the system; `readPublicThread` re-checks the token |
| `chat_sharing.getThreadAccess` | query | authQuery | threads | thread access (owner/grant); row.userId == caller | **fixed** (low) — grantee e-mails only for admins |
| `chat_sharing.getThreadInvites` | query | authQuery | threads | thread access, admin | **fixed** (high) — admin-only; read grantees / public-thread viewers could lift pending admin tokens |
| `chat_sharing.getThreadShareToken` | action | authAction | shardRoutes (`thread-share`) → threads (owner shard) | none — any signed-in caller with the thread id | accepted — returns only the share token of a LIVE PUBLIC thread, which the redacted `getThread` handed any viewer before sharding; private, deleted or temporary threads answer `null`, as does the caller's own |
| `chat_sharing.resolveThreadShard` | query | authQuery | threadAccess | caller's own grant (row.userId == caller) | ok — answers only the owner id of a grant the caller holds; nothing about other threads |
| `chat_sharing.removeThreadAccess` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `chat_sharing.revokeThreadInvite` | mutation | authMutation + RL | threadInvites | caller-scoped (ctx.user) | ok |
| `chat_sharing.toggleThreadVisibility` | mutation | authMutation + RL | threads | caller-scoped (ctx.user); making a host-run thread public is refused (making it private is not) | ok |
| `chat_slides_functions.createPresentation` | mutation | authMutation + RL | presentations, threads | row.userId == caller | **fixed** (low) — thread must be the caller's; rate-limited |
| `chat_slides_functions.createSlide` | mutation | authMutation + RL | presentationSlides, presentations | owner helper | **fixed** (high) — any deck was writable; owner-only + RL |
| `chat_slides_functions.deletePresentation` | mutation | authMutation + RL | presentations | owner helper | **fixed** (high) — owner-only + RL |
| `chat_slides_functions.deleteSlide` | mutation | authMutation + RL | — | owner helper | **fixed** (high) — owner-only + RL |
| `chat_slides_functions.getGeneratingPresentation` | query | authQuery | threads | row.userId == caller | **fixed** (medium) — owner-only |
| `chat_slides_functions.getPresentation` | query | authQuery | presentations | owner helper | **fixed** (medium) — owner-only |
| `chat_slides_functions.getPresentationSlides` | query | authQuery | presentations | owner helper | **fixed** (medium) — owner-only |
| `chat_slides_functions.getThreadPresentations` | query | authQuery | threads | caller-scoped (ctx.user) | ok |
| `chat_slides_functions.updateSlide` | mutation | authMutation + RL | — | owner helper | **fixed** (high) — owner-only + RL |
| `chat_steering.steerRun` | mutation | authMutation + RL | persistentStreams, threads | thread write access, and stream.userId == caller (the run's own user; a collaborator cannot steer another's reply) | ok — live text streams only, group chats refused, at most 3 queued / 20 per run, text capped at `MAX_LENGTH.text`; a steer naming a `draftFrom`, sent while impersonating or from a browser extension's grant (`callerSessionMarks`) is recorded in `notTypedSteers` and delivered marked, in its row and in the run's message |
| `chat_steering.withdrawSteer` | mutation | authMutation + RL | persistentStreams, threads | thread write gate (a locked chat needs its `unlockProof`), and stream.userId == caller and stream.threadId == args | ok — locked without proof answers THREAD_LOCKED; anyone else's stream answers `unknown`, like a missing one |
| `chat_streaming.getActiveStreamForThread` | query | optionalAuthQuery | threads | thread access (owner/grant/public-redacted) | **fixed** (low) — deleted/temporary public threads no longer admitted; `deliveredSteerIds` only for the stream's own user |
| `chat_streaming.getStreamBody` | query | optionalAuthQuery | persistentStreams | thread access (owner/grant/public-redacted) | **fixed** (medium) — was a bare publicQuery keyed by stream id; now thread access, reasoning redacted for public viewers |
| `chat_tags_functions.createThreadTag` | mutation | authMutation + RL | threadTags | caller-scoped (ctx.user) | ok |
| `chat_tags_functions.deleteThreadTag` | mutation | authMutation + RL | threadTags | owner helper | ok |
| `chat_tags_functions.reorderThreadTags` | mutation | authMutation + RL | — | caller-scoped (ctx.user) | ok |
| `chat_tags_functions.setThreadTagAssigned` | mutation | authMutation + RL | threadTags, threads | owner helper; row.userId == caller | ok |
| `chat_tags_functions.updateThreadTag` | mutation | authMutation + RL | threadTags | owner helper | ok |
| `chat_thread_state.markThreadViewed` | mutation | authMutation + RL | threads | owner helper (`requireOwnedThreadIgnoringLock`) | ok |
| `chat_thread_state.snoozeThread` | mutation | authMutation + RL | threads | owner helper (`requireOwnedThreadIgnoringLock`) | ok |
| `chat_thread_state.unsnoozeThread` | mutation | authMutation + RL | threads | owner helper (`requireOwnedThreadIgnoringLock`) | ok |
| `chat_thread_state.setThreadPermissionMode` | mutation | authMutation + RL | threads | owner helper (`requireOwnedThreadIgnoringLock`); refuses a host thread; refused while impersonating | ok |
| `chat_thread_state.getEffectivePermissionMode` | query | authQuery | threads | owner helper (`requireOwnedThreadIgnoringLock`); the mode its own runs use, or its comparison parent's | ok |
| `chat_tool_permissions.getToolPermissionSettings` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `chat_tool_permissions.listMcpToolPermissions` | action | authAction + RL | aiUserPreferences | caller-scoped (ctx.user) | **fixed** (medium) — SSRF guard on saved server URLs |
| `chat_tool_permissions.respondToToolApproval` | mutation | authMutation + RL | threads | thread access (owner/grant) | ok |
| `chat_tool_permissions.revokeToolPermissionGrant` | mutation | authMutation + RL | — | caller-scoped (ctx.user) | ok |
| `chat_tool_permissions.setAutoApproveLowRisk` | mutation | authMutation + RL | — | caller-scoped (ctx.user) | ok |
| `chat_tool_permissions.setLowRiskTrustedServer` | mutation | authMutation + RL | — | caller-scoped (ctx.user); an MCP server must be one the caller saved | ok |
| `chat_tool_permissions.setToolPermission` | mutation | authMutation + RL | — | caller-scoped (ctx.user) | ok |
| `chat_translate.translateMessage` | action | authAction + RL | actionCache | caller-scoped (ctx.user); cache key includes the caller id, text comes from the caller; guests refused; a cache miss is charged to the daily text quota, output budget scaled to the text | ok |
| `coding_agents_execute.createPullRequest` | action | authAction + RL | codingAgentRuns | caller-scoped (ctx.user) | ok |
| `coding_agents_functions.cancelRun` | mutation | authMutation + RL | codingAgentRuns | row.userId == caller | ok |
| `coding_agents_functions.getLatestRunForTask` | query | authQuery | tasks | row.userId == caller | ok |
| `coding_agents_functions.getRun` | query | authQuery | codingAgentRuns | row.userId == caller | ok |
| `coding_agents_functions.startSetupFix` | mutation | authMutation + RL | codingAgentRuns | row.userId == caller | ok — new; starts a run on the caller's own failed run's repository and branch, only for a fixable setup step, one fix at a time (a retry only after the newest fix ended failed or cancelled) |
| `coding_agents_functions.setCodingAgentCommitIdentity` | mutation | authMutation + RL | aiUserPreferences | caller-scoped (ctx.user) | ok — new; chooses the agent or the person as the commit author for the caller's own runs |
| `coding_agents_functions.getRunByToolCall` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `connectors_mcp_servers.listMcpServerSignIns` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `connectors_mcp_servers.signOutMcpServer` | action | authAction + RL | — | caller-scoped (ctx.user) | ok |
| `connectors_mcp_servers.startMcpServerOAuth` | action | authAction + RL | — | caller-scoped (ctx.user) | ok |
| `connectors_access.setTeammateConnectorAccess` | mutation | authMutation + RL (`connectors/access`) | — | owner-checked: the teammate must be one of the caller's bots | ok |
| `connectors_oauth.completeConnectorOAuth` | action | authAction + RL | — | caller-scoped (ctx.user) | ok |
| `connectors_oauth.startConnectorOAuth` | action | authAction + RL | — | state bound to ctx.user | ok |
| `connectors_user_connectors.disconnectConnector` | action | authAction + RL | userConnectors | owner helper | ok |
| `connectors_user_connectors.listConnectorCatalog` | query | authQuery | connectorDefinitions | caller-scoped (ctx.user) | ok |
| `devices_functions.claimDeviceCall` | mutation | authMutation + RL | deviceCalls, devices | row.userId == caller AND row.deviceId == arg AND `viaDeviceId` == the row's (a server is addressed with the desktop that holds it, a desktop without one; an ownership check, not a security control) | ok — new; claim-once, only within the 20 s claim window; a server's call is claimed only by the desktop that holds it |
| `devices_functions.completeDeviceCall` | mutation | authMutation + RL | deviceCalls, devices | row.userId == caller; HMAC of the device's secret over the result AND `viaDeviceId` == the row's (as in `claimDeviceCall`) | ok — new; a page cannot forge a result, a terminal call is never rewritten, output re-capped at 64 KiB |
| `devices_functions.getDeviceCallByToolCall` | query | authQuery | deviceCalls | caller-scoped (ctx.user) AND toolCallId | ok — new; the chat row's live status (device name, tool, status, phase) — no input, output or envelope |
| `devices_functions.heartbeatDevice` | mutation | authMutation + RL | devices | row.userId == caller AND `viaDeviceId` == the row's (as in `claimDeviceCall`) | ok — new |
| `devices_functions.listDeviceCalls` | query | authQuery | deviceCalls | caller-scoped (ctx.user) | ok — new; audit list, previews capped; under impersonation an instruction-file call (`instructions_list`/`instructions_read`) lists no output |
| `devices_functions.listDevices` | query | authQuery | devices | caller-scoped (ctx.user) | ok — new; never returns the secret; `updateRequired` is derived from the signed manifest's protocol |
| `devices_functions.listPendingDeviceCalls` | query | authQuery | deviceCalls | caller-scoped (ctx.user) AND deviceId; each `hostDeviceIds` entry counts only when the caller owns it AND its `viaDeviceId` is `deviceId` | ok — new; envelopes are signed for the device (or the server) they name, which verifies them; the desktop it names is the only one that lists a server's calls |
| `devices_functions.reportDeviceCallProgress` | mutation | authMutation + RL | deviceCalls, devices | row.userId == caller AND row.deviceId == arg; HMAC of the device's secret over the report (domain `progress`) AND `viaDeviceId` == the row's (as in `claimDeviceCall`) | ok — new; fresh (a verified report outside the window is refused naming the clock, `DEVICE_CLOCK_SKEW`), for that call, only a CLAIMED call and only forward (none → prompting → running); display only, cannot finish a call |
| `devices_functions.registerDevice` | mutation | authMutation + RL | devices, user | caller-scoped (ctx.user); refuses guests, impersonation, deletion underway | ok — new; returns the pairing secret ONCE; `viaDeviceId` pairs a server (`transport: ssh`) under the caller's OWN directly-paired desktop — not another user's, not a server (no chains) |
| `devices_functions.announcePairedDevice` | mutation | authMutation | devices, notifications | caller-scoped (ctx.user; the device must be the caller's own, else NOT_FOUND) | ok — new; called after a confirmed pairing; idempotent per device (its `alertPending` flag clears in the same write as the alert); the housekeeping sweep announces any left pending |
| `devices_functions.releaseDeviceCall` | mutation | authMutation + RL | deviceCalls | row.userId == caller AND row.deviceId == arg AND `viaDeviceId` == the row's (as in `claimDeviceCall`) | ok — new; unsigned, but only moves the caller's own CLAIMED call to failed |
| `devices_functions.renameDevice` | mutation | authMutation + RL | devices | row.userId == caller | ok — new |
| `devices_functions.revokeDevice` | mutation | authMutation + RL | devices, deviceCalls | row.userId == caller | ok — new; deletes the row and its secret, expires open calls; revoking a desktop deletes the servers it holds in the same mutation, revoking a server alone leaves the desktop |
| `devices_functions.setDeviceProjectScope` | mutation | authMutation + RL | devices, projects | row.userId == caller (a server included, as `renameDevice`); every listed project must exist with `project.userId == caller` (another member's organization project is NOT_FOUND) | ok — new; limits where the device's tools are offered (unset = any chat); enforced server-side when the tool set is built and again in `createDeviceCall`, never by the client |
| `devices_functions.updateDeviceManifest` | mutation | authMutation + RL | devices | row.userId == caller; HMAC of the device's secret over the manifest AND `viaDeviceId` == the row's (as in `claimDeviceCall`) | ok — new; fresh (a verified manifest outside the window is refused naming the clock, `DEVICE_CLOCK_SKEW`), monotonic `issuedAt`, tools re-validated; the signed `protocol` is stored and below `MIN_DEVICE_PROTOCOL` withholds calls |
| `devices_global_instructions.getGlobalInstructionsCall` | query | authQuery | deviceCalls | caller-scoped (ctx.user) AND the row's tool is `instructions_list` or `instructions_read`; refuses impersonation before any read | ok — new; the status and, once the device signed its result, the files it returned, kept to the four known ids and fields; a stranger's call or a chat call answers null |
| `devices_global_instructions.startGlobalInstructionsCall` | mutation | authMutation | devices, deviceCalls | device.userId == caller AND the device is a desktop (no `viaDeviceId`, no `transport`: never a server over SSH or a machine paired by code) AND paired, online, not outdated; refuses impersonation and deletion underway; open-call cap and `devices/call:free` like `createDeviceCall` | ok — new; started only by a click in project settings, never by a chat (no thread): a manifest that lists either tool has it dropped, `createDeviceCall` refuses both names, and the desktop refuses one whose signed envelope names a thread before it asks; the call names file ids from a fixed list only (`claude`, `codex`, `gemini`, `windsurf`), never a path; the desktop resolves them under its own home folder when it plans the call (the prompt shows where a link leads) and again before reading (a changed one is refused), reads only a regular `.md` file inside the home folder and outside every shared folder, caps each file at 48 KiB and ALWAYS asks, worded as the person's own request (no rule, no "Always allow"); signed, relayed and recorded like every device call |
| `evals_functions.cancelRun` | mutation | authMutation + RL | evalRuns | owner helper | ok |
| `evals_functions.compareModels` | query | authQuery | evalDatasets, evalRuns | owner helper; row.userId == caller | ok |
| `evals_functions.compareRuns` | query | authQuery | evalRuns | owner helper | ok |
| `evals_functions.createCase` | mutation | authMutation + RL | evalCases, evalDatasets | owner helper | ok |
| `evals_functions.createDataset` | mutation | authMutation + RL | evalDatasets | owner helper | ok |
| `evals_functions.deleteCase` | mutation | authMutation + RL | evalCases | owner helper | ok |
| `evals_functions.deleteDataset` | mutation | authMutation + RL | evalDatasets | owner helper | ok |
| `evals_functions.deleteRun` | mutation | authMutation + RL | evalRuns | owner helper | ok |
| `evals_functions.getDataset` | query | authQuery | evalDatasets | owner helper | ok |
| `evals_functions.getRun` | query | authQuery | evalRuns | owner helper | ok |
| `evals_functions.importCases` | mutation | authMutation + RL | evalCases, evalDatasets | owner helper | ok |
| `evals_functions.listDatasets` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `evals_functions.listRuns` | query | authQuery | evalDatasets | owner helper; row.userId == caller | ok |
| `evals_functions.setCaseFrozen` | mutation | authMutation + RL | evalCases | owner helper | ok |
| `evals_functions.startRun` | mutation | authMutation + RL | evalDatasets, evalRuns, knowledgeFiles, skills | owner helper | ok |
| `evals_functions.updateCase` | mutation | authMutation + RL | evalCases | owner helper | ok |
| `evals_functions.updateDataset` | mutation | authMutation + RL | evalDatasets | owner helper | ok |
| `feedback_admin.listFeedback` | query | adminQuery | feedback, user | admin role; the admin RLS scope is what reads across users past the owner-only `feedback` policy; images return as short-lived signed URLs, never their storage keys; page size clamped to 50 | ok — new |
| `feedback_functions.submitFeedback` | action | authAction + RL | feedback (via internal insert) | caller-scoped (ctx.user); upload ids resolve only under the caller's own staging key; still images only, size and count capped | ok — new |
| `file.getChatFileExtraction` | query | authQuery | chatFileAccess, chatFiles | caller's own `chatFileAccess` grant on the id, else `null` (same as missing); returns the extraction STATUS only, never the text | ok — new |
| `file.getChatFileImageUrl` | query | authQuery | chatFileAccess, chatFiles | caller's own `chatFileAccess` grant on the id, else `null` (same as missing); returns a short-lived signed display URL, never the storage key | ok — new |
| `file.finalizeChatUpload` | action | authAction + RL | chatFiles, chatFileAccess (via `storeFile`) | key rebuilt under the CALLER's staging prefix from `uploadId`, else answered as expired; an object stamped for another purpose is refused; real size (per-kind cap), type (allowlist) and leading bytes re-checked; grant written for the caller only | ok — the bytes arrive on the TUS upload route (see HTTP routes) |
| `file.finalizeReferenceMedia` | action | authAction + RL | chatFiles, chatFileAccess (via `addFile`) | key rebuilt under the CALLER's `reference-media` staging prefix from `uploadId`, else answered as expired; object must carry the `purpose=reference-media` stamp (an unstamped or chat object is refused); real size (reference cap: video 50 MB, audio 15 MB), type (reference allowlist), container brand or MPEG frame header re-checked; bytes streamed, never buffered; grant written for the caller only | ok — new (`lib/reference-media-upload.ts`); the bytes arrive on the TUS route with `?purpose=reference-media` |
| `gdpr_functions.cancelStuckExport` | mutation | authMutation + RL | gdprAuditLog | caller-scoped (ctx.user) | ok |
| `gdpr_functions.getDataAccessSummary` | query | authQuery | gdprRequests | caller-scoped (ctx.user) | ok |
| `gdpr_functions.getDeletionStatus` | query | authQuery | gdprRequests | caller-scoped (ctx.user) | ok |
| `gdpr_functions.getExportDownloadUrl` | action | authAction + RL | — | caller-scoped (ctx.user); FORBIDDEN while impersonating (the export holds the whole account), checked before the rate limit so a refused call spends none of the owner's quota | **fixed** — an impersonating admin could download the owner's export |
| `gdpr_functions.getExportStatus` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `gdpr_functions.getGdprStatus` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `gdpr_functions.requestAccountDeletion` | mutation | authMutation + RL | gdprAuditLog, gdprRequests | identity (self-resolved) | ok |
| `gdpr_functions.requestDataExport` | mutation | authMutation + RL | gdprAuditLog, gdprRequests | caller-scoped (ctx.user); FORBIDDEN while impersonating, before the rate limit; the status reads stay open (no content or link) | **fixed** — an impersonating admin could start the owner's export |
| `home_overview.getHomeOverview` | query | authQuery | toolApprovalRuns, tasks, codingAgentRuns, subAgentRuns, threads, notifications, userSettings, user, organizationPolicies | caller-scoped (ctx.user) | ok — new; row reads `where: { userId: caller }`, bounded, chats by id from the caller's own rows; for the Daily Brief offer, only when otherwise eligible, the caller's own `user` row and the policy of `ctx.user.activeOrganization` (from the session, never args; primary read) |
| `knowledge_agent_assignment.assignToProject` | mutation | authMutation + RL | knowledgeFiles, projectKnowledge, projects | row.userId == caller | ok |
| `knowledge_agent_assignment.getProjectKnowledge` | query | authQuery | projects | row.userId == caller | ok |
| `knowledge_agent_assignment.unassignFromProject` | mutation | authMutation + RL | knowledgeFiles, projects | row.userId == caller | ok |
| `knowledge_collections.attachCollectionToProject` | mutation | authMutation + RL | knowledgeCollectionLinks, knowledgeCollections, projects | row.userId == caller (project); own or active-org collection | ok |
| `knowledge_collections.attachCollectionToThread` | mutation | authMutation + RL | knowledgeCollectionLinks, knowledgeCollections, threads | owner helper (thread); own or active-org collection | ok |
| `knowledge_collections.createCollection` | mutation | authMutation + RL | knowledgeCollections | caller-scoped (ctx.user); shares only with the ACTIVE org | ok |
| `knowledge_collections.deleteCollection` | mutation | authMutation + RL | knowledgeChunks, knowledgeCollectionLinks, knowledgeCollections, knowledgeFiles | row.userId == caller (NOT_FOUND otherwise) | ok |
| `knowledge_collections.detachCollectionFromProject` | mutation | authMutation + RL | knowledgeCollectionLinks, projects | row.userId == caller (project) | ok |
| `knowledge_collections.detachCollectionFromThread` | mutation | authMutation + RL | knowledgeCollectionLinks, threads | owner helper (thread) | ok |
| `knowledge_collections.getProjectCollections` | query | authQuery | knowledgeCollectionLinks, knowledgeCollections, projects | row.userId == caller (project) | ok |
| `knowledge_collections.getThreadCollections` | query | authQuery | knowledgeCollectionLinks, knowledgeCollections, threads | thread access (owner/grant); only the owner's links; collections filtered by RLS | ok |
| `knowledge_collections.listCollectionFiles` | action | authAction + RL | knowledgeCollections, knowledgeFiles | owner, or org membership re-checked on the owner's shard (internal `listFilesInCollection`) | ok |
| `knowledge_collections.listCollections` | query | authQuery | knowledgeCollections | caller-scoped (ctx.user); own + active org | ok |
| `knowledge_collections.setFileCollection` | mutation | authMutation + RL | knowledgeCollections, knowledgeFiles | row.userId == caller (files and target collection) | ok |
| `knowledge_collections.updateCollection` | mutation | authMutation + RL | knowledgeCollections | row.userId == caller; shares only with the ACTIVE org | ok |
| `knowledge_documents.addDocuments` | action | authAction + RL | knowledgeFiles | caller-scoped (ctx.user); own collection only; batch/size/type capped; one `knowledge/addDocument` token per document; per-user file/byte quota | ok |
| `knowledge_documents.addUrl` | mutation | authMutation + RL | knowledgeCollections, knowledgeFiles | caller-scoped (ctx.user); own collection only; SSRF guard (`isSafeUrl`, every redirect hop re-checked at ingest), body read under a deadline; per-user file quota | ok |
| `knowledge_functions.addFile` | mutation | authMutation + RL | files, knowledgeFiles | row.userId == caller; per-user file/byte quota (vault row's size) | ok |
| `knowledge_functions.attachToThread` | mutation | authMutation + RL | knowledgeFiles, threadKnowledge, threads | owner helper; row.userId == caller | **fixed** (medium) — thread must be the caller's; RL |
| `knowledge_functions.detachFromThread` | mutation | authMutation + RL | knowledgeFiles, threads | owner helper | **fixed** (medium) — had no check at all; RL |
| `knowledge_functions.getThreadKnowledge` | query | authQuery | threads | row.userId == caller | **fixed** (medium) — leaked file names/summaries of any thread |
| `knowledge_functions.listFiles` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `knowledge_functions.removeFile` | mutation | authMutation + RL | knowledgeFiles | owner helper; row.userId == caller | **fixed** (low) — rate limit (advisor: privileged fan-out) |
| `knowledge_retrieve.searchKnowledge` | action | authAction + RL | — | caller-scoped (ctx.user) | ok |
| `media_functions.listUserImages` | query | authQuery | files, threads | row.userId == caller | ok |
| `memory_functions.clearAllUserMemories` | mutation | authMutation + RL | embeddings_768 | caller-scoped (ctx.user) | ok |
| `memory_functions.deleteMemory` | mutation | authMutation + RL | embeddings_768 | owner helper | ok |
| `memory_functions.getMemorySource` | query | authQuery | memories, threads, messages | row.userId == caller; link via `resolveThreadReadAccess` (full, not deleted; no unlock proof, so a locked chat gives no link and hides the quote from its owner, `quoteHidden`; a collaborator's memory quotes only their own words and keeps them, as after an unshare); message id only while it is in that thread | ok |
| `memory_functions.getMemoryStats` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `memory_functions.getMessageMemoryUsage` | query | authQuery | memories, threads | row.userId == caller | ok |
| `memory_functions.listUserMemories` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `memory_functions.setMemoryPinned` | mutation | authMutation + RL | — | owner helper | ok |
| `memory_functions.updateMemory` | mutation | authMutation + RL | — | owner helper | ok |
| `memory_import_job.cancelMemoryImport` | mutation | authMutation + RL | memoryImportJobs, memoryImportBatches | row.userId == caller; ends only an active job and drops its stored entries | ok — new |
| `memory_import_job.getMemoryImportProgress` | query | authQuery | — | caller-scoped (ctx.user): the caller's newest job, counts and status only, never entry text | ok — new |
| `memory_import.previewMemoryImport` | action | authAction + RL | userSettings (`isMemoryEnabled`) | caller-scoped (ctx.user); refused while memory is off; the paste goes to a utility model the caller's filter rules allow, wrapped as data; stores nothing | ok — new |
| `memory_import.importMemoryFile` | action | authAction + RL | memories, embeddings_1024, memoryImportJobs, memoryImportBatches | caller-scoped (ctx.user): `userId`, `source` and the app are stamped server-side; refused while memory is off; the file is bounded (bytes, entries, entry length) and parsed before anything is embedded or stored, a refusal is returned at once; a small file is written in the call, a larger one is stored as parsed, redacted batches (never the raw file) for the caller's own background job, refused while another of the caller's imports is active; every entry goes through the paste import's secret filter, labelling check and dedup | ok — new |
| `memory_import.saveImportedMemories` | action | authAction + RL | memories, embeddings_1024 | caller-scoped (ctx.user): `userId`, `source` and the app are stamped server-side; refused while memory is off; the client's facts are re-checked against the preview's caps and secret filter before dedup | ok — new |
| `memory_markdown_export.exportMemoriesMarkdown` | action | authAction + RL | memories, bots, botOwners, userSettings (timezone) | caller-scoped (ctx.user): reads only the caller's active rows, the newest 5000 active rows, read up to 1000 per call, the pinned ones and up to 2000 newest others; a bot is named only when the caller owns it; no evidence quotes; works while memory is off | ok — new |
| `memory_reflection.dismissMemoryDigest` | mutation | authMutation + RL | — | row.userId == caller | ok |
| `memory_reflection.getLatestMemoryDigest` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `memory_retired.bringBackMemory` | mutation | authMutation + RL | memories, userSettings (timezone), embeddings_768 | owner helper (another user's row reads as NOT_FOUND under RLS); only a retired row (`supersededBy` set), never a deleted one; the text is redacted again and a row that is only a secret is refused; re-embed scheduled on the caller's shard; a revised or contradicted row retires its successor in the same write only when that successor is the caller's own active, unpinned row in the same scope; works while memory is off | ok — new |
| `memory_retired.listRetiredMemories` | query | authQuery | memories, bots | caller-scoped (ctx.user): the caller's retired rows by `by_userId_retiredAt`, at most 50 a page; the current version's text (chain walk bounded per row and per page) and a bot's name only when the caller owns them; a secret-only row is sent without its text; no evidence quotes | ok — new |
| `messenger_functions.createConnection` | mutation | authMutation + RL | messengerConnections | caller-scoped (ctx.user) | **fixed** (low) — a new connection answers nobody until `/pair <code>` (code returned once, hashed at rest) |
| `messenger_functions.deleteConnection` | mutation | authMutation + RL | — | row.userId == caller | ok |
| `messenger_functions.getConnections` | query | authQuery | messengerConnections | caller-scoped (ctx.user) | ok |
| `messenger_functions.regeneratePairingCode` | mutation | authMutation + RL | messengerConnections | row.userId == caller | ok — new; owner-only, rate-limited; code returned once, stored as SHA-256 |
| `messenger_functions.updateConnectionReplyTools` | mutation | authMutation + RL | messengerConnections | row.userId == caller | ok — new; owner-only, rate-limited; groups normalised to a fixed list (`messenger/lib/reply-tools.ts`) |
| `messenger_functions.updateConnectionStatus` | mutation | authMutation + RL | — | row.userId == caller | ok |
| `notifications_daily_brief.dismissDailyBriefOffer` | mutation | authMutation + RL | userSettings | caller-scoped (ctx.user) | ok — new |
| `notifications_daily_brief.setDailyBriefEnabled` | mutation | authMutation + RL | userSettings, dailyBriefState | caller-scoped (ctx.user) | ok — new |
| `notifications_task_email.setTaskEmailEnabled` | mutation | authMutation + RL | userSettings | caller-scoped (ctx.user) | ok — new |
| `notifications_chat_toast_settings.setChatToastEnabled` | mutation | authMutation + RL | userSettings | caller-scoped (ctx.user) | ok — new |
| `notifications_functions.getNotificationInbox` | query | authQuery | notifications | caller-scoped (ctx.user) | ok — new |
| `notifications_functions.markAllNotificationsRead` | mutation | authMutation + RL | notifications | caller-scoped (ctx.user) | ok — new |
| `notifications_functions.markNotificationRead` | mutation | authMutation + RL | notifications | row.userId == caller | ok — new; another user's id is a silent no-op |
| `notifications_native_push.getNativePushConfig` | query | authQuery | none (env) | caller-scoped (ctx.user) | ok — new; only whether phone push is on (`EXPO_ACCESS_TOKEN` set), never the token |
| `notifications_native_push.registerPushDevice` | mutation | authMutation + RL | pushDevices (global) | caller-scoped (ctx.user) | ok — new; Expo push token only; owner stamped from ctx.user and the caller's sign-in from its identity: the app grant's `grantSessionId` (JWT `gsid`), else a web `sessionId` (JWT `sid` or cookie); a call without a live one registers nothing; an optional `language` (a BCP 47 tag, checked) is stored for the generic alert's wording; its own rate-limit bucket (`notifications/pushRegister`), since the app registers on each return to the front; a token another user holds is RE-OWNED to the caller (systemDb), the latest registration wins (a request that started before the row's last write is refused as superseded); a token is not a secret, so a holder of a leaked one can take a phone's pushes until its owner registers again (accepted: only the generic alert ever reaches a phone; the move is logged as `moved`); 10 phones per user; no row while phone push is off |
| `notifications_native_push.unregisterPushDevice` | mutation | authMutation + RL | pushDevices (`.global()`) | row.userId == caller and row.sessionId == the caller's sign-in (`grantSessionId`, else `sessionId`) | ok — new; another user's row, or one registered under a newer sign-in, is a silent no-op; its own rate-limit bucket (`notifications/pushRelease`) so sign-out is never throttled by registrations |
| `notifications_push.getPushConfig` | query | authQuery | lunora_push_subscriptions (D1, `ctx.push`) | caller-scoped (ctx.user) | ok — new; returns only the VAPID PUBLIC key |
| `notifications_push.getPushSubscriptionStatus` | query | authQuery | lunora_push_subscriptions (D1, `ctx.push`) | row.userId == caller | ok — new; another user's endpoint reads `false` |
| `notifications_push.subscribePush` | mutation | authMutation + RL | lunora_push_subscriptions (D1, `ctx.push`) | caller-scoped (ctx.user) | ok — new; endpoint must be https on an allow-listed push service (SSRF), 10 per user; an endpoint another user holds is refused by `ctx.push.register` (`taken`), never re-owned; `replacedEndpoint` is unregistered owner-scoped |
| `notifications_push.unsubscribePush` | mutation | authMutation + RL | lunora_push_subscriptions (D1, `ctx.push`) | row.userId == caller | ok — new; `ctx.push.unregister` is owner-scoped, another user's endpoint is a silent no-op |
| `pages_agent.proposePageEdit` | action | authAction + RL | pages | caller-scoped (ctx.user) | ok |
| `pages_comments.createPageComment` | mutation | authMutation + RL | pageComments, pages | page access | ok |
| `pages_comments.deletePageComment` | mutation | authMutation + RL | pageComments | row.userId == caller | ok |
| `pages_comments.editPageComment` | mutation | authMutation + RL | pageComments | row.userId == caller | ok |
| `pages_comments.listPageComments` | query | authQuery | pages | page access; row.userId == caller | ok |
| `pages_comments.replyToPageComment` | mutation | authMutation + RL | pageComments | caller-scoped (ctx.user) | ok |
| `pages_comments.setPageCommentStatus` | mutation | authMutation + RL | pageComments | caller-scoped (ctx.user) | ok |
| `pages_functions.createPage` | mutation | authMutation + RL | pages | page access; owner helper | ok |
| `pages_functions.createPageFromDocument` | mutation | authMutation + RL | documents, pages | row.userId == caller | ok |
| `pages_functions.deletePage` | mutation | authMutation + RL | pages | page access; owner helper | ok |
| `pages_functions.getPage` | query | authQuery | pages | page access; row.userId == caller | ok |
| `pages_functions.getPageVersion` | query | authQuery | pageVersions | page access | ok |
| `pages_functions.listPageTree` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `pages_functions.listPageVersions` | query | authQuery | pages | page access; row.userId == caller | ok |
| `pages_functions.movePage` | mutation | authMutation + RL | pages | page access; owner helper | ok |
| `pages_functions.renamePage` | mutation | authMutation + RL | pages | page access | ok |
| `pages_functions.restorePageVersion` | mutation | authMutation + RL | pageVersions | page access | ok |
| `pages_functions.savePageContent` | mutation | authMutation + RL | pages | page access | ok |
| `pages_functions.searchPages` | query | authQuery | pages | caller-scoped (ctx.user) | ok |
| `pages_functions.setPageFavorite` | mutation | authMutation + RL | pageFavorites, pages | page access | ok |
| `pages_presence.heartbeatPagePresence` | mutation | authMutation + RL | pagePresence, pages | page access; row.userId == caller | ok |
| `pages_presence.leavePagePresence` | mutation | authMutation + RL | — | row.userId == caller | ok |
| `pages_presence.listPagePresence` | query | authQuery | pages | page access; row.userId == caller | ok |
| `pages_sharing.acceptPageInvite` | action | authAction + RL | pageInvites → pageAccess, pages (owner shard) | page access; row.userId == caller | **fixed** (low) — the inviter must still hold admin on the page. An action: the invitee's call redeems on the owner's shard (`redeemPageInvite`, re-checks the token) |
| `pages_sharing.createPageInvite` | mutation | authMutation + RL | pageInvites, pages | page access | ok |
| `pages_sharing.getPageSharing` | query | authQuery | pages | page access | accepted — page admins see grantee e-mails by design |
| `pages_sharing.getPublicPage` | action | publicAction | shardRoutes → pages (owner shard) | share token | accepted — public by design; share token + allow-list projection. An action: see `chat_sharing.getPublicThread` |
| `pages_sharing.resolvePageShard` | query | authQuery | pageAccess | caller's own grant (row.userId == caller) | ok — answers only the owner id of a grant the caller holds |
| `pages_sharing.removePageGrant` | mutation | authMutation + RL | pages | page access | ok |
| `pages_sharing.revokePageInvite` | mutation | authMutation + RL | pageInvites | page access | ok |
| `pages_sharing.setPagePublic` | mutation | authMutation + RL | pages | page access | ok |
| `pages_sharing.updatePageGrant` | mutation | authMutation + RL | pages | page access | ok |
| `projects_functions.createProject` | mutation | authMutation + RL | devices | org membership/role; optional `machineId` must be a device with `device.userId == caller` and no `revokedAt` (otherwise NOT_FOUND), with an absolute `path` | **fixed** (medium) — organizationId must be the active org; the machine and folder are recorded only for the caller's own live device |
| `projects_functions.deleteProject` | mutation | authMutation + RL | projects | row.userId == caller | **fixed** (low) — move target must be the caller's project |
| `projects_functions.getProject` | query | authQuery | projects | org membership/role; row.userId == caller | ok — the machine and folder (`machineId`, `path`) are returned to the project's owner only |
| `projects_functions.listPinnedProjects` | query | authQuery | — | caller-scoped (ctx.user) | **fixed** (high) — via `agent_projects.listPinnedProjects`; the machine and folder are owner-only |
| `projects_functions.listProjects` | query | authQuery | — | caller-scoped (ctx.user) | **fixed** (high) — via `agent_projects.listProjects`; the machine and folder are owner-only |
| `projects_functions.listThreadsByProject` | query | authQuery | projects | row.userId == caller | ok |
| `projects_functions.moveThreadToProject` | mutation | authMutation + RL | projects, threads | row.userId == caller | ok |
| `projects_functions.pinProject` | mutation | authMutation + RL | projects | row.userId == caller | ok |
| `projects_functions.unpinProject` | mutation | authMutation + RL | projects | row.userId == caller | ok |
| `projects_functions.listProjectRepos` | query | authQuery | projects, projectRepositories | `readableProject`: the owner or a current org member; anyone else NOT_FOUND (never the gallery's `isPublic` rule) | ok — new; at most twice the cap of rows read |
| `projects_functions.findRepoProject` | query | authQuery | projects, projectRepositories | only the caller's own rows (`by_user_and_url`, `userId` from the session) and those of the organizations the caller is a member of (`member` rows by the session's `userId`, 90 a page, up to 10 pages, each page then one `by_organization_and_url` read), each row then checked with `readableProject`; returns only a project the caller can read, else `null` | ok — at most 20 own rows, plus 900 memberships and 20 rows per page (220), never another account's |
| `projects_functions.addProjectRepo` | mutation | authMutation + RL | projectRepositories | owner, or a current org member when the project has no owner, as `updateProject`; a member on an owned project FORBIDDEN, a stranger NOT_FOUND | ok — new; one row; URL and branch checked by `parseRepoUrl`/`isValidBranchName`; `userId`/`organizationId` copied from the project, never args; a row past the cap of 20, under a deleted project or one whose delete is under way (marker row) is taken back |
| `projects_functions.updateProjectRepo` | mutation | authMutation + RL | projectRepositories | the row's own project, same rule as `addProjectRepo` (never a project id from args) | ok — new; one row, default branch only; `patchIf` on the revision the caller names, a stale save CONFLICT |
| `projects_functions.removeProjectRepo` | mutation | authMutation + RL | projectRepositories | the row's own project, same rule as `addProjectRepo` | ok — new; one row |
| `projects_functions.setDefaultProjectRepo` | mutation | authMutation + RL | projectRepositories | the row's own project, same rule as `addProjectRepo` | ok — the next stamp claimed from the project's counter row (`#default`, compare-and-set; inserted on the first pick, copying the project's owner and organization), then one row (`defaultAt`); refused while the project is being deleted, and a counter written for a project deleted meanwhile is taken back |
| `projects_functions.listProjectRuleFiles` | query | authQuery | projects | `readableProject` on the primary: the owner or a current org member; anyone else gets `null` (never the gallery's `isPublic` rule); `canEdit` is `mayEditProject`, the rule of `updateProject` (owner only) | ok — new; the project row and its one `projectRuleFiles` row, read only after the project's check: the row's `userId` is copied from the project's owner on each save, re-stamped on account merge and used by `eraseProjectRuleFilesForUser`, but access is decided by the project, never by `userId`; a legacy `context` the list does not carry yet (`carriedContext`) is returned as the first file, its id as `legacyContextId`, with the list's `revision`; project lists and single-project reads never read the rule-file table; an `auto` file comes with its `description` |
| `projects_functions.setProjectRuleFiles` | mutation | authMutation + RL | projects | owner only, as `updateProject` (`projectWithEditableSettings` → `mayEditProject`, shared by both), on the primary, in the transaction that writes; anyone else NOT_FOUND, an org member included, also on a project nobody owns | ok — new; replaces the whole list in the project's `projectRuleFiles` row, stamping its `userId` from the project's owner, never from the caller (at most 20 files, 100,000 characters each, 1 MB together as stored JSON, checked by `normalizeRuleFiles`) then clears `context` in a second, separate `.global()` write (a `patchIf` on `context` still being the carried text, so it can be skipped: overtaken by another write, or failed after the list was written), unless `keepContext` leaves an unchanged over-long `context` in place; a `context` a failed clear left matches the row's `carriedContext` fingerprint, so it is read nowhere and never applied twice, and the next save clears it (one another write changed since is new text, read as the legacy file); returns the written list (a kept `context` left out) and its `revision`; a save from a stale `revision` is CONFLICT, checked in the transaction that writes; an `auto` file needs a one-line `description` (`MAX_RULE_DESCRIPTION_LENGTH`); the log carries counts only, never file text. The `auto` files reach runs only through `getProjectContextForRun` / `runProjectFor` (internal, the project's own read check), and the model reads one with the per-run `instruction_read` tool, built over that read's files only: no database access, never another project's |
| `projects_functions.setProjectSubAgentRole` | mutation | authMutation + RL | projects | owner only, as `updateProject` (`projectWithEditableSettings` → `mayEditProject`), on the primary; anyone else NOT_FOUND, also on a project nobody owns; a model the user cannot run (sub-agent rule, filters, plan or key, own enabled server-side endpoint) is refused | ok — new; the overrides apply to every member's runs, whose models are checked again at admission |
| `projects_functions.updateProject` | mutation | authMutation + RL | projects | row.userId == caller (`projectWithEditableSettings`, shared with `setProjectRuleFiles`), re-checked in the writing transaction; anyone else NOT_FOUND | **fixed** (medium) — patch.organizationId must be the active org |
| `projects_functions.updateProjectOrder` | mutation | authMutation + RL | — | row.userId == caller | ok |
| `projects_rule_file_repo.listRepoRuleFiles` | action | authAction + RL | — (via `repoForRuleFileImport`) | owner only, as `setProjectRuleFiles` (`projectWithEditableSettings` on the primary), for a repository row of that project; anyone else NOT_FOUND | ok — new; lists the repository's root `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` and the Markdown files of the first rules folder holding any, with the caller's own GitHub connector token (the host decides what they may read). Host requests, all GET: `/repos/{owner}/{repo}/commits?per_page=1` (`sha=` the project's branch, else the default branch) pins one commit and its root tree; `/repos/{owner}/{repo}/git/trees/{sha}` for that root tree, then by SHA for each of `.rules`, `rules`, `.agents` and `.agents/rules` the root (or `.agents`) holds, up to the first holding Markdown; never a recursive tree or a contents listing. A symlink (mode `120000`) is followed only when its target (its blob, `/git/blobs/{sha}`, at most 1 KB) resolves inside the repository (no absolute path, no `..` past the root) to another path of the same listing (a root instruction file, or a file right in the rules folder listed), at most 4 links deep and 16 links per call; any other is listed as `refused` with its reason (`broken`, `budget`, `outside`, `too_deep` or `too_long`) and its target never read (`AGENTS.md → .env` would otherwise hand over `.env`, which a saved draft shows every project member). A 401 repeats the whole listing once with a refreshed token. At most 28 host requests per call, both tries together (`HOST_FETCHES_PER_IMPORT`, with the action's own lookups under the Workers 50-subrequest cap); a link past them is `budget`. Returns paths, sizes, each readable file's blob SHA (a link's final target's), that commit's SHA and whether a tree was cut (`truncated`); nothing stored; logs counts only |
| `projects_rule_file_repo.readRepoRuleFiles` | action | authAction + RL | — (via `repoForRuleFileImport`) | as `listRepoRuleFiles` | ok — new; reads only paths `isImportablePath` accepts (a root instruction file, or a Markdown file right in a rules folder; anything else BAD_REQUEST), at most 20, each with the blob SHA its listing gave, at the listing's commit (a commit SHA only, anything else BAD_REQUEST), which the host must find under this repository (`/repos/{owner}/{repo}/git/commits/{sha}`, else every path `missing`; the host shares objects across a fork network, so a fork's commit is found too, still read with the caller's own token): the read lists that commit again as `listRepoRuleFiles` does, links not followed, and takes only paths that listing offers (another rules folder's file is `missing`): a file only by its own blob SHA (another SHA is `missing`), a symlink only by the SHA of a file a link may lead to, a root instruction file or one of the rules folder listed (none, or another, is `refused`), so it reads only a file the listing could offer, never another blob (`/git/blobs/{sha}`), never through the contents API, one at a time, stopping spending at the budget, each at most 400 KB and 1 MB together, a 401 repeating the read once, with the caller's own token; at most 28 host requests per call, both tries together (`HOST_FETCHES_PER_IMPORT`: 6 for the commit and its trees, one per file), a file past them `not_read`, which the editor says to import again; returns their text to the caller only, stores nothing (the editor makes unsaved drafts); logs counts only, never text |
| `prompts_functions.applyThreadVariablesToPrompt` | query | authQuery | prompts, threads | row.userId == caller | **fixed** (medium) — only the caller's own variables row |
| `prompts_functions.createPrompt` | mutation | authMutation + RL | promptHistory, prompts | org membership/role | **fixed** (medium) — organizationId must be the active org; quota via `assertPromptQuota`; records the content's writer from the session (`contentBy`, `contentByImpersonator`) |
| `prompts_functions.deletePrompt` | mutation | authMutation + RL | prompts | row.userId == caller | ok |
| `prompts_functions.deleteThreadVariable` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `prompts_functions.duplicatePrompt` | mutation | authMutation + RL | promptHistory, prompts | owner helper; row.userId == caller | **fixed** (low) — counts against FREE_PROMPT_LIMIT |
| `prompts_functions.getPrompt` | query | authQuery | prompts | row.userId == caller | ok |
| `prompts_functions.getPromptCount` | action | authAction | — | caller-scoped (ctx.user) | ok |
| `prompts_functions.getPromptHistory` | query | authQuery | prompts | row.userId == caller | ok |
| `prompts_functions.getPrompts` | action | authAction | — | caller-scoped (ctx.user) | ok |
| `prompts_functions.getPromptTags` | action | authAction | — | caller-scoped (ctx.user) | ok |
| `prompts_functions.getResolvedVariables` | query | authQuery | threads | row.userId == caller | **fixed** (medium) — only the caller's own variables row |
| `prompts_functions.getThreadVariables` | query | authQuery | threads | row.userId == caller | ok |
| `prompts_functions.getUserVariableDefaults` | query | authQuery | — | caller-scoped (ctx.user) | ok; `impersonated` lists the shown values an admin wrote while impersonating that the caller may keep, each with the `keepVariableValue` scope that keeps it: `user` from the caller's own row, `organization` from their active organization's row for its owners and admins only; never from another organization's row the caller created |
| `prompts_functions.keepVariableValue` | mutation | authMutation + RL | userVariableDefaults, threadVariables, threads | FORBIDDEN while impersonating; `user`: the caller's own row, never an organization's row they created (else NOT_FOUND); `organization`: the active organization from the session, owner or admin only (as `setOrganizationVariableDefaults`); `thread`: row.userId == caller (else NOT_FOUND) and the chat's lock; CONFLICT unless `value` is the stored one (the last entry of a repeated name), or when a defaults row was written after it was checked (`patchIf` on `writeId`, a fresh id from every defaults write) | ok — new; drops the one named value from `variablesByImpersonator` ("Keep as mine"); an own edit never clears it |
| `prompts_functions.recordPromptUsage` | mutation | authMutation + RL | prompts | row.userId == caller | ok |
| `prompts_functions.restorePromptVersion` | mutation | authMutation + RL | promptHistory, prompts | row.userId == caller | ok |
| `prompts_functions.searchPrompts` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `prompts_functions.setOrganizationVariableDefaults` | mutation | authMutation + RL | userVariableDefaults | caller-scoped (ctx.user) | ok |
| `prompts_functions.setThreadVariables` | mutation | authMutation + RL | threadVariables, threads | owner helper; row.userId == caller | **fixed** (medium) — thread must be the caller's before a row is created |
| `prompts_functions.setUserVariableDefaults` | mutation | authMutation + RL | userVariableDefaults | caller-scoped (ctx.user) | ok |
| `prompts_functions.togglePromptFavorite` | mutation | authMutation + RL | prompts | row.userId == caller | ok |
| `prompts_functions.updatePrompt` | mutation | authMutation + RL | promptHistory, prompts | row.userId == caller | ok — a change of content or of a variable default adds the editor to its writers (`contentBy`; `contentByOthers` once anyone else wrote part of it, `contentByImpersonator` once anyone did while impersonated; neither clears), not the owner; a variable's name, description or requirement writes no words |
| `prompts_functions.updateThreadVariable` | mutation | authMutation + RL | threadVariables, threads | owner helper; row.userId == caller | **fixed** (medium) — thread must be the caller's before a row is created |
| `run_webhooks_functions.getRunWebhook` | query | authQuery | runWebhooks | caller-scoped (ctx.user); returns the URL and the switch, never the secret, so it stays open while impersonating; reads nothing off the caller's own shard (`lib/own-shard.ts`) | ok — new |
| `run_webhooks_functions.rotateRunWebhookSecret` | mutation | authMutation + RL | runWebhooks | FORBIDDEN while impersonating (`ctx.user.impersonatedBy`; the secret is neither returned nor used); row.userId == caller, on the caller's own shard only (`lib/own-shard.ts`; FORBIDDEN on a shared owner's shard or `__root__`); the new secret is returned once and the old one stops at once | ok — new; rate limit `runWebhooks/update` |
| `run_webhooks_functions.saveRunWebhook` | mutation | authMutation + RL | runWebhooks | FORBIDDEN while impersonating (`ctx.user.impersonatedBy`; the secret is neither returned nor used); row.userId == caller, on the caller's own shard only (`lib/own-shard.ts`; FORBIDDEN on a shared owner's shard or `__root__`); the URL must be https, carry no credentials and no private literal address (`runWebhookUrlProblem`); the secret is created with the first save only and returned once | ok — new; rate limit `runWebhooks/update` |
| `run_webhooks_functions.sendRunWebhookTest` | action | authAction + RL | runWebhooks | FORBIDDEN while impersonating (`ctx.user.impersonatedBy`; the secret is neither returned nor used); row.userId == caller, on the caller's own shard only (`lib/own-shard.ts`; FORBIDDEN on a shared owner's shard or `__root__`); one signed test POST to the saved https URL, redirects not followed, response body not read, only the status and time returned | ok — new; rate limit `runWebhooks/test` |
| `auth_event_webhook_hosts.addEventWebhookHost` | mutation | authMutation + RL | eventWebhookHosts | caller-scoped (ctx.user), owner session only (an API key cannot reach it); a host name only, capped per account | ok — new; rate limit `eventWebhookHosts/update` |
| `auth_event_webhook_hosts.listEventWebhookHosts` | query | authQuery | eventWebhookHosts | caller-scoped (ctx.user) | ok — new |
| `auth_event_webhook_hosts.removeEventWebhookHost` | mutation | authMutation + RL | eventWebhookHosts | caller-scoped (ctx.user); idempotent | ok — new; rate limit `eventWebhookHosts/update` |
| `saas_notification_functions.listNotifications` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `saas_notification_functions.markNotificationsRead` | mutation | authMutation | — | caller-scoped (ctx.user) | ok |
| `saas_usage_functions.createMyNotificationRule` | action | authAction | — | caller-scoped (ctx.user) | ok |
| `saas_usage_functions.deleteMyNotificationRule` | action | authAction | — | caller-scoped (ctx.user) | ok |
| `saas_usage_functions.getMyUsage` | action | authAction | — | caller-scoped (ctx.user) | ok |
| `saas_usage_functions.listMyNotificationRules` | action | authAction | — | caller-scoped (ctx.user) | ok |
| `skills_builder.attachSkillTestDrive` | mutation | authMutation + RL | threads | row.userId == caller | ok |
| `skills_builder.refineBuilderDraft` | action | authAction + RL | — | caller-scoped (ctx.user) | ok |
| `skills_builder.runBuilderTurn` | action | authAction + RL | — | caller-scoped (ctx.user) | ok |
| `skills_bundle.exportBundle` | action | authAction + RL | skills, threads, triggers | owner only: `loadBundleSources` NOT_FOUNDs any id that is not the caller's; participants of an exported group chat are read through `getSkill`; output built from a field whitelist, no secret, owner or organization | ok |
| `skills_bundle.importBundle` | action | authAction + RL | skills, threads, triggers | caller-scoped (ctx.user); parsed and re-planned server-side, skills created through `createSkill` switched off, triggers through `createTrigger` disabled, group chats through the internal `createImportedGroupChat` (participants must be the caller's readable skills); one `importId` imports once (`lib/claim-once`, keyed by caller); rolled back on failure through the internal `removeImportedItem` (owner-only, hard delete) | ok |
| `skills_bundle.listBundleCandidates` | query | authQuery | skills, threads, triggers | caller-scoped (ctx.user): the caller's own skills, threads and triggers; also reads, by id, the skill row of each participant of the caller's group chats that the caller does not own, only to decide whether that group is exportable (`canReadSkill`, organization-shared); nothing of those rows is returned beyond the participant ids already stored in the caller's own thread | ok |
| `skills_bundle.previewBundle` | action | authAction + RL | skills | caller-scoped (ctx.user); reads, creates nothing | ok |
| `skills_functions.createSkill` | mutation | authMutation + RL | skillHistory, skillStats, skills, userSkills | caller-scoped (ctx.user) | ok |
| `skills_functions.deleteSkill` | mutation | authMutation + RL | skillStats, skills | skill access | ok |
| `skills_functions.getAvailableSkillTools` | query | authQuery | — | static registry | ok |
| `skills_functions.getEnabledSkillsMetadata` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `skills_functions.getSkill` | query | authQuery | skillStats, skills | skill access | **fixed** (low) — non-owners get no owner id, org id or source; `isOwner` discriminates |
| `skills_functions.getSkillCount` | action | authAction | — | caller-scoped (ctx.user) | ok |
| `skills_functions.getSkills` | action | authAction | — | caller-scoped (ctx.user) | ok |
| `skills_functions.recordSkillInvocation` | mutation | authMutation + RL | skillInvocations, skillStats, skills, threads | skill access | ok |
| `skills_functions.setSkillAutoRun` | mutation | authMutation + RL | skills, userSkills | skill access | ok |
| `skills_functions.setSkillEnabled` | mutation | authMutation + RL | skills, userSkills | skill access | ok |
| `skills_functions.updateSkill` | mutation | authMutation + RL | skillHistory, skills | skill access; row.userId == caller | ok |
| `skills_generate.generateSkillDraft` | action | authAction + RL | — | caller-scoped (ctx.user) | ok |
| `skills_io.exportSkill` | action | authAction + RL | skillFiles, skills | skill access (`getSkill` decides) | ok |
| `skills_io.fetchSkillFromUrl` | action | authAction + RL | — | caller-scoped (ctx.user); reads public GitHub only, on a host fixed in code (`source-url.ts`); size-capped, no redirects, creates nothing | ok |
| `skills_io.importSkill` | action | authAction + RL | skillFiles, skills | caller-scoped (ctx.user); created through `createSkill`; parsed and size-capped server-side | ok |
| `skills_marketplace.browseSkills` | query | authQuery | skillStats, skills | public skills only, projected | ok |
| `skills_marketplace.forkSkill` | mutation | authMutation + RL | skillHistory, skillStats, skills, userSkills | skill access | ok |
| `skills_marketplace.getSkillDetail` | query | authQuery | skillRatings, skillStats, skills | skill access | ok |
| `skills_marketplace.installSkill` | mutation | authMutation + RL | skills, userSkills | skill access | ok |
| `skills_marketplace.rateSkill` | mutation | authMutation + RL | skillRatings, skillStats, skills | skill access | ok |
| `skills_marketplace.searchSkills` | query | authQuery | — | public skills only, projected | ok |
| `skills_marketplace.uninstallSkill` | mutation | authMutation + RL | skills | caller-scoped (ctx.user) | ok |
| `source_control_freshness.disableWatchWebhook` | mutation | authMutation + RL | watchedRepositories, shardRoutes | row looked up by (ctx.user, host origin from the driver, repository); another user's row is not found; removes the secret and the shard route | ok — new |
| `source_control_freshness.enableWatchWebhook` | mutation | authMutation + RL | watchedRepositories, shardRoutes | row looked up by (ctx.user, host origin from the driver, repository); another user's row is not found; the secret is generated server-side, stored encrypted, returned once and never read back; asking again rotates it | ok — new |
| `source_control_freshness.listWatchedRepositories` | query | authQuery | watchedRepositories | rows read by (ctx.user, host origin from the driver); RLS owner policy under it; the webhook secret is never selected | ok — new |
| `source_control_freshness.refreshWatchedRepositories` | action | authAction + RL | watchedRepositories (internal lease/read/record) | caller-scoped (ctx.user): leases only ctx.user's own repositories, at most 20, then reads the host with ctx.user's GitHub connector grant; an unchanged list is one conditional request | ok — new |
| `source_control_freshness.unwatchRepo` | mutation | authMutation + RL | watchedRepositories, shardRoutes | row looked up by (ctx.user, host origin from the driver, repository); another user's row is not found; the row goes, so no tick polls it and an in-flight poll records nothing | ok — new |
| `source_control_freshness.watchRepo` | mutation | authMutation + RL | watchedRepositories | row stamped with ctx.user and the host origin from the driver, never from args; the address must parse as `owner/name`; one row per repository (case-insensitive), at most 20 per user | ok — new |
| `source_control_functions.getBranchComparison` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; reads only the ahead/behind counts of one base branch and head commit (both vetted before the call) | ok — new |
| `source_control_functions.getDevelopHost` | action | authAction + RL | — | caller-scoped (ctx.user), no host call | ok |
| `source_control_functions.getInbox` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest | ok |
| `source_control_functions.getPullRequest` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest | ok |
| `source_control_functions.getPullRequestChecks` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest | ok |
| `source_control_functions.getPullRequestCommits` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest | ok |
| `source_control_functions.getPullRequestFiles` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest | ok |
| `source_control_guide_functions.applyGuideProposal` | mutation | authMutation + RL | pullRequestGuides, reviewDrafts | guide looked up by (id, ctx.user); another user's guide is not found; writes a comment into the caller's review DRAFT through the Files tab's write path and nothing to the host; a comment proposal applies once, a label never; refused (`head_moved`) when the head the page shows is not the guide's | ok — new |
| `source_control_guide_functions.dismissGuideProposal` | mutation | authMutation + RL | pullRequestGuides | guide looked up by (id, ctx.user); another user's guide is not found; changes the proposal's status only | ok — new |
| `source_control_guide_functions.generateGuide` | action | authAction + RL | pullRequestGuides | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the head commit is read from the host, never taken from args; reads only (no host write is reachable from it); one guide at a time per pull request; the job is queued first, then one unit of the daily text quota is charged (a refused send charges nothing, a refused charge fails the row); refused for guests | ok — new |
| `source_control_guide_functions.getGuide` | query | authQuery | pullRequestGuides | guides looked up by (ctx.user, host origin from the driver, repository, number); RLS owner policy under it | ok — new |
| `source_control_guide_host.startHostGuide` | action | authAction + RL | pullRequestGuides, devices, acpSessions, threads | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the head commit is read from the host, never taken from args; the device is looked up by (id, ctx.user) and the (agent, folder) pair must be one its manifest offers and whose label names the repository; reads only on the Git host; the coding agent runs in the user's own checkout and its answer is checked like the cloud model's before it is kept; one guide at a time per pull request; refused for guests; on a computer limited to some projects the session is filed under the caller's own project that lists the repository, is in the computer's scope and is writable by them (checked again by the start), else refused `out_of_scope` with nothing written | ok — new |
| `source_control_merge_functions.getMergeStatus` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; refused when the driver does not declare the capability | ok — new |
| `source_control_merge_functions.mergePullRequest` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; a user action, confirmed in the UI; names the head commit the person saw, so the host refuses it if the branch moved; the host's rules may refuse it and its reason is returned; refused when the driver does not declare the capability | ok — new |
| `source_control_merge_functions.rerunCheck` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; a user action, confirmed in the UI; one check or job, never the whole workflow; refused when the driver does not declare the capability | ok — new |
| `source_control_merge_functions.setAutoMerge` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; a user action, confirmed in the UI; the host's rules decide when it merges; refused when the driver does not declare the capability | ok — new |
| `source_control_pull_request_actions.editPullRequest` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; a user action, confirmed in the UI; refused when the driver does not declare the capability; at least one of title or description must be given; the host may refuse the edit and its reason is returned | ok — new |
| `source_control_pull_request_actions.requestReviewers` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; a user action, confirmed in the UI; refused when the driver does not declare the capability; adds logins only, never removes a reviewer; at most 15 logins a call | ok — new |
| `source_control_pull_request_actions.revertPullRequest` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; a user action, confirmed in the UI; refused when the driver does not declare the capability; opens a new pull request that reverts a merged one, the host refuses an unmerged one | ok — new |
| `source_control_pr_status.getPullRequestStatus` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; reads only; check names and review excerpts are capped; only reviews from reviewers with a standing on the repository (owner, member, collaborator) count; a closed or merged pull request costs one host call | ok — new |
| `source_control_pr_threads.getForThread` | query | authQuery | pullRequestThreads | link looked up by (ctx.user, threadId); another user's link is not found; RLS owner policy under it | ok — new |
| `source_control_pr_threads.listForPullRequest` | query | authQuery | pullRequestThreads | rows looked up by (ctx.user, repository and number checked against the driver's own address rules); RLS owner policy under it | ok — new |
| `source_control_pr_thread_attach.attachPullRequests` | action | authAction + RL | pullRequestThreads (via internal recordAttachedPullRequests) | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; each pull request is read from the host with that grant before any row is written, and a read the host refuses is reported for that pull request only; the internal write checks the thread is the caller's and not deleted; the address is validated against the driver's repository rules; at most 10 a call and 20 links a thread | ok — new |
| `source_control_pr_thread_attach.listForThread` | query | authQuery | pullRequestThreads | rows looked up by (ctx.user, threadId); another user's thread lists nothing; RLS owner policy under it | ok — new |
| `source_control_pr_thread_attach.countsForThreads` | query | authQuery | pullRequestThreads | rows looked up by (ctx.user, each threadId asked for, at most 200 ids and 25 rows each); another user's thread counts nothing; a link its thread's soft delete flagged is not counted; RLS owner policy under it | ok — new |
| `source_control_pr_threads.startWorkOnPullRequest` | mutation | authMutation + RL | pullRequestThreads, threads, messages | thread, its first turn and the link are stamped with ctx.user; the address is validated against the driver's repository rules and the URL is built from the host's origin, never from args; one attached link per (user, repository, number), so a second call opens nothing | ok — new |
| `source_control_review_drafts.deleteDraftComment` | mutation | authMutation + RL | reviewDrafts | draft looked up by (ctx.user, host origin from the driver, repository, number); another user's draft is not found; refused while a submit holds it | ok — new |
| `source_control_review_drafts.discardReviewDraft` | mutation | authMutation + RL | reviewDrafts | draft looked up by (ctx.user, host origin from the driver, repository, number); refused while a submit holds it | ok — new |
| `source_control_review_drafts.getReviewDraft` | query | authQuery | reviewDrafts | draft looked up by (ctx.user, host origin from the driver, repository, number); RLS owner policy under it | ok — new |
| `source_control_review_drafts.saveDraftComment` | mutation | authMutation + RL | reviewDrafts | row stamped with ctx.user, host origin from the driver, never from args; one commit per draft, 100 comments, bounded text; refused while a submit holds it | ok — new |
| `source_control_review_drafts.setDraftReview` | mutation | authMutation + RL | reviewDrafts | row stamped with ctx.user, host origin from the driver, never from args; refused while a submit holds it | ok — new |
| `source_control_review_functions.getReviewThreads` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest | ok — new |
| `source_control_review_functions.getViewedFiles` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest | ok — new |
| `source_control_review_functions.replyToReviewThread` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; a user action, posted at once | ok — new |
| `source_control_review_functions.setFileViewed` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; a user action | ok — new |
| `source_control_review_functions.setReviewThreadResolved` | action | authAction + RL | — | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; a user action | ok — new |
| `source_control_review_functions.submitReview` | action | authAction + RL | reviewDrafts (internal claim/finish/release) | caller-scoped (ctx.user): the GitHub connector grant of ctx.user; the host's own access rules decide the rest; reads only ctx.user's own draft, one host call, clears the draft only after the host confirmed the review | ok — new |
| `sub_agents_role_settings.getSubAgentRoles` | query | authQuery | — | caller's own `userSettings`; a project through `readableProject` (owner or organization member), `editable` is `mayEditProject` (owner only) | ok — new |
| `sub_agents_functions.createWorker` | mutation | authMutation | subAgentRuns, threads, threadRelationships, idempotencyClaims, acpSessions, deviceCalls | lead thread owner == caller (else a refusal, nothing created); `clientId` claimed under `worker-dispatch` before the rate limit; admission charges nothing; a `host` runner names a device owned by the caller (`devices.userId`) and an (agent, folder) pair that device offered (else nothing is created), and needs the device online; the session and its signed `acp_start` are written in the same transaction | ok |
| `sub_agents_functions.cancelRun` | mutation | authMutation + RL | subAgentRuns, threads, notifications | run.userId == caller AND parent thread owner == caller (else NOT_FOUND); ended run is a no-op | ok — new |
| `sub_agents_functions.dispatchToWorker` | mutation | authMutation | subAgentRuns, idempotencyClaims, acpSessions, deviceCalls, persistentStreams, messages | worker's first run `userId` == caller (else NOT_FOUND, as a missing id); lead owned by caller; `clientId` claimed under `worker-dispatch` before the rate limit; archived or locked worker refused, a busy one queues the run behind its current one; a host worker's message is the signed `acp_send` of its own session (`acp/lib/send-turn.ts`), never a charge, and fails the run at once when the computer is offline (a computer that is only busy keeps it queued and retried) | ok |
| `sub_agents_functions.stopWorker` | mutation | authMutation + RL | subAgentRuns, threads, idempotencyClaims | worker's first run `userId` == caller (else NOT_FOUND, as a missing id); `clientId` claimed under `worker-stop`; `current` ends only the named `runId`, and only while that run of this worker is live (a stale view ends nothing); `all_queued` the worker's own live runs (queued charge nothing); a stopped running run takes the caller's sub-agents it started down with it | ok — new |
| `sub_agents_functions.setWorkerPolicy` | mutation | authMutation + RL | threads | lead thread `userId` == caller and not deleted (else NOT_FOUND); `hostDispatch` is always `ask`; hourly cap bounded | ok — new |
| `sub_agents_functions.getWorker` | query | authQuery | subAgentRuns, threads | thread.userId == caller AND first run.userId == caller (else null) | ok — new |
| `sub_agents_functions.getRunByToolCall` | query | authQuery | subAgentRuns | caller-scoped (ctx.user) — index `by_user_and_toolCallId` pinned to the caller | ok |
| `sub_agents_functions.listActiveWorkerRuns` | query | authQuery | subAgentRuns, threads | caller-scoped (ctx.user) — index `by_user_and_status` pinned to the caller; bounded | ok — new |
| `sub_agents_functions.listSubAgentApprovals` | query | authQuery | subAgentRuns, threads, toolApprovalRuns, messages | parent thread `userId` == caller and not deleted (else NOT_FOUND), a locked parent only with its unlock proof; only `awaiting` runs, child threads and approval rows whose `userId` == caller; locked children skipped; child admitted as the caller's own before its messages are read; bounded (10 runs, 10 requests), tool input cut to 4,000 characters; the answer still goes through `respondToToolApproval` on the child thread | ok — new |
| `sub_agents_functions.listWorkers` | query | authQuery | subAgentRuns, threads | runs and threads filtered to the caller (`userId`); a stranger's lead id reads nothing | ok — new |
| `system_prompts_functions.createPreset` | mutation | authMutation | systemPromptPresets | caller-scoped (ctx.user) | accepted — own rows; no rate limit |
| `system_prompts_functions.deletePreset` | mutation | authMutation | — | row.userId == caller | accepted — own rows; no rate limit |
| `system_prompts_functions.listPresets` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `system_prompts_functions.updatePreset` | mutation | authMutation | — | row.userId == caller | accepted — own rows; no rate limit |
| `tasks_functions.cancelTask` | mutation | authMutation + RL | tasks | owner helper | ok |
| `tasks_functions.createGoal` | mutation | authMutation + RL | goals | caller-scoped (ctx.user) | ok |
| `tasks_functions.createTask` | mutation | authMutation + RL | goals, skills, tasks | caller-scoped (ctx.user) | ok |
| `tasks_functions.deleteGoal` | mutation | authMutation + RL | goals | owner helper | ok |
| `tasks_functions.deleteTask` | mutation | authMutation + RL | tasks | owner helper | ok |
| `tasks_functions.getTaskBoard` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `tasks_functions.getTaskRuns` | query | authQuery | tasks | owner helper | ok |
| `tasks_functions.listTaskSkillOptions` | query | authQuery | — | skill access | ok |
| `tasks_functions.reviewTask` | mutation | authMutation + RL | tasks | owner helper | ok |
| `tasks_functions.runTask` | mutation | authMutation + RL | tasks | owner helper | ok |
| `tasks_functions.updateGoal` | mutation | authMutation + RL | goals | owner helper | ok |
| `tasks_functions.updateTask` | mutation | authMutation + RL | goals, skills, tasks | owner helper | ok |
| `tasks_suggestions.acceptTaskSuggestion` | mutation | authMutation + RL | taskSuggestions, goals, skills, tasks | row.userId == caller (else NOT_FOUND); refused while the switch or memory is off or the row is not pending; creates the task through `insertTask` | ok — new |
| `tasks_suggestions.dismissTaskSuggestion` | mutation | authMutation + RL | taskSuggestions | row.userId == caller (else NOT_FOUND); pending rows only | ok — new |
| `tasks_suggestions.listTaskSuggestions` | query | authQuery | taskSuggestions | caller-scoped (ctx.user); pending rows only, at most 20; empty while the switch or memory is off | ok — new |
| `triggers_functions.createTrigger` | mutation | authMutation + RL | triggers | caller-scoped (ctx.user); botId must be a bot the caller owns; an event page source must pass the SSRF URL check and a thread source must be a thread the caller can read (owner or grant) | ok |
| `triggers_functions.deleteTrigger` | mutation | authMutation + RL | triggers | row.userId == caller | ok |
| `triggers_functions.getTriggerExecutions` | query | authQuery | triggers | row.userId == caller | ok |
| `triggers_functions.getTriggers` | query | authQuery | — | caller-scoped (ctx.user) | ok |
| `triggers_functions.rotateWebhookSecret` | mutation | authMutation + RL | triggers | row.userId == caller; webhook triggers only; the new secret is returned once and the previous one is kept only on an opt-in 24 h overlap | ok |
| `triggers_functions.setTriggerEnabled` | mutation | authMutation + RL | triggers | row.userId == caller; at most 10 event triggers switched on per caller | ok |
| `triggers_functions.testRunTrigger` | action | authAction + RL | triggers | row.userId == caller | ok |
| `triggers_functions.updateTrigger` | mutation | authMutation + RL | triggers | row.userId == caller; a new botId must be a bot the caller owns; a new event source is checked as on create | ok |
| `usage_activity.getActivityHeatmap` | query | authQuery | usageDaily | caller-scoped (ctx.user) | ok — new; at most 378 rows via `(userId, skillKey, date)` |
| `usage_activity.getSkillBreakdown` | query | authQuery | usageDaily | caller-scoped (ctx.user) | ok — new; at most 4000 rows via `(userId, date)` |
| `usage_activity.getProjectBreakdown` | query | authQuery | usageDaily, projects | caller-scoped (ctx.user); a project's title only through `readableProjectTitles` (owner or current org member, the shared `mayReadProject` rule; no row-level-security re-read, as only titles are returned) | ok — new; reads at most 743 total rows + 4001 project rows via `(userId, skillKey, date)`, sums at most 742 + 4000 (the extra row tells a full read from a cut one); titles for at most 100 projects in batches of 90 ids: their rows through `systemDb` (`_id in`), then the caller's memberships in their organizations — as many project rows as one page of the project list |
| `usage_activity.getProjectUsage` | query | authQuery | usageDaily | caller-scoped (ctx.user); only the caller's own rows for the project id | ok — new; reads at most 743 rows via `(userId, projectKey, date)`, sums at most 742, with `truncated` when the period holds more |
| `usage_backfill.getUsageBackfillStatus` | query | authQuery | usageBackfill | caller-scoped (ctx.user) | ok — new; one row via `by_userId` |
| `usage_backfill.startUsageBackfill` | mutation | authMutation | usageBackfill | caller-scoped (ctx.user); no args | ok — new; idempotent — schedules at most one step chain per 5-minute lease, the walk reads only the caller's own shard |
| `usage_organization.getOrganizationProjectUsage` | action | authAction + RL (`usage/organization`, its own budget) | usageOrganizationContributors, projects, usageOrganizationReplies (member shards) | admins and owners of the caller's active organization only: the active organization must be the one asked for, and the role is read from the primary (`organizationUsageScope`); a walk is bound to its organization by its arguments | ok — new; at most 40 member shard calls per walk (`MAX_MEMBER_CALLS`, with the scope reads under a Free Worker's 50 subrequests) through `callOnShard`, each reading only its member's ledger rows under the organization over the period's closed UTC weeks, at most 500 rows × 20 pages per member; a total is released only from whole cohort-weeks where every member of the cohort was active (five, or the members left in a sealed cohort that lost some, never fewer than three: `MIN_MEMBERS_SHORT_COHORT`) and five members per named project (`releaseCells`), so no two totals differ by one member's spend except across a member's departure (owner's decision); 200 projects; the client adds the pages up |
| `vault_functions.deleteAttachments` | mutation | authMutation + RL | — | row.userId == caller | **fixed** (medium) — uploader-only; org members could delete each other's files |
| `vault_functions.findAttachmentByKey` | query | authQuery | — | file access | **fixed** (medium) — owner or a grant on the file's chat |
| `vault_functions.getAttachment` | query | authQuery | files | file access | **fixed** (medium) — owner or a grant on the file's chat; org membership grants nothing |
| `vault_functions.getAttachmentsForChat` | query | authQuery | — | thread access (owner/grant) | ok |
| `vault_functions.getAttachmentsForOrganization` | query | authQuery | — | row.userId == caller | **fixed** (medium) — the caller's own uploads in the active org only |
| `vault_functions.getAttachmentsForUser` | query | authQuery | — | caller-scoped (ctx.user) | **fixed** (medium) — the caller's own uploads only (merged in other members' org files) |
| `vault_functions.getDownloadUrl` | action | authAction | files | file access (owner or org) | **fixed** (medium) — via `getAttachment`: owner or chat grant |
| `vault_functions.getStorageUrl` | query | authQuery | — | file access | **fixed** (medium) — owner or a grant on the file's chat |
| `vault_functions.saveGeneratedImage` | action | authAction + RL | — | caller-scoped (ctx.user) | **fixed** (low) — MIME allow-list and size cap enforced |
| `vault_functions.saveVaultFile` | action | authAction + RL | files (via `insertVaultFile`) | org membership/role; key rebuilt under the CALLER's staging prefix from `uploadId`; an object stamped for another purpose is refused; real size (5 MB), type and leading bytes checked before the object moves to a server-minted key | **fixed** (low-medium) — organizationId must be the active org; size/type were client-declared and now come from the stored bytes |
| `vault_functions.syncMetadata` | action | authAction | — | caller-scoped (ctx.user) | **fixed** (low) — patches only the caller's row |
| `vault_site_logins.deleteSiteLogin` | mutation | authMutation + RL | savedSiteLogins | refused while impersonating; row.userId == caller | ok |
| `vault_site_logins.listSiteLogins` | query | authQuery | savedSiteLogins | caller-scoped (ctx.user), impersonating admin included (as the API key list: it carries no secret); never the password or its ciphertext | ok |
| `vault_site_logins.saveSiteLogin` | mutation | authMutation + RL | savedSiteLogins, bots | refused while impersonating (the agent types a login in the owner's own turns, so a planted or swapped one, or a teammate added to it, would outlive the impersonation); row.userId == caller; only the caller's own existing bots are stored as teammates (deleted ids are dropped), at most 20 kept; the site never changes on edit; the optional sign-in page must be an https:// URL without credentials on exactly the login's origin; password `v.sensitive`, stored encrypted | ok |
| `voice_functions.authorizeScribeToken` | mutation | authMutation + RL | user | caller-scoped (ctx.user) | ok |
| `voice_speech.synthesizeSpeech` | action | authAction + RL | — (rate limits, gateway) | caller-scoped (ctx.user); no id in args, nothing persisted; guests refused; text capped per call, charged by length to `voice/dailySpeechChars` before the gateway call, and the gateway deducts the per-character cost from the caller's credits (BYOK FAL key → `byok`) | ok |
| `voice_transcription.transcribeClip` | action | authAction + RL | — (rate limits, gateway) | caller-scoped (ctx.user); no id in args; the clip and its text are persisted nowhere; guests refused; clip capped by size and stated length, its seconds charged to `voice/dailyTranscribeSeconds` before the gateway call, and the gateway deducts the provider-measured cost from the caller's credits (BYOK OpenAI key → `byok`) | ok |
| `workflow_executor.executeWorkflow` | action | authAction + RL | projects | caller-scoped (ctx.user); video nodes: guests refused, paid-plan video models need a paid plan or admin of the run's account (the session's active organization, or personal), and that same account is checked for credits and charged; the daily video quota is checked before each clip (`workflow/run-setup.ts`, `workflow/video-billing.ts`) | ok |
| `workflow_functions.createExecution` | mutation | authMutation + RL | projects | row.userId == caller | ok |
| `workflow_functions.createNodeExecution` | mutation | authMutation + RL | workflowExecutions | row.userId == caller | ok |
| `workflow_functions.createWorkflow` | mutation | authMutation + RL | — | org membership/role | **fixed** (medium) — organizationId must be the active org |
| `workflow_functions.getExecution` | query | authQuery | workflowExecutions | row.userId == caller | ok |
| `workflow_functions.getWorkflow` | query | authQuery | projects | row.userId == caller | ok |
| `workflow_functions.listExecutions` | query | authQuery | projects | row.userId == caller | ok |
| `workflow_functions.listNodeExecutions` | query | authQuery | workflowExecutions | row.userId == caller | ok |
| `workflow_functions.listWorkflows` | query | authQuery | — | caller-scoped (ctx.user) | **fixed** (high) — via `agent_projects.listProjects`; the machine and folder are owner-only |
| `workflow_functions.updateExecutionStatus` | mutation | authMutation + RL | workflowExecutions | row.userId == caller | ok |
| `workflow_functions.updateNodeExecution` | mutation | authMutation + RL | — | row.userId == caller | ok |
| `workflow_functions.updateWorkflowContent` | mutation | authMutation + RL | projects | row.userId == caller | ok |
| `workflow_gallery.browseGallery` | query | publicQuery | projects | none (public rows) | **fixed** (low) — explicit projection without owner id; page size clamped to 50 |
| `workflow_fork.forkWorkflow` | action | authAction + RL | projects, files (author shard) → files, projects (caller shard) | row.userId == caller | ok — reads only the author's vault rows the public graph names, on the author's shard. Chat-file grants go to the forker for the author's image files and for a file node's reference video or audio only (`workflow/images.ts#grantWorkflowFiles`); a document a file node names is never granted, so its extracted text cannot reach the forker's prompts |
| `workflow_gallery.getFeaturedWorkflows` | query | publicQuery | projects | none (public rows) | **fixed** (low) — explicit projection without owner id |
| `workflow_gallery.getPublicWorkflow` | action | publicAction | projects → files (author shard) | share token | **fixed** (low) — explicit projection without owner id or fork lineage. An action: signs on the author's shard |
| `workflow_gallery.publishWorkflow` | mutation | authMutation + RL | projects | row.userId == caller | ok |
| `workflow_gallery.unpublishWorkflow` | mutation | authMutation + RL | projects | row.userId == caller | ok |
| `workflow_gallery.updateGalleryMeta` | mutation | authMutation + RL | projects | row.userId == caller | ok |
| `workflow_generate.generateWorkflowFromPrompt` | action | authAction + RL | — | caller-scoped (ctx.user) | accepted — rate-limited; platform-paid |
| `workflow_presence.checkNodeLock` | query | authQuery | projects | workflow owner; row.userId == caller | ok |
| `workflow_presence.disconnect` | mutation | authMutation | — | row.userId == caller | ok |
| `workflow_presence.heartbeat` | mutation | authMutation | projects, workflowPresence | workflow owner; row.userId == caller | accepted — no rate limit; own rows only |
| `workflow_presence.listPresence` | query | authQuery | projects | workflow owner | ok |
| `workflow_presence.listVersions` | query | authQuery | projects | workflow owner | ok |
| `workflow_presence.restoreVersion` | query | authQuery | — | workflow owner | ok |
| `workflow_presence.saveVersion` | mutation | authMutation | projects, workflowVersions | workflow owner | accepted — no rate limit; `v.any()` content into the caller's own workflow |

  Saved site logins reach a run only through the internal `vault_site_logins.listUsableSiteLogins` and
  `siteLoginForFill`, never a client procedure. The one that uses them is the agent's `signInWithSavedLogin` tool
  (`chat/tools/site-login.ts`): approved by the person every time (`needsApproval: true`, `BUILTIN_TOOLS_NEEDING_A_PERSON`:
  no override, time-boxed allow, thread mode or headless run lifts it), refused while a person holds the browser
  (`beginSessionUse`), and limited to the owner's allowed and blocked domains. The server decrypts the password inside
  `chat_tools_site_login_node.fillSavedLogin` and hands it only to the browser renderer, which opens the login page and
  types in one call. The page is the sign-in page saved with the login, or its site's front page; the model names the site
  only, never the page the password is typed into. The renderer types only on the login's exact origin (checked after redirects and before each field) and the password
  only into a password field, sending the form only by POST to that origin; the URL, title and errors read back, the action row (`login`, the site only) and the
  session row never carry it. An approved call's step is read back from the saved rows of the turn (`approvedStepRefusal`). Both decide only through `vault/site-login-turn.ts#siteLoginTurnVerdict`,
  an ALLOWLIST: anything not known to be safe refuses. The turn must be the owner's own at the app
  (`isOwnInteractiveTurn`: `startedBy` the owner, origin `lead`, not headless, not impersonated; a public API run records
  the key's owner as `startedBy`, so that alone is not enough). Impersonation is recorded on the run's job at `/chat/start`
  from the session, never the body, and carried by a pause and an approval's snapshot; an approval, question or secret
  answered while impersonating, or from a sign-in whose session cannot be read as the owner's own, marks the
  continuation impersonated (`claimToolApproval`, `auth/lib/caller-session.ts`); a run that recorded none, or a
  turn missing its prompt or system-prompt kinds, gets no login (`ToolCtx.runTurn`, `siteLoginTurnOf`). Offered built-in
  tools only, its system prompt only the app's instructions, the owner's personalization, the teammate's instructions,
  our own agent and search mode text and the task plan (enabled skills, an invoked skill and the attached-documents note
  refuse). The thread must pass
  `loadEligibleThread`, be tagged `chat` and nothing else, and not be a coding agent's, handed over, imported, derived
  (any `threadRelationships` row) or summarised. Every saved row on the prompt's path, prompt included, and every one of
  the step's messages must be the owner's own typed text, the lead model's own reply (`agentName` a model id or unset; no
  speaker, coding agent, sources, memories, file, marks or unknown parts) or the result of `SAFE_RESULT_TOOLS`. A
  teammate's thread gets only the logins naming it. Text the owner did not type is marked where it is saved
  (`lib/not-typed-text.ts`, `providerOptions.neore.notTyped`) and refused by name. The web client never matches text: the
  composer draft itself carries the mark (`composerDraftFrom`, `features/chat/core/utils/draft-origin.ts`) from when it is
  filled until it is sent or emptied, through edits, a pane switch, a reload, the queue and a failed send, and each send
  names it as `draftFrom`. Its sources: a `?prompt=` link or a chat's `?initialMessage=` (`promptLink`), an
  saved prompt whose current words (content and variable defaults) the viewer did not all write themselves (`sharedPrompt`: every write of them records `contentBy` from the session and sets `contentByOthers` / `contentByImpersonator` once anyone else, or anyone impersonated, wrote part of them, which only a restore clears; a copy or restore carries the copied words' record, and a row without them is the viewer's only as their own personal prompt; `prompts/content-author.ts`; the `?promptId=` loader decides only once the session has loaded), a desktop `neore://new?text=` link, share or Quick Composer (`shellLink`),
  forwarded messages (`forwarded`), a reply's text sent as a prompt by Generate image/video (`assistantText`), a clicked
  suggestion: follow-ups, the welcome screen, search, canvas quick actions, onboarding templates (`suggestion`), the
  prompt improver's Apply (`improvedPrompt`), a media gallery item's stored prompt, edited or not (`galleryPrompt`), an
  organization's variable default or active name filled into a prompt, not a value the viewer typed into the fill dialog (`organizationValue`), and an admin's prompt sent again (`impersonated`); prompt history recall and Restore to input keep every mark. Any
  prompt, edit, steer or local turn an admin sent while impersonating (or, on `/chat/edit`, under a sign-in that cannot
  be confirmed) is marked by the server. So is whatever a browser extension sends (`extension`): it relays page and
  selection text. The owner's own desktop and phone apps count as the owner typing (first-party apps they signed in to).
  Which app a grant is for is recorded on its session row (`session.clientGrant`) by the code exchange, from the redirect
  URI the code was issued for, never from the request; a grant (`gsid`) whose row names no app, or one nobody classified,
  reads as the extension's (`auth/lib/sign-in-standing.ts`). An approval, question or secret answered from an extension
  marks its continuation impersonated, and a `/chat/start` from one records the turn so. The Chrome build signs in with
  the web app's own cookie (`sid`), which no server-side record tells from the web app: its text counts as typed until
  it moves to a grant. The client's `draftFrom` only ever restricts. A quoted reply is not marked: its `>` lines refuse the turn on the server. A bot's name and instructions, the owner's
  personalization and language and their variable values (user, organization and thread rows) an admin wrote while impersonating are
  marked on the row from the session, never from args, and the mark stays until the owner's "Keep as mine" clears that one field (refused while impersonating; `instructionsByImpersonator`,
  `personalizationByImpersonator`, `variablesByImpersonator`, which names only the values the admin changed or added); the run names that system-prompt text with a refused kind
  (`chat/lib/system-context-kinds.ts`) and `getResolvedVariables` reports the values as `impersonated`, which marks the
  draft. An accepted ghost-text completion is `suggestion`; Restore to input and prompt history of another person's message
  in a shared chat are `collaborator`.

## Removed from the client surface in this audit

| procedure | was | now | why |
| --- | --- | --- | --- |
| `agent_vector.paginate` | bare `query` | `internalQuery` | paged EVERY user's embedding ids with no identity check at all; unbounded `limit` on the root shard; no caller |
| `agent_api_keys.validate` | bare `query` | deleted | an existence oracle over playground key ids (the id is the credential); was internal with no caller. `issue` and `destroy` (internal, no caller) went with it; the `playgroundApiKeys` table stays |

## HTTP routes

Identity for every route but `/api/v1/*` is resolved in `backend/src/server.ts`
(`resolveIdentity`: bearer JWT verified against our JWKS with `iss`/`aud` pinned,
else the better-auth cookie, never one an extension origin sent — `src/extension-cookie.ts`
strips it first). No route takes identity from a header.

| route | auth | ownership check | status |
| --- | --- | --- | --- |
| `POST /chat/start` | gateway HMAC + forwarded JWT | thread write access; regenerate owner; `fileIds` via `getFile(userId)`; `guestMessageId`: the caller's own HELD note on a live link, left in this thread, text model only, never with a `goal` (all refused with 400 before the `guest-send` claim and the charge, each with its own code: `GUEST_NOTE_NOT_SENDABLE`, `GUEST_NOTE_NEEDS_TEXT_MODEL`, `GUEST_NOTE_AS_GOAL`, `GUEST_LINK_ENDED` for a lapsed link, also when it lapses between the note's read and its claim), saved from its stored text as `guestTextPart` and never used to pick a skill; one send per note (a second answers 409 `GUEST_NOTE_ALREADY_SENT`, or `GUEST_NOTE_BEING_SENT` while another send holds the claim; `guest-send` claim taken before the daily charge, released if the charge is refused or the save fails, settled after a 5-min lease, or at once on a failed save, from the message tagged with the note id; a walk past 3 pages takes the note as sent, `past-scan`); the note is marked sent in the write that records the saved message; `draftFrom` (a known source only, else 400 before anything is saved or charged) and an impersonating session mark the prompt as not typed (`lib/not-typed-text.ts`) | **fixed** (high) — `getCurrentUserInternal` never read `isAnonymous`/`role` from the user row, so guests ran any (paid) model on the free-tier quota and admins never got their exemption |
| `POST /chat/media` | JWT / cookie | thread write gate, then `message.userId === caller` or thread owner (the owner regenerates a collaborator's prompt) | **fixed** (high) — no quota at all: guests refused, `numImages` clamped to 4, each call charged to `chat/daily{Image,Video,Audio}` (`/chat/start` no longer pre-charges media prompts) |
| `POST /chat/edit` | JWT / cookie | thread owner; `getFile(userId, threadId)`; the edit keeps the original's not-typed mark, and `draftFrom`, an impersonating session, one that cannot be confirmed or a browser extension's grant (`extension`) adds one | **fixed** (medium) — every edit regenerates; now charged to `chat/dailyText` |
| `POST /chat/improve-prompt`, `/chat/optimize-system-prompt`, `/chat/iterate-prompt` | JWT / cookie | `runOptimizer` checks thread read access | **fixed** (high) — a body `threadId` loaded a stranger's recent messages into the prompt whose rewrite came back to the caller |
| `POST /prompts/optimize` | JWT / cookie, resolved on the route | no ids | **fixed** (functional) — the internal action read `identity.subject`, which `resolveIdentity` never sets, so every caller got "unauthorized"; the route now resolves the caller and passes `userId` |
| `POST /workflow/stream` | JWT / cookie | `getWorkflow` owner check | **fixed** (low) — rate-limited with `workflow/execute`, the budget `executeWorkflow` already had; video nodes gated and charged exactly as `executeWorkflow`, from the same session-derived account (`workflow/run-setup.ts`) |
| `POST /mcp/resource`, `/mcp/tool` | JWT / cookie | server looked up by caller; tool permission modes | ok |
| `POST /chat/chunks`, `/gateway/usage-report` | gateway HMAC, constant-time, 30 s window | stream id vouched for by the gateway's stream token | ok |
| `POST /gateway/notifications` | gateway HMAC, constant-time, 30 s window; 401 while the secret is unset | `userId` in the signed body names the shard (`forShard(userId)`); batch capped at 50, schema-validated; `notify()` dedupes per rule and hour | ok — new |
| `POST /messenger/{telegram,slack,discord}/:id` | platform signature | pairing gate (`messenger/pairing.ts`); event dedupe | **fixed** (low) — the first sender to reach a bot claimed it. Now only the contact who sent `/pair <code>` (one-time, 15 min, SHA-256 at rest, 5 guesses / 15 min per connection) is answered; strangers get one "this bot is private" reply per hour. Discord's signed timestamp is now checked (±5 min) and all three dedupe by event id |
| `/messenger/{whatsapp,line,feishu,teams,wechat}/:id` | platform signature / JWT | pairing gate via `acceptInbound`; dedupe | **fixed** (low) — same pairing gate, applied after the dedupe claim |
| `POST /browser/release` | none: the body is a `release` token `takeControl` returned to a claim's holder alone (HMAC-SHA256 under `STORAGE_SIGNING_SECRET` over shard, thread and claim, compared in constant time; `browser/release-token.ts`), as plain text, since a closing page's beacon carries no `Authorization` header; an optional second line `handed_back` (anything else: 401), not signed, as the holder may choose either reason through `handBack` too | after the token verified, `releaseControl` (internal mutation) on the shard the token names, crossing as the system: the same checks and writes as `handBack` with `left`, or `handed_back` when the body says so (a page closed while its own hand back was out) (`returnLease`): ends the lease only while its `claim` is the token's and it has not lapsed; when the token's claim is the one a renewal still being minted replaces (`renewing`), it only records `renewingEnded` with that reason, and the renewal decides; a newer claim (another tab's, or another person's) is left as it is; a resend after it ended writes nothing | ok — new; a body that is not a token this backend signed is 401 before any database is touched (read through a 2 KiB cap); a proven token is charged per client address on the root shard (`browser/releaseIp`, by `clientBucket`: an IPv6 sender by its /64; fail-closed: a limiter outage is 429 too, and the lease ends at its idle timeout), 429 past it; every other answer is the same 204, so it reveals nothing about a lease (an internal failure is a 500) |
| `POST /hosts/ingest` | per-device HMAC over the exact payload, `turn` domain (`devices/lib/signing.ts`), fresh `issuedAt`; device owner from the `.global()` `shardRoutes` row `device:<id>` | `thread.userId == device.userId`, `thread.runner == "host"`, the thread's `acpSessions` row names this device and desktop session; stream `userId`/`threadId` match; events claimed once by `(turnId, seq)` | ok — new; every auth failure is the same 401 and the per-device limit (`hosts/ingest`, after verification) never moves for one; body capped at 256 KiB while reading; per-address flood guard in the isolate; a post into another user's or a cloud thread is 403 |
| `POST /hosts/send` | the owner's bearer JWT (`getCurrentUserInternal`), on their own shard (`onCallerShard`) | `thread.userId == caller`, `thread.runner == "host"`, the thread's session names the caller's device; one live host stream per thread; claim-once `host-send` by `<userId>:<requestId>`; a locked chat needs the owner's live `unlockProof` (checked after the duplicate check, so a retry of an earlier send still answers as one) | ok — new; body capped to 30,000 characters and the signed call to 32 KiB; per-user limit `hosts/send`; a stranger's, cloud or missing thread is the same 404; nothing is sent to the computer except a signed `acp_send` |
| `POST /hosts/uploads`, `PATCH\|HEAD /hosts/uploads/:uploadId` | per-device HMAC over a payload carried in a header (`neore-device-request`), `upload` domain (`devices/lib/signing.ts`), fresh `issuedAt`; device owner from the `.global()` `shardRoutes` row `device:<id>`, then the signature on that owner's shard (`acp/upload-http.ts`) | the TUS handler is built for the device's owner alone: the staging key and the upload state sit under that user's prefix, so another user's upload id answers 404; every signed field (method, path's upload id, declared size and type, `Upload-Offset`, SHA-256 of the body) is checked against the request before the handler sees it, a create's nonce is claimed once, `?purpose=`, `DELETE` and `GET` are refused, and only the host type list (no SVG, HTML or script) and `HOST_MEDIA_MAX_BYTES` are taken | ok — new; every authentication failure is the same 401 and nothing is read from the body first; the create is charged to `hosts/uploads/create`; the ingest then finalizes the upload for the device's verified owner (`acp/upload.ts`), never for an id or key a device names |
| `POST /triggers/webhook/:triggerId` | per-trigger HMAC over `<timestamp>.<body>`, constant-time | trigger → owner | **fixed** (low) — `X-Neore-Timestamp` must be within ±5 min and is signed with the body; each signature is accepted once (`triggerWebhookDeliveries`, 15 min); 60 deliveries/min per trigger; unsigned requests (legacy rows without a secret) are refused. Breaking for senders: documented in the trigger settings UI |
| `/extension/auth/*` | JWT / PKCE code / session token | own user | ok — both extension builds (Chrome and Firefox) sign in only here and send the grant's bearer; a request from an extension origin has its cookie stripped before any auth runs (`src/extension-cookie.ts`), and no extension origin is in CORS or better-auth's trusted origins, so an extension cannot use the web app's cookie session; `authorize` (the extension, desktop and phone sign-in) takes only the web app's own session (`sid`, read from its row): one an admin is impersonating with is refused (403 `access_denied`), and an app's grant (`gsid`) or a gone session is refused (401), before any code exists; the minted JWT carries its grant session as `gsid` (→ `grantSessionId`), never `sid`, so `getSession(ctx)` and the account-deletion guard stay closed to grant callers; `exchange` records on the new session which app the code was for (`clientGrant`: `mobile` and `desktop` for their own callbacks, `extension` otherwise), from the code's stored redirect URI |
| `/notifications/push-content` (POST) | bearer JWT or cookie (`onCallerShard`) | own notification only; another user's and a missing id answer the same 404, a string that is not an id answers 400 before any read; text only for a notification linking to a chat (one linking elsewhere can carry chat content with no chat to check, so it answers `{ generic: true }`); a chat that is locked, passcode-protected, deleted, archived or no longer readable by the caller, checked at request time on the chat's own shard, answers `{ generic: true }` | ok — new; read by the phone before it shows a push that carried only ids; body capped at 1 KiB while it is read (413); 120 requests a minute per caller (`notifications/pushContent`, 429) before any read, failing open (it only bounds read cost); a failure on our side is logged and answers 503 |
| `POST /api/auth/device/code`, `POST /api/auth/device/key`, `POST /api/auth/device/revoke` (CLI sign-in by code) | none: the device code (40 random characters) is the credential for `key`; `code` is open and issues a code bound to the fixed client `neore-cli` (no `user_id`, no `scope`) | a code is claimed by the first signed-in account that opens it (`GET /api/auth/device?user_code=`), and only that account can approve or deny it; `key` redeems an approved code once (atomic claim), mints a read-only key for the approving account only if it is not a guest and has fewer than 25 keys, and the stock `/device/token` (a full session) is refused for every code (`assertSessionRedemption`) | ok - new (`auth/cli-device-auth.ts`); a code lives 30 minutes, the plugin refuses a poll inside 5 s (`slow_down`), per-address limits sit on `/device/code`, `/device/approve` and `/device/deny` (`AUTH_RATE_LIMIT_CUSTOM_RULES`), a burst ceiling on `/device/key` (120 requests with every gap under 100 ms: the limiter's window resets only after a quiet gap, so a longer window would lock out people polling at once; the per-code poll interval bounds a real code, and a guessed code costs one indexed read). `POST /api/auth/device/revoke` deletes a key this flow minted when the CLI could not check or save it: the key itself is the credential, only keys named by `cliKeyName` qualify, and every refusal answers alike. The key is returned once and never shown on the approval page, and the host name a CLI sends is reduced to host-name characters |
| `POST /api/auth/device/code` (client `neore-host`), `POST /api/auth/device/host` (a headless machine pairs itself by code). The approval page words a machine code as pairing a machine (not a read-only CLI sign-in), and a newly paired machine starts with `projectIds: []`, so the assistant offers its tools in no chat until the person picks projects; like any device, its owner can still start a coding agent on it explicitly | none: the device code (40 random characters) is the credential for `host`; `code` is open and issues a code bound to the fixed client `neore-host` (no `user_id`, no `scope`; platform and secret storage are announced, display only) | a code is claimed by the first signed-in account that opens it, and only that account can approve or deny it; a guest or an impersonating session cannot approve; `host` claims an approved code atomically (same as the CLI key), and ONLY then registers a `transport: "headless"` device for the approving account (`devices/internal.registerHeadlessDevice`, an internal mutation on that account's shard that re-checks account, deletion and the device limit; `checkHeadlessPairing` runs the same checks before the code is spent). The secret goes only to the machine that polls with the device code: the code is put back after an answer that may not have arrived (a success included), so a later poll with the same device code gets the same device until the code expires, never a second one. Revoking the device in Settings is final: `revokeDevice` records the code in `devicePairingRevocations` on the owner's shard in the same mutation, and `registerHeadlessDevice` and `checkHeadlessPairing` (same shard) refuse it with `access_denied`. The approval page and every later read (`listDevices`, GDPR export) never carry the secret. A `neore-cli` code cannot redeem here and a host code cannot redeem at `/device/key`; the stock `/device/token` stays refused | ok - new (`auth/cli-device-auth.ts`); per-address limits on `/device/code`, `/device/approve` and `/device/deny` and a burst ceiling on `/device/host`, the same as `/device/key` (120 requests with every gap under 100 ms; `AUTH_RATE_LIMIT_CUSTOM_RULES`); the host name is reduced to host-name characters; revoking the device in Settings deletes the secret |
| `POST /api/auth/api-key/create`, `/passkey/generate-register-options`, `/passkey/verify-registration`, `/change-password`, `/change-email`, `/email-otp/request-email-change`, `/email-otp/change-email`, `/link-social` | session cookie | own user | ok — refused while impersonating (403 `CREDENTIAL_WHILE_IMPERSONATING`, `auth/impersonation-credential-guard.ts`): a key, passkey, password, address or linked sign-in made then would reach the account later without the impersonation mark |
| `/api/v1/*` | API key (`verifyApiKey`) + scope | shared procedure checks; stream token userId must equal the key's | ok |
| `GET /*` (signed downloads) | Worker-signed URL (method, key, origin, expiry) | key from the signature | ok — the signed `PUT` upload path is gone |
| `POST`/`PATCH`/`HEAD`/`DELETE /uploads[/:id]` (TUS) | JWT / cookie (never a URL token) | object key `uploads/<callerId>/<generatedId>` from the resolved identity; upload state under `upload-state/<callerId>/`, so another caller's id is a 404; declared size capped per declared type, the create declares `?purpose=` (`chat` default, `reference-media`, else 400), which picks its MIME allowlist, caps and key segment (reference media under `uploads/<userId>/reference-media/`); every staged object is stamped with its purpose in R2 custom metadata (no stamp = chat) (chat never admits video or audio); `uploads/create` rate limit; write-only (`GET` 405) | ok — new (`lib/upload-route.ts`) |
| `/api/v1/uploads[/:id]` (TUS) | API key + `knowledge:write` | same as `/uploads` for chat, plus the key's `publicApi/write` limit per create; a `purpose` parameter is refused (400, `refuseDeclaredPurpose`) | ok — new; replaces the presigned `POST /knowledge/uploads` |
| `/api/auth/*` | better-auth | better-auth | ok |

## Also fixed while auditing

- **Expired temporary chats were never deleted.** The `deleteExpiredTemporaryChats`
  cron read expirations through the CLIENT query
  `agent_threads.getTemporaryThreadsByThreadIds`, which answers only for its
  caller — and a cron has none. It now reads `getExpiredTemporaryThreadIds` and
  removes each `temporaryThreads` marker with its thread.
- **Session org context without a membership.** `getCurrentUserInternal` (HTTP
  routes) and `getActiveOrganizationQuery` defaulted a missing `member` row to
  role `"member"`; a session that outlived its membership kept org context. Both
  now return no organization, as `resolveActiveMembership` does for cRPC.
- **SSRF on MCP servers.** User-supplied MCP URLs were dialled from the Worker
  unvalidated, with the error text returned; every connect now goes through
  `assertSafeMcpUrl` (`validateDomain`).

## Round two (2026-09-23): the open items, closed

- **Messenger pairing** replaced first-sender-claims-the-bot (see the HTTP table).
  `createConnection` returns the code once; `regeneratePairingCode` issues a new
  one and unpairs the current contact. Settings → Messengers shows the pairing
  state and the code.
- **Trigger webhooks** are timestamped, replay-deduped and rate-limited. Senders
  must sign `<X-Neore-Timestamp>.<raw body>`; the trigger settings UI documents it.
- **Vault** follows the thread rule: a file is its owner's, readable by others only
  through a grant on its chat. Organization membership grants nothing.
- **Public projections**: `agent_projects.getProject` is owner-only, the three
  gallery reads carry no owner id / org id / context / fork lineage, and
  `skills_functions.getSkill` strips owner, org and source for non-owners.
- **Billing tier** (`baseTier`, `creditsPerUser`, member credit overrides) is a
  platform-admin operation (`setOrganizationBillingTier`, `setMemberCreditOverride`),
  and `baseTier` is otherwise set only by the verified Creem webhook
  (`billing/webhook.ts` → `auth_billing.applyCreemSubscription`). Pro is a
  per-user plan (`user.baseTier`, bought by that user for themselves); Team is
  the org's (`organization.baseTier`, started by an owner or admin). Paying is
  what changes a tier. The org owner keeps contact e-mail and models.
  Team seats follow membership with no client entry point: every member change
  queues the internal `billing_seats.syncTeamSeats` (on `__root__`), which sets
  the Creem units to the org's current member count. Deleting an organization
  queues the internal `billing_gdpr.cancelBilling`, which cancels its Team at
  Creem immediately and clears its payment-store rows.

## Codegen advisor, security rules (2026-09-23)

- `owner_field_from_args_not_auth` — 10, all on `internal*` procedures (trusted
  callers pass the subject). None on a public procedure.
- `public_arg_uses_any` — 8: `agent_documents.updateDocument` (`commit`,
  `contentJson`), `pages_comments.createPageComment`, `pages_functions.savePageContent`,
  `skills_functions.recordSkillInvocation`, `workflow_functions.createNodeExecution`,
  `updateNodeExecution`, `workflow_presence.saveVersion`. All owner-checked; the
  `any` only reaches the caller's own rows. Accepted.
- `privileged_fanout_from_public_procedure` — 2: `changelog_functions.getChangelogs`
  (accepted: cached, module cooldown) and `knowledge_functions.removeFile` (fixed:
  rate-limited).
