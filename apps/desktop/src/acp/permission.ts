/**
 * Who answers an agent's `session/request_permission`.
 *
 * The answer is always one of the agent's own option ids or `cancelled`: the host never invents an id. Nothing
 * here can answer with an "always" option, or with one that ends the agent's permission checks (`answerableOptions`); the real gate
 * (the Rust core) refuses those from any source.
 */
import { answerableOptions, isPlanLike } from "@neore/ai/utils/permission-options";

export interface PermissionRequest {
    agentLabel: string;
    /** The session's folder, as the user approved it. */
    folder: string;
    /** Allowed in this computer's window alone, a `terminal` too: the session was handed a conversation, since its own could not be loaded. */
    isHandedOver?: boolean;
    /** Answered one at a time: never in a batch, and never allowed from another device unless it is a `terminal`. */
    localOnly?: boolean;
    /** The request as the agent sent it: `sessionId`, `toolCall`, `options`. */
    params: Record<string, unknown>;
    /** The id the backend knows this request by (`permission_request` in the turn post); a remote answer names it. */
    requestId?: string;
    /** Replaces the user's variable values in what the window shows: an agent can put its environment in a command. */
    scrub: (text: string) => string;
    /** Our session id, not the agent's. */
    sessionId: string;
    /** A command to run in a terminal (`terminal/create`): another device may allow it once, with its command and folder shown. */
    terminal?: boolean;
}

export type PermissionOutcome = { optionId: string; outcome: "selected" } | { outcome: "cancelled" };

/** What the core says of a request: also that nobody answered in time, which is a cancel to the agent. */
export type GateOutcome = PermissionOutcome | { outcome: "expired" };

export interface PermissionGate {
    ask: (request: PermissionRequest) => Promise<GateOutcome>;
    /** Answers one request as cancelled, by our id for it: the agent withdrew it, so nobody can allow it any more. `false` when it is gone. */
    cancelRequest: (sessionId: string, requestId: string) => boolean;
    /** Answers every request still waiting for this session as cancelled. */
    cancelSession: (sessionId: string) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The agent's offered options, in the order it listed them. One without an id or a kind makes the list unreadable, and then none is offered: its id may be another's. */
export const offeredOptions = (params: Record<string, unknown>): { kind: string; name: string; optionId: string }[] => {
    if (!Array.isArray(params.options)) {
        return [];
    }

    const options = params.options.flatMap((option: unknown) => {
        if (!isRecord(option) || typeof option.optionId !== "string" || typeof option.kind !== "string") {
            return [];
        }

        return [{ kind: option.kind, name: typeof option.name === "string" ? option.name : option.optionId, optionId: option.optionId }];
    });

    return options.length === params.options.length ? options : [];
};

/** What the core needs to show a request and to answer it. */
interface DescribedRequest {
    agentLabel: string;
    command?: string;
    details: string;
    detailsComplete: boolean;
    folder: string;
    localOnly: boolean;
    options: { kind: string; name: string; optionId: string }[];
    /** The plan the agent proposes, when it asks to leave its plan mode. */
    plan?: string;
    requestId: string;
    sessionId: string;
    target?: string;
    terminal: boolean;
    tool: string;
    toolKind: string;
}

/** The longest details sent to the core; it cuts them further, and anything cut is not "complete". */
const MAX_DETAILS_SENT = 64 * 1024;

/** Stands in the details for the plan, which every surface shows on its own and whole. */
const PLAN_IN_DETAILS = "(the proposed plan)";

const stringOf = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;

const readableOf = (value: unknown): string | undefined => typeof value === "string" && value.trim() !== "" ? value : undefined;

const commandOf = (rawInput: unknown): string | undefined => {
    if (!isRecord(rawInput)) {
        return undefined;
    }

    const command = rawInput.command ?? rawInput.cmd;

    if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
        return command.join(" ");
    }

    return stringOf(command);
};

const targetOf = (toolCall: Record<string, unknown>): string | undefined => {
    const [first] = Array.isArray(toolCall.locations) ? toolCall.locations : [];

    if (isRecord(first) && typeof first.path === "string") {
        return typeof first.line === "number" ? `${first.path}:${String(first.line)}` : first.path;
    }

    const { rawInput } = toolCall;

    return isRecord(rawInput) ? stringOf(rawInput.file_path) ?? stringOf(rawInput.filePath) ?? stringOf(rawInput.path) ?? stringOf(rawInput.url) : undefined;
};

/**
 * The plan of a request to leave plan mode (ACP's `switch_mode`): the agent's own `plan` input, else the text it sent as the call's content.
 * No other request has one, whatever its input is called.
 */
const planOf = ({ content, kind, rawInput }: Record<string, unknown>): string | undefined => {
    if (kind !== "switch_mode") {
        return undefined;
    }

    const plan = isRecord(rawInput) ? readableOf(rawInput.plan) : undefined;

    if (plan !== undefined || !Array.isArray(content)) {
        return plan;
    }

    const texts = content.flatMap((part: unknown) =>
        (isRecord(part) && part.type === "content" && isRecord(part.content) && part.content.type === "text" ? stringOf(part.content.text) ?? [] : []));

    return readableOf(texts.join("\n\n"));
};

/**
 * The details without the plan's own text, which is shown apart: an agent sends it twice (as input and as content), and a plan of a few
 * pages would otherwise make the details too long to be shown whole. Only an exact copy is taken out, so nothing else is hidden.
 */
