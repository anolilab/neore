# Changelog

## 0.1.0

<sub>2027-01-02</sub>

- fix(document-jobs): run under wrangler dev and correct the local steps (#2373)
- fix(document-jobs): count the whitespace the text writer holds back against its limit (#2052)
- feat(document-jobs): accept owner-prefixed knowledge keys bound to knowledge file ids (#2000)
- feat(chat): read documents through the container jobs service, behind a flag (#1923)
- chore(repo-rules): add rules for clocks, text cuts, test stamps and stubs, and unpinned images (#1796)
- fix(document-parser): stop an ODP panic, keep BCC out of email text, and bound the ODP merge (#1801)
- feat(document-parser): email, images and tuned OCR on the native server, and ODP slide text (#1777)
- feat(document-jobs): pin the parser container to the EU and add a staging placement probe (#1742)
- feat(document-parser): front Worker and per-job Durable Object for the parser container, off by default (#1698)
