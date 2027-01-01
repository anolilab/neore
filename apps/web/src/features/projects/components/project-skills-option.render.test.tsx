/**
 * The project's "skills" choice: every switched-on skill until the person ticks their own list, saved as it changes by the skill's id. The
 * backend calls are mocked; what the form asks of them is what is asserted. The controls it shares with the choice of servers are covered by
 * `project-tools-option.render.test.tsx`.
 */
import { MAX_PROJECT_SKILLS } from "@neore/backend/projects/tool-choice-rules";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ProjectSkillsOption from "./project-skills-option";

const EVERY = "Every skill I have switched on, including ones I add later";
const ONLY = "Only the ones I tick below";

const harness = vi.hoisted(() => {
    return {
        failSkills: false,
        saved: [] as unknown[],
        skills: [] as Record<string, unknown>[],
        stored: null as string[] | null,
        toasts: [] as string[],
    };
});

// Unit tests do not compile the Lingui macros: a template is its text.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return {
        toast: {
            error: (message: string) => {
                harness.toasts.push(message);
            },
        },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { session: { activeOrganizationId: null }, user: { id: "me" } } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const getSkills = async () => {
        if (harness.failSkills) {
            throw new Error("unavailable");
        }

        return harness.skills;
    };
    const get = {
        queryKey: (args: unknown) => ["getProjectSkillChoice", args],
        queryOptions: (args: unknown) => {
            return { queryFn: async () => harness.stored, queryKey: ["getProjectSkillChoice", args] };
        },
    };
    const set = {
        mutationOptions: (options?: object) => {
            return {
                ...options,
                mutationFn: async (args: { skillIds: string[] | null }) => {
                    harness.saved.push(args);
                    harness.stored = args.skillIds;

                    return null;
                },
            };
        },
    };

    return {
        useAction: () => getSkills,
        useCRPC: () => {
            return { projects: { skill_choice: { getProjectSkillChoice: get, setProjectSkillChoice: set } } };
        },
    };
});

const skill = (id: string, fields: object = {}) => {
    return { _id: id, enabled: true, isInstalled: false, name: id.toUpperCase(), slug: id, userId: "me", ...fields };
};

beforeEach(() => {
    harness.failSkills = false;
    harness.saved = [];
    harness.skills = [
        skill("notes"),
        skill("draft", { enabled: false }),
        skill("team", { enabled: false, userId: "colleague" }),
        skill("shop", { isInstalled: true, userId: "stranger" }),
    ];
    harness.stored = null;
    harness.toasts = [];
});

const mount = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })}>
            <ProjectSkillsOption projectId="p1" />
        </QueryClientProvider>,
    );

const readyRadio = async (name: string) => {
    const radio = await screen.findByRole("radio", { name });

    await vi.waitFor(() => expect(Object.hasOwn(radio.dataset, "disabled")).toBe(false));

    return radio;
};

describe("the project's skills", () => {
    it("is every skill until a list is chosen, which starts with all the person has added, ticked", async () => {
        mount();

        const every = await readyRadio(EVERY);

        expect(every.getAttribute("aria-checked")).toBe("true");
        expect(screen.queryByRole("checkbox")).toBeNull();

        await userEvent.setup().click(await readyRadio(ONLY));
        // A colleague's shared skill the person never switched on is not theirs to choose.
        await vi.waitFor(() => expect(harness.saved).toEqual([{ projectId: "p1", skillIds: ["notes", "shop", "draft"] }]));

        const boxes = await screen.findAllByRole("checkbox");

        expect(boxes.map((box) => box.getAttribute("aria-checked"))).toEqual(["true", "true", "true"]);
        expect(screen.getAllByText("Switched off. Only a bot that has this skill can use it.")).toHaveLength(1);
    });

    it("unticks with the keyboard, keeps the ids the list does not show, and goes back to every skill", async () => {
        harness.stored = ["notes", "shop", "hidden-elsewhere"];
        mount();

        const notes = await screen.findByRole("checkbox", { name: "NOTES /notes" });
        const user = userEvent.setup();

        notes.focus();
        await user.keyboard(" ");
        await vi.waitFor(() => expect(harness.saved).toEqual([{ projectId: "p1", skillIds: ["shop", "hidden-elsewhere"] }]));

        await user.click(await readyRadio(EVERY));
        await vi.waitFor(() => expect(harness.saved.at(-1)).toEqual({ projectId: "p1", skillIds: null }));
    });

    it("says how many a project can list instead of sending one too many", async () => {
        harness.stored = Array.from({ length: MAX_PROJECT_SKILLS }, (_, index) => `s${String(index)}`);
        mount();

        await userEvent.setup().click(await screen.findByRole("checkbox", { name: "NOTES /notes" }));

        expect(harness.toasts).toEqual([`A project can list at most ${String(MAX_PROJECT_SKILLS)} skills here.`]);
        expect(harness.saved).toEqual([]);
    });

    it("shows a list of skills that cannot be read as that, with a retry", async () => {
        harness.failSkills = true;
        mount();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("could not be loaded");
        expect(screen.queryByRole("radio")).toBeNull();

        harness.failSkills = false;
        await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));

        expect(await readyRadio(EVERY)).toBeTruthy();
    });
});
