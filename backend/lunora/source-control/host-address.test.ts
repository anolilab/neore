import { describe, expect, it } from "vitest";

import { parseHostAddress } from "./host-address";

describe(parseHostAddress, () => {
    it.each([
        ["gitlab.com", { basePath: "", origin: "https://gitlab.com" }],
        // A page of the hosted service still names the service.
        ["https://gitlab.com/group/sub/project", { basePath: "", origin: "https://gitlab.com" }],
        [" https://Git.Example.com/ ", { basePath: "", origin: "https://git.example.com" }],
        ["https://git.example.com:8443", { basePath: "", origin: "https://git.example.com:8443" }],
        ["git.example.com:8443/gitlab//", { basePath: "/gitlab", origin: "https://git.example.com:8443" }],
        ["https://example.com/tools/git/?a=1#b", { basePath: "/tools/git", origin: "https://example.com" }],
        // The organization is the server's folder; what is pasted after it is one of its pages.
        ["dev.azure.com/acme", { basePath: "/acme", origin: "https://dev.azure.com" }],
        ["https://dev.azure.com/Acme/My%20Project/_git/app/pullrequest/7?_a=files", { basePath: "/acme", origin: "https://dev.azure.com" }],
        // Both addresses of an organization are one connection.
        ["https://acme.visualstudio.com/DefaultCollection/My%20Project", { basePath: "/acme", origin: "https://dev.azure.com" }],
        // Dots are folded before the folder is read, so it cannot climb out of itself.
        ["https://example.com/a/../b", { basePath: "/b", origin: "https://example.com" }],
    ])("reads %s", (input, expected) => {
        expect(parseHostAddress(input)).toEqual(expected);
    });

    it.each([
        ["", "invalid_address"],
        ["not an address", "invalid_address"],
        ["ssh://git@git.example.com", "invalid_address"],
        ["https://user:secret@git.example.com", "invalid_address"],
        ["https://git.example.com.", "invalid_address"],
        ["https://git.example.com/a%2Fb", "invalid_address"],
        ["https://dev.azure.com", "invalid_address"],
        ["https://dev.azure.com/_git/app", "invalid_address"],
        // eslint-disable-next-line unicorn/prefer-https -- plain http is the case under test
        ["http://git.example.com", "not_https"],
        ["https://localhost", "private_address"],
        ["https://127.0.0.1", "private_address"],
        ["https://2130706433", "private_address"],
        ["https://10.0.0.8:8443/gitlab", "private_address"],
        ["https://169.254.169.254", "private_address"],
        ["https://[::1]", "private_address"],
        ["https://[::ffff:10.0.0.1]", "private_address"],
        ["https://git", "private_address"],
        ["https://git.internal", "private_address"],
    ])("refuses %s as %s", (input, problem) => {
        expect(parseHostAddress(input)).toEqual({ problem });
    });
});
