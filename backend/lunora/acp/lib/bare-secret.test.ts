/**
 * The secrets a command or a task title can hold that `redactSecrets` leaves, and the ordinary ones that stay readable.
 */
import { describe, expect, it } from "vitest";

import { redactSecrets } from "../../lib/secret-redaction";
import { holdsBareSecret } from "./bare-secret";
import { checkLabelOf } from "./work-checkpoint";

const WITHHELD = "[withheld: looked like a secret]";

// Built from parts so this file holds no literal that looks like a credential.
const PASSWORD = ["hunt", "er2"].join("");
const SHORT_TOKEN = ["Zq8xK2mP", "9vL4nR7tB1wC"].join("");
const HEX = ["3f2a9c1b", "7e4d8a0f"].join("").repeat(2);
// A flag or a name put in by the test, so no line reads as a real credential to a scanner.
const USER_FLAG = "-u";
const NAMED = ["DB", "PASS"].join("_");
const PAIR = ["admin", PASSWORD].join(":");

describe("holdsBareSecret", () => {
    it.each([
        ["a password flag", `tool --password ${PASSWORD}`],
        ["a password flag with =", `tool --password=${PASSWORD}`],
        ["a token flag", `gh auth login --with-token ${PASSWORD}`],
        ["an api key flag", `deploy --api-key ${PASSWORD}`],
        ["a client secret flag", `tool --client-secret "${PASSWORD}"`],
        ["a secret key flag", `tool --secret-key ${PASSWORD}`],
        ["-p before a password", `login -p ${PASSWORD}`],
        ["-p of a database client", `mysql -p ${PASSWORD}`],
        ["-p attached to its value", `mysql -p${PASSWORD}`],
        ["-p of sshpass, whatever the value", "sshpass -p changeme ssh host"],
        ["-u with a pair", `curl ${USER_FLAG} ${PAIR} https://example.com`],
        ["credentials in an address", `git clone https://deploy:${PASSWORD}@example.com/repo`],
        ["an address with no user name", `redis-cli -u redis://:${PASSWORD}@cache:6379`],
        ["credentials with no scheme", `ssh deploy:${PASSWORD}@build.example.com`],
        ["credentials for an IP address", `connect deploy:${PASSWORD}@10.0.0.12`],
        ["an env prefix named as a secret", `${NAMED}=letmein make migrate`],
        ["an env prefix with a password for a value", `FOO=${PASSWORD} make`],
        ["a quoted env prefix", `SIGNING_KEY='${PASSWORD}' make`],
        ["a short random token", `publish ${SHORT_TOKEN}`],
        ["a hex key", `call ${HEX} now`],
    ])("finds %s", (_name, text) => {
        expect(holdsBareSecret(text)).toBe(true);
    });

    it.each([
        "cargo test -p device-core",
        "pnpm --filter @neore/web test",
        "docker run -p 8080:80 -u 1000:1000 image",
        "mkdir -p src/features/chat",
        "CI=1 NODE_ENV=production pnpm build",
        "SKIP_AUTH=1 TOKEN=$TOKEN pnpm dev",
        "psql --no-password mydb",
        "docker login --password-stdin registry.example.com",
        "git show 3a10292eb2ea6a4bc6bf3ebf4b35fb6fbe0d41b7",
        "git clone git@github.com:anolilab/repo.git",
        "pnpm add alias@npm:react@18.3.1",
        "Rename useHostSessionStore2026 and convertV2ToV3Schema2024",
        "Fix thread 0036af5a-b8a6-4c90-8d2a-691bae838696",
        "Add OAuth2 login for ops: bob@example.com",
    ])("leaves %s readable", (text) => {
        expect(holdsBareSecret(text)).toBe(false);
    });

    it("covers what redactSecrets alone leaves", () => {
        for (const text of [`tool --password ${PASSWORD}`, `git clone https://deploy:${PASSWORD}@example.com/repo`, `FOO=${PASSWORD} make`, SHORT_TOKEN]) {
            expect(redactSecrets(text)).toBe(text);
        }
    });
});

describe("checkLabelOf with a bare secret", () => {
    it.each([
        `sshpass ${PASSWORD} ssh host`,
        `vault login ${PASSWORD}`,
        `mysql -u root -p${PASSWORD}`,
        `FOO=${PASSWORD} make deploy`,
        `publish ${SHORT_TOKEN}`,
    ])("withholds %s whole", (command) => {
        expect(checkLabelOf(command)).toBe(WITHHELD);
    });

    it.each([
        ["python3 -m pytest", "python3"],
        ["pnpm test:e2e", "pnpm test:e2e"],
        ["aws s3 sync", "aws s3 sync"],
        ["cargo test -p device-core", "cargo test"],
    ])("keeps %s", (command, label) => {
        expect(checkLabelOf(command)).toBe(label);
    });
});
