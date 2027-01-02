"use client";

/**
 * Chat UI Store - Zustand store for UI-only chat state
 *
 * Manages composer text, attachments, editing state, hover state, and scroll position.
 * This is separate from the thread/message data which comes directly from Lunora.
 */

import { stripHiddenText } from "@neore/ai/utils";
import { VOICE_NOTE_MIME_TYPE } from "@neore/backend/document-limits";
import type { DraftFrom, TypedBox } from "@neore/backend/not-typed-text";
import { typedBox } from "@neore/backend/not-typed-text";
import { forgetPdfUrls } from "@neore/ui/utils/pdf-preview-event";
import { create } from "zustand";
import { devtools, subscribeWithSelector } from "zustand/middleware";

import type { ReferenceSelection } from "@/features/chat/components/reference-picker/types";
import { textAfterRestore } from "@/features/chat/core/utils/composer-restore";
import type { PageNote } from "@/features/chat/core/utils/page-note";
import type { VoiceNote } from "@/features/chat/core/utils/voice-note";
import { updateParkedAttachment } from "@/features/chat/split/composer-drafts";

/**
 * The draft's mark once text the owner did not type entered it (`core/utils/draft-origin.ts`). It stays through edits (an edited
 * draft still started from someone else's words) and goes only with the draft: once it is empty, sent or cleared.
 */
const keptDraftFrom = (
    draft: { attachedReferences: ReadonlyArray<unknown>; composerAttachments: ReadonlyArray<unknown>; composerText: string },
    current: DraftFrom | undefined,
): DraftFrom | undefined =>
    draft.composerText === "" && draft.composerAttachments.length === 0 && draft.attachedReferences.length === 0 ? undefined : current;

/**
 * Batching utility for high-frequency updates
 *
 * Uses requestAnimationFrame to batch updates and reduce re-renders.
 * Falls back to immediate execution in SSR environments.
 */
const createBatcher = <T>() => {
    let pending: T;
    let hasPending = false;
    let isScheduled = false;

    return (callback: (value: T) => void, value: T) => {
        pending = value;
        hasPending = true;

        if (globalThis.window === undefined) {
            callback(value);

            return;
        }

        if (!isScheduled) {
            isScheduled = true;
            requestAnimationFrame(() => {
                isScheduled = false;

                if (hasPending) {
                    hasPending = false;
                    callback(pending);
                }
            });
        }
    };
};

// Create batchers for high-frequency actions
// Note: composerText is NOT batched - it needs synchronous updates to preserve cursor position
const hoveredMessageBatcher = createBatcher<string | null>();
const isAtBottomBatcher = createBatcher<boolean>();

/** A chat PDF the side panel shows. `url` is the attachment's own (signed) URL; the panel shows it only in `threadId`. */
export interface PdfPreviewFile {
    filename?: string;
    /** The thumbnail that opened it: focus returns there when the panel closes. */
    opener?: HTMLElement;
    threadId?: string;
    url: string;
}

/**
 * A file of a coding thread's folder the side panel shows (the Files tab). Only the path, relative to the folder, is kept here: the
 * bytes are read by the panel itself, held in its own state and dropped when it closes. Never persisted (this store has no storage).
 */
export interface HostPreviewFile {
    /** Lines to show first, for a file a reply named with them. A new object each time, so the same line can be asked for again. */
    lines?: { from: number; to: number };
    /** The row that opened it: focus returns there when the panel closes. */
    opener?: HTMLElement;
    /** The path relative to the thread's folder, as the folder listing gave it. */
    rel: string;
    threadId: string;
}

export type PreviewFile = HostPreviewFile | PdfPreviewFile;

export const isHostPreviewFile = (file: PreviewFile): file is HostPreviewFile => "rel" in file;

/**
 * Pending attachment before upload completes
 */
export interface PendingAttachment {
    error?: string;
    file: File;
    fileId?: string; // Lunora file ID after upload
    id: string;
    name: string;
    /** Set on the picture of a note on a place of a page: the page's words about it, which go with it. */
    pageNote?: PageNote;
    progress?: number;
    /** Restored by its file id after a reload: `file` is an empty stand-in, and this is the uploaded file's size in bytes. */
    restoredSize?: number;
    /** How often the user edited it in the composer; a placeholder swapped for the real file does not count. */
    revision?: number;
    status: "pending" | "uploading" | "complete" | "error";
    type: "image" | "file" | "document";
    /** Set on a recorded voice note: its words, which go with it. */
    voiceNote?: VoiceNote;
}

