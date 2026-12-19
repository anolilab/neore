import { DEVELOP_DRIVER } from "../../source-control/develop-driver";

/**
 * Whether disconnecting this grant must purge what Develop cached. The grant row names its connector only through its definition row,
 * so `slug` is unknown when that row is gone. An unknown connector is purged as if it backed Develop: what that costs is a re-read,
 * where skipping it could leave a private pull request on screen after its access ended.
 */
export const backsDevelop = (slug: string | undefined): boolean => slug === undefined || slug === DEVELOP_DRIVER.view.connectorSlug;
