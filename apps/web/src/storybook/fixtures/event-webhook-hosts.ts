import { api } from "@neore/backend/api";

import { DAY, STORY_NOW as NOW } from "../clock";
import type { LunoraFixture } from "../lunora";
import { lunora, onStoryReset } from "../lunora";

/**
 * The owner's approved callback hosts (the Events webhook settings card). Keeps its own copy of the list, so an add or a remove
 * shows in the next read.
 */
export const eventWebhookHostsFixtures = (
    hosts: { createdAt: number; host: string }[] = [{ createdAt: NOW - 20 * DAY, host: "hooks.example.com" }],
): LunoraFixture[] => {
    let current = [...hosts];

    onStoryReset(() => {
        current = [...hosts];
    });

    return [
        lunora(api.auth.event_webhook_hosts.listEventWebhookHosts, () => ({ continueCursor: null, hosts: current, isDone: true })),
        lunora(api.auth.event_webhook_hosts.addEventWebhookHost, ({ host }) => {
            const normalized = host.trim().toLowerCase();

            if (!current.some((row) => row.host === normalized)) {
                current = [...current, { createdAt: NOW, host: normalized }];
            }

            return { host: normalized };
        }),
        lunora(api.auth.event_webhook_hosts.removeEventWebhookHost, ({ host }) => {
            const removed = current.some((row) => row.host === host);

            current = current.filter((row) => row.host !== host);

            return { removed };
        }),
    ];
};