/** Content added to a draft from elsewhere: text to follow what is typed, uploaded files, and the text's not-typed mark. */
export interface ComposerAddition {
    attachments: ReadonlyArray<PendingAttachment>;
    draftFrom?: DraftFrom;
    text: string;
}

/**
 * A draft with `addition` in it: the text after a blank line, and the files it does not hold yet (the server dedupes uploads
 * by content, so one may be there already). A mark the draft already has wins. `removed` counts the hidden characters taken out.
 */
export const draftWithAddition = (
    draft: {
        attachedReferences: ReadonlyArray<unknown>;
        composerAttachments: ReadonlyArray<PendingAttachment>;
        composerDraftFrom?: DraftFrom;
        composerText: string;
    },
    addition: ComposerAddition,
) => {
    const { removed, text } = stripHiddenText(addition.text);
    const composerText = text === "" ? draft.composerText : textAfterRestore(draft.composerText, { append: true, files: [], text }, "\n\n");
    const held = new Set(draft.composerAttachments.map((attachment) => attachment.fileId));
    const composerAttachments = [...draft.composerAttachments, ...addition.attachments.filter((attachment) => !held.has(attachment.fileId))];
    const composerDraftFrom = keptDraftFrom(
        { attachedReferences: draft.attachedReferences, composerAttachments, composerText },
        draft.composerDraftFrom ?? addition.draftFrom,
    );

    return { composerAttachments, composerDraftFrom, composerText, removed };
};

interface ChatUIStore {
    // Canvas/Artifact state
    activeDocumentId: string | null;
    // Right sidebar tab state
    activeRightSidebarTab: string;

    addAttachment: (file: File) => string; // Returns attachment ID
    addEditAttachment: (file: File) => string;
    /** Adds to the draft, keeping what is in it (`draftWithAddition`). */
    appendComposer: (addition: ComposerAddition) => void;
    /** The prompt last written into a composer, keyed by chat and text, so a composer that remounts does not write it again. */
    appliedInitialMessageKey: string | null;

    /**
     * Reference images attached to the next outgoing message. Ordered — index
     * is the badge number the user sees ("1, 2, 3..."). Cleared on send.
     */
    attachedReferences: ReferenceSelection[];
    canvasDirty: boolean;

    canvasEditMode: "edit" | "preview";
    canvasHistoryVersions: [number, number] | null;
    /** The chat that opened the open document; the panel shows only there. Unset when the opener did not say. */
    canvasThreadId: string | null;

    canvasViewMode: "editor" | "history";

    clearComposer: () => void;

    clearTransitioningMessage: (threadId: string) => void;

    closeCanvas: () => void;

    composerAttachments: PendingAttachment[];

    // Banned content error returned by the server — restores composer text + shows inline error
    composerBannedContent: { message: string; words: string[] } | null;

    /**
     * Whether the person typed all of the draft, which a send to an agent on a computer claims (`typed`). Not told by `composerDraftFrom`: that goes
     * when the draft is emptied by hand, and undo brings the text back without it.
     */
    composerBox: TypedBox;
    /** Where text in the draft that the owner did not type came from; its send carries it (`core/utils/draft-origin.ts`). */
    composerDraftFrom: DraftFrom | undefined;

    /** Hidden characters (tag block, bidi controls, ...) taken out of the draft since it was last empty; drives the composer's notice. */
    composerHiddenRemoved: number;

    // Composer state
    composerText: string;
    copiedMessageId: string | null;
    editAttachments: PendingAttachment[];
    /** The draft as the person's own typing, pasting or dictation leaves it. */
    editComposerText: (text: string) => void;
    // Edit mode state
    editingMessageId: string | null;

    editText: string;
    // UI interaction state
    hoveredMessageId: string | null;
    // Scroll state
    isAtBottom: boolean;
    isCanvasOpen: boolean;
    // Submission state (to prevent suggestions from opening between submit and streaming)
    isSubmitting: boolean;
    /** The app wrote some of the draft without `setComposerText`: through the editor. */
    noteComposerFilled: () => void;
    // Composer actions
    noteComposerHiddenRemoved: (count: number) => void;
    /** An undo or a redo changed the draft. */
    noteComposerUndone: () => void;

