"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { CircleNotchIcon, MagnifyingGlassIcon, WarningIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { useState } from "react";

import type { FoundServer } from "../lib/find-local-servers";
import { findLocalServers } from "../lib/find-local-servers";
import { describeLocalError } from "../lib/local-errors";
import { endpointKey, isNetworkServer } from "../lib/network-servers";

interface LocalServerFinderProps {
    /** Addresses that already have an endpoint, by `endpointKey`. */
    addedUrls: ReadonlySet<string>;
    onAdd: (server: FoundServer) => Promise<void>;
    /** Starts new chats on `modelId` of this server, adding the server first when it has no endpoint yet. */
    onMakeDefault: (server: FoundServer, modelId: string) => Promise<void>;
}

const FoundServerRow: FC<Pick<LocalServerFinderProps, "onAdd" | "onMakeDefault"> & { isAdded: boolean; server: FoundServer }> = ({
    isAdded,
    onAdd,
    onMakeDefault,
    server,
}) => {
    const { t } = useLingui();
    const [modelId, setModelId] = useState(server.models[0]);
    const { isPending, mutate: run } = useMutation({ mutationFn: async (action: () => Promise<void>) => await action() });

    return (
        <li className="space-y-2 px-3 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                    <p className="text-sm font-medium">{server.name}</p>
                    <p className="text-muted-foreground font-mono text-xs">
                        {isNetworkServer(server.baseUrl) ? t`On your network, through this app` : server.baseUrl}
                    </p>
                </div>
                <Button
                    disabled={isAdded || isPending || server.models.length === 0}
                    onClick={() => run(async () => await onAdd(server))}
                    size="sm"
                    type="button"
                >
                    {isAdded ? t`Added` : t`Add`}
                </Button>
            </div>
            {server.models.length === 0 ? (
                <p className="text-muted-foreground text-xs">{t`The server lists no models yet — pull or load one first`}</p>
            ) : (
                <div className="flex flex-wrap items-center gap-2">
                    <Select<string> onValueChange={(value) => setModelId(value ?? server.models[0])} value={modelId ?? null}>
                        <SelectTrigger aria-label={t`Model on ${server.name}`} className="w-56 max-w-full">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="max-h-64">
                            {server.models.map((model) => (
                                <SelectItem key={model} value={model}>
                                    {model}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <Button
                        disabled={isPending || modelId === undefined}
                        onClick={() => {
                            if (modelId !== undefined) {
                                run(async () => await onMakeDefault(server, modelId));
                            }
                        }}
                        size="sm"
                        type="button"
                        variant="outline"
                    >
                        {t`Use for new chats`}
                    </Button>
                    <span className="text-muted-foreground text-xs">
                        <Plural one="# model" other="# models" value={server.models.length} />
                    </span>
                </div>
            )}
        </li>
    );
};

/** One button that looks for Ollama, LM Studio and the other usual servers on this computer, and adds what it finds. */
const LocalServerFinder: FC<LocalServerFinderProps> = ({ addedUrls, onAdd, onMakeDefault }) => {
    const { i18n, t } = useLingui();
    const { data: result, isPending, mutate: search } = useMutation({ mutationFn: async () => await findLocalServers() });
    const isEmpty = result !== undefined && !result.problem && result.found.length === 0 && result.blocked.length === 0;

    return (
        <div className="space-y-3 py-3">
            <Button disabled={isPending} onClick={() => search()} size="sm" type="button" variant="outline">
                {isPending ? (
                    <CircleNotchIcon aria-hidden="true" className="mr-1 size-4 animate-spin" />
                ) : (
                    <MagnifyingGlassIcon aria-hidden="true" className="mr-1 size-4" />
                )}
                {t`Find servers on this computer`}
            </Button>

            <div aria-live="polite" className="space-y-2" role="status">
                {isEmpty && (
                    <p className="text-muted-foreground text-xs">
                        {t`No model server answered. Start Ollama, LM Studio or llama.cpp and search again, or add an endpoint with its address.`}
                    </p>
                )}
                {result?.problem && <p className="text-destructive text-xs">{i18n._(describeLocalError(result.problem))}</p>}
                {result?.blocked.map((server) => (
                    <p className="text-attention flex items-start gap-2 text-xs" key={server.baseUrl}>
                        <WarningIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                        <span>
                            <span className="font-medium">{server.name}</span>: {i18n._(describeLocalError(server.info))}
                        </span>
                    </p>
                ))}
            </div>

            {result && result.found.length > 0 && (
                <ul aria-label={t`Servers found on this computer`} className="divide-y rounded-md border">
                    {result.found.map((server) => (
                        <FoundServerRow
                            isAdded={addedUrls.has(endpointKey(server.baseUrl))}
                            key={server.baseUrl}
                            onAdd={onAdd}
                            onMakeDefault={onMakeDefault}
                            server={server}
                        />
                    ))}
                </ul>
            )}
        </div>
    );
};

export default LocalServerFinder;
