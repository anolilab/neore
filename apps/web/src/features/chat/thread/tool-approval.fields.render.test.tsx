// @vitest-environment jsdom

import type { ToolPart } from "@neore/chat-ui/types";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ToolApproval from "./tool-approval";

// What `useQuery` answers, by query.
const { queries, refetch } = vi.hoisted(() => {
    const answers: { [key: string]: unknown } = {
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

    return { queries: answers, refetch: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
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
});
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useMutation: () => {
            return { isPending: false, mutate: vi.fn() };
        },
        useQuery: ({ queryKey }: { queryKey?: string }) => {
            const data = queryKey === undefined ? undefined : queries[queryKey];

            return { data, isError: queryKey !== undefined && data === undefined, refetch };
        },
    };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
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
});
const { viewer } = vi.hoisted(() => {
    return { viewer: { id: "owner" } };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: viewer } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { timezone: "Europe/Berlin" }, error: null, isError: false, isSuccess: true, refetch: vi.fn() };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { thread: { userId: "owner" }, threadId: "thread-1" };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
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
});
vi.mock("@/hooks/use-relay-flags", () => {
    return {
        useRelayFlag: () => {
            // The sign-in card is on when a test gave its request.
            return { isChecking: false, isOn: queries["signInRequest"] !== undefined };
        },
    };
});
vi.mock("./use-connector-sign-in", () => {
    return {
        useConnectorSignIn: () => {
            return { dialog: null, signIn: vi.fn(), startingKey: undefined };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});

const RLO = "\u{202E}";
const CONTINUE = /^Continue(?! without)/u;

const part = (type: string, input: unknown = {}): ToolPart =>
    ({ approval: { id: "approval-1" }, input, state: "approval-requested", type }) as unknown as ToolPart;

const SHA = "a".repeat(40);

/** One valid call of each tool whose card draws something the agent wrote, with a string in every field it can fill. */
const CALLS: [string, () => unknown][] = [
    [
        "tool-createAgent",
        () => {
            return {
                additionalTools: ["webSearch"],
                category: "Review",
                description: "Reviews diffs",
                instructions: "Review the diff I paste.",
                name: "Code reviewer",
                slug: "code-reviewer",
                tags: ["code", "review"],
            };
        },
    ],
    [
        "tool-scheduleFollowUp",
        () => {
            return { instructions: "Check the build.", kind: "reminder", title: "Check the build", when: new Date(Date.now() + 3 * 3_600_000).toISOString() };
        },
    ],
    [
        "tool-scheduleFollowUp",
        () => {
            return { cron: "0 9 * * *", instructions: "Summarise the night.", kind: "task", timezone: "Europe/Berlin", title: "Morning summary" };
        },
    ],
    [
        "tool-updateProject",
        () => {
            return { description: "A shop", name: "Shop" };
        },
    ],
    [
        "tool-updateProject",
        () => {
            return { addInstructions: { text: "Use spaces.", title: "Indentation" } };
        },
    ],
    [
        "tool-updateProject",
        () => {
            return { editInstructions: { newText: "Use spaces.", oldText: "Use tabs." } };
        },
    ],
    [
        "tool-forget",
        () => {
            return { memories: [{ id: "m1", text: "Lives in Berlin" }] };
        },
    ],
    [
        "tool-arrangeChats",
        () => {
            return { moves: [{ chatIds: ["c1"], move: "file", newCollection: { name: "Launch" } }] };
        },
    ],
    [
        "tool-mergePullRequest",
        () => {
            return { number: 3, repository: "acme/shop", stack: { baseBranch: "main", baseSha: SHA, pullRequests: [{ headSha: SHA, number: 3 }] } };
        },
    ],
    [
        "tool-mcp_Files__delete",
        () => {
            return { options: { force: "yes", paths: ["/srv/a"] }, path: "/srv/b" };
        },
    ],
];

type Keyed = { [key: number | string]: unknown };

/** A copy of `value` whose string at `path` has the override character at its end. */
const withMarkAt = (value: unknown, path: (number | string)[]): unknown => {
    if (path.length === 0) {
        return `${String(value)}${RLO}`;
    }

    const [key, ...rest] = path as [number | string, ...(number | string)[]];
    const copy = (Array.isArray(value) ? [...value] : { ...(value as Keyed) }) as Keyed;

    copy[key] = withMarkAt((value as Keyed)[key], rest);

    return copy;
};

/** The path of every string in `value`. */
const stringPaths = (value: unknown, prefix: (number | string)[] = []): (number | string)[][] => {
    if (typeof value === "string") {
        return [prefix];
    }

    if (value !== null && typeof value === "object") {
        return Object.entries(value).flatMap(([key, inner]) => stringPaths(inner, [...prefix, Array.isArray(value) ? Number(key) : key]));
    }

    return [];
};

const INDEX = /^\d+$/u;

const CASES = CALLS.flatMap(([type, make]) =>
    stringPaths(make()).map((path) => {
        return { make, path: path.join("."), type };
    }),
);

describe("every field of an approval card that holds an agent's words", () => {
    beforeEach(() => {
        queries["arrangement"] = { chats: [{ id: "c1", isLocked: false, title: "Press release" }], collections: [] };
    });

    afterEach(() => {
        delete queries["arrangement"];
    });

    // A field that is drawn as it is leaves the character in the page; a field that is not shown, or is spelled, leaves none.
    it.each(CASES)("$type: a character in $path is never drawn raw", ({ make, path, type }) => {
        const input = withMarkAt(
            make(),
            path.split(".").map((key) => (INDEX.test(key) ? Number(key) : key)),
        );

        render(<ToolApproval part={part(type, input)} />);

        expect(document.body.outerHTML).not.toContain(RLO);
    });

    it("spells the names of the chats and the collection an arrangement shows", () => {
        queries["arrangement"] = { chats: [{ id: "c1", isLocked: false, title: `Press${RLO} release` }], collections: [] };
        render(<ToolApproval part={part("tool-arrangeChats", { moves: [{ chatIds: ["c1"], move: "file", newCollection: { name: `Launch${RLO}` } }] })} />);

        expect(document.body.outerHTML).not.toContain(RLO);
        expect(document.body.textContent).toContain("Press<U+202E> release");
        expect(document.body.textContent).toContain("Launch<U+202E>");
        // What the card draws from the server's answer, not from the call, warns too.
        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
    });

    it("warns for a title the server answers with, though the call itself holds none", () => {
        queries["arrangement"] = { chats: [{ id: "c1", isLocked: false, title: `Press${RLO} release` }], collections: [] };
        render(<ToolApproval part={part("tool-arrangeChats", { moves: [{ chatIds: ["c1"], move: "archive" }] })} />);

        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
    });

    it("leaves the spaces of a name as the writer set them, and does not warn", () => {
        queries["arrangement"] = { chats: [{ id: "c1", isLocked: false, title: "Press release" }], collections: [{ id: "k1", name: "Projets\u{A0}: 2026" }] };
        render(
            <ToolApproval
                part={part("tool-arrangeChats", {
                    moves: [
                        { chatIds: ["c1"], collectionId: "k1", move: "file" },
                        { chatIds: ["c1"], move: "file", newCollection: { name: "仕事\u{3000}メモ" } },
                    ],
                })}
            />,
        );

        expect(document.body.textContent).toContain("Projets\u{A0}: 2026");
        expect(document.body.textContent).toContain("仕事\u{3000}メモ");
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("warns on a sign-in card for a server's name that hides a character, and says it with the button", () => {
        queries["signInRequest"] = { name: `Files${RLO}`, signedIn: true, slug: "files", source: "connector", state: "open" };

        try {
            render(<ToolApproval part={part("tool-mcp_Files__read", {})} />);

            expect(document.body.textContent).toContain("Files<U+202E> needs you to sign in again");
            expect(screen.getByRole("button", { name: CONTINUE }).getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
        } finally {
            delete queries["signInRequest"];
        }
    });

    it("shows a field it spells, and warns once", () => {
        render(<ToolApproval part={part("tool-createAgent", { description: "d", instructions: "i", name: `Reviewer${RLO}`, slug: "reviewer" })} />);

        expect(screen.getByRole("img", { name: "U+202E, right-to-left override" })).toBeTruthy();
        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
    });
});
