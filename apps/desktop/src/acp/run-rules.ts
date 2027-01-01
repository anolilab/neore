/**
 * The person's rules for a run nobody is there for, as the core holds them (`packages/device-core/src/unattended/grants.rs`). Nothing is judged here. Whatever goes wrong on
 * the way costs the rules and never the run: the request waits for the person.
 */
import type { DeviceCore } from "../device/types";
import type { AllowedRequest, OriginCall, RunCounts, RunRules } from "./origin-prompts";
import type { WorktreeGit } from "./worktree-git";
import { readWorktreeGit } from "./worktree-git";

type RulesCore = Pick<
    DeviceCore,
    "unattendedAllowsAsync" | "unattendedCounts" | "unattendedGitAsync" | "unattendedGitPathAsync" | "unattendedGrantStands" | "unattendedRulesEnd"
>;

export class RunRulesOfCore {
    public constructor(
        private readonly core: () => RulesCore,
        private readonly log: (message: string) => void,
        private readonly readGit: (folder: string, gitPath: string) => Promise<WorktreeGit | undefined> = async (folder, gitPath) =>
            await readWorktreeGit(folder, gitPath),
    ) {}

    /** Hands the core what git says of a session's worktree, where a rule is on for it: before its agent starts (no call), and before its prompt leaves. Never rejects. */
    public async lookAt(sessionId: string, callId: string | null, folder: string): Promise<void> {
        try {
            const core = this.core();
            const gitPath = await core.unattendedGitPathAsync(sessionId);
            const git = gitPath === null ? undefined : await this.readGit(folder, gitPath);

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
            counts: () => {
                try {
                    const counts = this.core().unattendedCounts(callId);

                    return counts === null ? undefined : (JSON.parse(counts) as RunCounts);
                } catch (error) {
                    this.log(`what a run left could not be counted: ${(error as Error).message}`);

                    return undefined;
                }
            },
            end: () => {
                this.core().unattendedRulesEnd(sessionId);
            },
            prepare: async (folder) => {
                await this.lookAt(sessionId, callId, folder);
            },
            stands: () => {
                try {
                    return this.core().unattendedGrantStands(sessionId, callId);
                } catch (error) {
                    this.log(`nobody can say whether a rule still answers, so the request waits: ${(error as Error).message}`);

                    return false;
                }
            },
        };
    }
}
