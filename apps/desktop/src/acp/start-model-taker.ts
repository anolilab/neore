/**
 * Puts a session on the model its chat was started for. The agent opens it on a model of its own, and only then can another be set: a start that names one takes
 * it before the session is said to be open, so no prompt, from the web or typed here, leaves on another model.
 *
 * Only the agent's own word counts here: a list it sent, never what was asked of it. The lists are read whole, not as they are cut for the backend
 * (`agent-options.ts`), so a model past the cut is still one the agent offers.
 */
import { configOptionsOf } from "./agent-options";
import { isRecord } from "./child-updates";
import type { AgentOption } from "./host-events";
import { RpcError } from "./rpc-error";
import type { StartModel } from "./start-model";
import { StartModelError } from "./start-model";

/** How long an agent whose opening answer lists no options has to send them in an update. */
const LIST_WAIT_MS = 3000;
/** How long an agent has to say that it is on the model, once it has answered. */
const CONFIRM_WAIT_MS = 3000;
/** Sessions whose lists are kept while one opens: a failed load's, and the one that opened instead. */
const MAX_SESSIONS = 4;

/** What one list of the agent's says of the model. */
interface Word {
    current: unknown;
    isOffered: boolean;
    /** The list holds the option, but not filed as a model: it can be a permission mode. */
    isOtherKind: boolean;
    /** The list as it is reported. */
    options: AgentOption[];
}

const listsValue = (entries: unknown[], valueId: string): boolean =>
    entries.some((entry) => isRecord(entry) && (Array.isArray(entry.options) ? listsValue(entry.options as unknown[], valueId) : entry.value === valueId));

interface Heard {
    /** The answer that opened the session, when it held a list. */
    answer?: Word;
    /** The legacy mode state names the option too. */
    isMode: boolean;
    /** The newest list the agent sent by itself. */
    update?: Word;
}

export class StartModelTaker {
    private readonly gone: Promise<unknown>;

    private readonly heard = new Map<string, Heard>();

    private readonly model: StartModel;

    private onHeard: (() => void) | undefined;

    private readonly scrub: (text: string) => string;

    public constructor(model: StartModel, { gone, scrub }: { gone: Promise<unknown>; scrub: (text: string) => string }) {
        this.gone = gone;
        this.model = model;
        this.scrub = scrub;
    }

    /** What the agent sent about its options while its session opens: the `answer` that opened it, or an `update` of its own. */
    public hear(sessionId: string, kind: "answer" | "update", message: Record<string, unknown>): void {
        const heard = this.of(sessionId);
        const word = this.wordOf(message);
        const modes = isRecord(message.modes) ? message.modes.availableModes : undefined;

        heard.isMode ||= Array.isArray(modes) && modes.some((mode) => isRecord(mode) && mode.id === this.model.optionId);

        if (word !== undefined) {
            heard[kind] = word;
            this.onHeard?.();
        }
    }

    /**
     * Puts the session on the model with `ask`, or throws why it is not on it. Answers the list that says so, or undefined when the session opened on it.
     * An agent that ends meanwhile ends the waits; the caller tells that apart.
     */
    public async take(sessionId: string, ask: (model: StartModel) => Promise<unknown>): Promise<AgentOption[] | undefined> {
        const heard = this.of(sessionId);
        const { valueId } = this.model;
        const words = (): Word[] => [heard.answer, heard.update].filter((word) => word !== undefined);

        await this.until(() => words().length > 0, LIST_WAIT_MS);

        const listed = words();

        if (listed.length === 0) {
            throw new StartModelError("unlisted");
        }

        if (heard.isMode || listed.some(({ isOtherKind }) => isOtherKind) || listed.every(({ isOffered }) => !isOffered)) {
            throw new StartModelError("gone");
        }

        // An update can be a part of the history a loaded session replays, so it alone does not say what is true now.
        if (heard.answer !== undefined && listed.every(({ current }) => current === valueId)) {
            return undefined;
        }

        const before = listed.at(-1)?.current;

        heard.update = undefined;

        const answer = this.wordOf(await this.answerOf(ask));
        // A list the agent sent while it was asked stands over its answer, unless it only repeats another model that was true before.
        const newest = (): Word | undefined => {
            const { update } = heard;

            return update !== undefined && (update.current === valueId || update.current !== before) ? update : answer;
        };

        await this.until(() => newest()?.current === valueId, CONFIRM_WAIT_MS);

        const last = newest();

        if (last?.current === valueId) {
            return last.options;
        }

        throw new StartModelError((last ?? heard.update) === undefined ? "unconfirmed" : "refused");
    }

    private async answerOf(ask: (model: StartModel) => Promise<unknown>): Promise<unknown> {
        try {
            return await ask(this.model);
        } catch (error) {
            if (error instanceof RpcError) {
                throw new StartModelError("refused");
            }

            // The connection's end is no answer of the agent's: the start says how the agent ended.
            throw (error as Error).message === "the agent did not answer" ? new StartModelError("unanswered") : error;
        }
    }

    private of(sessionId: string): Heard {
        const known = this.heard.get(sessionId) ?? { isMode: false };
        const [oldest] = this.heard.keys();

        if (oldest !== undefined && this.heard.size >= MAX_SESSIONS && !this.heard.has(sessionId)) {
            this.heard.delete(oldest);
        }

        this.heard.set(sessionId, known);

        return known;
    }

    private wordOf(message: unknown): Word | undefined {
        const sent = isRecord(message) ? message.configOptions : undefined;
        const options = configOptionsOf(sent, this.scrub);

        // No list, or one nothing can be read from, says nothing.
        if (options === undefined) {
            return undefined;
        }

        // The first entry that is a choice, as the reported list takes it.
        const option = (sent as unknown[]).find(
            (entry): entry is Record<string, unknown> & { options: unknown[] } =>
                isRecord(entry) && entry.id === this.model.optionId && (entry.type === undefined || entry.type === "select") && Array.isArray(entry.options),
        );

        return {
            current: option?.currentValue,
            isOffered: option !== undefined && listsValue(option.options, this.model.valueId),
            isOtherKind: option !== undefined && (typeof option.category !== "string" || option.category.toLowerCase() !== "model"),
            options,
        };
    }

    /** Waits until `isMet`, at most `ms`, and no longer than the agent lives. */
    private async until(isMet: () => boolean, ms: number): Promise<void> {
        if (isMet()) {
            return;
        }

        let timer: ReturnType<typeof setTimeout> | undefined;

        await Promise.race([
            this.gone,
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, ms);
                this.onHeard = () => {
                    if (isMet()) {
                        resolve();
                    }
                };
            }),
        ]);
        clearTimeout(timer);
        this.onHeard = undefined;
    }
}
