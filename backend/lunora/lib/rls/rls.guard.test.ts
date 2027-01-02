/**
 * Keeps row-level security wired and its bypasses reviewed.
 *
 * - Every client-reachable query and mutation carries the `rls()` step (the
 *   builder hoists it as `fn.rls`). A procedure built on a builder that lost it
 *   would run with no policies at all, silently.
 * - Every schema table either has policies or is listed, with its reason, as
 *   deliberately unpoliced — so a new table is a decision, not a default.
 * - `systemDb` / `parentKeyOf` / `readerForAdmittedThread` (reads past RLS) are imported only by the files
 *   below. Each is an access DECISION; a new importer is a review.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import schema from "../../schema";
import { POLICY_TABLES, UNPOLICED_TABLES } from "./policies";
import { ADMITTED_THREAD_INDEXES } from "./scope";

// The registry is lazy: an entry carries only its metadata until its module is evaluated.
const { loadAllFunctions, LUNORA_FUNCTIONS } = await import("../../_generated/functions");

const { checked, failures } = await loadAllFunctions();

const byName = (a: string, b: string): number => a.localeCompare(b);
const IMPORTS_BYPASS = /import \{[^}]*\b(?:parentKeyOf|readerForAdmittedThread|systemDb)\b[^}]*\} from "[./]+(?:lib\/)?rls\/scope"/u;
const NEXT_TOP_LEVEL = /\n(?![\s.)\]}])/u;
const READS_DB = /\b(?:ctx|context)\.db\b/u;

const LUNORA = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const SYSTEM_DB_IMPORTERS = [
    // Access decisions (they then ADMIT what they decided).
    "agent/thread-read-access.ts",
    "pages/access.ts",
    // Bearer tokens: the token is the capability.
    "chat/sharing.ts",
    // A public chat named by its token, found on the owner's shard, then decided by `resolveThreadReadAccess` like any other read.
    "chat/copy-shared-chat.ts",
    "pages/sharing.ts",
    // Child row by id → its parent's key → decide on the parent.
    "chat/streaming/index.ts",
    "memory/functions.ts",
    "pages/comments.ts",
    "pages/functions.ts",
    // Existence, uniqueness and storage-ownership decisions about another user.
    "agent/display-media.ts",
    // The project's owner and organization, to decide membership; the row itself is re-read through the guarded db after the org is admitted.
    "projects/functions.ts",
    // Whether a project still EXISTS, read for the ids of the caller's own saved server choices when making room at the cap: the guarded read shows
    // only some spaces, and an entry for a live project elsewhere must not read as gone. Ids only; no project row is returned or used.
    "projects/tool-choice.ts",
    "scim/functions.ts",
    // Whether the thread OWNER has a tool approval open, which a collaborator's scope cannot see: a refusal, never rows.
    "chat/lib/reply-gate.ts",
    // The owner's suggestion setting (one row, absent = on), read as the cache gate reads it: a shared thread's cached suggestion is shown
    // only while the owner keeps it on. Only the boolean is used; the owner's row is never returned.
    "chat/composite.ts",
    // The stored participant ids of a group chat, for an organization reader whose thread row carries anonymous ones: read only to look the
    // skills up; the ids are anonymised again before anything is returned.
    "chat/group/functions.ts",
    // The caller's own grants on the chats of their own list page (`by_owner`), for the sidebar's participant faces: a name and picture, never an e-mail.
    "chat/lib/thread-participants.ts",
    // A shared thread's grants and the named author's own preferences, which RLS hides from the reader: only a yes/no (is this live text
    // visible to the viewer) leaves, never a grant row or a term.
    "chat/lib/shared-thread-live.ts",
    // The same two reads for one named author, to mask the rows they save; a hidden row must not read as "no terms". The terms are decrypted
    // and applied here, never returned.
    "chat/sensitive-terms-store.ts",
    // Decisions only: a lock check drops rows the caller already passed RLS for; the proof check reads a passcode row to verify it.
    "agent/messages.ts",
    "agent/org-share-read.ts",
    "agent/org-share.ts",
    // A chat's own card, on the owner's shard, to write or delete it: a decision read, never handed to a caller.
    "agent/share-card.ts",
    "agent/thread-passcode.ts",
    // The thread OWNER's id, read to record where a collaborator's pin lives: no thread row is returned, and the route written is the caller's own.
    "chat/pins/functions.ts",
    // The chat a caller's own saved send went into, to say whether it still takes their write: a decision read through the write gate, never handed back as a row.
    "chat/start-claim.ts",
    // A document's versions, read after `historyDocument` admitted the caller (its own author, or a member with the thread's read grant).
    "agent/document-history.ts",
    "chat/functions.ts",
    "lib/stored-url-fields.ts",
    "skills/validators.ts",
    "vault/functions.ts",
    // An ADMITTED thread's rows on the hot read paths (`readerForAdmittedThread`).
    "agent/admitted-thread-db.ts",
    // `count()` of the caller's own rows, which cannot run behind a read policy.
    "agent/threads.ts",
    // The same of the caller's own open drafts, for the limit alone.
    "drafts/functions.ts",
    // The owner of a thread a message write links files under (`chatFileThreads`); the link is written, never returned.
    "agent/files.ts",
    // The admin's organization's projects, listed only after its admin role is checked on the primary: titles and ids, no usage rows.
    "usage/organization.ts",
    "gdpr/functions.ts",
    "skills/create-skill.ts",
    // Whether a pause of the chat owner's holds a run: the owner's chat and bot are read for that answer alone, never returned.
    "chat/lib/pause-scope.ts",
    // Whether an archived chat may be deleted: the invites, grants, project and organization policy that keep it, which RLS hides from the
    // chat's own owner. A hidden row must not read as "not shared"; only the yes/no leaves, never a row.
    "chat/lib/archive-retention-store.ts",
    // Whether the lead is shared at all, before a worker is allowed to reach the owner's computer: a refusal, never rows.
    "sub-agents/functions.ts",
    "skills/marketplace.ts",
    // A phone's token row held by another account: registering re-owns it to the caller (the latest registration
    // wins). Every field written is the caller's own; nothing of the previous owner's is read back or returned.
    "notifications/native-push.ts",
    // `notify()` asks whether the RECIPIENT has a phone when another user's request (a grantee's run) writes the row.
    "notifications/notify.ts",
    // The caller's own unread count: `count()` cannot run behind the notification read policy; only the capped count leaves.
    "notifications/functions.ts",
    // The thread OWNER's running browser, for a caller the thread decision already gave full read access: a status
    // with no secret columns, never the row. Control (`takeControl`, `keepControl`, `handBack`) writes only the `control`
    // lease on that row, for a writer the same decision admitted, or the lease's own holder ending it.
    "browser/live-view.ts",
    // The owner's human-check ask, for a caller the same thread decision gave full read access: its site and state,
    // and the one answer (`resolution`), for a writer it admitted.
    "browser/human-check-card.ts",
    // Snapshot links: the token's hash is the capability; owner and maker are checked in each procedure.
    "chat/snapshots.ts",
    // The cap repair: internal, reads placeless links and a maker's links by the maker's id read from those rows, never from a caller.
    "chat/lib/snapshot-cap-repair.ts",
    "chat/lib/snapshot-slots.ts",
    "chat/lib/snapshot-store.ts",
    // A project's team notes: the level is decided by `noteAccessOf` (`access.ts`), which reads the state, grant and rows past the policy (they
    // belong to the owner); the writers (`notes.ts`, `grants.ts`, `state.ts`) write past it after that decision, since the policy refuses every client write.
    "project-notes/access.ts",
    "project-notes/functions.ts",
    "project-notes/grants.ts",
    "project-notes/host.ts",
    "project-notes/notes.ts",
    "project-notes/state.ts",
    "project-notes/suggestions.ts",
    // The one insert of the sharing history: the writers have decided who may act, and a `system` event has no session to own the row.
    "sharing-history/record.ts",
    // The wider owner views of the sharing history: each proves the organization or project role first, then reads past the policy.
    "sharing-history/functions.ts",
    // An organization's audit log: every read proves the owner role on the primary first, then reads that organization's index only.
    "organization-security/audit-log.ts",
    // Which members have no second factor: the owner's role is proved first, and only names come back, never a credential row.
    "organization-security/functions.ts",
    // What the caller shares now: grants, invites, snapshot links and collections by their owner's (or a link's maker's) id, which is the
    // caller's; the policies would hide the grants of a chat or page that was not opened first. Built field by field, never a token.
    "shared-items/sources.ts",
    // The steps of a workflow run, whose rows only the engine writes: read after the caller was found to own the run.
    "workflow/functions.ts",
    // A workflow's graph is saved here: the caller is proved to own the row on the primary in the same function, then it is read and written past the policy, which would cost a read around each write.
    "workflow/write-graph.ts",
].toSorted(byName);

/** `relative()` with POSIX separators, so the keys below hold on Windows too. */
const fromLunora = (file: string): string => relative(LUNORA, file).split(sep).join("/");

