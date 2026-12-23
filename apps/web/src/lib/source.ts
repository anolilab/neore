import { loader } from "fumadocs-core/source";

import docs from "@/lib/docs-collection";

const docsSource = loader({
    baseUrl: "/docs",
    source: docs.toFumadocsSource(),
});

export default docsSource;
