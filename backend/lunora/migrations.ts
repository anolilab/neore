import { defineMigration } from "lunorash/server";

import { withoutNeoreKeys } from "./agent/owner-notes";
import { typedTextColumn } from "./agent/shared";
import { isAppWrittenByText, isAppWrittenInThread, needsThreadTags } from "./chat/lib/app-written-prompts";
import { appWrittenTextPart } from "./chat/lib/attached-text";
import type { Message } from "./agent/validators";
import { getMaxSteps } from "./chat/lib/auto-continue";
import { hiddenRetiredRow } from "./memory/retired-row";

/**
 * A pending approval's stored config gained optional keys for a sub-agent's pause (`chat/lib/tool-run-config.ts`:
 * `headlessApproved`, `subAgentRunId`). A row written before them has none, which means an interactive run. This writes
 * `headlessApproved` as an empty list on those rows: the same meaning, in the shape the schema describes.
 */
export const addHeadlessApproved = defineMigration({
    id: "add-headless-approved",
    table: "toolApprovalRuns",
    up: (document) => {
        const config = (document.config ?? {}) as Record<string, unknown>;

        return { ...document, config: { ...config, headlessApproved: config.headlessApproved ?? [] } };
    },
});

/**
 * The stored config gained `stepsLeft` (and `contextFromOrder`) for a sub-agent child's pause. Only such a row
 * (`subAgentRunId`) gets `stepsLeft`, its full budget: the budget it already resumed with. Every other row is left as it
 * is, so an interactive continuation keeps a full budget each time, and a row without `contextFromOrder` keeps the usual
 * window.
 */
export const addHeadlessResumeBounds = defineMigration({
    id: "add-headless-resume-bounds",
    table: "toolApprovalRuns",
    up: (document) => {
        const config = (document.config ?? {}) as Record<string, unknown>;

        // `undefined` leaves the row untouched: skipped, not rewritten (`MigrationTransform`).
        if (config.subAgentRunId === undefined || config.stepsLeft !== undefined) {
            return undefined;
        }

        return { ...document, config: { ...config, stepsLeft: getMaxSteps(config.shouldAutoContinue === true) } };
    },
});

/** The approval snapshot fields this migration reads and writes; the rest of the row is copied through unchanged. */
interface ApprovalConfig {
    group?: { organizationId?: string };
    organizationId?: string;
}

/**
 * Records the organization on paused approvals that predate `config.organizationId`. Only pending rows can be
 * continued, so resolved rows are left as they are. The continuation already reads the thread's stored organization
 * first, then the group snapshot's, so this only makes the snapshot self-contained: no cap decision changes.
 *
 * There is no `down`. A rollback cannot tell the rows this migration filled in from rows that an approval created
 * after it recorded its own organization, so clearing the field would erase real data. Undoing it is left to a
 * manual, reviewed change.
 */
export const backfillApprovalOrganization = defineMigration({
    id: "backfill-approval-organization",
    table: "toolApprovalRuns",
    up: async (document, ctx) => {
        const config = document.config as ApprovalConfig;

        if (document.status !== "pending" || config.organizationId !== undefined) {
            return undefined;
        }

        const thread = await ctx.db.get("threads", String(document.threadId));
        const threadOrganizationId = thread?.organizationId;
        const organizationId = typeof threadOrganizationId === "string" ? threadOrganizationId : config.group?.organizationId;

        if (!organizationId) {
            return undefined;
        }

        return { ...document, config: { ...config, organizationId } };
    },
});

/**
 * The stored config gained an optional `chainSource` (`chat/lib/tool-run-config.ts`). Nothing to fill: no run had a chain
 * source before it, so no stored row could carry one, and a row without it falls back to the per-thread cap. This no-op
 * exists only because `lunora prepare` blocks any change to `toolApprovalRuns.config`'s shape that no migration covers
 * ("field toolApprovalRuns.config changed shape … add a data migration to convert them"), even an added optional key.
 */
