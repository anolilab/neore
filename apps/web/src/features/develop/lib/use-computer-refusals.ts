import { useLingui } from "@lingui/react/macro";

/** Why an agent on a paired computer did not start, in words for the person. What is too large differs by what was asked, so the caller says it. */
export const useComputerRefusals = () => {
    const { t } = useLingui();

    return {
        busy: t`That computer is busy. Try again in a moment.`,
        folder_mismatch: t`That folder is not offered for this repository on that computer.`,
        no_worktree: t`That computer cannot give the agent a copy of the repository of its own. Update the Neore app on it, or let the agent work in the folder itself.`,
        not_allowed: t`Your organization does not allow agents on your computer.`,
        offline: t`That computer is not online.`,
        out_of_scope: t`That computer may only be used in some projects, and none of them lists this repository. Add the repository to one of them, or change where the computer is offered in its settings.`,
        outdated: t`The Neore app on that computer is out of date. Update it, then try again.`,
        rate_limited: t`Too many requests. Try again in a few minutes.`,
        session_ended: t`That agent session has ended.`,
    };
};
