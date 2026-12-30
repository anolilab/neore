/**
 * The person's rules for a run nobody is there for, as the core holds them (`packages/device-core/src/unattended/grants.rs`). Nothing is judged here. Whatever goes wrong on
 * the way costs the rules and never the run: the request waits for the person.
 */
import type { DeviceCore } from "../device/types";
import type { AllowedRequest, OriginCall, RunRules } from "./origin-prompts";
import type { WorktreeGit } from "./worktree-git";
import { readWorktreeGit } from "./worktree-git";

type RulesCore = Pick<DeviceCore, "unattendedAllowsAsync" | "unattendedGitAsync" | "unattendedReadsGit" | "unattendedRulesEnd">;

export class RunRulesOfCore {
    public constructor(
        private readonly core: () => RulesCore,
        private readonly log: (message: string) => void,
        private readonly readGit: (folder: string) => Promise<WorktreeGit | undefined> = async (folder) => await readWorktreeGit(folder),
    ) {}

    /** Hands the core what git says of a session's worktree, where a rule is on for it: before its agent starts (no call), and before its prompt leaves. Never rejects. */
    public async lookAt(sessionId: string, callId: string | null, folder: string): Promise<void> {
        try {
            const core = this.core();
            const git = core.unattendedReadsGit(sessionId) ? await this.readGit(folder) : undefined;

            if (git !== undefined) {
                await core.unattendedGitAsync(sessionId, callId, git);
            }
        } catch (error) {
            this.log(`a worktree was not looked at for the person's rules: ${(error as Error).message}`);
        }
    }

    /** The rules for the prompt this call brought; none for one of another kind. */
    public of(sessionId: string, { callId, kind }: Pick<OriginCall, "callId" | "kind">): RunRules | undefined {
        if (kind !== "unattended") {
            return undefined;
        }

        return {
            allows: async (params) => {
                try {
                    const allowed = await this.core().unattendedAllowsAsync(sessionId, callId, JSON.stringify(params));

                    return allowed === null ? undefined : (JSON.parse(allowed) as AllowedRequest);
                } catch (error) {
                    this.log(`a request was not judged by the person's rules, so it waits: ${(error as Error).message}`);

                    return undefined;
                }
            },
            end: () => {
                this.core().unattendedRulesEnd(sessionId);
            },
            prepare: async (folder) => {
                await this.lookAt(sessionId, callId, folder);
            },
        };
    }
}
