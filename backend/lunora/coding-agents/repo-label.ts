const GIT_SUFFIX = /\.git$/u;

/** `value` without leading and trailing slashes, without a backtracking regex. */
const trimSlashes = (value: string): string => {
    let start = 0;
    let end = value.length;

    while (start < end && value[start] === "/") {
        start += 1;
    }

    while (end > start && value[end - 1] === "/") {
        end -= 1;
    }

    return value.slice(start, end);
};

/** A repo URL as people read it: `https://github.com/acme/api.git` → `acme/api`, and on any other host with its name in front. Never throws. */
export const repoLabel = (repoUrl: string): string => {
    try {
        const { host, pathname } = new URL(repoUrl);
        const path = trimSlashes(pathname.replace(GIT_SUFFIX, ""));

        if (!path) {
            return repoUrl;
        }

        return host === "github.com" ? path : `${host}/${path}`;
    } catch {
        return repoUrl;
    }
};
