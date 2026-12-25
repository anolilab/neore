/** "buy milk #home #errand" -> the title and the tags. */
export const parseTask = (line: string): { title: string; tags: string[] } => {
  const words = line.split(/\s+/).filter((word) => word !== "");
  const tags = [...new Set(words.filter((word) => word.startsWith("#") && word.length > 1).map((word) => word.slice(1)))];
  const title = words.filter((word) => !word.startsWith("#")).join(" ");
  return { title, tags };
};
