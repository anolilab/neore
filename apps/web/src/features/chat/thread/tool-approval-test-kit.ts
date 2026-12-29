/**
 * What the tests of the tool approval card stand on: the modules the card reads from, with answers a test can change. A test file
 * mocks each module itself with the one kept here, since `vi.mock` acts only on the file it is in.
 */
import type { ToolPart } from "@neore/chat-ui/types";
import { vi } from "vitest";

/** What `useQuery` answers, by query. */
export const queries: { [key: string]: unknown } = {
    permissions: {
        builtIn: [
            { defaultMode: "auto", key: "builtin:webSearch", name: "webSearch" },
            { defaultMode: "ask", key: "builtin:imageGeneration", name: "imageGeneration" },
        ],
        overrides: {},
    },
    tools: [
        { description: "Search the web for information", name: "webSearch" },
        { description: "Generate images from text prompts", name: "imageGeneration" },
    ],
};

export const refetch = vi.fn();

export const viewer = { id: "owner" };

export const part = (type: string, input: unknown = {}): ToolPart =>
    ({ approval: { id: "approval-1" }, input, state: "approval-requested", type }) as unknown as ToolPart;

export const lingui = {
    Plural: ({ other, value }: { other: string; value: number }) => `${String(value)}${other.slice(1)}`,
    useLingui: () => {
        return {
            i18n: { locale: "en" },
            t: (strings: TemplateStringsArray | string, ...values: unknown[]) => {
                if (typeof strings === "string") {
                    return strings;
                }

                return strings.map((chunk, index) => `${chunk}${String(values[index] ?? "")}`).join("");
            },
        };
    },
};

export const reactQuery = {
    skipToken: Symbol("skip"),
    useMutation: () => {
        return { isPending: false, mutate: vi.fn() };
    },
    useQuery: ({ queryKey }: { queryKey?: string }) => {
        const data = queryKey === undefined ? undefined : queries[queryKey];

        return { data, isError: queryKey !== undefined && data === undefined, refetch };
    },
};

export const authUi = {
    useAuth: () => {
        return {
            hooks: {
                useSession: () => {
                    return { data: { user: { id: "owner" } } };
                },
            },
        };
    },
};

export const authSession = {
    useAuthSession: () => {
        return { data: { user: viewer } };
    },
};

export const chatContext = {
    useChatThread: () => {
        return { thread: { userId: "owner" }, threadId: "thread-1" };
    },
};

export const crpc = {
    useCRPC: () => {
        const query = (queryKey: string) => {
            return {
                queryOptions: (args: unknown) => (typeof args === "symbol" ? {} : { queryKey }),
            };
        };

        return {
            skills: { functions: { getAvailableSkillTools: query("tools") } },
            sub_agents: { delegation_model: { getDelegationModel: query("delegationModel") } },
            chat: {
                sidebar_agent: { describeArrangement: query("arrangement") },
                connector_sign_in_request: { getConnectorSignInRequest: query("signInRequest") },
                tool_permissions: {
                    getToolPermissionSettings: query("permissions"),
                    respondToToolApproval: {
                        mutationOptions: () => {
                            return {};
                        },
                    },
                },
            },
        };
    },
};

export const relayFlags = {
    useRelayFlag: () => {
        // The sign-in card is on when a test gave its request.
        return { isChecking: false, isOn: queries["signInRequest"] !== undefined };
    },
};
