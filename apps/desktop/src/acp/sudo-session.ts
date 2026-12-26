/**
 * Ties an agent's `sudo` session in the core to the agent's own process. The core gives each agent it starts a session of its own,
 * under which a password the person let the chat keep is held (`packages/device-core/src/sudo.rs`): only what that process starts may
 * use it, and once the process is gone, nothing may.
 */
import type { AgentProcess, Spawner } from "./process";

/** The session's id in the agent's environment. The password itself is never in it. */
const SESSION = "NEORE_SUDO_SESSION";

export const withSudoSession
    = (spawn: Spawner, core: { sudoSessionEnded: (session: string) => void; sudoSessionStarted: (session: string, pid: number) => void }): Spawner =>
        (plan, ...rest) => {
            const session = plan.env[SESSION];
            const end = (): void => {
                if (session !== undefined) {
                    core.sudoSessionEnded(session);
                }
            };
            const endWith = async (child: AgentProcess): Promise<void> => {
                try {
                    await child.gone;
                } finally {
                    end();
                }
            };

            try {
                const child = spawn(plan, ...rest);

                if (session !== undefined && child.pid !== undefined) {
                    core.sudoSessionStarted(session, child.pid);
                }

                void endWith(child);

                return child;
            } catch (error) {
                end();

                throw error;
            }
        };
