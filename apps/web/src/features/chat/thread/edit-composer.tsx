"use client";

/**
 * EditComposer - Inline editor for user messages and assistant replies
 *
 * A user message is submitted via editMessage from context (a new reply is
 * generated). A reply's text is replaced in place by `agent_branches.editAssistantReply`,
 * with no model call. In a coding-agent chat a prompt is sent to the computer again in place of the earlier one, and a review sent
 * from the diff opens as comments. Receives the message as a prop to display original content during exit animation.
 */

import { useLingui } from "@lingui/react/macro";
import { MAX_PROMPT_CHARS } from "@neore/ai/constants";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { Separator } from "@neore/ui/components/separator";
import { useMutation } from "@tanstack/react-query";
import { CheckIcon, PlusIcon, XIcon } from "lucide-react";
import { motion } from "motion/react";
import type { ChangeEvent, FC, KeyboardEvent } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useChatActions, useChatMessages, useChatThread } from "@/features/chat/core/context/chat-context";
import { isValidThreadId } from "@/features/chat/core/hooks/use-validated-thread";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useDiffCommentStore } from "@/features/chat/host/diff-comments-store";
import { MAX_HOST_PROMPT_CHARS } from "@/features/chat/host/host-send";
import { draftFromSent, parseDiffComments } from "@/features/chat/host/parse-diff-comments";
import useHostEdit from "@/features/chat/host/use-host-edit";
import type { UIMessage } from "@/lib/agent";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { ComposerLengthNotice } from "./composer-length-notice";

interface EditComposerProps {
    message: UIMessage;
}

