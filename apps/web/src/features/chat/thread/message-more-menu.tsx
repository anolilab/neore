"use client";

/**
 * Everything that can be done with a message beside what stands under it (copy, regenerate, edit), in one menu. What an entry opens (a dialog,
 * the memories) is drawn here, beside the menu: the menu's own content goes as it closes.
 */
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { getVisibleUserText } from "@neore/chat-ui/utils/page-context";
import { Button } from "@neore/ui/components/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@neore/ui/components/dropdown-menu";
import {
    BrainIcon,
    DotsThreeIcon,
    DownloadSimpleIcon,
    FileTextIcon,
    FlaskIcon,
    GitBranchIcon,
    ImageIcon,
    MicrophoneIcon,
    PencilSimpleIcon,
    PushPinIcon,
    VideoCameraIcon,
} from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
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
import { ReadAloudItem } from "./read-aloud-controls";
import RestoreToInputItem from "./restore-to-input-item";

/** What an entry of the menu opened. */
type Opened = GenerationMode | "evalCase" | "fork" | "memories" | "restoreFiles";

const GENERATION_MODES: ReadonlyArray<Opened | undefined> = ["image", "video", "speech-to-text"] satisfies GenerationMode[];

const isGeneration = (opened: Opened | undefined): opened is GenerationMode => GENERATION_MODES.includes(opened);

interface MessageMenuProps {
    message: UIMessage;
    messageIndex: number;
    onCopyPlain: () => void;
    /** Edits the reply in place. A prompt's Edit stands under it. */
    onEdit?: () => void;
}

/** The entries for both kinds of message: taking its text along, and marking it. */
const TextEntries: FC<{ hasText: boolean; message: UIMessage; messageText: string; onCopyPlain: () => void }> = ({
    hasText,
    message,
    messageText,
    onCopyPlain,
}) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { model: currentModel, threadId } = useChatThreadIdentity();
    const models = useFeatureFlaggedModels();
    const { mutate: createPin } = useMutation(crpc.chat.pins.functions.createPin.mutationOptions());
    const isTextModel = (findModelById(models, currentModel)?.mode ?? "text") === "text";
    // A pin keeps its text on the server, where nothing marks it as lines of a file: such a prompt is not offered for pinning.
    const canPin = !(message.role === "user" && carriesFileQuote(messageText));

    const handlePin = () => {
        if (!threadId) {
            return;
        }

        createPin(
            // `threadId` comes from the chat context, which is seeded from the
            // `/chat/$threadId` route param, so it is a plain string naming a real thread.
            { messageId: message.id, messageRole: message.role, selectedText: messageText || undefined, threadId: threadId as Id<"threads"> },
            {
                onError: (error) => showError(error as Error),
                onSuccess: () => {
                    trackEvent("message_pinned", { has_note: false, kind: "message" });
                    useChatUIStore.getState().setActiveRightSidebarTab("pins");
                },
            },
        );
    };

    return (
        <DropdownMenuGroup>
            {hasText && (
                <>
                    <DropdownMenuItem onClick={onCopyPlain}>
                        <FileTextIcon aria-hidden="true" className="size-4" />
                        {t`Copy as plain text`}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => saveBlob(new Blob([messageText], { type: "text/markdown" }), "message.md")}>
                        <DownloadSimpleIcon aria-hidden="true" className="size-4" />
                        {t`Download as Markdown`}
                    </DropdownMenuItem>
                </>
            )}
            {message.role === "user" && <CopyPromptLinkItem message={message} />}
            {isTextModel && canPin && (
                <DropdownMenuItem onClick={handlePin}>
                    <PushPinIcon aria-hidden="true" className="size-4" />
                    {t`Pin message`}
                </DropdownMenuItem>
            )}
            {isTextModel && <SelectMessagesItem messageId={message.id} />}
        </DropdownMenuGroup>
    );
};

const PromptEntries: FC<{ message: UIMessage; onOpen: (opened: Opened) => void }> = ({ message, onOpen }) => (
    <DropdownMenuGroup>
        <RestoreToInputItem message={message} />
        <RestoreFilesItem messageId={message.id} onOpen={() => onOpen("restoreFiles")} />
    </DropdownMenuGroup>
);

