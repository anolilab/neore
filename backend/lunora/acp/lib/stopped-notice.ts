import type { StoppedBy } from "../validators";

/**
 * What the agent is told when its chat goes on after the app stopped, after it did not answer a Stop, or after another chat of its message was kept (`session-resume.ts`). It rides the handoff of the new
 * session, ahead of the person's words, so it is sent only with a message the person wrote, never by itself. One fixed string for each cause: no path, no file
 * name, nothing from the session. `session-resume.test.ts` pins the texts, because they reach a model.
 */
export const STOPPED_NOTICES: Readonly<Record<StoppedBy, string>> = {
    app_stopped:
        "Note from the app: your session was stopped, or the app on this computer was closed or restarted, so your session was started again. A turn that was running was cut off, and any background work you had started was stopped with it. Check what still runs before you rely on it.",
    given_up:
        "Note from the app: the person kept another chat of the same task, so your session was ended. What was not committed was to be committed to your branch, and the folder may have been removed and made again from it. Any background work you had started was stopped. Look at the state of the files before you rely on it.",
    stop_unanswered:
        "Note from the app: you did not answer a request to stop in time, so your session was ended and started again. Any background work you had started was stopped with it. Check what still runs before you rely on it.",
};
