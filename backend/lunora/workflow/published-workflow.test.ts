/**
 * A published workflow is named in the gallery by its id: the public lists carry no share token, and the page an id opens shows what
 * the page a token opens shows, for a published workflow and for nothing else.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import schema from "../schema";
import { browseGallery, getFeaturedWorkflows, getPublicWorkflow, getPublishedWorkflow } from "./gallery";

const registry = vi.hoisted(() => new Map<string, unknown>());

// `user` is a `.global()` table the harness cannot write: which accounts are closed is set here, as the tasks' tests do.
const closed = vi.hoisted(() => new Set<string>());

vi.mock("../organization-security/access-rows", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../organization-security/access-rows")>()),
        isAccountClosed: async (_context: unknown, userId: string) => closed.has(userId),
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "workflow_gallery", await import("./gallery"));
});

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(() => {
    closed.clear();
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const graph = { edges: [], nodes: [{ data: { prompt: "hello" }, id: "n1", position: { x: 0, y: 0 }, type: "text" }] };

const seed = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (context: any) =>
            await context.db.insert("projects", {
                createdAt: 0,
                galleryCategory: "text",
                galleryPublishedAt: 10,
                isPublic: true,
                projectType: "workflow",
                publicAccessToken: "share-token",
                title: "Published flow",
                userId: "author",
                workflowContent: graph,
                ...fields,
            }),
    );

const byId = async (workflowId: string): Promise<any> => await harness.action(getPublishedWorkflow as never, { workflowId } as never);
const byToken = async (publicAccessToken: string): Promise<any> => await harness.action(getPublicWorkflow as never, { publicAccessToken } as never);

describe("what the public lists carry", () => {
    it("names a card by its id and hands out no share token", async () => {
        const id = await seed({ galleryFeatured: true });

        const browsed = (await harness.query(browseGallery as never, {} as never)) as { page: Record<string, unknown>[] };
        const featured = (await harness.query(getFeaturedWorkflows as never, {} as never)) as Record<string, unknown>[];

        for (const card of [...browsed.page, ...featured]) {
            expect(card).toMatchObject({ _id: id });
            expect(card).not.toHaveProperty("publicAccessToken");
        }

        expect(browsed.page).toHaveLength(1);
        expect(featured).toHaveLength(1);
    });
});

describe("getPublishedWorkflow", () => {
    it("shows the page a token shows, no more, for a published workflow", async () => {
        const id = await seed();

        const viaId = await byId(id);

        expect(viaId).toEqual(await byToken("share-token"));
        expect(viaId).toMatchObject({ _id: id, title: "Published flow" });
        expect(viaId).not.toHaveProperty("userId");
        expect(viaId).not.toHaveProperty("publicAccessToken");
    });

    it("answers nothing for a workflow that is not published, is not a workflow, or is not there", async () => {
        const unpublished = await seed({ isPublic: false });
        const chatProject = await seed({ projectType: "chat" });

        for (const workflowId of [unpublished, chatProject, "no-such-project", "", "../etc", "0000"]) {
            await expect(byId(workflowId), workflowId).resolves.toBeNull();
        }
    });

    it("closes with an unpublish and opens again with the same address on a new publish, while an old token stays dead", async () => {
        const id = await seed();

        await expect(byId(id)).resolves.toMatchObject({ _id: id });

        await harness.run(async (context: any) => await context.db.patch("projects", id, { isPublic: false }));

        await expect(byId(id)).resolves.toBeNull();
        await expect(byToken("share-token")).resolves.toBeNull();

        await harness.run(async (context: any) => await context.db.patch("projects", id, { isPublic: true, publicAccessToken: "new-token" }));

        await expect(byId(id)).resolves.toMatchObject({ _id: id });
        await expect(byToken("share-token")).resolves.toBeNull();
        await expect(byToken("new-token")).resolves.toMatchObject({ _id: id });
    });
});

describe("a workflow of an account that is closed or suspended", () => {
    it("is not shown by id or by token, and is shown again when the account is open", async () => {
        const id = await seed();

        closed.add("author");

        await expect(byId(id)).resolves.toBeNull();
        await expect(byToken("share-token")).resolves.toBeNull();

        closed.clear();

        await expect(byId(id)).resolves.toMatchObject({ _id: id });
        await expect(byToken("share-token")).resolves.toMatchObject({ _id: id });
    });
});
