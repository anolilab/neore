import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
    return { calls: 0, importPending: false, preview: vi.fn() };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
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

// Each render asks for the preview mutation first, then the import one.
vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            state.calls += 1;

            return state.calls % 2 === 1 ? { isPending: false, mutateAsync: state.preview } : { isPending: state.importPending, mutateAsync: vi.fn() };
        },
    };
});

// The real dialog needs browser APIs jsdom lacks; its body is what is under test.
vi.mock("@neore/ui/components/responsive-dialog", () => {
    const Box = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;

    return { Dialog: Box, DialogContent: Box, DialogDescription: Box, DialogFooter: Box, DialogHeader: Box, DialogPanel: Box, DialogTitle: Box };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useLunoraActionOptions: () => {
            return {};
        },
    };
});

vi.mock("@neore/backend/api", () => {
    return { api: { skills: { bundle: { importBundle: {}, previewBundle: {} } } } };
});

const { default: BundleImportDialog } = await import("./bundle-import-dialog");

const SKILL_C = /Skill c/u;

const file = () => new File(["---\nbundle: 1\nname: x\n---\n"], "team.bundle.md", { type: "text/markdown" });

describe("BundleImportDialog while importing", () => {
    beforeEach(() => {
        state.calls = 0;
        state.importPending = false;
        state.preview.mockReset();
    });

    it("lets the person choose a file when nothing is running", () => {
        render(<BundleImportDialog onClose={vi.fn()} onImported={vi.fn()} open />);

        expect((screen.getByRole("button", { name: "Choose bundle file" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("disables the file button and ignores a chosen file while an import runs", async () => {
        state.importPending = true;
        render(<BundleImportDialog onClose={vi.fn()} onImported={vi.fn()} open />);

        expect((screen.getByRole("button", { name: "Choose bundle file" }) as HTMLButtonElement).disabled).toBe(true);

        // The input is hidden from the accessibility tree (a button opens it), so Testing Library has no query for it.
        // eslint-disable-next-line testing-library/no-node-access -- the file input is hidden from the accessibility tree, so no query finds it
        const input = document.querySelector('input[type="file"]') as HTMLInputElement;

        // Reading the file is under the test's control: without the guard the read starts, finishes here and previews the file.
        const chosen = file();
        const text = vi.spyOn(chosen, "text").mockResolvedValue("---\nbundle: 1\nname: x\n---\n");

        fireEvent.change(input, { target: { files: [chosen] } });
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(text).not.toHaveBeenCalled();
        expect(state.preview).not.toHaveBeenCalled();
    });
});

describe("BundleImportDialog plan limit", () => {
    beforeEach(() => {
        state.calls = 0;
        state.importPending = false;
        state.preview.mockReset();
    });

    const skill = (key: string) => {
        return {
            key,
            kind: "skill",
            problems: [],
            requires: [],
            skill: { baseSlug: key, description: "", disabledTools: [], droppedTools: [], instructions: "do it", name: key, slug: key, tools: [] },
            title: `Skill ${key}`,
            warnings: [],
        };
    };

    it("keeps the note that says why Import is off on the page, so what it says when a person ticks past the limit is read out", async () => {
        state.preview.mockResolvedValue({
            description: "",
            entries: [skill("a"), skill("b"), skill("c")],
            existingSlugs: [],
            name: "Team skills",
            skillSlotsLeft: 2,
        });
        render(<BundleImportDialog onClose={vi.fn()} onImported={vi.fn()} open />);

        // eslint-disable-next-line testing-library/no-node-access -- the file input is hidden from the accessibility tree, so no query finds it
        const input = document.querySelector('input[type="file"]') as HTMLInputElement;

        // repo-rule-disable-next-line fire-event-for-user-input -- the hidden file input has no user-event path for a chosen file
        fireEvent.change(input, { target: { files: [file()] } });
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
        });

        // Everything is ticked first: three skills, two slots.
        const note = screen.getByText("You can add 2 more skills on this plan. Untick some skills or upgrade.");
        const user = userEvent.setup();

        expect(note.getAttribute("role")).toBe("status");

        await user.click(screen.getByRole("checkbox", { name: SKILL_C }));

        expect(note.isConnected).toBe(true);
        expect(note.textContent).toBe("");

        await user.click(screen.getByRole("checkbox", { name: SKILL_C }));

        expect(note.isConnected).toBe(true);
        expect(note.textContent).toBe("You can add 2 more skills on this plan. Untick some skills or upgrade.");
    });
});
