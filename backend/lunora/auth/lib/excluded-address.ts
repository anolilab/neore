import { canonicalEmail } from "@lunora/auth";

import { keyedDigest } from "../../lib/encryption";

/**
 * How `organizationExclusions` names a person an owner removed: a keyed digest of their address, so the row says nothing without our key and
 * still finds them after they deleted their account and made another. `ada+work@acme.com` and `ada@acme.com` are one mailbox; an alias
 * the company set up is not visible from here.
 */
export const excludedAddressDigest = async (email: string): Promise<string> => {
    const address = canonicalEmail(email);
    const at = address.lastIndexOf("@");
    const [mailbox] = address.slice(0, at).split("+", 1);

    return await keyedDigest(`${mailbox ?? ""}${address.slice(at)}`, "excluded-addresses");
};
