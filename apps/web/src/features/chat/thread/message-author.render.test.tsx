// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UIMessage } from "@/lib/agent";

import { MessageRunByLine, RunByText, UserMessageLead, useUserMessageAuthor } from "./message-author";

const OWNER = "user-owner";
const WRITER = "user-writer";
const OTHER = "user-other";
const SENT_BY = /Sent by/;
const RUN_BY = /Run by/;
const LONG_NAME = /A very long display name/;

const env = vi.hoisted(() => {
    return {
        ownerId: undefined as string | undefined,
        queryInputs: [] as unknown[],
        ownerName: undefined as string | undefined,
        users: [] as { email: string; name?: string; userId: string }[],
        viewerId: undefined as string | undefined,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/client-runtime", () => {
    return { useUnlockProof: () => undefined };
});
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skipToken"),
        useQuery: () => {
            return { data: { ownerName: env.ownerName, users: env.users } };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    sharing: {
                        getThreadAccess: {
                            queryOptions: (input: unknown) => {
                                env.queryInputs.push(input);

                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: env.viewerId === undefined ? null : { user: { id: env.viewerId } } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { thread: env.ownerId === undefined ? undefined : { userId: env.ownerId }, threadId: "thread-1" };
        },
    };
});

const message = (userId: string | undefined, role: "assistant" | "user" = "user"): UIMessage => ({ id: "m1", role, userId }) as unknown as UIMessage;

beforeEach(() => {
    env.ownerId = OWNER;
    env.viewerId = OWNER;
    env.ownerName = "Olga Owner";
    env.queryInputs = [];
    env.users = [
        { email: "ana@example.test", name: "Ana Writer", userId: WRITER },
        { email: "bo@example.test", userId: OTHER },
    ];
});

describe(UserMessageLead, () => {
    it("keeps the screen-reader label for the owner's own prompt", () => {
        render(<UserMessageLead message={message(OWNER)} />);

        expect(screen.getByText("Your message:")).toBeTruthy();
        expect(screen.queryByText(SENT_BY)).toBeNull();
    });

    it("names a collaborator who wrote a prompt, and drops the label that would call it the viewer's own", () => {
        render(<UserMessageLead message={message(WRITER)} />);

        expect(screen.getByText(SENT_BY).textContent).toBe("Sent by Ana Writer");
        expect(screen.queryByText("Your message:")).toBeNull();
    });

    it("says nothing about a prompt the viewer wrote in someone else's chat", () => {
        env.viewerId = WRITER;
        render(<UserMessageLead message={message(WRITER)} />);

        expect(screen.getByText("Your message:")).toBeTruthy();
        expect(screen.queryByText(SENT_BY)).toBeNull();
    });

    it("drops the own-prompt label from the owner's prompt as a teammate reads it", () => {
        env.viewerId = WRITER;
        const { container } = render(<UserMessageLead message={message(OWNER)} />);

        expect(container.textContent).toBe("");
    });

    it("falls back to a neutral word when the people list does not name the author, and never shows an address", () => {
        render(<UserMessageLead message={message(OTHER)} />);

        expect(screen.getByText(SENT_BY).textContent).toBe("Sent by Someone");
        expect(document.body.textContent).not.toContain("example.test");
    });

    it("says that the writer's account is gone, for everybody who reads the chat", () => {
        const { rerender } = render(<UserMessageLead message={message("deleted-user")} />);

        expect(screen.getByText(SENT_BY).textContent).toBe("Sent by Deleted user");

        env.viewerId = WRITER;
        rerender(<UserMessageLead message={message("deleted-user")} />);

        expect(screen.getByText(SENT_BY).textContent).toBe("Sent by Deleted user");
        expect(screen.queryByText("Your message:")).toBeNull();
    });

    it("claims nothing while the owner or the viewer is not known, and keeps the label for the owner's older row naming nobody", () => {
        env.ownerId = undefined;
        const { rerender } = render(<UserMessageLead message={message(WRITER)} />);

        expect(screen.queryByText(SENT_BY)).toBeNull();

        env.ownerId = OWNER;
        env.viewerId = undefined;
        rerender(<UserMessageLead message={message(WRITER)} />);

        expect(screen.queryByText(SENT_BY)).toBeNull();

        env.viewerId = OWNER;
        rerender(<UserMessageLead message={message(undefined)} />);

        expect(screen.getByText("Your message:")).toBeTruthy();
    });

    it("does not call a row naming nobody the viewer's own when someone else reads the chat", () => {
        env.viewerId = WRITER;
        const { container } = render(<UserMessageLead message={message(undefined)} />);

        expect(container.textContent).toBe("");
    });

    it("never calls a prompt the viewer's own while the viewer is not known", () => {
        env.viewerId = undefined;
        const { container } = render(<UserMessageLead message={message(OWNER)} />);

        expect(container.textContent).toBe("");
    });

    it("keeps the label for the composer's own unsaved send, which names no sender yet", () => {
        render(<UserMessageLead message={{ ...message(undefined), status: "pending" } as UIMessage} />);

        expect(screen.getByText("Your message:")).toBeTruthy();
    });

    it("reads the people list with the composer's own query arguments, so it shares that read", () => {
        render(<UserMessageLead message={message(WRITER)} />);

        expect(env.queryInputs).toContainEqual({ threadId: "thread-1", unlockProof: undefined });
    });

    it("gives the full name as a title where the one-line cut hides it", () => {
        render(<UserMessageLead message={message(WRITER)} />);

        expect(screen.getByText("Ana Writer").getAttribute("title")).toBe("Ana Writer");
    });

    it("cuts a long name to one line and lets its own script set its direction", () => {
        env.users = [{ email: "x@example.test", name: "A very long display name that would not fit beside the bubble on a phone", userId: WRITER }];
        render(<UserMessageLead message={message(WRITER)} />);

        const name = screen.getByText(LONG_NAME);

        expect(name.className).toContain("truncate");
        expect(name.getAttribute("dir")).toBe("auto");
    });
});

describe(MessageRunByLine, () => {
    it("states whose account a collaborator's reply ran on", () => {
        render(<MessageRunByLine message={message(WRITER, "assistant")} />);

        expect(screen.getByText(RUN_BY).textContent).toBe("Run by Ana Writer, on their account");
    });

    it("shows nothing for the owner's own reply or one the viewer ran", () => {
        const { container, rerender } = render(<MessageRunByLine message={message(OWNER, "assistant")} />);

        expect(container.textContent).toBe("");

        env.viewerId = WRITER;
        rerender(<MessageRunByLine message={message(WRITER, "assistant")} />);

        expect(container.textContent).toBe("");
    });

    it("says so when the account a reply ran on is gone", () => {
        render(<MessageRunByLine message={message("deleted-user", "assistant")} />);

        expect(screen.getByText(RUN_BY).textContent).toBe("Run by Deleted user, on their account");
    });
});

describe(useUserMessageAuthor, () => {
    const Author = ({ userId }: { userId: string | undefined }) => <p>{useUserMessageAuthor()(message(userId))}</p>;

    it("names who wrote a quoted prompt: the viewer, another person, the owner, or one whose account is gone", () => {
        const { container, rerender } = render(<Author userId={OWNER} />);

        expect(container.textContent).toBe("You");

        rerender(<Author userId={WRITER} />);

        expect(container.textContent).toBe("Ana Writer");

        rerender(<Author userId="deleted-user" />);

        expect(container.textContent).toBe("Deleted user");

        env.viewerId = WRITER;
        rerender(<Author userId={OWNER} />);

        expect(container.textContent).toBe("Olga Owner");
    });
});

describe(RunByText, () => {
    it("is one sentence with the name inside it", () => {
        render(
            <p>
                <RunByText userId={WRITER} />
            </p>,
        );

        expect(screen.getByText(RUN_BY).textContent).toBe("Run by Ana Writer, on their account");
    });
});
