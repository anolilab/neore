"use client";

/**
 * A secret an agent asks for, as a card: what it is, why, and where the value will go. The owner types the value into a password field (one per secret the
 * request lists, each with a show/hide toggle) and saves it, or declines. A format the request declares is checked here before anything is sent; the server checks
 * it again. The values are cleared from this component the moment they are sent, are never shown again, and are kept out of analytics capture.
 *
 * Drawn for the assistant of a cloud chat (`request-secret-prompt.tsx`) and for a coding agent on a computer (`host/host-secret-request.tsx`).
 */

import { useLingui } from "@lingui/react/macro";
import type { SecretFormat } from "@neore/backend/request-secret-limits";
import {
    asTypedSecret,
    SECRET_HEADER_VALUE_MAX as HEADER_VALUE_MAX,
    SECRET_PROVIDER_KEY_MAX as PROVIDER_KEY_MAX,
    secretFormatProblem,
    secretProviderName,
} from "@neore/backend/request-secret-limits";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { EyeIcon, EyeSlashIcon, KeyIcon, XIcon } from "@phosphor-icons/react";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC, FormEvent } from "react";
import { useId, useRef, useState } from "react";

import { RequestCard } from "@/features/chat/requests/request-card";
import { RequestButton } from "@/features/chat/requests/request-control";
import { useCRPC } from "@/lib/lunora/crpc";

type SecretUse = { header: string; kind: "mcp_header"; server: string } | { kind: "provider_key"; provider: string };

type Server = { address: string; kind: "found"; url: string } | { kind: "ambiguous" } | { kind: "failed" } | { kind: "loading" } | { kind: "missing" };

interface RequestedField {
    format?: SecretFormat;
    label?: string;
    name?: string;
    use?: SecretUse;
}

export interface RequestSecretInput {
    fields?: RequestedField[];
    format?: SecretFormat;
    label?: string;
    purpose?: string;
    use?: SecretUse;
}

/** The secrets the call asks for: its `fields`, or the one destination of a plain request. */
const requestedFields = (input: RequestSecretInput): RequestedField[] =>
    Array.isArray(input.fields) ? input.fields : [{ format: input.format, label: input.label, use: input.use }];

/** What was sent and not refused yet. */
type Submitted = "decline" | "save";

/** One for each field, in the request's order. `expectedUrl`: the address of the server as the card showed it; empty for a key. */
export type SecretAnswers = { expectedUrl: string; value: string }[];

interface SecretRequestCardProps {
    input: RequestSecretInput;
    /** The answer is on its way. */
    isBusy: boolean;
    /** The request waits for an answer. */
    isOpen: boolean;
    /** Only the chat's owner can answer: the value is stored for them. */
    isOwner: boolean;
    /** Sends the values, or `null` to decline. It must keep no copy of them, and rejects with the server's error when nothing was saved. */
    onAnswer: (answers: SecretAnswers | null) => Promise<unknown>;
    /** Where the request stands, said on the card. `closed`: the server took it back. */
    statusOf: (state: { closed: boolean; submitted: Submitted | null }) => string;
}

/** Where the header will be sent, without a query or fragment (a saved URL can carry a token there). */
const addressOf = (url: string): string => {
    try {
        const { host, pathname, protocol } = new URL(url);

        return `${protocol}//${host}${pathname}`;
    } catch {
        return url;
    }
};

/** Which of the user's saved MCP servers the card names. The answer binds the value to that server's address, so the card shows where that is. */
const resolveServer = (servers: ReadonlyArray<{ name: string; url: string }> | undefined, name: string, failed: boolean): Server => {
    // A failed refresh counts even when an earlier read left servers in the cache: that copy may be the stale address.
    if (failed) {
        return { kind: "failed" };
    }

    if (!servers) {
        return { kind: "loading" };
    }

    const matches = servers.filter((server) => server.name === name);

    if (matches.length > 1) {
        return { kind: "ambiguous" };
    }

    return matches[0] ? { address: addressOf(matches[0].url), kind: "found", url: matches[0].url } : { kind: "missing" };
};

