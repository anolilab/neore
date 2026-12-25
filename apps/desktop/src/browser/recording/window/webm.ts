/**
 * A WebM file of one video track, from frames that are encoded already. As much of the format as a player needs to show it, know its length and jump in it
 * (RFC 9559: a segment with its length, clusters that begin with a key frame, and an index of them).
 */
export interface EncodedFrame {
    data: Uint8Array;
    isKey: boolean;
    /** Milliseconds. */
    time: number;
}

interface Video {
    duration: number;
    frames: ReadonlyArray<EncodedFrame>;
    height: number;
    width: number;
}

const ID = {
    cluster: 0x1f_43_b6_75,
    clusterPosition: 0xf1,
    codec: 0x86,
    cue: 0xbb,
    cues: 0x1c_53_bb_6b,
    cueTime: 0xb3,
    cueTrack: 0xf7,
    cueTrackPositions: 0xb7,
    docType: 0x42_82,
    docTypeReadVersion: 0x42_85,
    docTypeVersion: 0x42_87,
    duration: 0x44_89,
    ebml: 0x1a_45_df_a3,
    ebmlMaxIdLength: 0x42_f2,
    ebmlMaxSizeLength: 0x42_f3,
    ebmlReadVersion: 0x42_f7,
    ebmlVersion: 0x42_86,
    info: 0x15_49_a9_66,
    muxingApp: 0x4d_80,
    pixelHeight: 0xba,
    pixelWidth: 0xb0,
    segment: 0x18_53_80_67,
    simpleBlock: 0xa3,
    timestamp: 0xe7,
    timestampScale: 0x2a_d7_b1,
    track: 0xae,
    trackNumber: 0xd7,
    tracks: 0x16_54_ae_6b,
    trackType: 0x83,
    trackUid: 0x73_c5,
    video: 0xe0,
    writingApp: 0x57_41,
} as const;

/** A block counts its time from its cluster's in 16 bits. */
const MAX_CLUSTER_MS = 30_000;
const VIDEO_TRACK = 1;
const KEY_FRAME = 0x80;

const encoder = new TextEncoder();

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
    const whole = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
    let at = 0;

    for (const part of parts) {
        whole.set(part, at);
        at += part.length;
    }

    return whole;
};

/** A number in as many bytes as it needs, the largest first. */
const bytesOf = (value: number, atLeast = 1): Uint8Array => {
    const bytes: number[] = [];
    let rest = value;

    while (rest > 0 || bytes.length < atLeast) {
        bytes.unshift(rest % 256);
        rest = Math.floor(rest / 256);
    }

    return new Uint8Array(bytes);
};

/** A length, always in eight bytes: the first says so. */
const sizeOf = (length: number): Uint8Array => {
    const bytes = bytesOf(length, 8);

    bytes[0] = 0x01;

    return bytes;
};

const element = (id: number, ...content: ReadonlyArray<Uint8Array>): Uint8Array => {
    const body = concat(content);

    return concat([bytesOf(id), sizeOf(body.length), body]);
};

const double = (value: number): Uint8Array => {
    const bytes = new Uint8Array(8);

    new DataView(bytes.buffer).setFloat64(0, value);

    return bytes;
};

const number = (id: number, value: number): Uint8Array => element(id, bytesOf(value));

const text = (value: string): Uint8Array => encoder.encode(value);

const blockOf = ({ data, isKey, time }: EncodedFrame, clusterTime: number): Uint8Array => {
    const head = new Uint8Array(4);

    // The track's number, in the form a length has.
    head[0] = 0x80 + VIDEO_TRACK;
    new DataView(head.buffer).setInt16(1, time - clusterTime);
    head[3] = isKey ? KEY_FRAME : 0;

    return element(ID.simpleBlock, head, data);
};

/** Frames from one key frame on: a player that jumps begins at one. */
const clustersOf = (frames: ReadonlyArray<EncodedFrame>): EncodedFrame[][] => {
    const clusters: EncodedFrame[][] = [];

    for (const frame of frames) {
        const current = clusters.at(-1);

        if (current === undefined || frame.isKey) {
            clusters.push([frame]);
        } else {
            if (frame.time - (current[0]?.time ?? 0) > MAX_CLUSTER_MS) {
                throw new RangeError("a key frame is needed at least every 30 seconds");
            }

            current.push(frame);
        }
    }

    return clusters;
};

export const writeWebm = ({ duration, frames, height, width }: Video): Uint8Array<ArrayBuffer> => {
    const head = element(
        ID.ebml,
        number(ID.ebmlVersion, 1),
        number(ID.ebmlReadVersion, 1),
        number(ID.ebmlMaxIdLength, 4),
        number(ID.ebmlMaxSizeLength, 8),
        element(ID.docType, text("webm")),
        number(ID.docTypeVersion, 4),
        number(ID.docTypeReadVersion, 2),
    );
    const info = element(
        ID.info,
        // A millisecond, in nanoseconds.
        number(ID.timestampScale, 1_000_000),
        element(ID.duration, double(duration)),
        element(ID.muxingApp, text("Neore")),
        element(ID.writingApp, text("Neore")),
    );
    const picture = element(ID.video, number(ID.pixelWidth, width), number(ID.pixelHeight, height));
    const track = element(
        ID.track,
        number(ID.trackNumber, VIDEO_TRACK),
        number(ID.trackUid, 1),
        number(ID.trackType, 1),
        element(ID.codec, text("V_VP8")),
        picture,
    );
    const tracks = element(ID.tracks, track);
    const clusters = clustersOf(frames).map((group) => {
        const time = group[0]?.time ?? 0;

        return { bytes: element(ID.cluster, number(ID.timestamp, time), ...group.map((frame) => blockOf(frame, time))), time };
    });
    const cues: Uint8Array[] = [];
    // Counted from where the segment's content begins.
    let position = info.length + tracks.length;

    for (const { bytes, time } of clusters) {
        const place = element(ID.cueTrackPositions, number(ID.cueTrack, VIDEO_TRACK), number(ID.clusterPosition, position));

        cues.push(element(ID.cue, number(ID.cueTime, time), place));
        position += bytes.length;
    }

    return concat([head, element(ID.segment, info, tracks, ...clusters.map(({ bytes }) => bytes), element(ID.cues, ...cues))]);
};
