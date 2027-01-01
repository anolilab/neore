"use client";

/**
 * The OAuth client a person registered at the sign-in site of one of their own MCP servers, for a server that offers no
 * registration and no hosted client document.
 *
 * The client secret is write-only: the field starts empty on every opening, is a password input whose text is never echoed
 * back into the page, and is cleared before the save is sent. The save keeps no copy (`gcTime: 0`, `networkMode: "always"`),
 * and the parent mounts the dialog only while it is open, so the typed value does not outlive the typing.
 */

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { EyeIcon, EyeSlashIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { FC, FormEvent } from "react";
import { useId, useState } from "react";

import CopyButton from "@/components/copy-button";
import { useCRPC } from "@/lib/lunora/crpc";
import { TOUCH_TARGET } from "@/lib/touch-target";

import type { MCPServerOwnClient } from "./types";

// The same bounds the backend enforces (`connectors/mcp-oauth-clients.ts`), so the form refuses what the server would.
const CLIENT_ID_MAX = 512;
const CLIENT_SECRET_MAX = 2048;

export interface OwnClientDialogProps {
    /** The sign-in site, when the dialog was opened because a sign-in needs a client. */
    authorizationServerHost?: string;
    /** The client already saved for this server, to edit. */
    existing?: MCPServerOwnClient;
    onOpenChange: (open: boolean) => void;
    /** Called once the client is saved. */
    onSaved: () => void;
    /** The address the person registers at the sign-in site: the app's fixed callback, as the backend names it. */
    redirectUri?: string;
    serverName: string;
}

export const OwnClientDialog: FC<OwnClientDialogProps> = ({ authorizationServerHost, existing, onOpenChange, onSaved, redirectUri, serverName }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const redirectId = useId();
    const clientIdId = useId();
    const secretId = useId();
    const errorId = useId();
    const [clientId, setClientId] = useState(existing?.clientId ?? "");
    const [secret, setSecret] = useState("");
    const [isShown, setIsShown] = useState(false);
    const [clearSecret, setClearSecret] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const { isPending, mutate, reset } = useMutation({
        ...crpc.connectors.mcp_oauth_clients.saveMcpOAuthClient.mutationOptions(),
        gcTime: 0,
        networkMode: "always",
        retry: 0,
    });
    const trimmedId = clientId.trim();
    const hasStoredSecret = existing?.hasSecret === true;
    const idChanged = existing !== undefined && trimmedId !== existing.clientId;
    const canSave = !isPending && trimmedId.length > 0 && trimmedId.length <= CLIENT_ID_MAX && secret.length <= CLIENT_SECRET_MAX;
    const isSignInStep = authorizationServerHost !== undefined;

    const submit = (event: FormEvent) => {
        event.preventDefault();

        if (!canSave) {
            return;
        }

        const dropStoredSecret = clearSecret && secret.length === 0;

        // Cleared before the call returns: the secret lives in this component for no longer than the typing.
        setSecret("");
        setIsShown(false);
        setError(null);
        mutate(
            {
                ...(dropStoredSecret && { clearSecret: true }),
                clientId: trimmedId,
                ...(secret.length > 0 && { clientSecret: secret }),
                serverName,
            },
            {
                onError: (failure) => {
                    // The failed call's variables hold the secret; the dialog stays open, so drop them now.
                    reset();
                    // The server's refusals (a limit, a deleting account) say why and never carry the secret, which is a sensitive argument.
                    setError(failure.message || t`The client could not be saved. Type the secret again and retry.`);
                },
                onSuccess: onSaved,
            },
        );
    };

    return (
        // A save in flight keeps the dialog: its success is what carries on, and it only runs while this is mounted.
        <Dialog onOpenChange={(isOpen) => !isPending && onOpenChange(isOpen)} open>
            <DialogContent className="sm:max-w-md">
                <DialogHeader>
                    <DialogTitle>{existing ? t`OAuth client for ${serverName}` : t`Add an OAuth client for ${serverName}`}</DialogTitle>
                    <DialogDescription>
                        {isSignInStep
                            ? t`${authorizationServerHost} does not register apps automatically. Register one there yourself, then enter its client ID here.`
                            : t`The client ID, and the secret if it has one, that you registered at the sign-in site of this server. The secret is stored encrypted and never shown again.`}
                    </DialogDescription>
                </DialogHeader>
                {/* `ph-no-capture` keeps the form out of PostHog's autocapture and recordings. */}
                <form className="ph-no-capture flex min-h-0 flex-col" onSubmit={submit}>
                    <DialogPanel className="flex flex-col gap-3">
                        {redirectUri && (
                            <div className="flex flex-col gap-1">
                                <Label htmlFor={redirectId}>{t`Redirect URI to register`}</Label>
                                <div className="flex items-center gap-1">
                                    <Input className="font-mono text-xs" id={redirectId} readOnly spellCheck={false} value={redirectUri} />
                                    <CopyButton textToCopy={redirectUri} />
                                </div>
                            </div>
                        )}
                        <div className="flex flex-col gap-1">
                            <Label htmlFor={clientIdId}>{t`Client ID`}</Label>
                            <Input
                                autoCapitalize="none"
                                autoComplete="off"
                                autoCorrect="off"
                                id={clientIdId}
                                maxLength={CLIENT_ID_MAX}
                                name="oauth-client-id"
                                onChange={(event) => setClientId(event.target.value)}
                                required
                                spellCheck={false}
                                value={clientId}
                            />
                        </div>
                        <div className="flex flex-col gap-1">
                            <Label htmlFor={secretId}>{t`Client secret (optional)`}</Label>
                            <div className="flex items-center gap-1">
                                <Input
                                    aria-describedby={error ? errorId : undefined}
                                    aria-invalid={error !== null || undefined}
                                    autoCapitalize="none"
                                    autoComplete="new-password"
                                    autoCorrect="off"
                                    disabled={clearSecret}
                                    id={secretId}
                                    maxLength={CLIENT_SECRET_MAX}
                                    name="oauth-client-secret"
                                    onChange={(event) => setSecret(event.target.value)}
                                    placeholder={hasStoredSecret ? t`A secret is saved. Type a new one to replace it.` : undefined}
                                    spellCheck={false}
                                    type={isShown ? "text" : "password"}
                                    value={secret}
                                />
                                <Button
                                    aria-label={isShown ? t`Hide the secret` : t`Show the secret`}
                                    aria-pressed={isShown}
                                    className={TOUCH_TARGET}
                                    disabled={clearSecret}
                                    onClick={() => setIsShown((current) => !current)}
                                    size="icon-sm"
                                    type="button"
                                    variant="ghost"
                                >
                                    {isShown ? <EyeSlashIcon aria-hidden="true" /> : <EyeIcon aria-hidden="true" />}
                                </Button>
                            </div>
                            {hasStoredSecret && idChanged && secret.length === 0 && !clearSecret && (
                                <p className="text-muted-foreground text-xs">{t`A secret belongs to its client ID: with a new client ID and no new secret, the saved secret is removed.`}</p>
                            )}
                        </div>
                        {hasStoredSecret && (
                            <div className="flex items-center gap-2">
                                <Checkbox
                                    checked={clearSecret}
                                    id={`${secretId}-clear`}
                                    onCheckedChange={(checked) => {
                                        setClearSecret(checked === true);
                                        setSecret("");
                                    }}
                                />
                                <Label htmlFor={`${secretId}-clear`}>{t`Remove the saved secret (a public client)`}</Label>
                            </div>
                        )}
                        {existing && (
                            <p className="text-muted-foreground text-xs">{t`A sign-in you already have keeps working. Sign in again to use the change.`}</p>
                        )}
                        {error && (
                            <p className="text-destructive text-sm" id={errorId} role="alert">
                                {error}
                            </p>
                        )}
                    </DialogPanel>
                    <DialogFooter>
                        <Button disabled={isPending} onClick={() => onOpenChange(false)} type="button" variant="ghost">
                            {t`Cancel`}
                        </Button>
                        <DialogAction aria-busy={isPending} disabled={!canSave} type="submit">
                            {isSignInStep ? t`Save and continue` : t`Save`}
                        </DialogAction>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
};
