# GDPR Compliance Implementation

This module implements full EU GDPR (General Data Protection Regulation) compliance for the chat application, providing automated self-service capabilities for all core GDPR rights.

## GDPR Resources

### Official GDPR Documentation

- **[GDPR Official Text](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32016R0679)** - Full regulation text
- **[GDPR.eu Guide](https://gdpr.eu/what-is-gdpr/)** - Comprehensive GDPR guide
- **[ICO GDPR Guide](https://ico.org.uk/for-organisations/guide-to-data-protection/guide-to-the-general-data-protection-regulation-gdpr/)** - UK Information Commissioner's Office guide

### Key GDPR Articles Implemented

- **[Article 12](https://gdpr-info.eu/art-12-gdpr/)** - Transparent information, communication and modalities for the exercise of the rights of the data subject
- **[Article 15](https://gdpr-info.eu/art-15-gdpr/)** - Right of access by the data subject (Right to Access)
- **[Article 17](https://gdpr-info.eu/art-17-gdpr/)** - Right to erasure ('right to be forgotten')
- **[Article 20](https://gdpr-info.eu/art-20-gdpr/)** - Right to data portability
- **[Article 30](https://gdpr-info.eu/art-30-gdpr/)** - Records of processing activities (audit logging)

## Operations

- **A deletion request that is `failed` with "Some chats could not be deleted"**: the walk over the person's chats kept failing; everything else is
  erased and nobody else can read the chats left. Find the cause in the logs of `_deletePageForUserId`, then start `accountDeletionWorkflow` again as a
  NEW instance with the request's id, address and user id (a restarted instance answers from its finished steps). It walks the chats again, and only then
  completes the request and confirms.
- **A deletion request that is `failed` with "The deletion stopped before it was complete"**: a step ran out of retries. The person can sign in and ask again unless their
  auth records are gone already; otherwise start a NEW instance as above. Until then the account stays marked as erasing, so pins, snapshot links and
  invites to its chats are refused: asking again is the way out.
- **Nothing may start behind the erasure.** Sessions and API keys go first, a new sign-in is refused while the request is open
  (`auth/deletion-sign-in-guard.ts`), and what starts a run from outside (tasks, evals, routines, messenger connections) goes before the chats. A run that was
  already under way can still write, so the chats, their contents and the grants are swept once more after the auth records.
- **Rows on another person's shard** need a `.global()` row that leads there and that outlives the access: `startClaimRoutes` for sends and held messages,
  `sharedPinRoutes` for pins, the accepted `pageInvites` for what was written on a page, the accepted `threadInvites` for what was written in a chat. Remove it only once
  that shard holds nothing of the person.
- **Messages in other people's chats stay** (owner's decision, 2026-12-26), with `DELETED_USER_MARKER` as their author: `agent/deleted-authors.ts`. The clients show "Deleted user". The names of their
  own MCP servers go from their tool calls (`chat/lib/removed-server-labels.ts`; the clients show "Tool"), and from the chat's snapshot links, which freeze runtime names (`chat/gdpr.ts#removeServerNamesFromSnapshots`); a new place that stores a server's name on a message goes in that file. A new column
  that says something about a message's author, or a new table a collaborator's run writes on the chat owner's shard, goes in its `pseudonymiseMessage` or `STEPS`. A daily check on every shard in
  use takes out authors whose account is gone and whom no invite led to; one idle for a month is checked when its owner is back.
- **An object whose row is gone** is deleted by `lib/storage-cleanup.ts`; a delete that fails is recorded in `chatFileObjectDeletes` and repeated until it is gone. Never swallow a
  failure to schedule it: the step must fail and run again.

## Implementation Overview

### Architecture

```mermaid
flowchart TB
    subgraph Frontend [Frontend - React]
        PrivacySettings[Privacy Settings Page]
        ExportUI[Data Export UI]
        DeleteUI[Account Deletion UI]
        ConsentUI[Consent Management UI]
        AccessUI[Data Access Summary UI]
    end

    subgraph Backend [Lunora Backend]
        GDPRModule[GDPR Module]
        ExportWorkflow[Export Workflow]
        DeletionWorkflow[Deletion Workflow]
        AuditLogger[GDPR Audit Logger]
        ConsentStore[Consent Store via c15t]

        subgraph AuditHistoryModule ["lib/audit-triggers.ts + lib/document-history.ts"]
            Triggers[Lunora table triggers]
            AuditHistory[documentHistory functions]
        end
    end

    subgraph Storage [Data Storage]
        UserData[(User Data Tables)]
        AuditLog[(GDPR Audit Log)]
        HistoryLog[(Document History<br/>with oldDoc/newDoc)]
        ConsentRecords[(Consent Records)]
        ExportFiles[(R2 Storage)]
    end

    PrivacySettings --> GDPRModule
    ExportUI --> ExportWorkflow
    DeleteUI --> DeletionWorkflow
    AccessUI --> GDPRModule
    ConsentUI --> ConsentStore

    UserData -->|"insert/update/delete"| Triggers
    Triggers --> AuditHistory
    AuditHistory --> HistoryLog

    ExportWorkflow --> UserData
    ExportWorkflow --> HistoryLog
    DeletionWorkflow --> UserData
    ExportWorkflow --> ExportFiles
    ExportWorkflow --> AuditLogger
    DeletionWorkflow --> AuditLogger
    AuditLogger --> AuditLog
    ConsentStore --> ConsentRecords
```

### Module Structure

```text
backend/lunora/gdpr/
├── README.md                    # This file
├── module.ts                    # Module metadata (gdprAuditLog, gdprConsent, gdprRequests; tables live in schema.ts)
├── constants.ts                 # GDPR constants (expiry times, timeouts)
├── functions.ts                 # Public API (queries, mutations, actions)
├── workflow-actions.ts          # Actions to start workflows
├── steps.ts                     # Data collection steps for export
├── steps/
│   ├── deletion-steps.ts        # Deletion steps (cascade delete)
│   ├── email-steps.ts           # Email notification steps
│   └── ...                      # Residual deletion and other steps
├── retention.ts                 # Activity retention sweep
├── request-sweeps.ts            # Export cleanup and request timeout crons
└── workflows/
    ├── export-workflow.ts       # Data export workflow
    └── deletion-workflow.ts     # Account deletion workflow

backend/lunora/lib/
├── audit-triggers.ts            # Audit history table triggers configuration
└── document-history.ts          # Document version history (documentHistory functions)
```

## How It Works

### Article 15: Right of Access

**Implementation:** `getDataAccessSummary` query

Users can view a summary of their personal data without generating an export file. This provides quick access to:

- Profile information (email, name, account creation date)
- Data counts (files, prompts, settings, GDPR requests)

**Usage:**

```typescript
const summary = await ctx.runQuery(api.gdpr.functions.getDataAccessSummary, {});
```

**UI Component:** `app/src/features/settings/components/privacy/data-access.tsx`

### Article 20: Right to Data Portability

**Implementation:** `dataExportWorkflow` (Lunora workflow)

Users can request a complete export of all their personal data in JSON format. The export includes:

1. **Profile Data** - User account information
2. **Settings** - User preferences and AI settings
3. **Conversations** - All threads and messages
4. **Files** - Vault file and folder metadata, and the chat files of the user (uploads and generated images): the files behind their
   grants and the files their messages still name, metadata only, the bytes are not exported (`agent/export-pages.ts`, read by
   `agent/gdpr.ts#collectGrantedChatFileIdsForExport`, the thread and message walk, and `chatFileMetadataForExport`). The section is held
   to 8 MiB as written; past it the rest are left out and the section says so. Its reads take what the sections before it left of the
   action's read budget (`chatFilesReadBudget`), and past that the section is cut and flagged too. A chat link alone is not exported: a
   link outlives the message that named the file
5. **Prompts** - Saved prompts and history
6. **Usage History** - AI usage tracking events
7. **Browser** - Browser sessions (started, status, last page, the extension that drove it), their actions (action, target, time, success),
   the sites a run asked the user to clear, and paired extensions (`browser/gdpr.ts#collectBrowserForExport`, a
   page per workflow step, each stored as an object under the run's prefix and read back by `generateExportFile`, so no
   call carries the whole history past Lunora's 1 MiB dispatch body; the objects are deleted once the export file's step ends,
   whatever the outcome, before the steps that follow it; no page is stored once the account's deletion has begun, and a page
   whose write ends after it began is deleted again). The pages sit under `gdpr-exports/browser-<user>/<run>/`, and the run's record (`usageExportRuns`) is written
   before the first page, so a run killed before its ending is still cleaned up: the usage sweep deletes a dead run's pages
   with its usage object, and keeps the record until the pages are gone (a deletion that exhausts its retries is tried again a day on), and account erasure deletes the user's whole prefix (`delete-user-browser-export-pages`). Left out: the renderer's connect URL and session id, the in-flight holds, the live-view
   `control` claim, a typed action's `value` (it can be a password) and an extension's pairing code. A string field
   over 4 KiB is cut and named in the row's `truncated` (a list keeps every item, the cut ones named: `capabilities[1]`). The
   section is held to 8 MiB of the file (measured as written, indented) and 256 pages (workflow steps): past either no further
   page is stored, the rest is left out and the section says `truncated: true`, and the rest of the export is written. The
   actions are read last, as by far the largest, so a cut drops the newest actions before any session, site or extension is dropped.

8. **Records** - The small per-person tables, one stored object each (`gdpr/records-export.ts`, `gdpr/records-section.ts`; a collector
   query in the owning module's `gdpr.ts` names the fields it exports): `systemPromptPresets`, `threadVariables`, `userVariableDefaults`,
   `apiKeys` (never the key or its hash), `teamMemberships`, `organizationInvitations`, `signUpInvitations`, `pageInvitesSent`,
   `pageInvitesAccepted`, `chatImportJobs`, `memoryCleanups`, `messengerResets`, `skillInvocations`, `auditLog` (the entries about
   the person, as the one acted on or as the administrator: the action and its time, and the address of the person's own requests; never another
   person's id, address or request address, and not the details),
   `projectNotesAccess` (the level, project, organization and time of what the person set as a project's owner and was given as a member,
   with a `role`; never the other person's id, and no grant of `hidden` that was set for them, since hiding a project's notes includes
   hiding that it has any), `unsentDrafts` (what the person typed and did not send, with its text, while it is kept for their other devices)
   and `agentUsage` (what coding agents used on the person's computers, by day, with the computer's name; newest first)

The invitations to organizations and to sign up (`records` sections `organizationInvitations` and `signUpInvitations`) are matched on the
account's address only while that address is confirmed: a server without mail does not require it, and an unconfirmed address may be
someone else's, whose invitations the account's export must not list. Erasure matches on the address either way.

**Workflow Steps:**

1. User requests export via `requestDataExport` mutation
2. Workflow collects data from all tables (parallel queries)
3. `open-export-run` records the run (`usageExportRuns`), then `collect-browser-<n>` stores the browser section a page at a time
4. Data is formatted as JSON and uploaded to R2; `delete-browser-pages` then deletes the run's browser pages, either way
5. Signed download URL is generated (7-day expiry)
6. Email notification sent to user

**Usage:**

```typescript
// Request export
await ctx.runMutation(api.gdpr.functions.requestDataExport, {});

// Check status
const status = await ctx.runQuery(api.gdpr.functions.getExportStatus, {});

// Download (when ready)
const { url } = await ctx.runAction(api.gdpr.functions.getExportDownloadUrl, {});
```

**UI Component:** `app/src/features/settings/components/privacy/data-export.tsx`

**Export Format:**

```json
{
  "exportVersion": "1.0",
  "exportDate": "2026-01-02T10:30:00.000Z",
  "dataSubject": {
    "id": "user_123",
    "email": "user@example.com"
  },
  "profile": { ... },
  "settings": { ... },
  "conversations": [ ... ],
  "files": { ... },
  "prompts": { ... },
  "usageHistory": [ ... ],
  "browser": { "sessions": [ ... ], "actions": [ ... ], "humanChecks": [ ... ], "extensions": [ ... ] }
}
```

### Article 17: Right to Erasure

**Implementation:** `accountDeletionWorkflow` (Lunora workflow)

Users can request permanent deletion of their account and all associated personal data. The deletion process:

1. **Revoke Sessions** - Log out user from all devices
2. **Delete Messages & Threads** - Remove all conversations
3. **Delete Files** - Remove files from R2 storage and database
4. **Delete Prompts** - Remove saved prompts and history
5. **Delete Settings** - Remove user preferences
6. **Delete Usage Events** - Remove usage tracking data
7. **Delete Auth Records** - Remove accounts and sessions
8. **Send Confirmation** - Email confirmation of deletion

**Usage:**

```typescript
// Request deletion
await ctx.runMutation(api.gdpr.functions.requestAccountDeletion, {});

// Check status
const status = await ctx.runQuery(api.gdpr.functions.getDeletionStatus, {});
```

**UI Component:** `app/src/features/settings/components/privacy/account-deletion.tsx`

**Important:** Deletion is immediate and irreversible. Users must type "DELETE" to confirm.

**An organization the person was the last member of** goes with them, unless something else is its future
(`gdpr/steps/organization-of-erased-member.ts`, queued by `deleteUserIdentity` for each organization the person was a member of, before
their member rows go). It stays, and the log names only its id and a code, while another member is in it (`has_member`), an
invitation that is pending or accepted has not run out (`open_invitation`, looked at again after it does), an active person of its directory
or a connected directory or an open domain may still join (`pending_joiner`), a Team plan still bills (`live_subscription`: five more looks over about two days, then a
warning), or its row cannot be put back (`unreadable_row`). It is done in two steps, so that the row is saved before it is deleted: the second
deletes it and reads members and plans again from the primary, and somebody who appeared in between puts it back unchanged. Only then the same jobs as for an organization's deletion run
(`auth/organization-erasure.ts`). What a former member filed under it (chats, projects, prompts) stays theirs and open to them, as after any
organization's deletion.

### Consent Management

**Implementation:** Integration with `c15t` library

Consent is managed via the `c15t` React library, which provides:

- Cookie banner on first visit
- Consent manager dialog for granular preferences
- Integration with analytics (PostHog) to respect consent

**UI Component:** `app/src/features/settings/components/privacy/consent-preferences.tsx`

**Configuration:** `apps/web/src/lib/consent/consent-island.tsx` (`ConsentProvider`), loaded after the page (`apps/web/src/lib/consent/README.md`)

### Audit Logging

The application uses two complementary audit systems:

#### 1. GDPR Audit Log (`gdprAuditLog` table)

High-level GDPR-related actions are logged:

- Export requests, completions, downloads
- Deletion requests and completions
- Consent grants and revocations
- Data access events
- System actions (timeouts, cleanup)

**Usage:**

```typescript
await ctx.runMutation(internal.gdpr.functions.logAudit, {
    action: "export_requested",
    details: JSON.stringify({ requestId: "..." }),
    performedBy: userId,
    userId: "...",
});
```

#### 2. Document Audit History (`documentHistory` table)

Detailed change tracking for GDPR-relevant tables using the table triggers in `lib/audit-triggers.ts`:

```mermaid
flowchart LR
    subgraph Tables ["GDPR Tables"]
        User[user]
        Settings[userSettings]
        Prefs[aiUserPreferences]
        Prompts[prompts]
        Consent[gdprConsent]
    end

    subgraph Triggers ["Lunora table triggers"]
        T1[trigger]
    end

    subgraph AuditHistory ["documentHistory"]
        History[("history table<br/>- tableName<br/>- documentId<br/>- userId<br/>- ts<br/>- doc<br/>- oldDoc")]
    end

    User --> T1
    Settings --> T1
    Prefs --> T1
    Prompts --> T1
    Consent --> T1
    T1 --> History
```

**Tracked Tables:**

| Table               | userId Extraction | Purpose                |
| ------------------- | ----------------- | ---------------------- |
| `user`              | `doc._id`         | Profile changes        |
| `userSettings`      | `doc.userId`      | Preference changes     |
| `aiUserPreferences` | `doc.userId`      | AI settings changes    |
| `prompts`           | `doc.userId`      | Prompt CRUD operations |
| `gdprConsent`       | `doc.userId`      | Consent changes        |

**Configuration:** See `backend/lunora/lib/audit-triggers.ts`

**Features:**

- **Change diff tracking** - Stores both `doc` (new state) and `oldDoc` (previous state)
- **User activity queries** - Efficient `by_user_ts` index for Article 15 compliance
- **Point-in-time queries** - Retrieve document state at any timestamp
- **Vacuum/cleanup** - Batched deletion with configurable retention

**Usage:**

```typescript
// List all changes for a user (Article 15)
const activity = await ctx.runQuery(internal.lib.document_history.listUserActivity, { userId });

// Get document state at a specific time
const userAtTime = await ctx.runQuery(internal.lib.document_history.getDocumentAtTime, {
    documentId: docId,
    tableName: "user",
    timestamp,
});

// Vacuum old entries (retention policy) is run by the vacuumDocumentHistory job, see below
```

**Documentation:** See `backend/lunora/lib/document-history.ts` (the functions and their retention notes)

### Audit History Data Flow

```mermaid
sequenceDiagram
    participant User as User Action
    participant DB as Database
    participant Trigger as Trigger
    participant AH as AuditHistory
    participant History as History Table

    User->>DB: Update profile
    DB->>Trigger: onChange event
    Trigger->>AH: trigger("user")

    Note over AH: Extract userId<br/>Capture oldDoc & newDoc

    AH->>History: recordHistory()

    Note over History: Stored entry:<br/>tableName: "user"<br/>documentId: "user_123"<br/>userId: "user_123"<br/>doc: {name: "John"}<br/>oldDoc: {name: "Jon"}<br/>ts: 1706745600000
```

### Retention Policies

Audit history supports configurable retention via the vacuum feature:

| Retention Period | Use Case                         |
| ---------------- | -------------------------------- |
| 90 days          | Standard compliance              |
| 1 year           | Financial/healthcare regulations |
| 7 years          | Tax/accounting requirements      |

**Vacuum Cron Configuration:** `vacuumDocumentHistory` in `backend/lunora/crons.ts` (a `PERIODIC_JOBS` entry) keeps 90 days of history and re-runs itself while a batch comes back full.

### Activity retention

`gdpr/retention.ts#pruneRetainedActivity` runs in every shard's housekeeping
sweep (`lib/shard-housekeeping.ts`), a bounded batch per table per run:

| Table                      | Kept                                                       | Why                                                                                                                                                                          |
| -------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `usageDaily`               | 400 days                                                   | The usage page's per-day rollup; a year plus a month of history is enough.                                                                                                   |
| `usageOrganizationReplies` | 400 days, pruned at the next UTC midnight                  | Replies recorded under an organization's projects, read by the organization view; the same window as the rollup. Its contributor list drops a user once their rows are gone. |
| `agentUsageDaily`          | 400 days, or until the computer is switched off or removed | What coding agents used on the person's computers; one page shows it beside the rollup.                                                                                      |
| `subAgentRuns`             | 90 days, finished runs only (`succeeded`/`failed`)         | The answer was already posted into the parent thread; the row is bookkeeping.                                                                                                |

All are also in the export and deleted with the account in their own batched
steps (`deleteUserAgentUsage`, `deleteUserUsageDaily`, `deleteUserSubAgentRuns`). A failed delete fails
its step, so the retry removes what is left. `subAgentRuns` is read with
`collectActivityForExport`, with `knowledgeCollections`.

`usageOrganizationReplies` is erased with the rest of the usage tables
(`usage/gdpr.ts#eraseUsageForUser`). The user's entries in
`usageOrganizationContributors` go only in the batch after their ledger rows are
all gone: until then the organization view still reads the member, sees the
erasure underway and withholds their cohort's weeks. Once the entry is gone the
cohort shows with the members it has (an accepted departure, owner's decision
of 2026-11-23); a cohort left with fewer than three members is withheld
(`MIN_MEMBERS_SHORT_COHORT`: with two, a member reading the view subtracts
their own spend and sees the other's).

`usageDaily` is exported in durable steps (`gdpr/usage-export-steps.ts`): a page
of 900 rows (`USAGE_EXPORT_PAGE`, below a mutation's write limit), then a recount of the closed days (two days before the user's latest
row, so a replay gets the same day) and of the backfill row, then the titles of four
projects at a time until 8 MiB are read, as the last check before the usage action. Once the rows pass the usage share, the export fails before any title is read; the titles and the final file are checked against the share after that. Each step persists its piece (`usageExportPieces`, keyed by run),
so a retry resumes at the step that did not finish. A recount whose totals differ
from the pages (a backfill wrote or changed an older row) redoes the pass, up to
six passes per attempt, three attempts with a one-minute pause between them. A separate usage action (`prepareUsageForExport`) reads the kept pass,
reads the verified titles and stores the usage JSON; the re-check sweep clears the pass's verified titles and checks each project's ownership and organization membership, each project in its own bounded step, before the final recount. The usage action then re-checks the organization memberships of the named titles from the primary, just before it writes the file, so a membership revoked since the re-check is left out. Ownership is last checked by the re-check sweep: a project transferred after its step, or between the final recount and the file write (separate steps), is still named. Its only size limit is the usage share of the file. A project is named once per pass (`usageExportProjects`), however many rows pages it is on; the file
action splices it in. The usage object is deleted on every terminal path, before
the pieces are cleared. The shard housekeeping sweep (`sweepUsageExportPieces`)
removes a run's pieces and object once they are older than 24 hours and the run's
request is no longer pending or processing: age alone never proves a run dead, and a
slow export keeps its pieces.
Erasure removes the pieces, and deletes each run's usage object inline in the deletion workflow (`purge-user-usage-files`). A failed delete fails that step, so erasure cannot finish while an object remains. A run whose export is still live keeps its record until that export ends: the workflow pauses a minute and purges again; after 120 rounds the purge is forced, removing the object and record while the export is still live.

The rollup's bookkeeping — `usageReplies` (the id of each reply it counted, so
none counts twice) and `usageBackfill` (the one-shot backfill's position) — is
deleted in `deleteUserUsageDaily` too. It is not exported: it holds message ids
and counters derived from conversations the export already carries.
`usageReplies` keys are pruned two days after the user's backfill finishes
(`usage/backfill.ts#sweepUsageRollup`).

### Request Timeout Handling

**Implementation:** `handleGdprRequestTimeouts` cron job

GDPR Article 12 requires requests to be fulfilled within 30 days. The cron job:

- Runs daily
- Checks for requests older than 30 days
- Marks timed-out requests as "failed"
- Logs timeout events in audit log

**Configuration:** `backend/lunora/crons.ts`

## Data Inventory

The following tables contain user personal data and are included in exports/deletions:

| Table               | Location    | Data Type                                                      |
| ------------------- | ----------- | -------------------------------------------------------------- |
| `user`              | Better Auth | Profile (name, email, image)                                   |
| `account`           | Better Auth | Auth providers, tokens                                         |
| `session`           | Better Auth | Active sessions                                                |
| `userSettings`      | `schema.ts` | Preferences, shortcuts                                         |
| `aiUserPreferences` | `schema.ts` | AI settings, encrypted keys                                    |
| `threads`           | `schema.ts` | Chat conversations                                             |
| `messages`          | `schema.ts` | Chat messages                                                  |
| `files`             | `schema.ts` | Uploaded files                                                 |
| `chatFileAccess`    | `schema.ts` | Chat files held (uploads, generated images), metadata exported |
| `folders`           | `schema.ts` | Folder structure                                               |
| `prompts`           | `schema.ts` | Saved prompts                                                  |
| `promptHistory`     | `schema.ts` | Prompt versions                                                |
| `threadAccess`      | `schema.ts` | Shared thread permissions                                      |
| `threadInvites`     | `schema.ts` | Thread sharing invites                                         |
| `browser*` tables   | `schema.ts` | Browser sessions and use                                       |

**Not in exports or deletions, by design: `wsTicket`** (raw D1, `lib/ws-ticket.ts`).
Each row is a live-query socket ticket: a SHA-256 hash, a user id, a session id
or an app grant's session id, and an expiry 30 seconds after minting. It is deleted when redeemed, and an
expired one is purged by the next mint or by the Worker's one-minute cron tick
(`src/server.ts#scheduled`), so no row outlives its minting by more than about
90 seconds. Account deletion therefore does not visit it: within that window a
deleted user's rows are gone on their own. Nor can a ticket minted just before
the deletion be redeemed: `redeemWsTicket` also requires the session it was
minted under to still exist (that exact session or grant; any session of the user, for a ticket that names
none), and `revokeUserSessions` is the workflow's first step — so from then on
every outstanding ticket of the user authenticates nothing, even inside its 30s
(`lib/ws-ticket.test.ts` pins this). A sign-out ends them the same way. It holds
no content worth exporting.

## API Reference

### Queries

- `getExportStatus()` - Get current export request status
- `getDeletionStatus()` - Get current deletion request status
- `getGdprStatus()` - Get both export and deletion status (optimized)
- `getDataAccessSummary()` - Get data access summary (Article 15)

### Mutations

- `requestDataExport()` - Request a data export (refused while an admin impersonates the user; the refusal runs before the `gdpr/request` rate limit, so it spends none of the owner's quota)
- `requestAccountDeletion()` - Request account deletion
- `cancelStuckExport()` - Cancel a stuck export request

### Actions

- `getExportDownloadUrl()` - Get signed download URL for completed export (refused while an admin impersonates the user; the refusal runs before the `gdpr/request` rate limit, so it spends none of the owner's quota)

### Internal Functions

- `updateRequestProgress()` - Update workflow progress
- `logAudit()` - Log audit event
- `getRequestById()` - Get request by ID
- `getExportRequest()` - Get export request for user

## Configuration

### Environment Variables

- `VITE_DPO_EMAIL` - Data Protection Officer email
- `VITE_DPO_NAME` - Data Protection Officer name
- `VITE_PRIVACY_POLICY_URL` - Privacy policy URL
- `VITE_C15T_MODE` - c15t consent mode ("offline" or "c15t")
- `VITE_C15T_BACKEND_URL` - c15t backend URL (if using online mode)

### Constants

- `EXPORT_EXPIRY_DAYS` - Export download links expire after 7 days
- `GDPR_REQUEST_TIMEOUT_DAYS` - Requests timeout after 30 days
- `DELETION_RETENTION_DAYS` - Deletion retention period (30 days)

## Cron Jobs

### `cleanupExpiredExports`

- **Frequency:** Every 6 hours
- **Purpose:** Delete expired export files from storage
- **Location:** `backend/lunora/gdpr/request-sweeps.ts` (scheduled from `crons.ts`)

### `handleGdprRequestTimeouts`

- **Frequency:** Daily
- **Purpose:** Mark requests older than 30 days as failed
- **Location:** `backend/lunora/gdpr/request-sweeps.ts` (scheduled from `crons.ts`)

## Frontend Components

All privacy UI components are located in `app/src/features/settings/components/privacy/`:

- `privacy-settings.tsx` - Main privacy dashboard
- `data-access.tsx` - Article 15 data access summary
- `data-export.tsx` - Article 20 data export UI
- `account-deletion.tsx` - Article 17 account deletion UI
- `consent-preferences.tsx` - Consent management UI
- `dpo-contact.tsx` - DPO contact information
- `privacy-policy.tsx` - Privacy policy link

## Testing

### Manual Testing

1. **Export Flow:**
    - Request export from privacy settings
    - Check workflow progress
    - Download completed export
    - Verify export contains all data

2. **Deletion Flow:**
    - Request account deletion
    - Confirm with "DELETE"
    - Verify account is deleted
    - Check confirmation email

3. **Access Summary:**
    - View data access summary
    - Verify counts are accurate

### Audit Log Verification

Check `gdprAuditLog` table for:

- All export/deletion requests logged
- System actions logged
- Proper timestamps and user attribution

## Compliance Checklist

- ✅ Article 12: 30-day response time (cron job enforces)
- ✅ Article 15: Right of access (data access summary + `listUserActivity()`)
- ✅ Article 17: Right to erasure (account deletion + vacuum)
- ✅ Article 20: Right to data portability (data export)
- ✅ Article 30: Records of processing (dual audit logging)
- ✅ Consent management (c15t integration)
- ✅ DPO contact information
- ✅ Privacy policy link
- ✅ Email notifications for requests
- ✅ Secure data handling (signed URLs, encryption)
- ✅ Change tracking with diff (`oldDoc` + `newDoc`)
- ✅ User activity indexing (efficient GDPR queries)
- ✅ Data retention policies (vacuum with configurable retention)

## Security Considerations

1. **Authentication:** All GDPR functions require authentication
2. **Authorization:** Users can only access their own data
3. **Secure Downloads:** Export files use signed URLs with expiration
4. **Audit Trail:** All actions are logged for compliance
5. **Data Minimization:** Only necessary data is collected and stored

## Performance Optimizations

1. **Combined Queries:** `getGdprStatus` reduces database calls
2. **Workflow Processing:** Long-running operations use Lunora workflows
3. **Parallel Data Collection:** Export workflow collects data in parallel
4. **Client-Side Caching:** live queries (`apps/web/src/lib/lunora/live-queries.ts`) keep the TanStack Query cache current

## Troubleshooting

### Export Stuck in "Processing"

1. Check workflow status in the Lunora Studio
2. Review workflow logs for errors
3. Use `cancelStuckExport` to cancel and retry

### Deletion Not Completing

1. Check deletion workflow logs
2. Verify all deletion steps completed
3. Check for foreign key constraints

### Slow Queries

1. Check if indexes are properly created
2. Review query execution times in dashboard
3. Consider using `getGdprStatus` instead of separate queries

---

## Original Implementation Plan

<details>
<summary>Click to expand the original implementation plan</summary>

````markdown
---
name: GDPR Compliance Implementation
overview: Implement full GDPR compliance for the chat application, including automated data portability (Article 20), right to erasure (Article 17), consent management, DPO contact integration, and audit logging across all user data tables in Lunora.
todos:
    - id: gdpr-schema
      content: Create GDPR schema with request tracking, consent, and audit tables
      status: completed
    - id: data-export
      content: Implement data export action collecting all user data in JSON format
      status: completed
      dependencies:
          - gdpr-schema
    - id: data-erasure
      content: Implement account deletion with cascade delete across all tables
      status: completed
      dependencies:
          - gdpr-schema
    - id: consent-backend
      content: Add consent storage and retrieval functions
      status: completed
      dependencies:
          - gdpr-schema
    - id: privacy-ui
      content: Create privacy settings UI with export, deletion, and consent controls
      status: completed
      dependencies:
          - data-export
          - data-erasure
          - consent-backend
    - id: dpo-integration
      content: Add DPO contact configuration and display in settings
      status: completed
    - id: cron-cleanup
      content: Add scheduled job for expired export cleanup and deletion queue processing
      status: completed
      dependencies:
          - data-export
          - data-erasure
    - id: documentation
      content: Update privacy documentation with GDPR rights information
      status: completed
---

# GDPR Compliance Implementation Plan

## Overview

This plan implements full EU GDPR compliance for your multi-region chat application. The implementation covers all core GDPR rights with fully automated self-service capabilities.

## Data Inventory

Based on codebase analysis, the following tables contain user personal data:

| Table               | Location                  | Data Type                    |
| ------------------- | ------------------------- | ---------------------------- |
| `user`              | Better Auth               | Profile (name, email, image) |
| `account`           | Better Auth               | Auth providers, tokens       |
| `session`           | Better Auth               | Active sessions              |
| `userSettings`      | [schema.ts](../schema.ts) | Preferences, shortcuts       |
| `aiUserPreferences` | [schema.ts](../schema.ts) | AI settings, encrypted keys  |
| `threads`           | [schema.ts](../schema.ts) | Chat conversations           |
| `messages`          | [schema.ts](../schema.ts) | Chat messages                |
| `files`             | [schema.ts](../schema.ts) | Uploaded files               |
| `folders`           | [schema.ts](../schema.ts) | Folder structure             |
| `prompts`           | [schema.ts](../schema.ts) | Saved prompts                |
| `promptHistory`     | [schema.ts](../schema.ts) | Prompt versions              |
| `threadAccess`      | [schema.ts](../schema.ts) | Shared thread permissions    |
| `threadInvites`     | [schema.ts](../schema.ts) | Thread sharing invites       |

## Architecture

```mermaid
flowchart TB
    subgraph Frontend [Frontend - React]
        PrivacySettings[Privacy Settings Page]
        ExportUI[Data Export UI]
        DeleteUI[Account Deletion UI]
        ConsentUI[Consent Management UI]
    end

    subgraph Backend [Lunora Backend]
        GDPRModule[GDPR Module]
        DataExporter[Data Exporter Action]
        DataEraser[Data Eraser Mutation]
        AuditLogger[Audit Logger]
        ConsentStore[Consent Store]
    end

    subgraph Storage [Data Storage]
        UserData[(User Data Tables)]
        AuditLog[(GDPR Audit Log)]
        ConsentRecords[(Consent Records)]
    end

    PrivacySettings --> GDPRModule
    ExportUI --> DataExporter
    DeleteUI --> DataEraser
    ConsentUI --> ConsentStore

    DataExporter --> UserData
    DataEraser --> UserData
    DataExporter --> AuditLogger
    DataEraser --> AuditLogger
    AuditLogger --> AuditLog
    ConsentStore --> ConsentRecords
```
````

## Implementation Phases

### Phase 1: Schema and Infrastructure

Create new GDPR-specific tables in `backend/lunora/schema.ts`:

```typescript
// GDPR request tracking
gdprRequests: defineTable({
    completedAt: v.optional(v.number()),
    downloadUrl: v.optional(v.string()),
    errorMessage: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
    requestedAt: v.number(),
    requestType: v.union(v.literal("export"), v.literal("deletion"), v.literal("access")),
    status: v.union(v.literal("pending"), v.literal("processing"), v.literal("completed"), v.literal("failed")),
    userId: v.string(),
});

// Consent records
gdprConsent: defineTable({
    granted: v.boolean(),
    grantedAt: v.number(),
    ipAddress: v.optional(v.string()),
    purpose: v.string(), // "analytics", "marketing", "ai_training"
    revokedAt: v.optional(v.number()),
    userAgent: v.optional(v.string()),
    userId: v.string(),
});

// Audit log for compliance
gdprAuditLog: defineTable({
    action: v.string(),
    details: v.string(),
    performedBy: v.string(), // userId or "system"
    timestamp: v.number(),
    userId: v.string(),
});
```

### Phase 2: Data Export (Article 20)

Create `backend/lunora/gdpr/functions.ts` with:

1. **`requestDataExport`** - Initiates export, creates tracking record
2. **`generateDataExport`** - Scheduled action that:

- Collects all user data from identified tables
- Formats as JSON with clear structure
- Generates downloadable archive
- Stores in temporary storage with 7-day expiry

3. **`getExportStatus`** - Query for export progress
4. **`downloadExport`** - Returns signed URL for download

Export format structure:

```json
{
  "exportDate": "2026-01-02T...",
  "dataSubject": { "id": "...", "email": "..." },
  "profile": { ... },
  "settings": { ... },
  "conversations": [ ... ],
  "files": [ ... ],
  "prompts": [ ... ],
  "usageHistory": [ ... ]
}
```

### Phase 3: Right to Erasure (Article 17)

Create deletion workflow:

1. **`requestAccountDeletion`** - Initiates with confirmation token
2. **`confirmAccountDeletion`** - After email verification:

- Soft-delete user record (for 30-day recovery)
- Hard-delete all personal data immediately
- Handle shared content (anonymize or transfer ownership)
- Revoke all sessions
- Send confirmation email

3. **`processDeletionQueue`** - Cron job for final cleanup after retention period

Deletion cascade order:

```mermaid
flowchart TD
    Start[Start Deletion] --> Sessions[Revoke Sessions]
    Sessions --> Messages[Delete Messages]
    Messages --> Threads[Delete/Anonymize Threads]
    Threads --> Files[Delete Files from R2]
    Files --> Prompts[Delete Prompts]
    Prompts --> Settings[Delete Settings]
    Settings --> Usage[Delete Usage Events]
    Usage --> Auth[Delete Auth Records]
    Auth --> User[Soft-Delete User]
    User --> Audit[Log Deletion]
```

### Phase 4: Consent Management

Extend existing consent infrastructure in [show-banner.ts](app/src/lib/consent/show-banner.ts):

1. Add granular consent purposes (analytics, AI training, etc.)
2. Store consent records in Lunora
3. Provide UI for consent management in settings
4. Respect consent in all data processing

### Phase 5: Frontend UI

Create new settings section at `app/src/features/settings/components/privacy/`:

1. **`privacy-settings.tsx`** - Main privacy dashboard
2. **`data-export.tsx`** - Export request and download UI
3. **`account-deletion.tsx`** - Deletion flow with confirmation
4. **`consent-preferences.tsx`** - Granular consent toggles
5. **`dpo-contact.tsx`** - DPO contact information display

### Phase 6: DPO Integration

Add DPO contact configuration:

- Environment variable for DPO email
- Privacy settings section with DPO contact
- Link in footer and privacy policy

### Phase 7: Multi-Region Compliance

For your multi-region deployment:

1. Document data flows in privacy policy
2. Implement Standard Contractual Clauses reference
3. Add data location indicator in settings

## Key Files to Create/Modify

| File                                            | Action                    |
| ----------------------------------------------- | ------------------------- |
| `backend/lunora/schema.ts`                      | Modify (add GDPR tables)  |
| `backend/lunora/gdpr/functions.ts`              | Create                    |
| `backend/lunora/gdpr/constants.ts`              | Create                    |
| `backend/lunora/crons.ts`                       | Modify (add cleanup cron) |
| `app/src/features/settings/components/privacy/` | Create directory          |
| `app/src/routes/dashboard/settings.privacy.tsx` | Create                    |
| `docs/privacy.mdx`                              | Create/Update             |

## Timeline Estimate

- Phase 1 (Schema): 2-3 hours
- Phase 2 (Export): 4-6 hours
- Phase 3 (Erasure): 4-6 hours
- Phase 4 (Consent): 2-3 hours
- Phase 5 (Frontend): 4-6 hours
- Phase 6 (DPO): 1-2 hours
- Phase 7 (Multi-region): 2-3 hours

**Total: ~20-30 hours**

## Compliance Notes

- All GDPR requests must be fulfilled within 30 days (Article 12)

</details>

---

## License

This implementation is part of the Neore.chat application and follows GDPR compliance requirements for EU users.
