import * as z from "zod";

const EMAIL_ADDRESS_RE = /^[^\s@]+@[^\s@][^\s.@]*\.[^\s@]+$/;

/** Every refused address gets the one message, which the caller translates (`useEmailSchema`). */
const createEmailSchema = (error: string) =>
    z
        .string()
        .min(5, { error })
        .max(254, { error })
        .refine(
            (value) => {
                // Basic email structure check
                if (!EMAIL_ADDRESS_RE.test(value)) {
                    return false;
                }

                const [local, domain] = value.split("@", 2);

                if (!local || !domain) {
                    return false;
                }

                // Block aliasing via "+"
                if (local.includes("+")) {
                    return false;
                }

                // Block double dots in local or domain
                if (local.includes("..") || domain.includes("..")) {
                    return false;
                }

                // Local part must not start or end with "."
                if (local.startsWith(".") || local.endsWith(".")) {
                    return false;
                }

                // Domain must have at least one dot (e.g., gmail.com)
                if (!domain.includes(".")) {
                    return false;
                }

                // Domain TLD must be at least 2 chars
                const domainParts = domain.split(".");
                const tld = domainParts.at(-1);

                return !(!tld || tld.length < 2);
            },
            {
                error,
            },
        );

export default createEmailSchema;
