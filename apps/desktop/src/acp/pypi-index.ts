/**
 * What the Python Package Index says about one exact version of a package: the wheel to install, its hash and the Pythons
 * it runs on. As with npm, the ACP registry carries no hash for a `uvx` agent, so this is the only integrity there is, and
 * it is the index's word at the moment of the lookup, not the publisher's (trust on first use). It is read BEFORE the person
 * confirms and shown to them; the download is later checked against exactly this value by the core.
 */

import { readCapped } from "./capped-body";
import { fetchHttps } from "./registry";

export const PYPI = "https://pypi.org";
const PYPI_HOST = new URL(PYPI).host;

/** The only host a wheel may be served from, on any hop of a redirect. */
export const PYPI_FILES_HOST = "files.pythonhosted.org";

const LOOKUP_TIMEOUT_MS = 15_000;
/** The core's limit on the recorded source (`validate_provenance`), in bytes: a longer address would fail after the download. */
const MAX_SOURCE_BYTES = 1000;
const MAX_METADATA_BYTES = 5 * 1024 * 1024;
const SHA256 = /^[a-f\d]{64}$/u;
/** A wheel without compiled code: it runs on every computer, so nothing about this one decides which file is right. */
const PURE_WHEEL = /^[\w.!+]+-[\w.!+]+-(?:py2\.)?py3-none-any\.whl$/u;
/** A list of version comparisons (`<3.16,>=3.12`). It becomes an argument of uv, so nothing else passes. */
const REQUIRES_PYTHON = /^\s*[!<=>~]={0,2}\s*\d[\d.*]*(?:\s*,\s*[!<=>~]={0,2}\s*\d[\d.*]*)*\s*$/u;
const NAME_SEPARATORS = /[-_.]+/gu;
/** What the installer needs itself, for a package that names no Python. */
const ANY_PYTHON = ">=3.9";

export interface PypiWheel {
    fileName: string;
    /** The Pythons it runs on, as a version specifier. */
    requiresPython: string;
    /** Lowercase hex, from the index's `digests.sha256`. */
    sha256: string;
    url: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A package name as the index compares them. */
const normalizedName = (name: string): string => name.replaceAll(NAME_SEPARATORS, "-").toLowerCase();

export const pypiVersionUrl = (name: string, version: string): string => `${PYPI}/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`;

/** The wheel among a version's files, with its hash and an address on the index's own file host. `what` names the version in a refusal. */
const pickWheel = (urls: unknown, what: string): Omit<PypiWheel, "requiresPython"> => {
    const files = Array.isArray(urls) ? (urls as unknown[]) : [];
    const wheel = files.filter((file) => isRecord(file)).find((file) => file.packagetype === "bdist_wheel" && typeof file.filename === "string" && PURE_WHEEL.test(file.filename));

    if (wheel === undefined) {
        throw new Error(`${what} has no ready-to-run package (a wheel for every computer), and building one would run its code, so Neore does not install it.`);
    }

    const sha256 = isRecord(wheel.digests) ? wheel.digests.sha256 : undefined;

    if (typeof sha256 !== "string" || !SHA256.test(sha256)) {
        throw new Error(`The Python Package Index publishes no SHA-256 for ${what}, so Neore cannot verify the download.`);
    }

    let url: URL;

    try {
        url = new URL(String(wheel.url));
    } catch {
        throw new Error("The Python Package Index gave a download address that is not a valid URL.");
    }

    if (url.protocol !== "https:" || url.host !== PYPI_FILES_HOST) {
        throw new Error("The Python Package Index points the download somewhere other than its own file host over https.");
    }

    if (Buffer.byteLength(url.href) > MAX_SOURCE_BYTES) {
        throw new Error("The Python Package Index gave a download address longer than Neore records.");
    }

    return { fileName: String(wheel.filename), sha256, url: url.href };
};

/**
 * Looks up `name` at `version`. Refuses an answer for another package or version, a version its publisher withdrew, one with no
 * wheel for every computer (a source distribution runs its build to install), and a file that is not served over https by the
 * index's own file host.
 */
export const lookupPypiWheel = async (fetchImpl: typeof fetch, name: string, version: string): Promise<PypiWheel> => {
    const response = await fetchHttps(fetchImpl, pypiVersionUrl(name, version), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) }, PYPI_HOST);

    if (!response.ok) {
        await response.body?.cancel();

        throw new Error(response.status === 404 ? `The Python Package Index does not list ${name} ${version}.` : `The Python Package Index answered ${String(response.status)}.`);
    }

    const body: unknown = JSON.parse(await readCapped(response, MAX_METADATA_BYTES));
    const info = isRecord(body) && isRecord(body.info) ? body.info : {};

    if (typeof info.name !== "string" || normalizedName(info.name) !== normalizedName(name) || info.version !== version) {
        throw new Error(`The Python Package Index answered for a different package or version than ${name} ${version}.`);
    }

    if (info.yanked === true) {
        throw new Error(`Its publisher withdrew ${name} ${version} from the Python Package Index.`);
    }

    const file = pickWheel(isRecord(body) ? body.urls : undefined, `${name} ${version}`);
    const requires = typeof info.requires_python === "string" && info.requires_python.trim() !== "" ? info.requires_python : ANY_PYTHON;

    if (!REQUIRES_PYTHON.test(requires)) {
        throw new Error(`${name} ${version} names the Pythons it runs on in a form Neore does not know.`);
    }

    return { ...file, requiresPython: requires.trim() };
};