    // Canvas/Artifact actions
    /** False when the document is open in another chat, which keeps its panel; the caller says so. */
    openCanvas: (documentId: string, threadId?: string) => boolean;
    openPreviewFile: (file: PreviewFile) => void;
    /** A chat PDF open in the side panel, instead of a document. Cleared when a document opens or the panel closes. */
    previewFile: PreviewFile | null;
    removeAttachedReference: (id: string) => void;
    removeAttachment: (id: string) => void;
    removeEditAttachment: (id: string) => void;
    // Reset
    reset: () => void;
    /** Puts a failed send back into the composer, unless a new draft was started meanwhile. */
    restoreComposer: (draft: {
        attachedReferences: ReferenceSelection[];
        composerAttachments: PendingAttachment[];
        composerDraftFrom?: DraftFrom;
        /** Absent: not typed, as for a send that failed or a stored draft. */
        composerIsTyped?: boolean;
        composerText: string;
    }) => void;
    setActiveDocumentId: (documentId: string | null) => void;
    // Right sidebar tab actions
    setActiveRightSidebarTab: (tab: string) => void;
    setAppliedInitialMessageKey: (key: string | null) => void;
    setAttachedReferences: (references: ReferenceSelection[]) => void;

    setCanvasDirty: (dirty: boolean) => void;
    setCanvasEditMode: (mode: "edit" | "preview") => void;

    setCanvasHistoryVersions: (versions: [number, number] | null) => void;

    setCanvasViewMode: (mode: "editor" | "history") => void;

    // Banned content actions
    setComposerBannedContent: (value: { message: string; words: string[] } | null) => void;
    /** Marks the draft as holding text from `origin`; `undefined` only when that text was replaced as a whole. */
    setComposerDraftFrom: (origin: DraftFrom | undefined) => void;
    /** The app's own write; the person's is `editComposerText`. */
    setComposerText: (text: string) => void;

    setCopiedMessageId: (id: string | null) => void;
    setEditText: (text: string) => void;

    // UI interaction actions
    setHoveredMessageId: (id: string | null) => void;

    // Scroll actions
    setIsAtBottom: (isAtBottom: boolean) => void;
    // Submission actions
    setIsSubmitting: (isSubmitting: boolean) => void;
    // Transitioning message actions (for smooth route transitions)
    setTransitioningMessage: (message: { text: string; threadId: string } | null) => void;
    // Edit mode actions
    startEditing: (messageId: string, text: string, attachments?: PendingAttachment[]) => void;
    stopEditing: () => void;
    // Transitioning message state (persists across route changes during new thread creation)
    transitioningMessage: { text: string; threadId: string } | null;
    updateAttachment: (id: string, updates: Partial<PendingAttachment>) => void;

    updateEditAttachment: (id: string, updates: Partial<PendingAttachment>) => void;
}

