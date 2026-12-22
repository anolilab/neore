// @vitest-environment jsdom

/**
 * The media gallery: a tick adds the image to the composer's references (one list, the one a send reads), a stored prompt goes into
 * the composer marked (edited or not), the preview dialog's settings reach the composer only when the person takes them over, and a
 * running generation shows its prompt, its model and one cell per image.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
        // `plural(count, { one, other })`: the message itself, with `#` the count.
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)),
    };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id }, t };
        },
    };
});

const finished = [
    { id: "u1", parts: [{ text: "A lighthouse at dusk", type: "text" }], role: "user" },
    {
        id: "a1",
        metadata: { prompt: "A lighthouse at dusk, oil painting" },
        // A text part comes first, and the turn's second row holds the second image: the server names each image by its own row and its
        // place in it (`msg:r2:0`), which a count of this merged message's parts would get wrong. The blocked image has no id.
        parts: [
            { text: "Here you go", type: "text" },
            { mediaType: "image/png", referenceId: "msg:r1:0", type: "file", url: "https://x.test/a.png" },
            { mediaType: "image/webp", referenceId: "msg:r2:0", type: "file", url: "https://x.test/b.png" },
            { mediaType: "image/png", nsfwStatus: "blocked", type: "file", url: "https://x.test/c.png" },
        ],
        role: "assistant",
    },
];
const running = [
    ...finished,
    { id: "u2", parts: [{ text: "A red kite over the sea", type: "text" }], role: "user" },
    { id: "p1", model: "img-model", parts: [{ text: "__IMAGE_GENERATING__", type: "text" }], role: "assistant" },
];
const imageModel = { aspectRatios: ["1:1", "16:9"], id: "img-model", maxReferenceImages: 2, mode: "image", name: "Img Model" };

const harness = vi.hoisted(() => {
    return {
        /** The props the last `ImageGallery` render got. */
        galleryProps: undefined as
            | {
                  items: { id: string; selectable?: boolean }[];
                  maxSelections?: number;
                  onItemClick: (item: unknown) => void;
                  onSelectionChange?: (ids: string[]) => void;
                  selectedIds?: string[];
                  selectionEnabled?: boolean;
              }
            | undefined,
        isStreaming: false,
        messages: [] as unknown[],
        models: [] as unknown[],
    };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatIsStreaming: () => {
            return { isStreaming: harness.isStreaming };
        },
        useChatMessages: () => {
            return { messages: harness.messages };
        },
        useChatThread: () => {
            return { isNewThread: true, thread: undefined, threadId: undefined };
        },
    };
});

vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => harness.models };
});

// A native select stands in for the menu: its options are the values the dialog offers.
vi.mock("@neore/ui/components/select", () => {
    const Pass = ({ children }: { children?: ReactNode }) => children;

    return {
        Select: ({ children, onValueChange, value }: { children: ReactNode; onValueChange: (value: string) => void; value: string }) => (
            <select onChange={(event) => onValueChange(event.target.value)} value={value}>
                {children}
            </select>
        ),
        SelectContent: Pass,
        SelectItem: ({ value }: { value: string }) => <option value={value}>{value}</option>,
        SelectTrigger: () => null,
        SelectValue: () => null,
    };
});

vi.mock("@/features/chat/components/cinema-studio", () => {
    return { CinemaStudioControls: () => null };
});

// The grid and the preview dialog stand in as plain buttons: what is under test is the prompt they hand back.
vi.mock("@neore/ui/components/image-gallery", () => {
    return {
        ImageGallery: (props: {
            items: { id: string; selectable?: boolean }[];
            maxSelections?: number;
            onItemClick: (item: unknown) => void;
            onSelectionChange?: (ids: string[]) => void;
            selectedIds?: string[];
            selectionEnabled?: boolean;
        }) => {
            harness.galleryProps = props;

            // The tick as the real gallery makes it: the selection with this tile toggled, never past the cap.
            const toggle = (id: string) => {
                const selected = props.selectedIds ?? [];

                if (selected.includes(id)) {
                    props.onSelectionChange?.(selected.filter((other) => other !== id));
                } else if (selected.length < (props.maxSelections ?? 4)) {
                    props.onSelectionChange?.([...selected, id]);
                }
            };

            return props.items.map((item) => (
                <span key={item.id}>
                    <button onClick={() => props.onItemClick(item)} type="button">
                        {`Open ${item.id}`}
                    </button>
                    {props.selectionEnabled && item.selectable !== false && (
                        <button onClick={() => toggle(item.id)} type="button">
                            {`Tick ${item.id}`}
                        </button>
                    )}
                </span>
            ));
        },
        ImageGalleryKreaGrid: () => null,
    };
});

