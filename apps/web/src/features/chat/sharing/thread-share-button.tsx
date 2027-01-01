import { Field } from "@base-ui/react/field";
import { Trans, useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useUnlockProof } from "@neore/client-runtime";
import { Avatar, AvatarFallback, AvatarImage } from "@neore/ui/components/avatar";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Popover, PopoverContent, PopoverTrigger } from "@neore/ui/components/responsive-popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Switch } from "@neore/ui/components/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import cn from "@neore/ui/utils/cn";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import { ShareNetworkIcon } from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import React, { lazy, Suspense, useCallback, useState } from "react";
import { toast } from "sonner";

import DeleteConfirmationDialog from "@/components/delete-confirmation-dialog";
import { useChatActions, useChatThread } from "@/features/chat/core/context/chat-context-hooks";
import { getValidThreadId } from "@/features/chat/core/hooks/use-validated-thread";
import { canHaveGuestLink } from "@/features/chat/guest-links/can-have-guest-link";
import GuestLinkPanel from "@/features/chat/guest-links/guest-link-panel";
import useGuestLinkRevoke from "@/features/chat/guest-links/use-guest-link-revoke";
import useGuestNoteSend from "@/features/chat/guest-links/use-guest-note-send";
import { invalidateSharedThreads } from "@/features/chat/shared/use-shared-threads";
import { Private, PrivateField } from "@/features/hiding/components/private";
import { useStandIn } from "@/features/hiding/lib/hiding";
import useWorker from "@/features/sub-agents/hooks/use-worker";
import { useCRPC } from "@/lib/lunora/crpc";

import OrganizationShare from "./organization-share";
import SnapshotShare from "./snapshot-share";

const ThreadHistoryDialog = lazy(() => import("@/features/sharing-history/components/thread-history-dialog"));

interface ThreadShareButtonProperties {
    classes?: {
        button?: string;
        icon?: string;
    };
    threadId?: string;
}

type Permission = "read" | "write" | "admin";
type ExpirationType = "1_day" | "7_days" | "custom";