const generateAttachmentId = () => `attachment-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

/** How the composer shows an attachment of this media type. */
export const attachmentKindOf = (mediaType: string): PendingAttachment["type"] => {
    if (mediaType.startsWith("image/")) {
        return "image";
    }

    if (mediaType === "application/pdf" || mediaType.includes("document") || mediaType.includes("text/")) {
        return "document";
    }

    return "file";
};

const initialState = {
    activeDocumentId: null as string | null,
    appliedInitialMessageKey: null as string | null,
    activeRightSidebarTab: "summary",
    attachedReferences: [] as ReferenceSelection[],
    canvasDirty: false,
    canvasEditMode: "edit" as "edit" | "preview",
    canvasHistoryVersions: null as [number, number] | null,
    canvasThreadId: null as string | null,
    canvasViewMode: "editor" as "editor" | "history",
    composerAttachments: [] as PendingAttachment[],
    composerBannedContent: null as { message: string; words: string[] } | null,
    composerBox: typedBox.empty,
    composerDraftFrom: undefined as DraftFrom | undefined,
    composerHiddenRemoved: 0,
    composerText: "",
    copiedMessageId: null as string | null,
    editAttachments: [] as PendingAttachment[],
    editingMessageId: null as string | null,
    editText: "",
    hoveredMessageId: null as string | null,
    isAtBottom: true,
    isCanvasOpen: false,
    previewFile: null as PreviewFile | null,
    isSubmitting: false,
    transitioningMessage: null as { text: string; threadId: string } | null,
};

/**
 * Whether a document (not a PDF preview) is open in the side panel. Its editor may hold edits that nothing reports yet,
 * so opening a PDF must not replace it.
 */
export const isDocumentOpen = (state: Pick<ChatUIStore, "isCanvasOpen" | "previewFile">): boolean => state.isCanvasOpen && state.previewFile === null;

export const useChatUIStore = create<ChatUIStore>()(
    devtools(
        subscribeWithSelector((set, get) => {
            return {
                ...initialState,

                addAttachment: (file) => {
                    const id = generateAttachmentId();
                    const attachment: PendingAttachment = {
                        file,
                        id,
                        name: file.name,
                        status: "pending",
                        type: attachmentKindOf(file.type),
                        // However it got here (recorded, dropped, from the vault), a recording is a note: its card says what a model gets of it.
                        ...(file.type === VOICE_NOTE_MIME_TYPE && { voiceNote: { transcript: "" } }),
                    };

                    set((state) => {
                        return {
                            composerAttachments: [...state.composerAttachments, attachment],
                        };
                    });

                    return id;
                },

                addEditAttachment: (file) => {
                    const id = generateAttachmentId();
                    const attachment: PendingAttachment = {
                        file,
                        id,
                        name: file.name,
                        status: "pending",
                        type: attachmentKindOf(file.type),
                    };

                    set((state) => {
                        return {
                            editAttachments: [...state.editAttachments, attachment],
                        };
                    });

                    return id;
                },

                appendComposer: (addition) => {
                    set((state) => {
                        const { removed, ...draft } = draftWithAddition(state, addition);

                        return {
                            ...draft,
                            composerHiddenRemoved: state.composerHiddenRemoved + removed,
                            composerBox: addition.text === "" ? state.composerBox : typedBox.filled(),
                        };
                    });
                },

                clearComposer: () => {
                    set((state) => {
                        return {
                            attachedReferences: [],
                            composerAttachments: [],
                            composerBannedContent: null,
                            composerBox: typedBox.sent(state.composerBox, true),
                            composerDraftFrom: undefined,
                            composerHiddenRemoved: 0,
                            composerText: "",
                        };
                    });
                },

                clearTransitioningMessage: (threadId) => {
                    // Only clear if the message is for this thread
                    const current = get().transitioningMessage;

                    if (current?.threadId === threadId) {
                        set({ transitioningMessage: null });
                    }
                },

                closeCanvas: () => {
                    set({ canvasDirty: false, canvasThreadId: null, isCanvasOpen: false, previewFile: null });
                },
                openPreviewFile: (file) => {
                    set({ isCanvasOpen: true, previewFile: file });
                },

                // Canvas/Artifact actions
                openCanvas: (documentId, threadId) => {
                    const state = get();
                    // One editor serves the panel, so a document open in another chat stays put: its editor may hold edits.
                    const openInOtherChat =
                        isDocumentOpen(state) &&
                        state.activeDocumentId !== documentId &&
                        threadId !== undefined &&
                        state.canvasThreadId !== null &&
                        state.canvasThreadId !== threadId;

                    if (openInOtherChat) {
                        return false;
                    }

                    set({
                        activeDocumentId: documentId,
                        canvasDirty: false,
                        canvasEditMode: "edit",
                        canvasHistoryVersions: null,
                        canvasThreadId: threadId ?? null,
                        canvasViewMode: "editor",
                        isCanvasOpen: true,
                        previewFile: null,
                    });

                    return true;
                },

                removeAttachedReference: (id) => {
                    set((state) => {
                        const attachedReferences = state.attachedReferences.filter((r) => r.id !== id);

                        return {
                            attachedReferences,
                            composerDraftFrom: keptDraftFrom({ ...state, attachedReferences }, state.composerDraftFrom),
                        };
                    });
                },

                removeAttachment: (id) => {
                    set((state) => {
                        const composerAttachments = state.composerAttachments.filter((a) => a.id !== id);

                        return {
                            composerAttachments,
                            composerDraftFrom: keptDraftFrom({ ...state, composerAttachments }, state.composerDraftFrom),
                        };
                    });
                },

                removeEditAttachment: (id) => {
                    set((state) => {
                        return {
                            editAttachments: state.editAttachments.filter((a) => a.id !== id),
                        };
                    });
                },

                // Reset
                reset: () => {
                    set(initialState);
                },

                restoreComposer: ({ composerIsTyped: isTyped = false, ...draft }) => {
                    const { attachedReferences, composerAttachments, composerText } = get();

                    if (composerText || composerAttachments.length > 0 || attachedReferences.length > 0) {
                        return;
                    }

                    // The draft may be raw text from a failed send: it goes through the same filter as typing.
                    const { removed, text: clean } = stripHiddenText(draft.composerText);

                    set((state) => {
                        // An empty draft changes nothing; one the person typed is what a send leaves, and any other came from the app.
                        const composerBox = clean === "" || isTyped ? typedBox.sent(state.composerBox, isTyped) : typedBox.filled();

                        return {
                            ...draft,
                            composerBox,
                            // The draft's own mark comes back with it; an empty composer holds none to keep.
                            composerDraftFrom: draft.composerDraftFrom,
                            composerHiddenRemoved: state.composerHiddenRemoved + removed,
                            composerText: clean,
                        };
                    });
                },

                setActiveDocumentId: (documentId) => {
                    set({ activeDocumentId: documentId, canvasDirty: false });
                },

                setAppliedInitialMessageKey: (key) => {
                    set({ appliedInitialMessageKey: key });
                },

                // Right sidebar tab actions
                setActiveRightSidebarTab: (tab) => {
                    set({ activeRightSidebarTab: tab });
                },

                setAttachedReferences: (references) => {
                    set((state) => {
                        return {
                            attachedReferences: references,
                            composerDraftFrom: keptDraftFrom({ ...state, attachedReferences: references }, state.composerDraftFrom),
                        };
                    });
                },

                setCanvasDirty: (dirty) => {
                    set({ canvasDirty: dirty });
                },

                setCanvasEditMode: (mode) => {
                    set({ canvasEditMode: mode });
                },

                setCanvasHistoryVersions: (versions) => {
                    set({ canvasHistoryVersions: versions });
                },

                setCanvasViewMode: (mode) => {
                    set({ canvasViewMode: mode });
                },

                // Banned content actions
                setComposerBannedContent: (value) => {
                    set({ composerBannedContent: value });
                },

                // Composer actions - synchronous to preserve cursor position
                setComposerText: (text) => {
                    get().editComposerText(text);

                    if (text !== "") {
                        get().noteComposerFilled();
                    }
                },

                noteComposerFilled: () => {
                    set({ composerBox: typedBox.filled() });
                },

                noteComposerUndone: () => {
                    set((state) => {
                        return { composerBox: typedBox.undone(state.composerBox) };
                    });
                },

                editComposerText: (text) => {
                    // The one way text enters the draft (typing, paste, voice, links), so no path skips the filter. A joiner at the
                    // end waits for the next letter (Persian is typed one character at a time); sending strips it.
                    const { removed, text: clean } = stripHiddenText(text, { keepTrailingJoiner: true });

                    set((state) => {
                        return {
                            composerDraftFrom: keptDraftFrom({ ...state, composerText: clean }, state.composerDraftFrom),
                            composerHiddenRemoved: clean === "" ? removed : state.composerHiddenRemoved + removed,
                            composerText: clean,
                        };
                    });
                },

                setComposerDraftFrom: (origin) => {
                    // An empty draft holds no mark: set it once the text is in, or it would stick to the next typed draft.
                    set((state) => {
                        return { composerBox: origin === undefined ? state.composerBox : typedBox.filled(), composerDraftFrom: keptDraftFrom(state, origin) };
                    });
                },

                // Characters taken out of text that never became the draft (a long paste turned into a file).
                noteComposerHiddenRemoved: (count) => {
                    set((state) => {
                        return { composerHiddenRemoved: state.composerHiddenRemoved + count };
                    });
                },

                setCopiedMessageId: (id) => {
                    set({ copiedMessageId: id });

                    // Auto-clear copied state after 2 seconds
                    if (id) {
                        setTimeout(() => {
                            const currentCopied = get().copiedMessageId;

                            if (currentCopied === id) {
                                set({ copiedMessageId: null });
                            }
                        }, 2000);
                    }
                },

                setEditText: (text) => {
                    set({ editText: text });
                },

                // UI interaction actions - using batching for high-frequency updates
                setHoveredMessageId: (id) => {
                    hoveredMessageBatcher((hid) => set({ hoveredMessageId: hid }), id);
                },

                // Scroll actions - using batching for high-frequency scroll updates
                setIsAtBottom: (isAtBottom) => {
                    isAtBottomBatcher((b) => set({ isAtBottom: b }), isAtBottom);
                },

                // Submission actions
                setIsSubmitting: (isSubmitting) => {
                    set({ isSubmitting });
                },

                // Transitioning message actions (for smooth route transitions)
                setTransitioningMessage: (message) => {
                    set({ transitioningMessage: message });
                },

                // Edit mode actions
                startEditing: (messageId, text, attachments = []) => {
                    set({
                        editAttachments: attachments,
                        editingMessageId: messageId,
                        editText: text,
                    });
                },

                stopEditing: () => {
                    set({
                        editAttachments: [],
                        editingMessageId: null,
                        editText: "",
                    });
                },

                updateAttachment: (id, updates) => {
                    // An upload that outlives its pane's focus finishes into the draft parked for that chat.
                    if (get().composerAttachments.every((a) => a.id !== id) && updateParkedAttachment(id, updates)) {
                        return;
                    }

                    set((state) => {
                        return {
                            composerAttachments: state.composerAttachments.map((a) => (a.id === id ? { ...a, ...updates } : a)),
                        };
                    });
                },

                updateEditAttachment: (id, updates) => {
                    set((state) => {
                        return {
                            editAttachments: state.editAttachments.map((a) => (a.id === id ? { ...a, ...updates } : a)),
                        };
                    });
                },
            };
        }),
        { enabled: process.env.NODE_ENV === "development", name: "chat-ui-store" },
    ),
);

// Stable selector functions - define outside components for stable references
export const selectComposerText = (state: ChatUIStore) => state.composerText;
export const selectComposerAttachments = (state: ChatUIStore) => state.composerAttachments;
export const selectAttachedReferences = (state: ChatUIStore) => state.attachedReferences;
export const selectSetAttachedReferences = (state: ChatUIStore) => state.setAttachedReferences;
export const selectRemoveAttachedReference = (state: ChatUIStore) => state.removeAttachedReference;
export const selectIsAtBottom = (state: ChatUIStore) => state.isAtBottom;
export const selectEditingMessageId = (state: ChatUIStore) => state.editingMessageId;
export const selectEditText = (state: ChatUIStore) => state.editText;
export const selectEditAttachments = (state: ChatUIStore) => state.editAttachments;
export const selectHoveredMessageId = (state: ChatUIStore) => state.hoveredMessageId;
export const selectCopiedMessageId = (state: ChatUIStore) => state.copiedMessageId;

export const selectActiveRightSidebarTab = (state: ChatUIStore) => state.activeRightSidebarTab;
export const selectSetActiveRightSidebarTab = (state: ChatUIStore) => state.setActiveRightSidebarTab;

export const selectActiveDocumentId = (state: ChatUIStore) => state.activeDocumentId;
export const selectIsCanvasOpen = (state: ChatUIStore) => state.isCanvasOpen;
export const selectCanvasEditMode = (state: ChatUIStore) => state.canvasEditMode;
export const selectCanvasDirty = (state: ChatUIStore) => state.canvasDirty;
export const selectCanvasViewMode = (state: ChatUIStore) => state.canvasViewMode;
export const selectCanvasHistoryVersions = (state: ChatUIStore) => state.canvasHistoryVersions;

// Action selectors
export const selectSetComposerText = (state: ChatUIStore) => state.setComposerText;
export const selectSetIsAtBottom = (state: ChatUIStore) => state.setIsAtBottom;
export const selectSetHoveredMessageId = (state: ChatUIStore) => state.setHoveredMessageId;
export const selectSetCopiedMessageId = (state: ChatUIStore) => state.setCopiedMessageId;
export const selectClearComposer = (state: ChatUIStore) => state.clearComposer;
export const selectStartEditing = (state: ChatUIStore) => state.startEditing;
export const selectStopEditing = (state: ChatUIStore) => state.stopEditing;

// Convenience hooks for specific slices - use separate selectors to avoid infinite loops
export const useComposerState = () => {
    const text = useChatUIStore((state) => state.composerText);
    const attachments = useChatUIStore((state) => state.composerAttachments);
    const editText = useChatUIStore((state) => state.editComposerText);
    const setText = useChatUIStore((state) => state.setComposerText);
    const addAttachment = useChatUIStore((state) => state.addAttachment);
    const updateAttachment = useChatUIStore((state) => state.updateAttachment);
    const removeAttachment = useChatUIStore((state) => state.removeAttachment);
    const clear = useChatUIStore((state) => state.clearComposer);

    return { addAttachment, attachments, clear, editText, removeAttachment, setText, text, updateAttachment };
};

export const useEditState = () => {
    const editingMessageId = useChatUIStore((state) => state.editingMessageId);
    const text = useChatUIStore((state) => state.editText);
    const attachments = useChatUIStore((state) => state.editAttachments);
    const setText = useChatUIStore((state) => state.setEditText);
    const addAttachment = useChatUIStore((state) => state.addEditAttachment);
    const updateAttachment = useChatUIStore((state) => state.updateEditAttachment);
    const removeAttachment = useChatUIStore((state) => state.removeEditAttachment);
    const startEditing = useChatUIStore((state) => state.startEditing);
    const stopEditing = useChatUIStore((state) => state.stopEditing);
    const isEditing = editingMessageId !== null;

    return { addAttachment, attachments, editingMessageId, isEditing, removeAttachment, setText, startEditing, stopEditing, text, updateAttachment };
};

export const useScrollState = () => {
    const isAtBottom = useChatUIStore((state) => state.isAtBottom);
    const setIsAtBottom = useChatUIStore((state) => state.setIsAtBottom);

    return { isAtBottom, setIsAtBottom };
};

/**
 * The side panel across an account switch: a PDF preview (a signed link, nothing unsaved) closes as the switch starts; a
 * document, whose editor may hold unsaved edits, closes only once the switch has gone through, so a failed switch keeps it.
 * Called with "after" on sign-out too, in every tab.
 */
export const closeSidePanelForSessionSwitch = (phase: "after" | "before"): void => {
    const { closeCanvas, isCanvasOpen, previewFile } = useChatUIStore.getState();

    if (isCanvasOpen && (phase === "after" || previewFile !== null)) {
        closeCanvas();
    }

    // The newest signed URL of each PDF is the old account's: a panel opened after the switch must not follow one.
    if (phase === "after") {
        forgetPdfUrls();
    }
};

export const useCanvasState = () => {
    const activeDocumentId = useChatUIStore((state) => state.activeDocumentId);
    const isCanvasOpen = useChatUIStore((state) => state.isCanvasOpen);
    const previewFile = useChatUIStore((state) => state.previewFile);
    const openPreviewFile = useChatUIStore((state) => state.openPreviewFile);
    const canvasEditMode = useChatUIStore((state) => state.canvasEditMode);
    const canvasDirty = useChatUIStore((state) => state.canvasDirty);
    const canvasViewMode = useChatUIStore((state) => state.canvasViewMode);
    const canvasHistoryVersions = useChatUIStore((state) => state.canvasHistoryVersions);
    const canvasThreadId = useChatUIStore((state) => state.canvasThreadId);
    const openCanvas = useChatUIStore((state) => state.openCanvas);
    const closeCanvas = useChatUIStore((state) => state.closeCanvas);
    const setActiveDocumentId = useChatUIStore((state) => state.setActiveDocumentId);
    const setCanvasEditMode = useChatUIStore((state) => state.setCanvasEditMode);
    const setCanvasDirty = useChatUIStore((state) => state.setCanvasDirty);
    const setCanvasViewMode = useChatUIStore((state) => state.setCanvasViewMode);
    const setCanvasHistoryVersions = useChatUIStore((state) => state.setCanvasHistoryVersions);

    return {
        activeDocumentId,
        canvasDirty,
        openPreviewFile,
        previewFile,
        canvasEditMode,
        canvasHistoryVersions,
        canvasThreadId,
        canvasViewMode,
        closeCanvas,
        isCanvasOpen,
        openCanvas,
        setActiveDocumentId,
        setCanvasDirty,
        setCanvasEditMode,
        setCanvasHistoryVersions,
        setCanvasViewMode,
    };
};

/**
 * One message row's hover and copied state. Each row of a long thread calls this, and every store subscription runs on
 * every store write (a keystroke in the composer too), so it subscribes to the two booleans only; the setters never
 * change and are read at call time.
 */
export const useMessageInteractionState = (messageId: string) => {
    // Use separate selectors to avoid creating new object references
    const isHovered = useChatUIStore((state) => state.hoveredMessageId === messageId);
    const isCopied = useChatUIStore((state) => state.copiedMessageId === messageId);

    const setHovered = (hovered: boolean) => useChatUIStore.getState().setHoveredMessageId(hovered ? messageId : null);
    const setCopied = () => useChatUIStore.getState().setCopiedMessageId(messageId);

    return { isCopied, isHovered, setCopied, setHovered };
};
