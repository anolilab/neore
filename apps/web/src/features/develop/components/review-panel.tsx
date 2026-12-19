"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { hostCapabilityOf, isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { ReviewVerdict } from "@neore/backend/source-control/types";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { Textarea } from "@neore/ui/components/textarea";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { safeExternalUrl } from "../lib/format";
import type { Held } from "../lib/held-state";
import { useHeldState } from "../lib/held-state";
import { VERDICT_CAPABILITIES } from "../lib/review";
import { isSessionUnder } from "../lib/session-live";
import type { PullRequestAddress } from "../lib/use-develop";
import { useDevelopGrant, useDevelopUser } from "../lib/use-develop";
import { useDraftMutations, useReviewActions, useReviewDraft } from "../lib/use-review";
import { useReviewMessages } from "../lib/use-review-messages";

type Feedback = { kind: "error"; text: string; unconfirmed?: boolean } | { kind: "success"; url: string | undefined } | { kind: "info"; text: string };

/**
 * The saves of each review draft (account, repository and pull request), one queue for all panels: a panel that is gone (the reviewer
 * opened another pull request and came back) still has saves to run, and they must not run after a save the new panel asked for later.
 */
const saveQueues = new Map<string, Promise<boolean>>();

/**
 * The summary the last save of each queue stored: a verdict save names no text of its own (the render it was chosen in may hold a summary
 * an earlier save, here or in another panel, has since replaced), so it takes this one, and the render's only when no summary was saved
 * before it. It outlives the queue going idle, but only while the live draft shows the saved text or is still catching up with it (`seen`:
 * the stored summaries the saves started from, forgotten once the draft shows the saved one). A draft that shows another text, or none
 * (another device posted, discarded, restored or edited it), makes the next verdict save drop it, and a discard drops it too.
 */
const savedSummaries = new Map<string, { body: string; seen: Set<string | undefined> }>();

const savesOf = (key: string): Promise<boolean> => saveQueues.get(key) ?? Promise.resolve(true);

const queueSave = (key: string, run: () => Promise<boolean>): Promise<boolean> => {
    const earlier = savesOf(key);
    const saved = earlier.then(run);
    // The queue answers for every save since it was last idle, not only the last one: a verdict save that failed is not made good by a
    // summary save queued behind it, and a review submitted then would post the verdict that was stored before.
    const tail = Promise.all([earlier, saved.catch(() => false)]).then(([before, now]) => before && now);

    saveQueues.set(key, tail);
    // Forgets the key once nothing is waiting behind this save, so the map does not grow with every pull request opened.
    void tail.finally(() => {
        if (saveQueues.get(key) !== tail) {
            return;
        }

        saveQueues.delete(key);
    });

    return saved;
};

/**
 * The review being written: the verdict, a summary and the comments added on the diff. It lives on
 * the server, so it is here after a reload and on another device. Submitting posts it as ONE
 * review; the draft is kept unless the host confirmed it. Every control follows the capability report.
 */
