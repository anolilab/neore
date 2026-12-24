"use client";

import { useLingui } from "@lingui/react/macro";
import { isServerChoiceKey } from "@neore/backend/bots/tool-selectors";
import type { Id } from "@neore/backend/dataModel";
import { PROJECT_TOOL_CHOICE_FULL } from "@neore/backend/projects/tool-choice-rules";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Label } from "@neore/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useId } from "react";
import { toast } from "sonner";

import { useToolCatalog } from "@/features/settings/components/chat/bot-tool-selection";
import { useCRPC } from "@/lib/lunora/crpc";

/**
 * Which MCP servers and connected apps the chats of this project use: the signed-in person's own choice, saved as it changes, in a
 * shared project too (no one else sees it). "Every server" is no choice, and a server added later joins it; "Only these" names the
 * servers by their address or slug, so a rename keeps matching, and a server added later is left out until it is ticked here. It only
 * narrows: a bot's tools and the composer's pick narrow further, and nothing here lets a server in that they would leave out.
 */
const ProjectToolsOption: FC<{ projectId: string }> = ({ projectId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const baseId = useId();
    const catalog = useToolCatalog();
    const args = { projectId: projectId as Id<"projects"> };
    const choice = useQuery(crpc.projects.tool_choice.getProjectToolChoice.queryOptions(args, { live: false }));
    // The refetch is part of the mutation (its own `onSettled` is awaited before the mutation settles), so the list being saved stays
    // the one shown until the answer is read again: a second change in that window is built on it, never on the list before the first.
    const save = useMutation(
        crpc.projects.tool_choice.setProjectToolChoice.mutationOptions({
            onSettled: async () => {
                await queryClient.invalidateQueries({ queryKey: crpc.projects.tool_choice.getProjectToolChoice.queryKey(args) });
            },
        }),
    );
    // The servers a run could use: the ones the person added and the connected apps. A computer is not a server here. Every one is
    // listed, a server sharing its address with another among them too: a key cannot name one of two, so a choice keeps neither, and
    // such a row shows that instead of hiding.
    const offered = catalog.servers.filter((server) => isServerChoiceKey(server.key) && server.disconnected !== true);
    const keyCounts = new Map<string, number>();

    for (const server of catalog.servers) {
        keyCounts.set(server.key, (keyCounts.get(server.key) ?? 0) + 1);
    }

    const isShared = (key: string): boolean => (keyCounts.get(key) ?? 0) > 1;
    const choosable = offered.filter((server) => !isShared(server.key)).map((server) => server.key);
    const saved = choice.data ?? null;
    // The saved value until a change is on its way, then the one being saved: the controls never flip back and forth under the finger.
    const shown = save.isPending ? save.variables.serverKeys : saved;
    const only = shown !== null;
    // A read that failed is shown as that, never as the default: the stored choice may be a list, or none at all.
    const loadFailed = choice.isError || catalog.serversState === "error";
    const loading = choice.isPending || catalog.serversState === "loading";

    const change = (serverKeys: string[] | null) => {
        save.mutate(
            { ...args, serverKeys },
            {
                onError: (error) => {
                    const code = (error as { data?: { code?: unknown } } | null)?.data?.code;

                    toast.error(
                        code === PROJECT_TOOL_CHOICE_FULL
                            ? t`Too many projects have a choice. Reset it in one first.`
                            : t`The change was not saved. Try again.`,
                    );
                },
            },
        );
    };

    const retry = () => {
        if (choice.isError) {
            void choice.refetch();
        }

        catalog.retryServers?.();
    };

    const toggle = (key: string, on: boolean) => {
        const current = shown ?? [];

        change(on ? [...current, key] : current.filter((entry) => entry !== key));
    };

    return (
        <fieldset className="border-border/50 space-y-3 border-t pt-5" disabled={loading}>
            <legend className="sr-only">{t`Tools for this project`}</legend>
            <div className="space-y-1">
                <p className="text-sm font-medium" id={`${baseId}-title`}>
                    {t`Servers and apps for this project`}
                </p>
                <p className="text-muted-foreground text-xs" id={`${baseId}-description`}>
                    {t`Choose which of your MCP servers and connected apps the chats in this project can use. This is your own choice, and no one else sees it. It can only narrow what a chat uses.`}
                </p>
            </div>
            {loadFailed && (
                <div className="flex items-center justify-between gap-3" role="alert">
                    <p className="text-destructive text-xs">{t`Your choice for this project could not be loaded.`}</p>
                    <Button onClick={retry} size="sm" type="button" variant="outline">
                        {t`Try again`}
                    </Button>
                </div>
            )}
            {!loadFailed && (
                <RadioGroup
                    aria-describedby={`${baseId}-description`}
                    aria-labelledby={`${baseId}-title`}
                    onValueChange={(value: unknown) => {
                        change(value === "all" ? null : choosable);
                    }}
                    value={only ? "only" : "all"}
                >
                    <div className="flex items-center gap-2">
                        <RadioGroupItem id={`${baseId}-all`} value="all" />
                        <Label htmlFor={`${baseId}-all`}>{t`Every server and app, including ones I add later`}</Label>
                    </div>
                    <div className="flex items-center gap-2">
                        <RadioGroupItem id={`${baseId}-only`} value="only" />
                        <Label htmlFor={`${baseId}-only`}>{t`Only the ones I tick below`}</Label>
                    </div>
                </RadioGroup>
            )}
            {!loadFailed && only && (
                <div className="space-y-2 pl-6">
                    {offered.length === 0 && (
                        <p className="text-muted-foreground text-xs">{t`You have no MCP servers or connected apps yet. Chats in this project use none.`}</p>
                    )}
                    {offered.map((server, index) => {
                        const id = `${baseId}-${String(index)}`;
                        const shared = isShared(server.key);

                        return (
                            <div className="space-y-0.5" key={id}>
                                <div className="flex items-center gap-2">
                                    <Checkbox
                                        aria-describedby={shared ? `${id}-shared` : undefined}
                                        checked={!shared && shown.includes(server.key)}
                                        disabled={shared}
                                        id={id}
                                        onCheckedChange={(on: boolean) => toggle(server.key, on)}
                                    />
                                    <Label htmlFor={id}>{server.name}</Label>
                                </div>
                                {shared && (
                                    <p className="text-muted-foreground pl-6 text-xs" id={`${id}-shared`}>
                                        {t`Shares its address with another of your servers, so it cannot be chosen on its own. Give it an address of its own to choose it.`}
                                    </p>
                                )}
                            </div>
                        );
                    })}
                    {offered.length > 0 && (
                        <p className="text-muted-foreground text-xs">{t`A server or app you add later is left out until you tick it here.`}</p>
                    )}
                </div>
            )}
        </fieldset>
    );
};

export default ProjectToolsOption;
