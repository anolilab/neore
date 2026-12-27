import type { DraftFrom } from "@neore/backend/not-typed-text";
import type { HostSendResult } from "@neore/client-runtime";
import { postHostMessage } from "@neore/client-runtime";

import type { createSendSessions } from "../send-sessions";

/** What one add into the turn posts: the steer's request, and where the draft came from when the person did not type it (the server refuses such words). */
export interface AddPostInput {
    draftFrom?: DraftFrom;
    requestId: string;
    steer: true;
    text: string;
    threadId: string;
}

/** The sign-in's token, or nothing when there is none or it cannot be read. */
const readToken = async (token: () => Promise<string | null>): Promise<string | undefined> => {
    try {
        return await token() ?? undefined;
    } catch {
        return undefined;
    }
};

const UNREACHABLE: HostSendResult = { error: "unreachable", ok: false };

/**
 * One add into the running turn, as a send of the signed-in session (`send-sessions.ts`): a sign-out stops the request, and what comes back after it is dropped, so
 * an add can never reach the backend with the departed account's sign-in or leave its words in the next account's store. The token is read without being given to
 * the app's shared client, which a sign-out has just emptied.
 */
export const postAddToTurn = async ({
    backendUrl,
    fetch: fetchFrom,
    forget,
    input,
    sessions,
    token,
}: {
    backendUrl: string;
    fetch: (url: string, init: RequestInit) => Promise<Response>;
    /** Empties what the add left behind for an account that has signed out. */
    forget: () => void;
    input: AddPostInput;
    sessions: ReturnType<typeof createSendSessions>;
    /** A fresh access token, or `null` when there is no sign-in to send with. */
    token: () => Promise<string | null>;
}): Promise<HostSendResult> => {
    const controller = new AbortController();
    const session = sessions.begin(controller);
    const send = async (): Promise<HostSendResult> => {
        if (controller.signal.aborted) {
            return UNREACHABLE;
        }

        // A sign-in that cannot be read is no sign-in: nothing is posted, and the person is told, not left with a call that never goes out.
        const jwt = await readToken(token);

        if (jwt === undefined) {
            return { error: "not_authenticated", ok: false };
        }

        // The sign-out may have come while the token was read: nothing goes out for the account that left.
        if (session.isSignedOut() || controller.signal.aborted) {
            return UNREACHABLE;
        }

        return await postHostMessage(input, {
            backendUrl,
            // The request's own deadline stays; a sign-out ends it as well.
            fetch: async (url, init) => {
                const inner = new AbortController();
                const stop = () => inner.abort();

                controller.signal.addEventListener("abort", stop, { once: true });
                init.signal?.addEventListener("abort", stop, { once: true });

                return await fetchFrom(url, { ...init, signal: inner.signal });
            },
            token: async () => jwt,
        });
    };

    let result: HostSendResult;

    try {
        result = await send();
    } catch {
        result = UNREACHABLE;
    } finally {
        session.end();
    }

    if (session.isSignedOut()) {
        forget();

        return UNREACHABLE;
    }

    return result;
};
