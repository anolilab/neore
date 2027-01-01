"use client";

/**
 * "Review", in the row of a chat that waits for an approval: the open requests of that chat, answered without opening it.
 *
 * The button opens a popover (a sheet on a phone) that asks for the chat's open requests only when it opens. Each is the chat's own
 * approval card (`ToolApprovalView`) with its arguments open, offering Approve and Deny for that one call and nothing wider, and
 * Approve and Deny stay disabled until the request is on screen. A request this popover may not answer (the server decides: a
 * question, a secret card, a sign-in, a tool whose chat card shows more, arguments too long to show whole) says so and points to the
 * chat. The answer is not sent at once: it waits `ANSWER_UNDO_MS` in `pending-answers.ts`, and the row shows it with an Undo.
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@neore/ui/components/responsive-popover";
import { StatusMessage } from "@neore/ui/components/status-message";
import { CheckIcon, XIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useOpenChatLinkProps } from "@/features/chat/split/use-open-chat-link-props";
import { ToolApprovalView } from "@/features/chat/thread/tool-approval-view";
import { focusArea } from "@/features/keyboard/lib/focus-areas";
import { useCRPC } from "@/lib/lunora/crpc";

import { scheduleAnswer, undoAnswer, usePendingAnswerOf } from "../lib/pending-answers";

/** The row's small buttons: a line high beside the title, 44 px on a touch screen. */
const ROW_BUTTON = "-my-0.5 h-5 shrink-0 px-2 text-xs [@media(hover:none)]:h-11 [@media(hover:none)]:px-3 [@media(hover:none)]:text-sm";

interface OpenRequest {
    answerable: boolean;
    approvalId: string;
    hidesText?: boolean;
    input?: string;
    server?: string | null;
    tool?: string;
}

const OpenChatLink: FC<{ onOpen: () => void; threadId: string }> = ({ onOpen, threadId }) => {
    const { t } = useLingui();
    const linkProps = useOpenChatLinkProps();
    const { onClick, ...rest } = linkProps(threadId);

    return (
        <Link
            {...rest}
            className="text-primary-text focus-visible:ring-ring inline-flex min-h-6 items-center rounded-sm text-xs underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:outline-none [@media(hover:none)]:min-h-11"
            onClick={(event) => {
                onClick(event);
                onOpen();
            }}
            params={{ threadId }}
            search={{}}
            to="/chat/$threadId"
        >
            {t`Open chat`}
        </Link>
    );
};

/** What stands where a request will be, until it is on screen: its buttons exist but cannot be pressed. */
const LoadingRequest: FC = () => {
    const { t } = useLingui();

    return (
        <div aria-busy="true" className="surface-flat rounded-xl p-3" role="group">
            <p className="text-muted-foreground text-xs" role="status">
                {t`Loading what it will do…`}
            </p>
            <div className="mt-3 flex gap-2">
                <Button disabled size="sm">
                    <CheckIcon aria-hidden="true" />
                    {t`Approve`}
                </Button>
                <Button disabled size="sm" variant="outline">
                    <XIcon aria-hidden="true" />
                    {t`Deny`}
                </Button>
            </div>
        </div>
    );
};

const RequestCard: FC<{ onAnswered: () => void; request: OpenRequest & { input: string; tool: string }; threadId: string; userId: string | undefined }> = ({
    onAnswered,
    request,
    threadId,
    userId,
}) => {
    const { t } = useLingui();
    const { server, tool } = request;
    // The chat's own heading for a plain tool call, so the same words stand in both places.
    const heading = server ? t`Allow "${tool}" from ${server}?` : t`Allow "${tool}"?`;

    return (
        <ToolApprovalView
            canAllowForAPeriod={false}
            canAlwaysAllow={false}
            disabled={userId === undefined}
            heading={heading}
            input={request.input}
            inputHidesText={request.hidesText}
            inputOpen
            isOwner
            onceOnly
            onRespond={(decision) => {
                if (userId === undefined || (decision !== "approve" && decision !== "deny")) {
                    return;
                }

                scheduleAnswer({ approvalId: request.approvalId, decision, threadId, userId });
                onAnswered();
            }}
            submitted={null}
            tool={tool}
        />
    );
};

const ReviewContent: FC<{ onAnswered: () => void; onClose: () => void; threadId: string }> = ({ onAnswered, onClose, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data: session } = useAuthSession();
    // Read only while the popover is open: this component mounts with it.
    const { data, isError, isPending } = useQuery(crpc.chat.open_approvals.getOpenApprovals.queryOptions({ threadId: threadId as Id<"threads"> }));
    // What was on screen once: when it is gone and was not answered here, it changed or was answered elsewhere. Adjusted while
    // rendering, as each new answer arrives, not in an effect.
    const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
    const [lastData, setLastData] = useState(data);

    if (data !== lastData) {
        setLastData(data);

        if (data?.status === "ok") {
            setSeen(new Set([...seen, ...data.requests.map((request) => request.approvalId)]));
        }
    }

    let body;

    if (isPending) {
        body = <LoadingRequest />;
    } else if (isError) {
        body = (
            <p className="text-destructive text-xs" role="alert">
                {t`Could not load this request. Open the chat to answer it there.`}
            </p>
        );
    } else if (data.status === "ok") {
        const { requests }: { requests: OpenRequest[] } = data;
        const gone = [...seen].some((id) => requests.every((request) => request.approvalId !== id));
        const cards = requests.map((request) => {
            if (request.answerable && request.input !== undefined && request.tool !== undefined) {
                return (
                    <RequestCard
                        key={request.approvalId}
                        onAnswered={onAnswered}
                        request={{ ...request, input: request.input, tool: request.tool }}
                        threadId={threadId}
                        userId={session?.user?.id}
                    />
                );
            }

            return (
                <p className="text-muted-foreground text-xs" key={request.approvalId}>
                    {t`This request can only be answered in the chat.`}
                </p>
            );
        });

        body = (
            <>
                <StatusMessage className="text-muted-foreground text-xs">
                    {(gone || requests.length === 0) && t`This request was answered or has changed. Open the chat to see what is waiting.`}
                </StatusMessage>
                {/* One answer resumes the run, and only the latest turn takes answers (`claimToolApproval`): the rest go stale when it moves on. */}
                {requests.length > 1 && (
                    <p className="text-muted-foreground text-xs">{t`Your first answer continues the chat. After that, you may not be able to answer the other requests.`}</p>
                )}
                {cards}
                {!data.complete && <p className="text-muted-foreground text-xs">{t`More requests are open in the chat.`}</p>}
            </>
        );
    } else {
        body = <p className="text-muted-foreground text-xs">{t`Open the chat to answer this request there.`}</p>;
    }

    return (
        <div className="flex max-h-[70vh] flex-col gap-3 overflow-y-auto">
            {body}
            <div className="flex justify-end">
                <OpenChatLink onOpen={onClose} threadId={threadId} />
            </div>
        </div>
    );
};

