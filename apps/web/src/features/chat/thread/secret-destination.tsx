"use client";

/**
 * Where a secret from the composer is saved: the choice of a provider key or a header on one of the person's MCP servers, and the
 * call that saves it (`chat.composer_secret.saveComposerSecret`). Shared by "Attach a secret" (one typed value) and the review of the
 * secrets taken out of a draft. No value passes through this file's components; the save keeps no copy of it.
 */

import { useLingui } from "@lingui/react/macro";
import {
    SECRET_HEADER_VALUE_FORBIDDEN_RE,
    SECRET_HEADER_VALUE_MAX,
    SECRET_PROVIDER_KEY_MAX,
    SECRET_PROVIDERS,
    secretProviderName,
} from "@neore/backend/request-secret-limits";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { Eye, EyeOff } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useId, useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

export const MCP_DESTINATION = "mcp";

const NATIVE_SELECT = "border-input bg-background focus-visible:ring-ring h-9 w-full rounded-md border px-3 text-sm outline-none focus-visible:ring-2";

export interface SecretDestination {
    header: string;
    /** A provider, `MCP_DESTINATION`, one of the caller's own options, or nothing chosen yet. */
    kind: string;
    server: string;
}

export const emptyDestination = (kind = ""): SecretDestination => {
    return { header: "Authorization", kind, server: "" };
};

const isProvider = (kind: string): boolean => (SECRET_PROVIDERS as ReadonlyArray<string>).includes(kind);

/** Whether this destination stores the secret (a caller's own option, such as leaving it out, does not). */
export const savesSecret = ({ kind }: SecretDestination): boolean => kind === MCP_DESTINATION || isProvider(kind);

/** The person's saved MCP servers a header can go to. A name two servers share cannot say which one gets the value, so it is not offered. */
export const useSecretServers = (isNeeded: boolean) => {
    const crpc = useCRPC();
    const { data, refetch } = useQuery(crpc.auth.functions.getAIUserPreferences.queryOptions(isNeeded ? {} : skipToken));
    const servers = (data?.mcpServers ?? []).filter((candidate, _index, all) => all.filter((other) => other.name === candidate.name).length === 1);

    return { refetch, servers };
};

export type SecretServers = ReturnType<typeof useSecretServers>["servers"];

/** Whether `value` can be stored at `destination`, as the server will judge it. */
export const fitsDestination = (value: string, destination: SecretDestination, servers: SecretServers): boolean => {
    const trimmed = value.trim();

    if (trimmed.length === 0) {
        return false;
    }

    if (destination.kind !== MCP_DESTINATION) {
        return isProvider(destination.kind) && trimmed.length <= SECRET_PROVIDER_KEY_MAX && !SECRET_HEADER_VALUE_FORBIDDEN_RE.test(trimmed);
    }

    return (
        servers.some((candidate) => candidate.name === destination.server) &&
        destination.header.trim() !== "" &&
        trimmed.length <= SECRET_HEADER_VALUE_MAX &&
        !SECRET_HEADER_VALUE_FORBIDDEN_RE.test(trimmed)
    );
};

/** Two secrets with the same place key would overwrite each other there. */
export const destinationKey = ({ header, kind, server }: SecretDestination): string =>
    kind === MCP_DESTINATION ? `${kind}:${server}:${header.trim().toLowerCase()}` : kind;

