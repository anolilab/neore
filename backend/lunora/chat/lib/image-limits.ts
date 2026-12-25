/**
 * What a model provider takes of the images in a request, applied to the history before it is sent.
 *
 * A chat keeps every image it ever held, so one that was fine when it was added (a tall screenshot, thirty photos) can make
 * every LATER send a provider error, and the chat is stuck. Each call leaves out the images a provider would refuse instead,
 * the oldest first, with a line saying so; the model keeps the rest, and a send never fails for the pictures in its history.
 *
 * The numbers are the providers' own docs, taken at the tightest platform that serves a family:
 * - Anthropic: 8000 px on a side; above 20 images in a request every image has the stricter side limit (2000 px in the docs'
 *   earlier text, 3000 in the latest); 5 MB of base64 an image on Amazon Bedrock (10 MB on its own API), 100 images a request for
 *   a 200k-context model, a request of 32 MB on the Google Cloud and Bedrock routes
 *   (https://platform.claude.com/docs/en/build-with-claude/vision, "Image limits and costs").
 * - Amazon Bedrock Converse: 20 images, each 3.75 MB, 8000 px, and a 20 MB request
 *   (https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference-call.html).
 * - Gemini: inline data counts toward a 20 MB request (https://ai.google.dev/gemini-api/docs/image-understanding).
 * - OpenAI and the rest: no side limit is documented; a request's total is bounded (50 MB in the older guide).
 * Sizes below are decoded bytes; base64 is a third more on the wire.
 *
 * Where an image's sides are not known (an address, bytes whose header is not read) only its weight counts; a provider that
 * refuses it is an error that was always possible, and the gateway reports it.
 */
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";

type Prompt = LanguageModelV3CallOptions["prompt"];

const MEGABYTE = 1024 * 1024;

export interface ImageLimits {
    manyImagesAbove?: number;
    /** The longest side an image may have in a request of more than {@link manyImagesAbove} images. */
    manyImagesEdge?: number;
    /** The longest side any image may have. */
    maxEdge?: number;
    /** The most decoded bytes an image may weigh. */
    maxImageBytes?: number;
    maxImages: number;
    /** The most decoded bytes all the images of a request may weigh together. */
    maxTotalBytes: number;
}

const ANTHROPIC: ImageLimits = {
    manyImagesAbove: 20,
    manyImagesEdge: 2000,
    maxEdge: 8000,
    maxImageBytes: 3.75 * MEGABYTE,
    maxImages: 100,
    maxTotalBytes: 24 * MEGABYTE,
};

const CLAUDE = /claude|anthropic/iu;

/** The limits of `provider`'s route to `modelApiId`. A Claude model is judged by Anthropic's, whoever serves it. */
export const imageLimitsFor = (provider: string, modelApiId: string): ImageLimits => {
    if (provider === "bedrock") {
        return { ...ANTHROPIC, maxImages: 20, maxTotalBytes: 15 * MEGABYTE };
    }

    if (CLAUDE.test(modelApiId)) {
        return ANTHROPIC;
    }

    if (provider === "google") {
        return { maxImages: 3000, maxTotalBytes: 15 * MEGABYTE };
    }

    return { maxImages: 500, maxTotalBytes: 24 * MEGABYTE };
};

export const IMAGE_TOO_LARGE_TEXT = "[An image was left out: it is too large for this model.]";
export const IMAGE_LEFT_OUT_TEXT = "[An earlier image was left out to keep this request within the model's limits.]";

export interface ImageSize {
    height: number;
    width: number;
}

const BASE64_HEAD_CHARS = 1 << 17;

const BASE64 = /^[\d+/A-Za-z]+={0,2}$/u;

