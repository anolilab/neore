"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import { StatusMessage } from "@neore/ui/components/status-message";
import { Textarea } from "@neore/ui/components/textarea";
import { Link } from "@tanstack/react-router";
import { useCallback, useId, useMemo, useRef, useState } from "react";

import { guideFindingsOf } from "../lib/findings";
import { useFoundFindings } from "../lib/findings-context";
import type { HostOffer } from "../lib/guide";
import { hostOffersFor, offerKey } from "../lib/guide";
import { TOUCH } from "../lib/touch";
import { useComputerRefusals } from "../lib/use-computer-refusals";
import type { PullRequestAddress } from "../lib/use-develop";
import { useGuide, useGuideActions, useGuideDevices, useNow, useRefreshPullForOtherGuideHead } from "../lib/use-guide";
import { createDraftEditStore, DraftEditsContext } from "./draft-edits";
import type { FilesTabStores } from "./files-tab";
import GuideReader from "./guide-reader";
import { GuideProposals } from "./guide-view";
import { createNewCommentStore, NewCommentsContext } from "./new-comment-session";
import RunnerChoice, { CLOUD_RUNNER } from "./runner-choice";

type Notice = { kind: "error" | "info"; text: string };

/** Saves a read mark: `false` when the server refused or could not be reached. Module-level, so the component still compiles. */
const markStep = async (
    run: (input: { guideId: Id<"pullRequestGuides">; read: boolean; stopId: string }) => Promise<{ status: string }>,
    input: { guideId: Id<"pullRequestGuides">; read: boolean; stopId: string },
): Promise<boolean> => {
    try {
        const outcome = await run(input);

        return outcome.status === "ok";
    } catch {
        return false;
    }
};

/**
 * The guide of one change request: the person's instructions, where it is written (our own agent from the diff, or a
 * coding agent on one of their computers), and the guide itself in reading order. A guide is about one head commit;
 * once the change request has another it is shown as out of date with a way to write it again.
 */
