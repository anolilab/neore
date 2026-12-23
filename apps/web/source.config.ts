import { defineConfig } from "fumadocs-mdx/config";
import remarkDirective from "remark-directive";

export default defineConfig({
    mdxOptions: {
        remarkPlugins: [remarkDirective],
    },
});
