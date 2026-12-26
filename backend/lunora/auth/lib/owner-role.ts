/** Better Auth can store several organization roles comma-joined ("admin,owner"); a member is an owner when one of them is `owner`. */
export const isOwnerRole = (role: string | null | undefined): boolean => !!role && role.split(",").some((part) => part.trim() === "owner");
