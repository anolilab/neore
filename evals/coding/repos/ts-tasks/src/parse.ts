/** "buy milk #home #errand" -> the title and the tags. */
export const parseTask = (line: string): { title: string; tags: string[] } => {
  const words = line.split(" ");
  const tags = words.filter((word) => word.startsWith("#")).map((word) => word.slice(1));
  const title = words.filter((word) => !word.startsWith("#")).join(" ");
  return { title, tags };
};
