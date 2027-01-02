"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

/** What a run on the person's computer does not know and does not have, and who may set one up. */
const TaskComputerNotes: FC = () => {
    const { t } = useLingui();

    return (
        <ul className="text-muted-foreground list-disc space-y-1 pl-4 text-xs">
            <li>{t`Each run starts a new chat and does not know the earlier ones. Write what it needs into the instructions.`}</li>
            <li>
                {t`It works in its own copy of the project (a git worktree), without the project's own skills, commands, servers and hooks. The agent is told to read CLAUDE.md and AGENTS.md itself.`}
            </li>
            <li>
                {t`What it asks for waits for you in the Neore window on that computer, unless you ticked a rule for it there. A question of its own you can answer in its chat too. When nobody answers in time the run is stopped, and its chat can go on.`}
            </li>
            <li>{t`Some commands run without a question. Claude Code runs some that only read. Codex runs any that changes nothing and needs no network, which can read whatever your account can read, and it works without web search in such a run. A Codex “allow” rule runs its command with no sandbox at all.`}</li>
            <li>{t`What the agent's own settings on that computer allow, it does without asking, and Neore cannot see those rules.`}</li>
            <li>{t`Only you can set up, change or start such a task, signed in to the Neore app.`}</li>
        </ul>
    );
};

export default TaskComputerNotes;
