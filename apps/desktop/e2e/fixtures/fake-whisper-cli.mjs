#!/usr/bin/env node
// A stand-in for `whisper-cli` in tests: the same arguments in, text on stdout out. It reads a WAV from
// stdin (`-f -`), checks the model path it was given, and says how much audio it heard.
// The helper's environment is allowlisted, so its behaviour comes from the model file's text instead:
//   "blank" → prints only a silence annotation
//   "die"   → kills itself once the audio has arrived
//   "echo"  → says the prompt back as its only segment, as the real one can on silence
//   "usage" → prints its arguments to stderr, as the real helper's usage text does, and exits with an error
//   anything else → recognises
// Like the real one, a lone `@file` argument is a list of arguments, one per line. With `--prompt` it adds one segment that
// repeats the prompt, so a test can see that the words arrived.
import { existsSync, readFileSync } from "node:fs";

const raw = process.argv.slice(2);
const args = raw.length === 1 && raw[0].startsWith("@") ? readFileSync(raw[0].slice(1), "utf8").split("\n").filter((line, index, lines) => index < lines.length - 1 || line !== "") : raw;
const valueOf = (flag) => args[args.indexOf(flag) + 1];
const model = valueOf("-m");

if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write("fake whisper-cli\n");
    process.exit(0);
}

if (valueOf("-f") !== "-" || model === undefined || !existsSync(model)) {
    process.stderr.write(`fake-whisper-cli: bad arguments ${args.join(" ")}\n`);
    process.exit(2);
}

const mode = readFileSync(model, "utf8").slice(0, 16).trim();

if (mode === "usage") {
    process.stderr.write(`usage: fake-whisper-cli ${args.join(" ")}\n`);
    process.exit(2);
}

const chunks = [];

for await (const chunk of process.stdin) {
    chunks.push(chunk);
}

const wav = Buffer.concat(chunks);

if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE" || wav.readUInt32LE(24) !== 16_000 || wav.readUInt16LE(22) !== 1) {
    process.stderr.write("fake-whisper-cli: not a 16 kHz mono WAV\n");
    process.exit(3);
}

if (mode === "die") {
    process.kill(process.pid, "SIGKILL");
}

const samples = (wav.length - 44) / 2;
const prompt = args.includes("--prompt") ? valueOf("--prompt") : undefined;
const promptSegment = prompt === undefined ? "" : `[00:00:02.000 --> 00:00:03.000]   Prompt: ${prompt}\n`;

if (mode === "echo") {
    process.stdout.write(`\n[00:00:00.000 --> 00:00:30.000]   ${prompt ?? ""}\n`);
} else if (mode === "blank") {
    process.stdout.write("\n[00:00:00.000 --> 00:00:30.000]   [BLANK_AUDIO]\n");
} else {
    // What the real helper prints with `-of`: a leading blank line, and each segment behind its timestamps.
    process.stdout.write(`\n[00:00:00.000 --> 00:00:01.000]   Hello from the fake recogniser, ${samples} samples.\n[00:00:01.000 --> 00:00:02.000]   Second segment.\n${promptSegment}`);
}
