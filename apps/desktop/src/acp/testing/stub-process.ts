/** A process that runs until the test ends it or it is killed, for code that only waits for one. */
import { PassThrough } from "node:stream";

import { vi } from "vitest";

import type { AgentProcess, Spawner } from "../process";

export const stubProcess = () => {
    let settle: (end: { code: number | null; signal: string | null }) => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        settle = resolve;
    });
    const stdout = new PassThrough();
    const exit = (code: number | null): void => {
        stdout.end();
        settle({ code, signal: code === null ? "SIGKILL" : null });
    };
    const child = {
        exited,
        gone: exited,
        killNow: vi.fn(() => exit(null)),
        pid: 1,
        scrub: (text: string) => text,
        secretLength: 0,
        stderrTail: () => "",
        stdin: new PassThrough(),
        stdout,
        stop: vi.fn(async () => exit(null)),
    } satisfies AgentProcess;

    return { child, exit, spawn: vi.fn<Spawner>(() => child) };
};
