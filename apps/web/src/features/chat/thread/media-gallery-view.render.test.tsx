// @vitest-environment jsdom

/**
 * The media gallery: a tick adds the image to the composer's references (one list, the one a send reads), a stored prompt goes into
 * the composer marked (edited or not), the preview dialog's settings reach the composer only when the person takes them over, and a
 * running generation shows its prompt, its model and one cell per image.
 */
import { MAX_PROMPT_CHARS } from "@neore/ai/constants";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";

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
        /** The chat's own error banner, when it shows one. */
        chatError: undefined as Error | undefined,
        isStreaming: false,
        /** The model of the run this tab has just sent, until its row settles. */
        mediaRunModel: undefined as string | undefined,
        messages: [] as unknown[],
        /** The chat's permission mode is being saved: the composer is locked meanwhile. */
        modeSaving: false,
        models: [] as unknown[],
        offline: false,
        secretGuard: false,
        threadId: undefined as string | undefined,
        regenerate: vi.fn(async () => true as boolean | undefined),
        sendMessage: vi.fn(
            async (..._arguments: unknown[]) =>
                ({ refused: false, started: true }) as { failure?: string; refused: boolean; signIn?: boolean; started: boolean },
        ),
    };
});

vi.mock("./composer-permission-mode", () => {
    return { usePermissionModeSaving: () => harness.modeSaving };
});
vi.mock("@/features/connection/hooks/use-connection", () => {
    return { useConnectionView: () => (harness.offline ? "offline" : "online") };
});
vi.mock("@/lib/analytics/posthog-client", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/analytics/posthog-client")>()), useFeatureFlagEnabled: () => harness.secretGuard };
});
const toast = vi.hoisted(() => {
    return { showError: vi.fn(), showInfo: vi.fn() };
});

