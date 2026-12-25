import type { Meta, StoryObj } from "@storybook/react-vite";
import { useEffect, useRef, useState } from "react";
import { expect, fn, userEvent, within } from "storybook/test";

import HostQuoteChips from "@/features/chat/host/host-quote-chips";

import type { ComposerTiptapEditorRef } from "./composer-tiptap-editor";
import { ComposerTiptapEditor } from "./composer-tiptap-editor";
import { promptChipDraft } from "./extensions/prompt-chip";

const PROMPT = 'Fix the failing checks on pull request acme/storefront#482.\n\n```json\n{\n  "failingChecks": ["lint", "unit tests (ubuntu)"]\n}\n```';
const requestCompletion = async (): Promise<null> => null;

/** The composer's editor with a prompt chip after what the person typed. */
const ComposerWithPrompt = ({ label, typed }: { label: string; typed: string }) => {
    const [draft, setDraft] = useState(typed);
    const handle = useRef<ComposerTiptapEditorRef>(null);

    // The editor is made after the first paint: the prompt goes in once it is there, as the header's action puts it in.
    useEffect(() => {
        const timer = setInterval(() => {
            const editor = handle.current?.getEditor();

            if (editor) {
                clearInterval(timer);
                setDraft(promptChipDraft(editor, { label, text: PROMPT }, typed));
            }
        }, 20);

        return () => clearInterval(timer);
    }, [label, typed]);

    return (
        <div className="bg-background max-w-xl rounded-xl border p-3">
            <ComposerTiptapEditor onChange={setDraft} onSubmit={fn()} ref={handle} requestCompletion={requestCompletion} value={draft} />
        </div>
    );
};

const meta = {
    args: { label: "2 failing checks · acme/storefront#482", typed: "Start with the lint failure." },
    component: ComposerWithPrompt,
    title: "Chat/Prompt chip",
} satisfies Meta<typeof ComposerWithPrompt>;

export default meta;

type Story = StoryObj<typeof meta>;

export const InTheComposer: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("group", { name: "2 failing checks · acme/storefront#482" })).toBeVisible();
        await expect(canvas.queryByText(/failingChecks/)).toBeNull();
    },
};

export const LongName: Story = {
    args: { label: "12 reviews asking for changes · a-rather-long-organization-name/a-repository-with-a-long-name#10482" },
    play: async ({ args, canvas }) => {
        await expect(await canvas.findByRole("button", { name: `Remove ${args.label}` })).toBeVisible();
    },
};

/** The chip's name opens it: the prompt as it is sent, to read. */
export const Opened: Story = {
    play: async ({ args, canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { expanded: false, name: args.label }));
        await expect(await canvas.findByText(/failingChecks/)).toBeVisible();
    },
};

/** "Edit as text" shows the whole prompt in the chip's place. */
export const EditedAsText: Story = {
    play: async ({ args, canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: `Edit as text: ${args.label}` }));
        await expect(within(canvas.getByRole("textbox")).getByText(/failingChecks/)).toBeVisible();
    },
};

/** The composer of a coding agent on a paired computer is a plain box: its chips sit beside it. */
export const BesideAPlainBox: Story = {
    play: async ({ args, canvas }) => {
        await expect(canvas.getByRole("list", { name: "Added to your message" })).toBeVisible();
        await userEvent.click(canvas.getByRole("button", { expanded: false, name: args.label }));
        await expect(canvas.getByText(/failingChecks/)).toBeVisible();
    },
    render: ({ label }) => (
        <div className="max-w-xl">
            <HostQuoteChips
                onEditPrompt={fn()}
                onRemove={fn()}
                quotes={[
                    { id: "1", messageId: "", prompt: label, text: PROMPT },
                    { id: "2", messageId: "msg-1", text: "The cache never drops an entry." },
                ]}
            />
        </div>
    ),
};
