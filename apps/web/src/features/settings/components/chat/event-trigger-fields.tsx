"use client";

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import {
    EVENT_DEFAULT_COOLDOWN_MINUTES,
    EVENT_DEFAULT_INTERVAL_MINUTES,
    EVENT_MAX_CONNECTOR_PERIOD_MINUTES,
    EVENT_MAX_MAIL_THREAD_READS,
    EVENT_MIN_INTERVAL_MINUTES,
    MAX_ACTIVE_EVENT_WATCHERS,
} from "@neore/backend/triggers/event-limits";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import { ChatCircleIcon, ClockIcon, EnvelopeIcon, FileTextIcon } from "@phosphor-icons/react";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useId, useState } from "react";

import { connectorDisplayStatus } from "@/features/settings/connectors/connector-status";
import { useCRPC } from "@/lib/lunora/crpc";

import ThreadSelect from "./thread-select";

/** What an event trigger watches, as the server stores it (`vEventSource`). */
export type EventSource =
    | { contains?: string; cooldownMinutes?: number; intervalMinutes?: number; kind: "page"; selector?: string; url: string }
    | { at: number; kind: "time" }
    | { cooldownMinutes?: number; intervalMinutes?: number; kind: "thread"; threadId: string }
    | { connectionId: string; cooldownMinutes?: number; filter?: string; intervalMinutes?: number; kind: "connector"; provider: "gmail" };

export type EventSourceKind = EventSource["kind"];

/** The form's text fields; numbers stay text until they are sent. */
export interface EventFormState {
    /** `datetime-local` value, in the browser's zone. */
    at: string;
    /** The person's own connected account (`userConnectors` id) a mail trigger watches. */
    connectionId: string;
    contains: string;
    cooldownMinutes: string;
    /** Extra Gmail search terms, such as `from:client@example.com`. */
    filter: string;
    intervalMinutes: string;
    kind: EventSourceKind;
    selector: string;
    threadId: string;
    url: string;
}

export const EMPTY_EVENT: EventFormState = {
    at: "",
    connectionId: "",
    contains: "",
    cooldownMinutes: String(EVENT_DEFAULT_COOLDOWN_MINUTES),
    filter: "",
    intervalMinutes: String(EVENT_DEFAULT_INTERVAL_MINUTES),
    kind: "page",
    selector: "",
    threadId: "",
    url: "",
};

const EVENT_KIND_LABELS: Record<EventSourceKind, MessageDescriptor> = {
    connector: msg`New mail arrives`,
    page: msg`A page changes`,
    thread: msg`A chat gets a reply`,
    time: msg`A moment arrives`,
};

const KINDS: ReadonlyArray<EventSourceKind> = ["page", "time", "thread", "connector"];

const toLocalInput = (millis: number): string => {
    const date = new Date(millis - new Date(millis).getTimezoneOffset() * 60_000);

    return date.toISOString().slice(0, 16);
};

const wholeMinutes = (text: string): number | undefined => {
    const value = Number(text);

    return text.trim() !== "" && Number.isSafeInteger(value) ? value : undefined;
};

/** The form for a stored source; a trigger with none starts empty. */
export const eventFormFromSource = (source: EventSource | null): EventFormState => {
    if (!source) {
        return EMPTY_EVENT;
    }

    if (source.kind === "time") {
        return { ...EMPTY_EVENT, at: toLocalInput(source.at), kind: "time" };
    }

    const shared = {
        ...EMPTY_EVENT,
        cooldownMinutes: String(source.cooldownMinutes ?? EVENT_DEFAULT_COOLDOWN_MINUTES),
        intervalMinutes: String(source.intervalMinutes ?? EVENT_DEFAULT_INTERVAL_MINUTES),
        kind: source.kind,
    };

    if (source.kind === "connector") {
        return { ...shared, connectionId: source.connectionId, filter: source.filter ?? "" };
    }

    return source.kind === "page"
        ? { ...shared, contains: source.contains ?? "", selector: source.selector ?? "", url: source.url }
        : { ...shared, threadId: source.threadId };
};

const pageSourceFromForm = (event: EventFormState): EventSource | undefined => {
    const interval = wholeMinutes(event.intervalMinutes);
    const cooldown = wholeMinutes(event.cooldownMinutes);

    return event.url.trim() === ""
        ? undefined
        : {
              ...(event.contains.trim() !== "" && { contains: event.contains.trim() }),
              ...(cooldown !== undefined && { cooldownMinutes: cooldown }),
              ...(interval !== undefined && { intervalMinutes: interval }),
              kind: "page",
              ...(event.selector.trim() !== "" && { selector: event.selector.trim() }),
              url: event.url.trim(),
          };
};

