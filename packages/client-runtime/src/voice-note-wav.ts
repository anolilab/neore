/** The rate a voice note is recorded at. With one channel of 16-bit samples, a second weighs 32,000 bytes. */
export const VOICE_NOTE_SAMPLE_RATE = 16_000;

const BYTES_PER_SAMPLE = 2;
const HEADER_BYTES = 44;

/**
 * A WAV file from little-endian 16-bit samples of one channel at 16 kHz. The server takes a voice note in this layout only
 * (`content-sniff.ts` in the backend): a 16-byte format chunk right after the RIFF header, then the samples.
 */
export const voiceNoteWav = (chunks: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
    const dataBytes = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
    const wav = new Uint8Array(HEADER_BYTES + dataBytes);
    const view = new DataView(wav.buffer);
    const writeAscii = (offset: number, text: string): void => {
        wav.set(new TextEncoder().encode(text), offset);
    };

    writeAscii(0, "RIFF");
    view.setUint32(4, HEADER_BYTES - 8 + dataBytes, true);
    writeAscii(8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    // PCM, one channel.
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, VOICE_NOTE_SAMPLE_RATE, true);
    view.setUint32(28, VOICE_NOTE_SAMPLE_RATE * BYTES_PER_SAMPLE, true);
    view.setUint16(32, BYTES_PER_SAMPLE, true);
    view.setUint16(34, BYTES_PER_SAMPLE * 8, true);
    writeAscii(36, "data");
    view.setUint32(40, dataBytes, true);

    let offset = HEADER_BYTES;

    for (const chunk of chunks) {
        wav.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return wav;
};
