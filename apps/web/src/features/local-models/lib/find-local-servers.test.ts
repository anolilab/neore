import { describe, expect, it, vi } from "vitest";

import { findLocalServers } from "./find-local-servers";
import type { LocalErrorKind } from "./local-errors";

const refused = async () => {
    throw new TypeError("Failed to fetch");
};
const diagnoseAs =
    (kinds: Partial<Record<number, LocalErrorKind>>) =>
    async (_error: unknown, url: string): Promise<{ kind: LocalErrorKind }> => {
        return { kind: kinds[Number(new URL(url).port)] ?? "unreachable" };
    };

describe(findLocalServers, () => {
    it("lists the servers that answer with their chat models, asks loopback only and sends no key", async () => {
        const fetchImpl = vi.fn(async (url: string, _init?: RequestInit) =>
            url.includes(":11434/") ? Response.json({ data: [{ id: "llama3.2:3b" }, { id: "nomic-embed-text" }] }) : await refused(),
        );
        const result = await findLocalServers(fetchImpl as never, diagnoseAs({}));

        expect(result).toStrictEqual({ blocked: [], found: [{ baseUrl: "http://localhost:11434/v1", models: ["llama3.2:3b"], name: "Ollama" }] });
        expect(fetchImpl.mock.calls.every(([url]) => new URL(url).hostname === "localhost")).toBe(true);
        expect(fetchImpl.mock.calls.every(([, init]) => !new Headers(init?.headers).has("authorization"))).toBe(true);
    });

    it("names a model server that refuses this site, and not a development server on a shared port", async () => {
        const result = await findLocalServers(refused as never, diagnoseAs({ 1234: "cors", 8080: "cors" }));

        expect(result.blocked.map(({ name }) => name)).toStrictEqual(["LM Studio"]);
    });

    it("reports the browser's own refusal once instead of an empty search", async () => {
        const result = await findLocalServers(refused as never, async () => {
            return { kind: "permission-denied" };
        });

        expect(result).toStrictEqual({ blocked: [], found: [], problem: { kind: "permission-denied" } });
    });
});