const threadSourceFromForm = (event: EventFormState): EventSource | undefined => {
    const interval = wholeMinutes(event.intervalMinutes);
    const cooldown = wholeMinutes(event.cooldownMinutes);

    return event.threadId === ""
        ? undefined
        : {
              ...(cooldown !== undefined && { cooldownMinutes: cooldown }),
              ...(interval !== undefined && { intervalMinutes: interval }),
              kind: "thread",
              threadId: event.threadId,
          };
};

const connectorSourceFromForm = (event: EventFormState): EventSource | undefined => {
    const interval = wholeMinutes(event.intervalMinutes);
    const cooldown = wholeMinutes(event.cooldownMinutes);

    // A period that was typed but is not a whole number (`60.5`) must not be dropped for the server's default, and the server refuses one above the cap.
    const typedButNotWhole = (text: string, minutes: number | undefined) => text.trim() !== "" && minutes === undefined;
    const unusable =
        typedButNotWhole(event.intervalMinutes, interval) ||
        typedButNotWhole(event.cooldownMinutes, cooldown) ||
        Math.max(interval ?? 0, cooldown ?? 0) > EVENT_MAX_CONNECTOR_PERIOD_MINUTES;

    return event.connectionId === "" || unusable
        ? undefined
        : {
              connectionId: event.connectionId,
              ...(cooldown !== undefined && { cooldownMinutes: cooldown }),
              ...(event.filter.trim() !== "" && { filter: event.filter.trim() }),
              ...(interval !== undefined && { intervalMinutes: interval }),
              kind: "connector",
              provider: "gmail",
          };
};

/** The source to send, or `undefined` while the form is not a complete one. The server checks the rest. */
export const eventSourceFromForm = (event: EventFormState): EventSource | undefined => {
    if (event.kind === "page") {
        return pageSourceFromForm(event);
    }

    if (event.kind === "thread") {
        return threadSourceFromForm(event);
    }

    if (event.kind === "connector") {
        return connectorSourceFromForm(event);
    }

    const at = event.at === "" ? NaN : new Date(event.at).getTime();

    return Number.isNaN(at) ? undefined : { at, kind: "time" };
};

/** Whether the form is missing what its source needs. */
export const eventIsIncomplete = (event: EventFormState): boolean => eventSourceFromForm(event) === undefined;

interface GmailCatalogEntry {
    configured: boolean;
    connection: {
        accountLabel?: string | null;
        hasRefreshToken?: boolean;
        id: string;
        status: "connected" | "disconnected" | "error" | "expired";
        tokenExpiresAt?: number;
    } | null;
}

/** The accounts a mail trigger can be pointed at: connected, and not lapsed with no way to renew (the same reading the connectors page shows). */
export const gmailAccounts = (entry: GmailCatalogEntry | undefined, now: number): { id: string; label: string }[] =>
    entry?.connection && connectorDisplayStatus(entry, now) === "connected" ? [{ id: entry.connection.id, label: entry.connection.accountLabel ?? "" }] : [];

/** One line saying what a stored source watches, for the trigger list. */
export const useDescribeEventSource = (): ((source: EventSource) => string) => {
    const { i18n, t } = useLingui();

    return (source) => {
        if (source.kind === "page") {
            return t`Page: ${source.url}`;
        }

        if (source.kind === "thread") {
            return t`Replies in a chat`;
        }

        if (source.kind === "connector") {
            return t`New Gmail mail`;
        }

        return t`At ${formatDateTime(source.at, i18n.locale)}`;
    };
};

interface EventTriggerFieldsProps {
    /** A saved trigger can change what it watches, not the kind of trigger it is. */
    event: EventFormState;
    onChange: (event: EventFormState) => void;
}

