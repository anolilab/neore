/** When a paired computer counts as online, and where an agent may be started on it. Shared by the web app and the phone. */

/** Mirrors `DEVICE_ONLINE_WINDOW_MS` in `backend/lunora/devices/lib/constants.ts`. */
export const DEVICE_ONLINE_WINDOW_MS = 75_000;

export const isDeviceOnline = (lastSeenAt: number | undefined, now: number): boolean => lastSeenAt !== undefined && now - lastSeenAt <= DEVICE_ONLINE_WINDOW_MS;

/** A project an agent may be started in on a computer; no id for a start in no project. A title only when the person has to tell them apart. */
export interface StartTarget {
    id: string | undefined;
    title: string | undefined;
}

/**
 * Where an agent may be started on a computer. One limited to some projects starts agents only in one of them: with the chosen project among
 * them it starts there, otherwise each of its projects is offered. The server checks again.
 */
export const startTargets = (
    device: { projectIds?: ReadonlyArray<string>; scopeProjects?: ReadonlyArray<{ _id: string; title: string }> },
    projectId: string | undefined,
): StartTarget[] => {
    if (device.projectIds === undefined) {
        return [{ id: projectId, title: undefined }];
    }

    const projects = device.scopeProjects ?? [];
    // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
    const chosen = projects.find((project) => project._id === projectId);

    // eslint-disable-next-line no-underscore-dangle -- see above
    return chosen ? [{ id: chosen._id, title: undefined }] : projects.map((project) => ({ id: project._id, title: project.title }));
};