const SecretRequestCard: FC<SecretRequestCardProps> = ({ input, isBusy, isOpen, isOwner, onAnswer, statusOf }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const headingId = useId();
    const fieldId = useId();
    const saveErrorId = useId();
    const loadErrorId = useId();
    const [drafts, setDrafts] = useState<string[]>([]);
    // Which fields are shown as plain text; hidden again once the answer is sent.
    const [revealed, setRevealed] = useState<ReadonlySet<number>>(() => new Set());
    // Fields the person has left: a format problem is shown only then, so typing a value is not announced one keystroke at a time.
    const [touched, setTouched] = useState<ReadonlySet<number>>(() => new Set());
    // Shown in the card, tied to the field: the typed value is cleared on send, so the person must know to type it again.
    const [saveError, setSaveError] = useState<string | null>(null);
    const [submitted, setSubmitted] = useState<Submitted | null>(null);
    // The server closed this request when the conversation moved on: nothing is waiting for an answer.
    const [closed, setClosed] = useState(false);
    // Focus lands here after a send: the form (and the focused control) goes away.
    const groupRef = useRef<HTMLDivElement>(null);
    const label = input.label ?? "";
    const fields = requestedFields(input);
    const several = Array.isArray(input.fields);
    const isWaiting = isOpen && submitted === null && !closed;
    const usesServer = fields.some((field) => field.use?.kind === "mcp_header");
    // Only the owner's servers are the destination, and only the owner's card needs them: for anyone else (a
    // collaborator, a public view) the query never runs. For the owner it is the one the composer and Settings read.
    const {
        data: preferences,
        isError: preferencesFailed,
        errorUpdateCount: preferenceFailures,
        isFetching: preferencesFetching,
        isSuccess: preferencesLoaded,
        refetch: retryPreferences,
    } = useQuery(crpc.auth.functions.getAIUserPreferences.queryOptions(isOwner && isWaiting && usesServer ? {} : skipToken));
    // A user who never saved a server has no `mcpServers` (or no row at all): once the read has answered, that is an empty list, not "still loading".
    const savedServers = preferences?.mcpServers ?? (preferencesLoaded ? [] : undefined);
    const servers = fields.map((field) =>
        field.use?.kind === "mcp_header" && isOwner ? resolveServer(savedServers, field.use.server, preferencesFailed) : undefined,
    );
    // A retry with nothing cached puts the query back to loading; the failure line and its button stay through it, so focus is not lost and the wait is announced.
    const loadFailureShown = servers.some(
        (server) => server?.kind === "failed" || (server?.kind === "loading" && preferencesFetching && preferenceFailures > 0),
    );
    const valueMaxOf = (field: RequestedField) => (field.use?.kind === "provider_key" ? PROVIDER_KEY_MAX : HEADER_VALUE_MAX);
    const draftOf = (index: number) => asTypedSecret(drafts[index] ?? "");
    // Checked before anything is sent: the card clears the drafts once they go, and the server would refuse them after that.
    const tooLong = fields.map((field, index) => draftOf(index).length > valueMaxOf(field));
    const formatProblems = fields.map((field, index) => (draftOf(index).length > 0 ? secretFormatProblem(draftOf(index), field.format) : undefined));
    // A header goes to one saved server, found by name when the answer arrives: without exactly one the server refuses it.
    const destinationReady = servers.every((server) => server === undefined || server.kind === "found");
    const canAnswer = isOwner && isWaiting && !isBusy;
    const complete = fields.every((_field, index) => draftOf(index).length > 0);
    const valid = complete && !tooLong.includes(true) && formatProblems.every((problem) => problem === undefined);

    const destinationOf = (field: RequestedField, server: Server | undefined): string => {
        const { use } = field;

        if (use?.kind === "provider_key") {
            const provider = secretProviderName(use.provider);

            return t`Will be saved as your ${provider} API key`;
        }

        if (use?.kind !== "mcp_header") {
            return "";
        }

        const { header, server: serverName } = use;

        switch (server?.kind) {
            case "ambiguous": {
                return t`More than one of your MCP servers is named ${serverName}. Rename one in Settings first, or decline.`;
            }
            case "found": {
                const { address } = server;

                return t`Set as the ${header} header on your ${serverName} MCP server (${address})`;
            }
            case "missing": {
                return t`You have no saved MCP server named ${serverName}. Add it in Settings first, or decline.`;
            }
            default: {
                return t`Set as the ${header} header on your ${serverName} MCP server`;
            }
        }
    };

    // The rule a value must meet, shown as help text before anything is typed, so a disabled Save has a visible reason.
    const ruleOf = (format: SecretFormat | undefined): string | undefined => {
        const prefix = format?.prefix;
        const minLength = format?.minLength;

        if (prefix !== undefined && minLength !== undefined) {
            return t`Starts with ${prefix}, at least ${minLength} characters`;
        }

        if (prefix !== undefined) {
            return t`Starts with ${prefix}`;
        }

        return minLength === undefined ? undefined : t`At least ${minLength} characters`;
    };

    const formatMessageOf = (field: RequestedField, problem: "min_length" | "prefix" | undefined): string => {
        if (problem === "prefix") {
            const prefix = field.format?.prefix ?? "";

            return t`This does not look right: it must start with ${prefix}.`;
        }

        if (problem === "min_length") {
            const minLength = field.format?.minLength ?? 0;

            return t`This is too short: at least ${minLength} characters.`;
        }

        return "";
    };

    const setDraft = (index: number, value: string) => setDrafts((current) => Object.assign([...current], { [index]: value }));

    const toggleReveal = (index: number) =>
        setRevealed((current) => {
            const next = new Set(current);

            if (!next.delete(index)) {
                next.add(index);
            }

            return next;
        });

    const send = (reply: Submitted) => {
        const values = reply === "save" ? fields.map((_field, index) => draftOf(index)) : null;

        if (values !== null && (!valid || !destinationReady)) {
            return;
        }

        // The address each card field displayed: the server refuses a header save if the saved server has moved since (empty when there is no server to name).
        const answers =
            values?.map((value, index) => {
                const server = servers[index];

                return { expectedUrl: server?.kind === "found" ? server.url : "", value };
            }) ?? null;

        // Cleared before the call returns: the values live in this component for no longer than the keystrokes.
        setDrafts([]);
        setRevealed(new Set());
        // A retyped value is named again only once the person leaves its field, as the first one was.
        setTouched(new Set());
        setSaveError(null);
        setSubmitted(reply);
        groupRef.current?.focus();
        onAnswer(answers).catch((error: unknown) => {
            setSubmitted(null);

            const code = (error as { data?: { code?: string } }).data?.code;

            if (code === "TOOL_REQUEST_ABANDONED") {
                setClosed(true);

                return;
            }

            // The saved server's address moved since the card showed it: the card's copy is stale, so load the current one.
            if (code === "SECRET_SERVER_MOVED") {
                setSaveError(t`This server's address changed. Check the address below and save again.`);
                void retryPreferences();

                return;
            }

            // The server names the refused field by its index in the request.
            const refusedIndex = (error as { data?: { field?: unknown } }).data?.field;
            const refusedLabel = typeof refusedIndex === "number" ? fields[refusedIndex]?.label : undefined;

            if (code === "SECRET_HEADER_WEAK") {
                const weakText = t`This is too short or too easy to guess, so nothing was saved. Besides a word like Bearer or a user name, a secret needs at least 8 characters, not only digits and not a few that repeat.`;

                setSaveError(several && refusedLabel ? `${refusedLabel}: ${weakText}` : weakText);

                return;
            }

            if (code === "SECRET_FORMAT_INVALID") {
                setSaveError(
                    refusedLabel
                        ? t`${refusedLabel} does not have the format this request asks for, so nothing was saved. Enter it again.`
                        : t`A value does not have the format this request asks for, so nothing was saved. Check it and enter it again.`,
                );

                return;
            }

            setSaveError(reply === "save" ? t`It was not saved. Paste it again and save.` : t`Could not answer. Please try again.`);
        });
    };

    const onSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();

        if (valid && canAnswer && destinationReady) {
            send("save");
        }
    };

    return (
        <RequestCard isAnswered={submitted !== null} isOpen={isOwner && isOpen && !closed} labelledBy={headingId} ref={groupRef}>
            <div className="flex items-start gap-2">
                <KeyIcon aria-hidden="true" className="text-primary-text mt-0.5 size-4 shrink-0" />
                <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium" id={headingId}>
                        {label || t`The assistant needs a secret`}
                    </p>
                    {input.purpose && <p className="text-muted-foreground text-sm">{input.purpose}</p>}
                    {!several && destinationOf(fields[0] ?? {}, servers[0]) && (
                        <p className="text-muted-foreground text-xs" id={`${fieldId}-0-destination`}>
                            {destinationOf(fields[0] ?? {}, servers[0])}
                        </p>
                    )}
                    <p aria-live="polite" className="text-muted-foreground text-xs" role="status">
                        {statusOf({ closed, submitted })}
                    </p>
                </div>
            </div>

            {several && fields.some((field, index) => destinationOf(field, servers[index])) && (
                // Outside the form, so the destinations stay on the card after the answer is sent or when it cannot be answered.
                <ul className="text-muted-foreground mt-3 flex flex-col gap-0.5 text-xs">
                    {fields.map((field, index) => {
                        const destination = destinationOf(field, servers[index]);

                        return destination ? (
                            <li id={`${fieldId}-${index}-destination`} key={field.name ?? index}>
                                {field.label || label || t`Secret`} · {destination}
                            </li>
                        ) : null;
                    })}
                </ul>
            )}

            {canAnswer && (
                // `ph-no-capture` keeps the fields out of PostHog's autocapture and recordings.
                <form className="ph-no-capture mt-3 flex flex-col gap-3" onSubmit={onSubmit}>
                    {fields.map((field, index) => {
                        const inputId = `${fieldId}-${index}`;
                        const destination = destinationOf(field, servers[index]);
                        const formatMessage = touched.has(index) ? formatMessageOf(field, formatProblems[index]) : undefined;
                        const rule = ruleOf(field.format);
                        const valueMax = valueMaxOf(field);
                        const fieldLabel = field.label || label || t`Secret`;
                        const shown = revealed.has(index);
                        const describedBy = [
                            destination ? `${inputId}-destination` : "",
                            tooLong[index] === true ? `${inputId}-too-long` : "",
                            rule ? `${inputId}-rule` : "",
                            formatMessage ? `${inputId}-format` : "",
                            saveError ? saveErrorId : "",
                            loadFailureShown ? loadErrorId : "",
                        ]
                            .filter(Boolean)
                            .join(" ");

                        return (
                            <div className="flex flex-col gap-1" key={field.name ?? "secret"}>
                                <label className={several ? "text-sm font-medium" : "sr-only"} htmlFor={inputId}>
                                    {fieldLabel}
                                </label>
                                <div className="flex items-center gap-1">
                                    <Input
                                        aria-describedby={describedBy || undefined}
                                        aria-invalid={tooLong[index] || !!formatMessage || saveError !== null || loadFailureShown || undefined}
                                        aria-required="true"
                                        autoCapitalize="none"
                                        autoComplete="new-password"
                                        autoCorrect="off"
                                        id={inputId}
                                        maxLength={HEADER_VALUE_MAX}
                                        name={`requested-secret-${field.name ?? "value"}`}
                                        onBlur={() => setTouched((previous) => (previous.has(index) ? previous : new Set(previous).add(index)))}
                                        onChange={(event) => setDraft(index, event.target.value)}
                                        placeholder={t`Paste it here — it is not shown in the chat`}
                                        size="sm"
                                        spellCheck={false}
                                        type={shown ? "text" : "password"}
                                        value={drafts[index] ?? ""}
                                    />
                                    <Button
                                        aria-label={shown ? t`Hide ${fieldLabel}` : t`Show ${fieldLabel}`}
                                        aria-pressed={shown}
                                        className="max-sm:size-11"
                                        onClick={() => toggleReveal(index)}
                                        size="icon-sm"
                                        type="button"
                                        variant="ghost"
                                    >
                                        {shown ? <EyeSlashIcon aria-hidden="true" /> : <EyeIcon aria-hidden="true" />}
                                    </Button>
                                </div>
                                {tooLong[index] && (
                                    <p className="text-destructive text-xs" id={`${inputId}-too-long`} role="alert">
                                        {t`This is too long: up to ${valueMax} characters.`}
                                    </p>
                                )}
                                {rule && (
                                    <p className="text-muted-foreground text-xs" id={`${inputId}-rule`}>
                                        {rule}
                                    </p>
                                )}
                                {formatMessage && (
                                    <p className="text-destructive text-xs" id={`${inputId}-format`} role="alert">
                                        {formatMessage}
                                    </p>
                                )}
                            </div>
                        );
                    })}
                    {loadFailureShown && (
                        <div className="flex flex-wrap items-center gap-2">
                            <p className="text-destructive text-xs" id={loadErrorId} role="alert">
                                {t`Your saved MCP servers could not be loaded, so this cannot be saved yet.`}
                            </p>
                            <Button
                                aria-busy={preferencesFetching || undefined}
                                disabled={preferencesFetching}
                                onClick={() => retryPreferences()}
                                size="sm"
                                type="button"
                                variant="outline"
                            >
                                {t`Retry`}
                            </Button>
                            <span aria-live="polite" className="text-muted-foreground text-xs" role="status">
                                {preferencesFetching ? t`Loading…` : ""}
                            </span>
                        </div>
                    )}
                    {saveError && (
                        <p className="text-destructive text-xs" id={saveErrorId} role="alert">
                            {saveError}
                        </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                        <RequestButton answer="primary" disabled={!valid || !destinationReady} size="sm" type="submit">
                            <KeyIcon aria-hidden="true" />
                            {t`Save`}
                        </RequestButton>
                        <Button onClick={() => send("decline")} size="sm" type="button" variant="ghost">
                            <XIcon aria-hidden="true" />
                            {t`Decline`}
                        </Button>
                    </div>
                </form>
            )}
        </RequestCard>
    );
};

export default SecretRequestCard;
