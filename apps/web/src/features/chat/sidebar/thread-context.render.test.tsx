// @vitest-environment jsdom

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ThreadContext from "./thread-context";

/** What each query answers, by the name its options carry. A missing name is still loading. */
const answers = vi.hoisted(() => new Map<string, { data?: unknown; isError?: boolean }>());

const removeIssue = vi.hoisted(() => vi.fn());

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/client-runtime", () => {
    return { useUnlockProof: () => undefined };
});
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skipToken"),
        useMutation: () => {
            return { isPending: false, mutate: removeIssue };
        },
        useQuery: (options: { name?: string; skip?: boolean }) => {
            const answer = options.skip || options.name === undefined ? undefined : answers.get(options.name);

            return { data: answer?.data, isError: answer?.isError === true, isSuccess: answer !== undefined && answer.isError !== true };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const query = (name: string) => {
        return { queryOptions: (args: unknown) => (typeof args === "symbol" ? { skip: true } : { name }) };
    };

    return {
        useCRPC: () => {
            return {
                acp: { functions: { getHostSession: query("hostSession") } },
                chat: { sharing: { getThreadAccess: query("access") } },
                devices: { functions: { listDevices: query("devices") } },
                source_control: { issue_threads: { listForThread: query("issues"), removeLink: { mutationOptions: String } } },
            };
        },
    };
});
// The rows of a coding agent's chat have their own test (`host-context-rows.render.test.tsx`).
vi.mock("@/features/chat/sidebar/host-context-rows", () => {
    return { HostBranchRow: () => null, LatestChangesRow: () => null, PlanLeftRow: () => null, SideQuestionsRow: () => null };
});
// The agents the computer's agent started: its own row, tested in `helper-agents-row.render.test.tsx`.
vi.mock("@/features/chat/sidebar/helper-agents-row", () => {
    return { default: () => null };
});
vi.mock("@/components/model-picker/utilities", () => {
    return { formatTokenCount: String };
});
vi.mock("@/features/chat/core/hooks/use-thread-usage", () => {
    return { default: () => undefined };
});
const goalState = vi.hoisted(() => {
    return { goal: null as null | { maxRounds: number; round: number; status: string; text: string } };
});

vi.mock("@/features/chat/goal/use-thread-goal", () => {
    return { useThreadGoal: () => goalState.goal };
});
vi.mock("@/features/chat/thread/composer-permission-mode", () => {
    return { useShownPermissionMode: () => undefined };
});
vi.mock("@/features/chat/host/host-guidance", () => {
    return { default: () => <span>told to the agent</span> };
});
vi.mock("@/features/develop/components/thread-pull-requests", () => {
    return { default: () => <span>linked pull requests</span> };
});
vi.mock("@/features/chat/sidebar/keep-after-merge", () => {
    return { default: () => null };
});
vi.mock("@/features/projects/hooks/use-projects", () => {
    return { useProject: () => undefined };
});
vi.mock("@/hooks/use-cached-model-name", () => {
    return { default: () => undefined };
});

const SESSION = { agentLabel: "Coding agent", deviceId: "d1", folderLabel: "~/work/app" };
const renderBox = () => render(<ThreadContext thread={{ runner: "host" }} threadId="t1" />);

beforeEach(() => {
    goalState.goal = null;
    answers.clear();
    answers.set("hostSession", { data: SESSION });
});