vi.mock("@neore/ui/components/media-preview-dialog", () => {
    const Pass = ({ children }: { children?: ReactNode }) => children;

    return {
        MediaPreviewDialog: ({ children, onOpenChange, open }: { children: ReactNode; onOpenChange: (open: boolean) => void; open: boolean }) =>
            open ? (
                <>
                    {children}
                    <button onClick={() => onOpenChange(false)} type="button">
                        Cancel
                    </button>
                </>
            ) : null,
        MediaPreviewDialogContent: Pass,
        // As the real footer: the submit button is there only when the dialog has an action to run.
        MediaPreviewDialogFooter: ({ children, onSubmit, submitLabel }: { children: ReactNode; onSubmit?: () => void; submitLabel: string }) => (
            <>
                {children}
                {onSubmit && (
                    <button onClick={onSubmit} type="button">
                        {submitLabel}
                    </button>
                )}
            </>
        ),
        MediaPreviewPanel: () => null,
        MediaPreviewSettingsPanel: Pass,
    };
});

const { default: MediaGalleryView } = await import("./media-gallery-view");
const { default: ComposerReferencesButton } = await import("./composer-references-button");

const REFERENCES_SELECTED = /references selected/;
const scrollIntoView = vi.fn();

beforeEach(() => {
    useChatUIStore.getState().reset();
    useModelStore.getState().resetGenerationSettings();
    useModelStore.setState({ newThreadMode: "image", selectedModel: "img-model" });
    harness.galleryProps = undefined;
    harness.isStreaming = false;
    harness.messages = finished;
    harness.models = [imageModel];
    scrollIntoView.mockClear();
    Element.prototype.scrollIntoView = scrollIntoView;
});

const selectAt = (index: number): HTMLSelectElement => {
    const select = screen.getAllByRole("combobox")[index] as HTMLElement | undefined;

    if (!select) {
        throw new Error(`No select at ${index}`);
    }

    return select as unknown as HTMLSelectElement;
};

const openFirstItem = () => {
    fireEvent.click(screen.getByRole("button", { name: "Open msg:r1:0" }));
};

