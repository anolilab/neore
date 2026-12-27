/**
 * The app writes its log to standard output and error. When what read them is gone (the terminal or the launcher it was started from was closed), each line
 * fails with `EPIPE`, and an error nobody listens for is an uncaught exception, for which Electron opens a dialog. Such a line is dropped; every other
 * error stays what it was.
 */
export const dropLinesToClosedOutput = (streams: ReadonlyArray<NodeJS.WritableStream>): void => {
    for (const stream of streams) {
        stream.on("error", (error: NodeJS.ErrnoException) => {
            if (error.code !== "EPIPE") {
                throw error;
            }
        });
    }
};
