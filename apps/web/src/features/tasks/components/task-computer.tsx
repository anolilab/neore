"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import { FEW_PLACES } from "@neore/backend/acp/run-facts";
import { LaptopIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { BoardTask, TaskRun } from "../lib/task-board";

type ComputerAgent = NonNullable<BoardTask["computerAgent"]>;
type ComputerRun = NonNullable<BoardTask["computerRun"]>;

/** Where the run under way stands on its computer. */
const RunState: FC<{ agent: ComputerAgent; run: ComputerRun }> = ({ agent: { deviceName }, run }) => {
    const { i18n, t } = useLingui();

    if (run.state === "running") {
        return t`At work on ${deviceName}`;
    }

    const until = i18n.date(new Date(run.until), { timeStyle: "short" });

    if (run.state === "waiting_for_person") {
        return (
            <span className="text-warning-foreground font-medium">
                {run.answerIn === "chat"
                    ? t`Has a question for you. Answer it in its chat or in the Neore window on ${deviceName}, until ${until}`
                    : t`Waits for your answer in the Neore window on ${deviceName}, until ${until}`}
            </span>
        );
    }

    return run.reason === "computer_offline"
        ? t`Waits until ${until} for ${deviceName} to come online`
        : t`Waits until ${until} for the other runs on ${deviceName}`;
};

/** On the card: who works the task, and where the run stands. */
export const TaskComputerLines: FC<{ agent: ComputerAgent; run: BoardTask["computerRun"] }> = ({ agent, run }) => (
    <>
        <li className="flex items-center gap-1">
            <LaptopIcon aria-hidden className="size-3 shrink-0" />
            <span className="min-w-0 break-words">
                {agent.agentLabel} · {agent.folderLabel} · {agent.deviceName}
            </span>
        </li>
        {run !== null && (
            <li>
                <RunState agent={agent} run={run} />
            </li>
        )}
    </>
);

/** In the details: the same, and how many more runs the folder has room for. */
export const TaskComputerDetails: FC<{ agent: ComputerAgent; run: BoardTask["computerRun"] }> = ({ agent, run }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data: devices } = useQuery(crpc.devices.functions.listDevices.queryOptions({}));
    const left = devices?.find((device) => device._id === agent.deviceId)?.acpOffers?.find(({ folderId }) => folderId === agent.folderId)?.worktreesLeft;

    return (
        <div>
            <dt className="text-xs font-medium">{t`Assigned to`}</dt>
            <dd className="text-muted-foreground">
                {agent.agentLabel} · {agent.folderLabel} · {agent.deviceName}
                {run !== null && (
                    <span className="block">
                        <RunState agent={agent} run={run} />
                    </span>
                )}
                {left !== undefined && (
                    <span className="block">
                        {left === 0 ? t`No room for another run.` : <Plural one="Room for # more run." other="Room for # more runs." value={left} />}
                        {left <= FEW_PLACES && (
                            <>
                                {" "}
                                {t`To make room, open the chats of the runs below and commit or discard what they changed, or delete the chats you do not need.`}
                            </>
                        )}
                    </span>
                )}
            </dd>
        </div>
    );
};

/** What a run left on the computer, as far as it says: how many files its rules let it change. Their names stay there. */
export const RunChanges: FC<{ counts: NonNullable<NonNullable<TaskRun["computer"]>["counts"]> }> = ({ counts: { changed, runLater } }) => {
    const { t } = useLingui();

    if (changed === 0) {
        return <p className="text-muted-foreground">{t`Nothing was changed by your rules.`}</p>;
    }

    return (
        <p className="text-muted-foreground">
            <Plural one="Changed # file by your rules." other="Changed # files by your rules." value={changed} />{" "}
            {runLater > 0 && (
                <>
                    <Plural
                        one="# of them can run by itself later, for example a script or a setting."
                        other="# of them can run by themselves later, for example scripts or settings."
                        value={runLater}
                    />{" "}
                </>
            )}
            {t`Look at the changes in the chat before you build or run anything there.`}
        </p>
    );
};
