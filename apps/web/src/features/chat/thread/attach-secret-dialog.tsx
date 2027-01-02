"use client";

/**
 * AttachSecretDialog — saves a secret the person types where the agent uses it, so the message carries a plain line about it and
 * never the value (`chat.composer_secret.saveComposerSecret`, which writes the person's own settings).
 *
 * The parent mounts it only while it is open, so the typed value is dropped from this component when it closes. The call keeps no
 * copy, the value is cleared once it is sent, and the field is write-only: a password input whose text is never echoed back.
 */

import { useLingui } from "@lingui/react/macro";
import { asTypedSecret } from "@neore/backend/request-secret-limits";
import { emptyDestination, fitsDestination, MCP_DESTINATION } from "@neore/backend/secret-destination";
import { Button } from "@neore/ui/components/button";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@neore/ui/components/responsive-dialog";
import type { FormEvent } from "react";
import { useId, useState } from "react";

import { SecretDestinationFields, SecretValueField, useSaveSecret, useSecretServers } from "./secret-destination";

interface AttachSecretDialogProps {
    onOpenChange: (open: boolean) => void;
    /** Called once the secret is saved, with the plain line that stands for it in the message and the value that was saved (to take out of the draft). */
    onSaved: (line: string, value: string) => void;
}

const AttachSecretDialog = ({ onOpenChange, onSaved }: AttachSecretDialogProps) => {
    const { t } = useLingui();
    const errorId = useId();
    const [destination, setDestination] = useState(() => emptyDestination());
    const [value, setValue] = useState("");
    const [error, setError] = useState<string | null>(null);
    const { refetch, servers } = useSecretServers(destination.kind === MCP_DESTINATION);
    const { isPending, save, weakText } = useSaveSecret(servers);
    const canSave = !isPending && fitsDestination(value, destination, servers);

    const submit = async (event: FormEvent): Promise<void> => {
        event.preventDefault();

        if (!canSave) {
            return;
        }

        const sent = asTypedSecret(value);

        // Cleared before the call returns: the value lives in this component for no longer than the typing.
        setValue("");
        setError(null);

        const result = await save(sent, destination);

        if ("line" in result) {
            onSaved(result.line, sent);
        } else if (result.failed === "moved") {
            setError(t`This server's address changed. Check the server and try again.`);
            void refetch();
        } else if (result.failed === "weak") {
            setError(weakText);
        } else {
            setError(t`The secret could not be saved. Type it again and retry.`);
        }
    };

    return (
        // A save in flight keeps the dialog: its success is what takes the value out of the draft.
        <Dialog onOpenChange={(isOpen) => !isPending && onOpenChange(isOpen)} open>
            <DialogContent className="sm:max-w-md">
                <DialogHeader>
                    <DialogTitle>{t`Attach a secret`}</DialogTitle>
                    <DialogDescription>
                        {t`It is saved encrypted in your settings and used from your next message. The message carries a short note, never the secret.`}
                    </DialogDescription>
                </DialogHeader>
                {/* `ph-no-capture` keeps the field out of PostHog's autocapture and recordings. */}
                <form className="ph-no-capture flex flex-col gap-3" onSubmit={submit}>
                    <SecretDestinationFields destination={destination} onChange={setDestination} servers={servers} />
                    <SecretValueField describedBy={error ? errorId : undefined} isInvalid={error !== null} onChange={setValue} value={value} />
                    {error && (
                        <p className="text-destructive text-sm" id={errorId} role="alert">
                            {error}
                        </p>
                    )}
                    <DialogFooter>
                        <Button disabled={isPending} onClick={() => onOpenChange(false)} type="button" variant="ghost">
                            {t`Cancel`}
                        </Button>
                        <DialogAction disabled={!canSave} type="submit">
                            {t`Save secret`}
                        </DialogAction>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
};

export default AttachSecretDialog;