/** Saves one secret, and answers with the plain line that stands for it in the message, or with why it was not saved. */
export const useSaveSecret = (servers: SecretServers) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { isPending, mutateAsync, reset } = useMutation({
        ...crpc.chat.composer_secret.saveComposerSecret.mutationOptions(),
        gcTime: 0,
        networkMode: "always",
        retry: 0,
    });

    const save = useCallback(
        async (value: string, { header, kind, server }: SecretDestination): Promise<{ failed: "moved" | "other" } | { line: string }> => {
            const isMcp = kind === MCP_DESTINATION;
            const headerName = header.trim();
            const providerName = secretProviderName(kind);

            try {
                await mutateAsync({
                    ...(isMcp && { expectedUrl: servers.find((candidate) => candidate.name === server)?.url }),
                    use: isMcp ? { header: headerName, kind: "mcp_header", server } : { kind: "provider_key", provider: kind },
                    value: value.trim(),
                });
            } catch (error) {
                // The failed call's variables hold the value: they are dropped now, not when the dialog closes.
                reset();

                return { failed: (error as { data?: { code?: string } }).data?.code === "SECRET_SERVER_MOVED" ? "moved" : "other" };
            }

            // So are a saved one's: the dialog may stay open for another secret.
            reset();

            return { line: isMcp ? t`I saved the ${headerName} header for my ${server} MCP server.` : t`I saved my ${providerName} API key.` };
        },
        [mutateAsync, reset, servers, t],
    );

    return { isPending, save };
};

interface SecretDestinationFieldsProps {
    /** False for a secret no place can store: only the caller's own options are left. */
    canSave?: boolean;
    /** `<option>`s of the caller's own, after the places a secret is saved in. */
    children?: ReactNode;
    destination: SecretDestination;
    onChange: (destination: SecretDestination) => void;
    servers: SecretServers;
}

export const SecretDestinationFields = ({ canSave = true, children, destination, onChange, servers }: SecretDestinationFieldsProps) => {
    const { t } = useLingui();
    const destinationId = useId();
    const serverId = useId();
    const headerId = useId();
    const providerOption = (provider: string): string => {
        const providerName = secretProviderName(provider);

        return t`${providerName} API key`;
    };

    return (
        <>
            <div className="flex flex-col gap-1">
                <Label htmlFor={destinationId}>{t`Where it goes`}</Label>
                <select
                    className={NATIVE_SELECT}
                    id={destinationId}
                    onChange={(event) => onChange({ ...destination, kind: event.target.value })}
                    value={destination.kind}
                >
                    <option value="">{t`Choose a destination`}</option>
                    {SECRET_PROVIDERS.map((provider) => (
                        <option disabled={!canSave} key={provider} value={provider}>
                            {providerOption(provider)}
                        </option>
                    ))}
                    <option disabled={!canSave} value={MCP_DESTINATION}>{t`A header on an MCP server`}</option>
                    {children}
                </select>
            </div>
            {destination.kind === MCP_DESTINATION && (
                <>
                    <div className="flex flex-col gap-1">
                        <Label htmlFor={serverId}>{t`MCP server`}</Label>
                        <select
                            className={NATIVE_SELECT}
                            id={serverId}
                            onChange={(event) => onChange({ ...destination, server: event.target.value })}
                            value={destination.server}
                        >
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
                        <Input
                            id={headerId}
                            maxLength={100}
                            onChange={(event) => onChange({ ...destination, header: event.target.value })}
                            spellCheck={false}
                            value={destination.header}
                        />
                    </div>
                </>
            )}
        </>
    );
};

interface SecretValueFieldProps {
    describedBy?: string;
    isInvalid?: boolean;
    onChange: (value: string) => void;
    value: string;
}

/** The value itself: a password field, shown only while the person asks to see it, and kept out of autofill and session recordings. */
export const SecretValueField = ({ describedBy, isInvalid, onChange, value }: SecretValueFieldProps) => {
    const { t } = useLingui();
    const valueId = useId();
    const [isShown, setIsShown] = useState(false);

    return (
        <div className="ph-no-capture flex flex-col gap-1">
            <Label htmlFor={valueId}>{t`Secret`}</Label>
            <div className="flex items-center gap-1">
                <Input
                    aria-describedby={describedBy}
                    aria-invalid={isInvalid || undefined}
                    autoCapitalize="none"
                    autoComplete="new-password"
                    autoCorrect="off"
                    id={valueId}
                    maxLength={SECRET_HEADER_VALUE_MAX}
                    name="attached-secret"
                    onChange={(event) => onChange(event.target.value)}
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
    );
};