const ReviewPopover: FC<{ focusOnMount: boolean; onAnswered: () => void; threadId: string; title: string }> = ({
    focusOnMount,
    onAnswered,
    threadId,
    title,
}) => {
    const { t } = useLingui();
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);

    // After an Undo the button comes back where the person was: keyboard focus is not left on nothing.
    useEffect(() => {
        if (focusOnMount) {
            trigger.current?.focus({ preventScroll: true });
        }
    }, [focusOnMount]);

    return (
        <Popover onOpenChange={setOpen} open={open}>
            <PopoverTrigger
                render={
                    <Button className={ROW_BUTTON} onClick={(event) => event.stopPropagation()} ref={trigger} variant="outline">
                        {t`Review`}
                        {/* The name starts with the visible word (WCAG 2.5.3) and then says which chat, as the rows of a list need. */}
                        <span className="sr-only">, {title}</span>
                    </Button>
                }
            />
            <PopoverContent
                align="end"
                aria-label={t`Review the open requests of this chat`}
                className="w-80 max-md:w-auto"
                onClick={(event) => event.stopPropagation()}
            >
                <ReviewContent onAnswered={onAnswered} onClose={() => setOpen(false)} threadId={threadId} />
            </PopoverContent>
        </Popover>
    );
};

const UndoButton: FC<{ focusOnMount: boolean; onUndo: () => void; title: string }> = ({ focusOnMount, onUndo, title }) => {
    const { t } = useLingui();
    const button = useRef<HTMLButtonElement>(null);

    // The button that opened the popover is gone: keyboard focus moves to the one that takes its place.
    useEffect(() => {
        if (focusOnMount) {
            button.current?.focus({ preventScroll: true });
        }
    }, [focusOnMount]);

    // The wait can end while the focus is here. Left to the page, an Enter meant for Undo would approve the open chat's own request
    // (`requests/use-request-keys.ts` listens while nothing holds the keyboard), so the sidebar keeps it.
    useLayoutEffect(() => {
        const undo = button.current;
        const area = undo?.closest<HTMLElement>("[data-focus-area]");

        return () => {
            if (area && document.activeElement === undo) {
                focusArea(area);
            }
        };
    }, []);

    return (
        <Button className={ROW_BUTTON} onClick={onUndo} ref={button} variant="outline">
            {t`Undo`}
            <span className="sr-only">, {title}</span>
        </Button>
    );
};

/** The row while its answer waits: what it will do, and the way to take it back. Once the answer is on its way the Undo goes. */
const AnswerWaiting: FC<{ focusOnMount: boolean; onUndone: () => void; threadId: string; title: string }> = ({ focusOnMount, onUndone, threadId, title }) => {
    const { t } = useLingui();
    const answer = usePendingAnswerOf(threadId);

    if (answer === undefined) {
        return null;
    }

    return (
        <span className="flex shrink-0 items-center gap-1.5">
            <span aria-hidden="true" className="text-foreground text-xs">
                {answer.decision === "approve" ? t`Approving…` : t`Denying…`}
            </span>
            {!answer.sending && (
                <UndoButton
                    focusOnMount={focusOnMount}
                    onUndo={() => {
                        undoAnswer(answer.approvalId);
                        onUndone();
                    }}
                    title={title}
                />
            )}
        </span>
    );
};

/** The control of a waiting row: the Review button, or, while an answer given from here waits, what it will do and Undo. */
const ReviewApproval: FC<{ threadId: string; title: string }> = ({ threadId, title }) => {
    const answer = usePendingAnswerOf(threadId);
    // Which button takes keyboard focus when it appears: only the one that replaces the button just pressed. A row that mounts again
    // during the wait, or whose answer was sent, takes no focus from where the person is typing by then.
    const [focusNext, setFocusNext] = useState<"review" | "undo">();

    return (
        // Clicks and taps inside the popover or the sheet, and on its overlay, reach the row through the React tree: none may open the chat.
        <span className="contents" onClick={(event) => event.stopPropagation()} role="presentation">
            {answer === undefined ? (
                <ReviewPopover focusOnMount={focusNext === "review"} onAnswered={() => setFocusNext("undo")} threadId={threadId} title={title} />
            ) : (
                <AnswerWaiting focusOnMount={focusNext === "undo"} onUndone={() => setFocusNext("review")} threadId={threadId} title={title} />
            )}
        </span>
    );
};

export default ReviewApproval;
