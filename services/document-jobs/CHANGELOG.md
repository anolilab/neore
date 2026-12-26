# Changelog

## 0.1.0

<sub>2026-12-26</sub>

- feat(chat): read documents through the container jobs service, behind a flag (#1923)
- chore(repo-rules): add rules for clocks, text cuts, test stamps and stubs, and unpinned images (#1796)
- fix(document-parser): stop an ODP panic, keep BCC out of email text, and bound the ODP merge (#1801)
- feat(document-parser): email, images and tuned OCR on the native server, and ODP slide text (#1777)
- feat(document-jobs): pin the parser container to the EU and add a staging placement probe (#1742)
- feat(document-parser): front Worker and per-job Durable Object for the parser container, off by default (#1698)