describe("MediaGalleryView", () => {
    it("marks the composer's draft when an item's prompt is taken over, even after an edit", () => {
        render(<MediaGalleryView />);

        openFirstItem();
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "A lighthouse at dawn, oil painting" } });
        fireEvent.click(screen.getByRole("button", { name: "Use in composer" }));

        expect(useChatUIStore.getState().composerText).toBe("A lighthouse at dawn, oil painting");
        expect(useChatUIStore.getState().composerDraftFrom).toBe("galleryPrompt");
    });

    it("adds a ticked image to the composer's references as the server names it, in tick order", () => {
        render(<MediaGalleryView />);

        fireEvent.click(screen.getByRole("button", { name: "Tick msg:r2:0" }));
        fireEvent.click(screen.getByRole("button", { name: "Tick msg:r1:0" }));

        expect(useChatUIStore.getState().attachedReferences).toEqual([
            { id: "msg:r2:0", mimeType: "image/webp", url: "https://x.test/b.png" },
            { id: "msg:r1:0", mimeType: "image/png", url: "https://x.test/a.png" },
        ]);

        fireEvent.click(screen.getByRole("button", { name: "Tick msg:r2:0" }));

        expect(useChatUIStore.getState().attachedReferences.map((reference) => reference.id)).toEqual(["msg:r1:0"]);
    });

    it("offers a tick only on an image the server would take, and caps the ticks by the model's references", () => {
        render(<MediaGalleryView />);

        expect(harness.galleryProps?.selectionEnabled).toBe(true);
        expect(harness.galleryProps?.maxSelections).toBe(2);
        const refused = harness.galleryProps?.items.filter((item) => item.selectable === false) ?? [];

        expect(refused).toHaveLength(1);
        expect(refused[0]?.id.startsWith("msg:")).toBe(false);
        expect(screen.queryByRole("button", { name: `Tick ${refused[0]?.id}` })).toBeNull();

        // Past the cap whatever the gallery hands back: a picture the picker attached counts with the ticks.
        act(() => {
            useChatUIStore.getState().setAttachedReferences([{ id: "file:picked", mimeType: "image/png", url: "https://x.test/picked.png" }]);
        });
        act(() => {
            harness.galleryProps?.onSelectionChange?.(["file:picked", "msg:r1:0", "msg:r2:0"]);
        });

        expect(useChatUIStore.getState().attachedReferences.map((reference) => reference.id)).toEqual(["file:picked", "msg:r1:0"]);
    });

    it("writes nothing from a split pane that does not own the composer, and only the focused pane ticks", () => {
        render(
            <>
                <section aria-label="Other pane">
                    <MediaGalleryView composerActive={false} />
                </section>
                <section aria-label="Focused pane">
                    <MediaGalleryView />
                </section>
            </>,
        );

        const other = within(screen.getByRole("region", { name: "Other pane" }));
        const focused = within(screen.getByRole("region", { name: "Focused pane" }));

        // The store's references and settings are the focused pane's chat's: the other pane offers no tick, and no way to take a prompt.
        expect(other.queryByRole("button", { name: "Tick msg:r1:0" })).toBeNull();
        fireEvent.click(other.getByRole("button", { name: "Open msg:r1:0" }));

        expect(screen.queryAllByRole("button", { name: "Use in composer" })).toHaveLength(0);
        expect(useChatUIStore.getState().attachedReferences).toEqual([]);

        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        fireEvent.click(focused.getByRole("button", { name: "Tick msg:r1:0" }));

        expect(useChatUIStore.getState().attachedReferences.map((reference) => reference.id)).toEqual(["msg:r1:0"]);
        // The other pane shows no strip for the focused pane's references, and its Clear cannot wipe them.
        expect(other.queryByRole("button", { name: "Clear" })).toBeNull();
        expect(focused.getByRole("button", { name: "Clear" })).toBeTruthy();
    });

    it("offers no ticks where the model takes no references", () => {
        harness.models = [{ ...imageModel, maxReferenceImages: 0 }];
        render(<MediaGalleryView />);

        expect(harness.galleryProps?.selectionEnabled).toBe(false);
        expect(screen.queryByRole("button", { name: "Tick msg:r1:0" })).toBeNull();
    });

    it("shows a bar that counts the composer's references, so it cannot disagree with the composer's button", () => {
        useChatUIStore.getState().setAttachedReferences([{ id: "file:picked", mimeType: "image/png", url: "https://x.test/picked.png" }]);
        render(
            <>
                <MediaGalleryView />
                <ComposerReferencesButton maxReferenceImages={2} />
            </>,
        );

        expect(screen.getByText("1 of 2 references selected")).toBeTruthy();
        expect(screen.getByRole("button", { name: "1 of 2 reference attached" })).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Tick msg:r1:0" }));

        expect(screen.getByText("2 of 2 references selected")).toBeTruthy();
        expect(screen.getByRole("button", { name: "2 of 2 references attached" })).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Clear" }));

        expect(useChatUIStore.getState().attachedReferences).toEqual([]);
        expect(screen.queryByText(REFERENCES_SELECTED)).toBeNull();
    });

    it("offers the aspect ratios the composer offers for the model, and no others", () => {
        render(<MediaGalleryView />);

        openFirstItem();

        const aspect = selectAt(0);

        expect([...aspect.options].map((option) => option.value)).toEqual(["1:1", "16:9"]);
    });

    it("takes the dialog's settings over only when the person uses them in the composer", () => {
        render(<MediaGalleryView />);

        openFirstItem();

        fireEvent.change(selectAt(0), { target: { value: "16:9" } });
        fireEvent.change(selectAt(1), { target: { value: "hd" } });

        expect(useModelStore.getState().imageSettings).toMatchObject({ aspectRatio: "1:1", quality: "standard" });

        fireEvent.click(screen.getByRole("button", { name: "Use in composer" }));

        expect(useModelStore.getState().imageSettings).toMatchObject({ aspectRatio: "16:9", quality: "hd" });
    });

    it("leaves the composer's settings alone when the dialog is closed without using them", () => {
        render(<MediaGalleryView />);

        openFirstItem();
        fireEvent.change(selectAt(0), { target: { value: "16:9" } });
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        openFirstItem();

        expect(selectAt(0).value).toBe("1:1");
        expect(useModelStore.getState().imageSettings.aspectRatio).toBe("1:1");
    });

    describe("while an image is generated", () => {
        beforeEach(() => {
            harness.messages = running;
        });

        it("shows one cell per requested image, the prompt and the model", () => {
            useModelStore.getState().setImageSettings({ numImages: 2 });
            render(<MediaGalleryView />);

            expect(screen.getAllByTestId("pending-cell")).toHaveLength(2);
            expect(screen.getByText("A red kite over the sea")).toBeTruthy();
            expect(screen.getByText("Img Model")).toBeTruthy();
        });

        it("brings the pending cells into view once when the generation starts, not on later updates", () => {
            harness.messages = finished;

            const view = render(<MediaGalleryView />);

            expect(scrollIntoView).not.toHaveBeenCalled();

            harness.isStreaming = true;
            harness.messages = running;
            view.rerender(<MediaGalleryView />);

            expect(scrollIntoView).toHaveBeenCalledTimes(1);

            // The person scrolls away while it runs: later updates of the same run leave the view where they put it.
            harness.messages = [...running];
            view.rerender(<MediaGalleryView />);

            expect(scrollIntoView).toHaveBeenCalledTimes(1);
        });

        it("scrolls once per run: the pending state flipping off and on inside one run does not take the view back, a new run does", () => {
            harness.isStreaming = true;

            const view = render(<MediaGalleryView />);

            expect(scrollIntoView).toHaveBeenCalledTimes(1);

            // The stream ends before the placeholder row arrives, then the placeholder shows: the same run.
            harness.isStreaming = false;
            harness.messages = [...finished, running[2]];
            view.rerender(<MediaGalleryView />);
            harness.isStreaming = true;
            view.rerender(<MediaGalleryView />);
            harness.isStreaming = false;
            harness.messages = [...finished, running[2], running[3]];
            view.rerender(<MediaGalleryView />);

            expect(scrollIntoView).toHaveBeenCalledTimes(1);

            // The next prompt is a new run.
            harness.messages = [
                ...running,
                { id: "u3", parts: [{ text: "A green boat", type: "text" }], role: "user" },
                { id: "p2", model: "img-model", parts: [{ text: "__IMAGE_GENERATING__", type: "text" }], role: "assistant" },
            ];
            view.rerender(<MediaGalleryView />);

            expect(scrollIntoView).toHaveBeenCalledTimes(2);
        });
    });

    it("keeps the dialog's button usable while a reply streams: it only copies the prompt and settings to the composer", () => {
        harness.isStreaming = true;
        render(<MediaGalleryView />);
        openFirstItem();

        expect((screen.getByRole("button", { name: "Use in composer" }) as HTMLButtonElement).disabled).toBe(false);
        expect(screen.getAllByRole("combobox").every((select) => !(select as unknown as HTMLSelectElement).disabled)).toBe(true);
    });

    it("keeps no drafted ratio the composer's model no longer supports, as the composer does when the model changes", () => {
        harness.models = [imageModel, { ...imageModel, aspectRatios: ["1:1", "3:4"], id: "other-model" }];
        render(<MediaGalleryView />);
        openFirstItem();
        fireEvent.change(selectAt(0), { target: { value: "16:9" } });
        act(() => {
            useModelStore.setState({ selectedModel: "other-model" });
        });
        fireEvent.click(screen.getByRole("button", { name: "Use in composer" }));

        expect(useModelStore.getState().imageSettings.aspectRatio).toBe("1:1");
    });
});