const sourceFiles = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);

        if (entry.isDirectory()) {
            return entry.name === "_generated" || entry.name === "node_modules" ? [] : sourceFiles(path);
        }

        return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts") ? [path] : [];
    });

describe("row-level security wiring", () => {
    it("guards every client-reachable query and mutation", async () => {
        expect(failures, "every function module evaluates").toEqual([]);
        expect(checked).toBeGreaterThan(300);

        const reachable = Object.entries(LUNORA_FUNCTIONS).filter(
            ([, function_]) =>
                function_.visibility !== "internal" && (function_.kind === "query" || function_.kind === "mutation") && function_.lifecycle === undefined,
        );
        const unguarded = reachable.filter(([, function_]) => !(function_ as { rls?: unknown }).rls).map(([path]) => path);

        // Sanity: an empty registry would make this vacuous.
        expect(reachable.length).toBeGreaterThan(300);
        expect(unguarded, "Build client-reachable procedures on a guarded builder from lib/crpc.ts").toEqual([]);
    });

    it("decides every schema table: policies, or a listed reason for none", () => {
        const tables = Object.keys((schema as unknown as { tables: Record<string, unknown> }).tables).toSorted(byName);
        const decided = new Set([...POLICY_TABLES, ...Object.keys(UNPOLICED_TABLES)]);
        const both = POLICY_TABLES.filter((table) => table in UNPOLICED_TABLES);

        expect(both, "a table is either policed or listed as unpoliced, not both").toEqual([]);
        expect(
            tables.filter((table) => !decided.has(table)),
            "add policies in lib/rls/policies.ts, or list the table in UNPOLICED_TABLES with the reason",
        ).toEqual([]);
        expect([...decided].filter((table) => !tables.includes(table)).toSorted(byName), "stale entries").toEqual([]);
    });

    it("reads past row-level security only where it was reviewed", () => {
        const importers = sourceFiles(LUNORA)
            .filter((file) => !file.includes(join("lib", "rls")))
            .filter((file) => IMPORTS_BYPASS.test(readFileSync(file, "utf8")))
            .map((file) => fromLunora(file))
            .toSorted(byName);

        expect(importers, "systemDb/parentKeyOf bypass row-level security: review the use, then list the file").toEqual(SYSTEM_DB_IMPORTERS);
    });

    it("no action reads ctx.db directly (actions are not guarded; they reach data through runQuery/runMutation)", () => {
        const offenders: string[] = [];

        for (const file of sourceFiles(LUNORA)) {
            const source = readFileSync(file, "utf8");

            for (const match of source.matchAll(/^export const (\w+) = (?:action|publicAction|authAction|adminAction)\b/gmu)) {
                const start = match.index;
                // The builder chain ends at the next top-level statement.
                const next = NEXT_TOP_LEVEL.exec(source.slice(start + 1));
                const body = source.slice(start, next ? start + 1 + next.index : undefined);

                if (READS_DB.test(body)) {
                    offenders.push(`${fromLunora(file)}:${match[1] as string}`);
                }
            }
        }

        expect(offenders).toEqual([]);
    });

    it("lets readerForAdmittedThread in only through indexes that start with threadId", () => {
        const source = readFileSync(join(LUNORA, "schema.ts"), "utf8");
        const wrong: string[] = [];

        for (const [table, indexes] of Object.entries(ADMITTED_THREAD_INDEXES)) {
            for (const index of indexes) {
                const fields = new RegExp(String.raw`\.index\("${index}", \[\s*"(\w+)"`, "u").exec(source)?.[1];

                if (fields !== "threadId") {
                    wrong.push(`${table}.${index} (first field: ${fields ?? "not found"})`);
                }
            }
        }

        expect(wrong).toEqual([]);
    });
});