vi.mock("@/lib/toast", () => toast);

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatActions: () => {
            return { sendMessage: harness.sendMessage };
        },
        useChatError: () => {
            return { error: harness.chatError, regenerate: harness.regenerate };
        },
        useChatIsStreaming: () => {
            return { isStreaming: harness.isStreaming, mediaRunModel: harness.mediaRunModel };
        },
        useChatMessages: () => {
            return { messages: harness.messages };
        },
        useChatThread: () => {
            return {
                isNewThread: harness.threadId === undefined,
                thread: harness.threadId === undefined ? undefined : { mode: "image" },
                threadId: harness.threadId,
            };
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
        MediaPreviewDialogMoreActions: Pass,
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

/** A random-looking key assembled at runtime, so no literal here reads as a real credential (as `composer-input.secret-guard.render.test.tsx`). */
const SECRET = ["sk", "-", Array.from({ length: 40 }, (_, index) => "aZ3kQ9xLm2Pw7RtY5vB8nC1dF6gH4jUe0sXoI"[(index * 7) % 37]).join("")].join("");
const scrollIntoView = vi.fn();

beforeEach(() => {
    useChatUIStore.getState().reset();
    useModelStore.getState().resetGenerationSettings();
    useModelStore.setState({ newThreadMode: "image", selectedModel: "img-model" });
    harness.galleryProps = undefined;
    harness.isStreaming = false;
    harness.offline = false;
    harness.secretGuard = false;
    harness.chatError = undefined;
    harness.mediaRunModel = undefined;
    harness.modeSaving = false;
    harness.regenerate.mockClear();
    harness.threadId = undefined;
    usePromptQueueStore.setState({ offlineHolds: {}, queues: {} });
    harness.sendMessage.mockClear();
    harness.sendMessage.mockResolvedValue({ refused: false, started: true });
    harness.messages = finished;
    harness.models = [imageModel];
    scrollIntoView.mockClear();
    Element.prototype.scrollIntoView = scrollIntoView;
});

const comboAt = (index: number): HTMLElement => {
    const select = screen.getAllByRole("combobox")[index] as HTMLElement | undefined;

    if (!select) {
        throw new Error(`No select at ${index}`);
    }

    return select;
};

const selectAt = (index: number): HTMLSelectElement => comboAt(index) as unknown as HTMLSelectElement;

const openFirstItem = () => {
    fireEvent.click(screen.getByRole("button", { name: "Open msg:r1:0" }));
};

describe("MediaGalleryView", () => {
    it("marks the composer's draft when an item's prompt is taken over, even after an edit", async () => {
        const user = userEvent.setup();

        render(<MediaGalleryView />);

        openFirstItem();
        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "A lighthouse at dawn, oil painting");
        await user.click(screen.getByRole("button", { name: "Use in composer" }));

        expect(useChatUIStore.getState().composerText).toBe("A lighthouse at dawn, oil painting");
        expect(useChatUIStore.getState().composerDraftFrom).toBe("galleryPrompt");
    });

    it("adds a ticked image to the composer's references as the server names it, in tick order", async () => {
        const user = userEvent.setup();

        render(<MediaGalleryView />);

        await user.click(screen.getByRole("button", { name: "Tick msg:r2:0" }));
        await user.click(screen.getByRole("button", { name: "Tick msg:r1:0" }));

        expect(useChatUIStore.getState().attachedReferences).toEqual([
            { id: "msg:r2:0", mimeType: "image/webp", url: "https://x.test/b.png" },
            { id: "msg:r1:0", mimeType: "image/png", url: "https://x.test/a.png" },
        ]);

        await user.click(screen.getByRole("button", { name: "Tick msg:r2:0" }));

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

    it("writes nothing from a split pane that does not own the composer, and only the focused pane ticks", async () => {
        const user = userEvent.setup();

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
        await user.click(other.getByRole("button", { name: "Open msg:r1:0" }));

        expect(screen.queryAllByRole("button", { name: "Use in composer" })).toHaveLength(0);
        expect(useChatUIStore.getState().attachedReferences).toEqual([]);

        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await user.click(focused.getByRole("button", { name: "Tick msg:r1:0" }));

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

    it("shows a bar that counts the composer's references, so it cannot disagree with the composer's button", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setAttachedReferences([{ id: "file:picked", mimeType: "image/png", url: "https://x.test/picked.png" }]);
        render(
            <>
                <MediaGalleryView />
                <ComposerReferencesButton maxReferenceImages={2} />
            </>,
        );

        expect(screen.getByText("1 of 2 references selected")).toBeTruthy();
        expect(screen.getByRole("button", { name: "1 of 2 reference attached" })).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Tick msg:r1:0" }));

        expect(screen.getByText("2 of 2 references selected")).toBeTruthy();
        expect(screen.getByRole("button", { name: "2 of 2 references attached" })).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Clear" }));

        expect(useChatUIStore.getState().attachedReferences).toEqual([]);
        expect(screen.queryByText(REFERENCES_SELECTED)).toBeNull();
    });

    it("offers the aspect ratios the composer offers for the model, and no others", () => {
        render(<MediaGalleryView />);

        openFirstItem();

        const aspect = selectAt(0);

        expect([...aspect.options].map((option) => option.value)).toEqual(["1:1", "16:9"]);
    });

    it("takes the dialog's settings over only when the person uses them in the composer", async () => {
        const user = userEvent.setup();

        render(<MediaGalleryView />);

        openFirstItem();

        await user.selectOptions(comboAt(0), "16:9");
        await user.selectOptions(comboAt(1), "hd");

        expect(useModelStore.getState().imageSettings).toMatchObject({ aspectRatio: "1:1", quality: "standard" });

        await user.click(screen.getByRole("button", { name: "Use in composer" }));

        expect(useModelStore.getState().imageSettings).toMatchObject({ aspectRatio: "16:9", quality: "hd" });
    });

    it("leaves the composer's settings alone when the dialog is closed without using them", async () => {
        const user = userEvent.setup();

        render(<MediaGalleryView />);

        openFirstItem();
        await user.selectOptions(comboAt(0), "16:9");
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        openFirstItem();

        expect(selectAt(0).value).toBe("1:1");
        expect(useModelStore.getState().imageSettings.aspectRatio).toBe("1:1");
    });

    describe("after a run was stopped", () => {
        const stoppedRun = [
            ...finished,
            running[2],
            {
                id: "p1",
                model: "img-model",
                parts: [{ providerMetadata: { neoreMedia: { numImages: 2, stopped: true } }, text: "*Stopped*", type: "text" }],
                role: "assistant",
            },
        ];

        it("shows it as stopped, not as running and not as an error", () => {
            harness.messages = stoppedRun;
            render(<MediaGalleryView />);

            expect(screen.getByTestId("run-stopped").textContent).toBe("Image generation stopped");
            expect(screen.queryAllByTestId("pending-cell")).toHaveLength(0);
            expect(screen.queryByRole("alert")).toBeNull();
        });

        it("shows nothing once a newer prompt has been sent", () => {
            harness.messages = [...stoppedRun, { id: "u3", parts: [{ text: "A green boat", type: "text" }], role: "user" }];
            render(<MediaGalleryView />);

            expect(screen.getByTestId("run-stopped").textContent).toBe("");
        });
    });

    describe("after a run failed", () => {
        const failedRun = [
            ...finished,
            running[2],
            {
                error: "You've reached your daily image generation limit.",
                id: "p1",
                model: "img-model",
                parts: [{ text: "*Image generation failed: x*", type: "text" }],
                role: "assistant",
                status: "failed",
            },
        ];

        it("shows why, from the failed reply the server left, and offers Retry: a reload shows the failure the in-session error showed", async () => {
            const user = userEvent.setup();

            harness.messages = failedRun;
            render(<MediaGalleryView />);

            expect(screen.getByTestId("run-failed").textContent).toContain("Image generation failed");
            expect(screen.getByTestId("run-failed").textContent).toContain("You've reached your daily image generation limit.");

            await user.click(screen.getByRole("button", { name: "Retry" }));

            expect(harness.regenerate).toHaveBeenCalledOnce();
        });

        it("adds no second error while the chat's own error banner shows the failure: the reply arriving next to it is not told twice", () => {
            harness.messages = failedRun;
            harness.chatError = new Error("the run could not start");
            render(<MediaGalleryView />);

            expect(screen.queryByTestId("run-failed")).toBeNull();
        });

        it("shows nothing for a failure the person has moved past with a newer prompt, nor while a run is on its way", () => {
            harness.messages = [...failedRun, { id: "u3", parts: [{ text: "A green boat", type: "text" }], role: "user" }];
            const view = render(<MediaGalleryView />);

            expect(screen.queryByTestId("run-failed")).toBeNull();

            harness.messages = failedRun;
            harness.isStreaming = true;
            view.rerender(<MediaGalleryView />);

            expect(screen.queryByTestId("run-failed")).toBeNull();
        });

        it("sends a failed dialog run again as it was made (the tile's model, references and settings), not as a plain regenerate of the chat's model", async () => {
            const user = userEvent.setup();

            harness.models = [imageModel, { aspectRatios: ["1:1", "16:9"], id: "tile-model", maxReferenceImages: 3, mode: "image", name: "Tile Model" }];
            harness.messages = [
                finished[0],
                { ...finished[1], mediaRun: { aspectRatio: "16:9", model: "tile-model", numImages: 4, referenceIds: ["msg:r2:0"], seed: 7 } },
            ];
            const view = render(<MediaGalleryView />);

            openFirstItem();
            await user.click(screen.getByRole("button", { name: "Run again" }));
            await waitFor(() => expect(harness.sendMessage).toHaveBeenCalledOnce());

            const first = harness.sendMessage.mock.calls[0] as [string, undefined, { media: Record<string, unknown> }];

            // The run fails: the server left its failed reply after the new prompt.
            harness.messages = [
                ...harness.messages,
                { id: "u9", parts: [{ text: first[0], type: "text" }], role: "user" },
                {
                    error: "The check could not be made.",
                    id: "f9",
                    model: "tile-model",
                    parts: [{ text: "*failed*", type: "text" }],
                    role: "assistant",
                    status: "failed",
                },
            ];
            view.rerender(<MediaGalleryView />);
            harness.sendMessage.mockClear();
            await user.click(screen.getByRole("button", { name: "Retry" }));

            await waitFor(() => expect(harness.sendMessage).toHaveBeenCalledOnce());
            expect(harness.sendMessage.mock.calls[0]?.[0]).toBe(first[0]);
            expect(harness.sendMessage.mock.calls[0]?.[2]).toEqual(first[2]);
            expect((harness.sendMessage.mock.calls[0]?.[2] as { media: unknown }).media).toMatchObject({
                mode: "image",
                model: "tile-model",
                references: [{ id: "msg:r2:0" }],
            });
            expect(harness.regenerate).not.toHaveBeenCalled();
        });

        it("retries a failed composer run, which the dialog did not make, as a regenerate", async () => {
            const user = userEvent.setup();

            harness.messages = failedRun;
            render(<MediaGalleryView />);
            await user.click(screen.getByRole("button", { name: "Retry" }));

            expect(harness.regenerate).toHaveBeenCalledOnce();
            expect(harness.sendMessage).not.toHaveBeenCalled();
        });

        it("is a status, not an alert (a stored failure is not announced each time the chat opens), and its Retry is a 44px target on touch", () => {
            harness.messages = failedRun;
            render(<MediaGalleryView />);

            expect(screen.getByTestId("run-failed").getAttribute("role")).toBe("status");
            expect(screen.getByRole("button", { name: "Retry" }).className).toContain("any-pointer-coarse:min-h-11");
        });

        it("offers no Retry in a split pane that does not own the composer", () => {
            harness.messages = failedRun;
            render(<MediaGalleryView composerActive={false} />);

            expect(screen.getByTestId("run-failed")).toBeTruthy();
            expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
        });
    });

    describe("while an image is generated", () => {
        beforeEach(() => {
            harness.messages = running;
        });

        const stamped = (numberImages: number) => [
            ...finished,
            running[2],
            {
                id: "p1",
                model: "img-model",
                parts: [{ providerMetadata: { neoreMedia: { numImages: numberImages } }, text: "__IMAGE_GENERATING__", type: "text" }],
                role: "assistant",
            },
        ];

        it("shows one cell per image the run asked for, the prompt and the model", () => {
            harness.messages = stamped(2);
            render(<MediaGalleryView />);

            expect(screen.getAllByTestId("pending-cell")).toHaveLength(2);
            expect(screen.getByText("A red kite over the sea")).toBeTruthy();
            expect(screen.getByText("Img Model")).toBeTruthy();
        });

        it("takes the count from the run's request, not the composer's setting: changing the setting mid-run changes no cell", () => {
            useModelStore.getState().setImageSettings({ numImages: 4 });
            harness.messages = stamped(2);

            const view = render(<MediaGalleryView />);

            expect(screen.getAllByTestId("pending-cell")).toHaveLength(2);

            act(() => {
                useModelStore.getState().setImageSettings({ numImages: 3 });
            });
            view.rerender(<MediaGalleryView />);

            expect(screen.getAllByTestId("pending-cell")).toHaveLength(2);
        });

        it("shows one cell for a placeholder written before the count was recorded, whatever the composer says", () => {
            useModelStore.getState().setImageSettings({ numImages: 4 });
            render(<MediaGalleryView />);

            expect(screen.getAllByTestId("pending-cell")).toHaveLength(1);
        });

        it("before the placeholder arrives, holds the count the composer had when the run began", () => {
            useModelStore.getState().setImageSettings({ numImages: 2 });
            harness.messages = [...finished, running[2]];
            harness.isStreaming = true;

            const view = render(<MediaGalleryView />);

            expect(screen.getAllByTestId("pending-cell")).toHaveLength(2);

            act(() => {
                useModelStore.getState().setImageSettings({ numImages: 4 });
            });
            view.rerender(<MediaGalleryView />);

            expect(screen.getAllByTestId("pending-cell")).toHaveLength(2);

            // The placeholder arrives with the run's own count.
            harness.messages = stamped(2);
            view.rerender(<MediaGalleryView />);

            expect(screen.getAllByTestId("pending-cell")).toHaveLength(2);
        });

        it("names the model the send used on the skeleton before any server row exists, and the placeholder's own once it does", () => {
            harness.messages = [...finished, running[2]];
            harness.isStreaming = true;
            harness.mediaRunModel = "img-model";

            const view = render(<MediaGalleryView />);

            expect(screen.getByText("Img Model")).toBeTruthy();

            harness.messages = stamped(2);
            view.rerender(<MediaGalleryView />);

            expect(screen.getAllByText("Img Model")).toHaveLength(1);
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

    describe("the dialog's runs", () => {
        const runAgain = () => screen.getByRole("button", { name: "Run again" });
        const editAndRun = () => screen.getByRole("button", { name: "Edit and run" });
        const sentOptions = () =>
            harness.sendMessage.mock.calls[0]?.[2] as { media: { imageSettings?: Record<string, unknown>; references?: { id: string }[] } };

        it("runs the item's own prompt again, with the dialog's settings, and closes the dialog once it started", async () => {
            const user = userEvent.setup();

            render(<MediaGalleryView />);
            openFirstItem();
            await user.selectOptions(comboAt(0), "16:9");
            await user.click(runAgain());

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledWith("A lighthouse at dusk, oil painting", undefined, {
                    // The stored prompt is not all the person's own words, run again or edited, as when it goes to the composer.
                    draftFrom: "galleryPrompt",
                    media: { imageSettings: expect.objectContaining({ aspectRatio: "16:9" }), mode: "image", references: [], videoSettings: undefined },
                });
            });
            await waitFor(() => {
                expect(screen.queryByRole("button", { name: "Edit and run" })).toBeNull();
            });
        });

        it("runs the edited prompt with the edited settings, and writes neither into the composer", async () => {
            const user = userEvent.setup();

            render(<MediaGalleryView />);
            openFirstItem();
            await user.clear(screen.getByRole("textbox"));
            await user.type(screen.getByRole("textbox"), "A lighthouse at dawn");
            await user.selectOptions(comboAt(0), "16:9");
            await user.click(editAndRun());

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledOnce();
            });

            expect(harness.sendMessage.mock.calls[0]?.[0]).toBe("A lighthouse at dawn");
            expect(sentOptions().media.imageSettings).toMatchObject({ aspectRatio: "16:9" });
            expect(useModelStore.getState().imageSettings.aspectRatio).toBe("1:1");
            expect(useChatUIStore.getState().composerText).toBe("");
        });

        it("carries the references ticked in the composer, leaving the list as it is", async () => {
            const user = userEvent.setup();

            render(<MediaGalleryView />);
            await user.click(screen.getByRole("button", { name: "Tick msg:r1:0" }));
            openFirstItem();
            await user.click(runAgain());

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledOnce();
            });

            expect(sentOptions().media.references?.map((reference) => reference.id)).toEqual(["msg:r1:0"]);
            expect(useChatUIStore.getState().attachedReferences.map((reference) => reference.id)).toEqual(["msg:r1:0"]);
        });

        it("queues the run behind a reply or an earlier run that is on its way, as the composer queues a follow-up, and says so on the page", async () => {
            const user = userEvent.setup();

            harness.threadId = "thread-1";
            harness.isStreaming = true;
            render(<MediaGalleryView />);
            openFirstItem();

            expect((runAgain() as HTMLButtonElement).disabled).toBe(false);
            // Said in words on the page, in a live region that is always there, not only in a tooltip.
            expect(screen.getByTestId("run-queued").textContent).toBe("Runs after the current reply.");
            expect(screen.getByTestId("run-queued").getAttribute("aria-live")).toBe("polite");

            await user.click(runAgain());

            // Not sent now: it is in the thread's queue, with what the dialog held, and the dialog is closed.
            expect(harness.sendMessage).not.toHaveBeenCalled();
            await waitFor(() => expect(screen.queryByRole("button", { name: "Edit and run" })).toBeNull());

            const [queued] = usePromptQueueStore.getState().queues["thread-1"]?.items ?? [];

            expect(queued).toMatchObject({
                draftFrom: "galleryPrompt",
                media: { imageSettings: expect.objectContaining({ aspectRatio: "1:1" }), mode: "image", references: [], videoSettings: undefined },
                text: "A lighthouse at dusk, oil painting",
            });
            expect(queued?.steer).toBeUndefined();
            // The composer's own draft and references are untouched by it.
            expect(useChatUIStore.getState().composerText).toBe("");
        });

        it("sends nothing while an earlier generation is on its way, in a chat with no queue to join: its placeholder row is pending, as after a reload", async () => {
            const user = userEvent.setup();

            harness.messages = running;
            render(<MediaGalleryView />);
            openFirstItem();

            expect((runAgain() as HTMLButtonElement).disabled).toBe(true);
            expect((editAndRun() as HTMLButtonElement).disabled).toBe(true);
            await user.click(runAgain());
            expect(harness.sendMessage).not.toHaveBeenCalled();
        });

        it("queues a run pressed while an earlier one is still generating after a reload (no session-local wait holds the chat's streaming flag), and starts no second job", async () => {
            const user = userEvent.setup();

            harness.threadId = "thread-1";
            harness.messages = running;
            harness.isStreaming = false;
            render(<MediaGalleryView />);
            openFirstItem();
            await user.click(runAgain());

            expect(harness.sendMessage).not.toHaveBeenCalled();
            expect(usePromptQueueStore.getState().queues["thread-1"]?.items).toHaveLength(1);
        });

        it("waits while the composer is locked (the chat's permission mode is being saved), as the composer does", () => {
            harness.modeSaving = true;
            render(<MediaGalleryView />);
            openFirstItem();

            expect((runAgain() as HTMLButtonElement).disabled).toBe(true);
        });

        it("waits where the chat has no queue to join (a new chat), as the composer does: the buttons are off", () => {
            harness.isStreaming = true;
            render(<MediaGalleryView />);
            openFirstItem();

            expect((runAgain() as HTMLButtonElement).disabled).toBe(true);
            expect((editAndRun() as HTMLButtonElement).disabled).toBe(true);
        });

        it("queues what it was configured with, so a later change of the composer does not reach it", async () => {
            const user = userEvent.setup();

            harness.threadId = "thread-1";
            harness.isStreaming = true;
            harness.models = [imageModel, { ...imageModel, id: "other-model", name: "Other Model" }];
            render(<MediaGalleryView />);
            await user.click(screen.getByRole("button", { name: "Tick msg:r1:0" }));
            openFirstItem();
            await user.click(runAgain());

            act(() => {
                useModelStore.setState({ selectedModel: "other-model" });
                useChatUIStore.getState().setAttachedReferences([]);
            });

            const [queued] = usePromptQueueStore.getState().queues["thread-1"]?.items ?? [];

            expect(queued?.media?.references.map((reference) => reference.id)).toEqual(["msg:r1:0"]);
        });

        it("sends nothing offline, and keeps the dialog open with its edits", async () => {
            const user = userEvent.setup();

            harness.offline = true;
            render(<MediaGalleryView />);
            openFirstItem();
            await user.click(runAgain());

            expect(harness.sendMessage).not.toHaveBeenCalled();
            expect(editAndRun()).toBeTruthy();
        });

        it("sends nothing while the composer is submitting, and refuses an empty prompt", async () => {
            const user = userEvent.setup();

            render(<MediaGalleryView />);
            openFirstItem();
            fireEvent.change(screen.getByRole("textbox"), { target: { value: " ".repeat(3) } });

            expect((editAndRun() as HTMLButtonElement).disabled).toBe(true);

            await user.clear(screen.getByRole("textbox"));
            await user.type(screen.getByRole("textbox"), "A kite");
            useChatUIStore.getState().setIsSubmitting(true);
            await user.click(editAndRun());

            expect(harness.sendMessage).not.toHaveBeenCalled();
        });

        it("does not send an edited prompt that looks like a secret, says so inline, and sends it once the secret is gone", async () => {
            const user = userEvent.setup();

            harness.secretGuard = true;
            render(<MediaGalleryView />);
            openFirstItem();
            fireEvent.change(screen.getByRole("textbox"), { target: { value: `draw it with ${SECRET}` } });

            expect(screen.getByRole("alert").textContent).toBe("This prompt looks like it contains a secret. Remove it to run.");
            expect((editAndRun() as HTMLButtonElement).disabled).toBe(true);

            await user.click(editAndRun());

            expect(harness.sendMessage).not.toHaveBeenCalled();

            await user.clear(screen.getByRole("textbox"));
            await user.type(screen.getByRole("textbox"), "draw it by the sea");

            expect(screen.queryByRole("alert")).toBeNull();

            await user.click(editAndRun());

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledOnce();
            });

            expect(harness.sendMessage.mock.calls[0]?.[0]).toBe("draw it by the sea");
        });

        it("does not hold a prompt for a secret when the composer's own guard is off", async () => {
            const user = userEvent.setup();

            render(<MediaGalleryView />);
            openFirstItem();
            fireEvent.change(screen.getByRole("textbox"), { target: { value: `draw it with ${SECRET}` } });
            await user.click(editAndRun());

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledOnce();
            });
        });

        it("refuses a prompt past the composer's own limit", () => {
            render(<MediaGalleryView />);
            openFirstItem();
            fireEvent.change(screen.getByRole("textbox"), { target: { value: "a".repeat(MAX_PROMPT_CHARS + 1) } });

            expect((editAndRun() as HTMLButtonElement).disabled).toBe(true);
        });

        it("keeps the dialog open when the send did not start (a sign-in is asked, or it failed)", async () => {
            const user = userEvent.setup();

            harness.sendMessage.mockResolvedValue({ refused: false, signIn: true, started: false });
            render(<MediaGalleryView />);
            openFirstItem();
            await user.click(runAgain());

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledOnce();
            });

            expect(editAndRun()).toBeTruthy();
            expect(useChatUIStore.getState().composerText).toBe("");
        });

        it("presses once: a second press while the first is starting sends nothing more", async () => {
            const user = userEvent.setup();

            // The send is still starting when the second press comes: it answers only when the test lets it.
            const gate = { open: (_outcome: { refused: boolean; started: boolean }): void => undefined };

            harness.sendMessage.mockImplementation(
                async () =>
                    await new Promise<{ refused: boolean; started: boolean }>((resolve) => {
                        gate.open = resolve;
                    }),
            );
            render(<MediaGalleryView />);
            openFirstItem();
            await user.click(runAgain());

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledOnce();
            });

            await user.click(editAndRun());

            expect(harness.sendMessage).toHaveBeenCalledOnce();

            gate.open({ refused: false, started: true });

            await waitFor(() => {
                expect(screen.queryByRole("button", { name: "Edit and run" })).toBeNull();
            });
        });

        it("offers no run in a split pane that does not own the composer: its settings and references are the focused chat's", () => {
            render(<MediaGalleryView composerActive={false} />);
            openFirstItem();

            expect(screen.queryByRole("button", { name: "Run again" })).toBeNull();
            expect(screen.queryByRole("button", { name: "Edit and run" })).toBeNull();
        });

        it("says what will run: the chat's current model and the references ticked in the composer, and follows both", async () => {
            const user = userEvent.setup();

            harness.models = [imageModel, { ...imageModel, id: "other-model", name: "Other Model" }];
            render(<MediaGalleryView />);
            openFirstItem();

            expect(screen.getByTestId("run-summary").textContent).toBe("Runs with Img Model.");

            await user.click(screen.getByRole("button", { name: "Tick msg:r1:0" }));

            expect(screen.getByTestId("run-summary").textContent).toBe("Runs with Img Model and 1 reference(s) from the composer.");

            act(() => {
                useModelStore.setState({ selectedModel: "other-model" });
            });

            expect(screen.getByTestId("run-summary").textContent).toContain("Runs with Other Model");
        });

        it("does not say it in a pane that has no run to offer", () => {
            render(<MediaGalleryView composerActive={false} />);
            openFirstItem();

            expect(screen.queryByTestId("run-summary")).toBeNull();
        });

        it("still offers to use the prompt in the composer, as a second choice", () => {
            render(<MediaGalleryView />);
            openFirstItem();

            expect(screen.getByRole("button", { name: "Use in composer" })).toBeTruthy();
        });
    });

    describe("a tile whose run is on record", () => {
        const tileModel = { aspectRatios: ["1:1", "16:9"], id: "tile-model", maxReferenceImages: 3, mode: "image", name: "Tile Model" };
        const withRecord = (mediaRun: Record<string, unknown>) => [finished[0], { ...finished[1], mediaRun }];
        const recorded = { aspectRatio: "16:9", model: "tile-model", numImages: 2, referenceIds: ["msg:r2:0"], seed: 7 };
        const sent = () =>
            harness.sendMessage.mock.calls[0]?.[2] as {
                media: { imageSettings?: Record<string, unknown>; model?: string; references: { id: string; url: string }[] };
            };

        beforeEach(() => {
            harness.models = [imageModel, tileModel];
        });

        it("runs again with the tile's own model, references and settings, not the chat's current model or the composer's ticked references", async () => {
            const user = userEvent.setup();

            harness.messages = withRecord(recorded);
            render(<MediaGalleryView />);
            // The composer holds another image, and the chat is on another model.
            await user.click(screen.getByRole("button", { name: "Tick msg:r1:0" }));
            openFirstItem();
            await user.click(screen.getByRole("button", { name: "Run again" }));

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledOnce();
            });

            expect(sent().media.model).toBe("tile-model");
            expect(sent().media.references).toEqual([{ id: "msg:r2:0", mimeType: "image/webp", url: "https://x.test/b.png" }]);
            expect(sent().media.imageSettings).toMatchObject({ aspectRatio: "16:9", numImages: 2, seed: 7 });
            // The composer's list is left as it was.
            expect(useChatUIStore.getState().attachedReferences.map((reference) => reference.id)).toEqual(["msg:r1:0"]);
        });

        it("says so: the tile's model and how many references come from this image", () => {
            harness.messages = withRecord(recorded);
            render(<MediaGalleryView />);
            openFirstItem();

            expect(screen.getByTestId("run-summary").textContent).toBe("Runs with Tile Model and 1 reference(s) from this image.");
        });

        it("says only the model for a run that had no references", () => {
            harness.messages = withRecord({ model: "tile-model" });
            render(<MediaGalleryView />);
            openFirstItem();

            expect(screen.getByTestId("run-summary").textContent).toBe("Runs with Tile Model.");
        });

        it("leaves out a library reference it cannot rebuild, and says how many", async () => {
            const user = userEvent.setup();

            harness.messages = withRecord({ ...recorded, referenceIds: ["msg:r2:0", "file:f1"] });
            render(<MediaGalleryView />);
            openFirstItem();

            expect(screen.getByTestId("run-summary-unavailable").textContent).toBe("1 reference(s) of this image are not available here and are left out.");

            await user.click(screen.getByRole("button", { name: "Run again" }));

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledOnce();
            });

            expect(sent().media.references.map((reference) => reference.id)).toEqual(["msg:r2:0"]);
        });

        it("keeps the tile's drafted ratio and offers the tile's model's own ratios", () => {
            harness.models = [imageModel, { ...tileModel, aspectRatios: ["1:1", "3:4"] }];
            harness.messages = withRecord({ model: "tile-model" });
            render(<MediaGalleryView />);
            openFirstItem();

            expect([...selectAt(0).options].map((option) => option.value)).toEqual(["1:1", "3:4"]);
        });

        it("shows the server's answer in the dialog when a recorded image is gone, and keeps the dialog open", async () => {
            const user = userEvent.setup();

            harness.sendMessage.mockResolvedValue({
                failure: "A reference image is no longer available. Remove it and try again.",
                refused: false,
                started: false,
            });
            harness.messages = withRecord({ model: "tile-model", referenceIds: ["msg:deleted:0"] });
            render(<MediaGalleryView />);
            openFirstItem();
            await user.click(screen.getByRole("button", { name: "Run again" }));

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledOnce();
            });

            expect(sent().media.references.map((reference) => reference.id)).toEqual(["msg:deleted:0"]);
            expect(toast.showError).toHaveBeenCalledWith("A reference image is no longer available. Remove it and try again.");
            expect(screen.getByRole("button", { name: "Edit and run" })).toBeTruthy();
        });

        it("falls back to the chat's model and its caps when the tile's model is no longer offered, and says so", async () => {
            const user = userEvent.setup();

            harness.messages = withRecord({ ...recorded, model: "retired-model", referenceIds: ["msg:r2:0", "msg:r1:0"] });
            render(<MediaGalleryView />);
            openFirstItem();

            expect(screen.getByTestId("run-summary-fallback").textContent).toBe("This image's model is no longer available: the chat's model is used.");
            expect(screen.getByTestId("run-summary").textContent).toContain("Runs with Img Model and 2 reference(s) from this image.");

            await user.click(screen.getByRole("button", { name: "Run again" }));

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledOnce();
            });

            // The stale id is never sent: the run goes on the chat's model, with its reference cap and its ratios.
            expect(sent().media).not.toHaveProperty("model");
            expect(sent().media.imageSettings).toMatchObject({ aspectRatio: "16:9" });
        });

        it("keeps the record's values as the dialog's defaults only: using the dialog in the composer writes just what the person changed, never the tile's seed", async () => {
            const user = userEvent.setup();

            harness.messages = withRecord(recorded);
            render(<MediaGalleryView />);
            openFirstItem();

            expect(selectAt(0).value).toBe("16:9");

            await user.click(screen.getByRole("button", { name: "Use in composer" }));

            expect(useModelStore.getState().imageSettings.seed).toBeUndefined();
            expect(useModelStore.getState().imageSettings.numImages).not.toBe(2);
            expect(useModelStore.getState().imageSettings.aspectRatio).toBe("1:1");
        });

        it("writes the ratio the person picked in the dialog, and only that", async () => {
            const user = userEvent.setup();

            harness.messages = withRecord(recorded);
            render(<MediaGalleryView />);
            openFirstItem();
            await user.selectOptions(comboAt(0), "1:1");
            await user.click(screen.getByRole("button", { name: "Use in composer" }));

            expect(useModelStore.getState().imageSettings.aspectRatio).toBe("1:1");
            expect(useModelStore.getState().imageSettings.seed).toBeUndefined();
        });

        it("counts what the model's cap leaves out in the line, so it is true: the run says 1 and 2 are left out", async () => {
            harness.models = [imageModel, { ...tileModel, maxReferenceImages: 1 }];
            harness.messages = withRecord({ ...recorded, referenceIds: ["msg:r1:0", "msg:r2:0", "msg:r3:0"] });
            render(<MediaGalleryView />);
            openFirstItem();

            expect(screen.getByTestId("run-summary").textContent).toContain("Runs with Tile Model and 1 reference(s) from this image.");
            expect(screen.getByTestId("run-summary-unavailable").textContent).toBe("2 reference(s) of this image are not available here and are left out.");
        });

        it("falls back for a tile with no record: the chat's current model and the composer's ticked references, said in the old words, with no model sent", async () => {
            const user = userEvent.setup();

            harness.messages = finished;
            render(<MediaGalleryView />);
            await user.click(screen.getByRole("button", { name: "Tick msg:r1:0" }));
            openFirstItem();

            expect(screen.getByTestId("run-summary").textContent).toBe("Runs with Img Model and 1 reference(s) from the composer.");

            await user.click(screen.getByRole("button", { name: "Run again" }));

            await waitFor(() => {
                expect(harness.sendMessage).toHaveBeenCalledOnce();
            });

            expect(sent().media).not.toHaveProperty("model");
            expect(sent().media.references.map((reference) => reference.id)).toEqual(["msg:r1:0"]);
        });
    });

    it("keeps the dialog's button usable while a reply streams: it only copies the prompt and settings to the composer", () => {
        harness.isStreaming = true;
        render(<MediaGalleryView />);
        openFirstItem();

        expect((screen.getByRole("button", { name: "Use in composer" }) as HTMLButtonElement).disabled).toBe(false);
        expect(screen.getAllByRole("combobox").every((select) => !(select as unknown as HTMLSelectElement).disabled)).toBe(true);
    });

    it("keeps no drafted ratio the composer's model no longer supports, as the composer does when the model changes", async () => {
        const user = userEvent.setup();

        harness.models = [imageModel, { ...imageModel, aspectRatios: ["1:1", "3:4"], id: "other-model" }];
        render(<MediaGalleryView />);
        openFirstItem();
        await user.selectOptions(comboAt(0), "16:9");
        act(() => {
            useModelStore.setState({ selectedModel: "other-model" });
        });
        await user.click(screen.getByRole("button", { name: "Use in composer" }));

        expect(useModelStore.getState().imageSettings.aspectRatio).toBe("1:1");
    });
});
