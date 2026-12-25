"use client";

import { useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";

import type { BoardTask } from "../lib/task-board";

/** What a recurring task looks at before each run, when it last looked, and whether one of them has been unreadable for several runs. */
const TaskCheckFirst = ({ task }: { task: Pick<BoardTask, "precheck" | "precheckLookedAt" | "precheckUnreadable"> }) => {
    const { i18n, t } = useLingui();

    if (!task.precheck) {
        return null;
    }

    const lookedAt = task.precheckLookedAt === null ? undefined : i18n.date(new Date(task.precheckLookedAt), { dateStyle: "medium", timeStyle: "short" });

    return (
        <div>
            <dt className="text-xs font-medium">{t`Checks first`}</dt>
            <dd className="text-muted-foreground space-y-1">
                <ul className="space-y-0.5">
                    {task.precheck.sources.map((source) =>
                        source.kind === "page" ? (
                            <li className="break-all" key={`${source.url} ${source.selector ?? ""}`}>
                                {source.url}
                                {source.selector && <span className="font-mono"> {source.selector}</span>}
                            </li>
                        ) : (
                            <li key={source.threadId}>
                                <Link className="text-primary-text hover:underline" params={{ threadId: source.threadId }} to="/chat/$threadId">
                                    {t`A chat`}
                                </Link>
                            </li>
                        ),
                    )}
                </ul>
                <p>{lookedAt === undefined ? t`Not looked at yet` : t`Last looked: ${lookedAt}`}</p>
                {task.precheckUnreadable && (
                    <p className="text-destructive">
                        {t`One of these could not be read several times in a row. The task still runs without it: fix or remove it in the task's form.`}
                    </p>
                )}
            </dd>
        </div>
    );
};

export default TaskCheckFirst;
