/**
 * GDPR audit history, as Lunora table triggers.
 *
 * ## What this replaces
 *
 * The earlier version built a `new AuditHistory(components.auditHistory, …)` and
 * handed the ORM a `{ <table>: { change } }` map, which fired on every
 * insert/update/delete that went through `ctx.orm.*`. Neither the component nor
 * the ORM exists here, so both halves move: the storage into `documentHistory`
 * (see `lib/documentHistory.ts`) and the wiring into Lunora's own
 * `defineTable(...).triggers((t) => …)`.
 *
 * ## Why this file was nearly lost
 *
 * After the port, NOTHING imported it. It type-checked in isolation, so no error
 * pointed at it — the only symptom was that `documentHistory` had exactly eight
 * writers, all of them explicit `recordHistory` calls for `threads` in
 * `chat/functions.ts`, and the other 19 tracked tables silently recorded nothing.
 * That is a GDPR surface: `listUserActivity` powers the data export, and it would
 * have quietly returned a fraction of the user's activity.
 *
 * ## Redaction
 *
 * The component redacted secret-shaped fields before storing. Reproduced here
 * rather than dropped — the point of keeping a snapshot is that it is readable
 * later, and a stored `hashedPassword` is a credential at rest.
 */
import type { TriggerBuilder, TriggerCtx, TriggerDefinition } from "lunorash/server";

/** Fields never written into a history snapshot, whatever table they appear on. */
const REDACTED_FIELDS = new Set([
    "authHeaders",
    "backupCodes",
    // Setup approvals and their audit outbox: the outbox publishes its own history entries after the commit
    // (`coding-agents/functions.ts#publishSetupApprovalAudit`), so a snapshot of the row does not carry them.
    // `userSettings.codingAgentServers`: server keys, which carry the servers' addresses (see `projectToolChoices` below).
    "codingAgentServers",
    "codingAgentSetupApprovalAudit",
    "codingAgentSetupApprovals",
    "encryptedTokens",
    "hashedPassword",
    "inviteToken",
    "kvTokenKey",
    "mcpSecretHeaders",
    "oauthClient",
    // `userSettings.projectRunnerDefaults`: up to 200 machine-written runner ids, rewritten when a host thread opens, so copying
    // it into both sides of each snapshot would make every settings change's row tens of KB. The export reads it from the live row.
    "projectRunnerDefaults",
    // `userSettings.projectSkillChoices`: skill ids per project, up to ~256 KB, kept out for the same reason.
    "projectSkillChoices",
    // `userSettings.projectToolChoices`: the person's server keys per project, which carry the servers' addresses, up to ~512 KB. Copied into
    // both sides of every settings snapshot it would bloat each row and keep addresses in history. The export reads it from the live row.
    "projectToolChoices",
    "publicAccessToken",
    "sensitiveTermsEncrypted",
    "totpSecret",
    "verificationToken",
]);

type Row = Record<string, unknown> | null | undefined;

/**
 * `aiUserPreferences.mcpServers[].headers[].value`: what the Settings page stores for a header a person typed,
 * usually a bearer token. The snapshot keeps the header's name and the server, not its value.
 */
const withoutHeaderValues = (servers: unknown): unknown => {
    if (!Array.isArray(servers)) {
        return servers;
    }

    return servers.map((server: unknown) => {
        const headers = (server as { headers?: unknown } | null)?.headers;

        return Array.isArray(headers)
            ? {
                  ...(server as object),
                  headers: headers.map((header: object) => {
                      return { ...header, value: "" };
                  }),
              }
            : server;
    });
};

/** A shallow copy with the secret-shaped fields, and those the table leaves out, removed. */
const redact = (document: Row, omit: ReadonlyArray<string> = []): Record<string, unknown> | undefined => {
    if (!document) {
        return undefined;
    }

    const kept = Object.fromEntries(Object.entries(document).filter(([key]) => !REDACTED_FIELDS.has(key) && !omit.includes(key)));

    return "mcpServers" in kept ? { ...kept, mcpServers: withoutHeaderValues(kept.mcpServers) } : kept;
};

/** Fields whose changes alone are not an "update" of the row: their own writers record them, transactionally. */
const SILENT_FIELDS = new Set(["codingAgentSetupApprovalAudit", "codingAgentSetupApprovals"]);

/** Whether a write changed nothing but silent fields. */
const onlySilentChange = (document: Row, previous: Row): boolean => {
    if (!document || !previous) {
        return false;
    }

    const changed = Object.keys({ ...document, ...previous }).filter((key) => JSON.stringify(document[key]) !== JSON.stringify(previous[key]));

    return changed.length > 0 && changed.every((key) => SILENT_FIELDS.has(key));
};

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * How to find the owning user / organization on a given table. Both are optional
 * because some tracked tables have neither — a `verification` row is keyed by
 * identifier alone.
 */
export interface Attribution {
    /** Fields of this table left out of its snapshots: another person's address on a row no erasure finds by user. */
    omit?: ReadonlyArray<string>;
    organizationId?: (document: Record<string, unknown>) => string | undefined;
    userId?: (document: Record<string, unknown>) => string | undefined;
}