const GuideTab = ({
    address,
    baseBranch,
    baseSha,
    capabilities,
    headSha,
    hostLabel,
    onFinish,
    onOpenFile,
    pullUrl,
    refreshing = false,
    requestNoun,
    showDiff,
    stale: pageStale = false,
    startAt,
    stores,
}: {
    address: PullRequestAddress;
    /** The branch the pull request merges into: the files read for the page are kept per head and base. */
    baseBranch: string;
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    baseSha?: string | undefined;
    capabilities: HostCapabilityReportInput;
    headSha: string;
    hostLabel: string;
    /** The last step's button: the review panel opens. */
    onFinish?: () => void;
    onOpenFile: (path: string) => void;
    pullUrl: string;
    /** A refresh of the pull request header is running or paused. */
    refreshing?: boolean;
    requestNoun: string;
    showDiff: boolean;
    /** The pull request on screen is the last one the host confirmed, and a refresh was refused. */
    stale?: boolean;
    /** The step the reader comes to from the card ("Go on with step N", counted from 1): the reading starts there, and focus goes to it. */
    startAt?: number;
    /** Kept by the owner of the tabs, so the text of a comment begun here survives leaving the tab. */
    stores?: FilesTabStores;
}) => {
    const { t } = useLingui();
    const instructionsId = useId();
    const guide = useGuide(address, headSha, true);
    const { shelves } = useFoundFindings();
    const openFindings = useMemo(() => guideFindingsOf(shelves), [shelves]);

    useRefreshPullForOtherGuideHead(address, guide.data?.guide.headSha, headSha, baseBranch);

    const devices = useGuideDevices(true);
    const now = useNow();
    const actions = useGuideActions(address);
    const computerRefusals = useComputerRefusals();
    // What is being typed, or `null` while the box shows the instructions the shown guide was written under.
    const [typed, setTyped] = useState<string | null>(null);
    const [target, setTarget] = useState<string>(CLOUD_RUNNER);
    const [notice, setNotice] = useState<Notice | null>(null);
    const [own] = useState(() => {
        return { draftEdits: createDraftEditStore(), newComments: createNewCommentStore() };
    });
    const { draftEdits, newComments } = stores ?? own;
    // The "Write it again" part is open while there is no guide to read; the person's own choice wins after that.
    const [writeOpen, setWriteOpen] = useState<boolean | null>(null);
    const writeBox = useRef<HTMLTextAreaElement>(null);
    const mark = actions.mark.mutateAsync;
    const guideId = guide.data?.guide.id;
    const onMark = useCallback(
        async (stopId: string, read: boolean): Promise<boolean> => {
            if (guideId === undefined) {
                return false;
            }

            return await markStep(mark, { guideId: guideId as Id<"pullRequestGuides">, read, stopId });
        },
        [guideId, mark],
    );
    const offers = useMemo(() => hostOffersFor(devices.data ?? [], address.repository, now), [address.repository, devices.data, now]);

    if (guide.isPending) {
        return <Skeleton aria-label={t`Loading the guide`} className="h-24 w-full rounded-xl" role="status" />;
    }

    const chosen: HostOffer | undefined = offers.find((offer) => offerKey(offer) === target);

    const failureText: Record<string, string> = {
        abandoned: t`The guide did not finish. Write it again.`,
        head_moved: t`The ${requestNoun} changed while the guide was being written. Write it again.`,
        host_error: t`${hostLabel} or your computer could not be reached while the guide was written.`,
        model_error: t`The guide could not be written. Try again in a moment.`,
        no_answer: t`The agent finished without giving a guide. Write it again.`,
        not_connected: t`${hostLabel} is not connected.`,
        quota: t`Your daily limit for AI requests is used up.`,
        too_large: t`This change is too large to write a guide for.`,
    };

    const found = guide.data;
    const current = found?.guide;
    const generating = current?.status === "generating";
    const stale = found?.freshness === "stale";
    const instructions = typed ?? current?.instructions ?? "";
    const pending = actions.generate.isPending || actions.startHost.isPending || generating;

    const write = async (): Promise<void> => {
        setNotice(null);

        try {
            const outcome =
                chosen === undefined
                    ? await actions.generate.mutateAsync({ instructions })
                    : await actions.startHost.mutateAsync({ agentKey: chosen.agentKey, deviceId: chosen.deviceId, folderId: chosen.folderId, instructions });

            const refusals: Record<string, string> = {
                ...computerRefusals,
                forbidden: t`${hostLabel} refused this request.`,
                guest: t`Sign in to an account to write a guide.`,
                host_error: t`${hostLabel} could not be reached. Try again in a moment.`,
                needs_reconnect: t`Your ${hostLabel} sign-in has expired. Connect it again.`,
                not_connected: t`${hostLabel} is not connected.`,
                not_found: t`It does not exist, or your ${hostLabel} account cannot see it.`,
                quota: t`Your daily limit for AI requests is used up.`,
                running: t`A guide for this ${requestNoun} is already being written.`,
                too_large: t`This change, or your instructions, are too large for that computer to take in one message.`,
            };

            if (outcome.status === "started") {
                setTyped(null);
            } else {
                const reason = outcome.status === "unavailable" ? outcome.reason : outcome.status;

                setNotice({ kind: "error", text: refusals[reason] ?? t`The guide could not be started.` });
            }
        } catch {
            setNotice({ kind: "error", text: t`The guide could not be started.` });
        }
    };

    const proposalOutcome = async (run: () => Promise<{ status: string }>): Promise<void> => {
        setNotice(null);

        const texts: Record<string, Notice> = {
            applied: { kind: "info", text: t`Added to your review. Nothing is posted until you submit the review.` },
            head_moved: { kind: "error", text: t`The ${requestNoun} has a newer commit. Write the guide again before adding its comments.` },
            not_found: { kind: "error", text: t`That suggestion is gone.` },
            not_ready: { kind: "error", text: t`That suggestion cannot be added any more.` },
            submitting: { kind: "error", text: t`Your review is being submitted. Try again when it is done.` },
            too_many: { kind: "error", text: t`Your review already holds as many comments as ${hostLabel} takes in one review.` },
        };

        try {
            const outcome = await run();
            const text = texts[outcome.status];

            if (text !== undefined) {
                setNotice(text);
            }
        } catch {
            setNotice({ kind: "error", text: t`That did not work. Try again.` });
        }
    };

    const ready = current?.status === "ready" ? current : undefined;
    const isWriteOpen = writeOpen ?? ready === undefined;
    const rewrite = (): void => {
        setWriteOpen(true);
        requestAnimationFrame(() => writeBox.current?.focus());
    };

    const writeForm = (
        <div className="surface-raised space-y-3 rounded-xl p-4">
            <label className="text-sm font-medium" htmlFor={instructionsId}>
                {t`What should the guide pay attention to?`}
            </label>
            <Textarea
                disabled={pending}
                id={instructionsId}
                maxLength={5000}
                onChange={(event) => setTyped(event.target.value)}
                placeholder={t`For example: look hard at error handling, skip the generated files.`}
                ref={writeBox}
                value={instructions}
            />
            {offers.length > 0 && (
                <RunnerChoice
                    cloudLabel={t`Neore, from the diff`}
                    disabled={pending}
                    label={t`Where the guide is written`}
                    offers={offers}
                    onChange={setTarget}
                    value={target}
                />
            )}
            <Button disabled={pending} onClick={write} type="button" variant={current === undefined ? "default" : "outline"}>
                {current === undefined ? t`Write the guide` : t`Write it again`}
            </Button>
        </div>
    );

    return (
        <DraftEditsContext value={draftEdits}>
            <NewCommentsContext value={newComments}>
                <div className="space-y-4">
                    {notice !== null && (
                        <p className={notice.kind === "error" ? "text-destructive text-sm" : "text-sm"} role={notice.kind === "error" ? "alert" : "status"}>
                            {notice.text}
                        </p>
                    )}
                    <StatusMessage className="text-muted-foreground text-sm">
                        {generating && (
                            <>
                                {current.source === "host" ? t`The agent on your computer is reading the change…` : t`Writing the guide…`}
                                {current.source === "host" && current.threadId !== undefined && (
                                    <>
                                        {" "}
                                        <Link className="text-primary-text underline" params={{ threadId: current.threadId }} to="/chat/$threadId">
                                            {t`Open the agent's conversation`}
                                        </Link>
                                    </>
                                )}
                            </>
                        )}
                    </StatusMessage>
                    {current?.status === "failed" && (
                        <Alert variant="destructive">
                            <AlertTitle>{t`No guide`}</AlertTitle>
                            <AlertDescription>{failureText[current.failure ?? "abandoned"]}</AlertDescription>
                        </Alert>
                    )}
                    {ready !== undefined && (
                        <>
                            <StatusMessage className="border-warning/30 bg-warning/10 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-2 text-sm">
                                {stale && (
                                    <>
                                        <span>{t`This guide was written for an earlier commit. Write it again to see the change as it is now, with its code.`}</span>
                                        <Button className={TOUCH} onClick={rewrite} size="sm" type="button" variant="outline">
                                            {t`Write it again`}
                                        </Button>
                                    </>
                                )}
                            </StatusMessage>
                            {ready.summary !== "" && <p className="text-sm break-words whitespace-pre-wrap">{ready.summary}</p>}
                            {ready.leftOut > 0 && (
                                <p className="border-warning/30 bg-warning/10 rounded-lg border px-3 py-2 text-sm" role="note">
                                    {t`${hostLabel} lists only part of this change; ${ready.leftOut} files are not in the guide.`}
                                </p>
                            )}
                            <GuideReader
                                address={address}
                                baseBranch={baseBranch}
                                baseSha={baseSha}
                                capabilities={capabilities}
                                findings={openFindings}
                                guide={ready}
                                headSha={headSha}
                                hostLabel={hostLabel}
                                // A guide written again is a new reading: it starts over.
                                key={ready.id}
                                newCommentStore={newComments}
                                {...(onFinish !== undefined && { onFinish })}
                                isOutdated={stale}
                                onMark={onMark}
                                onOpenFile={onOpenFile}
                                onRewrite={rewrite}
                                pullUrl={pullUrl}
                                readStops={ready.readStops}
                                refreshing={refreshing}
                                showDiff={showDiff}
                                {...(startAt !== undefined && { startAt })}
                                stale={pageStale}
                            />
                            {ready.proposals.length > 0 && (
                                <section aria-labelledby={`${instructionsId}-suggestions`} className="space-y-2">
                                    <h3 className="text-sm font-semibold" id={`${instructionsId}-suggestions`}>
                                        {t`Suggestions`}
                                    </h3>
                                    <GuideProposals
                                        busy={actions.apply.isPending || actions.dismiss.isPending || stale}
                                        hostLabel={hostLabel}
                                        onApply={async (proposalId) =>
                                            await proposalOutcome(
                                                async () =>
                                                    await actions.apply.mutateAsync({ guideId: ready.id as Id<"pullRequestGuides">, headSha, proposalId }),
                                            )
                                        }
                                        onDismiss={async (proposalId) =>
                                            await proposalOutcome(
                                                async () => await actions.dismiss.mutateAsync({ guideId: ready.id as Id<"pullRequestGuides">, proposalId }),
                                            )
                                        }
                                        proposals={ready.proposals}
                                    />
                                </section>
                            )}
                        </>
                    )}
                    {ready === undefined ? (
                        writeForm
                    ) : (
                        <details className="rounded-xl border px-4 py-2" onToggle={(event) => setWriteOpen(event.currentTarget.open)} open={isWriteOpen}>
                            <summary className="cursor-pointer text-sm font-medium pointer-coarse:py-3">{t`Write it again`}</summary>
                            <div className="pt-2">{writeForm}</div>
                        </details>
                    )}
                </div>
            </NewCommentsContext>
        </DraftEditsContext>
    );
};

export default GuideTab;
