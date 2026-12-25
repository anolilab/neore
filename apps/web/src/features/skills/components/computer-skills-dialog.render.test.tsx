// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const NOW = Date.now();

const backend = vi.hoisted(() => {
    return {
        answers: [] as unknown[],
        calls: 0,
        copies: [] as unknown[],
        saved: [] as { markdown: string; place: unknown; skillId?: string }[],
        started: [] as { deviceId: string; skills?: unknown }[],
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/backend/api", () => {
    return { api: { skills: { computer_copies: { saveComputerSkill: "save" } } } };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                devices: {
                    computer_skills: {
                        getComputerSkillsCall: {
                            queryOptions: (args: unknown) => {
                                const callId = typeof args === "symbol" ? undefined : (args as { callId: string }).callId;

                                return { enabled: callId !== undefined, queryFn: async () => backend.answers[Number(callId)], queryKey: ["call", callId] };
                            },
                        },
                        startComputerSkillsCall: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async (args: { deviceId: string; skills?: unknown }) => {
                                        backend.started.push(args);
                                        backend.calls += 1;

                                        return { callId: String(backend.calls - 1) };
                                    },
                                };
                            },
                        },
                    },
                    functions: {
                        listDevices: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => [
                                        { _id: "d1", lastSeenAt: NOW, name: "Studio" },
                                        { _id: "ssh", lastSeenAt: NOW, name: "Server", transport: "ssh" },
                                    ],
                                    queryKey: ["devices"],
                                };
                            },
                        },
                    },
                },
                skills: {
                    computer_copies: {
                        listComputerCopies: {
                            queryKey: () => ["copies"],
                            queryOptions: () => {
                                return { queryFn: async () => backend.copies, queryKey: ["copies"] };
                            },
                        },
                    },
                },
            };
        },
        useLunoraActionOptions: () => {
            return {
                mutationFn: async (args: { markdown: string; place: unknown; skillId?: string }) => {
                    if (args.markdown === "refuse") {
                        throw new Error("Free accounts are limited to 5 skills.");
                    }

                    backend.saved.push(args);

                    return { skillId: "s", warnings: [] };
                },
            };
        },
    };
});

const { default: ComputerSkillsDialog } = await import("./computer-skills-dialog");

const listed = (name: string, sha256: string, extra = {}) => {
    return { folder: "claude", name, path: `~/.claude/skills/${name}/SKILL.md`, sha256, status: "found", ...extra };
};
const copy = (name: string, sha256: string, extra = {}) => {
    return { changedHere: false, deviceId: "d1", folder: "claude", name, sha256, skillId: `id-${name}`, slug: name, syncedAt: 1, ...extra };
};
const onSaved = vi.fn();

const open = async (): Promise<void> => {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <ComputerSkillsDialog onClose={() => undefined} onSaved={onSaved} open />
        </QueryClientProvider>,
    );
    await screen.findByText("Studio");
};

beforeEach(() => {
    backend.answers = [];
    backend.calls = 0;
    backend.copies = [];
    backend.saved = [];
    backend.started = [];
    onSaved.mockClear();
});

describe(ComputerSkillsDialog, () => {
    it("lists what the computer has, ticks what only changed there, and saves the text it sent", async () => {
        backend.copies = [copy("updated", "old"), copy("same", "x"), copy("both", "old", { changedHere: true })];
        backend.answers = [
            { skills: [listed("fresh", "1"), listed("updated", "new"), listed("same", "x"), listed("both", "new")], status: "completed", unlisted: 0 },
            {
                skills: [
                    { ...listed("fresh", "1"), status: "read", text: "refuse" },
                    { ...listed("updated", "new"), status: "read", text: "new text" },
                ],
                status: "completed",
                unlisted: 0,
            },
        ];
        await open();

        // A server over SSH is not asked: only the person's own desktop answers.
        expect(screen.queryByText("Server")).toBeNull();
        await userEvent.click(screen.getByRole("button", { name: "Look for skills" }));
        await screen.findByText("Not in your account");
        expect(backend.started).toEqual([{ deviceId: "d1" }]);

        const box = (name: string) => screen.getByRole("checkbox", { name: new RegExp(name, "u") });

        expect(box("updated").getAttribute("aria-checked")).toBe("true");
        expect(box("fresh").getAttribute("aria-checked")).toBe("false");
        // One the person changed here as well is theirs to decide, and says what it costs.
        expect(box("both").getAttribute("aria-checked")).toBe("false");
        await userEvent.click(box("both"));
        expect(screen.getByText("version before stays in its history", { exact: false })).toBeTruthy();
        await userEvent.click(box("both"));

        await userEvent.click(box("fresh"));
        await userEvent.click(screen.getByRole("button", { name: "Import or update (2)" }));
        expect(await screen.findByText("Free accounts are limited to 5 skills.")).toBeTruthy();

        expect(backend.started[1]).toEqual({
            deviceId: "d1",
            skills: [
                { folder: "claude", name: "fresh" },
                { folder: "claude", name: "updated" },
            ],
        });
        // The refused one does not stop the next, which goes into the skill it came from.
        expect(backend.saved).toEqual([{ markdown: "new text", place: { deviceId: "d1", folder: "claude", name: "updated" }, skillId: "id-updated" }]);
        expect(onSaved).toHaveBeenCalledTimes(1);
    });

    it("says what went wrong on the computer, and that none were found", async () => {
        backend.answers = [{ status: "denied" }, { skills: [], status: "completed", unlisted: 0 }];
        await open();
        await userEvent.click(screen.getByRole("button", { name: "Look for skills" }));
        await expect(screen.findByText("The request was denied on Studio.")).resolves.toBeTruthy();
        await userEvent.click(screen.getByRole("button", { name: "Look for skills" }));
        await expect(screen.findByText("No skills were found on Studio", { exact: false })).resolves.toBeTruthy();
    });
});
