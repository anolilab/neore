/** The choice of several agents: which folders and agents it offers, what it says before the send, and what it leaves for the composer. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import FanOutDialog from "./fan-out-dialog";
import { useFanOutStore } from "./fan-out-store";

const NOW = 1_000_000_000_000;

const state = vi.hoisted(() => {
    return { devices: [] as object[] };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
        plural: (count: number, words: { one: string; other: string }) => (count === 1 ? words.one : words.other).replace("#", () => String(count)),
    };
});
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
vi.mock("@tanstack/react-query", () => {
    return {
        useQuery: () => {
            return { data: state.devices, dataUpdatedAt: NOW, isError: false };
        },
    };
});
vi.mock("@/lib/auth/current-user", () => {
    return { currentUserId: () => "me" };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                devices: {
                    functions: {
                        listDevices: {
                            queryOptions: () => {
                                return { queryKey: ["devices"] };
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@/features/devices/components/device-load-warnings", () => {
    return { default: () => null };
});

const offers = (folderId: string, agents: string[], extra: object = {}): object[] =>
    agents.map((agentKey) => {
        return { agentKey, agentLabel: agentKey, folderId, folderLabel: folderId, ...extra };
    });
const laptop = (acpOffers: object[], extra: object = {}): object => {
    return { _id: "d1", acpOffers, lastSeenAt: NOW, name: "Laptop", updateRequired: false, ...extra };
};

const open = (projectId?: string) => {
    const onClose = vi.fn();

    render(<FanOutDialog onClose={onClose} projectId={projectId} />);

    return { onClose, use: () => screen.getByRole("button", { name: "Use these agents" }), user: userEvent.setup() };
};

const says = async (words: string): Promise<void> => {
    expect(await screen.findByText(words, { exact: false })).toBeTruthy();
};

beforeEach(() => {
    useFanOutStore.setState({ active: undefined, attempt: undefined, isPicking: true, pick: undefined });
});

describe(FanOutDialog, () => {
    it("opens on the first folder that takes several agents, and takes two or three of them", async () => {
        state.devices = [
            laptop([
                ...offers("off", ["a", "b"], { worktreeRefusal: "worktrees_off" }),
                ...offers("repo", ["claude", "codex", "gemini", "other"], { worktreesLeft: 7 }),
            ]),
        ];

        const { onClose, use, user } = open();

        expect(screen.getByRole("radio", { name: "repo on Laptop" }).getAttribute("aria-checked")).toBe("true");
        expect(screen.getByText("room for 7 more", { exact: false })).toBeTruthy();

        await user.click(screen.getByRole("checkbox", { name: "claude" }));
        expect(use().hasAttribute("disabled")).toBe(true);

        await user.click(screen.getByRole("checkbox", { name: "codex" }));
        await user.click(screen.getByRole("checkbox", { name: "gemini" }));
        await user.click(screen.getByRole("checkbox", { name: "other" }));
        expect(screen.getByRole("checkbox", { name: "other" }).getAttribute("aria-checked")).toBe("false");

        await user.click(use());
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(useFanOutStore.getState().pick).toMatchObject({
            account: { userId: "me" },
            agents: [{ agentKey: "claude" }, { agentKey: "codex" }, { agentKey: "gemini" }],
            deviceId: "d1",
            folderId: "repo",
        });
    });

    it.each([
        ["whose worktrees are off", laptop(offers("repo", ["a", "b"], { worktreeRefusal: "worktrees_off" })), "Worktrees are off for that folder."],
        ["on a computer with an older app", laptop(offers("repo", ["a", "b"], { worktreeRefusal: "outdated" })), "out of date"],
        ["with one approved agent", laptop(offers("repo", ["a"])), "Only one coding agent is approved for this folder."],
        ["with too few places for worktrees", laptop(offers("repo", ["a", "b"], { worktreesLeft: 1 })), "room for 1 more worktree"],
    ])("says why a folder %s cannot be used, and offers no way on", async (_name, device, words) => {
        state.devices = [device];

        const { use } = open();

        await says(words);
        expect(use().hasAttribute("disabled")).toBe(true);
    });

    it("keeps the project a limited computer was chosen for, and leaves it open on any other", async () => {
        state.devices = [
            laptop(offers("repo", ["a", "b"]), {
                projectIds: ["p1", "p2"],
                scopeProjects: [
                    { _id: "p1", title: "One" },
                    { _id: "p2", title: "Two" },
                ],
            }),
        ];

        const { use, user } = open();

        await user.click(screen.getByRole("radio", { name: "repo on Laptop, for Two" }));
        await user.click(screen.getByRole("checkbox", { name: "a" }));
        await user.click(screen.getByRole("checkbox", { name: "b" }));
        await user.click(use());

        expect(useFanOutStore.getState().pick?.fixedProjectId).toBe("p2");
    });

    it("offers no computer that is offline, nor the person's browser", async () => {
        state.devices = [
            laptop(offers("repo", ["a", "b"]), { lastSeenAt: NOW - 600_000 }),
            laptop(offers("tab", ["a", "b"]), { _id: "d2", transport: "extension" }),
        ];
        open();

        await says("No coding agent is approved on an online computer.");
        expect(screen.queryAllByRole("radio")).toHaveLength(0);
    });
});
