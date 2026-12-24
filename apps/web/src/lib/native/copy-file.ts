/**
 * "Copy file" in the desktop shell: the page hands the shell a file's URL and name, and the shell puts the file itself on the
 * clipboard (`apps/desktop/src/copy-file.ts`, capability `copy-file`). Apart from `bridge.ts` so it stays off the first load.
 */
import { originsOf } from "@neore/ui/hooks/use-fetchable-origins";

import { getNative, hasNativeCapability } from "./bridge";

export type NativeCopyFileResult = "copied" | "failed" | "superseded" | "too-large";

const RESULTS: ReadonlyArray<unknown> = ["copied", "failed", "superseded", "too-large"] satisfies NativeCopyFileResult[];

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * `url` in full when the shell would fetch it: a file of this site or of the backend, which serves stored files, over https
 * (plain http on this machine only) and without a login in it. The same rule as `copyableFileUrl` in
 * `apps/desktop/src/copy-file.ts`, so no action is offered that could only fail.
 */
export const copyableFileUrl = (url: string): string | undefined => {
    const parsed = URL.parse(url, globalThis.location.href);

    if (parsed === null || !(parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)))) {
        return undefined;
    }

    const origins = originsOf(globalThis.location.origin, import.meta.env.VITE_LUNORA_URL as string | undefined);

    // Against `href`, not `origin`: a URL that carries a login does not start with its origin.
    return origins.some((origin) => parsed.href.startsWith(`${origin}/`)) ? parsed.href : undefined;
};

/** Never throws: a refused or failed call is `"failed"`. */
export const copyNativeFile = async (request: { name: string; url: string }): Promise<NativeCopyFileResult> => {
    const native = getNative();

    if (!hasNativeCapability("copy-file") || typeof native?.copyFile !== "function") {
        return "failed";
    }

    try {
        const result = await native.copyFile(request);

        // An answer of a newer shell that this page does not know reads as a failure.
        return RESULTS.includes(result) ? (result as NativeCopyFileResult) : "failed";
    } catch {
        return "failed";
    }
};