export const addApprovalChainSource = defineMigration({
    id: "add-approval-chain-source",
    table: "toolApprovalRuns",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A group pause's snapshot gained an optional `group.fileIds` (`chat/group/validators.ts`), the files the turn's message
 * attached. Nothing to fill: a row without it gives the speakers after the pause no pattern rule files, as before. A
 * no-op for the same reason as {@link addApprovalChainSource}.
 */
export const addGroupPauseFileIds = defineMigration({
    id: "add-group-pause-file-ids",
    table: "toolApprovalRuns",
    up: () => undefined,
});

/** The options a row stored under `agentOptions` (the read path that is retired), in its own shape. */
interface LegacyAgentOptions {
    configOptions?: { category?: string; choices: { name: string; value: string }[]; currentValue: string; id: string; name: string }[];
    modes?: { available: { name: string; value: string }[]; current: string };
}

/**
 * The agent's options moved to the state the session row holds now (`agentState`, `optionResult`). A row that stored
 * `agentOptions` keeps them: they fill the fields its `agentState` lacks (its `agentOptionsAt` the state's time, when it has
 * no `agentStateAt`). A field the state already holds is newer and stands, empty lists included. Then `agentOptions` and
 * `agentOptionsAt` are dropped, since the schema no longer declares them.
 */
export const dropAgentOptionFields = defineMigration({
    id: "drop-agent-option-fields",
    table: "acpSessions",
    up: (document) => {
        const row: Record<string, unknown> = { ...document };
        const legacy = row.agentOptions as LegacyAgentOptions | undefined;

        if (legacy !== undefined) {
            const legacyState = {
                ...(legacy.configOptions !== undefined && { configOptions: legacy.configOptions }),
                ...(legacy.modes !== undefined && {
                    modes: {
                        available: legacy.modes.available.map((mode) => {
                            return { id: mode.value, name: mode.name };
                        }),
                        current: legacy.modes.current,
                    },
                }),
            };
            // A usage-only state keeps no options, so the legacy ones are its only copy: they fill only the fields it lacks.
            const agentState = { ...legacyState, ...(row.agentState as Record<string, unknown> | undefined) };

            if (Object.keys(agentState).length > 0) {
                row.agentState = agentState;

                if (row.agentStateAt === undefined && typeof row.agentOptionsAt === "number") {
                    row.agentStateAt = row.agentOptionsAt;
                }
            }
        }

        delete row.agentOptions;
        delete row.agentOptionsAt;

        return row as typeof document;
    },
});

/** The event #580 posted for a session's options (`session_options`), as a stored chunk still holds it. */
type LegacySessionOptions = {
    kind: "session_options";
    options?: {
        configOptions?: unknown[];
        modes?: { available: { name: string; value: string }[]; current: string };
    };
};

/**
 * A stored `session_options` chunk becomes the `session_state` event that carries the same options now. Its option lists keep
 * their shape. A mode's identifier is `id` in `session_state` (`value` in the old list). The old event held no time, so the
 * chunk's creation time stands in for it. Chunks of other events are left as they are.
 */
export const sessionOptionsToSessionState = defineMigration({
    id: "session-options-to-session-state",
    table: "persistentChunks",
    up: (document) => {
        const { _creationTime: created, event } = document as unknown as { _creationTime?: number; event?: LegacySessionOptions | { kind: string } };

        if (event === undefined || event.kind !== "session_options") {
            return undefined;
        }

        const { options = {} } = event as LegacySessionOptions;
        const { modes } = options;
        const converted = {
            at: typeof created === "number" ? created : 0,
            kind: "session_state",
            ...(options.configOptions !== undefined && { configOptions: options.configOptions }),
            ...(modes !== undefined && {
                modes: {
                    available: modes.available.map((mode) => {
                        return { id: mode.value, name: mode.name };
                    }),
                    current: modes.current,
                },
            }),
        };

        return { ...document, event: converted } as typeof document;
    },
});

/**
 * The agent's advertised commands (`availableCommands`) joined the state a session row holds. The field is optional and a
 * row written before it simply has none, so nothing is rewritten: the migration only records the new shape in the baseline.
 */
export const addAgentCommandsToSessions = defineMigration({
    id: "add-agent-commands-acp-sessions",
    table: "acpSessions",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/** The same additive change for the stored `session_state` events: an optional `availableCommands`, nothing rewritten. */
export const addAgentCommandsToChunks = defineMigration({
    id: "add-agent-commands-persistent-chunks",
    table: "persistentChunks",
    up: () => undefined,
});

/**
 * A stored `permission_request` event gained an optional `toolKind` (the kind the agent gave the tool call), which the phone's alert
 * reads to keep Approve off an execute request. A request stored before it has none and is judged by its `command` alone, as
 * before: nothing is rewritten, so the migration only records the added optional key in the baseline.
 */
export const addToolKindToPermissionChunks = defineMigration({
    id: "add-tool-kind-permission-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/** The same additive change for the plan an agent proposes when it leaves plan mode: an optional `plan`, nothing rewritten. */
export const addPlanToPermissionChunks = defineMigration({
    id: "add-plan-permission-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The stored event union gained a worktree: an optional `worktree` branch on `session_open` and the turn-less `worktree_failed` report. A row
 * written before them has neither, so nothing is rewritten and the migration only records the added shape in the baseline.
 */
export const addWorktreeToChunks = defineMigration({
    id: "add-worktree-persistent-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A delivered steer gained `textLength`, so a recovered reply can split a combined row into its steers. A row written
 * before it has none: recovery falls back to the row's own time for those steers (`chat/lib/recover-finished-reply.ts`).
 * Nothing is rewritten, so the old rows keep their meaning and the new key is optional.
 */
export const addSteerTextLength = defineMigration({
    id: "add-steer-text-length",
    table: "persistentStreams",
    up: () => undefined,
});

/**
 * The stored config gained an optional `mcpToolOrigins` (`chat/lib/tool-run-config.ts`): which server's tool each runtime name
 * stood for. Nothing to fill: a row without it is not held to an origin, as before it, and an origin cannot be told after
 * the fact. A no-op, so `lunora prepare` records the added optional key in the baseline.
 */
export const addApprovalToolOrigins = defineMigration({
    id: "add-approval-tool-origins",
    table: "toolApprovalRuns",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The stored config gained an optional `botLookup` (`chat/lib/tool-run-config.ts`): where a paused headless run found its bot.
 * Nothing to fill: a row without it looks the bot up by its thread, as before it. A no-op, so `lunora prepare` records the
 * added optional key in the baseline.
 */
export const addApprovalBotLookup = defineMigration({
    id: "add-approval-bot-lookup",
    table: "toolApprovalRuns",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A queued steer's not-typed mark (`persistentStreams.notTypedSteers`, `lib/not-typed-text.ts`) gained draft kinds:
 * forwarded messages, a reply sent on as a prompt, a suggestion, the prompt improver's rewrite, a gallery prompt and an
 * organization's value. Only the union widened, so every stored mark still fits. A no-op, so `lunora prepare` records the
 * wider shape in the baseline.
 */
export const widenNotTypedSteerDrafts = defineMigration({
    id: "widen-not-typed-steer-drafts",
    table: "persistentStreams",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The stored config gained an optional `projectId` (`chat/lib/tool-run-config.ts`): the project whose `auto` rule files a
 * paused run listed. Nothing to fill: a row without it offered no `instruction_read`, or reads no project's files. A no-op,
 * so `lunora prepare` records the added optional key in the baseline. (The rule files' own new `description` and `auto`
 * mode need none: `projectRuleFiles` is `.global()`, which a shard's data migration cannot read, and every stored file
 * still fits the wider shape.)
 */
export const addApprovalProjectId = defineMigration({
    id: "add-approval-project-id",
    table: "toolApprovalRuns",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The stored config gained an optional `procedureScopes` (`chat/lib/tool-run-config.ts`): the scopes a paused run listed its learned
 * procedures from. Nothing to fill: a row without it offered no `procedure_read`. A no-op, so `lunora prepare` records the added
 * optional key in the baseline.
 */
export const addApprovalProcedureScopes = defineMigration({
    id: "add-approval-procedure-scopes",
    table: "toolApprovalRuns",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A queued steer's not-typed mark gained `collaborator`: another person's message in a shared chat put back into the
 * composer (Restore to input). Only the union widened, so every stored mark still fits. A no-op, so `lunora prepare`
 * records the wider shape in the baseline.
 */
export const widenNotTypedSteerCollaborator = defineMigration({
    id: "widen-not-typed-steer-collaborator",
    table: "persistentStreams",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A queued steer's not-typed mark gained `computer`: a prompt a paired computer saved without saying its owner typed it, recalled into a
 * composer. Only the union widened, so every stored mark still fits. A no-op, so `lunora prepare` records the wider shape in the baseline.
 */
export const widenNotTypedSteerComputer = defineMigration({
    id: "widen-not-typed-steer-computer",
    table: "persistentStreams",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A run's stored arguments (`persistentStreams.runArgs`, and `pause.run`) gained an optional `impersonated`: whether an
 * admin acting as the owner sent the turn (`chat/lib/streaming-run-args.ts`). Nothing to fill: a row without it reads as
 * not known, which gives the turn no saved login. A no-op, so `lunora prepare` records the added optional key.
 */
export const addRunArgsImpersonated = defineMigration({
    id: "add-run-args-impersonated",
    table: "persistentStreams",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The stored config gained an optional `impersonated` and `systemContext` (`chat/lib/tool-run-config.ts`): what the
 * saved-login verdict needs of the paused turn. Nothing to fill: a row without them gives its continuation no saved login.
 * A no-op, so `lunora prepare` records the added optional keys.
 */
export const addApprovalRunTurn = defineMigration({
    id: "add-approval-run-turn",
    table: "toolApprovalRuns",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A run's stored arguments (`runArgs`, `pause.run`) gained an optional `systemContext` (`chat/lib/streaming-run-args.ts`),
 * and a held steer's mark (`notTypedSteers`) the `extension` kind. Nothing to fill: a resume of a run stored without
 * kinds runs as `unrecorded` and gets no saved login, and no stored mark names the new kind. A no-op, so `lunora prepare`
 * records both in the baseline.
 */
export const addRunArgsSystemContext = defineMigration({
    id: "add-run-args-system-context",
    table: "persistentStreams",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A session's stored purchase looks (`browserSessions.purchaseLooks`) gained an optional `browser`: the renderer session the look
 * was read on (`browser/functions.ts#recordPurchaseLook`). Nothing to fill: a look without it reads as another browser, so its
 * approved click is refused (`browser-node.ts`). A no-op, so `lunora prepare` records the added optional key in the baseline.
 */
export const addPurchaseLookBrowser = defineMigration({
    id: "add-purchase-look-browser",
    table: "browserSessions",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * Messages gained an optional `typedText` (`agent/shared.ts#typedTextColumn`) and its `typed_text_search` index, which the
 * composer's prompt search reads. This fills it on rows saved before it, by the same rule every write uses
 * (`typedTextColumn` over the stored `message` parts, never the flattened `text`), so an older prompt can be found too.
 * An unmarked row in a messenger thread is read as messenger's text (its attachment lines are not typed), which takes one
 * read of the thread, made only for a row whose typed text that changes.
 * A row with nothing typed (only a quote, an attachment or a placeholder), a non-user row and a row kept out of search
 * (no `text`) stay unset, as do rows that already have the column. Only `typedText` is added: `text`, the deletion
 * marks and the thread's lock are copied through, and the search still drops a locked or deleted row when it reads.
 *
 * The runner walks each shard on its own, `batchSize` rows per batch, and records its cursor after every batch, so a run
 * stopped by a batch cap or a failure resumes where it left off. A batch is one read of 32 rows and one rewrite per
 * changed row. There is no `down`: a rollback cannot tell a filled row from one a write stamped after this ran.
 *
 * `deploy.yml` runs it after each deploy, with every other migration in this file (`scripts/run-data-migrations.ts`).
 * Until it has run, the prompt search finds only prompts sent after the deploy.
 */
export const backfillMessageTypedText = defineMigration({
    batchSize: 32,
    id: "backfill-message-typed-text",
    table: "messages",
    up: async (document, context) => {
        if (document.typedText !== undefined) {
            return undefined;
        }

        const message = document.message as Message | undefined;
        const text = document.text as string | undefined;
        let typedText = typedTextColumn(message, text);

        // A messenger row saved before its part was marked (`messengerTextPart`) reads as typed up to its attachment lines
        // only in a messenger thread; anywhere else such a line was typed. The thread is read only when that would change.
        const asMessenger = typedTextColumn(message, text, { messengerOrigin: true });

        if (asMessenger !== typedText && typeof document.threadId === "string") {
            const thread = await context.db.get("threads", document.threadId);

            if (thread?.messengerConnectionId !== undefined && thread?.messengerConnectionId !== null) {
                typedText = asMessenger;
            }
        }

        // `undefined` leaves the row untouched: skipped, not rewritten (`MigrationTransform`).
        return typedText === undefined ? undefined : { ...document, typedText };
    },
});

/** A stored user message's content with every text part marked as the app's (`appWrittenTextPart`); its words unchanged. */
const withAppWrittenMark = (content: unknown): unknown => {
    if (typeof content === "string") {
        return [appWrittenTextPart(content)];
    }

    if (!Array.isArray(content)) {
        return content;
    }

    return (content as ReadonlyArray<{ providerOptions?: Record<string, Record<string, unknown>>; type?: unknown }>).map((part) =>
        part.type === "text" ? { ...part, providerOptions: { ...part.providerOptions, neore: { ...part.providerOptions?.neore, appWritten: true } } } : part,
    );
};

/**
 * A prompt the app writes into a user row is saved as `appWrittenTextPart` (`chat/lib/attached-text.ts`), so it has no
 * `typedText`. A row saved before that mark, or filled by the backfill above, still reads as the person's typing: the
 * composer's prompt search lists it and the past-chat search may find it. This clears `typedText` on such a row, told by
 * what its writer leaves (`chat/lib/app-written-prompts.ts`): a task's instructions and a goal round's or pull request
 * wake's prompt anywhere, a lead's brief in a sub-agent's, worker's or host worker's chat, the pull request chat's opener, and the first
 * prompt of a trigger's or eval's chat. A person's own words keep theirs. `typedText` goes and each text part of the
 * message takes the mark, words unchanged; `text` is copied through, so the transcript is unchanged.
 *
 * A batch is one read of 32 rows, one thread read for a first prompt or a row with an opening that needs its chat, and one
 * rewrite per cleared row. Idempotent: a cleared row has no `typedText` and is skipped. Declared after the backfill above,
 * so a shard that runs both fills first and clears after. There is no `down`.
 */
export const clearAppWrittenTypedText = defineMigration({
    batchSize: 32,
    id: "clear-app-written-typed-text",
    table: "messages",
    up: async (document, context) => {
        const text = document.text as string | undefined;
        const order = document.order as number | undefined;

        if (document.typedText === undefined || (document.message as Message | undefined)?.role !== "user" || text === undefined || order === undefined) {
            return undefined;
        }

        const row = { order, text };
        let appWritten = isAppWrittenByText(text);

        if (!appWritten && needsThreadTags(row) && typeof document.threadId === "string") {
            const thread = await context.db.get("threads", document.threadId);

            appWritten = isAppWrittenInThread(row, (thread?.tags as string[] | undefined) ?? []);
        }

        if (!appWritten) {
            return undefined;
        }

        // The runner replaces the row with what is returned, so a row without the key has it cleared. The message's text parts
        // take the mark too, so remember and forget, which read the parts (`promptCannotBeQuoted`), refuse the row as well.
        const { content, ...stored } = document.message as { content: unknown; role: "user" };
        const kept = Object.fromEntries(Object.entries(document).filter(([key]) => key !== "typedText"));

        return { ...kept, message: { ...stored, content: withAppWrittenMark(content) } } as typeof document;
    },
});

/**
 * A person's organization-project runner defaults (`userSettings.projectRunnerDefaults`, `acp/lib/project-runner.ts`)
 * gained an optional `threadAt`, the start time of the thread an entry came from. Nothing to fill: an entry without it is
 * read as older than any thread and any move. A no-op, so `lunora prepare` records the added optional key in the baseline.
 */
export const addProjectRunnerThreadAt = defineMigration({
    id: "add-project-runner-thread-at",
    table: "userSettings",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * Each entry of `userSettings.projectRunnerDefaults` gained an optional `threadId`, the id of the thread it came from: of two
 * threads started in the same millisecond, the one with the greater id keeps the default (`agent/table-writes.ts#runnerReplaces`).
 * Nothing to fill: an entry without it loses a tie. A no-op, so `lunora prepare` records the added optional key in the baseline.
 */
export const addProjectRunnerThreadId = defineMigration({
    id: "add-project-runner-thread-id",
    table: "userSettings",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * `pullRequestThreads.watchActive` (true exactly while a watch runs) is what `setPullRequestWatch` counts a person's
 * watches through (`by_user_and_watchActive`). A watch started before that field has a `watch` with no `stoppedAt` and no
 * flag, so the count could not see it. This sets `watchActive: true` on such a row: a running watch on a live thread.
 * A stopped watch, a watch on a deleted thread, a row without a watch and a row already flagged are left as they are,
 * and only `watchActive` is added: `watch`, `watchPending` and every other field are copied through.
 *
 * Idempotent: a flagged row is skipped, so a second run changes nothing. There is no `down`: a rollback cannot tell a
 * filled row from one a watch start flagged after this ran.
 */
export const backfillPullRequestWatchActive = defineMigration({
    id: "backfill-pull-request-watch-active",
    table: "pullRequestThreads",
    // `undefined` leaves the row untouched: skipped, not rewritten (`MigrationTransform`).
    up: (document) => {
        const watch = document.watch as { stoppedAt?: number } | null | undefined;

        if (!watch || watch.stoppedAt !== undefined || document.threadDeleted === true || document.watchActive === true) {
            return undefined;
        }

        return { ...document, watchActive: true };
    },
});

/**
 * `threads.isGroupChat` is no longer in the schema. A group chat's shape is `groupChat` now. No deployed build has written
 * the flag (`main` never had it), so this only clears it from rows written by a development build of this branch. A row
 * without the flag is skipped.
 */
export const dropThreadIsGroupChat = defineMigration({
    id: "drop-thread-is-group-chat",
    table: "threads",
    up: (document) => {
        if (!("isGroupChat" in document)) {
            return undefined;
        }

        const row: Record<string, unknown> = { ...document };

        delete row.isGroupChat;

        return row as typeof document;
    },
});

/**
 * `memories.retiredAt` (with `retiredReason`) is set by `supersedeMemory` since Memory settings lists retired rows by it
 * (`memory/retired.ts`, `by_userId_retiredAt`). A row retired before has `supersededBy` and no `retiredAt`, so the list
 * could not reach it. This sets `retiredAt` to the row's last write (`updatedAt`, which the retirement stamped, else its
 * creation time). No reason is filled: why it was retired was never kept, and the list reads it as unknown. A row
 * retired by itself is left alone (`hiddenRetiredRow`): it may be a deleted summary's source, and the list never shows it.
 *
 * Idempotent: a row with `retiredAt`, or an active one, is skipped. There is no `down`: a rollback cannot tell a filled
 * row from one a retirement stamped after this ran.
 */
export const backfillMemoryRetiredAt = defineMigration({
    id: "backfill-memory-retired-at",
    table: "memories",
    // `undefined` leaves the row untouched: skipped, not rewritten (`MigrationTransform`).
    up: (document) => {
        if (document.supersededBy === undefined || document.supersededBy === null || document.retiredAt !== undefined) {
            return undefined;
        }

        // A row the list never shows (retired by itself with no reason) keeps no `retiredAt`: it never enters the list's
        // index, so it can never leave a page of the list empty.
        if (hiddenRetiredRow(document as { _id: string; retiredReason?: string | null; supersededBy?: string | null })) {
            return undefined;
        }

        return { ...document, retiredAt: (document.updatedAt as number | undefined) ?? (document._creationTime as number) };
    },
});

/** The shape of a stored id (`public-api/routes.ts#ID_PATTERN`): anything else is no chat, and is never handed to a read. */
const STORED_ID = /^[\w-]{1,64}$/u;

/**
 * `memories.organizationId` names the organization a memory was learned in; a memory that carries one is used only inside it
 * (`memory/organization-scope.ts`). A row saved before the column has none, so it reads as the person's own and is used everywhere.
 * This places such a row by the chat it was learned in (`threadId`, else the chat of its quote; an id that is not an id is skipped):
 * the chat's organization, or the one a cap placed it in. A row with no chat, a chat that is gone (purged, or on another owner's
 * shard, which this shard cannot read), or a chat in no organization is left as the person's own, as is a chat that was started in
 * an organization and never filed in it, since nothing stored that.
 *
 * Idempotent: a row that names its organization, or whose chat names none, is skipped; an unplaced row's chat is read again on a later
 * run. A batch is one read of the rows and one chat read per row that names a chat. There is no `down`: a rollback cannot tell a
 * filled row from one the new code stamped after this ran. Until it has run, an older organization memory reads as the person's own.
 * `deploy.yml` runs it after each deploy, with every other migration in this file (`scripts/run-data-migrations.ts`).
 */
export const backfillMemoryOrganization = defineMigration({
    batchSize: 32,
    id: "backfill-memory-organization",
    table: "memories",
    // `undefined` leaves the row untouched: skipped, not rewritten (`MigrationTransform`).
    up: async (document, context) => {
        if (typeof document.organizationId === "string" && document.organizationId !== "") {
            return undefined;
        }

        // The first id that can be one: a malformed id in a row names no chat, and must not fail the shard's whole run.
        const threadId = [document.threadId, (document.evidence as { threadId?: unknown } | undefined)?.threadId].find(
            (id): id is string => typeof id === "string" && STORED_ID.test(id),
        );

        if (threadId === undefined) {
            return undefined;
        }

        const thread = await context.db.get("threads", threadId);
        const organizationId = thread?.organizationId ?? thread?.capOrganizationId;

        return typeof organizationId === "string" && organizationId !== "" ? { ...document, organizationId } : undefined;
    },
});

/**
 * An event trigger's saved state gained `acceptedFiring`, and its pending run `sensitive` (`triggers/validators.ts`). A row written
 * before them has neither, which is what a run the queue has not taken, or one that holds no mail, has. Nothing is filled. A no-op, so
 * `lunora prepare` records the added optional keys in the baseline.
 */
export const addConnectorDeliveryMarks = defineMigration({
    id: "add-connector-delivery-marks",
    table: "triggers",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * An event trigger's saved state gained `seen` and `inFlight` (`triggers/validators.ts`): the cursor of a mail watcher. A row
 * written before them has no cursor, which is what a watcher that has not had its first look has, so nothing is filled.
 * A no-op, so `lunora prepare` records the added optional keys in the baseline.
 */
export const addConnectorEventCursor = defineMigration({
    id: "add-connector-event-cursor",
    table: "triggers",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * `toolApprovalRuns.replyKey` is new: the reply a request belongs to, `config.replyKey` else the stream that answered it
 * (`replyKeyOfStream`), indexed so a stop that names a reply reads only that reply's pending requests. A row written before it
 * has none. The key is a function of the row alone, so this fills it in place; a row that has it, or has neither a
 * `config.replyKey` nor a `streamId` yet (a pending request of a reply whose first run has not been named), is skipped.
 * `discardPausedThreadSecrets` still reads the pending rows without the field and reads them as before, until this has run
 * everywhere. The migration does not guarantee every row has a key: a row with neither source stays without one, and a key is
 * never invented for a reply that cannot be identified. So the field stays optional, and the fallback stays, until a later
 * change has checked that no such row is left (expired, or handled explicitly) and that the writers no longer create one.
 */
export const backfillApprovalReplyKey = defineMigration({
    id: "backfill-approval-reply-key",
    table: "toolApprovalRuns",
    // `undefined` leaves the row untouched: skipped, not rewritten (`MigrationTransform`).
    up: (document) => {
        if (document.replyKey !== undefined) {
            return undefined;
        }

        const replyKey = (document.config as { replyKey?: string }).replyKey ?? (document.streamId as string | undefined);

        return replyKey === undefined ? undefined : { ...document, replyKey };
    },
});

/**
 * A pull request watch gained wake reasons (approval, base moved, merged, checks passed or finished) and the optional keys
 * that remember them (`source-control/pr-watch-logic.ts`). Only unions widened and optional keys were added, so every
 * stored row still fits; a running watch records the new keys silently at its next read. A no-op, so `lunora prepare`
 * records the wider shape in the baseline.
 */
export const widenPullRequestWatchTriggers = defineMigration({
    id: "widen-pull-request-watch-triggers",
    table: "pullRequestThreads",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A stored `turn_end` event's shape gained an optional `usageLimit`. The chunk never keeps it (the saved reply does), and a row
 * written before it has none: nothing is rewritten, so the migration only records the added optional key in the baseline.
 */
export const addUsageLimitToTurnEndChunks = defineMigration({
    id: "add-usage-limit-persistent-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A connector grant's stored OAuth client (`connectors/lib/validators.ts`, `clientSource`) gained the hosted client metadata
 * document as a source, beside registration and an operator's client. Only the union widened, so every stored client still
 * fits. A no-op for each of the three tables that hold the shape, so `lunora prepare` records the wider shape in the baseline.
 */
export const widenOAuthClientSourceOnConnectors = defineMigration({
    id: "widen-oauth-client-source-on-connectors",
    table: "userConnectors",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const widenOAuthClientSourceOnMcpGrants = defineMigration({
    id: "widen-oauth-client-source-on-mcp-grants",
    table: "mcpServerGrants",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const widenOAuthClientSourceOnStates = defineMigration({
    id: "widen-oauth-client-source-on-states",
    table: "oauthStates",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A connector grant's stored OAuth client (`clientSource`) gained the person's own client as a source. Only the union widened,
 * so every stored client still fits. A no-op for each of the three tables that hold the shape, so `lunora prepare` records the
 * wider shape in the baseline.
 */
export const widenOAuthClientSourceOwnOnConnectors = defineMigration({
    id: "widen-oauth-client-source-own-on-connectors",
    table: "userConnectors",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const widenOAuthClientSourceOwnOnMcpGrants = defineMigration({
    id: "widen-oauth-client-source-own-on-mcp-grants",
    table: "mcpServerGrants",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const widenOAuthClientSourceOwnOnStates = defineMigration({
    id: "widen-oauth-client-source-own-on-states",
    table: "oauthStates",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A steer entry gained the fields of a teammate's held message (`chat/lib/held-steer.ts`: `authorId`, the owner's window and
 * viewing times) and the states `held`, `vetoed` and `lapsed`. Only optional keys and a wider union, so every stored entry still
 * fits and reads as the run user's own, as before. A no-op, so `lunora prepare` records the wider shape in the baseline.
 */
export const addTeammateSteerFields = defineMigration({
    id: "add-teammate-steer-fields",
    table: "persistentStreams",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The stored config gained an optional `teammateSteered` (`chat/lib/tool-run-config.ts`): the paused reply holds another
 * person's message. A row without it is not latched, which is right: no reply took one before the key existed. A no-op,
 * so `lunora prepare` records the added optional key in the baseline.
 */
export const addApprovalTeammateSteered = defineMigration({
    id: "add-approval-teammate-steered",
    table: "toolApprovalRuns",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The notification types gained `teammate_message`: someone proposes a message into the reader's running reply. Only the
 * union widened, so every stored row still fits. A no-op, so `lunora prepare` records the wider shape in the baseline.
 */
export const widenTeammateMessageNotifications = defineMigration({
    id: "widen-teammate-message-notifications",
    table: "notifications",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The reasons a move of a chat ends with gained `unsupported_platform` (`acpSessions.move.reason`). Only the union widened, so every stored row still fits. A
 * no-op, so `lunora prepare` records the wider shape in the baseline.
 */
export const widenMoveReasons = defineMigration({
    id: "widen-move-reasons",
    table: "acpSessions",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The notification types gained `input_needed`: a background command on the reader's computer waits for them. Only the union
 * widened, so every stored row still fits. A no-op, so `lunora prepare` records the wider shape in the baseline.
 */
export const widenInputNeededNotifications = defineMigration({
    id: "widen-input-needed-notifications",
    table: "notifications",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A stored `question_request` event gained an optional `waitLeftMs`, how long the question still waited when the computer posted it. One stored before
 * it has none and counts as the whole wait (`acp/lib/question-live.ts`): nothing is rewritten, so the migration only records the added optional key in
 * the baseline.
 */
export const addWaitLeftToQuestionChunks = defineMigration({
    id: "add-wait-left-persistent-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A pull request watch gained two wake reasons (a comment written or edited, a rebase needed) and the optional keys that remember
 * them (`source-control/pr-watch-logic.ts`). Only unions widened and optional keys were added, so every stored row still fits. A
 * no-op, so `lunora prepare` records the wider shape in the baseline.
 */
export const addPullRequestWatchNotes = defineMigration({
    id: "add-pull-request-watch-notes",
    table: "pullRequestThreads",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The stored config gained an optional `chainTaskRunId` (`chat/lib/tool-run-config.ts`): the task round a paused sub-agent belongs to. A
 * row without it names no round, as before the key existed. A no-op, so `lunora prepare` records the added optional key in the baseline.
 */
export const addApprovalChainTaskRunId = defineMigration({
    id: "add-approval-chain-task-run-id",
    table: "toolApprovalRuns",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The stored config gained an optional `measured` (`chat/lib/tool-run-config.ts`): what a paused run tells product analytics once it
 * ends. A row without it is named by what started it (`chat/lib/measured-run.ts`). A no-op, so `lunora prepare` records the added
 * optional key in the baseline.
 */
export const addApprovalMeasured = defineMigration({
    id: "add-approval-measured",
    table: "toolApprovalRuns",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A shared preview gained an optional `places`: where the owner's other computers reach it directly (`acp/lib/preview.ts`). A share that has none is seen through
 * the relay, as before. A no-op, so `lunora prepare` records the added optional key in the baseline.
 */
export const addPreviewPlaces = defineMigration({
    id: "add-preview-places-acp-sessions",
    table: "acpSessions",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A computer's stored tools (`devices.manifest`) gained the kind `simulator`, the simulator window of the desktop app. Only the union
 * widened, so every stored tool still fits. A no-op, so `lunora prepare` records the wider shape in the baseline.
 */
export const addSimulatorToolKind = defineMigration({
    id: "add-simulator-tool-kind",
    table: "devices",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A computer's report that a session never opened (`start_failed`) gained the code `project_untrusted`, in the stored event and on the session's
 * `startFailure`. Only the union widened, so every stored row still fits. A no-op, so `lunora prepare` records the wider shape in the baseline.
 */
export const widenStartFailureChunks = defineMigration({
    id: "widen-start-failure-persistent-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A stored `turn_end` event's shape gained an optional `stop`: why the agent stopped without a whole answer. The chunk never keeps it (the saved
 * reply does), and a row written before it has none. A no-op, so `lunora prepare` records the added optional key in the baseline.
 */
export const addStopToTurnEndChunks = defineMigration({
    id: "add-turn-end-stop-persistent-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A coding-agent session gained an optional `limitContinue`: the owner's wish that its chat continues when the usage limit resets
 * (`acp/usage-limit-continue.ts`). Nothing to fill: a row without it has no such wish. A no-op, so `lunora prepare` records the added
 * optional key in the baseline.
 */
export const addSessionLimitContinue = defineMigration({
    id: "add-acp-session-limit-continue",
    table: "acpSessions",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A user's stored sub-agent role (`vUserSubAgentRoleConfig`) gained an optional `instructionsByOthers`: its instructions were written from a
 * sign-in not the owner's own (`sub-agents/roles.ts#storedRoleConfig`). Nothing to fill: a role without it holds the owner's words. A no-op,
 * so `lunora prepare` records the added optional key in the baseline. A project keeps its mark in a column of its own
 * (`projects.subAgentRolesByOthers`): no `defineMigration` reaches that `.global()` table.
 */
export const addRoleInstructionsByOthersToUserSettings = defineMigration({
    id: "add-role-instructions-by-others-user-settings",
    table: "userSettings",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/** The same additive change for the role a run launched with (`vSubAgentRunRole`): an optional `instructionsByOthers`, nothing rewritten. */
export const addRoleInstructionsByOthersToSubAgentRuns = defineMigration({
    id: "add-role-instructions-by-others-sub-agent-runs",
    table: "subAgentRuns",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A pull request watch gained a wake reason (no check has started) and the optional keys that tell a check that failed again after a re-run, and a
 * head without checks (`source-control/pr-watch-logic.ts`). Only unions widened and optional keys were added, so every stored row still fits. A
 * no-op, so `lunora prepare` records the wider shape in the baseline.
 */
export const addPullRequestWatchRepeats = defineMigration({
    id: "add-pull-request-watch-repeats",
    table: "pullRequestThreads",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A computer's report that a session never opened (`start_failed`) gained codes for the model a chat was started for (`model_*`), in the stored event and on the
 * session's `startFailure`, and a session gained an optional `model` (`acp/lib/start-model.ts`). Every stored row still fits. No-ops, so `lunora prepare` records the wider
 * shapes in the baseline.
 */
export const addSessionStartModel = defineMigration({
    id: "add-acp-session-start-model",
    table: "acpSessions",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const widenStartFailureModelChunks = defineMigration({
    id: "widen-start-failure-model-persistent-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * Why the work of a chat was not carried to another computer gained the reason `target_model` (`acp/handoff.ts`). Every stored row still fits. A no-op, so
 * `lunora prepare` records the wider shape in the baseline.
 */
export const widenHandoffReasons = defineMigration({
    id: "widen-handoff-reasons-target-model",
    table: "acpHandoffWork",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/** A session gained an optional `retire` (`acp/lib/retire.ts`). Every stored row still fits. A no-op, so `lunora prepare` records the wider shape in the baseline. */
export const addSessionRetire = defineMigration({
    id: "add-acp-session-retire",
    table: "acpSessions",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The cost of a coding agent's session gained an optional `estimated`: the computer worked it out from list prices (`vAgentUsage`), on the session and in the
 * stored event. Every stored row still fits. No-ops, so `lunora prepare` records the wider shapes in the baseline.
 */
export const addEstimatedCost = defineMigration({
    id: "add-acp-session-estimated-cost",
    table: "acpSessions",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const widenEstimatedCostChunks = defineMigration({
    id: "widen-estimated-cost-persistent-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The stored start of a session (`session_open`) gained an optional `withoutProject` (`acp/validators.ts`). Every stored row still fits. A no-op, so `lunora prepare`
 * records the wider shape in the baseline.
 */
export const addSessionOpenWithoutProject = defineMigration({
    id: "add-session-open-without-project",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The stored end of a turn (`turn_end`) gained an optional `askingMode`, the name of the mode the person is to choose (`acp/validators.ts`). Every stored row still
 * fits. A no-op, so `lunora prepare` records the wider shape in the baseline.
 */
export const addTurnEndAskingMode = defineMigration({
    id: "add-turn-end-asking-mode",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * The stored end of a permission request (`permission_resolved`) gained an optional `byRule`, set where a rule of the person's on the computer answered instead of
 * them (`acp/validators.ts`). Every stored row still fits. A no-op, so `lunora prepare` records the wider shape in the baseline.
 */
export const addPermissionByRule = defineMigration({
    id: "add-permission-by-rule",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A chat on a paired computer names the agent and the computer of its newest session on its own row (`threads.hostDeviceId`), for the list. A chat
 * begun before that has them only on its session: this copies them from the newest one, as `sessionOfThread` reads it. A chat without a session (its
 * computer's sessions were erased) is left as it is, and its row says only that it runs on a computer.
 *
 * Idempotent: a chat that names a computer is skipped, so one written since is never put back.
 */
export const backfillThreadHost = defineMigration({
    id: "backfill-thread-host",
    table: "threads",
    // `undefined` leaves the row untouched (`MigrationTransform`).
    up: async (document, ctx) => {
        if (document.runner !== "host" || document.hostDeviceId !== undefined) {
            return undefined;
        }

        const session = await ctx.db.findFirst("acpSessions", { orderBy: [{ _creationTime: "desc" }], where: { threadId: document._id } });

        if (session === null) {
            return undefined;
        }

        return { ...document, hostAgentKey: session.agentKey, hostAgentLabel: session.agentLabel, hostDeviceId: session.deviceId };
    },
});

/**
 * A computer may count what Pi used too: `agentUsageDaily.agent` gained `pi`, and a computer's `agentUsage` the optional times single agents were taken off
 * (`agent-usage/ingest.ts`). Every stored row still fits. No-ops, so `lunora prepare` records the wider shapes in the baseline.
 */
export const widenUsageAgents = defineMigration({
    id: "widen-agent-usage-agents",
    table: "agentUsageDaily",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const addAgentsClearedUpTo = defineMigration({
    id: "add-device-agents-cleared-up-to",
    table: "devices",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A computer may count what OpenCode used too: `agentUsageDaily.agent` and the times a computer's `agentUsage` keeps of single agents gained `opencode`. Every
 * stored row still fits. No-ops, so `lunora prepare` records the wider shapes in the baseline.
 */
export const widenUsageAgentsOpenCode = defineMigration({
    id: "widen-agent-usage-agents-opencode",
    table: "agentUsageDaily",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const widenAgentsClearedUpToOpenCode = defineMigration({
    id: "widen-device-agents-cleared-up-to-opencode",
    table: "devices",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A task can be worked by a coding agent on the person's own computer: `tasks` and `taskRuns` gained the computer, two statuses and more reasons to skip a slot, a
 * computer reports which agents may start while nobody is there, and a turn says which kind of origin it has and until when it waits. Every stored row still fits.
 * No-ops, so `lunora prepare` records the wider shapes in the baseline.
 */
export const addTaskComputerAgent = defineMigration({
    id: "add-task-computer-agent",
    table: "tasks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const addTaskRunComputer = defineMigration({
    id: "add-task-run-computer",
    table: "taskRuns",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const addDeviceUnattended = defineMigration({
    id: "add-device-unattended",
    table: "devices",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const widenStreamOrigin = defineMigration({
    id: "widen-stream-origin-unattended",
    table: "persistentStreams",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const widenCallOrigin = defineMigration({
    id: "widen-device-call-origin-unattended",
    table: "deviceCalls",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/** The event that ends a turn says what a run nobody was there for left, in numbers (`run`). Every stored event still fits. A no-op, so `lunora prepare` records the wider shape. */
export const addTurnEndRunCounts = defineMigration({
    id: "add-turn-end-run-counts",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A webhook can start an agent on the person's own computer: a computer reports the switch for what brings text of others beside the first one, and a call and a turn can
 * have a webhook as their source. Every stored row still fits. No-ops, so `lunora prepare` records the wider shapes in the baseline.
 */
export const addDeviceOthersSwitch = defineMigration({
    id: "add-device-others-switch",
    table: "devices",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const widenStreamOriginWebhook = defineMigration({
    id: "widen-stream-origin-webhook",
    table: "persistentStreams",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

export const widenCallOriginWebhook = defineMigration({
    id: "widen-device-call-origin-webhook",
    table: "deviceCalls",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A stored host event's shape gained two optional keys: `exitOfTitle` on `tool_output` and `dropped` on `turn_end` (which the chunk never keeps). A row
 * written before them has neither, and that reads as not known (`acp/lib/reply-check.ts`): nothing is rewritten, so the migration only records the added
 * keys in the baseline.
 */
export const addCheckMarksToHostEventChunks = defineMigration({
    id: "add-check-marks-persistent-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/** A session gained the optional `changedAt`, `changedFiles` and `fileOverlaps` (`acp/lib/file-overlap.ts`). Every stored row still fits. A no-op, so `lunora prepare` records the wider shape in the baseline. */
export const addSessionFileOverlap = defineMigration({
    id: "add-acp-session-file-overlap",
    table: "acpSessions",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A file of a stored `turn_end` summary gained the optional `recorded` (the computer diffed it from its recorded states). A chunk written
 * before it has none, which reads as not recorded: nothing is rewritten, so the migration only records the added key in the baseline.
 */
export const addRecordedFileToHostEventChunks = defineMigration({
    id: "add-recorded-file-persistent-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A stored host event's shape gained one optional key: `durationMs` on `turn_end`, which the chunk never keeps. Nothing is rewritten, so the migration
 * only records the added key in the baseline.
 */
export const addTurnDurationToHostEventChunks = defineMigration({
    id: "add-turn-duration-persistent-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * A coding agent's reply stored what the agent's own helpers wrote, thought and ran under `providerMetadata.neore.subagentTranscripts`, which no screen showed
 * and which can hold commands from a person's computer. New replies do not carry it (`acp/lib/reply.ts`) and reads drop it; this removes it from the stored ones: that one key, and
 * nothing else of the row. It reads every message of a shard, whatever its chat (archived, trashed, a branch, a copy), and rewrites only a row that holds the
 * key, so no other chat's live query is woken. A rewrite fires the `messages` update triggers, which change nothing for a reply.
 *
 * `deploy.yml` runs it after the deploy that stops the writes. A run resumes from each shard's saved cursor, and a second run finds nothing. It cannot be
 * undone, so it has no `down`, and it names its key itself: a key added to what reads drop (`RETIRED_REPLY_KEYS`) must not be deleted by it.
 */
export const dropHelperTranscripts = defineMigration({
    batchSize: 32,
    id: "drop-helper-transcripts",
    table: "messages",
    up: (document) => {
        const providerMetadata = withoutNeoreKeys(document.providerMetadata, ["subagentTranscripts"]);

        // `undefined` leaves the row untouched: skipped, not rewritten (`MigrationTransform`).
        return providerMetadata === document.providerMetadata ? undefined : { ...document, providerMetadata };
    },
});

/** The same additive change for the agent's own helpers: an optional `durationMs` on the stored `child_end` event and `helperEvents` on `turn_end`. Nothing is rewritten. */
export const addHelperDurationToHostEventChunks = defineMigration({
    id: "add-helper-duration-persistent-chunks",
    table: "persistentChunks",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/** A checkpoint gained the optional `undoneBlocks`. A row from before has none, so nothing is rewritten: the migration only records the new shape. */
export const addUndoneBlocksToCheckpoints = defineMigration({
    id: "add-undone-blocks-acp-checkpoints",
    table: "acpCheckpoints",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/** A stored restore phrase gained `block_unavailable` on `lastRestore`. Every stored row still fits: nothing is rewritten. */
export const addBlockPhraseToCheckpoints = defineMigration({
    id: "add-block-phrase-acp-checkpoints",
    table: "acpCheckpoints",
    up: () => undefined,
});

/** A computer gained the optional `blockUndo`, from its signed manifest. A row from before has none: the migration only records the new shape. */
export const addDeviceBlockUndo = defineMigration({
    id: "add-device-block-undo",
    table: "devices",
    // `undefined` leaves every row untouched (`MigrationTransform`).
    up: () => undefined,
});

/**
 * `payment_customers.by_reference` became unique on `(provider, referenceId)`, so a reference has at most one customer for each provider (`@lunora/payment`
 * alpha.293 to 295). A shard builds the index only while no two rows share that pair; with a pair shared it keeps the old index, refuses requests and
 * says why in its log.
 *
 * Which of two customers of one reference is the real one cannot be read from the rows (each belongs to a customer at the provider), and a transform can
 * only rewrite its own row, so this migration does not pick one: it stops the run when it meets a row whose pair is shared, and rewrites nothing, so
 * no customer is lost or given to another reference. Keep the row that matches the provider's customer for the account, remove the others, and run it again.
 */
export const requireOnePaymentCustomerPerReference = defineMigration({
    id: "one-payment-customer-per-reference",
    table: "payment_customers",
    up: async (document, ctx) => {
        const rows = await ctx.db.count("payment_customers", { provider: document.provider, referenceId: document.referenceId });

        if (rows > 1) {
            throw new Error(
                `payment_customers holds ${String(rows)} rows for one (provider, referenceId); keep one and remove the others, then run the migration again`,
            );
        }

        // `undefined` leaves the row untouched: skipped, not rewritten (`MigrationTransform`).
        return undefined;
    },
});
