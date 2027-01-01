"use client";

import { useLingui } from "@lingui/react/macro";
import { isServerChoiceKey } from "@neore/backend/bots/tool-selectors";
import type { Id } from "@neore/backend/dataModel";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";

import { useToolCatalog } from "@/features/settings/components/chat/bot-tool-selection";
import { useCRPC } from "@/lib/lunora/crpc";

import ProjectChoiceFieldset, { useChoiceSaveError } from "./project-choice-fieldset";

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
    const onError = useChoiceSaveError();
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
    // A read that failed is shown as that, never as the default: the stored choice may be a list, or none at all.
    const loadFailed = choice.isError || catalog.serversState === "error";
    const loading = choice.isPending || catalog.serversState === "loading";

    const retry = () => {
        if (choice.isError) {
            void choice.refetch();
        }

        catalog.retryServers?.();
    };

    return (
        <ProjectChoiceFieldset
            choosable={choosable}
            items={offered.map((server) => {
                return {
                    key: server.key,
                    name: server.name,
                    ...(isShared(server.key) && {
                        disabled: true,
                        note: t`Shares its address with another of your servers, so it cannot be chosen on its own. Give it an address of its own to choose it.`,
                    }),
                };
            })}
            loadFailed={loadFailed}
            loading={loading}
            onChange={(serverKeys) => {
                save.mutate({ ...args, serverKeys }, { onError });
            }}
            onRetry={retry}
            shown={shown}
            text={{
                all: t`Every server and app, including ones I add later`,
                description: t`Choose which of your MCP servers and connected apps the chats in this project can use. This is your own choice, and no one else sees it. It can only narrow what a chat uses.`,
                empty: t`You have no MCP servers or connected apps yet. Chats in this project use none.`,
                later: t`A server or app you add later is left out until you tick it here.`,
                legend: t`Tools for this project`,
                title: t`Servers and apps for this project`,
            }}
        />
    );
};

export default ProjectToolsOption;
