"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityKey } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Collapsible, CollapsibleContent } from "@neore/ui/components/collapsible";
import { Skeleton } from "@neore/ui/components/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import cn from "@neore/ui/utils/cn";
import { ArrowSquareOutIcon, DotsThreeIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useShownLogin } from "@/features/hiding/lib/use-shown-login";

import { FindingsProvider } from "../lib/findings-context";
import { safeExternalUrl } from "../lib/format";
import type { Held } from "../lib/held-state";
import type { KeptText } from "../lib/kept-text";
import { KeptTexts } from "../lib/kept-text";
import { PartRoomContext } from "../lib/part-room";
import { revealAndFocus } from "../lib/reveal";
import type { DevelopTab } from "../lib/search";
import { DEVELOP_TABS } from "../lib/search";
import { TOUCH } from "../lib/touch";
import { codedDenial, pullDenialOf, rememberPullDenial, useDevelopGrant, useDevelopUser, usePullRequest } from "../lib/use-develop";
import { HostTextContext } from "../lib/use-media";
import { useRequestNoun } from "../lib/use-request-noun";
import AskAboutPullRequest from "./ask-about-file";
import ChecksTab from "./checks-tab";
import CommitsTab from "./commits-tab";
import Conversation from "./conversation";
import { createDraftEditStore } from "./draft-edits";
import type { ReadFailureStatus } from "./failure-notice";
import FailureNotice from "./failure-notice";
import FilesTab from "./files-tab";
import FindingsTab, { FindingsLabel } from "./findings-tab";
import GuideTab from "./guide-tab";
import type { HostInfo } from "./host-info";
import HostMarkdown from "./host-markdown";
import { createNewCommentStore } from "./new-comment-session";
import PullRequestActionsPanel, { hasPullRequestActions } from "./pull-request-actions-panel";
import type { EditDraft } from "./pull-request-edit-action";
import type { TurnCardHandle } from "./turn-card";
import TurnCard from "./turn-card";

/** Refusals that pass: the page already on screen stays through them. */
const TRANSIENT: ReadonlySet<string> = new Set(["host_error", "rate_limited"]);

const TAB_CAPABILITY: Record<Exclude<DevelopTab, "findings">, HostCapabilityKey> = {
    checks: "pullRequest.checks",
    commits: "pullRequest.commits",
    description: "pullRequest.description",
    files: "pullRequest.files",
    guide: "pullRequest.guide",
};

/** The findings tab holds what Neore found (the guide) and what people left open (the reviews): it is there when the host offers either. */
const offersTab = (capabilities: HostInfo["capabilities"], tab: DevelopTab): boolean =>
    tab === "findings"
        ? isHostCapabilityAvailable(capabilities, "pullRequest.guide") || isHostCapabilityAvailable(capabilities, "review.read")
        : isHostCapabilityAvailable(capabilities, TAB_CAPABILITY[tab]);

/** The ring names where focus went when a row above leads here. */
const PANEL = "focus-visible:ring-ring mt-3 rounded-xl focus-visible:ring-2 focus-visible:ring-offset-2";

const createStores = () => {
    return { draftEdits: createDraftEditStore(), newComments: createNewCommentStore(), texts: new Map<string, KeptText>() };
};

