/**
 * Node's file calls without Electron's change to them: in the app, `node:fs` shows a file named `*.asar` as a folder, so code that lists, judges or
 * deletes a person's files must not use it. Outside Electron (the tests) there is only the one.
 */
import type fs from "node:fs";
// eslint-disable-next-line import/no-namespace -- the module as a whole is what is chosen, and a test that replaces one of its calls replaces it here
import * as promises from "node:fs/promises";

const original = process.getBuiltinModule("original-fs") as typeof fs | undefined;

export const originalFiles: typeof promises = original?.promises ?? promises;
