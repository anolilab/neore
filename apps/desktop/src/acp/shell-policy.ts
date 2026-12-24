/**
 * What a session of Neore's own agent was started under, of the settings that can change while it runs: the shell policy. The agent builds its policy once, at
 * start, from "Require sandbox" and the network tier (a server has the sandbox switch and a yes/no network switch), so a session that outlives a change keeps the old
 * one. This reads two views of the settings and says which targets' policy moved, so the manager can end those sessions.
 */
import type { SettingsView } from "../device/types";

type Shell = Pick<SettingsView, "hosts" | "requireShellSandbox" | "shellNetwork">;

/** What changed between two views: this computer's shell policy, and the servers (by device id) whose own moved. */
export interface ShellPolicyChange {
    computer: boolean;
    servers: string[];
}

/** Compares the shell settings of two views. A server that is in only one of them has no session to end by this (a removed server's ends with its removal). */
export const shellPolicyChange = (before: Shell, after: Shell): ShellPolicyChange => {
    const earlier = new Map(before.hosts.map((host) => [host.deviceId, host]));

    return {
        computer: before.requireShellSandbox !== after.requireShellSandbox || before.shellNetwork !== after.shellNetwork,
        servers: after.hosts
            .filter((host) => {
                const was = earlier.get(host.deviceId);

                return was !== undefined && (was.requireShellSandbox !== host.requireShellSandbox || was.allowShellNetwork !== host.allowShellNetwork);
            })
            .map((host) => host.deviceId),
    };
};
