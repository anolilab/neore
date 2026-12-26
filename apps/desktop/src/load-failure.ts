/**
 * A page that did not load is told to the log, not left as an unhandled rejection of the main process. The window stays as it is:
 * a navigation that was replaced or aborted rejects too, and a window that failed for good already shows its own recovery page.
 */
export const reportLoadFailure = (loading: Promise<unknown>, what: string, report: (message: string) => void = console.error): void => {
    loading.catch((error: unknown) => {
        report(`[desktop] ${what} did not load: ${error instanceof Error ? error.message : String(error)}`);
    });
};
