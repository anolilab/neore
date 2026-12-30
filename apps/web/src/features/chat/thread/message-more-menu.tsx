"use client";

/**
 * Everything that can be done with a message beside what always stands under it (copy, then regenerate or edit): the entries the person put there
 * as buttons, and one menu with the rest. What an entry opens (a dialog, the memories) is drawn here, beside the menu: the menu's own content goes
 * as it closes.
 */
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { getVisibleUserText } from "@neore/chat-ui/utils/page-context";
import { Button } from "@neore/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/dropdown-menu";
import { DotsThreeIcon, SlidersHorizontalIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { FC, ReactNode } from "react";
import { useRef, useState } from "react";

import { findModelById } from "@/components/model-picker/utilities";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import RestoreFilesDialog from "@/features/chat/checkpoints/restore-files-dialog";
import RestoreFilesItem from "@/features/chat/checkpoints/restore-files-item";
import { useChatThreadIdentity } from "@/features/chat/core/context/chat-context";
import { useThreadManager } from "@/features/chat/core/hooks/use-thread-manager";
import { isValidThreadId } from "@/features/chat/core/hooks/use-validated-thread";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { carriesFileQuote } from "@/features/chat/files/file-quote";
import SelectMessagesItem from "@/features/chat/forward/select-messages-item";
import TranslateItem from "@/features/chat/translation/translate-item";
import SaveEvalCaseDialog from "@/features/evals/components/save-eval-case-dialog";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import type { UIMessage } from "@/lib/agent";
import { trackEvent } from "@/lib/analytics";
import { saveBlob } from "@/lib/download";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import CopyPromptLinkItem from "./copy-prompt-link-item";
import ForkBranchDialog from "./fork-branch-dialog";
import type { GenerationMode } from "./generation-dialog";
import GenerationDialog from "./generation-dialog";
import MemoryUsagePopover from "./memory-usage-popover";
import type { EntryId, MessageRole } from "./message-entry";
import { ENTRY_GROUPS, EntryPlaceContext, MessageEntry, useQuickEntries } from "./message-entry";
import QuickEntriesDialog from "./quick-entries-dialog";
import { ReadAloudItem } from "./read-aloud-controls";
import RestoreToInputItem from "./restore-to-input-item";

/** What an entry opens beside the menu. */
type Surface = { kind: "evalCase" | "fork" | "memories" | "quickEntries" | "restoreFiles" } | { kind: "generate"; mode: GenerationMode };

interface MessageMenuProps {
    message: UIMessage;
    messageIndex: number;
    onCopyPlain: () => void;
    /** Edits the reply in place. A prompt's Edit stands under it. */
    onEdit?: () => void;
}

interface EntryProps {
    /** A page-only message has parts to copy but no visible text. */
    hasText: boolean;
    message: UIMessage;
    messageText: string;
    onCopyPlain: () => void;
    onEdit?: () => void;
    onOpen: (surface: Surface) => void;
}

/** Whether the chat's model writes text: a chat of pictures, videos or voices pins and forwards nothing. */
const useIsTextChat = (): boolean => {
    const { model } = useChatThreadIdentity();
    const models = useFeatureFlaggedModels();

    return (findModelById(models, model)?.mode ?? "text") === "text";
};

const PinEntry: FC<Pick<EntryProps, "message" | "messageText">> = ({ message, messageText }) => {
    const crpc = useCRPC();
    const { threadId } = useChatThreadIdentity();
    const isTextChat = useIsTextChat();
    // The callbacks are the mutation's own, not `mutate`'s: those do not run once this entry has gone with the menu.
    const { mutate: createPin } = useMutation({
        ...crpc.chat.pins.functions.createPin.mutationOptions(),
        onError: (error) => showError(error as Error),
        onSuccess: () => {
            trackEvent("message_pinned", { has_note: false, kind: "message" });
            useChatUIStore.getState().setActiveRightSidebarTab("pins");
        },
    });

    // A pin keeps its text on the server, where nothing marks it as lines of a file: such a prompt is not offered for pinning.
    if (!isTextChat || (message.role === "user" && carriesFileQuote(messageText))) {
        return null;
    }

    const handlePin = () => {
        if (!threadId) {
            return;
        }

        // `threadId` comes from the chat context, which is seeded from the
        // `/chat/$threadId` route param, so it is a plain string naming a real thread.
        createPin({ messageId: message.id, messageRole: message.role, selectedText: messageText || undefined, threadId: threadId as Id<"threads"> });
    };

    return <MessageEntry id="pin" onClick={handlePin} />;
};

const SelectEntry: FC<Pick<EntryProps, "message">> = ({ message }) => (useIsTextChat() ? <SelectMessagesItem messageId={message.id} /> : null);

const ForkEntry: FC<Pick<EntryProps, "onOpen">> = ({ onOpen }) => {
    const { threadId } = useChatThreadIdentity();

    return isValidThreadId(threadId) ? <MessageEntry id="fork" onClick={() => onOpen({ kind: "fork" })} /> : null;
};

const MemoriesEntry: FC<Pick<EntryProps, "message" | "onOpen">> = ({ message, onOpen }) => {
    const { t } = useLingui();

    return message.memoryUsage ? (
        <MessageEntry id="memories" label={t`Memories used (${message.memoryUsage.count})`} onClick={() => onOpen({ kind: "memories" })} />
    ) : null;
};

const EvalCaseEntry: FC<Pick<EntryProps, "hasText" | "onOpen">> = ({ hasText, onOpen }) => {
    const { isAnonymous } = useIsAnonymous();
    const isTextChat = useIsTextChat();

    // Evals need an account; an anonymous user could not own a dataset to save into.
    return hasText && isTextChat && !isAnonymous ? <MessageEntry id="evalCase" onClick={() => onOpen({ kind: "evalCase" })} /> : null;
};

/** Makes something from a reply's text, where a model for it is on. */
const GenerateEntry: FC<Pick<EntryProps, "hasText" | "onOpen"> & { id: EntryId; mode: GenerationMode }> = ({ hasText, id, mode, onOpen }) => {
    const models = useFeatureFlaggedModels();

    return hasText && models.some((model) => model.enabled && model.mode === mode) ? (
        <MessageEntry id={id} onClick={() => onOpen({ kind: "generate", mode })} />
    ) : null;
};

const ENTRIES: Record<EntryId, FC<EntryProps>> = {
    copyPlain: ({ hasText, onCopyPlain }) => (hasText ? <MessageEntry id="copyPlain" onClick={onCopyPlain} /> : null),
    download: ({ hasText, messageText }) =>
        hasText ? <MessageEntry id="download" onClick={() => saveBlob(new Blob([messageText], { type: "text/markdown" }), "message.md")} /> : null,
    edit: ({ onEdit }) => (onEdit ? <MessageEntry id="edit" onClick={onEdit} /> : null),
    evalCase: EvalCaseEntry,
    fork: ForkEntry,
    image: ({ hasText, onOpen }) => <GenerateEntry hasText={hasText} id="image" mode="image" onOpen={onOpen} />,
    memories: MemoriesEntry,
    pin: PinEntry,
    promptLink: ({ message }) => <CopyPromptLinkItem message={message} />,
    readAloud: ({ hasText, message, messageText }) => (hasText ? <ReadAloudItem messageId={message.id} text={messageText} /> : null),
    restoreFiles: ({ message, onOpen }) => <RestoreFilesItem messageId={message.id} onOpen={() => onOpen({ kind: "restoreFiles" })} />,
    restoreInput: ({ message }) => <RestoreToInputItem message={message} />,
    select: SelectEntry,
    translate: ({ hasText, message }) => (hasText ? <TranslateItem messageId={message.id} /> : null),
    video: ({ hasText, onOpen }) => <GenerateEntry hasText={hasText} id="video" mode="video" onOpen={onOpen} />,
    voice: ({ hasText, onOpen }) => <GenerateEntry hasText={hasText} id="voice" mode="speech-to-text" onOpen={onOpen} />,
};

/** Entries that belong together. A line stands between two groups that have any: an entry decides by itself whether it is offered. */
const EntryGroup: FC<{ children: ReactNode }> = ({ children }) => (
    <DropdownMenuGroup className="entry-group border-border -mx-1 px-1 empty:hidden [.entry-group:not(:empty)~&]:mt-1 [.entry-group:not(:empty)~&]:border-t [.entry-group:not(:empty)~&]:pt-1">
        {children}
    </DropdownMenuGroup>
);

const MessageMoreMenu: FC<MessageMenuProps> = ({ message, messageIndex, onCopyPlain, onEdit }) => {
    const { t } = useLingui();
    const { threadId } = useChatThreadIdentity();
    const { createBranch } = useThreadManager(true);
    const triggerReference = useRef<HTMLButtonElement>(null);
    // The last one stays mounted after it closed: it leaves with its own motion, and what it started goes on.
    const [surface, setSurface] = useState<Surface>();
    const [isOpen, setIsOpen] = useState(false);
    const role: MessageRole = message.role === "assistant" ? "reply" : "prompt";
    const quick = useQuickEntries(role);
    // The text content, without an attached web page's wrapped text (`getVisibleUserText`).
    const messageText = getVisibleUserText(message);

    const openSurface = (next: Surface) => {
        setSurface(next);
        // The button of what is open closes it: only the memories leave their button within reach.
        setIsOpen(!(isOpen && surface?.kind === next.kind));
    };

    const handleCreateBranch = async (branchTitle: string) => {
        if (isValidThreadId(threadId)) {
            try {
                await createBranch(threadId, messageIndex, branchTitle, message.id);
            } catch (error) {
                console.error("Failed to create branch:", error);
                throw error;
            }
        }

        setIsOpen(false);
    };

    const draw = (id: EntryId) => {
        const Entry = ENTRIES[id];

        return (
            <Entry
                hasText={messageText.length > 0 && message.parts.some((part) => part.type === "text" && part.text.length > 0)}
                key={id}
                message={message}
                messageText={messageText}
                onCopyPlain={onCopyPlain}
                onEdit={onEdit}
                onOpen={openSurface}
            />
        );
    };

    return (
        <>
            {quick.length > 0 && <EntryPlaceContext value="bar">{quick.map((id) => draw(id))}</EntryPlaceContext>}

            <DropdownMenu>
                <DropdownMenuTrigger
                    render={
                        <Button
                            aria-label={t`Message actions`}
                            className="pointer-coarse:size-11"
                            ref={triggerReference}
                            size="icon-sm"
                            type="button"
                            variant="ghost"
                        >
                            <DotsThreeIcon aria-hidden="true" className="size-4" />
                        </Button>
                    }
                />
                <DropdownMenuContent align={role === "reply" ? "start" : "end"} className="w-64">
                    {ENTRY_GROUPS[role].map((group) => (
                        <EntryGroup key={group[0]}>{group.filter((id) => !quick.includes(id)).map((id) => draw(id))}</EntryGroup>
                    ))}
                    <EntryGroup>
                        <DropdownMenuItem onClick={() => openSurface({ kind: "quickEntries" })}>
                            <SlidersHorizontalIcon aria-hidden="true" className="size-4" />
                            {t`Choose quick buttons…`}
                        </DropdownMenuItem>
                    </EntryGroup>
                </DropdownMenuContent>
            </DropdownMenu>

            {surface?.kind === "fork" && <ForkBranchDialog onCancel={() => setIsOpen(false)} onCreate={handleCreateBranch} open={isOpen} />}
            {surface?.kind === "evalCase" && <SaveEvalCaseDialog message={message} onOpenChange={setIsOpen} open={isOpen} />}
            {surface?.kind === "generate" && (
                <GenerationDialog key={surface.mode} messageText={messageText} mode={surface.mode} onOpenChange={setIsOpen} open={isOpen} threadId={threadId} />
            )}
            {surface?.kind === "memories" && message.memoryUsage && (
                <MemoryUsagePopover anchor={triggerReference} onOpenChange={setIsOpen} open={isOpen} usage={message.memoryUsage} />
            )}
            {/* Not tied to the offer: a restore that succeeds ends it, and its result is still to be read. */}
            {surface?.kind === "restoreFiles" && isValidThreadId(threadId) && (
                <RestoreFilesDialog messageId={message.id} onOpenChange={setIsOpen} open={isOpen} threadId={threadId} />
            )}
            {surface?.kind === "quickEntries" && <QuickEntriesDialog onOpenChange={setIsOpen} open={isOpen} role={role} />}
        </>
    );
};

export default MessageMoreMenu;
