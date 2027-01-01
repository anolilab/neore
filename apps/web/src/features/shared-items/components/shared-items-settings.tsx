"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Alert, AlertDescription } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@neore/ui/components/card";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Skeleton } from "@neore/ui/components/skeleton";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { FC, ReactNode } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { errorCode } from "@/features/chat/guest-links/error-code";
import { useStandIn } from "@/features/hiding/lib/hiding";
import { useModalState } from "@/features/layout/hooks/use-ui-state";
import { SHARING_HISTORY_ROOT } from "@/features/sharing-history/hooks/use-sharing-history";
import { useCRPC, useLunora } from "@/lib/lunora/crpc";

import { SHARED_ITEMS_ROOT, useSharedItems } from "../hooks/use-shared-items";
import { revokeShare } from "../lib/revoke-share";
import type { SharedItem } from "../lib/shared-item";
import { GROUP_LABELS, groupShares, KIND_LABELS, PERMISSION_LABELS, REVOKE_EFFECTS, shareKey } from "../lib/shared-item";

const ITEM_LINK = "text-foreground block truncate text-sm font-medium underline-offset-4 hover:underline";

/** The item's own page, where its sharing dialog is. A skill has no page of its own, and a collection is managed in the settings already open. */
const ItemLink: FC<{ children: ReactNode; item: SharedItem; onOpen: () => void }> = ({ children, item, onOpen }) => {
    if (item.kind === "knowledge_collection") {
        return <p className="truncate text-sm font-medium">{children}</p>;
    }

    if (item.kind === "skill") {
        return (
            <Link className={ITEM_LINK} onClick={onOpen} to="/skills">
                {children}
            </Link>
        );
    }

    if (item.kind === "workflow_public") {
        return (
            <Link className={ITEM_LINK} onClick={onOpen} params={{ workflowId: item.itemId }} to="/workflow/$workflowId">
                {children}
            </Link>
        );
    }

    if (item.kind.startsWith("page_")) {
        return (
            <Link className={ITEM_LINK} onClick={onOpen} params={{ pageId: item.itemId }} to="/pages/$pageId">
                {children}
            </Link>
        );
    }

    return (
        <Link className={ITEM_LINK} onClick={onOpen} params={{ threadId: item.itemId }} to="/chat/$threadId">
            {children}
        </Link>
    );
};

interface SharedItemRowProps {
    item: SharedItem;
    onEnd: (item: SharedItem) => void;
    onOpen: () => void;
    organizationName: string | undefined;
    registerButton: (key: string, node: HTMLButtonElement | null) => void;
}

const SharedItemRow: FC<SharedItemRowProps> = ({ item, onEnd, onOpen, organizationName, registerButton }) => {
    const { i18n, t } = useLingui();
    const standIn = useStandIn();
    const title = item.title || t`Untitled`;
    const kind = i18n._(KIND_LABELS[item.kind]);
    const permission = item.permission === undefined ? undefined : PERMISSION_LABELS[item.permission];
    // A person with no name (a sign-up by link sends none) is told apart by their address; an account that is gone has neither.
    const person = item.person && (item.person.name || standIn(item.person.email, item.person.email && t`Hidden email address`) || t`Deleted account`);
    const address = item.person?.name ? standIn(item.person.email, undefined) : undefined;
    const since = item.sharedAt === undefined ? undefined : formatDateTime(item.sharedAt, i18n.locale, { dateStyle: "medium" });
    const until = item.expiresAt === undefined ? undefined : formatDateTime(item.expiresAt, i18n.locale, { dateStyle: "medium", timeStyle: "short" });
    const details = [
        person,
        address,
        standIn(item.invitedEmail, item.invitedEmail && t`Hidden email address`),
        organizationName,
        permission && i18n._(permission),
    ].filter(Boolean);

    return (
        <li className="flex items-center gap-3 py-3">
            <div className="min-w-0 flex-1">
                <ItemLink item={item} onOpen={onOpen}>
                    {title}
                </ItemLink>
                <p className="text-muted-foreground text-xs">{kind}</p>
                {details.length > 0 && (
                    <p className="text-muted-foreground truncate text-xs" dir="auto">
                        {details.join(" · ")}
                    </p>
                )}
                <p className="text-muted-foreground flex flex-wrap gap-x-2 text-xs">
                    {since !== undefined && <span>{t`Since ${since}`}</span>}
                    {until !== undefined && <span>{t`Ends ${until}`}</span>}
                    {item.itemOfAnother && <span>{t`Another person's chat`}</span>}
                </p>
            </div>
            <Button
                // The kind too: one chat can be shared in several ways.
                aria-label={person === undefined ? t`Stop sharing ${title} (${kind})` : t`Stop sharing ${title} with ${person}`}
                onClick={() => onEnd(item)}
                ref={(node) => registerButton(shareKey(item), node)}
                size="sm"
                variant="outline"
            >
                {t`Stop sharing`}
            </Button>
        </li>
    );
};

