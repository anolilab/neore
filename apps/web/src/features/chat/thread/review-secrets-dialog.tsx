"use client";

/**
 * ReviewSecretsDialog — the secrets taken out of a draft, decided together before it is sent. Each is saved where the agent uses it,
 * left out, or put back as typed; a decided one leaves the list and the draft at once, so a save that fails keeps only its own row.
 *
 * The parent mounts it only while it is open. The values come from the tab's memory (`held-secrets-store.ts`), sit in password fields
 * and reach the server only through `useSaveSecret`.
 */

import { useLingui } from "@lingui/react/macro";
import type { HeldSecret } from "@neore/ai/utils";
import { guessSecretProvider, offeredSecret } from "@neore/ai/utils";
import { SECRET_HEADER_VALUE_FORBIDDEN_RE, SECRET_HEADER_VALUE_MAX } from "@neore/backend/request-secret-limits";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@neore/ui/components/responsive-dialog";
import type { FormEvent } from "react";
import { useId, useState } from "react";

import type { SecretDestination } from "./secret-destination";
import {
    destinationKey,
    emptyDestination,
    fitsDestination,
    MCP_DESTINATION,
    savesSecret,
    SecretDestinationFields,
    SecretValueField,
    useSaveSecret,
    useSecretServers,
} from "./secret-destination";

const LEAVE_OUT = "leave-out";
const AS_TYPED = "as-typed";

interface Row {
    destination: SecretDestination;
    failed?: "moved" | "other";
    id: string;
    /** What is saved. The person may correct it, for example to put `Bearer ` before it. */
    value: string;
}

/** Whether the secret can be stored at all: a private key block has line breaks, which neither a key nor a header takes. */
const isSavable = (value: string): boolean => value.length <= SECRET_HEADER_VALUE_MAX && !SECRET_HEADER_VALUE_FORBIDDEN_RE.test(value.trim());

const startRow = ({ id, value }: HeldSecret): Row => {
    const offered = isSavable(value) ? offeredSecret(value, SECRET_HEADER_VALUE_MAX) : value;

    return { destination: emptyDestination(guessSecretProvider(offered)), id, value: offered };
};

interface ReviewSecretsDialogProps {
    /** False once the chat, the account or the composer this review was opened for is gone: nothing more is saved or changed then. */
    isCurrent: () => boolean;
    /** Whether the message goes out once every secret is decided. */
    isSending: boolean;
    /** Tokens in the draft whose value is gone (a reload). */
    missing: ReadonlyArray<string>;
    onCancel: () => void;
    /** Every secret is decided. */
    onDone: () => void;
    /** One is decided: the line takes its token's place in the draft, and "typed" puts the value back. */
    onSettled: (id: string, replacement: "typed" | { line: string }) => void;
    secrets: ReadonlyArray<HeldSecret>;
}

