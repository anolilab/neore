import { describe, expect, it } from "vitest";

import { shellPolicyChange } from "./shell-policy";

type Shell = Parameters<typeof shellPolicyChange>[0];
type Server = Shell["hosts"][number];

const host = (deviceId: string, over: Partial<Pick<Server, "allowShellNetwork" | "requireShellSandbox">> = {}): Server => ({ allowShellNetwork: false, deviceId, requireShellSandbox: true, ...over } as Server);

const view = (over: Partial<Shell> = {}): Shell => {
    return { hosts: [], requireShellSandbox: true, shellNetwork: "off", ...over };
};

describe("which targets' shell policy a settings update moved", () => {
    it("says nothing for an update that left the shell settings as they were", () => {
        const same = { computer: false, servers: [] };
        const before = view({ hosts: [host("a")] });
        const after = view({ hosts: [host("a")] });

        expect(shellPolicyChange(before, after)).toEqual(same);
    });

    it("sees this computer's sandbox switch and its network tier", () => {
        const moved = { computer: true, servers: [] };

        expect(shellPolicyChange(view(), view({ requireShellSandbox: false }))).toEqual(moved);
        expect(shellPolicyChange(view(), view({ shellNetwork: "dependencies" }))).toEqual(moved);
        expect(shellPolicyChange(view({ shellNetwork: "dependencies" }), view({ shellNetwork: "on" }))).toEqual(moved);
    });

    it("sees a server's own switches, by its id, and not another server's", () => {
        const before = view({ hosts: [host("a"), host("b"), host("c")] });
        const after = view({ hosts: [host("a", { requireShellSandbox: false }), host("b"), host("c", { allowShellNetwork: true })] });

        expect(shellPolicyChange(before, after)).toEqual({ computer: false, servers: ["a", "c"] });
    });

    it("leaves a server that is new or gone to its own end", () => {
        const before = view({ hosts: [host("a")] });
        const after = view({ hosts: [host("b", { requireShellSandbox: false })] });

        expect(shellPolicyChange(before, after)).toEqual({ computer: false, servers: [] });
    });
});
