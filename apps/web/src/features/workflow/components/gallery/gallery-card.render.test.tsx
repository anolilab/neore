// @vitest-environment jsdom

/** A gallery card is a link to the read-only page of its workflow, for the mouse and for the keyboard alike. */
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { lingui, linguiCore } from "@/features/chat/thread/composer-tiptap/composer-tiptap-editor-test-kit";

import type { GalleryWorkflow } from "../../hooks/use-gallery";

vi.mock("@lingui/core/macro", () => linguiCore);
vi.mock("@lingui/react/macro", () => {
    return {
        ...lingui,
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => (value === 1 ? one : other).split("#").join(String(value)),
    };
});

const { default: GalleryCard } = await import("./gallery-card");

afterEach(cleanup);

const workflow: GalleryWorkflow = {
    _id: "gallery_1",
    description: "Draft a storyboard and render each frame.",
    galleryCategory: "video",
    galleryFeatured: false,
    galleryForkCount: 3,
    galleryTags: ["video"],
    galleryViewCount: 40,
    nodeCount: 4,
    title: "Storyboard to clip",
};

/** The real router, in memory: the card's link is resolved and followed as in the app. */
const open = async (card: GalleryWorkflow = workflow) => {
    const root = createRootRoute({ component: Outlet });
    const gallery = createRoute({ component: () => <GalleryCard workflow={card} />, getParentRoute: () => root, path: "/" });
    const published = createRoute({ component: () => <p>The published page</p>, getParentRoute: () => root, path: "/workflow/published/$workflowId" });
    const router = createRouter({ history: createMemoryHistory({ initialEntries: ["/"] }), routeTree: root.addChildren([gallery, published]) });

    await router.load();
    render(<RouterProvider router={router} />);
    await screen.findByRole("link", { name: card.title });

    return router;
};

describe("GalleryCard", () => {
    it("is a link that names the workflow by its id", async () => {
        await open();

        expect(screen.getByRole("link", { name: "Storyboard to clip" }).getAttribute("href")).toBe("/workflow/published/gallery_1");
    });

    it("opens the workflow's page on a click", async () => {
        const router = await open();

        await userEvent.setup().click(screen.getByRole("link", { name: "Storyboard to clip" }));

        expect(await screen.findByText("The published page")).toBeTruthy();
        expect(router.state.location.pathname).toBe("/workflow/published/gallery_1");
    });

    it("is reached with the Tab key and opened with Enter", async () => {
        const router = await open();
        const user = userEvent.setup();

        await user.tab();

        expect(screen.getByRole("link", { name: "Storyboard to clip" }).matches(":focus")).toBe(true);

        await user.keyboard("{Enter}");

        expect(await screen.findByText("The published page")).toBeTruthy();
        expect(router.state.location.pathname).toBe("/workflow/published/gallery_1");
    });
});
