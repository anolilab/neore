"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { LaptopIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { BoardTask, TaskRun } from "../lib/task-board";

type ComputerAgent = NonNullable<BoardTask["computerAgent"]>;
type ComputerRun = NonNullable<BoardTask["computerRun"]>;

/** From this many places left for worktrees on, it is said how to make room. */
const FEW_PLACES = 2;

/** Where the run under way stands on its computer. */
const useRunText = (): ((run: ComputerRun, deviceName: string) => string) => {
    const { i18n, t } = useLingui();

    return (run, deviceName) => {
        if (run.state === "running") {
            return t`At work on ${deviceName}`;
        }

        const until = i18n.date(new Date(run.until), { timeStyle: "short" });

        if (run.state === "waiting_for_person") {
            return t`Waits for your answer in the Neore window on ${deviceName}, until ${until}`;
        }

        return run.reason === "computer_offline"
            ? t`Waits until ${until} for ${deviceName} to come online`
            : t`Waits until ${until} for the other runs on ${deviceName}`;
    };
};

const RunState: FC<{ agent: ComputerAgent; run: ComputerRun }> = ({ agent, run }) => {
    const runText = useRunText();

    return <span className={cn(run.state === "waiting_for_person" && "text-warning-foreground font-medium")}>{runText(run, agent.deviceName)}</span>;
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

/** In the details: the same, and how many more worktrees the folder takes. */
export const TaskComputerDetails: FC<{ agent: ComputerAgent; run: BoardTask["computerRun"] }> = ({ agent, run }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data: devices } = useQuery(crpc.devices.functions.listDevices.queryOptions({}));
    const left = devices?.find((device) => device._id === agent.deviceId)?.acpOffers?.find(({ folderId }) => folderId === agent.folderId)?.worktreesLeft;

    return (
        <>
            <div>
                <dt className="text-xs font-medium">{t`Assigned to`}</dt>
                <dd className="text-muted-foreground">
                    {agent.agentLabel} · {agent.folderLabel} · {agent.deviceName}
                    {run !== null && (
                        <span className="block">
                            <RunState agent={agent} run={run} />
                        </span>
                    )}
                </dd>
            </div>
            {left !== undefined && (
                <div>
                    <dt className="text-xs font-medium">{t`Places left for worktrees`}</dt>
                    <dd className="text-muted-foreground">
                        {left}
                        {left <= FEW_PLACES && (
                            <span className="block">
                                {t`Each run that changed something keeps one. Open the chats of the runs below and commit or discard what they changed, or delete the ones you do not need.`}
                            </span>
                        )}
                    </dd>
                </div>
            )}
        </>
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
                    <Plural one="Something runs # of them later." other="Something runs # of them later." value={runLater} />{" "}
                </>
            )}
            {t`Look at the changes in the chat before you build or run anything there.`}
        </p>
    );
};
