/**
 * The server `adb` needs, on a port of this computer that every program here can reach. Through it an agent's command that may use the network could
 * command any phone that is plugged in, so it is not to outlive Neore. Left to itself `adb` starts one that nobody owns; here it is a child of this
 * process, and that child is the one thing that is ever ended: a server that was there before, or came after ours was gone, is somebody else's.
 */
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { connect } from "node:net";

import { toolEnvironment } from "./run-tool.js";
import { SimulatorError } from "./simulator-error.js";

const PORT = 5037;
const PROBE_MS = 500;
/** How long a server may take until it answers. */
const PATIENCE = { everyMs: 100, tries: 150 };

/** Whether a server answers now. */
export const hasAdbServer = async (): Promise<boolean> =>
    await new Promise((resolve) => {
        const socket = connect({ host: "127.0.0.1", port: PORT, timeout: PROBE_MS });
        const answer = (isThere: boolean): void => {
            socket.destroy();
            resolve(isThere);
        };

        socket.once("connect", () => answer(true));
        socket.once("error", () => answer(false));
        socket.once("timeout", () => answer(false));
    });

export class AdbServer {
    /** Ours, while it runs. */
    private child: ChildProcess | undefined;

    private starting: Promise<void> | undefined;

    public constructor(
        private readonly adb: () => string | undefined,
        private readonly hasServer: () => Promise<boolean> = hasAdbServer,
        private readonly patience = PATIENCE,
    ) {}

    /** Called before `adb` is: sees to it that a server answers, and rejects when none does. Without one `adb` would leave one of its own behind. */
    public async watch(): Promise<void> {
        this.starting ??= this.start();

        try {
            await this.starting;
        } finally {
            this.starting = undefined;
        }
    }

    /** At quit, which waits for nothing. */
    public stop(): void {
        this.child?.kill();
        this.child = undefined;
    }

    private async start(): Promise<void> {
        if (await this.hasServer()) {
            return;
        }

        this.child ??= this.spawn();

        for (let tries = 0; tries < this.patience.tries && this.child !== undefined; tries += 1) {
            // eslint-disable-next-line no-await-in-loop -- until it answers
            await new Promise((resolve) => {
                setTimeout(resolve, this.patience.everyMs);
            });

            // eslint-disable-next-line no-await-in-loop -- as above
            if (await this.hasServer()) {
                return;
            }
        }

        // Ours may have ended because another one had just taken the port.
        if (await this.hasServer()) {
            return;
        }

        this.stop();

        throw new SimulatorError("The “adb” server does not start, so no emulator can be reached. Is another program using port 5037?");
    }

    private spawn(): ChildProcess | undefined {
        const file = this.adb();

        if (file === undefined) {
            return undefined;
        }

        const child = spawn(file, ["nodaemon", "server"], { cwd: "/", env: toolEnvironment(process.env), stdio: "ignore", windowsHide: true });
        const forget = (): void => {
            if (this.child === child) {
                this.child = undefined;
            }
        };

        child.once("error", forget);
        child.once("exit", forget);

        return child;
    }
}
