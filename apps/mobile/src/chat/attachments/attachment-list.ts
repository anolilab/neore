import type { LocalFile } from "./file-rules";
import type { UploadFailure } from "./upload-file";
import { uploadFailureOf } from "./upload-file";

/** A file the server holds, as a message names it. */
export interface SentFile {
    id: string;
    name: string;
}

export interface Attachment extends LocalFile {
    failure?: UploadFailure;
    /** Set once it uploaded: a later try does not send its bytes again. */
    fileId?: string;
}

/**
 * The files of one message box, outside React state like its text (`DraftStore`). They stay on the phone until Send: only then
 * does `upload` send them, and each one's copy on the phone is deleted once it uploaded, was removed, or the chat was left.
 */
export interface AttachmentList {
    /** Puts more files after the ones that are there. */
    add: (files: ReadonlyArray<LocalFile>) => void;
    /** Stops an upload at once, whatever it waits for: nothing is sent, and the files stay to try again. */
    cancel: () => void;
    /** Empties the list: a send took its files. */
    clear: () => void;
    /** The chat was left: stops an upload and deletes what is still on the phone. */
    dispose: () => void;
    isUploading: () => boolean;
    /** The files, in the order they came. The same array until one changes. */
    list: () => ReadonlyArray<Attachment>;
    /** Takes a file out. During an upload that stops it too, so no message goes out without a file it was to carry. */
    remove: (uri: string) => void;
    subscribe: (listener: () => void) => () => void;
    /** Uploads what has not uploaded yet, one at a time. The files for the send, or `undefined` when one failed or it was stopped. */
    upload: (send: (file: LocalFile, signal: AbortSignal) => Promise<string>, controller: AbortController) => Promise<SentFile[] | undefined>;
}

/** `work`, or a rejection as soon as `signal` aborts: a token or a finalize that never answers must not hold a cancelled upload. */
const untilAborted = async <T>(work: Promise<T>, signal: AbortSignal): Promise<T> => {
    let stop: (() => void) | undefined;

    try {
        return await Promise.race([
            work,
            new Promise<never>((_resolve, reject) => {
                stop = () => {
                    reject(new Error("The upload was stopped."));
                };
                signal.addEventListener("abort", stop);
            }),
        ]);
    } finally {
        if (stop) {
            signal.removeEventListener("abort", stop);
        }
    }
};

export const createAttachmentList = (files: ReadonlyArray<LocalFile>, discard: (uri: string) => void): AttachmentList => {
    let items: ReadonlyArray<Attachment> = files;
    let running: AbortController | undefined;
    const listeners = new Set<() => void>();
    const notify = (): void => {
        for (const listener of listeners) {
            listener();
        }
    };
    const write = (next: ReadonlyArray<Attachment>): void => {
        items = next;
        notify();
    };
    const settle = (uri: string, outcome: Pick<Attachment, "failure" | "fileId">): void => {
        write(items.map((item) => {
            if (item.uri !== uri) {
                return item;
            }

            return { ...item, failure: outcome.failure, fileId: outcome.fileId };
        }));
    };

    return {
        add: (added) => {
            write([...items, ...added]);
        },
        cancel: () => {
            running?.abort();
        },
        clear: () => {
            write([]);
        },
        dispose: () => {
            running?.abort();

            for (const item of items) {
                if (item.fileId === undefined) {
                    discard(item.uri);
                }
            }

            items = [];
        },
        isUploading: () => running !== undefined,
        list: () => items,
        remove: (uri) => {
            running?.abort();

            if (items.some((item) => item.uri === uri && item.fileId === undefined)) {
                discard(uri);
            }

            write(items.filter((item) => item.uri !== uri));
        },
        subscribe: (listener) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        upload: async (send, controller) => {
            const { signal } = controller;

            running = controller;
            // A try starts clean: what failed the last time is not said of this one.
            write(items.map((item) => {
                return { ...item, failure: undefined };
            }));

            try {
                for (const item of items) {
                    if (item.fileId !== undefined || signal.aborted) {
                        continue;
                    }

                    try {
                        // eslint-disable-next-line no-await-in-loop -- one at a time: a phone's connection is shared by everything else on it
                        settle(item.uri, { fileId: await untilAborted(send(item, signal), signal) });
                        discard(item.uri);
                    } catch (error) {
                        if (!signal.aborted) {
                            settle(item.uri, { failure: uploadFailureOf(error) });
                        }
                    }
                }
            } finally {
                running = undefined;
                notify();
            }

            const sent = items.flatMap(({ fileId, name }) => {
                if (fileId === undefined) {
                    return [];
                }

                return [{ id: fileId, name }];
            });

            return signal.aborted || sent.length < items.length ? undefined : sent;
        },
    };
};
