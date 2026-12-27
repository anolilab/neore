/** Reading an answer of the network with a limit, so nobody can make this process hold more than the caller expects. */

/** The body as text. Rejects when there is none, or more than `max` bytes of it: the rest is not read then. */
export const readCapped = async (response: Response, max: number): Promise<string> => {
    if (response.body === null) {
        throw new Error("The answer has no content.");
    }

    const chunks: Uint8Array[] = [];
    let received = 0;

    // Leaving the loop early cancels the stream.
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        received += chunk.byteLength;

        if (received > max) {
            throw new Error("The answer is larger than expected.");
        }

        chunks.push(chunk);
    }

    return Buffer.concat(chunks).toString("utf8");
};