const ReviewSecretsDialog = ({ isCurrent, isSending, missing, onCancel, onDone, onSettled, secrets }: ReviewSecretsDialogProps) => {
    const { t } = useLingui();
    const baseId = useId();
    const [rows, setRows] = useState<ReadonlyArray<Row>>(() => secrets.map((secret) => startRow(secret)));
    const [isSaving, setIsSaving] = useState(false);
    // Where this review has saved a secret already: its row is gone, and another secret there would overwrite it.
    const [savedPlaces, setSavedPlaces] = useState<ReadonlySet<string>>(() => new Set());
    const { refetch, servers } = useSecretServers(rows.some((row) => row.destination.kind === MCP_DESTINATION));
    const { save } = useSaveSecret(servers);
    const saved = rows.filter((row) => savesSecret(row.destination));
    /** An earlier row goes to the same place, or one that was saved went there, and the second save would overwrite the first. */
    const isTaken = (row: Row): boolean =>
        savesSecret(row.destination) &&
        (savedPlaces.has(destinationKey(row.destination)) ||
            saved.findIndex((other) => destinationKey(other.destination) === destinationKey(row.destination)) < saved.indexOf(row));
    const isDecided = (row: Row): boolean =>
        row.destination.kind === LEAVE_OUT || row.destination.kind === AS_TYPED || (fitsDestination(row.value, row.destination, servers) && !isTaken(row));
    const canSubmit = !isSaving && rows.every((row) => isDecided(row));
    const change = (id: string, patch: Partial<Row>): void => {
        setRows((current) => current.map((row) => (row.id === id ? { ...row, failed: undefined, ...patch } : row)));
    };
    const problemOf = (row: Row): string | undefined => {
        if (row.failed === "moved") {
            return t`This server's address changed. Check the server and try again.`;
        }

        if (row.failed === "other") {
            return t`The secret could not be saved. Try again.`;
        }

        return isTaken(row) ? t`Another secret here already goes to that place.` : undefined;
    };

    const submit = async (event: FormEvent): Promise<void> => {
        event.preventDefault();

        if (!canSubmit) {
            return;
        }

        setIsSaving(true);

        const failed: Row[] = [];

        // One after the other: each save rewrites the same settings row.
        for (const row of rows) {
            if (!isCurrent()) {
                return;
            }

            if (row.destination.kind === AS_TYPED) {
                onSettled(row.id, "typed");
            } else if (row.destination.kind === LEAVE_OUT) {
                onSettled(row.id, { line: "" });
            } else {
                const result = await save(row.value, row.destination);

                // The person left while it was saved: the draft on screen is another chat's.
                if (!isCurrent()) {
                    return;
                }

                if ("line" in result) {
                    setSavedPlaces((places) => new Set(places).add(destinationKey(row.destination)));
                    onSettled(row.id, result);
                } else {
                    failed.push({ ...row, failed: result.failed });
                }
            }
        }

        setRows(failed);
        setIsSaving(false);

        if (failed.length > 0) {
            if (failed.some((row) => row.failed === "moved")) {
                void refetch();
            }

            return;
        }

        for (const id of missing) {
            onSettled(id, { line: "" });
        }

        onDone();
    };

    return (
        // A save in flight keeps the dialog: its answer is what takes the token out of the draft.
        <Dialog onOpenChange={(isOpen) => !isOpen && !isSaving && onCancel()} open>
            <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-md">
                <DialogHeader>
                    <DialogTitle>{t`Keep secrets out of the message`}</DialogTitle>
                    <DialogDescription>
                        {t`A saved secret is stored encrypted in your settings and used from your next message. The message carries a short note, never the secret.`}
                    </DialogDescription>
                </DialogHeader>
                {/* `ph-no-capture` keeps the fields out of PostHog's autocapture and recordings. */}
                <form className="ph-no-capture flex flex-col gap-4" onSubmit={submit}>
                    {rows.map((row) => {
                        const headingId = `${baseId}-${row.id}`;
                        const errorId = `${headingId}-error`;
                        const problem = problemOf(row);

                        return (
                            // A save in flight has read the rows already: a change now would not count.
                            <fieldset
                                aria-labelledby={headingId}
                                className="flex min-w-0 flex-col gap-3 rounded-md border p-3"
                                disabled={isSaving}
                                key={row.id}
                            >
                                <p className="text-sm font-medium" id={headingId}>
                                    {t`Secret ${row.id}`}
                                </p>
                                <SecretDestinationFields
                                    canSave={isSavable(row.value)}
                                    destination={row.destination}
                                    onChange={(destination) => change(row.id, { destination })}
                                    servers={servers}
                                >
                                    <option value={LEAVE_OUT}>{t`Nowhere, leave it out`}</option>
                                    <option value={AS_TYPED}>{t`In the message, as it was typed`}</option>
                                </SecretDestinationFields>
                                {!isSavable(row.value) && (
                                    <p className="text-muted-foreground text-sm">
                                        {t`This secret has several lines or is too long, so it cannot be saved as a key or a header.`}
                                    </p>
                                )}
                                {savesSecret(row.destination) && (
                                    <SecretValueField
                                        describedBy={problem === undefined ? undefined : errorId}
                                        isInvalid={problem !== undefined}
                                        onChange={(value) => change(row.id, { value })}
                                        value={row.value}
                                    />
                                )}
                                {problem !== undefined && (
                                    <p className="text-destructive text-sm" id={errorId} role="alert">
                                        {problem}
                                    </p>
                                )}
                            </fieldset>
                        );
                    })}
                    {missing.length > 0 && (
                        <p className="text-sm">
                            {t`The draft names a secret this page no longer holds, because it was reloaded. It is left out; paste the secret again if you need it.`}
                        </p>
                    )}
                    <DialogFooter>
                        <Button disabled={isSaving} onClick={onCancel} type="button" variant="ghost">
                            {t`Cancel`}
                        </Button>
                        <Button disabled={!canSubmit} type="submit">
                            {isSending ? t`Continue and send` : t`Continue`}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
};

export default ReviewSecretsDialog;
