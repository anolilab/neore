import { i18n } from "@lingui/core";
import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";
import { pressable } from "@/storybook/play";

import PullRequestFixes from "./pull-request-fixes";

type OpenStatus = Extract<ReturnOf<typeof api.source_control.pr_status.getPullRequestStatus>, { state: "open" }>;

const STATUS: OpenStatus = {
    baseBranch: "main",
    changeRequests: [{ authorLogin: "grace", body: "Split the cache from the hook.", bodyTruncated: false }],
    changeRequestsMore: 0,
    conflicting: false,
    failingChecks: ["unit tests (ubuntu)"],
    failingChecksMore: 0,
    headBranch: "feat/titles",
    headSha: "9f2c1d7e4b6a8c0d1e2f3a4b5c6d7e8f9a0b1c2d",
    hostLabel: "Git host",
    mergeUnknown: false,
    number: 482,
    requestNoun: "pull request",
    repository: "git.example.com/acme/storefront",
    state: "open",
    status: "ok",
    title: "Cache thread titles",
    unlistedChecks: 0,
    unresolvedDiscussions: [
        {
            authorLogin: "mira-hoffmann",
            body: "Does this also cover archived threads? They keep their titles in the search results.",
            bodyTruncated: false,
            canReply: true,
            canResolve: true,
            commentId: "d1:1",
            id: "d1",
            replies: 1,
        },
    ],
    unresolvedDiscussionsMore: 2,
    unresolvedDiscussionsUnread: false,
    url: "https://git.example.com/acme/storefront/-/merge_requests/482",
};

/** What blocks a pull request linked to a chat: here a failing check, a review, and comments nobody has resolved. */
const meta = {
    args: { address: { number: 482, repository: "git.example.com/acme/storefront" }, threadId: "thread-1" },
    beforeEach: async () => {
        // The prompt is worded through the global Lingui instance, which the story's providers leave alone.
        const locale = "en";
        const { messages } = (await import(`../../../locales/${locale}/messages.po`)) as { messages: Record<string, string> };

        i18n.loadAndActivate({ locale, messages });
    },
    component: PullRequestFixes,
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), lunora(api.source_control.pr_status.getPullRequestStatus, STATUS)) } } },
    title: "Develop/Pull request problems",
} satisfies Meta<typeof PullRequestFixes>;

export default meta;

type Story = StoryObj<typeof meta>;

export const UnresolvedComments: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await pressable(canvas, "Problems on git.example.com/acme/storefront#482: 2"));

        // The list is portalled out of the canvas.
        const list = await screen.findByRole("list", { name: "Unresolved comments" });

        await waitFor(() => expect(list).toBeVisible());
        await expect(screen.getByRole("button", { name: "Resolve" })).toBeVisible();
    },
};
