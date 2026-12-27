/**
 * A page that did not load is told to the log, not left as an unhandled rejection of the main process. The window stays as it is:
 * a navigation that was replaced or aborted rejects too, and a window that failed for good already shows its own recovery page.
 *
 * Only Electron's error code is logged. Its message names the address that was loaded, and an address can hold a sign-in.
 */
export const reportLoadFailure = (loading: Promise<unknown>, what: string, report: (message: string) => void = console.error): void => {
    // eslint-disable-next-line unicorn/prefer-await -- nobody waits for the page
    loading.catch((error: unknown) => {
        const { code, errno } = (error ?? {}) as { code?: unknown; errno?: unknown };
        const number = typeof errno === "number" ? ` (${String(errno)})` : "";
        const said = typeof code === "string" ? `${code}${number}` : "an error";

        report(`[desktop] ${what} did not load: ${said}`);
    });
};
