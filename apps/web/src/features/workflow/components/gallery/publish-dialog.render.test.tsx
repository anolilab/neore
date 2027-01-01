// @vitest-environment jsdom

/** The publish dialog shows its owner the link of a published workflow, to copy, and shows none for one that is not published. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { lingui, linguiCore } from "@/features/chat/thread/composer-tiptap/composer-tiptap-editor-test-kit";

const calls = vi.hoisted(() => {
    return { publish: vi.fn(), showError: vi.fn(), unpublish: vi.fn(), update: vi.fn() };
});

vi.mock("@/lib/toast", () => {
    return { showError: calls.showError };
});
vi.mock("@lingui/core/macro", () => linguiCore);
vi.mock("@lingui/react/macro", () => {
    return { ...lingui, Trans: ({ children }: { children: unknown }) => children };
});
vi.mock("../../hooks/use-gallery", () => {
    return {
        usePublishWorkflow: () => {
            return { isPending: false, mutateAsync: calls.publish };
        },
        useUnpublishWorkflow: () => {
            return { isPending: false, mutateAsync: calls.unpublish };
        },
        useUpdateGalleryMeta: () => {
            return { isPending: false, mutateAsync: calls.update };
        },
    };
});

const { default: PublishDialog } = await import("./publish-dialog");

const PROJECT_ID = "project_1";
const LINK = `${globalThis.location.origin}/workflow/published/${PROJECT_ID}`;

beforeEach(() => {
    calls.publish.mockResolvedValue({ publicAccessToken: "token" });
    calls.unpublish.mockResolvedValue({ success: true });
    calls.update.mockResolvedValue({ success: true });
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const linkField = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Link to this workflow" });

const open = async (isPublished: boolean) => {
    const user = userEvent.setup();
    const view = render(<PublishDialog isPublished={isPublished} projectId={PROJECT_ID} />);

    await user.click(screen.getByRole("button", { name: isPublished ? "Published" : "Publish" }));
    await screen.findByRole("dialog");

    return { user, view };
};

describe("the link in the publish dialog", () => {
    it("shows no link for a workflow that is not published", async () => {
        await open(false);

        expect(screen.queryByRole("textbox", { name: "Link to this workflow" })).toBeNull();
    });

    it("shows the link, with a button to copy it, when the dialog of a published workflow is opened", async () => {
        const { user } = await open(true);
        const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();

        expect(linkField().value).toBe(LINK);

        await user.click(screen.getByRole("button", { name: "Copy to clipboard" }));

        expect(writeText).toHaveBeenCalledWith(LINK);
    });

    it("shows the link as soon as it is published, and keeps the dialog open on it", async () => {
        const { user } = await open(false);

        await user.click(screen.getByRole("button", { name: "Publish to Gallery" }));

        await screen.findByRole("textbox", { name: "Link to this workflow" });
        expect(linkField().value).toBe(LINK);
        expect(screen.getByRole("dialog")).toBeTruthy();
    });

    it("still shows the link when saving the description after the publish fails", async () => {
        calls.update.mockRejectedValue(new Error("nope"));
        const { user } = await open(false);

        await user.type(screen.getByPlaceholderText("Describe what this workflow does..."), "What it does");
        await user.click(screen.getByRole("button", { name: "Publish to Gallery" }));

        await screen.findByRole("textbox", { name: "Link to this workflow" });
        expect(linkField().value).toBe(LINK);
        expect(calls.showError).toHaveBeenCalledWith(expect.objectContaining({ message: "nope" }));
    });

    it("takes the link away with an unpublish", async () => {
        const { user, view } = await open(true);

        await user.click(screen.getByRole("button", { name: "Unpublish" }));

        expect(calls.unpublish).toHaveBeenCalledWith({ projectId: PROJECT_ID });

        view.rerender(<PublishDialog isPublished={false} projectId={PROJECT_ID} />);
        await user.click(screen.getByRole("button", { name: "Publish" }));
        await screen.findByRole("dialog");

        expect(screen.queryByRole("textbox", { name: "Link to this workflow" })).toBeNull();
    });
});
