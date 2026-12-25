/**
 * The server `adb` starts by itself and leaves behind, on a port of this computer that every program here can reach. Through it an agent's command
 * that may use the network could command any phone that is plugged in. So the one that came with Neore goes with Neore; one that was there before
 * is somebody else's, and stays.
 */
import { spawnSync } from "node:child_process";
import { connect } from "node:net";

import { toolEnvironment } from "./run-tool.js";

const PORT = 5037;
const PROBE_MS = 500;
const STOP_MS = 2000;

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
    private isOurs = false;

    public constructor(
        private readonly adb: () => string | undefined,
        private readonly hasServer: () => Promise<boolean> = hasAdbServer,
    ) {}

    /** Called before `adb` is: with no server there, the one it starts is ours. */
    public async watch(): Promise<void> {
        if (!(await this.hasServer())) {
            this.isOurs = true;
        }
    }

    /** At quit, which waits for nothing: so it is done when this returns. */
    public stop(): void {
        const file = this.isOurs ? this.adb() : undefined;

        if (file !== undefined) {
            this.isOurs = false;
            spawnSync(file, ["kill-server"], { cwd: "/", env: toolEnvironment(process.env), stdio: "ignore", timeout: STOP_MS, windowsHide: true });
        }
    }
}
