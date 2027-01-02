"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostSendError } from "@neore/client-runtime";

/** What each refusal of `/hosts/send` says to the person. */
const useHostSendErrorMessages = (): Record<HostSendError, string> => {
    const { t } = useLingui();

    return {
        busy: t`Your computer is busy. Try again in a moment.`,
        context_unsupported: t`Your computer did not accept the account guidance for this message. Check that sharing is on in the Neore app there, then send again.`,
        earlier_session: t`This message went to an earlier session of the agent, so the chat cannot go on from it. Send it as a new message.`,
        fork_pending: t`A fork of this chat is still opening. Try again in a moment.`,
        key_codex_refused: t`This goes on with a message an API key sent, and Codex takes none: it reads files on the computer without asking. Write what it is to do in your own words, or switch to another agent. If your own words are refused too, start a new chat with Codex.`,
        left_organization: t`You are no longer a member of this chat's organization, so its agent cannot run.`,
        locked: t`This chat is locked. Unlock it to send.`,
        moving: t`This chat is moving to its worktree. You can send in a moment.`,
        not_allowed: t`Your organization does not allow agents on your computer.`,
        not_authenticated: t`Sign in again to send.`,
        not_found: t`This chat could not be found.`,
        offline: t`Your computer is offline. Open Neore on it and try again.`,
        outdated: t`Neore on your computer is out of date. Update it, then try again.`,
        rate_limited: t`You are sending too fast. Wait a moment.`,
        session_ended: t`This session has ended. Start a new one from the desktop app.`,
        session_starting: t`The agent is still opening its session. Try again in a moment.`,
        too_large: t`That message is too long to send from here.`,
        turn_not_running: t`The agent is not working on a message right now.`,
        turn_running: t`The agent is still working on the last message.`,
        unreachable: t`Could not reach the server. Try again.`,
        worker_thread: t`This chat belongs to a worker. Send it messages from its own message box.`,
    };
};

export default useHostSendErrorMessages;