const PullRequestView = ({
    host,
    number,
    onTabChange,
    repository,
    tab,
}: {
    host: HostInfo;
    number: number;
    onTabChange: (tab: DevelopTab) => void;
    repository: string;
    tab: DevelopTab | undefined;
}) => {
    const { t } = useLingui();
    const shownLogin = useShownLogin();
    const requestNoun = useRequestNoun(host.requestNoun);
    const address = useMemo(() => {
        return { number, repository };
    }, [number, repository]);
    const pull = usePullRequest(address);
    // A file the guide pointed at: the Files tab opens it. The token makes a second click on the same file act again.
    const [focus, setFocus] = useState<{ path: string; token: number } | null>(null);
    // The card, which opens its review when the guide's last step asks for it.
    const card = useRef<TurnCardHandle>(null);
    // The step of the guide that "Go on with step N" named; the guide opens at it.
    const [guideStart, setGuideStart] = useState<number | undefined>();

    // The last page the host answered in full, kept while a later refresh is refused for a passing reason.
    // It belongs to the account and pull request that loaded it: another account is never shown it.
    const userId = useDevelopUser();
    // And to the grant it was read under: a disconnect ends it, and the page goes with it.
    const grant = useDevelopGrant(userId);
    const owner = `${String(userId)}|${repository}#${String(number)}|${String(grant)}`;
    const [heldPage, setKept] = useState<{ data: Extract<NonNullable<typeof pull.data>, { status: "ok" }>; owner: string } | undefined>();
    const kept = heldPage?.owner === owner ? heldPage.data : undefined;

    // A read that threw because access is gone (the session ended, or the host refuses) leaves nothing of the page to show or to keep.
    const thrownDenial = pull.isError ? codedDenial(pull.error) : undefined;
    // The denial is remembered beyond this view (a reopened one finds the query still holding the response from before it), and holds
    // until a read brings a response after the one held then, whatever the failures in between.
    const held = pull.response;
    const remembered = pullDenialOf(owner, held.count, held.query, pull.data?.status === "ok");

    // A response that names the account it was read under is shown only to that account: the session the page holds can have moved on.
    const foreign = pull.data?.status === "ok" && pull.data.readAs !== undefined && userId !== undefined && pull.data.readAs !== userId;
    const refusedAccess = pull.data !== undefined && pull.data.status !== "ok" && !TRANSIENT.has(pull.data.status);
    const denied = thrownDenial !== undefined || remembered !== undefined || foreign || refusedAccess;
    // The text in progress in the Files tab (comments being written or edited) outlives a switch of tab and a new revision of the pull
    // request, and a denial that leaves the account and grant as they are (the notice replaces the tabs, the stores stay hidden with the
    // text in them), but not the account, the pull request or the access grant: none of it is kept for the next one.
    // The title and description edit and the review summary being typed live here too: the panels that show them are replaced by the
    // denial, and what was typed there would otherwise be gone when access returns. The same reset applies.
    const [scope, setScope] = useState(() => {
        return { edit: null as EditDraft | null, key: owner, stores: createStores(), summary: null as string | null };
    });

    if (scope.key !== owner) {
        setScope({ edit: null, key: owner, stores: createStores(), summary: null });
    }

    // A setter made under an earlier owner (a save that finishes after the account changed) writes nothing into the newer one.
    const holdEdit: Held<EditDraft | null> = [
        scope.edit,
        (next) => setScope((current) => (current.key === owner ? { ...current, edit: typeof next === "function" ? next(current.edit) : next } : current)),
    ];
    const holdSummary: Held<string | null> = [
        scope.summary,
        (next) => setScope((current) => (current.key === owner ? { ...current, summary: typeof next === "function" ? next(current.summary) : next } : current)),
    ];

    useEffect(() => {
        if (thrownDenial !== undefined) {
            rememberPullDenial(owner, held.count, thrownDenial, held.query);
        }
    }, [held.count, held.query, owner, thrownDenial]);

    // A successful refresh takes the focused header Try again button away: focus that was on it and fell to the document goes to the header.
    const header = useRef<HTMLElement>(null);
    // The header's "Edit, labels, reviewers": shut by default, and mounted all the same, so what is typed in it is kept.
    const [editOpen, setEditOpen] = useState(false);
    const openEdit = useCallback(() => setEditOpen(true), []);
    const views = useRef<HTMLDivElement>(null);
    // The tab a row of the turn card leads to, until its panel is on screen: the tabs sit below, so the reader is taken there.
    const goingTo = useRef<{ startAt: number | undefined; tab: DevelopTab } | null>(null);
    const arrive = () => {
        const going = goingTo.current;
        const panel = going === null ? null : views.current?.querySelector<HTMLElement>(`[data-view="${CSS.escape(going.tab)}"]`);

        if (going !== null && panel) {
            goingTo.current = null;
            // The guide opened at a step takes focus into itself, on that step, once it is drawn: the panel around it would be the wrong place.
            const guideFocuses = going.tab === "guide" && going.startAt !== undefined;

            revealAndFocus(guideFocuses ? null : panel, views.current);
        }
    };

    useLayoutEffect(arrive);

    const retryFocused = useRef(false);

    useLayoutEffect(() => {
        if (!retryFocused.current || (document.activeElement !== null && document.activeElement !== document.body)) {
            return;
        }

        retryFocused.current = false;
        header.current?.focus();
    });

    // A denial that replaces the page takes whatever held focus with it (a control, or the edit dialog and its button): focus that fell to
    // the document goes to the Try again button of the notice, the one control left on the screen.
    const denialRetry = useRef<HTMLButtonElement>(null);
    const wasDenied = useRef<boolean | undefined>(undefined);

    useLayoutEffect(() => {
        const replaced = denied && wasDenied.current === false;

        wasDenied.current = denied;

        if (replaced && (document.activeElement === null || document.activeElement === document.body)) {
            denialRetry.current?.focus();
        }
    }, [denied]);

    // Reads the header again in place: the tabs stay mounted, so what is being typed in them is kept. A refusal notice carries it too, since
    // a denial replaces the page and nothing else is left to read the pull request again from (access can come back).
    const retryButton = (
        <>
            <Button
                disabled={pull.isFetching}
                focusableWhenDisabled
                onBlur={() => {
                    retryFocused.current = false;
                }}
                onClick={() => pull.refetch()}
                onFocus={() => {
                    retryFocused.current = true;
                }}
                ref={denialRetry}
                size="sm"
                variant="outline"
            >
                {t`Try again`}
            </Button>
            {/* The old notice stays on screen while the read runs: this says another request is under way, for a screen reader. */}
            <span aria-live="polite" className="sr-only">
                {pull.isFetching ? t`Retrying…` : ""}
            </span>
        </>
    );
    const noticeWithRetry = (status: ReadFailureStatus) => (
        <div className="space-y-2">
            <FailureNotice label={host.label} status={status} />
            {retryButton}
        </div>
    );

    // One object for as long as the rules are the same: a text is read again when it changes.
    const textRules = pull.data?.status === "ok" ? pull.data.text : kept?.text;
    const canLoadMedia = isHostCapabilityAvailable(host.capabilities, "pullRequest.media");
    const hostText = useMemo(
        () => (textRules === undefined ? null : { rules: textRules, ...(canLoadMedia && { address }) }),
        [address, canLoadMedia, textRules],
    );

    if (thrownDenial !== undefined || remembered !== undefined) {
        if (heldPage !== undefined) {
            setKept(undefined);
        }

        return noticeWithRetry(thrownDenial ?? (remembered as NonNullable<typeof remembered>));
    }

    if (foreign) {
        return noticeWithRetry("host_error");
    }

    if (pull.data?.status === "ok" && kept !== pull.data) {
        setKept({ data: pull.data, owner });
    }

    // A failed refetch keeps the data it had: the page stays, so the outcome of a write made on it stays visible.
    if (pull.data === undefined) {
        return pull.isError ? (
            noticeWithRetry("host_error")
        ) : (
            <Skeleton aria-label={t`Loading the ${requestNoun}`} className="h-40 w-full rounded-xl" role="status" />
        );
    }

    // A refresh the host answered with a passing refusal (rate limited, a host error) leaves the page that was loaded: replacing it
    // would unmount the tabs and discard what is being typed in them. A refusal that says access is gone replaces it.
    // A refusal that says access is gone also clears the page kept for the passing ones: a later passing refusal must not bring it back.
    if (pull.data.status !== "ok" && !TRANSIENT.has(pull.data.status) && kept !== undefined) {
        setKept(undefined);
    }

    const passing = pull.data.status !== "ok" && TRANSIENT.has(pull.data.status) ? kept : undefined;
    const answer = pull.data.status === "ok" ? pull.data : passing;

    if (answer === undefined) {
        return noticeWithRetry(pull.data.status as ReadFailureStatus);
    }

    const refreshRefused = pull.data.status !== "ok";
    // One guard for every write made from this page: a refused or failed refresh, and one that is running or paused, all leave the page
    // possibly behind the host's (a retarget, a changed title), so merging and editing wait for a header the host has just confirmed.
    const headerStale = refreshRefused || pull.isError || pull.isFetching || pull.fetchStatus === "paused";
    const { detail, leftOut } = answer;
    // A host that names no base commit leaves no comparison to hold a merge, an auto-merge or a review to (the server refuses one without it),
    // so they wait as they do for a header that is not confirmed, the way a Viewed mark does.
    const comparisonUnconfirmed = headerStale || detail.baseSha === undefined || detail.baseSha === "";
    // In the declared order, so a pull request opens on its description.
    const tabs = DEVELOP_TABS.filter((candidate) => offersTab(host.capabilities, candidate));
    const current = tab !== undefined && tabs.includes(tab) ? tab : tabs[0];
    const tabLabels: Record<DevelopTab, string> = {
        checks: t`Checks`,
        commits: t`Commits`,
        description: t`Description`,
        files: t`Files`,
        findings: t`Findings`,
        guide: t`Guide`,
    };
    const stateLabels = { closed: t`Closed`, merged: t`Merged`, open: t({ context: "state of a pull request", message: "Open" }) };
    const href = safeExternalUrl(detail.url);
    const labels = detail.labels ?? [];
    const reviewers = (detail.reviewers ?? []).map((login) => shownLogin(login)).join(", ");
    const openTab = (target: DevelopTab, startAt?: number) => {
        goingTo.current = { startAt, tab: target };
        setGuideStart(target === "guide" ? startAt : undefined);
        onTabChange(target);
        // The tab may be open already: nothing renders then.
        arrive();
    };

    return (
        <FindingsProvider address={address} capabilities={host.capabilities}>
            {/* The whole page is a repository's text (titles, branches, paths, code, comments): analytics capture leaves it out. */}
            <article aria-labelledby="develop-pr-title" className="ph-no-capture space-y-4">
                <header className="focus-visible:ring-ring space-y-2 rounded-sm outline-none focus-visible:ring-2" ref={header} tabIndex={-1}>
                    {/* As high as its buttons from the start: they come later, and would push the page down. */}
                    <div className="flex min-h-6 flex-wrap items-center gap-2">
                        <Badge variant={detail.state === "open" ? "default" : "secondary"}>
                            {detail.draft && detail.state === "open" ? t`Draft` : stateLabels[detail.state]}
                        </Badge>
                        <span className="text-muted-foreground font-mono text-xs">
                            {detail.repository}#{detail.number}
                        </span>
                        {href && (
                            <a
                                className={cn(
                                    "text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs hover:underline max-sm:-mx-3 max-sm:min-w-11 max-sm:justify-center",
                                    TOUCH,
                                )}
                                href={href}
                                rel="noopener noreferrer"
                                target="_blank"
                            >
                                <span className="max-sm:sr-only">{t`Open on ${host.label}`}</span>
                                <ArrowSquareOutIcon aria-hidden className="size-3" />
                            </a>
                        )}
                        {hasPullRequestActions(host.capabilities, {
                            ...(detail.maintainerEdits !== undefined && { maintainerEdits: detail.maintainerEdits }),
                            state: detail.state,
                        }) && (
                            <Button
                                aria-controls="develop-pr-actions"
                                aria-expanded={editOpen}
                                className={cn("ms-auto max-sm:-me-3 max-sm:min-w-11", TOUCH)}
                                onClick={() => setEditOpen((open) => !open)}
                                size="sm"
                                variant="ghost"
                            >
                                <DotsThreeIcon aria-hidden />
                                <span className="max-sm:sr-only">{t`Edit, labels, reviewers`}</span>
                            </Button>
                        )}
                    </div>
                    <h2 className="text-lg font-semibold break-words outline-none" id="develop-pr-title" tabIndex={-1}>
                        {detail.title}
                    </h2>
                    <p className="text-muted-foreground flex flex-wrap gap-x-2 text-sm">
                        <span>{t`${shownLogin(detail.authorLogin)} wants to merge ${plural(detail.commitCount, { one: "# commit", other: "# commits" })} into ${detail.baseBranch} from ${detail.headBranch}`}</span>
                        <span aria-hidden className="max-sm:hidden">
                            ·
                        </span>
                        <span>
                            {/* A host that gives no totals leaves only the number of files. */}
                            {detail.lineCountsUnknown !== true && (
                                <>
                                    <span className="text-success-foreground font-mono">+{detail.additions}</span>{" "}
                                    <span className="text-destructive font-mono">−{detail.deletions}</span>{" "}
                                </>
                            )}
                            {t`in ${plural(detail.changedFiles, { one: "# file", other: "# files" })}`}
                        </span>
                    </p>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 empty:hidden">
                        {labels.length > 0 && (
                            <ul aria-label={t`Labels`} className="flex flex-wrap gap-1">
                                {labels.map((label) => (
                                    <li key={label}>
                                        <Badge variant="outline">{label}</Badge>
                                    </li>
                                ))}
                            </ul>
                        )}
                        {reviewers !== "" && <p className="text-muted-foreground text-sm">{t`Reviewers: ${reviewers}`}</p>}
                    </div>
                </header>
                {(pull.isError || refreshRefused) && (
                    <div className="flex flex-wrap items-center gap-2">
                        <p className="text-muted-foreground text-xs" role="status">
                            {t`Could not refresh this ${requestNoun} from ${host.label}. What you see may be out of date.`}
                        </p>
                        {retryButton}
                    </div>
                )}
                <PartRoomContext value={openEdit}>
                    <Collapsible onOpenChange={setEditOpen} open={editOpen}>
                        <CollapsibleContent
                            className="focus-visible:ring-ring rounded-xl outline-none focus-visible:ring-2"
                            id="develop-pr-actions"
                            keepMounted
                            tabIndex={-1}
                        >
                            <PullRequestActionsPanel
                                host={{ capabilities: host.capabilities, label: host.label, maxReviewers: host.limits.reviewers, noun: requestNoun }}
                                pull={{
                                    address,
                                    body: detail.body,
                                    bodyTruncated: detail.bodyTruncated,
                                    editing: holdEdit,
                                    ...(detail.baseSha !== undefined &&
                                        detail.baseSha !== "" && {
                                            expected: { baseBranch: detail.baseBranch, baseSha: detail.baseSha, headSha: detail.headSha },
                                        }),
                                    labels: detail.labels ?? [],
                                    ...(detail.maintainerEdits !== undefined && { maintainerEdits: detail.maintainerEdits }),
                                    reviewers: detail.reviewers ?? [],
                                    stale: headerStale,
                                    state: detail.state,
                                    title: detail.title,
                                }}
                            />
                        </CollapsibleContent>
                    </Collapsible>
                </PartRoomContext>
                <TurnCard
                    address={address}
                    asked={detail.reviewers ?? []}
                    authorLogin={detail.authorLogin}
                    baseBranch={detail.baseBranch}
                    baseSha={detail.baseSha ?? ""}
                    capabilities={host.capabilities}
                    draft={detail.draft}
                    headBranch={detail.headBranch}
                    headSha={detail.headSha}
                    hostLabel={host.label}
                    mergeState={detail.mergeState}
                    {...(isHostCapabilityAvailable(host.capabilities, "reviewers.request") &&
                        detail.state === "open" && {
                            onEditReviewers: () => {
                                flushSync(() => setEditOpen(true));
                                revealAndFocus(document.querySelector<HTMLElement>("#develop-pr-actions"));
                            },
                        })}
                    isCompact={current !== "description"}
                    onOpenTab={(target, startAt) => (tabs.includes(target) ? () => openTab(target, startAt) : undefined)}
                    pullUrl={detail.url}
                    ref={card}
                    requestNoun={requestNoun}
                    // A refresh of the header is under way (the Files tab saw another comparison, say): what it would merge is not confirmed yet.
                    stale={comparisonUnconfirmed}
                    state={detail.state}
                    summary={holdSummary}
                    unconfirmed={refreshRefused || pull.isError || detail.baseSha === undefined || detail.baseSha === ""}
                />
                {current === undefined ? (
                    <p className="text-muted-foreground text-sm">{t`This host does not offer any view of a ${requestNoun} yet.`}</p>
                ) : (
                    <HostTextContext value={hostText}>
                        <KeptTexts value={scope.stores.texts}>
                            <AskAboutPullRequest
                                address={address}
                                baseBranch={detail.baseBranch}
                                baseSha={detail.baseSha ?? ""}
                                headBranch={detail.headBranch}
                                headSha={detail.headSha}
                                hostLabel={host.label}
                                isOpen={detail.state === "open"}
                                pullUrl={detail.url}
                                requestNoun={requestNoun}
                                stale={comparisonUnconfirmed}
                            >
                                <Tabs
                                    onValueChange={(value) => {
                                        goingTo.current = null;
                                        setGuideStart(undefined);
                                        onTabChange(value as DevelopTab);
                                    }}
                                    ref={views}
                                    value={current}
                                >
                                    <TabsList aria-label={t`${requestNoun} views`} className="max-w-full justify-start overflow-x-auto pointer-coarse:h-auto!">
                                        {tabs.map((candidate) => (
                                            <TabsTrigger className={TOUCH} key={candidate} value={candidate}>
                                                {candidate === "findings" ? <FindingsLabel /> : tabLabels[candidate]}
                                            </TabsTrigger>
                                        ))}
                                    </TabsList>
                                    <TabsContent className={`${PANEL} space-y-6`} data-view="description" value="description">
                                        <div className="surface-raised rounded-xl p-4">
                                            {detail.body.trim() === "" ? (
                                                <p className="text-muted-foreground text-sm">{t`No description provided.`}</p>
                                            ) : (
                                                <HostMarkdown text={detail.body} />
                                            )}
                                            {detail.bodyTruncated && (
                                                <p className="text-muted-foreground mt-2 font-mono text-xs">{t`The description is cut short.`}</p>
                                            )}
                                        </div>
                                        {current === "description" && isHostCapabilityAvailable(host.capabilities, "pullRequest.conversation") && (
                                            <Conversation address={address} capabilities={host.capabilities} hostLabel={host.label} />
                                        )}
                                    </TabsContent>
                                    <TabsContent className={PANEL} data-view="commits" value="commits">
                                        {current === "commits" && (
                                            <CommitsTab
                                                address={address}
                                                baseBranch={detail.baseBranch}
                                                baseSha={detail.baseSha}
                                                commitLimit={host.limits.commits}
                                                headSha={detail.headSha}
                                                hostLabel={host.label}
                                                leftOut={leftOut.commits}
                                                pullUrl={detail.url}
                                            />
                                        )}
                                    </TabsContent>
                                    <TabsContent className={PANEL} data-view="files" value="files">
                                        {current === "files" && (
                                            <FilesTab
                                                address={address}
                                                baseBranch={detail.baseBranch}
                                                baseSha={detail.baseSha}
                                                capabilities={host.capabilities}
                                                fileCount={detail.changedFiles}
                                                fileLimit={host.limits.files}
                                                focus={focus}
                                                headSha={detail.headSha}
                                                hostLabel={host.label}
                                                leftOut={leftOut.files}
                                                pullUrl={detail.url}
                                                refreshing={pull.isFetching || pull.fetchStatus === "paused"}
                                                showDiff={isHostCapabilityAvailable(host.capabilities, "pullRequest.diff")}
                                                stale={refreshRefused || pull.isError}
                                                stores={scope.stores}
                                            />
                                        )}
                                    </TabsContent>
                                    <TabsContent className={PANEL} data-view="findings" value="findings">
                                        {current === "findings" && (
                                            <FindingsTab
                                                address={address}
                                                baseBranch={detail.baseBranch}
                                                baseSha={detail.baseSha}
                                                capabilities={host.capabilities}
                                                headBranch={detail.headBranch}
                                                headSha={detail.headSha}
                                                hostLabel={host.label}
                                                onOpenFile={(path) => {
                                                    setFocus({ path, token: Date.now() });
                                                    onTabChange("files");
                                                }}
                                                onOpenGuide={() => openTab("guide")}
                                                pullUrl={detail.url}
                                                refreshing={pull.isFetching || pull.fetchStatus === "paused"}
                                                requestNoun={requestNoun}
                                                showDiff={isHostCapabilityAvailable(host.capabilities, "pullRequest.diff")}
                                                stale={refreshRefused || pull.isError}
                                                stores={scope.stores}
                                            />
                                        )}
                                    </TabsContent>
                                    <TabsContent className={PANEL} data-view="guide" value="guide">
                                        {current === "guide" && (
                                            <GuideTab
                                                address={address}
                                                baseBranch={detail.baseBranch}
                                                baseSha={detail.baseSha}
                                                capabilities={host.capabilities}
                                                headSha={detail.headSha}
                                                hostLabel={host.label}
                                                onFinish={() => card.current?.openReview()}
                                                onOpenFile={(path) => {
                                                    setFocus({ path, token: Date.now() });
                                                    onTabChange("files");
                                                }}
                                                pullUrl={detail.url}
                                                refreshing={pull.isFetching || pull.fetchStatus === "paused"}
                                                requestNoun={requestNoun}
                                                showDiff={isHostCapabilityAvailable(host.capabilities, "pullRequest.diff")}
                                                {...(guideStart !== undefined && { startAt: guideStart })}
                                                stale={refreshRefused || pull.isError}
                                                stores={scope.stores}
                                            />
                                        )}
                                    </TabsContent>
                                    <TabsContent className={PANEL} data-view="checks" value="checks">
                                        {current === "checks" && (
                                            <ChecksTab
                                                address={address}
                                                capabilities={host.capabilities}
                                                headSha={detail.headSha}
                                                hostLabel={host.label}
                                                pullUrl={detail.url}
                                            />
                                        )}
                                    </TabsContent>
                                </Tabs>
                            </AskAboutPullRequest>
                        </KeptTexts>
                    </HostTextContext>
                )}
            </article>
        </FindingsProvider>
    );
};

export default PullRequestView;
