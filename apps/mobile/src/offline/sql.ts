export type SqlParameter = number | string | null;

/** Where the second file of the cache lies, which holds what is a copy of nothing (`kept-file.ts`). */
export interface KeptFile {
    /** Its full path. Fails when its folder cannot be had. */
    path: () => Promise<string>;
    /** Deletes it. One that is not there is deleted already. */
    remove: () => Promise<void>;
}

/** The slice of expo-sqlite's async database the cache uses. Tests hand it a `node:sqlite` one. */
export interface SqlDatabase {
    execAsync: (source: string) => Promise<void>;
    getAllAsync: <T>(source: string, params?: SqlParameter[]) => Promise<T[]>;
    kept: KeptFile;
    runAsync: (source: string, params?: SqlParameter[]) => Promise<unknown>;
    withTransactionAsync: (task: () => Promise<void>) => Promise<void>;
}
