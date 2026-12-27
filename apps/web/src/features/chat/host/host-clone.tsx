"use client";

/**
 * "Clone a repository" for a coding agent's thread: one address, sent to the computer as a signed `acp_clone`. The folder the person
 * already shared is the consent: the clone lands as a new folder named after the repository inside it, where the agent can work. A
 * private repository clones only if the computer's own git credentials allow it; none is sent from here. The address check below only
 * switches the button and says why; the backend and the computer check it again.
 */

import { useLingui } from "@lingui/react/macro";
import { CLONE_HOSTS, parseCloneRepo } from "@neore/backend/acp/clone-repo";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Popover, PopoverClose, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from "@neore/ui/components/responsive-popover";
import { CheckIcon, CircleNotchIcon, GitBranchIcon, WarningIcon } from "@phosphor-icons/react";
import type { FC, FormEvent } from "react";
import { useId, useState } from "react";

import { prefillComposer } from "@/features/chat/thread/composer-prefill";

import useHostSendErrorMessages from "./host-send-errors";
import type { CloneRefusal } from "./use-host-clone";
import useHostClone from "./use-host-clone";

interface HostCloneProps {
    /** A session that has ended has no folder to clone into. */
    ended: boolean;
    /** The folder the thread's agent works in, as the context row names it. */
    folderLabel: string;
    /** The session the clone belongs to: a result remembered for another session of the chat is not shown here. */
    sessionId: string;
    threadId: string;
}