const write = async (
    context: TriggerCtx,
    table: string,
    attribution: Attribution,
    event: { document: Record<string, unknown> | undefined; id: string; isDeleted: boolean; previous?: Record<string, unknown> },
): Promise<void> => {
    // Attribution reads the surviving document — the new state on insert/update,
    // the previous one on delete, where there is nothing else left to read.
    const subject = event.document ?? event.previous;

    await context.db.insert("documentHistory", {
        attribution: { action: event.isDeleted ? "delete" : "update", source: "trigger" },
        // `doc` is `v.any()`, a NOT NULL column in D1, and `insert` drops an
        // `undefined` key — so a delete's missing new state failed the trigger,
        // rolling back the delete itself (account deletion's settings step
        // failed exactly so). `isDeleted` is what readers check; store `{}`,
        // as `recordHistory` does (`lib/document-history.ts`).
        doc: redact(event.document, attribution.omit) ?? {},
        documentId: event.id,
        isDeleted: event.isDeleted,
        oldDoc: redact(event.previous, attribution.omit),
        organizationId: subject && attribution.organizationId ? attribution.organizationId(subject) : undefined,
        tableName: table,
        ts: Date.now(),
        userId: subject && attribution.userId ? attribution.userId(subject) : undefined,
    });
};

/**
 * The three history triggers for one table, ready to spread into `.triggers(…)`.
 *
 * `afterInsert` / `afterUpdate` / `afterDelete` rather than the `before*` forms:
 * a history row describing a write that then fails is worse than no row.
 */
export const auditTriggersFor = (t: TriggerBuilder, table: string, attribution: Attribution): Record<string, TriggerDefinition> => {
    return {
        auditDelete: t.afterDelete(async (context, event) =>
            write(context, table, attribution, { document: undefined, id: event.id, isDeleted: true, previous: event.previous as Record<string, unknown> }),
        ),
        auditInsert: t.afterInsert(async (context, event) =>
            write(context, table, attribution, { document: event.doc as Record<string, unknown>, id: event.id, isDeleted: false }),
        ),
        auditUpdate: t.afterUpdate(async (context, event) => {
            // The approvals' own outbox is their record; a write that changes only them adds no generic history entry.
            if (onlySilentChange(event.doc as Row, event.previous as Row)) {
                return;
            }

            await write(context, table, attribution, {
                document: event.doc as Record<string, unknown>,
                id: event.id,
                isDeleted: false,
                previous: event.previous as Record<string, unknown>,
            });
        }),
    };
};

/**
 * Which tables carry history, and how each attributes a row to a user or org.
 *
 * Transcribed from the earlier `auditTriggers` map. `user` and `organization` are
 * the odd ones: their `_id` IS the id being attributed, so there is no column to
 * read.
 *
 * Nothing reads this list to WIRE it any more — the schema generator that did is
 * deleted. `schema.ts` now names each table explicitly,
 * `.triggers((t) => auditTriggersFor(t, "<table>", AUDIT_TABLES["<table>"]!))`,
 * 20 times. So the list and `schema.ts` are two hand-maintained halves that must
 * agree: **an entry added here without the matching `.triggers(...)` line is
 * silently un-audited**, which is a GDPR gap rather than a broken build (see the
 * note in `crons.ts`). Both halves are at 20; if you add one, add the other.
 */
export const AUDIT_TABLES: Record<string, Attribution> = {
    account: { userId: (d) => asString(d["userId"]) },
    aiUserPreferences: { userId: (d) => asString(d["userId"]) },
    // By its owner too: the account erasure finds the history, which holds the file's name and key, by the user alone.
    files: { organizationId: (d) => asString(d["organizationId"]), userId: (d) => asString(d["userId"]) },
    folders: { userId: (d) => asString(d["userId"]) },
    gdprConsent: { userId: (d) => asString(d["userId"]) },
    // The invited person may have no account, so the history never holds their address.
    invitation: { omit: ["email"], organizationId: (d) => asString(d["organizationId"]) },
    member: { organizationId: (d) => asString(d["organizationId"]), userId: (d) => asString(d["userId"]) },
    memberCredits: { organizationId: (d) => asString(d["organizationId"]), userId: (d) => asString(d["userId"]) },
    organization: { organizationId: (d) => asString(d["_id"]), userId: (d) => asString(d["ownerId"]) },
    organizationPolicies: { organizationId: (d) => asString(d["organizationId"]) },
    passkey: { userId: (d) => asString(d["userId"]) },
    promptHistory: { userId: (d) => asString(d["userId"]) },
    prompts: { organizationId: (d) => asString(d["organizationId"]), userId: (d) => asString(d["userId"]) },
    session: { userId: (d) => asString(d["userId"]) },
    team: { organizationId: (d) => asString(d["organizationId"]) },
    teammateConnectorAccess: { userId: (d) => asString(d["userId"]) },
    teamMember: { userId: (d) => asString(d["userId"]) },
    teamSettings: { organizationId: (d) => asString(d["organizationId"]) },
    twoFactor: { userId: (d) => asString(d["userId"]) },
    user: { userId: (d) => asString(d["_id"]) },
    userSettings: { userId: (d) => asString(d["userId"]) },
    // `identifier` is an address, or a token beside it in `value`.
    verification: { omit: ["identifier", "value"] },
};

/**
 * What becomes of a table's history entries that name an organization once the organization is deleted: `goes` with it, or `stays` with the
 * person the row belongs to (their export and the version panel read it). Every table in {@link AUDIT_TABLES} that names an organization is
 * decided here; `document-history.test.ts` fails on one that is not, so a table added later is decided by a person.
 */
export const ORGANIZATION_HISTORY: Readonly<Record<string, "goes" | "stays">> = {
    files: "stays",
    invitation: "goes",
    member: "goes",
    memberCredits: "goes",
    organization: "goes",
    organizationPolicies: "goes",
    prompts: "stays",
    team: "goes",
    teamSettings: "goes",
};

/** The tables whose entries a deleted organization takes with it. */
export const HISTORY_GONE_WITH_ORGANIZATION: ReadonlyArray<string> = Object.entries(ORGANIZATION_HISTORY)
    .filter(([, fate]) => fate === "goes")
    .map(([table]) => table);