/** Everything the person shares now, over chats, pages, skills and workflows, each with the way to end it. */
const SharedItemsSettings: FC = () => {
    const { i18n, t } = useLingui();
    const baseId = useId();
    const client = useLunora();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { close: closeSettings } = useModalState("settings");
    const { data, isError, isPending, refetch } = useSharedItems();
    const [asked, setAsked] = useState<SharedItem | undefined>();
    // The dialog keeps its words while it closes.
    const [isAsking, setIsAsking] = useState(false);
    // Rows just ended are hidden at once; the read that follows makes it true on the server's side too.
    const [ended, setEnded] = useState<ReadonlySet<string>>(() => new Set());
    const buttons = useRef(new Map<string, HTMLButtonElement>());
    const statusRef = useRef<HTMLParagraphElement>(null);
    const focusTarget = useRef<{ key: string | undefined } | undefined>(undefined);

    const items = (data?.items ?? []).filter((item) => !ended.has(shareKey(item)));
    const groups = groupShares(items);
    const count = items.length;

    // Focus moves once the list has rendered without the row: its button is gone by then.
    useEffect(() => {
        if (focusTarget.current === undefined || isAsking) {
            return;
        }

        const { key } = focusTarget.current;

        focusTarget.current = undefined;
        ((key === undefined ? undefined : buttons.current.get(key)) ?? statusRef.current)?.focus();
    }, [ended, isAsking]);

    const registerButton = useCallback((key: string, node: HTMLButtonElement | null) => {
        if (node === null) {
            buttons.current.delete(key);
        } else {
            buttons.current.set(key, node);
        }
    }, []);

    const { isPending: isEnding, mutate: end } = useMutation({
        mutationFn: async (item: SharedItem) => {
            await revokeShare(client, item);
        },
        onError: (error: unknown, item: SharedItem) => {
            setIsAsking(false);

            // Somebody else ended it, or it ran out: the list is read again below.
            const isGone = item.kind === "workflow_public" && errorCode(error) === "BAD_REQUEST";

            switch (errorCode(error)) {
                case "FORBIDDEN": {
                    toast.error(t`You cannot end this one from here. It is still shared.`);
                    break;
                }
                case "GUEST_LINK_ENDED":
                case "NOT_FOUND": {
                    toast.info(t`This was no longer shared.`);
                    break;
                }
                case "GUEST_NOTES_WAITING": {
                    toast.error(t`A guest left messages you have not answered. Open the chat to read them, then revoke the link there.`);
                    break;
                }
                case "INVITE_USED": {
                    toast.info(t`Someone already used this invite and has access now. Find them under the people to end it.`);
                    break;
                }
                default: {
                    if (isGone) {
                        toast.info(t`This was no longer shared.`);
                        break;
                    }

                    toast.error(t`It is still shared: ending it did not work. Try again in a moment.`);
                }
            }
        },
        onSettled: async (_result: unknown, _error: unknown, item: SharedItem) => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: [SHARED_ITEMS_ROOT] }),
                queryClient.invalidateQueries({ queryKey: [SHARING_HISTORY_ROOT] }),
                queryClient.invalidateQueries({ queryKey: crpc.chat.snapshots.listSnapshots.queryKey({}) }),
            ]);
            // The list says it from here on: the same chat shared again must show, never stay hidden by what was ended before.
            setEnded((current) => new Set([...current].filter((key) => key !== shareKey(item))));
        },
        onSuccess: (_result: unknown, item: SharedItem) => {
            const order = groups.flatMap((group) => group.items).map((candidate) => shareKey(candidate));
            const index = order.indexOf(shareKey(item));

            focusTarget.current = { key: order[index + 1] ?? order[index - 1] };
            setEnded((current) => new Set(current).add(shareKey(item)));
            setIsAsking(false);
            toast.success(t`No longer shared`);
        },
    });

    const ask = useCallback((item: SharedItem) => {
        setAsked(item);
        setIsAsking(true);
    }, []);

    // Inside `t`: a bare `plural()` compiles to the global i18n, which this app never activates.
    // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
    const total = t`${plural(count, { one: "# thing shared", other: "# things shared" })}`;
    const askedTitle = asked?.title || t`Untitled`;

    return (
        <Card>
            <CardHeader>
                <CardTitle>{t`Shared by you`}</CardTitle>
                <CardDescription>
                    {t`Every link, invite and person that can reach something of yours, and what you published. Projects and prompts in an organization's space are not listed: every member can open them.`}
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
                <p aria-live="polite" className="text-muted-foreground text-sm" ref={statusRef} role="status" tabIndex={-1}>
                    {data === undefined ? "" : total}
                    {data?.isIncomplete && (
                        <span className="text-foreground block">{t`There is more than this list can show. End some of these to see the rest.`}</span>
                    )}
                </p>

                {isError && (
                    <Alert variant="destructive">
                        <AlertDescription className="flex items-center justify-between gap-3">
                            {data === undefined ? t`Could not load what you share.` : t`Could not check for changes. This list may be out of date.`}
                            <Button
                                onClick={() => {
                                    void refetch();
                                }}
                                size="sm"
                                variant="outline"
                            >
                                {t`Try again`}
                            </Button>
                        </AlertDescription>
                    </Alert>
                )}

                {isPending && !isError && (
                    <div aria-busy="true" className="space-y-3">
                        <span className="sr-only">{t`Loading what you share`}</span>
                        <Skeleton className="h-12 w-full" />
                        <Skeleton className="h-12 w-full" />
                    </div>
                )}

                {data !== undefined && count === 0 && (
                    <p className="text-muted-foreground py-6 text-center text-sm">{t`Nothing of yours is shared by a link, an invite or a person's access. Projects and prompts you made in an organization's space are open to its members.`}</p>
                )}

                {groups.map(({ group, items: shares }) => (
                    <section aria-labelledby={`${baseId}-${group}`} key={group}>
                        <h3 className="text-sm font-semibold" id={`${baseId}-${group}`}>
                            {i18n._(GROUP_LABELS[group])}
                        </h3>
                        <ul className="divide-border divide-y">
                            {shares.map((item) => (
                                <SharedItemRow
                                    item={item}
                                    key={shareKey(item)}
                                    onEnd={ask}
                                    onOpen={closeSettings}
                                    organizationName={
                                        item.organizationId === undefined
                                            ? undefined
                                            : (data?.organizationNames[item.organizationId] ?? t`An organization you left`)
                                    }
                                    registerButton={registerButton}
                                />
                            ))}
                        </ul>
                    </section>
                ))}
            </CardContent>
            <ConfirmDialog
                confirmLabel={t`Stop sharing`}
                description={asked && i18n._(REVOKE_EFFECTS[asked.kind])}
                destructive
                loading={isEnding}
                onConfirm={() => {
                    if (asked) {
                        end(asked);
                    }
                }}
                onOpenChange={setIsAsking}
                open={isAsking}
                title={t`Stop sharing ${askedTitle}?`}
            />
        </Card>
    );
};

export default SharedItemsSettings;
