/**
 * The sign-in rows of a computer's coding agents: behind a flag and the computer's own switch, only methods the computer marked as startable from
 * here, a link shown host first and only when it is a plain https address, and a fixed sentence (never the agent's text) for how an attempt ended.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { setHiding } from "@/features/hiding/lib/hiding";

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

const { calls, flag, here, view } = vi.hoisted(() => {
    return {
        calls: [] as { name: string; variables: unknown }[],
        flag: { current: true as boolean | undefined },
        here: { current: false },
        view: { current: undefined as unknown },
    };
});

vi.mock("../lib/use-this-computer", () => {
    return { useIsThisComputer: () => here.current };
});

vi.mock("@/hooks/use-relay-flags", () => {
    return {
        useRelayFlag: () => {
            return { isChecking: flag.current === undefined, isOn: flag.current === true };
        },
    };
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
const NO_LINK_NOTE = "If no link comes within about 30 seconds, the sign-in stops by itself.";
const NO_LINK_ENDED = "The agent sent no sign-in link within about 30 seconds, so the sign-in was stopped. Sign in on the computer instead.";
const OPEN_SETTINGS = "Open device settings";
const OFFLINE = "Laptop is offline, so nothing can be asked of it right now.";
const OTHER_RUNNING = "Another sign-in is running on Laptop. Wait for it to finish, or cancel it.";
const UNCHECKED = "Check the agent first, then start the sign-in.";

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

const show = (data: Record<string, unknown> | null, online = true) => {
    view.current = data === null ? null : { agents: [agent()], attempts: [], remoteAllowed: true, updateRequired: false, ...data };

    return render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AgentSignIn device={{ _id: "d1", name: "Laptop" }} online={online} />
        </QueryClientProvider>,
    );
};

beforeEach(() => {
    calls.length = 0;
    flag.current = true;
    here.current = false;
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

    it("cover the agent's words, which hold the code, while private details are hidden", async () => {
        setHiding(true);
        onTestFinished(() => setHiding(false));
        show({ attempts: [attempt({ link: "https://login.example.com/device?state=s3", message: "Enter ABCD-1234" })] });

        expect(await screen.findByRole("button", { name: "Code, hidden. Show it for a moment" })).toBeDefined();
        expect(document.documentElement.outerHTML).not.toContain("ABCD-1234");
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

    it("say why there is no working sign-in button: the computer is offline, or another sign-in runs, or the agent was never checked", async () => {
        const { unmount } = show({}, false);

        expect(await screen.findByText(OFFLINE)).toBeDefined();
        expect(screen.getByRole("button", { name: "Sign in with Device code" }).hasAttribute("disabled")).toBe(true);
        unmount();

        const other = agent({ agentKey: "a2", agentLabel: "Other" });
        const { unmount: unmountRunning } = show({
            agents: [agent(), other],
            attempts: [attempt({ agentKey: "a2", link: "https://login.example.com/device" })],
        });

        expect(await screen.findByText(OTHER_RUNNING)).toBeDefined();
        expect(screen.getByRole("button", { name: "Sign in with Device code" }).hasAttribute("disabled")).toBe(true);
        unmountRunning();

        show({ agents: [agent({ methods: [] })] });
        expect(await screen.findByText(UNCHECKED)).toBeDefined();
    });

    it("say nothing of why when the sign-in button simply works, or the agent is signed in", async () => {
        const { unmount } = show({});

        expect(await screen.findByText("Signed out")).toBeDefined();
        expect(screen.queryByText(OFFLINE)).toBeNull();
        expect(screen.queryByText(OTHER_RUNNING)).toBeNull();
        expect(screen.queryByText(UNCHECKED)).toBeNull();
        unmount();

        show({ agents: [agent({ methods: [], state: "signed_in" })] });
        expect(await screen.findByText("Signed in")).toBeDefined();
        expect(screen.queryByText(UNCHECKED)).toBeNull();
    });

    it("say that a sign-in with no link stops by itself, and offer Cancel once the attempt has an id", async () => {
        const { unmount } = show({ attempts: [attempt()] });

        expect(await screen.findByText(WAITING_FOR_LINK)).toBeDefined();
        expect(screen.getByText(NO_LINK_NOTE)).toBeDefined();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeDefined();
        unmount();

        // The start's answer has not named the attempt yet: the backend would refuse a cancel, so none is offered.
        const { unmount: unmountStarting } = show({ attempts: [attempt({ attemptId: "", state: "starting" })] });

        expect(await screen.findByText("Starting the sign-in…")).toBeDefined();
        expect(screen.getByText(NO_LINK_NOTE)).toBeDefined();
        expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
        unmountStarting();

        show({ attempts: [attempt({ state: "starting" })] });
        await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(calls).toStrictEqual([{ name: "cancel", variables: { agentKey: "a1", deviceId: "d1" } }]));
    });

    it("word a stop for no link, and point to the device settings only where the page runs on that computer", async () => {
        const { unmount } = show({ attempts: [attempt({ error: "no_link", state: "failed" })] });

        expect(await screen.findByText(NO_LINK_ENDED)).toBeDefined();
        expect(screen.queryByRole("button", { name: OPEN_SETTINGS })).toBeNull();
        unmount();

        here.current = true;
        show({ agents: [agent({ methods: [METHODS[0]] })], attempts: [attempt({ error: "no_link", state: "failed" })] });
        expect(await screen.findByText(NO_LINK_ENDED)).toBeDefined();
        expect(screen.getByRole("button", { name: OPEN_SETTINGS })).toBeDefined();
    });

    it("point a method finished on the computer to its device settings, only from that computer", async () => {
        const { unmount } = show({});

        expect(await screen.findByText(OTHER_WAYS)).toBeDefined();
        expect(screen.queryByRole("button", { name: OPEN_SETTINGS })).toBeNull();
        unmount();

        here.current = true;
        show({});
        expect(await screen.findByRole("button", { name: OPEN_SETTINGS })).toBeDefined();
    });
});
