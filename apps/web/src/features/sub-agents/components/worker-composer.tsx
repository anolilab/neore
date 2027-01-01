"use client";

/**
 * The composer of a worker's own thread. A worker takes a turn only through `dispatchToWorker`, so
 * this replaces the chat composer there: one message starts one run, and the run's reply lands in
 * the thread as it does for the lead's messages. The `clientId` is kept until the send is answered,
 * so a retry of a send that may have landed returns the same run instead of starting a second.
 */

import { useLingui } from "@lingui/react/macro";
import { stripHiddenText } from "@neore/ai/utils";
import type { Id } from "@neore/backend/dataModel";
import { typedBox } from "@neore/backend/not-typed-text";
import { Button } from "@neore/ui/components/button";
import { Textarea } from "@neore/ui/components/textarea";
import { PaperPlaneTiltIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { FC, KeyboardEvent } from "react";
import { useRef, useState } from "react";

import BrowserLiveView from "@/features/chat/browser-live-view/browser-live-view";
import HostQuoteChips from "@/features/chat/host/host-quote-chips";
import type { HostQuote } from "@/features/chat/host/host-quotes";
import { composeHostPrompt } from "@/features/chat/host/host-quotes";
import { isWorkerDraftOwn, peekWorkerDraft } from "@/features/chat/split/composer-drafts";
import { beginDirectSend, refuseDirectSend, returnDirectSend, settleDirectSend, useReturnedSends, withReturned } from "@/features/chat/split/direct-sends";
import { useKeptBoxDraft } from "@/features/chat/split/use-kept-box-draft";
import { useComposerPrefill } from "@/features/chat/thread/composer-prefill";
import { isHeldSendAndNextKeyRepeat } from "@/features/keyboard/lib/send-and-next-binding";
import isImeKey from "@/lib/is-ime-key";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

interface WorkerComposerProps {
    archived: boolean;
    busy: boolean;
    className?: string;
    /** How a message sent while a run is going is handled; only `queue` is offered, since only it is built. */
    followUp: "none" | "queue" | "steer" | "steer-restart";
    workerId: string;
}

const WorkerComposer: FC<WorkerComposerProps> = ({ archived, busy, className, followUp, workerId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    // The text is kept per worker: its composer unmounts when focus moves to another pane, and comes back with the text.
    const [text, setText] = useState(() => peekWorkerDraft(workerId) ?? "");
    const draft = useRef(text);
    // Whether nothing but the person's own words is in the box, by the rule of every message box (`typedBox`): only then a name in them counts for a coding agent.
    const typing = useRef(text === "" || isWorkerDraftOwn(workerId) ? typedBox.empty : typedBox.filled());
    // The named prompts beside the box: they go into the message ahead of the typed text, as in the coding-agent composer. The ref
    // is the truth, so one added while a send is finishing is not lost to a render.
    const [prompts, setPrompts] = useState<HostQuote[]>([]);
    const promptsRef = useRef<HostQuote[]>([]);
    const changePrompts = (next: HostQuote[]) => {
        promptsRef.current = next;
        setPrompts(next);
    };
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    // The fix prompts added while a send runs (`null` when none runs): they were not sent, so they outlast it.
    const prefillsDuringSend = useRef<string[] | null>(null);
    // What a send that is running carries: the box is not kept with it when the thread is left, or it would be sent twice.
    const sending = useRef<{ prompts: ReadonlyArray<HostQuote>; typed: string } | undefined>(undefined);
    const send = useMutation(crpc.sub_agents.functions.dispatchToWorker.mutationOptions());

    // The chips are kept as the text they stand for, as the cloud composer keeps its own.
    /** The one way for the app to put words in the box: they are not the person's, or not known to be. */
    const fill = (next: string) => {
        draft.current = next;
        typing.current = typedBox.filled();
        setText(next);
    };
    const isAllOwn = (): boolean => typing.current.isTyped && promptsRef.current.length === 0;

    useKeptBoxDraft(
        workerId,
        () => {
            const left = promptsRef.current.filter((prompt) => sending.current?.prompts.includes(prompt) !== true);
            const typed = draft.current.trim() === sending.current?.typed ? "" : draft.current;

            return left.length === 0 ? typed : composeHostPrompt(left, typed);
        },
        // Kept in memory alone: with no account to store it under, nothing is restored either.
        { isOwn: isAllOwn, isTyped: isAllOwn, onRestore: () => {}, revision: "", userId: undefined },
    );

    // A fix prompt from the header's pull request chip (`composer-prefill.ts`): added after the draft, never sent. A
    // worker's thread id is its worker id.
    useComposerPrefill(workerId, (prefill, label) => {
        // Cleaned of hidden characters: the prompt quotes host text (review bodies) that the worker would otherwise read.
        const { text: clean } = stripHiddenText(prefill);

        if (label !== undefined) {
            if (promptsRef.current.every((prompt) => prompt.text !== clean)) {
                changePrompts([...promptsRef.current, { id: crypto.randomUUID(), messageId: "", prompt: label, text: clean }]);
            }
        } else if (!draft.current.includes(clean)) {
            const next = draft.current.trim() === "" ? clean : `${draft.current.trimEnd()}\n${clean}`;

            prefillsDuringSend.current?.push(clean);
            fill(next);
        }

        textareaRef.current?.focus();
    });

    // A message sent from here before the chat was left, and refused after: back in the box, with the reason it would have shown.
    const isGone = useReturnedSends(workerId, ({ error, isOwn, text: returned }) => {
        const next = withReturned(draft.current, returned);

        if (isOwn === true) {
            draft.current = next;
            setText(next);
        } else {
            fill(next);
        }

        showError(error instanceof Error ? error : t`Could not send the message.`);
    });

    let notice: string | undefined;

    if (archived) {
        notice = t`This worker is archived. Restore it to message it again.`;
    } else if (busy) {
        notice = followUp === "queue" ? t`The worker is busy. Your message runs after the earlier ones.` : t`The worker is working on an earlier message.`;
    }

    const typedNow = text.trim();
    const message = composeHostPrompt(prompts, typedNow);
    const canSend = message.length > 0 && !archived && (!busy || followUp === "queue") && !send.isPending;

    const submit = async () => {
        if (!canSend) {
            return;
        }

        // The id is the text's (`direct-sends.ts`): the same message sent again, from here or a later box, is one run. A changed one is new.
        const { id } = beginDirectSend(workerId, message);

        const own = isAllOwn();

        prefillsDuringSend.current = [];
        sending.current = { prompts, typed: typedNow };

        // The promise, not `mutate`'s callbacks: those are dropped when the composer is gone before the answer.
        const failure = await send
            .mutateAsync({ clientId: id, message, ...(own && { own }), workerId: workerId as Id<"threads"> })
            .then(() => undefined)
            .catch((error: unknown) => {
                return { error };
            });
        const prefills = prefillsDuringSend.current;

        prefillsDuringSend.current = null;
        sending.current = undefined;

        if (failure !== undefined) {
            refuseDirectSend(workerId, id, true);

            if (!isGone.current || !returnDirectSend(workerId, { error: failure.error, isOwn: own, text: message })) {
                showError(failure.error instanceof Error ? failure.error : t`Could not send the message.`);
            }

            return;
        }

        settleDirectSend(workerId, id);

        // What joined the draft while the send ran (a fix prompt from the header, words typed after the message) stays; the sent text
        // goes. A draft edited inside the sent text keeps its edit, as the coding-agent box does: the person's words are never deleted
        // by the success of a send they did not make; only the fix prompts that arrived meanwhile are told apart from it.
        const typed = draft.current.trimStart();
        let rest = draft.current;

        if (typed.startsWith(typedNow)) {
            rest = typed.slice(typedNow.length).trimStart();
        } else if (prefills.length > 0) {
            rest = prefills.filter((prefill) => typed.includes(prefill)).join("\n");
        }

        if (rest !== draft.current) {
            draft.current = rest;
            typing.current = typedBox.sent(typing.current, rest === "");
            setText(rest);
        }

        changePrompts(promptsRef.current.filter((prompt) => !prompts.includes(prompt)));
    };

    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        // The key that ran send-and-next is still down: its repeat is not a send, in this composer or the next thread's.
        if (isHeldSendAndNextKeyRepeat(event.nativeEvent)) {
            event.preventDefault();

            return;
        }

        if (event.key !== "Enter" || event.shiftKey || isImeKey(event.nativeEvent)) {
            return;
        }

        event.preventDefault();
        void submit();
    };

    return (
        <div className={className}>
            {/* A cloud worker drives the browser too: watch it live, read-only, as from the chat composer. */}
            <BrowserLiveView threadId={workerId as Id<"threads">} />
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    void submit();
                }}
            >
                {notice && (
                    // An archived worker's input is disabled: its notice is where focus lands when a handoff opens this chat.
                    // repo-rule-disable-next-line live-region-mounted-with-its-message -- a focus target for a handoff: it takes focus only with its text, so it cannot stay mounted empty
                    <p
                        className="text-muted-foreground mb-2 text-xs"
                        data-focus-fallback={archived ? "" : undefined}
                        role="status"
                        tabIndex={archived ? -1 : undefined}
                    >
                        {notice}
                    </p>
                )}
                <HostQuoteChips
                    onEditPrompt={(prompt) => {
                        changePrompts(promptsRef.current.filter((other) => other !== prompt));
                        fill(composeHostPrompt([prompt], draft.current));
                        textareaRef.current?.focus();
                    }}
                    onRemove={(promptId) => {
                        changePrompts(promptsRef.current.filter((prompt) => prompt.id !== promptId));
                        textareaRef.current?.focus();
                    }}
                    quotes={prompts}
                />
                <div className="flex items-end gap-2">
                    <Textarea
                        aria-label={t`Message the worker`}
                        className="min-h-[44px] flex-1"
                        // The box is the composer's focus area for F6, as the cloud composer's editor is (`composer-tiptap/editor-attributes.ts`).
                        data-focus-area="composer"
                        disabled={archived}
                        onChange={(event) => {
                            if ((event.nativeEvent as InputEvent).inputType?.startsWith("history")) {
                                typing.current = typedBox.undone(typing.current);
                            }

                            draft.current = event.target.value;
                            setText(event.target.value);
                        }}
                        onKeyDown={onKeyDown}
                        placeholder={t`Message the worker...`}
                        ref={textareaRef}
                        value={text}
                    />
                    <Button aria-label={t`Send`} disabled={!canSend} size="icon" type="submit">
                        <PaperPlaneTiltIcon aria-hidden="true" />
                    </Button>
                </div>
            </form>
        </div>
    );
};

export default WorkerComposer;
