/**
 * ComposerFollowupSuggestions - Follow-up suggestions for the composer
 *
 * Fetches suggestions via action which returns cached suggestions from DB
 * or generates new ones if needed.
 */
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useUnlockProof } from "@neore/client-runtime";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { CaretDownIcon, PlusIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { clsx } from "clsx";
import { AnimatePresence, motion } from "motion/react";
import type { FC } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { afterLastContextReset, isClearDivider } from "@/features/chat/core/context/chat-action-shared";
import { useChatIsRunning, useChatMessages, useChatThread } from "@/features/chat/core/context/chat-context";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { markComposerDraft } from "@/features/chat/core/utils/draft-origin";
import { getValidThreadId } from "@/features/chat/core/utils/thread-id";
import usePromptImprovementStore from "@/features/chat/prompt-improvement/stores/prompt-improvement-store";
import { useCRPC } from "@/lib/lunora/crpc";

import { useIsAtBottom } from "./at-bottom-context";

("use client");

const ComposerFollowupSuggestions: FC = () => {
    const { t } = useLingui();
    const { thread, threadId } = useChatThread();
    // A locked chat's cache is read only with its unlock proof, as the next-prompt read is.
    const unlockProof = useUnlockProof(threadId);
    // A locked chat without its proof is not read, and nothing that was read before it locked is shown.
    const lockedWithoutProof = Boolean(thread?.lockedAt) && !unlockProof;
    const { messages } = useChatMessages();
    const isRunning = useChatIsRunning();
    // Booleans, so typing does not re-render the suggestions on every keystroke.
    const hasComposerText = useChatUIStore((state) => state.composerText.trim().length > 0);
    const isComposerEmpty = useChatUIStore((state) => state.composerText === "");
    const setComposerText = useChatUIStore((state) => state.setComposerText);
    const isAtBottom = useIsAtBottom();
    const isPromptImprovementOpen = usePromptImprovementStore((state) => state.isOpen);

    const validThreadId = getValidThreadId(threadId);

    const crpc = useCRPC();

    const [suggestions, setSuggestions] = useState<string[]>([]);
    // The reply the loaded suggestions are for: when the reply on screen changes, the chips wait for the effect below and do not show.
    const [suggestionsReplyId, setSuggestionsReplyId] = useState<string | undefined>(undefined);
    const [isLoading, setIsLoading] = useState(false);
    const [isOpen, setIsOpen] = useState(false);
    const isFirstLoadRef = useRef(true);
    const previousSuggestionsRef = useRef<string[]>([]);
    const userManuallyClosedRef = useRef(false);
    const userManuallyOpenedRef = useRef(false);
    const previousThreadIdRef = useRef<string | undefined>(undefined);

    // Only the messages after the last `/clear` divider: a reply from before it is no longer what the chat continues from.
    const inContext = useMemo(() => afterLastContextReset(messages), [messages]);
    // A switch divider is a system row below the reply the suggestions are for; the server's cache skips it too.
    const lastMessage = inContext.findLast((message) => message.role !== "system") ?? null;
    const lastMessageRole = useMemo(() => lastMessage?.role, [lastMessage]);

    const hasUserMessage = useMemo(() => inContext.some((message) => message.role === "user"), [inContext]);

    // Conditions for when we should show/fetch suggestions
    const shouldFetchConditions = useMemo(
        () => validThreadId && !isRunning && inContext.length > 0 && lastMessage && lastMessageRole === "assistant" && hasUserMessage,
        [validThreadId, isRunning, inContext.length, lastMessage, lastMessageRole, hasUserMessage],
    );

    // Determine if we should show the suggestions
    const shouldShow = shouldFetchConditions && suggestions.length > 0 && !lockedWithoutProof && suggestionsReplyId === lastMessage?.id;

    // The newest `/clear` divider: suggestions loaded before it are for the context it ended, so they go with it.
    const lastResetId = useMemo(() => messages.findLast((message) => isClearDivider(message))?.id, [messages]);
    const previousResetIdRef = useRef(lastResetId);

    // Reset state when the thread changes, or when a `/clear` starts a new context in it
    useEffect(() => {
        if (previousThreadIdRef.current === threadId && previousResetIdRef.current === lastResetId) {
            return;
        }

        previousThreadIdRef.current = threadId;
        previousResetIdRef.current = lastResetId;
        isFirstLoadRef.current = true;
        userManuallyClosedRef.current = false;
        userManuallyOpenedRef.current = false;
        previousSuggestionsRef.current = [];
        setSuggestions([]);
        setSuggestionsReplyId(undefined);
        setIsOpen(false);
    }, [threadId, lastResetId]);

    // Read the suggestions the backend cached after the reply. Reactive, so they appear when the generator writes them. Nothing here calls a model.
    const { data: cachedFollowups, isFetching: isFetchingCached } = useQuery({
        ...crpc.chat.functions.getCachedFollowupSuggestions.queryOptions({
            lastMessageId: lastMessage?.id,
            threadId: validThreadId as Id<"threads">,
            unlockProof,
        }),
        // A locked chat without its proof is not read (see `use-next-prompt-suggestion.ts`).
        enabled: Boolean(shouldFetchConditions) && !lockedWithoutProof,
    });

    useEffect(() => {
        if (!shouldFetchConditions) {
            return;
        }

        setIsLoading(isFetchingCached && cachedFollowups === undefined);

        // Only the suggestions for the reply on screen: a cache entry for an older reply, or none, shows nothing.
        const cachedForReply = cachedFollowups && cachedFollowups.lastMessageId === lastMessage?.id ? cachedFollowups : null;

        setSuggestions(cachedForReply ? cachedForReply.suggestions : []);
        setSuggestionsReplyId(cachedForReply ? lastMessage?.id : undefined);
    }, [shouldFetchConditions, cachedFollowups, isFetchingCached, lastMessage?.id]);

    // Handle new suggestions arriving
    useEffect(() => {
        if (!shouldShow) {
            if (isOpen && !isLoading) {
                setIsOpen(false);
            }

            return;
        }

        const isFirstLoad = isFirstLoadRef.current;
        const hasText = hasComposerText;
        const isSuggestionsChanged = previousSuggestionsRef.current.length === 0 || previousSuggestionsRef.current.join("|") !== suggestions.join("|");

        if (isSuggestionsChanged) {
            previousSuggestionsRef.current = suggestions;

            if (suggestions.length > 0) {
                userManuallyClosedRef.current = false;
                userManuallyOpenedRef.current = false;

                if (isFirstLoad && !hasText) {
                    setIsOpen(true);
                    isFirstLoadRef.current = false;
                } else if (isFirstLoad) {
                    isFirstLoadRef.current = false;
                }
            }
        }
    }, [shouldShow, suggestions, hasComposerText, isOpen, isLoading]);

    const handleClick = useCallback(
        (suggestion: string) => {
            setComposerText(suggestion);
            // The model wrote it: sent, it is not the person's own words (`draft-origin.ts`).
            markComposerDraft("suggestion");
            userManuallyClosedRef.current = true;
            userManuallyOpenedRef.current = false;
            setIsOpen(false);
        },
        [setComposerText],
    );

    const toggleOpen = useCallback(() => {
        const isNewState = !isOpen;

        userManuallyOpenedRef.current = isNewState;
        userManuallyClosedRef.current = !isNewState;

        setIsOpen(isNewState);
    }, [isOpen]);

    // Auto close/open based on scroll position and composer text
    // Note: We use functional update to avoid isOpen in dependencies (prevents infinite loop)
    useEffect(() => {
        const wasManuallyOpened = userManuallyOpenedRef.current;
        const wasManuallyClosed = userManuallyClosedRef.current;
        const hasText = hasComposerText;

        setIsOpen((currentIsOpen) => {
            if (hasText && currentIsOpen && !wasManuallyOpened) {
                return false;
            }

            if (!isAtBottom && currentIsOpen && !wasManuallyOpened) {
                return false;
            }

            if (isAtBottom && !currentIsOpen && suggestions.length > 0 && !hasText && !wasManuallyClosed) {
                return true;
            }

            return currentIsOpen;
        });
    }, [isAtBottom, suggestions.length, hasComposerText]);

    // Re-open when composer text is cleared
    useEffect(() => {
        if (!(isComposerEmpty && suggestions.length > 0)) {
            return;
        }

        userManuallyClosedRef.current = false;

        if (isAtBottom) {
            setIsOpen(true);
        }
    }, [isComposerEmpty, suggestions.length, isAtBottom]);

    if (isLoading || !shouldShow || isPromptImprovementOpen) {
        return null;
    }

    return (
        <div className="relative">
            <motion.div
                animate={{
                    paddingBottom: isOpen ? "1rem" : "0.375rem",
                }}
                className={clsx("absolute right-0 bottom-0 left-0 -mb-2 overflow-hidden rounded-t-lg pl-1.5", suggestions.length < 4 && "pr-1.5")}
                initial={false}
                transition={{ duration: 0.3, ease: "easeOut" }}
            >
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <button
                                aria-expanded={isOpen}
                                aria-label={isOpen ? t`Hide follow-up suggestions` : t`Show follow-up suggestions`}
                                className="group focus-visible:ring-ring/50 relative flex w-full cursor-pointer items-center py-1 transition-colors outline-none focus-visible:ring-1"
                                onClick={toggleOpen}
                                type="button"
                            >
                                <div
                                    className={cn(
                                        "text-muted-foreground group-hover:text-foreground mx-auto size-4 shrink-0 transition-transform duration-300 ease-in-out",
                                        !isOpen && "rotate-180",
                                    )}
                                >
                                    <CaretDownIcon className="size-4" />
                                </div>
                            </button>
                        }
                    />
                    <TooltipContent side="top">{isOpen ? t`Hide follow-up suggestions` : t`Show follow-up suggestions`}</TooltipContent>
                </Tooltip>
                <AnimatePresence>
                    {isOpen && (
                        <motion.div
                            animate={{ height: "auto", opacity: 1 }}
                            className="w-full overflow-hidden"
                            exit={{ height: 0, opacity: 0 }}
                            initial={{ height: 0, opacity: 0 }}
                            transition={{ duration: 0.3, ease: "easeOut" }}
                        >
                            <motion.div
                                animate={{ opacity: 1 }}
                                className="flex flex-wrap gap-2 px-2 pb-1"
                                initial={{ opacity: 0 }}
                                key={suggestions.join("|")}
                                transition={{ duration: 0.2 }}
                            >
                                {suggestions.map((suggestion, index) => (
                                    <motion.button
                                        animate={{ opacity: 1, y: 0 }}
                                        className={cn(
                                            "group flex max-w-xs cursor-pointer items-center gap-1.5 rounded-2xl border px-3 py-1.5 text-left text-sm transition-all outline-none",
                                            "border-border/50 bg-surface-row hover:bg-surface-row-hover",
                                            "focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-offset-1",
                                            "active:scale-[0.98]",
                                        )}
                                        initial={{ opacity: 0, y: 6 }}
                                        key={suggestion}
                                        onClick={() => handleClick(suggestion)}
                                        transition={{ delay: index * 0.04, duration: 0.2 }}
                                        type="button"
                                    >
                                        <PlusIcon className="text-muted-foreground size-3 shrink-0 opacity-60" />
                                        <span className="text-foreground truncate leading-snug transition-colors">{suggestion}</span>
                                    </motion.button>
                                ))}
                            </motion.div>
                        </motion.div>
                    )}
                </AnimatePresence>
            </motion.div>
        </div>
    );
};

export default ComposerFollowupSuggestions;
