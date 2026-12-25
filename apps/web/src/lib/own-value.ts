/**
 * The value `record` holds under `key`, or `undefined`. A lookup by a key that came from outside (a file's extension, a code fence's
 * language, a clipboard's mode) must not reach `Object.prototype`: `record["constructor"]` is a function, not a missing key.
 */
const ownValue = <T>(record: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

export default ownValue;
