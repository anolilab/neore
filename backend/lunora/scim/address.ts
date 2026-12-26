import { canonicalEmail } from "@lunora/auth";

import { domainOfEmail } from "../organization-security/domain-name";

export const isAddress = (value: string): boolean => domainOfEmail(value) !== undefined;

/** An address as rows are found by it: the form better-auth compares accounts in. */
export const addressKey = (address: string): string => canonicalEmail(address);
