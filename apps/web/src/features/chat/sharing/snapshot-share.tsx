"use client";

import { useLingui } from "@lingui/react/macro";
import { isRateLimitedError } from "@lunora/react";
import { SNAPSHOT_ERROR_CODES } from "@neore/backend/chat/snapshot-error-codes";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import { keepPreviousData, skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { useAuthOrganizationList } from "@/features/auth/hooks/use-auth-session";
import { errorCode } from "@/features/chat/guest-links/error-code";
import { PrivateField } from "@/features/hiding/components/private";
import { useCRPC } from "@/lib/lunora/crpc";

import type { SnapshotAudience, SnapshotDays } from "./snapshot-review";
import SnapshotReview from "./snapshot-review";

type FailureReason = "busy" | "changed" | "notShareable" | "slowDown" | "tooLong" | "tooMany" | "unknown";

/** The kind of refusal a snapshot call threw, from its stable code: the backend's message is English and is never shown. */
const failureOf = (error: unknown): FailureReason => {
    if (isRateLimitedError(error)) {
        return "slowDown";
    }

    switch (errorCode(error)) {
        case "CONFLICT": {
            return "changed";
        }
        // The caller has no admin access to the chat (or it is gone): as much a refusal as the chat's own state.
        case "FORBIDDEN":
        case "NOT_FOUND":
        case SNAPSHOT_ERROR_CODES.notShareable: {
            return "notShareable";
        }
        // Its own code wins over the `CONFLICT` it travels with: nothing about the chat changed, and nothing is full, so a retry is all it takes.
        case SNAPSHOT_ERROR_CODES.busy: {
            return "busy";
        }
        case SNAPSHOT_ERROR_CODES.tooLong: {
            return "tooLong";
        }
        case SNAPSHOT_ERROR_CODES.tooMany: {
            return "tooMany";
        }
        default: {
            return "unknown";
        }
    }
};

/**
 * The Public tab's snapshot section: review a frozen, expiring copy of the chat, create its link, and list or revoke every snapshot
 * link the person has made or owns. A link's token is shown once, when it is made (only its hash is kept).
 */
const SnapshotShare = ({ threadId }: { threadId: string }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { data: organizations } = useAuthOrganizationList();
    const [reviewing, setReviewing] = useState(false);
    const [includeToolDetails, setIncludeToolDetails] = useState(false);
    const [audience, setAudience] = useState<SnapshotAudience>("anyone");
    const [days, setDays] = useState<SnapshotDays>(7);
    // The link just made, with the id of its snapshot: the box that shows it (and its Copy button) goes when that snapshot is revoked, here
    // or elsewhere. `listed` is set once a read of the list after the link was made has held its id: from then on the list is the
    // judge, and a list that no longer holds it means the link is revoked in another tab or expired.
    const [created, setCreated] = useState<{ id: string; link: string; listed: boolean } | null>(null);

    const failures: Record<FailureReason, string> = {
        busy: t`Another snapshot link was being made at the same time. Try again.`,
        changed: t`This chat changed since you reviewed it. Review it again.`,
        notShareable: t`This chat cannot be shared as a snapshot.`,
        slowDown: t`Too many changes. Try again in a moment.`,
        tooLong: t`This chat is too long to share as a snapshot.`,
        tooMany: t`You have too many snapshot links. Revoke one first.`,
        unknown: t`Failed to create the snapshot link`,
    };

    const {
        data: draft,
        error: draftError,
        isFetching: isDraftFetching,
        isPlaceholderData: isDraftStale,
        refetch: refetchDraft,
    } = useQuery({
        ...crpc.chat.snapshots.previewSnapshot.queryOptions(reviewing ? { includeToolDetails, threadId: threadId as never } : skipToken, { live: false }),
        // The review stays up while the other form of it loads (tool details ticked), and cannot be created from until it is the right one.
        placeholderData: keepPreviousData,
    });
    // Not live: a link is written and deleted in a `.global()` table, which re-runs no subscription; the mutations below refetch it.
    // A link made or revoked in another tab or on another device reaches no cache here, so every time the panel opens it reads again.
    const {
        data: listed,
        isError: listFailed,
        isFetching: isListFetching,
        refetch: refetchList,
    } = useQuery({ ...crpc.chat.snapshots.listSnapshots.queryOptions({}, { live: false }), refetchOnMount: "always" });
    // Called once the list was read again after the link was made: when that read holds the link, the list is from then on what decides.
    const markListed = (id: string) => {
        const latest = queryClient.getQueryData<{ id: string }[]>(crpc.chat.snapshots.listSnapshots.queryKey({}));

        if (latest?.some((snapshot) => snapshot.id === id)) {
            setCreated((current) => (current?.id === id ? { ...current, listed: true } : current));
        }
    };
    const { isPending: creating, mutate: create } = useMutation(
        crpc.chat.snapshots.createSnapshot.mutationOptions({
            onError: (error: unknown) => {
                toast.error(failures[failureOf(error)]);
                // The cached review holds the digest the server just refused: read the chat as it is now.
                void refetchDraft();
            },
            onSuccess: async (result: { id: string; token: string }) => {
                const link = `${globalThis.location.origin}/snapshot/${result.token}`;

                setReviewing(false);
                setCreated({ id: result.id, link, listed: false });

                try {
                    await navigator.clipboard.writeText(link);
                    toast.success(t`Snapshot link copied. It cannot be shown again, so keep it somewhere safe.`);
                } catch {
                    toast.info(t`Could not copy automatically. Copy the snapshot link below.`);
                }

                await queryClient.invalidateQueries({ queryKey: crpc.chat.snapshots.listSnapshots.queryKey({}) });
                markListed(result.id);
            },
        }),
    );
    const { mutate: revoke } = useMutation(
        crpc.chat.snapshots.revokeSnapshot.mutationOptions({
            onError: () => {
                toast.error(t`Failed to revoke the snapshot link`);
            },
            onSuccess: async (_result: unknown, variables: { snapshotId: string }) => {
                // A revoked link is dead: its box must not keep offering to copy it. Revoking another link leaves it up.
                setCreated((current) => (current?.id === variables.snapshotId ? null : current));
                toast.success(t`Snapshot link revoked`);
                await queryClient.invalidateQueries({ queryKey: crpc.chat.snapshots.listSnapshots.queryKey({}) });
            },
        }),
    );

    const handleStart = useCallback(() => {
        setCreated(null);
        // A review that was refused with tool details on starts again without them, not stuck on the same refusal.
        setIncludeToolDetails(false);
        setReviewing(true);
    }, []);
    const handleCancel = useCallback(() => {
        setReviewing(false);
    }, []);
    // The review on screen is the one to create from only while it is the latest read: not while the other form of it loads, not while a
    // refetch after a refused create is in flight (the digest shown is the one the server just refused), and not when that refetch failed
    // (a failed refetch keeps the old data, so it would still carry the refused digest).
    const isDraftCurrent = !isDraftStale && !isDraftFetching && !draftError;
    const handleCreate = useCallback(() => {
        if (!draft || !isDraftCurrent) {
            return;
        }

        // An organization the chat no longer offers is never widened to "anyone" for the person: the review holds Create until they choose.
        if (audience === "organization" && !draft.canUseOrganization) {
            return;
        }

        create({ audience, days, digest: draft.digest, includeToolDetails, threadId: threadId as never });
    }, [audience, create, days, draft, includeToolDetails, isDraftCurrent, threadId]);
    // The box goes when a read of the list that has finished and not failed no longer holds the link. Not while the list is loading or after a
    // failed read (the list on screen may be the one from before the link was made), and not before it has ever held the link.
    const isCreatedGone =
        created !== null && created.listed && listed !== undefined && !isListFetching && !listFailed && listed.every((snapshot) => snapshot.id !== created.id);
    const handleCopyCreated = useCallback(async () => {
        if (created) {
            await navigator.clipboard.writeText(created.link).catch(() => {
                toast.info(t`Could not copy automatically. Copy the snapshot link below.`);
            });
        }
    }, [created, t]);

    // The organization the review was made for (the one the digest is bound to), not whichever the chat belongs to by now.
    const organizationName = organizations?.find((organization) => organization.id === draft?.organizationId)?.name;
    // A refused preview is a chat that cannot be shared (too long, locked, trashed, or no admin access). Any other failure is the
    // preview not loading (a network or server error): say that and offer a retry, never "cannot be shared".
    const draftReason = draftError ? failureOf(draftError) : undefined;
    const isDraftLoadFailure = draftReason === "unknown";
    let draftFailure: string | undefined;

    if (isDraftLoadFailure) {
        draftFailure = t`The preview could not be loaded. Try again.`;
    } else if (draftReason !== undefined) {
        draftFailure = failures[draftReason];
    }

    return (
        <section aria-label={t`Snapshot link`} className="flex flex-col gap-3 border-t pt-3">
            <div>
                <p className="font-medium">{t`Snapshot link`}</p>
                <p className="text-muted-foreground text-sm">{t`A frozen copy of this chat that expires. Later messages never appear, and the live chat is not shared.`}</p>
            </div>
            {created && !isCreatedGone && (
                <div className="flex gap-2">
                    <PrivateField label={t`Snapshot link`} value={created.link}>
                        <Input aria-label={t`Snapshot link`} onFocus={(event) => event.currentTarget.select()} readOnly value={created.link} />
                    </PrivateField>
                    <Button onClick={handleCopyCreated} variant="outline">
                        {t`Copy`}
                    </Button>
                </div>
            )}
            {reviewing && draftFailure && (
                <div className="flex flex-col gap-2">
                    <p className="text-destructive text-sm" role="alert">
                        {draftFailure}
                    </p>
                    <div className="flex gap-2">
                        {isDraftLoadFailure && (
                            <Button
                                onClick={() => {
                                    void refetchDraft();
                                }}
                                variant="outline"
                            >
                                {t`Try again`}
                            </Button>
                        )}
                        <Button onClick={handleCancel} variant="outline">
                            {t`Cancel`}
                        </Button>
                    </div>
                </div>
            )}
            {reviewing && !draftFailure && !draft && <p className="text-muted-foreground text-sm">{t`Loading the preview…`}</p>}
            {reviewing && draft && (
                <SnapshotReview
                    audience={audience}
                    creating={creating || !isDraftCurrent}
                    days={days}
                    draft={draft}
                    includeToolDetails={includeToolDetails}
                    onAudienceChange={setAudience}
                    onCancel={handleCancel}
                    onCreate={handleCreate}
                    onDaysChange={setDays}
                    onIncludeToolDetailsChange={setIncludeToolDetails}
                    organizationName={organizationName}
                />
            )}
            {!reviewing && (
                <Button onClick={handleStart} variant="outline">
                    {t`Share a snapshot link`}
                </Button>
            )}
            {listFailed && !listed && (
                <div className="flex flex-col gap-2">
                    <p className="text-destructive text-sm" role="alert">
                        {t`Your snapshot links could not be loaded.`}
                    </p>
                    <Button
                        className="w-fit"
                        onClick={() => {
                            void refetchList();
                        }}
                        variant="outline"
                    >
                        {t`Try again`}
                    </Button>
                </div>
            )}
            {listed && listed.length > 0 && (
                <div className="flex flex-col gap-2">
                    <p className="text-sm font-medium">{t`Your snapshot links`}</p>
                    <ul className="flex flex-col gap-2">
                        {listed.map((snapshot) => {
                            const expires = formatDateTime(snapshot.expiresAt, i18n.locale);
                            const title = snapshot.title ?? t`Untitled chat`;

                            return (
                                <li className="flex items-center justify-between gap-2 rounded-lg border p-3" key={snapshot.id}>
                                    <div className="min-w-0">
                                        <p className="truncate text-sm font-medium">{title}</p>
                                        <p className="text-muted-foreground text-xs">
                                            {snapshot.audience === "organization" ? t`Organization only` : t`Anyone with the link`} · {t`Expires ${expires}`}
                                        </p>
                                    </div>
                                    <Button
                                        aria-label={t`Revoke the snapshot link of ${title}`}
                                        className="text-destructive hover:text-destructive"
                                        onClick={() => {
                                            revoke({ snapshotId: snapshot.id as never });
                                        }}
                                        size="sm"
                                        variant="ghost"
                                    >
                                        {t`Revoke`}
                                    </Button>
                                </li>
                            );
                        })}
                    </ul>
                </div>
            )}
        </section>
    );
};

export default SnapshotShare;
