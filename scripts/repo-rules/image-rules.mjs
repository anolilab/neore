/** Rules for what a build installs and starts from. */

const NOT_OURS = /(?:^|\/)(?:node_modules|vendor)\//u;

/** A `FROM` line names a stage of this file, `scratch`, an argument or an image with a digest. */
export const unpinnedBaseImage = {
    check: (file) => {
        const stages = new Set([...file.text.matchAll(/^FROM\s+(?:--platform=\S+\s+)?\S+\s+AS\s+(\S+)/gimu)].map((match) => match[1]));

        for (const match of file.text.matchAll(/^FROM\s+(?:--platform=\S+\s+)?(\S+)/gmu)) {
            const image = match[1];

            if (!stages.has(image) && image !== "scratch" && !image.startsWith("$") && !image.includes("@sha256:")) {
                file.report(match.index);
            }
        }
    },
    files: (path) => /(?:^|\/)Dockerfile[^/]*$/u.test(path) && !NOT_OURS.test(path),
    id: "unpinned-base-image",
    message: "A tag can move, and the build changes with it. Pin the base image by digest: `image:tag@sha256:…`.",
};

export const unpinnedPipInstall = {
    check: (file) => {
        for (const match of file.text.matchAll(/\bpip3?\s+install\s+([^\n"|&;]*)/gu)) {
            const args = match[1].trim().split(/\s+/u);
            const fromFile = args.some((argument) => ["-e", "-r", "--editable", "--requirement", "--require-hashes"].includes(argument));
            const bare = args.filter((argument) => !argument.startsWith("-") && !/==|@|^\.|^\/|^\$/u.test(argument));

            if (!fromFile && bare.length > 0) {
                file.report(match.index);
            }
        }
    },
    files: (path) => /^\.github\/.*\.(?:sh|ya?ml)$/u.test(path),
    id: "unpinned-pip-install",
    message: "`pip install` without a version takes whatever is newest. Pin it: `name==version`.",
};
