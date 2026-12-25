/**
 * The grant of a connector, or of an MCP server the person added, that goes bad AFTER a run started: the run waits for the person to sign in again instead of the tool
 * failing with a hint the model can only relay.
 *
 * A call to such a tool that would run unasked asks instead while the grant says the person must sign in again
 * (`oauth.needsSignIn`, a row read). The request is recorded as a sign-in request (`connectorSignIn` or `serverSignIn` on the
 * approval row), which can be approved only once that connector or server is signed in (`respondToToolApproval`). A tool that asks anyway keeps its plain
 * approval: a sign-in answer must never stand in for an approval the person owes. A grant already unusable at run start has no
 * tools in the run, so nothing can pause for it; that case is the card above the composer.
 *
 * Interactive runs only (`withConnectorSignInPause` is applied by `buildAgentTools` to a person's own chat run): a run nobody
 * watches never pauses for a sign-in.
 */
import type { ToolSet } from "ai";

import { GrantSignedOutError } from "./mcp-auth-retry";

type Tool = ToolSet[string];

/**
 * What a call is told when its connector was refused mid-run and the next call to the tool would ask the person to sign in: fixed
 * text, nothing from the provider. Thrown only while that is so (`withConnectorSignInPause`), and worded as what the next call
 * does, since a reply that ends first never makes it.
 */
export const CONNECTOR_SIGN_IN_ASKED =
    "The call was not run: the sign-in for this tool's server was refused. Calling the tool again asks the person to sign in again and waits for their answer. If you do not call it again, tell the person to sign in to it again in Settings.";

/** What a call is told when the person chose to go on without the connector: fixed text, never the provider's. */
export const CONNECTOR_SIGN_IN_DECLINED =
    "The call was not run: the person chose to continue without this tool's server. Do not call its tools again in this reply; carry on without it.";

/** The `error.data.code` of an approval refused because its connector or server is still signed out. */
export const CONNECTOR_STILL_SIGNED_OUT = "CONNECTOR_STILL_SIGNED_OUT";

/** What a paused call waits for: a catalogue connector, by its slug, or one of the person's own servers, by the name it is saved under. */
export type SignInTarget = { name: string; source: "server" } | { slug: string; source: "connector" };

/** Tool call id → what must be signed in to, for each call this run paused as a sign-in request. */
export type ConnectorSignInCalls = Record<string, SignInTarget>;

/** What an approval row says it waits for, or `undefined` for every other request. */
export const signInTargetOf = (row: {
    connectorSignIn?: { slug: string; source: "connector" } | null;
    serverSignIn?: { name: string } | null;
}): SignInTarget | undefined => {
    if (row.connectorSignIn) {
        return row.connectorSignIn;
    }

    return row.serverSignIn ? { name: row.serverSignIn.name, source: "server" } : undefined;
};

interface ConnectorOf {
    needsSignIn: () => Promise<boolean>;
    target: SignInTarget;
}

/** `tools` with the sign-in pause on every tool of a connector or a signed-in own server that would run unasked. Tools that ask, and every other tool, are untouched. */
export const withConnectorSignInPause = (
    tools: ToolSet,
    run: {
        /** Filled as calls pause: the run records them with their approval ids when it ends (`finishRun`). */
        calls: ConnectorSignInCalls;
        /** The connector or own server a runtime tool name belongs to, with its grant's hooks; `undefined` for every other tool. */
        connectorOf: (runtimeName: string) => ConnectorOf | undefined;
        /** Whether the rollout flag is on for this person; asked once per run, before any grant is read, so a person with it off costs no read. */
        enabled: () => Promise<boolean>;
        /** Runtime names whose permission is `ask`: their approval is theirs, never a sign-in. */
        requiresApproval: ReadonlySet<string>;
    },
): ToolSet => {
    let flag: Promise<boolean> | undefined;
    const enabled = async (): Promise<boolean> => {
        flag ??= run.enabled().catch(() => false);

        return await flag;
    };

    const result: ToolSet = {};

    for (const [name, tool] of Object.entries(tools)) {
        const connector = run.connectorOf(name);

        if (!connector || run.requiresApproval.has(name) || tool.needsApproval === true) {
            result[name] = tool;
            continue;
        }

        const { needsSignIn, target } = connector;
        const own = tool.needsApproval;
        // A failed read never holds a run: it counts as signed in.
        const signedOut = async (): Promise<boolean> => {
            try {
                return (await enabled()) && (await needsSignIn());
            } catch {
                return false;
            }
        };

        const needsApproval = async function needsApprovalOrSignIn(this: unknown, input: unknown, options: { toolCallId: string }): Promise<boolean> {
            const asksAnyway =
                typeof own === "function" ? await (own as (this: unknown, input: unknown, options: unknown) => unknown).call(this, input, options) : false;

            if (asksAnyway === true) {
                return true;
            }

            if (!(await signedOut())) {
                return false;
            }

            run.calls[options.toolCallId] = target;

            return true;
        };

        const { execute } = tool;

        result[name] = {
            ...tool,
            needsApproval,
            ...(execute && {
                execute: async (input: unknown, options: unknown) => {
                    try {
                        return await (execute as (input: unknown, options: unknown) => Promise<unknown>)(input, options);
                    } catch (error) {
                        // The refusal the auth retry ended on: the model is told the next call asks only while this connector reads as
                        // signed out, so that is true.
                        if (error instanceof GrantSignedOutError && (await signedOut())) {
                            throw new Error(CONNECTOR_SIGN_IN_ASKED, { cause: error });
                        }

                        throw error;
                    }
                },
            }),
        } as Tool;
    }

    return result;
};