const ReplyEntries: FC<{ hasText: boolean; message: UIMessage; messageText: string; onEdit?: () => void; onOpen: (opened: Opened) => void }> = ({
    hasText,
    message,
    messageText,
    onEdit,
    onOpen,
}) => {
    const { t } = useLingui();
    const { model: currentModel, threadId } = useChatThreadIdentity();
    const { isAnonymous } = useIsAnonymous();
    const models = useFeatureFlaggedModels();
    const isTextModel = (findModelById(models, currentModel)?.mode ?? "text") === "text";
    const canMake = (mode: GenerationMode): boolean => hasText && models.some((model) => model.enabled && model.mode === mode);
    const makes = [
        { icon: ImageIcon, label: t`Generate image`, mode: "image" },
        { icon: VideoCameraIcon, label: t`Generate video`, mode: "video" },
        { icon: MicrophoneIcon, label: t`Generate voice`, mode: "speech-to-text" },
    ] as const;
    const offered = makes.filter(({ mode }) => canMake(mode));

    return (
        <>
            <DropdownMenuGroup>
                {isValidThreadId(threadId) && (
                    <DropdownMenuItem onClick={() => onOpen("fork")}>
                        <GitBranchIcon aria-hidden="true" className="size-4" />
                        {t`Fork conversation`}
                    </DropdownMenuItem>
                )}
                {onEdit && (
                    <DropdownMenuItem onClick={onEdit}>
                        <PencilSimpleIcon aria-hidden="true" className="size-4" />
                        {t`Edit`}
                    </DropdownMenuItem>
                )}
                {hasText && <ReadAloudItem messageId={message.id} text={messageText} />}
                {hasText && <TranslateItem messageId={message.id} />}
            </DropdownMenuGroup>
            {offered.length > 0 && (
                <>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                        {offered.map(({ icon: Icon, label, mode }) => (
                            <DropdownMenuItem key={mode} onClick={() => onOpen(mode)}>
                                <Icon aria-hidden="true" className="size-4" />
                                {label}
                            </DropdownMenuItem>
                        ))}
                    </DropdownMenuGroup>
                </>
            )}
            {(message.memoryUsage || (hasText && isTextModel && !isAnonymous)) && (
                <>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                        {message.memoryUsage && (
                            <DropdownMenuItem onClick={() => onOpen("memories")}>
                                <BrainIcon aria-hidden="true" className="size-4" />
                                {t`Memories used (${message.memoryUsage.count})`}
                            </DropdownMenuItem>
                        )}
                        {/* Evals need an account; an anonymous user could not own a dataset to save into. */}
                        {hasText && isTextModel && !isAnonymous && (
                            <DropdownMenuItem onClick={() => onOpen("evalCase")}>
                                <FlaskIcon aria-hidden="true" className="size-4" />
                                {t`Save as eval case`}
                            </DropdownMenuItem>
                        )}
                    </DropdownMenuGroup>
                </>
            )}
        </>
    );
};

const MessageMoreMenu: FC<MessageMenuProps> = ({ message, messageIndex, onCopyPlain, onEdit }) => {
    const { t } = useLingui();
    const { threadId } = useChatThreadIdentity();
    const { createBranch } = useThreadManager(true);
    const triggerReference = useRef<HTMLButtonElement>(null);
    const [opened, setOpened] = useState<Opened>();
    // The text content, without an attached web page's wrapped text (`getVisibleUserText`). A page-only message has parts to copy but no text.
    const messageText = getVisibleUserText(message);
    const hasText = messageText.length > 0 && message.parts.some((part) => part.type === "text" && part.text.length > 0);
    const isReply = message.role === "assistant";

    const close = () => setOpened(undefined);
    const closeUnless = (open: boolean) => {
        if (!open) {
            close();
        }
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

        close();
    };

    return (
        <>
            <DropdownMenu>
                <DropdownMenuTrigger
                    render={
                        <Button aria-label={t`Message actions`} ref={triggerReference} size="icon-sm" type="button" variant="ghost">
                            <DotsThreeIcon aria-hidden="true" className="size-4" weight="bold" />
                        </Button>
                    }
                />
                <DropdownMenuContent align={isReply ? "start" : "end"} className="w-64">
                    <TextEntries hasText={hasText} message={message} messageText={messageText} onCopyPlain={onCopyPlain} />
                    <DropdownMenuSeparator />
                    {isReply ? (
                        <ReplyEntries hasText={hasText} message={message} messageText={messageText} onEdit={onEdit} onOpen={setOpened} />
                    ) : (
                        <PromptEntries message={message} onOpen={setOpened} />
                    )}
                </DropdownMenuContent>
            </DropdownMenu>

            {isReply && <ForkBranchDialog onCancel={close} onCreate={handleCreateBranch} open={opened === "fork"} />}
            {opened === "evalCase" && <SaveEvalCaseDialog message={message} onOpenChange={closeUnless} open />}
            {isGeneration(opened) && <GenerationDialog messageText={messageText} mode={opened} onOpenChange={closeUnless} open threadId={threadId} />}
            {opened === "memories" && message.memoryUsage && (
                <MemoryUsagePopover anchor={triggerReference} onOpenChange={closeUnless} open usage={message.memoryUsage} />
            )}
            {/* Stays until the person closes it: a restore that succeeds ends the offer, and its result is still to be read. */}
            {opened === "restoreFiles" && isValidThreadId(threadId) && (
                <RestoreFilesDialog messageId={message.id} onOpenChange={closeUnless} open threadId={threadId} />
            )}
        </>
    );
};

export default MessageMoreMenu;
