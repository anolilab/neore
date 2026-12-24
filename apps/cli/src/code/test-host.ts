import type { CodeHost } from "./process";

/** A `CodeHost` for tests that never start an agent. */
export const unusedCodeHost: CodeHost = {
    after: () => () => {},
    cwd: "/",
    exists: () => false,
    onInterrupt: () => () => {},
    platform: "linux",
    startAgent: () => {
        throw new Error("this test starts no agent");
    },
    stdoutClosed: new AbortController().signal,
};
