/**
 * The secrets a command or a task title can hold that `redactSecrets` leaves, and the ordinary ones that stay readable.
 */
import { describe, expect, it } from "vitest";

import { WITHHELD_TITLE } from "../../agent/work-state";
import { redactSecrets } from "../../lib/secret-redaction";
import { holdsBareSecret } from "./bare-secret";
import { checkLabelOf } from "./work-checkpoint";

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
        ["a password with a slash in an address", `psql postgres://app:pa/${PASSWORD}@db.internal/prod`],
        ["a token as the user of an address", `git clone https://a1b2c3tok@example.com/x/y`],
        ["credentials for a one-word host", `ssh deploy:${PASSWORD}@build`],
        ["credentials for a host and port", `dial deploy:${PASSWORD}@db:5432`],
        ["a random token with separators", `publish ${["aB3xK9", "mQ2pL7", "wE4rT8"].join("-")}`],
        ["a random token with one separator", `publish ${["aB3", "xK9mQ2pL7wE4"].join("_")}`],
        ["a secret word inside a variable's name", `${["SECRET", "KEY", "BASE"].join("_")}=letmein make`],
        ["a numbered secret variable", `${["TOKEN", "2"].join("")}=letmein-now make`],
        ["a single-quoted value starting with $", `${NAMED}='$ecret99' make`],
        ["-p of another sign-in", "podman login -u me -p letmein"],
        ["-p of a sign-in with a dashed value", "login -p correct-horse-9"],
        ["-p attached to mysqldump", `mysqldump -u root -p${PASSWORD} prod`],
        ["-p of a MongoDB tool", "mongodump -p letmein"],
        ["a flag with an underscore", `tool --admin_password ${PASSWORD}`],
        ["a camel-case flag", `tool --adminPassword ${PASSWORD}`],
        ["a flag for one stage", `tool --db-password-prod ${PASSWORD}`],
        ["a password starting with a dash", `tool --password -Xy12ab`],
        ["-u with a numeric password", `curl ${USER_FLAG} admin:123456 https://example.com`],
        ["-u attached", `curl ${USER_FLAG}${PAIR} https://example.com`],
        ["-u among other flags", `curl -s${USER_FLAG.slice(1)} ${PAIR} https://example.com`],
        ["a long token of lower-case letters and digits", `publish ${["k3j4h5k3j4", "h5k3j4h5k3"].join("")}`],
        ["credentials at the end of a sentence", `use deploy:${PASSWORD}@db.example.com.`],
        ["-p in backticks", `run \`-p ${PASSWORD}\``],
        ["-u in brackets", `call it (${USER_FLAG} ${PAIR})`],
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
        "Add --token flag to the CLI",
        "Add --password, --token flags",
        "Make --token optional and fix the --password bug.",
        "Parse --token correctly",
        "BETTER_AUTH_URL=http://localhost:3000 TOKEN_LIMIT=10000 pnpm dev",
        `docker run ${USER_FLAG} $(id -u):$(id -g) image`,
        "Document --password option handling",
        "Fix --token parsing and the --api-key option",
        "Fix login -p handling",
        "React key=index in list",
        "Set sortKey=createdAt and foreignKey=userId",
        "NODE_VERSION=node22 TARGET=es2022 CACHE_KEY=v2 make",
        "SSH_AUTH_SOCK=/tmp/agent.sock ssh-add",
        "cargo test -p base64",
        "mkdir -p out2024",
        "tsc -p tsconfig2",
        "mysql -u root -p mydb",
        "docker login ghcr.io && docker run -p 80:80 image",
        `docker run ${USER_FLAG} node:node image`,
        `docker run -${USER_FLAG}ser root:root image`,
        "git push -u origin HEAD:main",
        "curl https://example.com:443/@scope/pkg",
        "rustup target add x86_64-unknown-linux-gnu us-east-1a-x86-v2",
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
        `gh auth ${PASSWORD}`,
        `mysql -u root -p${PASSWORD}`,
        `FOO=${PASSWORD} make deploy`,
        `publish ${SHORT_TOKEN}`,
    ])("withholds %s whole", (command) => {
        expect(checkLabelOf(command)).toBe(WITHHELD_TITLE);
    });

    it.each([
        ["python3 -m pytest", "python3"],
        ["pnpm test:e2e", "pnpm test:e2e"],
        ["aws s3 sync", "aws s3 sync"],
        ["cargo test -p device-core", "cargo test"],
        ["git show 6d4676087", "git show 6d4676087"],
        ["docker logs a1b2c3d4e5f6", "docker logs a1b2c3d4e5f6"],
        ["pnpm add i18next", "pnpm add i18next"],
        ["git checkout RDGA123", "git checkout RDGA123"],
    ])("keeps %s", (command, label) => {
        expect(checkLabelOf(command)).toBe(label);
    });
});