/** The bytes at the start of an image given as bytes, a data URL or a bare base64 string; `undefined` for anything else (an address, a stored reference). */
const headOf = (data: unknown): Uint8Array | undefined => {
    if (data instanceof Uint8Array) {
        return data;
    }

    if (typeof data !== "string") {
        return undefined;
    }

    const base64 = data.startsWith("data:") ? data.slice(data.indexOf(",") + 1) : data;
    const head = base64.slice(0, BASE64_HEAD_CHARS);

    if (head.length === 0 || (!data.startsWith("data:") && !BASE64.test(head.slice(0, 64)))) {
        return undefined;
    }

    try {
        const binary = atob(head.slice(0, head.length - (head.length % 4)));
        const bytes = new Uint8Array(binary.length);

        for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.codePointAt(index) ?? 0;
        }

        return bytes;
    } catch {
        return undefined;
    }
};

/** The decoded weight of an image; 0 where it is not known (an address). */
const weightOf = (data: unknown): number => {
    if (data instanceof Uint8Array) {
        return data.byteLength;
    }

    if (typeof data !== "string" || (!data.startsWith("data:") && !BASE64.test(data.slice(0, 64)))) {
        return 0;
    }

    const base64 = data.startsWith("data:") ? data.slice(data.indexOf(",") + 1) : data;

    return Math.floor((base64.length * 3) / 4);
};

const ascii = (bytes: Uint8Array, offset: number, length: number): string => String.fromCodePoint(...bytes.subarray(offset, offset + length));

/** The sides an image declares in its header (PNG, JPEG, GIF, WebP), read from the bytes themselves rather than the type it was saved with. */
export const readImageSize = (bytes: Uint8Array): ImageSize | undefined => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    if (bytes.length >= 24 && bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG") {
        return { height: view.getUint32(20), width: view.getUint32(16) };
    }

    if (bytes.length >= 10 && ascii(bytes, 0, 3) === "GIF") {
        return { height: view.getUint16(8, true), width: view.getUint16(6, true) };
    }

    if (bytes.length >= 30 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
        switch (ascii(bytes, 12, 4)) {
            case "VP8 ": {
                return { height: view.getUint16(28, true) & 0x3f_ff, width: view.getUint16(26, true) & 0x3f_ff };
            }
            case "VP8L": {
                const bits = view.getUint32(21, true);

                return { height: ((bits >>> 14) & 0x3f_ff) + 1, width: (bits & 0x3f_ff) + 1 };
            }
            case "VP8X": {
                return { height: 1 + (view.getUint16(27, true) | ((bytes[29] ?? 0) << 16)), width: 1 + (view.getUint16(24, true) | ((bytes[26] ?? 0) << 16)) };
            }
            default: {
                return undefined;
            }
        }
    }

    return bytes[0] === 0xff && bytes[1] === 0xd8 ? jpegSize(bytes, view) : undefined;
};

/** Zero, the end of the image and the start of its data: before any frame header only in a broken file. */
const JPEG_NO_FRAME: ReadonlySet<number> = new Set([0x00, 0xd9, 0xda]);

const jpegSize = (bytes: Uint8Array, view: DataView): ImageSize | undefined => {
    let offset = 2;

    while (offset + 4 <= bytes.length) {
        if (bytes[offset] !== 0xff) {
            return undefined;
        }

        const marker = bytes[offset + 1] as number;

        // Fill bytes, and the markers that carry no length (TEM, RST0-7, SOI).
        if (marker === 0xff) {
            offset += 1;
            continue;
        }

        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
            offset += 2;
            continue;
        }

        if (JPEG_NO_FRAME.has(marker)) {
            return undefined;
        }

        // SOF0-SOF15 except DHT (C4), JPG (C8) and DAC (CC) hold the frame size.
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return offset + 9 <= bytes.length ? { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) } : undefined;
        }

        offset += 2 + view.getUint16(offset + 2);
    }

    return undefined;
};

interface ImageSlot {
    bytes: number;
    long: number;
}