describe(ThreadContext, () => {
    it("takes over the server's panel without a mismatch when an answer arrived first", async () => {
        const box = <ThreadContext thread={{ model: "m1" }} threadId="t1" />;
        const container = document.body.appendChild(document.createElement("div"));

        container.innerHTML = renderToString(box);
        answers.set("access", { data: { isOwner: true } });

        const onRecoverableError = vi.fn();

        render(box, { container, hydrate: true, onRecoverableError });

        await expect(screen.findByText("linked pull requests")).resolves.toBeDefined();
        expect(onRecoverableError).not.toHaveBeenCalled();
    });

    it("shows what the agent is told to the chat's owner alone", () => {
        renderBox();
        expect(screen.queryByText("told to the agent")).toBeNull();

        answers.set("access", { data: { isOwner: true } });
        renderBox();
        expect(screen.getByText("told to the agent")).toBeTruthy();
    });

    it("names the paired computer once the device list answers", () => {
        answers.set("devices", { data: [{ _id: "d1", name: "Studio Mac" }] });
        renderBox();

        expect(screen.getByText("Studio Mac")).toBeTruthy();
    });

    it("says the device was removed only once the list has answered without it", () => {
        answers.set("devices", { data: [] });
        renderBox();

        expect(screen.getByText("Device removed")).toBeTruthy();
    });

    it.each([
        ["still loading", undefined],
        ["failed", { isError: true }],
    ])("shows the folder alone while the device list is %s", (_state, answer) => {
        if (answer) {
            answers.set("devices", answer);
        }

        renderBox();

        expect(screen.queryByText("Device removed")).toBeNull();
        expect(screen.getByText(SESSION.folderLabel)).toBeTruthy();
    });

    it("calls a live turn in progress, as it is from the send, before the computer picks it up", () => {
        answers.set("hostSession", { data: { ...SESSION, liveStreamId: "s1" } });
        renderBox();

        expect(screen.getByText("In progress")).toBeTruthy();
        expect(screen.queryByText("Running")).toBeNull();
    });

    it.each([
        ["a shared viewer", { isOwner: false }],
        ["anyone while access loads", undefined],
    ])("has no pull request row for %s", (_who, access) => {
        if (access) {
            answers.set("access", { data: access });
        }

        renderBox();

        expect(screen.queryByText("Pull requests")).toBeNull();
    });

    it("has the pull request row for the owner", () => {
        answers.set("access", { data: { isOwner: true } });
        renderBox();

        expect(screen.getByText("Pull requests")).toBeTruthy();
        expect(screen.getByText("linked pull requests")).toBeTruthy();
    });

    it("lists the chat's issues, each opening in a new tab, with a way to take it off", async () => {
        const user = userEvent.setup();

        answers.set("access", { data: { isOwner: true } });
        answers.set("issues", { data: [{ id: "l1", reference: "ENG-12", url: "https://linear.app/acme/issue/ENG-12" }] });
        renderBox();

        const link = screen.getByRole("link", { name: "Open the issue ENG-12 in a new tab" });

        expect(link.getAttribute("href")).toBe("https://linear.app/acme/issue/ENG-12");
        expect(link.getAttribute("rel")).toBe("noopener noreferrer");

        const remove = screen.getByRole("button", { name: "Remove the issue ENG-12" });

        remove.focus();
        await user.click(remove);

        expect(removeIssue).toHaveBeenCalledWith({ linkId: "l1" }, expect.anything());
        // It was the only one, so its row goes: the keyboard stays in the box, and the removal is said.
        expect(screen.getByRole("region", { name: "Context" }).matches(":focus")).toBe(true);

        const [, { onSuccess }] = removeIssue.mock.calls[0] as [unknown, { onSuccess: () => void }];

        act(() => onSuccess());

        expect(screen.getByRole("status").textContent).toBe("Removed the issue ENG-12.");
    });

    it("has no issues row without a linked issue", () => {
        answers.set("access", { data: { isOwner: true } });
        answers.set("issues", { data: [] });
        renderBox();

        expect(screen.queryByText("Issues")).toBeNull();
    });

    it.each([
        ["an active goal on its first round", { round: 0, status: "active" }, "1/3"],
        ["an active goal on its last round", { round: 3, status: "active" }, "3/3"],
        ["a met goal, by the rounds it took", { round: 2, status: "met" }, "2/3"],
    ])("shows %s", (_case, goal, shown) => {
        goalState.goal = { maxRounds: 3, text: "Ship the pricing page", ...goal };
        renderBox();

        expect(screen.getByText(shown)).toBeTruthy();
    });
});
