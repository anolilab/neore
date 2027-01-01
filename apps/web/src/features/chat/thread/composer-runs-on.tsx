"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { DraftFrom } from "@neore/backend/not-typed-text";
import { isDeviceOnline, startTargets } from "@neore/client-runtime";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuTrigger,
} from "@neore/ui/components/dropdown-menu";
import { CaretDownIcon, CloudIcon, MonitorIcon, UsersThreeIcon } from "@phosphor-icons/react";
import { onlineManager, useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { use, useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { create } from "zustand";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { composerDraftFrom, isComposerTyped } from "@/features/chat/core/utils/draft-origin";
import { dropFanOut, useFanOutStore } from "@/features/chat/fan-out/fan-out-store";
import { startRefusalText } from "@/features/chat/host/start-refusal";
import { saveWorkerDraft } from "@/features/chat/split/composer-drafts";
import { useCRPC } from "@/lib/lunora/crpc";

import type { AccountIdentity } from "./account-identity";
import { currentAccount, sameAccount } from "./account-identity";
import { COMPOSER_MENU_VALUE } from "./composer-menu";
import { ComposerMenuContext } from "./composer-menu-context";
import { useDraftTaskStore } from "./draft-task-store";

interface StartInput {
    agentKey: string;
    clientId: string;
    deviceId: Id<"devices">;
    folderId: string;
    projectId?: Id<"projects">;
}

/** How often an open menu re-reads the clock its online check uses. */
const CLOCK_REFRESH_MS = 15_000;

/**
 * The account a host start is in flight for, if any. Kept outside the component: each pick mints its own client id, so a row
 * that unmounts and mounts again mid-start (the temporary toggle, a send in flight) must still see the start and not make a second
 * thread. Tied to the account: after a switch the earlier account's start no longer holds it, and its settling cannot release a
 * newer account's lock.
 */
const useHostStartStore = create<{ account: AccountIdentity | undefined }>()(() => {
    return { account: undefined };
});

/** The new-chat draft's text when the computer was picked, whether the person typed all of it, and where it came from if not (`core/utils/draft-origin.ts`). */
interface CopiedDraft {
    draftFrom?: DraftFrom;
    isTyped: boolean;
    text: string;
}

/**
 * Opens the new host chat with a COPY of the new-chat draft's text in its composer. `copied` was captured when the computer was
 * picked, before any await, so it is that text and nothing typed since; it is handed over by the new thread's id before the chat
 * opens, and a failed open takes it back. The new-chat composer is never touched (its text, attachments and references stay): a
 * copy cannot erase a draft, mix up chats, lose what was added during the start, or lose text on a reload, which the stored draft
 * of the new chat still covers.
 */
const openHostChat = async (threadId: string, navigate: ReturnType<typeof useNavigate>, copied: CopiedDraft | undefined): Promise<void> => {
    if (copied !== undefined) {
        saveWorkerDraft(threadId, copied.text, copied.isTyped, copied.draftFrom);
    }

    try {
        await navigate({ params: { threadId }, to: "/chat/$threadId" });
    } catch (error) {
        saveWorkerDraft(threadId, "");

        throw error;
    }
};

/**
 * Starts the host chat and opens it. A plain async function, not `mutate`'s callbacks: those are skipped once the row has unmounted
 * (a mode switch or the temporary toggle while the start is in flight), and the chat is started all the same.
 */
const startHost = async (
    mutateAsync: (input: StartInput) => Promise<{ started: boolean; threadId?: string }>,
    input: StartInput,
    navigate: ReturnType<typeof useNavigate>,
    refusal: string,
    copied: CopiedDraft | undefined,
    describeError: (error: unknown) => string,
): Promise<void> => {
    // The account that started it, captured now: after a switch, or any change of the signed-in user, the start finishes on the server,
    // but its outcome is no business of the account now signed in, so it opens nothing and says nothing. The lock belongs to that
    // account: another account is not held by it, and releasing clears only the lock this start took.
    const account = currentAccount();

    if (sameAccount(useHostStartStore.getState().account, account)) {
        return;
    }

    useHostStartStore.setState({ account });
    const stillSame = () => sameAccount(account, currentAccount());

    try {
        const result = await mutateAsync(input);

        if (!stillSame()) {
            return;
        }

        if (result.threadId === undefined) {
            // Answered without a chat (a start that was not made): the person is told, not left with a menu that did nothing.
            toast.error(refusal);
        } else {
            await openHostChat(result.threadId, navigate, copied);
        }
    } catch (error) {
        if (stillSame()) {
            toast.error(describeError(error));
        }
    } finally {
        // Only this account's own lock: a newer account's start holds its own.
        if (useHostStartStore.getState().account === account) {
            useHostStartStore.setState({ account: undefined });
        }
    }
};

/**
 * Where the new chat runs: Cloud (checked, the default) or an agent on a paired computer. Picking an agent starts a host chat
 * there through `startHostSession` and opens it, with a copy of the new-chat draft's text in the host chat's composer (see `openHostChat`; the new-chat draft stays). Only online computers that offer an
 * approved agent are listed, and one limited to some projects offers those projects instead. "Several agents…" opens the choice of more than one, for the next send.
 */
const ComposerRunsOn: FC<{ disabled?: boolean; projectId: string | undefined }> = ({ disabled = false, projectId }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const navigate = useNavigate();
    const menu = use(ComposerMenuContext);
    // The clock the online check reads: it moves while the menu is open, so a heartbeat that lapses disables its computer.
    const [clock, setClock] = useState(0);
    // Counts the openings: each one reads the list under a key of its own, so a read an earlier opening started can never be taken for
    // this one's, and the menu offers only what THIS opening asked for.
    const [opening, setOpening] = useState(0);
    // This mounted composer: two panes opening for the first time are both "opening 1", and must not share one read.
    const composer = useId();
    // The menu is open for the account epoch it was opened in: an account switch closes it, and its devices are read again.
    const epoch = useDraftTaskStore((state) => state.epoch);
    // Any change of the signed-in user is a new account, whether or not it went through the switch action (a sign-out and sign-in in
    // another tab, an expired session and a new sign-in): the epoch counts the switches, the user id catches the rest.
    const userId = useAuthSession().data?.user?.id ?? "";
    const accountEpoch = `${epoch}:${userId}`;
    const [openEpoch, setOpenEpoch] = useState<string | undefined>(undefined);
    const open = openEpoch === accountEpoch;
    const listDevices = crpc.devices.functions.listDevices.queryOptions({}, { live: false });
    // "Online" is read off the heartbeat time, so each opening reads the list itself: the key carries the opening and the account epoch
    // (another account never renders the list of the one before it), and nothing is kept once the menu closes. While open the list is
    // read again every CLOCK_REFRESH_MS, so the heartbeats move with the clock.
    const {
        data: devices,
        isError,
        isFetching,
    } = useQuery({
        ...listDevices,
        enabled: open,
        gcTime: 0,
        queryKey: [...listDevices.queryKey, { accountEpoch, composer, opening }],
        refetchInterval: open ? CLOCK_REFRESH_MS : false,
        staleTime: 0,
    });

    useEffect(() => {
        const timer = open ? setInterval(() => setClock(Date.now()), CLOCK_REFRESH_MS) : undefined;

        return () => clearInterval(timer);
    }, [open]);
    // Online only, and never held: a mutation that pauses (the connection drops after the click, or the shard is not yet connected)
    // would run on the reconnect, perhaps after an account switch, and spend the new account's start slots.
    const start = useMutation(crpc.acp.remote.startHostSession.mutationOptions({ networkMode: "always", retry: 0 }, { onlineOnly: true }));
    // What a refused start says: the worktree refusal in the person's words, any other as the backend worded it.
    const describeError = (error: unknown): string => startRefusalText(error, i18n);
    const lock = useHostStartStore((state) => state.account);
    const starting = lock !== undefined && lock.epoch === epoch && lock.userId === userId;
    // Several agents chosen for the next message (`fan-out/`), by this account.
    const isSeveral = useFanOutStore((state) => sameAccount(state.pick?.account, { epoch, userId }));
    // While they start, what the message goes to is settled.
    const isStartingSeveral = useFanOutStore((state) => state.active !== undefined);
    const place = isSeveral ? t`Several agents` : t`Cloud`;

    // Only a list THIS opening read is offered (its key is its own): until it arrives, or while a failed read is tried again, the menu
    // is loading and offers nothing to start. Cloud stays. A background poll of a list already read does not blank the menu.
    const loading = isError ? isFetching : devices === undefined;
    const fresh = devices !== undefined && !isError && !loading;
    const showError = isError && !loading;
    // The person's own browser is paired like a computer and runs no agent.
    const online = fresh ? devices.filter((device) => device.transport !== "extension" && isDeviceOnline(device.lastSeenAt, clock)) : [];
    const computers = online.filter((device) => (device.acpOffers?.length ?? 0) > 0);
    // An online computer without an approved coding agent needs an approval in the desktop app, not another pairing.
    const noneOnline =
        online.length > 0
            ? t`No coding agent is approved on your online computers. Approve one in the Neore desktop app.`
            : t`No paired computer is online. Pair one in Settings, Devices.`;

    // The menu's role admits only items, so the live region sits beside it, mounted for as long as the chip is: a message changing
    // while the menu is open is heard, and the visible text in the menu stays.
    let status = "";

    if (open && loading) {
        status = t`Looking for your computers…`;
    } else if (open && showError) {
        status = t`Could not load your computers.`;
    } else if (open && fresh && computers.length === 0) {
        status = noneOnline;
    }

    return (
        <>
            <DropdownMenu
                onOpenChange={(next) => {
                    setClock(Date.now());
                    setOpenEpoch(next ? accountEpoch : undefined);

                    if (next) {
                        setOpening((count) => count + 1);
                    }
                }}
                open={open}
            >
                <DropdownMenuTrigger
                    render={
                        <button
                            aria-label={t`Where it runs: ${place}`}
                            className={COMPOSER_MENU_VALUE}
                            disabled={disabled || starting || isStartingSeveral}
                            type="button"
                        >
                            {isSeveral ? (
                                <UsersThreeIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                            ) : (
                                <CloudIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                            )}
                            {place}
                            <CaretDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                        </button>
                    }
                />
                <DropdownMenuContent align="start" className="w-72" side="top">
                    <DropdownMenuGroup>
                        <DropdownMenuLabel>{t`Where it runs`}</DropdownMenuLabel>
                        <DropdownMenuCheckboxItem checked={!isSeveral} onCheckedChange={dropFanOut}>
                            <CloudIcon aria-hidden="true" />
                            {t`Cloud`}
                        </DropdownMenuCheckboxItem>
                    </DropdownMenuGroup>
                    {computers.length > 0 && (
                        <DropdownMenuItem
                            onClick={() => {
                                // The dialog stands above the message box, not in this menu, which closes for it.
                                useFanOutStore.setState({ isPicking: true });
                                menu?.close();
                            }}
                        >
                            <UsersThreeIcon aria-hidden="true" />
                            {t`Several agents…`}
                        </DropdownMenuItem>
                    )}
                    {loading && <p className="text-muted-foreground px-2 py-1.5 text-xs">{t`Looking for your computers…`}</p>}
                    {showError && <p className="text-muted-foreground px-2 py-1.5 text-xs">{t`Could not load your computers.`}</p>}
                    {fresh && computers.length === 0 && <p className="text-muted-foreground px-2 py-1.5 text-xs">{noneOnline}</p>}
                    {computers.map((device) => {
                        // A computer limited to some projects starts agents only in one of them: with the chosen project among them it
                        // starts there, otherwise each of its projects is offered, and the pick files the chat in it. The server checks again.
                        const targets = startTargets(device, projectId);

                        return (
                            <DropdownMenuGroup key={device._id}>
                                <DropdownMenuLabel className="flex items-center gap-1.5">
                                    <MonitorIcon aria-hidden="true" className="size-3" />
                                    {device.name}
                                </DropdownMenuLabel>
                                {(device.acpOffers ?? []).flatMap((offer) =>
                                    targets.map((target) => (
                                        <DropdownMenuItem
                                            aria-describedby={device.updateRequired === true ? `${composer}-update-${device._id}` : undefined}
                                            disabled={device.updateRequired === true || starting}
                                            key={`${offer.agentKey}:${offer.folderId}:${target.id ?? ""}`}
                                            onClick={() => {
                                                // Online only: the client holds a mutation made offline and sends it on reconnect, possibly after the account
                                                // switched, which would spend the new account's start slots. Nothing is queued.
                                                if (!onlineManager.isOnline()) {
                                                    toast.error(t`You are offline. Reconnect and try again.`);

                                                    return;
                                                }

                                                // The menu's clock moves every few seconds: the heartbeat is checked again at the click.
                                                if (!isDeviceOnline(device.lastSeenAt, Date.now())) {
                                                    toast.error(t`The agent could not be started on that computer.`);

                                                    return;
                                                }

                                                // Captured now, before any await: what the copy is made of, whatever is typed later.
                                                const { composerText } = useChatUIStore.getState();

                                                void startHost(
                                                    start.mutateAsync,
                                                    {
                                                        agentKey: offer.agentKey,
                                                        clientId: crypto.randomUUID(),
                                                        deviceId: device._id as Id<"devices">,
                                                        folderId: offer.folderId,
                                                        ...(target.id !== undefined && { projectId: target.id as Id<"projects"> }),
                                                    },
                                                    navigate,
                                                    t`The agent could not be started on that computer.`,
                                                    composerText.trim() === ""
                                                        ? undefined
                                                        : { draftFrom: composerDraftFrom(), isTyped: isComposerTyped(), text: composerText },
                                                    describeError,
                                                );
                                            }}
                                        >
                                            <span className="truncate">
                                                {target.title === undefined
                                                    ? t`Start ${offer.agentLabel} in ${offer.folderLabel}`
                                                    : t`Start ${offer.agentLabel} in ${offer.folderLabel} for ${target.title}`}
                                            </span>
                                        </DropdownMenuItem>
                                    )),
                                )}
                                {/* A computer with nothing to start: the reason is an inert, aria-disabled item (the menu item has no focusable-when-disabled mode), so arrow keys reach it and it is read out. */}
                                {targets.length === 0 && (
                                    <DropdownMenuItem aria-disabled="true" className="opacity-50" closeOnClick={false}>
                                        <span className="text-muted-foreground whitespace-normal">{t`This computer is limited to projects that are not available to you.`}</span>
                                    </DropdownMenuItem>
                                )}
                                {/* The disabled agent items are skipped by arrow keys: the reason is an inert, aria-disabled item they name as their
                                    description, so keyboard users reach it and hear it. */}
                                {device.updateRequired === true && (
                                    <DropdownMenuItem aria-disabled="true" className="opacity-50" closeOnClick={false} id={`${composer}-update-${device._id}`}>
                                        <span className="text-muted-foreground whitespace-normal">{t`Update the desktop app on this computer first.`}</span>
                                    </DropdownMenuItem>
                                )}
                            </DropdownMenuGroup>
                        );
                    })}
                </DropdownMenuContent>
            </DropdownMenu>
            <span aria-live="polite" className="sr-only" role="status">
                {status}
            </span>
        </>
    );
};

export default ComposerRunsOn;
