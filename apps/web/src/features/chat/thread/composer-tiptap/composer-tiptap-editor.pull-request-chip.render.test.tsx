/**
 * A pasted pull request link, through the REAL composer editor: the draft handed to `onChange` is the whole link, and the
 * store's copy of it handed back as `value` does not rebuild the chip as plain text.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { ComposerTiptapEditorRef } from "./composer-tiptap-editor";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: null };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-favorite-models", () => {
    return {
        default: () => {
            return { favoriteModelIds: [] };
        },
    };
});

vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [] };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

vi.mock("./slash-command-popup", () => {
    return { default: () => null };
});

vi.mock("./file-mention-popup", () => {
    return { default: () => null };
});

vi.mock("./use-mention-prefetch", () => {
    return { default: () => false };
});

vi.mock("./variable-autocomplete-popup", () => {
    return { default: () => null };
});

const { ComposerTiptapEditor } = await import("./composer-tiptap-editor");

const LINK = "https://github.com/octo/hello/pull/12";
const requestCompletion = async () => null;

/** The chip is the link named by the pull request; the pasted text is also a link (the editor marks it), named by its address. */
const chips = (): number => screen.queryAllByRole("link", { name: "octo/hello#12" }).length;

describe("ComposerTiptapEditor pull request chip", () => {
    // ProseMirror scrolls the selection into view on every edit; jsdom has no layout for ranges.
    beforeAll(() => {
        const emptyRect = () => new DOMRect();

        Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
        Range.prototype.getBoundingClientRect = emptyRect;
    });

    const mount = async () => {
        const ref = createRef<ComposerTiptapEditorRef>();
        const onChange = vi.fn();
        const view = render(<ComposerTiptapEditor onChange={onChange} onSubmit={() => {}} ref={ref} requestCompletion={requestCompletion} value="" />);

        await waitFor(() => {
            expect(ref.current?.getEditor()).toBeTruthy();
        });
        act(() => {
            screen.getByRole("textbox").focus();
        });

        return { onChange, ref, view };
    };

    it("sends the whole link as the draft after a paste, and keeps the chip when the store hands the draft back", async () => {
        const { onChange, ref, view } = await mount();
        const user = userEvent.setup();

        await user.paste(LINK);

        await waitFor(() => {
            expect(chips()).toBe(1);
        });
        expect(onChange).toHaveBeenLastCalledWith(`${LINK} `);
        expect(ref.current?.getEditor()?.getText({ blockSeparator: "\n" })).toBe(`${LINK} `);

        // The store's copy comes back as `value`: it equals the editor's text, so the document is left alone.
        view.rerender(<ComposerTiptapEditor onChange={onChange} onSubmit={() => {}} ref={ref} requestCompletion={requestCompletion} value={`${LINK} `} />);

        expect(chips()).toBe(1);
    });

    it("shows a draft restored from text as the plain link, which a send carries whole", async () => {
        const { onChange, ref, view } = await mount();

        view.rerender(<ComposerTiptapEditor onChange={onChange} onSubmit={() => {}} ref={ref} requestCompletion={requestCompletion} value={LINK} />);

        await waitFor(() => {
            expect(ref.current?.getEditor()?.getText({ blockSeparator: "\n" })).toBe(LINK);
        });
        expect(chips()).toBe(0);
    });

    it("makes the chip from the composer's own paste of text too", async () => {
        const { onChange, ref } = await mount();

        act(() => {
            ref.current?.pasteText(LINK);
        });

        await waitFor(() => {
            expect(chips()).toBe(1);
        });
        expect(onChange).toHaveBeenLastCalledWith(`${LINK} `);
    });
});
