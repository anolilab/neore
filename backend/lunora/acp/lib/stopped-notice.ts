import type { StoppedBy } from "../validators";

/**
 * What the agent is told when its chat goes on after the app stopped, or after it did not answer a Stop (`session-resume.ts`). It rides the handoff of the new
 * session, ahead of the person's words, so it is sent only with a message the person wrote, never by itself. One fixed string for each cause: no path, no file
 * name, nothing from the session. `session-resume.test.ts` pins the texts, because they reach a model.
 */
export const STOPPED_NOTICES: Readonly<Record<StoppedBy, string>> = {
    app_stopped:
        "Note from the app: the app on this computer was closed or restarted, so your session was started again. A turn that was running was cut off, and any background work you had started was stopped with it. Check what still runs before you rely on it.",
    stop_unanswered:
        "Note from the app: you did not answer a request to stop in time, so your session was ended and started again. Any background work you had started was stopped with it. Check what still runs before you rely on it.",
};