const TextEditComposer: FC<EditComposerProps & { isHostPrompt: boolean }> = ({ isHostPrompt, message }) => {
    const { t } = useLingui();
    const { editMessage } = useChatActions();
    const { threadId } = useChatThread();
    const crpc = useCRPC();
    const { isSending, send: sendFromHere } = useHostEdit(message.id, threadId);
    const { isPending: isSavingReply, mutateAsync: editReply } = useMutation(crpc.agent.branches.editAssistantReply.mutationOptions());

    const isPending = isSavingReply || isSending;

    // Edit state from store
    const stopEditing = useChatUIStore((state) => state.stopEditing);

    const textareaRef = useRef<HTMLTextAreaElement>(null);

    // Local state for the text being edited (initialized from message)
    const [editText, setEditText] = useState(message.text || "");

    // The cap is for what a person sends; an assistant reply is stored text, so a long one stays editable.
    const isOverCap = message.role === "user" && editText.length > (isHostPrompt ? MAX_HOST_PROMPT_CHARS : MAX_PROMPT_CHARS);
    const lengthNoticeId = useId();

    // Focus textarea on mount and move cursor to end
    useEffect(() => {
        if (!textareaRef.current) {
            return;
        }

        textareaRef.current.focus();
        textareaRef.current.selectionStart = textareaRef.current.value.length;
        textareaRef.current.selectionEnd = textareaRef.current.value.length;
    }, []);

    // Auto-resize textarea
    useEffect(() => {
        const textarea = textareaRef.current;

        if (!textarea) {
            return;
        }

        textarea.style.height = "auto";
        textarea.style.height = `${textarea.scrollHeight}px`;
    }, [editText]);

    const handleSubmit = async () => {
        if (!editText.trim() || isPending || isOverCap) {
            return;
        }

        if (isHostPrompt) {
            // Stays open with the text kept when the computer cannot take it: the toast says why.
            if (await sendFromHere(editText.trim())) {
                stopEditing();
            }

            return;
        }

        if (message.role !== "assistant") {
            await editMessage(message.id, editText.trim());
            stopEditing();

            return;
        }

        if (!isValidThreadId(threadId)) {
            return;
        }

        try {
            // The reactive message list delivers the saved reply, so nothing to refresh here.
            await editReply({ messageId: message.id, text: editText.trim(), threadId: threadId as Id<"threads"> });
            stopEditing();
        } catch (error) {
            // Stay open with the text kept, so the edit can be retried.
            showError(error as Error);
        }
    };

    const handleCancel = () => {
        stopEditing();
    };

    const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            handleSubmit();
        } else if (e.key === "Escape") {
            e.preventDefault();
            handleCancel();
        }
    };

    const handleTextChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
        setEditText(e.target.value);
    };

    return (
        <motion.div
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="bg-sidebar border-sidebar-foreground relative z-10 mt-4 mb-6 w-full rounded-lg border p-1"
            exit={{ opacity: 0, scale: 0.95, y: -10 }}
            initial={{ opacity: 0, scale: 0.95, y: -10 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
        >
            <div className="outline-border bg-sidebar-foreground flex w-full flex-col items-start justify-end rounded-lg px-2.5 outline backdrop-blur-md transition-shadow focus-within:shadow-md dark:border-neutral-700 dark:outline-[#181818]!">
                <div className="flex w-full flex-row items-center justify-center gap-2">
                    <button
                        aria-label={t`Add attachment`}
                        className="text-foreground mb-0 flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-gray-100 dark:text-white dark:hover:bg-gray-800"
                        disabled
                        type="button"
                    >
                        <PlusIcon aria-hidden="true" className="size-5" />
                    </button>
                    <div className="my-4 h-full">
                        <Separator className="h-6" orientation="vertical" />
                    </div>
                    <textarea
                        aria-describedby={isOverCap || isHostPrompt ? lengthNoticeId : undefined}
                        aria-invalid={isOverCap}
                        className="text-foreground focus-visible:ring-ring/50 ml-1 flex min-h-8 w-full resize-none bg-transparent py-2 outline-none focus-visible:ring-1"
                        onChange={handleTextChange}
                        onKeyDown={handleKeyDown}
                        placeholder={message.role === "assistant" ? t`Edit the reply...` : t`Edit your message...`}
                        ref={textareaRef}
                        rows={1}
                        spellCheck
                        value={editText}
                    />
                </div>
            </div>

            {message.role === "user" && !isHostPrompt && <ComposerLengthNotice chars={editText.length} id={lengthNoticeId} />}
            {isHostPrompt && (
                <p className="text-muted-foreground px-3 text-xs" id={lengthNoticeId} role={isOverCap ? "alert" : undefined}>
                    {isOverCap
                        ? t`That message is too long to send from here.`
                        : t`The chat goes on from this message: what came after it leaves the chat. The agent still remembers it, and its files stay as they are.`}
                </p>
            )}

            <div className="m-1.5 flex items-center justify-end gap-2 self-end">
                <Button onClick={handleCancel} size="sm" variant="ghost">
                    <XIcon className="mr-1 h-4 w-4" />
                    {t`Cancel`}
                </Button>
                <Button disabled={!editText.trim() || isPending || isOverCap} onClick={handleSubmit} size="sm" variant="default">
                    <CheckIcon className="mr-1 h-4 w-4" />
                    {isHostPrompt ? t`Send from here` : t`Save`}
                </Button>
            </div>
        </motion.div>
    );
};

/**
 * A review sent from the diff goes back into the comment draft above the composer, with its lines marked in the diff again: a person
 * changes a comment there, not in a wall of quoted patch. Nothing is shown in its place; the message stays until the draft is sent.
 */
const ReviewReopener: FC<{ message: UIMessage; review: NonNullable<ReturnType<typeof parseDiffComments>>; threadId: string }> = ({
    message,
    review,
    threadId,
}) => {
    const { t } = useLingui();
    const { messages } = useChatMessages();
    const stopEditing = useChatUIStore((state) => state.stopEditing);

    useEffect(() => {
        const before = messages.slice(
            0,
            messages.findIndex((candidate) => candidate.id === message.id),
        );
        const paths = new Set(review.comments.map((comment) => comment.path));
        // The review is of the latest changes before it that hold its files.
        const reply = before.findLast((candidate) => candidate.hostChanges?.files.some((file) => paths.has(file.path)));
        const patch = reply?.hostChanges?.patch;

        const isOpened = useDiffCommentStore
            .getState()
            .reopen(threadId, message.id, draftFromSent(review.comments, reply && { id: reply.id, ...(typeof patch === "string" && { patch }) }));

        if (!isOpened) {
            showError(t`There are too many drafted comments to open this review beside them. Send or discard those first.`);
        }

        stopEditing();
    }, [message.id, messages, review, stopEditing, t, threadId]);

    return null;
};

const EditComposer: FC<EditComposerProps> = ({ message }) => {
    const { thread, threadId } = useChatThread();
    const isHostPrompt = thread?.runner === "host" && message.role === "user";
    const review = useMemo(() => (isHostPrompt ? parseDiffComments(message.text) : undefined), [isHostPrompt, message.text]);

    return review && threadId ? (
        <ReviewReopener message={message} review={review} threadId={threadId} />
    ) : (
        <TextEditComposer isHostPrompt={isHostPrompt} message={message} />
    );
};

export default EditComposer;
