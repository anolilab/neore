/* eslint-disable max-classes-per-file, @typescript-eslint/no-use-before-define, unicorn/no-null -- a stand-in for the two classes of expo-file-system, which cannot load in Node */

/** The phone's files by path, each with when it was written, for the tests that move and delete recordings. */
export const disk = new Map<string, number>();

/** What was deleted, in order. */
export const deleted: string[] = [];

type Part = string | { uri: string };

const uriOf = (part: Part): string => {
    if (typeof part === "string") {
        return part;
    }

    return part.uri;
};

const join = (parts: ReadonlyArray<Part>): string => parts.map((part) => uriOf(part)).join("/");

/** As on Android: a path in the no-backup folder with nothing at it may not be written, whatever its folder allows. */
const refuseNew = (uri: string): void => {
    if (uri.startsWith("file:///no-backup/") && !disk.has(uri)) {
        throw new Error("Missing 'WRITE' permission.");
    }
};

class File {
    public uri: string;

    public constructor(...parts: Part[]) {
        this.uri = join(parts);
    }

    public get exists(): boolean {
        return disk.has(this.uri);
    }

    public get modificationTime(): number | null {
        return disk.get(this.uri) ?? null;
    }

    public get name(): string {
        return this.uri.split("/").at(-1) ?? "";
    }

    public get parentDirectory(): Directory {
        return new Directory(this.uri.slice(0, this.uri.lastIndexOf("/")));
    }

    public delete(): void {
        deleted.push(this.uri);
        disk.delete(this.uri);
    }

    public async move(to: Directory | File): Promise<void> {
        const writtenAt = disk.get(this.uri);

        if (writtenAt === undefined) {
            throw new Error("No such file.");
        }

        if (to instanceof File) {
            refuseNew(to.uri);
        }

        disk.delete(this.uri);
        this.uri = to instanceof File ? to.uri : `${to.uri}/${this.name}`;
        disk.set(this.uri, writtenAt);
    }

    public rename(name: string): void {
        const writtenAt = disk.get(this.uri) ?? 0;

        disk.delete(this.uri);
        this.uri = `${this.parentDirectory.uri}/${name}`;
        disk.set(this.uri, writtenAt);
    }
}

class Directory {
    public readonly uri: string;

    public constructor(...parts: Part[]) {
        this.uri = join(parts);
    }

    public get exists(): boolean {
        return this.list().length > 0;
    }

    public create(): void {
        refuseNew(this.uri);
    }

    public createDirectory(name: string): Directory {
        return new Directory(this, name);
    }

    public delete(): void {
        for (const file of this.list()) {
            file.delete();
        }
    }

    public list(): File[] {
        return disk.keys().filter((uri) => uri.startsWith(`${this.uri}/`)).map((uri) => new File(uri)).toArray();
    }
}

export const fileSystem = { Directory, File, Paths: { cache: { uri: "file:///cache" } } };