const withoutPlan = (details: { content: unknown; rawInput: unknown }, plan: string | undefined): { content: unknown; rawInput: unknown } => {
    if (plan === undefined) {
        return details;
    }

    const { content, rawInput } = details;
    const texts = Array.isArray(content) ? content : [];
    const isPlanText = (part: unknown): boolean =>
        isRecord(part) && part.type === "content" && isRecord(part.content) && part.content.type === "text" && typeof part.content.text === "string";
    const joined = texts.filter((part) => isPlanText(part)).map((part: { content: { text: string } }) => part.content.text).filter((text) => text !== "").join("\n\n");

    return {
        content:
            joined === plan
                ? texts.map((part) => isPlanText(part) ? { ...part, content: { ...part.content, text: PLAN_IN_DETAILS } } : part)
                : content,
        rawInput: isRecord(rawInput) && rawInput.plan === plan ? { ...rawInput, plan: PLAN_IN_DETAILS } : rawInput,
    };
};

/**
 * What the user is shown for a request: the tool, its target and command, and every detail the agent sent.
 * A request that carried nothing beyond a title has no details to read, and is never approved in a batch.
 */
export const describePermission = (request: PermissionRequest): DescribedRequest => {
    const toolCall = isRecord(request.params.toolCall) ? request.params.toolCall : {};
    const { content, rawInput } = toolCall;
    const hasContent = Array.isArray(content) && content.length > 0;
    const plan = planOf(toolCall);
    const full = JSON.stringify(
        { kind: toolCall.kind, locations: toolCall.locations, title: toolCall.title, ...withoutPlan({ content, rawInput }, plan) },
        undefined,
        2,
    );
    const shown = (text: string | undefined): string | undefined => text === undefined ? undefined : request.scrub(text);
    // Where a terminal's command runs, when it is not the session's folder.
    const cwd = isRecord(rawInput) ? stringOf(rawInput.cwd) : undefined;

    return {
        agentLabel: request.agentLabel,
        command: shown(commandOf(rawInput)),
        // Masked before it is cut, so a value straddling the cut cannot leave its first half readable.
        details: request.scrub(full).slice(0, MAX_DETAILS_SENT),
        detailsComplete: (rawInput !== undefined || hasContent) && full.length <= MAX_DETAILS_SENT,
        folder: request.folder,
        localOnly: request.localOnly === true || request.isHandedOver === true,
        // Ids are the agent's to match and stay as sent; only the names the user reads are scrubbed. All of them: the core judges what the agent
        // sent, and could not see an id that is used twice in a list already cut down here.
        options: offeredOptions(request.params).map((option) => { return { ...option, name: request.scrub(option.name) }; }),
        plan: shown(plan),
        requestId: request.requestId ?? "",
        sessionId: request.sessionId,
        target: shown(request.terminal === true ? cwd : targetOf(toolCall)),
        // To the core: another device may allow it. The words above stay a terminal's.
        terminal: request.terminal === true && request.isHandedOver !== true,
        tool: request.scrub(stringOf(toolCall.title) ?? "A tool call"),
        toolKind: stringOf(toolCall.kind) ?? "other",
    };
};

/** The options a request may be answered with: none that ends the agent's permission checks, and the allow that reaches least first. */
export const answerableTo = ({ command, options, plan, toolKind }: DescribedRequest): DescribedRequest["options"] =>
    answerableOptions(options, isPlanLike({ command, kind: toolKind, plan }));

/**
 * The options another device is offered: never an "always" one, and no allow for a local-only request, except a terminal's
 * allow once. The core refuses the same from a remote answer.
 */
export const remoteOptions = (described: DescribedRequest): DescribedRequest["options"] =>
    answerableTo(described).filter(
        (option) =>
            !option.kind.includes("always") && (!described.localOnly || !option.kind.startsWith("allow") || (described.terminal && option.kind === "allow_once")),
    );

/** The core, as far as the gate needs it. */
interface PermissionCore {
    acpPermissionAsk: (request: string) => Promise<string>;
    acpPermissionCancel: (sessionId: string, requestId: string) => boolean;
    acpPermissionCancelSession: (sessionId: string) => void;
}

/**
 * Asks the person in the device window, through the core. The core decides what an answer may be (an option the
 * agent offered, once, never "always"); this only carries it, and cancels on anything unexpected.
 */
export const coreGate = (core: PermissionCore): PermissionGate => {
    return {
        ask: async (request) => {
            try {
                const described = describePermission(request);
                const outcome: unknown = JSON.parse(await core.acpPermissionAsk(JSON.stringify(described)));

                if (isRecord(outcome) && outcome.outcome === "selected" && answerableTo(described).some((option) => option.optionId === outcome.optionId)) {
                    return { optionId: outcome.optionId as string, outcome: "selected" };
                }

                if (isRecord(outcome) && outcome.outcome === "expired") {
                    return { outcome: "expired" };
                }
            } catch {
                // Falls through: an agent is never left waiting on a request nobody can answer.
            }

            return { outcome: "cancelled" };
        },
        cancelRequest: (sessionId, requestId) => core.acpPermissionCancel(sessionId, requestId),
        cancelSession: (sessionId) => core.acpPermissionCancelSession(sessionId),
    };
};

/** Declines every request with the agent's own reject-once option (or cancels when it offers none). */
export const declineGate: PermissionGate = {
    ask: async (request) => {
        const reject = offeredOptions(request.params).find((option) => option.kind === "reject_once");

        return reject === undefined ? { outcome: "cancelled" } : { optionId: reject.optionId, outcome: "selected" };
    },
    cancelRequest: () => false,
    cancelSession: () => {},
};
