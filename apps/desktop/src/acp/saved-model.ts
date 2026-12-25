/**
 * What Neore's own agent says about the model of a saved session it loads (`session/load`):
 *
 * - the load answers with `_meta["neore/modelChanged"]` `{ from, to }` when the model the session was saved with is not offered any
 *   more and the first model of the same provider took its place (the answer's own options already show `to`);
 * - the load is refused (`data.reason: "model_unavailable"`) when no model of that provider is offered, because the conversation is
 *   never sent to a provider the person did not pick for it. The agent has written nothing to the saved session then.
 *
 * Both are read here into the app's own words: the agent's text is never shown, and every name it sends is bounded and scrubbed.
 */
import { isRecord } from "./child-updates";
import { RpcError } from "./rpc-error";

const MODEL_CHANGED_META = "neore/modelChanged";

const MODEL_UNAVAILABLE = "model_unavailable";
const MAX_MODEL_CHARS = 200;
/** A provider's name as the agent makes it (`anthropic`, `openai`, `gateway`): letters, digits, `_` and `-`. */
const PROVIDER_NAME = /^[\w-]{1,40}$/u;

/**
 * The agent refused to load a saved session because no model of the provider it used is offered now. The words are the app's: the saved
 * session is kept, and opening it again works once that provider is set up. It is never answered by opening a new session, which would
 * hand the conversation to whichever model comes first.
 */
export class ModelUnavailableError extends Error {}

/** The refusal the agent's error is, in the app's words; `undefined` for any other error. */
export const modelUnavailableOf = (error: unknown): ModelUnavailableError | undefined => {
    if (!(error instanceof RpcError) || !isRecord(error.data) || error.data.reason !== MODEL_UNAVAILABLE) {
        return undefined;
    }

    const { provider } = error.data;

    if (typeof provider === "string" && PROVIDER_NAME.test(provider)) {
        return new ModelUnavailableError(
            `This saved session used ${provider}, and no ${provider} model is offered now, so it was not resumed on another provider. Set ${provider} up again, then open it.`,
        );
    }

    return new ModelUnavailableError("This saved session's model is not offered any more and names no provider to resume on, so it was not resumed on another provider.");
};

/**
 * The line to show the person for a load answer that changed the session's model, or `undefined` when it changed nothing (or sent a
 * malformed note, which is dropped rather than half shown).
 */
export const modelChangeNotice = (answer: unknown, scrub: (text: string) => string): string | undefined => {
    // eslint-disable-next-line no-underscore-dangle -- `_meta` is the protocol's own extension field
    const meta = isRecord(answer) && isRecord(answer._meta) ? answer._meta[MODEL_CHANGED_META] : undefined;

    if (!isRecord(meta)) {
        return undefined;
    }

    const { from, to } = meta;

    if (typeof from !== "string" || typeof to !== "string" || from === "" || to === "" || from.length > MAX_MODEL_CHARS || to.length > MAX_MODEL_CHARS) {
        return undefined;
    }

    return `${scrub(from)} is no longer offered; this session now uses ${scrub(to)}.`;
};
