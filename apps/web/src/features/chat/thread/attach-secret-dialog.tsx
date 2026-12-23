"use client";

/**
 * AttachSecretDialog — saves a secret the person typed or pasted in the composer where the agent uses it, so the message carries a
 * plain line about it and never the value (`chat.composer_secret.saveComposerSecret`, which writes the person's own settings).
 *
 * The parent mounts it only while it is open, so the typed value is dropped from this component when it closes. The call keeps no
 * copy (`gcTime: 0`, `networkMode: "always"`), the value is cleared once it is sent, and the field is write-only: a password input
 * whose text is never echoed back into the page.
 */

import { useLingui } from "@lingui/react/macro";
import { SECRET_HEADER_VALUE_MAX, SECRET_PROVIDER_KEY_MAX, SECRET_PROVIDERS } from "@neore/backend/request-secret-limits";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { Eye, EyeOff } from "lucide-react";
import type { FormEvent } from "react";
import { useId, useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import { guessProvider } from "./attach-secret";
import { providerLabel } from "./rate-limit-pause";

const MCP = "mcp";
const NATIVE_SELECT = "border-input bg-background focus-visible:ring-ring h-9 w-full rounded-md border px-3 text-sm outline-none focus-visible:ring-2";

interface AttachSecretDialogProps {
    /** What the value field starts with: the flagged text of the draft, or nothing for a deliberate attach. */
    initialValue: string;
    onOpenChange: (open: boolean) => void;
    /** Called once the secret is saved, with the plain line that stands for it in the message and the value that was saved (to take out of the draft). */
    onSaved: (chip: string, value: string) => void;
}

const AttachSecretDialog = ({ initialValue, onOpenChange, onSaved }: AttachSecretDialogProps) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const destinationId = useId();
    const serverId = useId();
    const headerId = useId();
    const valueId = useId();
    const errorId = useId();
    const [destination, setDestination] = useState<string>(() => guessProvider(initialValue) ?? "");
    const [server, setServer] = useState("");
    const [header, setHeader] = useState("Authorization");
    const [value, setValue] = useState(initialValue);
    const [isShown, setIsShown] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const isMcp = destination === MCP;
    const { isPending, mutate, reset } = useMutation({
        ...crpc.chat.composer_secret.saveComposerSecret.mutationOptions(),
        gcTime: 0,
        networkMode: "always",
        retry: 0,
    });
    const { data: preferences, refetch } = useQuery(crpc.auth.functions.getAIUserPreferences.queryOptions(isMcp ? {} : skipToken));
    // A name two saved servers share cannot say which one gets the value, so it is not offered.
    const servers = (preferences?.mcpServers ?? []).filter((candidate, _index, all) => all.filter((other) => other.name === candidate.name).length === 1);
    const selected = servers.find((candidate) => candidate.name === server);
    const trimmed = value.trim();
    const valueMax = isMcp ? SECRET_HEADER_VALUE_MAX : SECRET_PROVIDER_KEY_MAX;
    const providerOption = (provider: string): string => {
        const providerName = providerLabel(provider) ?? provider;

        return t`${providerName} API key`;
    };
    const canSave =
        !isPending && trimmed.length > 0 && trimmed.length <= valueMax && destination !== "" && (!isMcp || (selected !== undefined && header.trim() !== ""));

    const submit = (event: FormEvent) => {
        event.preventDefault();

        if (!canSave) {
            return;
        }

        const providerName = providerLabel(destination) ?? destination;
        const headerName = header.trim();
        const chip = isMcp ? t`I saved the ${headerName} header for my ${server} MCP server.` : t`I saved my ${providerName} API key.`;

        // Cleared before the call returns: the value lives in this component for no longer than the typing.
        setValue("");
        setIsShown(false);
        setError(null);
        mutate(
            {
                ...(isMcp && { expectedUrl: selected?.url }),
                use: isMcp ? { header: headerName, kind: "mcp_header", server } : { kind: "provider_key", provider: destination },
                value: trimmed,
            },
            {
                onError: (failure) => {
                    // The failed call's variables hold the value; the dialog stays open, so drop them now.
                    reset();

                    const code = (failure as { data?: { code?: string } }).data?.code;

                    if (code === "SECRET_SERVER_MOVED") {
                        setError(t`This server's address changed. Check the server and try again.`);
                        void refetch();
                    } else {
                        setError(t`The secret could not be saved. Type it again and retry.`);
                    }
                },
                onSuccess: () => onSaved(chip, trimmed),
            },
        );
    };

    return (
        // A save in flight keeps the dialog: its success is what takes the value out of the draft, and it only runs while this is mounted.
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
                    <div className="flex flex-col gap-1">
                        <Label htmlFor={destinationId}>{t`Where it goes`}</Label>
                        <select className={NATIVE_SELECT} id={destinationId} onChange={(event) => setDestination(event.target.value)} value={destination}>
                            <option value="">{t`Choose a destination`}</option>
                            {SECRET_PROVIDERS.map((provider) => (
                                <option key={provider} value={provider}>
                                    {providerOption(provider)}
                                </option>
                            ))}
                            <option value={MCP}>{t`A header on an MCP server`}</option>
                        </select>
                    </div>
                    {isMcp && (
                        <>
                            <div className="flex flex-col gap-1">
                                <Label htmlFor={serverId}>{t`MCP server`}</Label>
                                <select className={NATIVE_SELECT} id={serverId} onChange={(event) => setServer(event.target.value)} value={server}>
                                    <option value="">{t`Choose a server`}</option>
                                    {servers.map((candidate) => (
                                        <option key={candidate.name} value={candidate.name}>
                                            {candidate.name}
                                        </option>
                                    ))}
                                </select>
                            </div>
                            <div className="flex flex-col gap-1">
                                <Label htmlFor={headerId}>{t`Header name`}</Label>
                                <Input id={headerId} maxLength={100} onChange={(event) => setHeader(event.target.value)} spellCheck={false} value={header} />
                            </div>
                        </>
                    )}
                    <div className="flex flex-col gap-1">
                        <Label htmlFor={valueId}>{t`Secret`}</Label>
                        <div className="flex items-center gap-1">
                            <Input
                                aria-describedby={error ? errorId : undefined}
                                aria-invalid={error !== null || undefined}
                                autoCapitalize="none"
                                autoComplete="new-password"
                                autoCorrect="off"
                                id={valueId}
                                maxLength={SECRET_HEADER_VALUE_MAX}
                                name="attached-secret"
                                onChange={(event) => setValue(event.target.value)}
                                spellCheck={false}
                                type={isShown ? "text" : "password"}
                                value={value}
                            />
                            <Button
                                aria-label={isShown ? t`Hide the secret` : t`Show the secret`}
                                aria-pressed={isShown}
                                onClick={() => setIsShown((current) => !current)}
                                size="icon-sm"
                                type="button"
                                variant="ghost"
                            >
                                {isShown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                            </Button>
                        </div>
                    </div>
                    {error && (
                        <p className="text-destructive text-sm" id={errorId} role="alert">
                            {error}
                        </p>
                    )}
                    <DialogFooter>
                        <Button disabled={isPending} onClick={() => onOpenChange(false)} type="button" variant="ghost">
                            {t`Cancel`}
                        </Button>
                        <Button disabled={!canSave} type="submit">
                            {t`Save secret`}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
};

export default AttachSecretDialog;