const EventTriggerFields: FC<EventTriggerFieldsProps> = ({ event, onChange }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const ids = {
        account: useId(),
        at: useId(),
        contains: useId(),
        cooldown: useId(),
        filter: useId(),
        interval: useId(),
        selector: useId(),
        thread: useId(),
        url: useId(),
    };
    const [openedAt] = useState(() => Date.now());
    // Only the person's own signed-in Gmail accounts, fetched when the mail source is chosen.
    const {
        data: catalog,
        isError: catalogFailed,
        refetch: refetchCatalog,
    } = useQuery(crpc.connectors.user_connectors.listConnectorCatalog.queryOptions(event.kind === "connector" ? {} : skipToken, { live: false }));
    const gmail = catalog?.find((entry) => entry.slug === "gmail");
    const accounts = gmailAccounts(gmail, openedAt).map((account) => {
        return { label: account.label || t`Gmail`, value: account.id };
    });
    // A saved account that is not among the connected ones stays visible, so the form says what the trigger watches. Once the list has
    // loaded it is called what it is: the account was disconnected, or its sign-in lapsed.
    const savedAccountMissing = event.connectionId !== "" && accounts.every((account) => account.value !== event.connectionId);
    const savedAccountGone = savedAccountMissing && catalog !== undefined;
    const accountItems = savedAccountMissing
        ? [{ label: savedAccountGone ? t`Disconnected account` : t`Selected account`, value: event.connectionId }, ...accounts]
        : accounts;
    const catalogUnread = catalogFailed && catalog === undefined;
    let accountPlaceholder = t`Pick an account`;

    if (catalogUnread) {
        accountPlaceholder = t`Could not load your accounts`;
    } else if (catalog === undefined) {
        // Not answered yet: neither "none" nor an error.
        accountPlaceholder = t`Loading accounts…`;
    } else if (accounts.length === 0) {
        accountPlaceholder = t`Connect Gmail in Connectors first`;
    }

    const set = (patch: Partial<EventFormState>) => onChange({ ...event, ...patch });
    const [minTime] = useState(() => toLocalInput(openedAt + 60_000));

    return (
        <div className="space-y-3">
            <div aria-label={t`What to watch`} className="flex flex-wrap gap-2" role="group">
                {KINDS.map((kind) => (
                    <button
                        aria-pressed={event.kind === kind}
                        className={`flex items-center gap-1.5 rounded-lg border px-3 py-2 text-sm transition-colors ${
                            event.kind === kind
                                ? "border-primary bg-primary/5 text-primary-text"
                                : "border-border text-muted-foreground hover:border-primary/50"
                        }`}
                        key={kind}
                        onClick={() => set({ kind })}
                        type="button"
                    >
                        {kind === "page" && <FileTextIcon aria-hidden="true" className="size-4" />}
                        {kind === "time" && <ClockIcon aria-hidden="true" className="size-4" />}
                        {kind === "thread" && <ChatCircleIcon aria-hidden="true" className="size-4" />}
                        {kind === "connector" && <EnvelopeIcon aria-hidden="true" className="size-4" />}
                        {i18n._(EVENT_KIND_LABELS[kind])}
                    </button>
                ))}
            </div>

            <p className="text-muted-foreground text-xs">
                {t`The condition is checked without asking a model; the agent runs only when it comes true. You can keep ${MAX_ACTIVE_EVENT_WATCHERS} event triggers, and routines and tasks that check first, switched on at a time.`}
            </p>

            {event.kind === "page" && (
                <>
                    <div className="space-y-1.5">
                        <Label htmlFor={ids.url}>{t`Page address`}</Label>
                        <Input
                            id={ids.url}
                            inputMode="url"
                            maxLength={2048}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => set({ url: e.target.value })}
                            placeholder="https://example.com/pricing"
                            type="url"
                            value={event.url}
                        />
                        <p className="text-muted-foreground text-xs">{t`A public http or https address. The first check only records how the page looks. Only the first 1 MiB of a page is read.`}</p>
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor={ids.selector}>{t`Watch only this part (optional)`}</Label>
                        <Input
                            id={ids.selector}
                            maxLength={200}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => set({ selector: e.target.value })}
                            placeholder="#price"
                            value={event.selector}
                        />
                        <p className="text-muted-foreground text-xs">{t`A tag, #id, .class, tag.class or tag#id. Leave it empty to watch the whole page.`}</p>
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor={ids.contains}>{t`Only when it contains (optional)`}</Label>
                        <Input
                            id={ids.contains}
                            maxLength={500}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => set({ contains: e.target.value })}
                            placeholder={t`In stock`}
                            value={event.contains}
                        />
                        <p className="text-muted-foreground text-xs">{t`With this, it fires when the text starts to contain the phrase, not on every change.`}</p>
                    </div>
                </>
            )}

            {event.kind === "time" && (
                <div className="space-y-1.5">
                    <Label htmlFor={ids.at}>{t`When`}</Label>
                    <Input
                        id={ids.at}
                        min={minTime}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => set({ at: e.target.value })}
                        type="datetime-local"
                        value={event.at}
                    />
                    <p className="text-muted-foreground text-xs">{t`Runs once, then switches itself off. For a repeating time, use a schedule.`}</p>
                </div>
            )}

            {event.kind === "thread" && (
                <div className="space-y-1.5">
                    <Label htmlFor={ids.thread}>{t`Chat`}</Label>
                    <ThreadSelect id={ids.thread} onChange={(threadId) => set({ threadId })} value={event.threadId} />
                    <p className="text-muted-foreground text-xs">{t`Fires when a message lands in it from a sub-agent, a model or another person. Your own messages do not count.`}</p>
                </div>
            )}

            {event.kind === "connector" && (
                <>
                    <div className="space-y-1.5">
                        <Label htmlFor={ids.account}>{t`Gmail account`}</Label>
                        <Select items={accountItems} onValueChange={(value) => set({ connectionId: value ?? "" })} value={event.connectionId}>
                            <SelectTrigger id={ids.account}>
                                <SelectValue placeholder={accountPlaceholder} />
                            </SelectTrigger>
                            <SelectContent>
                                {accountItems.map((account) => (
                                    <SelectItem key={account.value} value={account.value}>
                                        {account.label}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        {savedAccountGone ? (
                            <p
                                className="text-destructive text-xs"
                                role="alert"
                            >{t`This account is not connected any more. Reconnect it in Connectors, or pick another account, before changing what this trigger watches.`}</p>
                        ) : null}
                        {catalogUnread ? (
                            <div className="flex flex-wrap items-center gap-2" role="alert">
                                <p className="text-destructive text-xs">{t`Your connected accounts could not be loaded.`}</p>
                                <Button onClick={() => refetchCatalog()} size="sm" variant="outline">
                                    {t`Retry`}
                                </Button>
                            </div>
                        ) : null}
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor={ids.filter}>{t`Only mail matching (optional)`}</Label>
                        <Input
                            id={ids.filter}
                            maxLength={200}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => set({ filter: e.target.value })}
                            placeholder="from:client@example.com"
                            value={event.filter}
                        />
                        <p className="text-muted-foreground text-xs">{t`Only from: and subject:, joined with OR and parentheses; as in Gmail, an OR binds tighter than the space around it, and the terms are saved with every group in parentheses. The first check only records what is in your inbox now; mail from the last two days is looked at. A search that matches more than 200 messages in that time, or has more than ${EVENT_MAX_MAIL_THREAD_READS} threads of over five messages to read, stops the trigger: narrow it with a sender or a subject.`}</p>
                    </div>
                    <p className="text-muted-foreground text-xs">{t`Each run is shown the sender, subject and a short excerpt of each new message, never the whole message. The excerpt may contain private mail. It is kept in the run log for 28 days, and in the run's chat until you delete that chat. Before the run it is also held while the run is queued, usually for moments; if the queue's answer is lost, that copy stays until a later check of this trigger, or switching it off or its being paused, clears it, even when the run was delivered. A run that cannot be delivered can keep a copy that the 28-day clean-up does not remove.`}</p>
                </>
            )}

            {event.kind !== "time" && (
                <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                        <Label htmlFor={ids.interval}>{t`Check every (minutes)`}</Label>
                        <Input
                            id={ids.interval}
                            inputMode="numeric"
                            max={event.kind === "connector" ? EVENT_MAX_CONNECTOR_PERIOD_MINUTES : undefined}
                            min={EVENT_MIN_INTERVAL_MINUTES}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => set({ intervalMinutes: e.target.value })}
                            type="number"
                            value={event.intervalMinutes}
                        />
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor={ids.cooldown}>{t`Wait after it fires (minutes)`}</Label>
                        <Input
                            id={ids.cooldown}
                            inputMode="numeric"
                            max={event.kind === "connector" ? EVENT_MAX_CONNECTOR_PERIOD_MINUTES : undefined}
                            min={0}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => set({ cooldownMinutes: e.target.value })}
                            type="number"
                            value={event.cooldownMinutes}
                        />
                    </div>
                    <p className="text-muted-foreground col-span-2 text-xs">{t`At least ${EVENT_MIN_INTERVAL_MINUTES} minutes between checks.`}</p>
                    {event.kind === "connector" && (
                        <p className="text-muted-foreground col-span-2 text-xs">{t`For mail, both are at most ${EVENT_MAX_CONNECTOR_PERIOD_MINUTES} minutes, so no message ages out of the two days that are searched before it is seen.`}</p>
                    )}
                    {event.kind === "thread" && (
                        <p className="text-muted-foreground col-span-2 text-xs">{t`A model's answer to your own message counts as a reply. In a chat you are taking part in, the wait after it fires is what keeps this to one run per wait.`}</p>
                    )}
                </div>
            )}
        </div>
    );
};

export default EventTriggerFields;
