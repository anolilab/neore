"use client";

import { useLingui } from "@lingui/react/macro";
import type { ArchivedRetentionDays } from "@neore/ai/organization-policy";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { Alert, AlertDescription } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@neore/ui/components/card";
import { ShieldCheckIcon } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import shownChatTitle from "@/features/chat/lib/shown-chat-title";
import { ARCHIVED_CHATS_ROOT } from "@/features/settings/hooks/use-archived-chats";
import { countOwnArchivedChats } from "@/features/settings/lib/archived-retention-preview";
import { useCRPC, useLunora } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import ArchivedRetentionControl from "./archived-retention-control";

/** The announced chats, soonest first: where the notice leads. */
const ScheduledChats: FC = () => {
    const { i18n, t } = useLingui();
    const client = useLunora();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const userId = useAuthSession().data?.user.id;

    const { data, fetchNextPage, hasNextPage, isError, isFetchingNextPage, refetch } = useInfiniteQuery({
        enabled: userId !== undefined,
        initialPageParam: undefined as string | undefined,
        queryFn: async ({ pageParam }: { pageParam: string | undefined }) =>
            await client.query(api.chat.archive_retention.listScheduledArchivedChats, pageParam === undefined ? {} : { cursor: pageParam }),
        getNextPageParam: (last) => (last.isDone || last.continueCursor === null ? undefined : last.continueCursor),
        queryKey: [ARCHIVED_CHATS_ROOT, userId, "scheduled"],
        staleTime: 0,
    });
    const keep = useMutation(
        crpc.chat.archive_retention.keepArchivedChat.mutationOptions({
            onError: (error: Error) => showError(error),
            onSuccess: () => {
                toast.success(t`The chat is kept`);
                void queryClient.invalidateQueries({ queryKey: [ARCHIVED_CHATS_ROOT] });
            },
        }),
    );

    const retry = () => {
        void refetch();
    };

    if (isError) {
        return (
            <Alert variant="destructive">
                <AlertDescription className="flex items-center justify-between gap-3">
                    {t`Could not load the chats that will be deleted.`}
                    <Button onClick={retry} size="sm" variant="outline">
                        {t`Try again`}
                    </Button>
                </AlertDescription>
            </Alert>
        );
    }

    const showMore = () => {
        void fetchNextPage();
    };

    const rows = (data?.pages ?? []).flatMap((page) => page.page);

    if (rows.length === 0) {
        return null;
    }

    const format = new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium" });

    return (
        <section aria-labelledby="scheduled-archived-chats" className="space-y-2">
            <h3 className="text-sm font-medium" id="scheduled-archived-chats">
                {t`Will be deleted`}
            </h3>
            <ul className="divide-border divide-y">
                {rows.map((row) => {
                    const title = row.isLocked ? t`Locked chat` : (shownChatTitle(row.title, t`New chat`) ?? t`Untitled chat`);
                    const when = format.format(row.deletesAt);

                    return (
                        <li className="flex items-center gap-3 py-3" key={row.threadId}>
                            <div className="min-w-0 flex-1">
                                <p className="truncate text-sm font-medium" dir="auto">
                                    {title}
                                </p>
                                <p className="text-muted-foreground text-xs">{t`Not before ${when}`}</p>
                            </div>
                            <Button
                                aria-label={t`Keep ${title}`}
                                disabled={keep.isPending}
                                onClick={() => keep.mutate({ keep: true, threadId: row.threadId as Id<"threads"> })}
                                size="sm"
                                variant="outline"
                            >
                                <ShieldCheckIcon aria-hidden="true" className="mr-2 size-4" />
                                {t`Keep`}
                            </Button>
                        </li>
                    );
                })}
            </ul>
            {hasNextPage && (
                <Button disabled={isFetchingNextPage} onClick={showMore} variant="outline">
                    {t`Show more`}
                </Button>
            )}
        </section>
    );
};

/** Deleting old archived chats: the person's own choice, what an organization's owner chose for its chats, and what is about to go. */
const ArchivedRetentionCard: FC = () => {
    const { t } = useLingui();
    const client = useLunora();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const userId = useAuthSession().data?.user.id;
    const options = crpc.chat.archive_retention.getArchivedRetention.queryOptions({}, { live: false });
    const { data: retention } = useQuery(options);
    const { mutateAsync: setRetention } = useMutation(crpc.chat.archive_retention.setArchivedRetention.mutationOptions());

    const save = async (days: ArchivedRetentionDays | null): Promise<boolean> => {
        try {
            await setRetention({ days });
        } catch (error) {
            showError(error as Error);

            return false;
        }

        toast.success(days === null ? t`Archived chats are kept` : t`Archived chats will be deleted after ${days} days`);
        void queryClient.invalidateQueries({ queryKey: options.queryKey });
        void queryClient.invalidateQueries({ queryKey: [ARCHIVED_CHATS_ROOT] });

        return true;
    };

    const organizationDays = retention?.organizationDays;

    return (
        <Card>
            <CardHeader>
                <CardTitle>{t`Delete old archived chats`}</CardTitle>
                <CardDescription>{t`Off unless you turn it on. You get a notice a week before any chat is deleted, and can keep each one.`}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                {retention?.unreadable === true && (
                    <Alert variant="destructive">
                        <AlertDescription>{t`A stored setting could not be read, so nothing is deleted. Choose again to replace it.`}</AlertDescription>
                    </Alert>
                )}
                <ArchivedRetentionControl
                    days={retention?.ownDays ?? null}
                    description={t`Counts from the day a chat was archived, or from its last activity after that.`}
                    isDisabled={retention === undefined}
                    label={t`Delete archived chats after`}
                    loadPreview={async (days) =>
                        await countOwnArchivedChats(
                            async (cursor) =>
                                await client.query(api.chat.archive_retention.previewArchivedRetention, { days, ...(cursor !== undefined && { cursor }) }),
                        )
                    }
                    onSave={save}
                    scope={userId ?? ""}
                />
                {organizationDays !== undefined && (
                    <p className="text-muted-foreground text-sm">
                        {t`Your organization deletes archived chats that belong to it after ${organizationDays} days. For those chats the shorter time counts. Your personal chats are not affected.`}
                    </p>
                )}
                <ScheduledChats />
            </CardContent>
        </Card>
    );
};

export default ArchivedRetentionCard;