const HostClone: FC<HostCloneProps> = ({ ended, folderLabel, sessionId, threadId }) => {
    const { t } = useLingui();
    const messages = useHostSendErrorMessages();
    const { cancel, cancelFailed, cancelling, reset, start, state } = useHostClone(threadId, sessionId);
    const [open, setOpen] = useState(false);
    const [address, setAddress] = useState("");
    const ids = useId();

    if (ended) {
        return null;
    }

    const hintId = `${ids}-hint`;
    const trimmed = address.trim();
    const supported = parseCloneRepo(trimmed) !== undefined;
    const showHint = trimmed !== "" && !supported;
    const busy = state.kind === "sending" || state.kind === "running";
    const hosts = [...CLONE_HOSTS].join(", ");

    const refusalTexts: Record<CloneRefusal, string> = {
        busy: t`Your computer is already cloning a repository. One clone at a time: try again when it is done.`,
        ended: messages.session_ended,
        invalid: t`That is not a supported repository address.`,
        locked: t`A locked chat cannot clone a repository.`,
        moving: messages.moving,
        offline: messages.offline,
        outdated: messages.outdated,
        rate_limited: messages.rate_limited,
        unpaired: t`This chat's computer cannot clone repositories.`,
    };

    let status: { text: string; tone: "done" | "failed" | "running" } | undefined;

    switch (state.kind) {
        case "done": {
            status = {
                text: state.directory === undefined ? t`Cloned into ${folderLabel}.` : t`Cloned into ${folderLabel}/${state.directory}.`,
                tone: "done",
            };
            break;
        }
        case "failed": {
            status = { text: state.reason === undefined ? t`The clone did not finish.` : t`The clone did not finish: ${state.reason}`, tone: "failed" };
            break;
        }
        case "refused": {
            status = { text: state.reason === undefined ? t`The clone could not be started.` : refusalTexts[state.reason], tone: "failed" };
            break;
        }
        case "running":
        case "sending": {
            if (cancelFailed) {
                status = { text: t`The cancel could not be sent. The clone is still running.`, tone: "failed" };
            } else if (cancelling) {
                status = { text: t`Asking your computer to stop the clone…`, tone: "running" };
            } else {
                status = { text: t`Cloning on your computer. This can take a minute.`, tone: "running" };
            }

            break;
        }
        case "unknown": {
            status = { text: t`No answer came for the clone. Check the folder on your computer before trying again.`, tone: "failed" };
            break;
        }
        case "unreachable": {
            status = { text: messages.unreachable, tone: "failed" };
            break;
        }
        default: {
            break;
        }
    }

    const submit = (event: FormEvent) => {
        event.preventDefault();

        if (!supported || busy) {
            return;
        }

        start(trimmed);
    };

    return (
        <Popover
            onOpenChange={(next) => {
                setOpen(next);

                // A result is cleared when the person closes it after seeing it. One that came in while the popover was shut is still
                // there on the next open; a running clone keeps its row.
                if (!next && !busy) {
                    reset();
                }
            }}
            open={open}
        >
            <PopoverTrigger
                render={
                    <Button
                        className="text-muted-foreground h-[22px] gap-1.5 rounded-full px-2 text-xs any-pointer-coarse:min-h-11"
                        size="sm"
                        type="button"
                        variant="ghost"
                    >
                        <GitBranchIcon aria-hidden="true" className="size-3 shrink-0" />
                        {t`Clone a repository`}
                    </Button>
                }
            />
            <PopoverContent align="start" aria-label={t`Clone a repository`} className="w-80 max-w-[calc(100vw-2rem)]" side="top">
                <form className="flex flex-col gap-3" noValidate onSubmit={submit}>
                    <div className="flex flex-col gap-1">
                        <PopoverTitle className="text-sm font-medium">{t`Clone a repository`}</PopoverTitle>
                        <PopoverDescription className="text-muted-foreground text-xs">
                            {t`Your computer clones it as a new folder inside ${folderLabel}, where the agent can work. A private repository needs git on that computer to be signed in already.`}
                        </PopoverDescription>
                    </div>
                    <div className="flex flex-col gap-1.5">
                        <label className="text-xs font-medium" htmlFor={`${ids}-address`}>
                            {t`Repository address`}
                        </label>
                        <Input
                            aria-describedby={showHint ? hintId : undefined}
                            aria-invalid={showHint || undefined}
                            autoCapitalize="off"
                            autoComplete="off"
                            autoCorrect="off"
                            id={`${ids}-address`}
                            inputMode="url"
                            onChange={(event) => setAddress(event.target.value)}
                            placeholder="https://github.com/owner/name"
                            spellCheck={false}
                            type="url"
                            value={address}
                        />
                        {showHint && (
                            <p className="text-destructive text-xs" id={hintId}>
                                {t`Use an https address on ${hosts}, like https://github.com/owner/name.`}
                            </p>
                        )}
                    </div>
                    <Button className="any-pointer-coarse:min-h-11" disabled={!supported || busy} type="submit">
                        {busy && <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />}
                        {t`Clone`}
                    </Button>
                    <p aria-live="polite" className="flex min-h-4 items-start gap-1 text-xs" role="status">
                        {status !== undefined && (
                            <>
                                {status.tone === "done" && <CheckIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />}
                                {status.tone === "failed" && <WarningIcon aria-hidden="true" className="text-destructive mt-0.5 size-3 shrink-0" />}
                                <span className={status.tone === "failed" ? "text-destructive" : "text-muted-foreground"}>{status.text}</span>
                            </>
                        )}
                    </p>
                    {/* Only once the backend has the call: before that there is nothing to name. */}
                    {state.kind === "running" && (
                        // `aria-disabled`, not `disabled`: pressing it must not drop a keyboard user's focus, which a disabled button loses.
                        <Button
                            aria-disabled={cancelling || undefined}
                            className="aria-disabled:pointer-events-none aria-disabled:opacity-50 any-pointer-coarse:min-h-11"
                            onClick={cancel}
                            type="button"
                            variant="outline"
                        >
                            {t`Cancel the clone`}
                        </Button>
                    )}
                    {/* The agent works in the shared folder; the new one is named for it, in the box for the person to read and send. */}
                    {state.kind === "done" && state.directory !== undefined && (
                        <Button
                            className="any-pointer-coarse:min-h-11"
                            onClick={() => {
                                prefillComposer(threadId, t`Work in the ${state.directory} folder I just cloned.`);
                                setOpen(false);
                                reset();
                            }}
                            type="button"
                            variant="outline"
                        >
                            {t`Ask the agent to work in it`}
                        </Button>
                    )}
                    {/* Only the mobile drawer renders it; the popover closes on a click outside or Escape. */}
                    <PopoverClose asChild>
                        <Button className="any-pointer-coarse:min-h-11" type="button" variant="ghost">
                            {t`Close`}
                        </Button>
                    </PopoverClose>
                </form>
            </PopoverContent>
        </Popover>
    );
};

export default HostClone;
