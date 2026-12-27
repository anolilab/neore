// @vitest-environment jsdom

/** `<SkillFormDialog>`: what keeps a skill from being saved is named at its field. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { _: String }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useQuery: () => {
            return { data: [{ description: "", id: "webSearch", name: "Web search" }] };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { skills: { functions: { getAvailableSkillTools: { queryOptions: vi.fn() } } } };
        },
    };
});
vi.mock("@/features/prompts/components/prompt-model-selector", () => {
    return { default: () => null };
});
vi.mock("./skill-generate-panel", () => {
    return { default: () => null };
});

const { default: SkillFormDialog } = await import("./skill-form-dialog");

const COMMAND_FORMAT = /Use lowercase letters, numbers and single hyphens only/u;
const TOOL_CONFLICT = /A tool cannot be both added and disabled/u;

const skill = {
    _id: "s1",
    config: { additionalTools: ["webSearch"], disabledTools: ["webSearch"] },
    description: "Greets people",
    instructions: "Say hello",
    name: "Greeting",
    slug: "greeting",
};

describe("SkillFormDialog", () => {
    it("names a bad command and a tool that is both added and disabled", async () => {
        const user = userEvent.setup();

        render(
            <SkillFormDialog
                canShareWithOrganization={false}
                editingSkill={skill as unknown as ComponentProps<typeof SkillFormDialog>["editingSkill"]}
                onClose={vi.fn()}
                onSubmit={vi.fn()}
                open
            />,
        );
        await user.type(screen.getByRole("textbox", { name: "Command*" }), " two");

        expect(await screen.findByRole("textbox", { description: COMMAND_FORMAT, name: "Command*" })).toBeTruthy();
        expect(screen.getByRole("group", { description: TOOL_CONFLICT, name: "Disabled tools" })).toBeTruthy();
    });
});
