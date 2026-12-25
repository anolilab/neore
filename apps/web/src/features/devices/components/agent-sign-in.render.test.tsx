/**
 * The sign-in rows of a computer's coding agents: behind a flag and the computer's own switch, only methods the computer marked as startable from
 * here, a link shown host first and only when it is a plain https address, and a fixed sentence (never the agent's text) for how an attempt ended.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AgentSignIn from "./agent-sign-in";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: vi.fn() } };
});

const { calls, flag, view } = vi.hoisted(() => {
    return { calls: [] as { name: string; variables: unknown }[], flag: { current: true as boolean | undefined }, view: { current: undefined as unknown } };
});

vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagEnabled: () => flag.current };
});

const mutation = (name: string) => {
    return {
        mutationOptions: () => {
            return {
                mutationFn: async (variables: unknown) => {
                    calls.push({ name, variables });

                    return { callId: "c1" };
                },
            };
        },
    };
};

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                devices: {
                    auth: {
                        cancelAgentSignIn: mutation("cancel"),
                        checkAgentAuth: mutation("check"),
                        getAgentAuth: {
                            queryOptions: () => {
                                return { queryFn: async () => view.current, queryKey: ["agent-auth"] };
                            },
                        },
                        signOutAgent: mutation("signOut"),
                        startAgentSignIn: mutation("start"),
                    },
                },
            };
        },
    };
});

const SWITCH_NOTE = /Let my other devices sign in coding agents on this computer/u;
const UPDATE_NOTE = /Update the Neore app on Laptop/u;
const OTHER_WAYS = /finished in the Neore app on Laptop/u;
const OPENS_HOST = /It opens login\.example\.com/u;
const WAITING_FOR_LINK = /Waiting for the agent's sign-in link/u;
const SECRET = /sk-secret/u;
const SIGN_IN_WITH = /Sign in with/u;

const METHODS = [
    { id: "device", kind: "agent", name: "Device code", remote: true },
    { id: "browser", kind: "agent", name: "Browser", remote: false },
    { id: "login", kind: "terminal", name: "Login command", remote: false },
];

const agent = (fields: Record<string, unknown> = {}) => {
    return { agentKey: "a1", agentLabel: "Helper", canSignOut: true, methods: METHODS, state: "signed_out", ...fields };
};

const attempt = (fields: Record<string, unknown> = {}) => {
    return { agentKey: "a1", attemptId: "att1", deadline: Date.now() + 60_000, methodName: "Device code", revision: 2, state: "waiting", ...fields };
};

const show = (data: Record<string, unknown> | null) => {
    view.current = data === null ? null : { agents: [agent()], attempts: [], remoteAllowed: true, updateRequired: false, ...data };

    return render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AgentSignIn device={{ _id: "d1", name: "Laptop" }} online />
        </QueryClientProvider>,
    );
};

beforeEach(() => {
    calls.length = 0;
    flag.current = true;
});

describe("the sign-in rows", () => {
    it("show nothing while the flag is off or unknown, though the same computer shows rows once it is on", async () => {
        const { unmount } = show({});

        expect(await screen.findByText("Helper")).toBeDefined();
        unmount();

        flag.current = false;
        show({});
        flag.current = undefined;
        show({});
        // Past the time the query's answer, which would have drawn the rows, takes.
        await new Promise((resolve) => {
            setTimeout(resolve, 50);
        });
        expect(screen.queryByText("Helper")).toBeNull();
    });

    it("say where the computer's own switch is, instead of rows, while it is off or the app is too old", async () => {
        show({ remoteAllowed: false });
        expect(await screen.findByText(SWITCH_NOTE)).toBeDefined();
        expect(screen.queryByRole("button", { name: "Check" })).toBeNull();

        show({ updateRequired: true });
        expect(await screen.findByText(UPDATE_NOTE)).toBeDefined();
    });

    it("offer a sign-in only for the methods the computer marked as startable from here", async () => {
        show({});

        expect(await screen.findByText("Signed out")).toBeDefined();
        expect(screen.getByRole("button", { name: "Sign in with Device code" })).toBeDefined();
        expect(screen.queryByRole("button", { name: "Sign in with Browser" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Sign in with Login command" })).toBeNull();
        expect(screen.getByText(OTHER_WAYS)).toBeDefined();

        await userEvent.click(screen.getByRole("button", { name: "Sign in with Device code" }));
        await waitFor(() => expect(calls).toStrictEqual([{ name: "start", variables: { agentKey: "a1", deviceId: "d1", methodId: "device" } }]));
    });

    it("check an agent, and sign out one that is signed in", async () => {
        show({ agents: [agent({ state: "signed_in" })] });

        await userEvent.click(await screen.findByRole("button", { name: "Check" }));
        await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
        await waitFor(() => expect(calls.map((call) => call.name)).toStrictEqual(["check", "signOut"]));
        expect(screen.queryByRole("button", { name: SIGN_IN_WITH })).toBeNull();
    });

    it("show the page host first and the link as a new-tab anchor, with the agent's words beside it, while the attempt waits", async () => {
        show({ attempts: [attempt({ link: "https://login.example.com/device?state=s3", message: "Enter ABCD-1234" })] });

        expect(await screen.findByText(OPENS_HOST)).toBeDefined();

        const link = screen.getByRole("link", { name: "Open the sign-in page" });

        expect(link.getAttribute("href")).toBe("https://login.example.com/device?state=s3");
        expect(link.getAttribute("target")).toBe("_blank");
        expect(link.getAttribute("rel")).toBe("noopener noreferrer");
        expect(screen.getByText("Enter ABCD-1234")).toBeDefined();
        // A running sign-in offers Cancel and no new sign-in.
        expect(screen.queryByRole("button", { name: SIGN_IN_WITH })).toBeNull();

        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(calls).toStrictEqual([{ name: "cancel", variables: { agentKey: "a1", deviceId: "d1" } }]));
    });

    it("make no link of an address that is not a plain https one", async () => {
        // Written so a formatter does not turn the insecure address into a secure one.
        const plain = ["http", "://login.example.com/"].join("");
        const script = ["java", "script:alert(1)"].join("");

        for (const link of [plain, script, "https://user:pw@login.example.com/"]) {
            const { unmount } = show({ attempts: [attempt({ link })] });

            expect(await screen.findByText(WAITING_FOR_LINK)).toBeDefined();
            expect(screen.queryByRole("link")).toBeNull();
            unmount();
        }
    });

    it("say how an attempt ended in a fixed sentence, never the agent's text", async () => {
        show({ attempts: [attempt({ error: "timed_out", state: "failed" })] });
        expect(await screen.findByText("The sign-in took too long and was stopped.")).toBeDefined();

        show({ attempts: [attempt({ error: "the agent said sk-secret", state: "failed" })] });
        await waitFor(() => expect(screen.getAllByText("That did not work. Try again.").length).toBeGreaterThan(0));
        expect(screen.queryByText(SECRET)).toBeNull();
    });
});
