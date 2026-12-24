import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FindResult } from "../lib/find-local-servers";
import LocalServerFinder from "./local-server-finder";

const findLocalServers = vi.hoisted(() => vi.fn<() => Promise<FindResult>>());

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ value }: { value: number }) => `${value} models`,
        useLingui: () => {
            return { i18n: { _: () => "described" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("../lib/find-local-servers", () => {
    return { findLocalServers };
});

vi.mock("../lib/local-errors", () => {
    return { describeLocalError: () => "described" };
});

const NOTHING_ANSWERED = /No model server answered/u;
const ollama = { baseUrl: "http://localhost:11434/v1", models: ["llama3.2:3b", "qwen3:8b"], name: "Ollama" };

const setup = async (result: FindResult, addedUrls: string[] = []) => {
    findLocalServers.mockResolvedValue(result);

    const onAdd = vi.fn(async () => undefined);
    const onMakeDefault = vi.fn(async () => undefined);

    render(
        <QueryClientProvider client={new QueryClient()}>
            <LocalServerFinder addedUrls={new Set(addedUrls)} onAdd={onAdd} onMakeDefault={onMakeDefault} />
        </QueryClientProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Find servers on this computer" }));

    return { onAdd, onMakeDefault };
};

beforeEach(() => {
    findLocalServers.mockReset();
});

describe(LocalServerFinder, () => {
    it("searches only when asked, then adds a server or starts new chats on one of its models", async () => {
        const { onAdd, onMakeDefault } = await setup({ blocked: [], found: [ollama] });

        expect(findLocalServers).toHaveBeenCalledTimes(1);
        await userEvent.click(await screen.findByRole("button", { name: "Add" }));
        expect(onAdd).toHaveBeenCalledWith(ollama);
        await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Use for new chats" }).disabled).toBe(false));
        await userEvent.click(screen.getByRole("button", { name: "Use for new chats" }));
        expect(onMakeDefault).toHaveBeenCalledWith(ollama, "llama3.2:3b");
    });

    it("offers a server that already has an endpoint as the default only", async () => {
        await setup({ blocked: [], found: [ollama] }, [ollama.baseUrl]);

        const added = await screen.findByRole<HTMLButtonElement>("button", { name: "Added" });

        expect(added.disabled).toBe(true);
        expect(screen.getByRole<HTMLButtonElement>("button", { name: "Use for new chats" }).disabled).toBe(false);
    });

    it("says why a server that is there refused, and not that nothing answered", async () => {
        await setup({ blocked: [{ baseUrl: "http://localhost:1234/v1", info: { kind: "cors" }, name: "LM Studio" }], found: [] });

        await waitFor(() => expect(screen.getByRole("status").textContent).toContain("LM Studio: described"));
        expect(screen.queryByText(NOTHING_ANSWERED)).toBeNull();
    });
});