const ThreadShareButton: React.FC<ThreadShareButtonProperties> = ({ classes, threadId }) => {
    const [inviteEmail, setInviteEmail] = useState("");
    const { i18n, t } = useLingui();
    const standIn = useStandIn();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const [invitePermission, setInvitePermission] = useState<Permission>("read");
    const [expirationType, setExpirationType] = useState<ExpirationType>("7_days");
    const [customHours, setCustomHours] = useState<number>(24);
    const [tab, setTab] = useState("access");
    const [userToRemove, setUserToRemove] = useState<{ name: string; userId: Id<"users"> } | null>(null);
    // The chat whose history is open, so a switch of chats closes it rather than showing the next one's.
    const [historyFor, setHistoryFor] = useState<string | null>(null);

    const actualThreadId = getValidThreadId(threadId);
    // The guest-link revoke and its confirm live here, beside the menu, so they outlast the menu's popup.
    const { confirmDialog: guestRevokeDialog, revokeLink: revokeGuestLink } = useGuestLinkRevoke(actualThreadId);
    const canShare = !!actualThreadId;

    // Read with the unlock proof: an unlocked chat's owner is granted access, and the reads refresh on unlock or relock.
    const unlockProof = useUnlockProof(actualThreadId);
    const { data: threadAccess } = useQuery(
        crpc.chat.sharing.getThreadAccess.queryOptions(actualThreadId ? { threadId: actualThreadId, unlockProof } : skipToken),
    );
    const { data: threadInvites } = useQuery(
        crpc.chat.sharing.getThreadInvites.queryOptions(actualThreadId ? { threadId: actualThreadId, unlockProof } : skipToken),
    );
    // The answer holds the used and revoked ones too.
    const pendingInvites = threadInvites?.filter((invite) => invite.status === "pending") ?? [];

    const { mutateAsync: createInviteMutation } = useMutation(crpc.chat.sharing.createThreadInvite.mutationOptions());
    const { mutateAsync: revokeInviteMutation } = useMutation(crpc.chat.sharing.revokeThreadInvite.mutationOptions());
    const { mutateAsync: removeAccessMutation } = useMutation(crpc.chat.sharing.removeThreadAccess.mutationOptions());
    const { mutateAsync: toggleVisibilityMutation } = useMutation(crpc.chat.sharing.toggleThreadVisibility.mutationOptions());

    const { thread } = useChatThread();
    // A guest note goes out alone through the ordinary send, with its id; the owner's draft stays in the composer. Held here,
    // beside the menu, so a send still goes through when the menu closes mid-check.
    const { sendMessage } = useChatActions();
    const { sendingId, sendNote, turnRunning } = useGuestNoteSend(
        actualThreadId,
        async (text, guestMessageId) => await sendMessage(text, undefined, { guestMessageId }),
    );
    const { knownNotWorker } = useWorker(actualThreadId);
    // No tab until the thread and its relationship are known (`canHaveGuestLink`). A locked chat's read says nothing of its
    // relationship (`null`), so a locked worker's thread shows the tab; there Create is off and the backend refuses a link.
    const showGuests =
        threadAccess?.isOwner === true && canHaveGuestLink(thread as Parameters<typeof canHaveGuestLink>[0], knownNotWorker) && Boolean(actualThreadId);
    // The Guests tab can go while it is open (the chat is archived, or turns out to be a worker's): fall back to the first tab.
    const shownTab = tab === "guests" && !showGuests ? "access" : tab;

    const handleTabChange = useCallback((value: string) => setTab(value), []);
    const handleInviteEmailChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => setInviteEmail(event.target.value), []);
    const permissionItems = { admin: t`Admin`, read: t`Read only`, write: t`Read & write` };
    const expirationItems = { "1_day": t`1 day`, "7_days": t`7 days`, custom: t`Custom` };

    const handleInvitePermissionChange = useCallback((value: Permission | null) => {
        if (value) {
            setInvitePermission(value);
        }
    }, []);
    const handleExpirationTypeChange = useCallback((value: ExpirationType | null) => {
        if (value) {
            setExpirationType(value);
        }
    }, []);
    const handleCustomHoursChange = useCallback(
        (event: React.ChangeEvent<HTMLInputElement>) => setCustomHours(Math.trunc(Number(event.target.value)) || 1),
        [],
    );

    const handleCreateInvite = useCallback(async () => {
        if (!inviteEmail.trim()) {
            toast.error(t`Please enter an email address`);

            return;
        }

        if (!actualThreadId) {
            return;
        }

        try {
            const result = await createInviteMutation({
                customHours: expirationType === "custom" ? customHours : undefined,
                expirationType,
                invitedEmail: inviteEmail.trim(),
                permission: invitePermission,
                threadId: actualThreadId,
            });
            const inviteLink = `${globalThis.location.origin}/invite/${result.inviteToken}`;

            void invalidateSharedThreads(queryClient);

            try {
                await navigator.clipboard.writeText(inviteLink);
                toast.success(t`Invite link copied to clipboard!`);
            } catch {
                toast.info(
                    <Trans>
                        Could not copy automatically. Invite link: <Private label={t`Invite link`}>{inviteLink}</Private>
                    </Trans>,
                );
            }

            setInviteEmail("");
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t`Failed to create invite`);
        }
    }, [inviteEmail, expirationType, customHours, invitePermission, actualThreadId, createInviteMutation, queryClient, t]);

    const handleRevokeInvite = useCallback(
        async (inviteId: Id<"threadInvites">) => {
            try {
                await revokeInviteMutation({ inviteId });
                void invalidateSharedThreads(queryClient);
                toast.success(t`Invite revoked`);
            } catch {
                toast.error(t`Failed to revoke invite`);
            }
        },
        [queryClient, revokeInviteMutation, t],
    );

    const handleRemoveAccess = useCallback(
        async (userId: Id<"users">) => {
            if (!actualThreadId) {
                return;
            }

            try {
                await removeAccessMutation({ targetUserId: userId, threadId: actualThreadId });
                void invalidateSharedThreads(queryClient);
                toast.success(t`User access removed`);
            } catch {
                toast.error(t`Failed to remove user access`);
            }
        },
        [actualThreadId, queryClient, removeAccessMutation, t],
    );

    const handleToggleVisibility = useCallback(
        (isPublic: boolean) => {
            if (!actualThreadId) {
                return;
            }

            void (async () => {
                try {
                    await toggleVisibilityMutation({ isPublic, threadId: actualThreadId });
                    toast.success(isPublic ? t`Chat made public` : t`Chat made private`);
                } catch {
                    toast.error(t`Failed to update chat visibility`);
                }
            })();
        },
        [actualThreadId, toggleVisibilityMutation, t],
    );

    const copyPublicLink = useCallback(async () => {
        if (!threadAccess?.publicAccessToken) {
            return;
        }

        const publicLink = `${globalThis.location.origin}/thread/${threadAccess.publicAccessToken}`;

        try {
            await navigator.clipboard.writeText(publicLink);
            toast.success(t`Public link copied to clipboard!`);
        } catch {
            toast.info(
                <Trans>
                    Could not copy automatically. Public link: <Private label={t`Public link`}>{publicLink}</Private>
                </Trans>,
            );
        }
    }, [threadAccess, t]);

    if (!canShare) {
        return null;
    }

    if (!threadAccess) {
        return (
            <Button className={cn(classes?.button, "cursor-not-allowed", "group")} disabled size="icon" variant="ghost">
                <ShareNetworkIcon className={cn(classes?.icon, "h-4 w-4 animate-pulse", "transition-opacity duration-200", "group-hover:opacity-50")} />
                <span className="sr-only">{t`Share chat`}</span>
            </Button>
        );
    }

    const formatExpirationTime = (timestamp: number) => formatDateTime(timestamp, i18n.locale);

    const getPermissionLabel = (permission: string): string => {
        switch (permission) {
            case "admin": {
                return t`Admin`;
            }
            case "read": {
                return t`Read only`;
            }
            case "write": {
                return t`Read & write`;
            }
            default: {
                return permission;
            }
        }
    };

    const userToRemoveName = userToRemove?.name;

    const getPermissionColor = (permission: string) => {
        switch (permission) {
            case "admin": {
                return "destructive";
            }
            case "read": {
                return "secondary";
            }
            case "write": {
                return "default";
            }
            default: {
                return "secondary";
            }
        }
    };

    return (
        <Popover>
            <PopoverTrigger
                render={
                    <Button className={cn("text-muted-foreground hover:text-foreground", classes?.button)} size="icon" variant="ghost">
                        <ShareNetworkIcon className={cn(classes?.icon, "h-4 w-4")} />
                        <span className="sr-only">{t`Share chat`}</span>
                    </Button>
                }
            />
            {/* A popover, not a menu: it holds tabs and a form, which a `role="menu"` may not contain. Full width in the phone drawer. */}
            <PopoverContent align="end" aria-label={t`Share chat`} className="w-full p-0 md:w-[420px]">
                <Tabs className="w-full" onValueChange={handleTabChange} value={shownTab}>
                    <TabsList className={cn("grid w-full", showGuests ? "grid-cols-4" : "grid-cols-3")}>
                        <TabsTrigger value="access">{t`Access`}</TabsTrigger>
                        <TabsTrigger value="invites">{t`Invites`}</TabsTrigger>
                        <TabsTrigger value="public">{t`Public`}</TabsTrigger>
                        {showGuests && <TabsTrigger value="guests">{t`Guests`}</TabsTrigger>}
                    </TabsList>
                    <TabsContent className="flex flex-col gap-3 px-4 py-2" value="access">
                        {actualThreadId && <OrganizationShare isOwner={threadAccess.isOwner} key={actualThreadId} threadId={actualThreadId} />}
                        {threadAccess.users.length === 0 ? (
                            <p className="text-muted-foreground text-sm">{t`No additional users have access to this chat.`}</p>
                        ) : (
                            threadAccess.users.map((user) => (
                                <div className="flex items-center justify-between rounded-lg border p-3" key={user.userId}>
                                    <div className="flex items-center gap-3">
                                        <Avatar className="h-8 w-8">
                                            <AvatarImage src="" />
                                            <AvatarFallback name={user.name || standIn(user.email, undefined)}>
                                                {user.name?.[0] || standIn(user.email[0], "")}
                                            </AvatarFallback>
                                        </Avatar>
                                        <div>
                                            <p className="text-sm font-medium">{user.name || <Private label={t`Email address`}>{user.email}</Private>}</p>
                                            <p className="text-muted-foreground text-xs">
                                                <Private label={t`Email address`}>{user.email}</Private>
                                            </p>
                                        </div>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <Badge variant={getPermissionColor(user.permission)}>{getPermissionLabel(user.permission)}</Badge>
                                        {threadAccess.isOwner && (
                                            <div className="flex items-center gap-1">
                                                <Button
                                                    className="text-destructive border-destructive hover:bg-destructive hover:text-destructive-foreground"
                                                    onClick={() => {
                                                        setUserToRemove({
                                                            name: user.name || standIn(user.email, t`Hidden email address`) || t`user`,
                                                            userId: user.userId as Id<"users">,
                                                        });
                                                    }}
                                                    size="sm"
                                                    variant="outline"
                                                >
                                                    {t`Remove`}
                                                </Button>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            ))
                        )}
                        {actualThreadId && (
                            <Button className="self-start px-0" onClick={() => setHistoryFor(actualThreadId)} size="sm" variant="link">
                                {t`Sharing history`}
                            </Button>
                        )}
                    </TabsContent>
                    <TabsContent className="flex flex-col gap-2 px-4 py-2" value="invites">
                        <Field.Root className="space-y-2">
                            <Label htmlFor="email">{t`Email address`}</Label>
                            <PrivateField label={t`Email address`} value={inviteEmail}>
                                <Input id="email" onChange={handleInviteEmailChange} placeholder={t`Enter email address`} type="email" value={inviteEmail} />
                            </PrivateField>
                        </Field.Root>
                        <Field.Root className="space-y-2">
                            <Label htmlFor="permission">{t`Permission level`}</Label>
                            <Select items={permissionItems} onValueChange={handleInvitePermissionChange} value={invitePermission}>
                                <SelectTrigger>
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="read">{t`Read only`}</SelectItem>
                                    <SelectItem value="write">{t`Read & write`}</SelectItem>
                                    <SelectItem value="admin">{t`Admin`}</SelectItem>
                                </SelectContent>
                            </Select>
                        </Field.Root>
                        <Field.Root className="space-y-2">
                            <Label htmlFor="expiration">{t`Expiration`}</Label>
                            <Select items={expirationItems} onValueChange={handleExpirationTypeChange} value={expirationType}>
                                <SelectTrigger>
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="1_day">{t`1 day`}</SelectItem>
                                    <SelectItem value="7_days">{t`7 days`}</SelectItem>
                                    <SelectItem value="custom">{t`Custom`}</SelectItem>
                                </SelectContent>
                            </Select>
                        </Field.Root>
                        {expirationType === "custom" && (
                            <Field.Root className="space-y-2">
                                <Label htmlFor="customHours">{t`Hours`}</Label>
                                <Input id="customHours" min="1" onChange={handleCustomHoursChange} type="number" value={customHours} />
                            </Field.Root>
                        )}
                        <Button className="w-full" onClick={handleCreateInvite}>
                            {t`Create invite`}
                        </Button>
                        {pendingInvites.length > 0 && (
                            <>
                                <hr className="my-2" />
                                <h2>{t`Pending invites`}</h2>
                                {pendingInvites.map((invite) => (
                                    <div className="flex items-center justify-between rounded-lg border p-3" key={invite._id}>
                                        <div className="flex items-center gap-3">
                                            <ShareNetworkIcon aria-hidden="true" className="text-muted-foreground h-4 w-4" />
                                            <div>
                                                <p className="text-sm font-medium">
                                                    <Private label={t`Email address`}>{invite.invitedEmail}</Private>
                                                </p>
                                                <p className="text-muted-foreground flex items-center gap-1 text-xs">
                                                    {t`Expires:`} {formatExpirationTime(invite.expiresAt)}
                                                </p>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <Badge variant={getPermissionColor(invite.permission)}>{getPermissionLabel(invite.permission)}</Badge>
                                            <Button
                                                className="text-destructive hover:text-destructive"
                                                onClick={() => handleRevokeInvite(invite._id as Id<"threadInvites">)}
                                                size="sm"
                                                variant="ghost"
                                            >
                                                {t`Remove`}
                                            </Button>
                                        </div>
                                    </div>
                                ))}
                            </>
                        )}
                    </TabsContent>
                    <TabsContent className="flex flex-col gap-3 px-4 py-2" value="public">
                        <div className="flex items-center justify-between">
                            <div>
                                <p className="font-medium">{t`Public access`}</p>
                                <p className="text-muted-foreground text-sm">{t`Anyone with the link can view this chat`}</p>
                            </div>
                            <Switch
                                aria-label={t`Public access`}
                                checked={threadAccess.isPublic}
                                disabled={!threadAccess.isOwner}
                                onCheckedChange={handleToggleVisibility}
                            />
                        </div>
                        {threadAccess.isPublic && threadAccess.publicAccessToken && (
                            <Field.Root className="space-y-2">
                                <Label>{t`Public link`}</Label>
                                <div className="flex gap-2">
                                    <PrivateField label={t`Public link`} value={`${globalThis.location.origin}/thread/${threadAccess.publicAccessToken}`}>
                                        <Input readOnly value={`${globalThis.location.origin}/thread/${threadAccess.publicAccessToken}`} />
                                    </PrivateField>
                                    <Button onClick={copyPublicLink} variant="outline">
                                        {t`Copy`}
                                    </Button>
                                </div>
                            </Field.Root>
                        )}
                        {actualThreadId && threadAccess.permission === "admin" && <SnapshotShare key={actualThreadId} threadId={actualThreadId} />}
                    </TabsContent>
                    {showGuests && actualThreadId && (
                        <TabsContent className="px-4 py-2" value="guests">
                            <GuestLinkPanel
                                key={actualThreadId}
                                locked={thread?.lockedAt !== undefined && thread?.lockedAt !== null}
                                revokeLink={revokeGuestLink}
                                sendingId={sendingId}
                                sendNote={sendNote}
                                threadId={actualThreadId}
                                turnRunning={turnRunning}
                            />
                        </TabsContent>
                    )}
                </Tabs>
            </PopoverContent>
            <DeleteConfirmationDialog
                description={t`Are you sure you want to remove ${userToRemoveName} from this chat?`}
                itemName={userToRemove?.name}
                onConfirm={async () => {
                    if (!(userToRemove && actualThreadId)) {
                        return;
                    }

                    await handleRemoveAccess(userToRemove.userId);
                    setUserToRemove(null);
                }}
                onOpenChange={(open) => {
                    if (!open) {
                        setUserToRemove(null);
                    }
                }}
                open={!!userToRemove}
                title={t`Remove user`}
            />
            {guestRevokeDialog}
            {historyFor !== null && historyFor === actualThreadId && (
                <Suspense fallback={null}>
                    <ThreadHistoryDialog onOpenChange={(open) => !open && setHistoryFor(null)} open threadId={historyFor} />
                </Suspense>
            )}
        </Popover>
    );
};

export default ThreadShareButton;
