/**
 * One page of the admin feedback list; the route loader preloads the first with the same size.
 *
 * Lives apart from the page component on purpose: a route file that imports anything from the module
 * holding its component keeps that component out of the route's lazy chunk and in the entry chunk.
 */
export const FEEDBACK_PAGE_SIZE = 20;
