import path from "node:path";

/** Whether `child` is `folder` itself or somewhere under it, by the text of the two paths (nothing is resolved). */
export const isWithin = (folder: string, child: string): boolean => {
    const relative = path.relative(folder, child);

    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};