/** Calls `visit` for every image of the prompt, oldest first; what it answers replaces the part (`undefined` keeps it). */
const mapImages = (prompt: Prompt, visit: (image: { data: unknown }, index: number) => { text: string; type: "text" } | undefined): Prompt => {
    let index = 0;
    const replace = (part: { data?: unknown; mediaType?: string; type: string }) => {
        const answer = visit({ data: part.data }, index);

        index += 1;

        return answer;
    };

    return prompt.map((message): Prompt[number] => {
        if (message.role === "user" || message.role === "assistant") {
            const content = (message.content as { data?: unknown; mediaType?: string; type: string }[]).map((part) =>
                part.type === "file" && part.mediaType?.startsWith("image/") ? (replace(part) ?? part) : part,
            );

            return { ...message, content } as Prompt[number];
        }

        if (message.role === "tool") {
            const content = message.content.map((part) => {
                if (part.type !== "tool-result" || part.output.type !== "content") {
                    return part;
                }

                const value = part.output.value.map((item) => {
                    const media = item as { data?: unknown; mediaType?: string; type: string };

                    return (media.type === "image-data" || media.type === "media") && media.mediaType?.startsWith("image/") ? (replace(media) ?? item) : item;
                });

                return { ...part, output: { ...part.output, value } } as typeof part;
            });

            return { ...message, content };
        }

        return message;
    });
};

const slotOf = (data: unknown): ImageSlot => {
    try {
        const head = headOf(data);
        const size = head && readImageSize(head);

        return { bytes: weightOf(data), long: size ? Math.max(size.width, size.height) : 0 };
    } catch {
        // A header that cannot be read costs that image its sides, not the prompt its other images.
        return { bytes: weightOf(data), long: 0 };
    }
};

/**
 * The prompt with the images the provider would refuse left out, each as a text line. Any image over the provider's own limit (a side
 * or a weight) goes first. Of the rest the OLDEST go until the count and the total fit, and until no image has a side over the many-images
 * limit once a request holds more than 20. A prompt within the limits comes back as it is.
 */
export const withinImageLimits = (prompt: Prompt, limits: ImageLimits): Prompt => {
    try {
        const slots: ImageSlot[] = [];

        mapImages(prompt, ({ data }) => {
            slots.push(slotOf(data));

            return undefined;
        });

        if (slots.length === 0) {
            return prompt;
        }

        const tooLarge = new Set<number>();
        const leftOut = new Set<number>();

        for (const [index, slot] of slots.entries()) {
            if ((limits.maxEdge !== undefined && slot.long > limits.maxEdge) || (limits.maxImageBytes !== undefined && slot.bytes > limits.maxImageBytes)) {
                tooLarge.add(index);
            }
        }

        const kept = () => slots.map((_slot, index) => index).filter((index) => !tooLarge.has(index) && !leftOut.has(index));
        const total = () => kept().reduce((sum, index) => sum + (slots[index]?.bytes ?? 0), 0);

        // Oldest first: the newest images are the ones the conversation is about.
        while (kept().length > limits.maxImages || total() > limits.maxTotalBytes) {
            leftOut.add(kept()[0] as number);
        }

        const { manyImagesAbove, manyImagesEdge } = limits;

        if (manyImagesAbove !== undefined && manyImagesEdge !== undefined) {
            while (kept().length > manyImagesAbove) {
                const wide = kept().find((index) => (slots[index]?.long ?? 0) > manyImagesEdge);

                if (wide === undefined) {
                    break;
                }

                leftOut.add(wide);
            }
        }

        if (tooLarge.size === 0 && leftOut.size === 0) {
            return prompt;
        }

        return mapImages(prompt, (_image, index) => {
            if (tooLarge.has(index)) {
                return { text: IMAGE_TOO_LARGE_TEXT, type: "text" };
            }

            return leftOut.has(index) ? { text: IMAGE_LEFT_OUT_TEXT, type: "text" } : undefined;
        });
    } catch {
        // A rule that cannot read a prompt must not stop the send: the provider has the last word, as it did.
        return prompt;
    }
};
