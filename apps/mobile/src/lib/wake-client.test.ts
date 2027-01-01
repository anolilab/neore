import { createInMemoryPersistence, createInMemoryQueryCache, LunoraClient } from "@lunora/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { wakeConnections } from "./wake-client";

describe(wakeConnections, () => {
    const clients: LunoraClient[] = [];

    afterEach(() => {
        for (const client of clients) {
            client.close();
        }

        clients.length = 0;
    });

    it("runs the live client's own wake, which the installed client still has", () => {
        const client = new LunoraClient({ persistence: createInMemoryPersistence(), queryCache: createInMemoryQueryCache(), url: "http://localhost:1" });

        clients.push(client);

        const wake = vi.spyOn(client as unknown as { wakeConnections: () => void }, "wakeConnections");

        wakeConnections(client);

        expect(wake).toHaveBeenCalledOnce();
    });

    it("does nothing for a client without one", () => {
        expect(() => wakeConnections({} as LunoraClient)).not.toThrow();
    });
});
