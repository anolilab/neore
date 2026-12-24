/**
 * The skill list keeps an open "Create skill" form mounted when its first load resolves to an empty list: switching to
 * the empty state must not remount the form and drop what was typed.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ChangeEvent } from "react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import type { EditableSkill, SkillFormValues } from "../lib/skill-form";

interface FormProps {
    editingSkill: EditableSkill | null;
    onSubmit: (values: SkillFormValues) => Promise<void>;
}

// Stable across renders, as the real hooks are: the load effect depends on `t` and the actions, so a new identity per
// render would re-run it.
const state = vi.hoisted(() => {
    const deferred: { resolve?: (skills: unknown[]) => void } = {};
    // The editor's row as the server has it, what the stubbed form submits over it, and the calls made, in order.
    const editor: {
        choice: "edit" | "suggest" | "view";
        createAs: "organization" | "private";
        current: Record<string, unknown>;
        writes: [string, Record<string, unknown>][];
    } = {
        choice: "view",
        createAs: "private",
        current: {},
        writes: [],
    };

    return {
        editor,
        count: async () => {
            return { canCreate: true, count: 0, isPremium: false, limit: null };
        },
        deferred,
        skillLoads: 0,
        skills: async () => {
            state.skillLoads += 1;

            return await new Promise<unknown[]>((resolve: (skills: unknown[]) => void) => {
                deferred.resolve = resolve;
            });
        },
        t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: state.t,
            };
        },
    };
});

// `getSkills` stays pending until the test resolves it; every other action answers at once.
// The suggestion inbox is read through the query hooks, which these tests have no client for.
vi.mock("../hooks/use-skill-proposals", () => {
    return {
        useRefreshSkillProposals: () => async () => undefined,
        useSkillProposalInbox: () => {
            return { data: [] };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: (options: { name?: string }) => {
            return {
                isPending: false,
                mutateAsync: options.name === "getSkills" ? state.skills : state.count,
            };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const client = {
        mutation: async (reference: { name: string }, args: Record<string, unknown>) => {
            state.editor.writes.push([reference.name, args]);

            return "skill-new";
        },
        query: async () => state.editor.current,
    };

    return {
        useCRPCClient: () => client,
        useLunoraActionOptions: (reference: { name?: string }) => {
            return { name: reference.name };
        },
    };
});

vi.mock("@neore/backend/api", () => {
    return {
        api: {
            skills: {
                functions: {
                    createSkill: { name: "createSkill" },
                    getSkill: { name: "getSkill" },
                    getSkillCount: { name: "getSkillCount" },
                    getSkills: { name: "getSkills" },
                    setSkillOrgAccess: { name: "setSkillOrgAccess" },
                    updateSkill: { name: "updateSkill" },
                },
                io: { exportSkill: { name: "exportSkill" } },
            },
        },
    };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                hooks: {
                    useActiveOrganization: () => {
                        return { data: null };
                    },
                    useSession: () => {
                        return { data: { user: { id: "user-1" } } };
                    },
                },
            };
        },
    };
});

vi.mock("@/features/billing/hooks/use-checkout", () => {
    return {
        default: () => {
            return { upgradeToast: vi.fn() };
        },
    };
});

// The form keeps its draft in its own state, as the real one does: a remount loses what was typed.
vi.mock("./skill-form-dialog", async () => {
    const { getSkillFormDefaults } = await import("../lib/skill-form");
    const FormBody = ({ editingSkill, onSubmit }: FormProps) => {
        const [name, setName] = useState("");

        return (
            <div role="dialog">
                <input aria-label="Skill name" onChange={(event: ChangeEvent<HTMLInputElement>) => setName(event.target.value)} value={name} />
                <button
                    onClick={() =>
                        onSubmit({
                            ...getSkillFormDefaults(editingSkill),
                            ...(!editingSkill && { visibility: state.editor.createAs }),
                            orgAccess: state.editor.choice,
                        })
                    }
                    type="button"
                >
                    Save
                </button>
            </div>
        );
    };

    return {
        default: ({ open, ...props }: FormProps & { open: boolean }) => (open ? <FormBody {...props} /> : null),
    };
});

vi.mock("./skill-item", () => {
    return {
        default: ({ onEdit, skill }: { onEdit: (row: unknown) => void; skill: { name: string } }) => (
            <button onClick={() => onEdit(skill)} type="button">
                Edit {skill.name}
            </button>
        ),
    };
});

vi.mock("./skill-builder-setup", () => {
    return {
        default: () => null,
        useBuilderSetupState: () => [null, vi.fn()],
    };
});

vi.mock("./skill-builder-dialog", () => {
    return { default: () => null };
});

vi.mock("./marketplace-skill-detail-dialog", () => {
    return { default: () => null };
});

vi.mock("./skill-empty-state", () => {
    return { default: () => <p>No skills yet</p> };
});

const { default: SkillList } = await import("./skill-list");

describe("SkillList", () => {
    it("keeps what was typed in an open create form when the first load resolves to no skills", async () => {
        render(<SkillList />);

        fireEvent.click(screen.getByRole("button", { name: "Add Skill" }));
        fireEvent.change(screen.getByRole("textbox", { name: "Skill name" }), { target: { value: "Release notes" } });

        await act(async () => {
            state.deferred.resolve?.([]);
        });

        expect(await screen.findByText("No skills yet")).toBeDefined();
        expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Skill name" }).value).toBe("Release notes");
        expect(state.skillLoads).toBe(1);
    });

    it.each([
        ["view", ["setSkillOrgAccess", "updateSkill"]],
        ["edit", ["updateSkill", "setSkillOrgAccess"]],
    ] as const)("saves over the row read on open, and at %s access writes in the order %s", async (choice, order) => {
        const listed = {
            _id: "skill-1",
            description: "d",
            instructions: "old",
            name: "Shared",
            organizationId: "org-1",
            slug: "shared",
            updatedAt: 1,
            userId: "user-1",
            visibility: "organization",
        };

        state.editor.choice = choice;
        // Changed since the list was read: saved again, and editing granted.
        state.editor.current = { ...listed, instructions: "new", orgAccess: "edit", updatedAt: 2 };
        state.editor.writes.length = 0;

        render(<SkillList />);
        await act(async () => {
            state.deferred.resolve?.([listed]);
        });

        fireEvent.click(await screen.findByRole("button", { name: "Edit Shared" }));
        fireEvent.click(await screen.findByRole("button", { name: "Save" }));

        await waitFor(() => expect(state.editor.writes).toHaveLength(2));
        expect(state.editor.writes.map(([name]) => name)).toStrictEqual(order);
        expect(Object.fromEntries(state.editor.writes)).toMatchObject({
            setSkillOrgAccess: { access: choice },
            updateSkill: { baseUpdatedAt: 2, instructions: "new" },
        });
    });

    it.each(["edit", "suggest"] as const)("sets %s access on a skill it has just created", async (choice) => {
        state.editor.choice = choice;
        state.editor.createAs = "organization";
        state.editor.writes.length = 0;

        render(<SkillList />);
        fireEvent.click(screen.getByRole("button", { name: "Add Skill" }));
        fireEvent.click(await screen.findByRole("button", { name: "Save" }));

        await waitFor(() => expect(state.editor.writes).toHaveLength(2));
        expect(Object.fromEntries(state.editor.writes)).toMatchObject({ setSkillOrgAccess: { access: choice } });
    });
});