const ReviewPanel = ({
    address,
    baseBranch,
    baseSha,
    capabilities,
    headSha,
    hostLabel,
    requestNoun,
    stale = false,
    summary: heldSummary,
}: {
    address: PullRequestAddress;
    /** The base branch and commit the page names: a retarget with the same head changes what the review is about, as a push does. */
    baseBranch: string;
    baseSha: string;
    capabilities: HostCapabilityReportInput;
    headSha: string;
    hostLabel: string;
    requestNoun: string;
    /** The page this review is written on is not confirmed current (a refresh was refused, failed or is under way): nothing is posted from it. */
    stale?: boolean;
    /** The summary being typed, held by the page: a denial that replaces the page unmounts this panel, and the typed text must outlive it. */
    summary?: Held<string | null>;
}) => {
    const { t } = useLingui();
    const messages = useReviewMessages(hostLabel);
    const summaryId = useId();
    const draft = useReviewDraft(address);
    const mutations = useDraftMutations();
    const actions = useReviewActions(address);
    // What is being typed, or `null` while the box just shows the stored summary (and so follows another device's edits).
    const [typed, setTyped] = useHeldState<string | null>(null, heldSummary);
    const [feedback, setFeedback] = useState<Feedback | null>(null);
    const [confirmingDiscard, setConfirmingDiscard] = useState(false);
    // Set before the summary is saved, so a second click cannot start another submit while the first is still saving.
    const [submitting, setSubmitting] = useState(false);
    // What the page says now, for a submit that waited on saves: the `stale` it started with may be behind a refresh that began meanwhile.
    const staleNow = useRef(stale);
    // The head the page names now: a push whose refresh finished while saves ran changes it, and the verdict was given on the old one.
    const headNow = useRef(headSha);
    // The base branch and commit the page names now: a retarget whose refresh finished while saves ran changes them with the head unchanged.
    const baseNow = useRef({ baseBranch, baseSha });

    // The account and grant this panel is under, and whether it is still on screen: the server picks the draft by whichever account
    // authenticates the post, so a submit that waited on saves must not post once the panel, the account or the grant it started under is gone.
    const userId = useDevelopUser();
    const grant = useDevelopGrant(userId);
    const queueKey = JSON.stringify([userId, address.repository, address.number]);
    const mounted = useRef(true);
    // What the panel's last render saw. Once the panel is gone it is stale, so a save that resumes then asks the session instead.
    const underNow = useRef<{ grant: typeof grant; userId: typeof userId }>({ grant, userId });

    useLayoutEffect(() => {
        staleNow.current = stale;
    }, [stale]);

    useLayoutEffect(() => {
        headNow.current = headSha;
    }, [headSha]);

    useLayoutEffect(() => {
        baseNow.current = { baseBranch, baseSha };
    }, [baseBranch, baseSha]);

    useLayoutEffect(() => {
        underNow.current = { grant, userId };
    });

    useLayoutEffect(() => {
        mounted.current = true;

        return () => {
            mounted.current = false;
        };
    }, []);

    const stored = draft.data;

    // Once the live draft shows the saved summary it has caught up: the texts it showed before are then another device's choice, not lag.
    useEffect(() => {
        const kept = savedSummaries.get(queueKey);

        if (kept && stored?.body === kept.body) {
            kept.seen.clear();
        }
    }, [queueKey, stored?.body]);

    const verdicts = (Object.keys(VERDICT_CAPABILITIES) as ReviewVerdict[]).filter((verdict) =>
        isHostCapabilityAvailable(capabilities, VERDICT_CAPABILITIES[verdict]),
    );

    if (verdicts.length === 0) {
        return null;
    }

    // An approval given on an earlier commit does not follow a push: a draft with no comments would otherwise be posted on the new head
    // with it. It shows as unchosen until the reviewer approves again, and any save before then takes it back.
    const approvalFromEarlier = stored?.verdict === "approve" && stored.comments.length === 0 && stored.commitId !== headSha;
    const earlierApproval = t`Your approval was given on an earlier version of this change. Choose Approve again to approve the new version.`;
    const locked = stored?.submitting === true || submitting || actions.submit.isPending;
    const batched = hostCapabilityOf(capabilities, "review.batchedSubmit");
    const emulated = !batched.supported || batched.degradation !== "none";
    const verdictLabels: Record<ReviewVerdict, string> = { approve: t`Approve`, comment: t`Comment`, request_changes: t`Request changes` };

    const baseUnconfirmed = t`The base of this ${requestNoun} is not confirmed. Reload the page, then submit again. Your review is kept.`;
    const dirty = typed !== null;
    const summary = typed ?? stored?.body ?? "";

    /**
     * Stores the summary and, when given, the verdict. Saves run one after another, and a save that names no verdict
     * leaves the stored one as it is (the server keeps it), so a summary save cannot put back a verdict that changed
     * since this panel last drew, whether a click here or another device changed it. Resolves to whether they are stored now.
     */
    const saveReview = async (next: { body?: string; verdict?: ReviewVerdict | null }): Promise<boolean> => {
        const calledUnder = { grant, userId };
        const run = async (): Promise<boolean> => {
            // The save names only the pull request, so it lands in whichever account's draft authenticates it: one that waited in the queue
            // while the account or its grant changed must not overwrite the new account's draft. The session is asked at each write, not the
            // panel's last render: the same account and grant keeps a queued summary and verdict, even after the panel is gone.
            if (!isSessionUnder(calledUnder.userId, calledUnder.grant)) {
                return false;
            }

            // The kept summary is a source only while the live draft still shows a text this browser knows: another tab that posted or
            // discarded the draft (or replaced its summary) while this panel was closed must not get its old text back. Not judged while loading.
            const kept = savedSummaries.get(queueKey);

            if (kept && !draft.isPending && stored?.body !== kept.body && !kept.seen.has(stored?.body)) {
                savedSummaries.delete(queueKey);
            }

            const body = next.body ?? savedSummaries.get(queueKey)?.body ?? summary;
            const outcome = await mutations.setReview.mutateAsync({
                ...address,
                body,
                commitId: headSha,
                // A save that names no verdict leaves the stored one to the server, which also drops an approval from an earlier commit.
                ...(next.verdict !== undefined && { verdict: next.verdict }),
            });

            if (outcome.status === "ok") {
                const seen = savedSummaries.get(queueKey)?.seen ?? new Set<string | undefined>();

                savedSummaries.set(queueKey, { body, seen: stored?.body === body ? new Set() : seen.add(stored?.body) });
                // Text typed while this save ran stays, and is saved by its own blur.
                setTyped((current) => (current === body ? null : current));
                setFeedback(null);

                return true;
            }

            setFeedback({ kind: "error", text: messages.edit(outcome.status) });

            return false;
        };

        return await queueSave(queueKey, run);
    };

    const post = async (confirmedBy: string, confirmedGrant: number, expected: { baseBranch: string; baseSha: string; headSha: string }) => {
        try {
            const outcome = await actions.submit.mutateAsync({ confirmedBy, expected, grant: confirmedGrant, stillOpen: () => mounted.current });

            switch (outcome.status) {
                case "account_changed": {
                    setFeedback({
                        kind: "error",
                        text: `${t`You were signed in to another account when you confirmed this review. Nothing was posted.`} ${t`Your review is kept.`}`,
                    });

                    break;
                }
                case "grant_ended": {
                    setFeedback({
                        kind: "error",
                        text: `${t`Your connection ended before this review was posted. Nothing was posted.`} ${t`Your review is kept.`}`,
                    });

                    break;
                }
                case "in_progress": {
                    setFeedback({ kind: "info", text: t`This review is already being submitted, maybe from another device.` });

                    break;
                }
                case "needs_text": {
                    setFeedback({ kind: "error", text: t`Write a summary, or add a comment, before you submit this review.` });

                    break;
                }
                case "needs_verdict": {
                    setFeedback({ kind: "error", text: t`Choose how you review this before you submit it.` });

                    break;
                }
                case "no_draft": {
                    setFeedback({ kind: "info", text: t`There is nothing to submit.` });

                    break;
                }
                case "ok": {
                    setFeedback({ kind: "success", url: safeExternalUrl(outcome.reviewUrl) });

                    break;
                }
                case "panel_closed": {
                    // The panel is gone: nothing is shown, and the review stays a draft.
                    break;
                }
                case "unconfirmed": {
                    // A review the host kept as pending blocks another one until it is submitted or deleted there.
                    setFeedback({
                        kind: "error",
                        unconfirmed: true,
                        text: `${messages.write(outcome)} ${t`If it kept the review as pending, submit or delete it there first.`} ${t`Your review is kept.`}`,
                    });

                    break;
                }
                default: {
                    setFeedback({ kind: "error", text: `${messages.write(outcome)} ${t`Your review is kept.`}` });
                }
            }
        } catch {
            // The action may have run to the host before the answer was lost: say so rather than invite a second review.
            setFeedback({
                kind: "error",
                unconfirmed: true,
                text: t`Could not confirm that the review was submitted. Check on ${hostLabel} before you try again. Your review is kept here.`,
            });
        }
    };

    const submit = async () => {
        // A header that may be behind the host's: the draft would be posted against a commit that is no longer the head.
        if (stale) {
            return;
        }

        if (approvalFromEarlier) {
            setFeedback({ kind: "error", text: earlierApproval });

            return;
        }

        // The page did not name the base commit: the server holds a post to the comparison the reviewer confirmed, and none was.
        if (baseSha === "") {
            setFeedback({ kind: "error", text: baseUnconfirmed });

            return;
        }

        const startedUnder = { grant, userId };
        const isGone = () =>
            !mounted.current ||
            startedUnder.userId === undefined ||
            underNow.current.userId !== startedUnder.userId ||
            underNow.current.grant !== startedUnder.grant;

        setSubmitting(true);
        setFeedback(null);

        try {
            // A verdict or summary chosen a moment ago may still be saving: the review posts what is stored, so it goes first, and if it did
            // not store, nothing is posted. The shared queue is asked, not this panel's count: a panel that was left and opened again for the
            // same pull request has saves of the earlier one still queued, and the server would post the draft before they ran.
            if (!(await savesOf(queueKey))) {
                // A failed save may have shown its own reason already, or this panel was not the one that asked for it: say so either way.
                setFeedback((current) => current ?? { kind: "error", text: messages.edit("failed") });

                return;
            }

            // The panel left the screen, or the account or its grant changed, while the earlier saves ran: its summary is from a render that
            // is gone, and a reopened panel may have queued a newer one, so this submit queues nothing that would land after it.
            if (isGone()) {
                return;
            }

            // The summary typed last goes with the review even if the box never lost focus; if it is not stored, nothing is posted. When the
            // account or its grant changed while the earlier saves ran, `saveReview` does not write: it would overwrite the new account's draft.
            // A draft without comments is posted on the head the server verified (it has no line to pin it to an earlier commit), so nothing is
            // rewritten just to move it. A draft with comments is pinned to its commit and warns of it.
            // Typed text goes without a verdict: the one stored now stays, so a choice made since (here or on another device) is not undone.
            if (dirty && !(await saveReview({ body: summary }))) {
                return;
            }

            // A refresh may have started, paused or failed while those saves ran: the page now blocks submitting, so nothing is posted. The
            // review is kept, and the notice that submitting waits for the latest state is already on the panel.
            if (staleNow.current) {
                return;
            }

            // The head moved on (a push) or the base did (a retarget), and a refresh that succeeded, while those saves ran: the verdict was
            // given on the old comparison, and the save may have stored it. Nothing is posted until the reviewer has looked at the new one.
            if (headNow.current !== headSha || baseNow.current.baseBranch !== baseBranch || baseNow.current.baseSha !== baseSha) {
                setFeedback({ kind: "info", text: t`This change was updated while your review was saving. Look over the new version, then submit again.` });

                return;
            }

            // The panel left the screen, or the account or its grant changed, while those saves ran: the post names only the pull request,
            // so it would go out for whichever account authenticates it now.
            if (isGone() || startedUnder.userId === undefined) {
                return;
            }

            // The post names the account that confirmed it: the server refuses it if it resumes under another sign-in.
            await post(startedUnder.userId, startedUnder.grant, { baseBranch, baseSha, headSha });
        } catch {
            setFeedback({ kind: "error", text: t`Could not save the summary, so nothing was submitted. Try again.` });
        } finally {
            setSubmitting(false);
        }
    };

    const commentCount = stored?.comments.length ?? 0;

    return (
        <section aria-labelledby={`${summaryId}-title`} className="surface-raised space-y-3 rounded-xl p-4">
            <h3 className="text-[15px] font-semibold" id={`${summaryId}-title`}>
                {t`Your review`}
            </h3>
            <p className="text-muted-foreground text-xs">
                {commentCount > 0 ? (
                    <Plural one="# comment is waiting to be submitted" other="# comments are waiting to be submitted" value={commentCount} />
                ) : (
                    t`Add comments on a line of the diff, then submit.`
                )}
            </p>
            {commentCount > 0 && stored && stored.commitId !== headSha && (
                <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm" role="note">
                    {t`Your comments were written on an earlier version of this change. They are posted against that version, and the lines shown below may have moved.`}
                </p>
            )}
            {approvalFromEarlier && (
                <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm" role="note">
                    {earlierApproval}
                </p>
            )}
            <RadioGroup
                aria-label={t`How you review this`}
                className="flex flex-wrap gap-4"
                disabled={locked}
                onValueChange={async (value) => await saveReview({ verdict: value as ReviewVerdict })}
                value={approvalFromEarlier ? "" : (stored?.verdict ?? "")}
            >
                {verdicts.map((verdict) => (
                    <div className="flex items-center gap-2 text-sm" key={verdict}>
                        <RadioGroupItem id={`${summaryId}-${verdict}`} value={verdict} />
                        <label htmlFor={`${summaryId}-${verdict}`}>{verdictLabels[verdict]}</label>
                    </div>
                ))}
            </RadioGroup>
            <div className="space-y-1">
                <label className="text-sm" htmlFor={summaryId}>
                    {t`Summary`}
                </label>
                <Textarea
                    disabled={locked}
                    id={summaryId}
                    onBlur={async () => {
                        if (dirty) {
                            await saveReview({ body: summary });
                        }
                    }}
                    onChange={(event) => {
                        setTyped(event.target.value);
                    }}
                    value={summary}
                />
            </div>
            {emulated && (
                <p className="text-muted-foreground text-xs">{t`${hostLabel} has no batched review: your comments are posted one after another when you submit.`}</p>
            )}
            {stale && (
                <p className="text-muted-foreground text-xs" id={`${summaryId}-stale`} role="status">
                    {/* An unknown base commit is not a refresh in progress, and waiting would not change it: say what is wrong. */}
                    {baseSha === "" ? baseUnconfirmed : t`Submitting waits for the latest state of this ${requestNoun}.`}
                </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
                <Button
                    aria-describedby={stale ? `${summaryId}-stale` : undefined}
                    disabled={locked || stale || ((stored === null || stored === undefined) && !dirty)}
                    focusableWhenDisabled
                    onClick={submit}
                >
                    {actions.submit.isPending ? t`Submitting…` : t`Submit review`}
                </Button>
                {confirmingDiscard ? (
                    <>
                        <Button
                            disabled={locked}
                            onClick={async () => {
                                // The deletion names only the pull request, so it removes the draft of whichever account authenticates it: it goes
                                // out only while the session still holds the account and grant the discard was confirmed under.
                                const confirmedUnder = { grant, userId };
                                const stillUnder = () => isSessionUnder(confirmedUnder.userId, confirmedUnder.grant);

                                if (confirmedUnder.userId === undefined || !stillUnder()) {
                                    return;
                                }

                                const { userId: confirmedBy } = confirmedUnder;

                                // A deletion queued behind a paused save (offline) would run on reconnect and take comments added meanwhile with it,
                                // and `onlineOnly` does not apply until it is sent. So it is refused, and nothing is deleted, while a save is still
                                // pending or the browser is offline; the reviewer confirms again once the saves are done.
                                if (saveQueues.has(queueKey) || !navigator.onLine) {
                                    setFeedback({ kind: "error", text: messages.edit("failed") });

                                    return;
                                }

                                // The comments on screen when the discard was confirmed: one saved after (a line comment is not held behind the
                                // discard) is not among them, and the server then deletes nothing.
                                const commentIds = (stored?.comments ?? []).map((comment) => comment.id);
                                // An edit to a comment, the summary or the verdict since then moves the draft's revision and refuses the discard too.
                                const revision = stored?.revision;
                                // A draft another tab threw away and started again restarts its revision: its id tells it from the one confirmed.
                                const draftId = stored?.id;

                                try {
                                    // With no save ahead of it the deletion is sent at once; a save asked for meanwhile queues behind it, not beside it.
                                    const result: { outcome?: Awaited<ReturnType<typeof mutations.discard.mutateAsync>> } = {};

                                    await queueSave(queueKey, async () => {
                                        // The wait may have outlasted the sign-in or the grant it began under.
                                        if (!stillUnder()) {
                                            return false;
                                        }

                                        // The server refuses it if it resumes under another sign-in than the one that confirmed it.
                                        result.outcome = await mutations.discard.mutateAsync({ ...address, commentIds, confirmedBy, draftId, revision });

                                        if (result.outcome.status === "ok") {
                                            savedSummaries.delete(queueKey);
                                        }

                                        return result.outcome.status === "ok";
                                    });

                                    if (result.outcome === undefined) {
                                        return;
                                    }

                                    if (result.outcome.status !== "ok") {
                                        setFeedback({ kind: "error", text: messages.edit(result.outcome.status) });

                                        return;
                                    }

                                    setConfirmingDiscard(false);
                                    // Only the text that was there when the discard was confirmed goes: text typed since is a newer draft.
                                    setTyped((current) => (current === typed ? null : current));
                                    setFeedback(null);
                                } catch {
                                    setFeedback({ kind: "error", text: messages.edit("failed") });
                                }
                            }}
                            variant="destructive"
                        >
                            {t`Discard the review`}
                        </Button>
                        <Button onClick={() => setConfirmingDiscard(false)} variant="ghost">
                            {t`Keep it`}
                        </Button>
                    </>
                ) : (
                    stored && (
                        <Button disabled={locked} onClick={() => setConfirmingDiscard(true)} variant="ghost">
                            {t`Discard`}
                        </Button>
                    )
                )}
            </div>
            <div aria-live="polite" role="status">
                {feedback?.kind === "success" && (
                    <Alert>
                        <AlertTitle>{t`Review submitted`}</AlertTitle>
                        <AlertDescription>
                            {t`It is on ${hostLabel} now.`}{" "}
                            {feedback.url && (
                                <a className="text-primary-text font-medium underline" href={feedback.url} rel="noopener noreferrer" target="_blank">
                                    {t`View it`}
                                </a>
                            )}
                        </AlertDescription>
                    </Alert>
                )}
                {feedback?.kind === "info" && <p className="text-muted-foreground text-sm">{feedback.text}</p>}
            </div>
            {feedback?.kind === "error" && (
                <Alert role="alert" variant="destructive">
                    <AlertTitle>{feedback.unconfirmed ? t`Not confirmed` : t`Not submitted`}</AlertTitle>
                    <AlertDescription>{feedback.text}</AlertDescription>
                </Alert>
            )}
        </section>
    );
};

export default ReviewPanel;
