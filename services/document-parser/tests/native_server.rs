//! The native server, end to end: the real binary on a loopback port, over HTTP.
//!
//! The slicing tests need `qpdf`. Where it is missing they skip with a note, except in CI (`CI`
//! set), where a missing qpdf fails them: a runner without it must not look green.
//! The tests that make a child crash or hang use mime types only a debug build knows.

use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicU32, Ordering},
    time::{Duration, Instant},
};

use serde_json::Value;

static COUNTER: AtomicU32 = AtomicU32::new(0);

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(format!(
        "{}/test/fixtures/{name}",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap()
}

fn qpdf_available() -> bool {
    Command::new("qpdf")
        .arg("--version")
        .stdout(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// `true` when the test may run. Without qpdf: a skip, or a failure in CI.
fn need_qpdf() -> bool {
    if qpdf_available() {
        return true;
    }

    assert!(
        std::env::var_os("CI").is_none(),
        "qpdf is not installed: `apt-get install qpdf` before the tests"
    );
    eprintln!("skipped: qpdf is not installed");

    false
}

/// A scratch directory, removed on drop.
struct Scratch(PathBuf);

impl Scratch {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "docparser-{label}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));

        std::fs::create_dir_all(&path).unwrap();

        Self(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Server {
    child: Child,
    port: u16,
    root: Scratch,
}

impl Server {
    fn start(envs: &[(&str, &str)]) -> Self {
        Self::start_in(Scratch::new("server"), envs)
    }

    fn start_in(root: Scratch, envs: &[(&str, &str)]) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_server"));

        command
            .env("BIND", "127.0.0.1")
            .env("PORT", "0")
            .env("DOC_PARSER_JOBS_DIR", root.0.join("jobs"))
            .stderr(Stdio::piped())
            .stdout(Stdio::null());

        for (key, value) in envs {
            command.env(key, value);
        }

        let mut child = command.spawn().unwrap();
        let mut lines = BufReader::new(child.stderr.take().unwrap());
        let mut line = String::new();

        // "document-parser listening on 127.0.0.1:PORT"
        lines.read_line(&mut line).unwrap();

        let port = line
            .trim()
            .rsplit(':')
            .next()
            .and_then(|port| port.parse().ok())
            .unwrap_or_else(|| panic!("no port in {line:?}"));

        // Keep draining stderr so the server never blocks on a full pipe.
        std::thread::spawn(move || {
            let mut sink = String::new();

            while lines.read_line(&mut sink).is_ok_and(|read| read > 0) {
                sink.clear();
            }
        });

        Self { child, port, root }
    }

    fn jobs_dir(&self) -> PathBuf {
        self.root.0.join("jobs")
    }

    fn send(&self, method: &str, path: &str, body: &[u8]) -> Response {
        let mut stream = self.open(method, path, body);
        let mut raw = Vec::new();

        stream.read_to_end(&mut raw).unwrap();

        Response::parse(&raw)
    }

    /// Sends the request and returns the open connection (HTTP/1.0: the body ends at close).
    fn open(&self, method: &str, path: &str, body: &[u8]) -> TcpStream {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();

        stream
            .set_read_timeout(Some(Duration::from_secs(120)))
            .unwrap();
        write!(
            stream,
            "{method} {path} HTTP/1.0\r\nHost: test\r\nContent-Length: {}\r\n\r\n",
            body.len()
        )
        .unwrap();
        // A refusal can come before the body is sent, and close the connection.
        let _ = stream.write_all(body);

        stream
    }

    fn put(&self, id: &str, part: u32, body: &[u8]) -> Response {
        self.send("PUT", &format!("/jobs/{id}/parts/{part}"), body)
    }

    fn extract(&self, id: &str, query: &str) -> Vec<Value> {
        // `parts` is required; every upload here is one part unless the test says otherwise.
        let parts = if query.contains("parts=") {
            ""
        } else {
            "&parts=1"
        };
        let response = self.send("POST", &format!("/jobs/{id}/extract?{query}{parts}"), b"");

        assert_eq!(
            response.status,
            200,
            "{}",
            String::from_utf8_lossy(&response.body)
        );

        events(&response.body)
    }

    /// Uploads `body` as one part and extracts it.
    fn run(&self, id: &str, body: &[u8], query: &str) -> Vec<Value> {
        assert_eq!(self.put(id, 0, body).status, 200);

        self.extract(id, query)
    }

    fn active_jobs(&self) -> u64 {
        let health = self.send("GET", "/health", b"");

        assert_eq!(health.status, 200);

        serde_json::from_slice::<Value>(&health.body).unwrap()["activeJobs"]
            .as_u64()
            .unwrap()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Response {
    status: u16,
    body: Vec<u8>,
}

impl Response {
    fn parse(raw: &[u8]) -> Self {
        let split = raw
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("a response with headers");
        let head = String::from_utf8_lossy(&raw[..split]);
        let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();

        Self {
            status,
            body: raw[split + 4..].to_vec(),
        }
    }
}

fn events(body: &[u8]) -> Vec<Value> {
    body.split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| {
            serde_json::from_slice::<Value>(line)
                .unwrap_or_else(|_| panic!("not JSON: {}", String::from_utf8_lossy(line)))
        })
        // A ping is a heartbeat, and arrives whenever a slice is slow.
        .filter(|event| event["type"] != "ping")
        .collect()
}

fn kinds(events: &[Value]) -> Vec<&str> {
    events
        .iter()
        .map(|event| event["type"].as_str().unwrap())
        .collect()
}

fn slices(events: &[Value]) -> Vec<&Value> {
    events
        .iter()
        .filter(|event| event["type"] == "slice")
        .collect()
}

/// The pages of every slice, in order: `(pageNumber, content)`.
fn pages(events: &[Value]) -> Vec<(u64, String)> {
    slices(events)
        .iter()
        .flat_map(|slice| slice["pages"].as_array().cloned().unwrap_or_default())
        .map(|page| {
            (
                page["pageNumber"].as_u64().unwrap(),
                page["content"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

/// A PDF of the pages of `sources`, in order, made with qpdf.
fn pdf_of(scratch: &Scratch, sources: &[&str]) -> Vec<u8> {
    let mut command = Command::new("qpdf");
    let out = scratch.0.join("out.pdf");

    command.arg("--empty").arg("--pages");

    for (index, name) in sources.iter().enumerate() {
        let path = scratch.0.join(format!("src-{index}.pdf"));

        std::fs::write(&path, fixture(name)).unwrap();
        command.arg(path);
    }

    let status = command.arg("--").arg(&out).status().unwrap();

    assert!(matches!(status.code(), Some(0 | 3)), "qpdf: {status}");

    std::fs::read(out).unwrap()
}

/// Whether the process is gone (a zombie that is not yet reaped is gone too).
fn process_ended(pid: u32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).map_or(true, |stat| {
        stat.rsplit(") ")
            .next()
            .is_some_and(|rest| rest.starts_with('Z'))
    })
}

fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);

    while !done() {
        assert!(Instant::now() < deadline, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn answers_health() {
    let server = Server::start(&[]);
    let health = server.send("GET", "/health", b"");

    assert_eq!(health.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&health.body).unwrap()["status"],
        "ok"
    );
}

#[test]
fn uploads_a_part_and_extracts_a_pdf() {
    let server = Server::start(&[]);
    let uploaded = server.put("job-1", 0, &fixture("two-pages.pdf"));

    assert_eq!(uploaded.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&uploaded.body).unwrap()["bytes"],
        fixture("two-pages.pdf").len()
    );

    let events = server.extract("job-1", "format=markdown&mime=application/pdf");

    assert_eq!(kinds(&events), ["meta", "slice", "done"]);
    assert_eq!(events[0]["pages"], 2);
    assert_eq!(events[0]["slices"], 1);
    assert_eq!(events[1]["from"], 1);
    assert_eq!(events[1]["to"], 2);

    let read = pages(&events);

    assert_eq!(read.iter().map(|page| page.0).collect::<Vec<_>>(), [1, 2]);
    assert!(
        read.iter().all(|page| !page.1.trim().is_empty()),
        "{read:?}"
    );
    assert_eq!(events[2]["readPages"], 2);

    // The job's files are gone when it ends.
    wait_until("the job directory is removed", || {
        !server.jobs_dir().join("job-1").exists()
    });
    assert_eq!(server.active_jobs(), 0);
}

#[test]
fn assembles_a_file_sent_in_several_parts() {
    let server = Server::start(&[]);
    let body = fixture("two-pages.pdf");
    let (first, rest) = body.split_at(body.len() / 3);
    let (second, third) = rest.split_at(rest.len() / 2);

    // Out of order, and a part sent twice: the last copy of a number wins.
    assert_eq!(server.put("parts", 2, third).status, 200);
    assert_eq!(server.put("parts", 0, b"junk").status, 200);
    assert_eq!(server.put("parts", 0, first).status, 200);
    assert_eq!(server.put("parts", 1, second).status, 200);

    let events = server.extract("parts", "mime=application/pdf&parts=3");

    assert_eq!(kinds(&events), ["meta", "slice", "done"]);
}

#[test]
fn a_missing_part_is_an_error_event() {
    let server = Server::start(&[]);

    assert_eq!(server.put("gap", 0, b"a").status, 200);
    assert_eq!(server.put("gap", 2, b"c").status, 200);

    let events = server.extract("gap", "mime=text/plain");

    assert_eq!(kinds(&events), ["error"]);
    assert_eq!(events[0]["reason"], "missing_part");
    assert_eq!(events[0]["status"], 400);
}

#[test]
fn the_slices_of_a_long_pdf_have_continuous_page_numbers_and_the_text_of_the_whole() {
    if !need_qpdf() {
        return;
    }

    let scratch = Scratch::new("six");
    let six = pdf_of(
        &scratch,
        &["two-pages.pdf", "two-pages.pdf", "two-pages.pdf"],
    );
    let whole = Server::start(&[]).run("whole", &six, "format=markdown&mime=application/pdf");
    let sliced_server = Server::start(&[("DOC_PARSER_SLICE_PAGES", "2")]);
    let sliced = sliced_server.run("sliced", &six, "format=markdown&mime=application/pdf");

    assert_eq!(kinds(&whole), ["meta", "slice", "done"]);
    assert_eq!(kinds(&sliced), ["meta", "slice", "slice", "slice", "done"]);
    assert_eq!(sliced[0]["pages"], 6);
    assert_eq!(sliced[0]["slices"], 3);

    let ranges: Vec<(u64, u64)> = slices(&sliced)
        .iter()
        .map(|slice| {
            (
                slice["from"].as_u64().unwrap(),
                slice["to"].as_u64().unwrap(),
            )
        })
        .collect();

    assert_eq!(ranges, [(1, 2), (3, 4), (5, 6)]);

    // Continuous across slices, and the same text as the whole read.
    let sliced_pages = pages(&sliced);

    assert_eq!(
        sliced_pages.iter().map(|page| page.0).collect::<Vec<_>>(),
        [1, 2, 3, 4, 5, 6]
    );
    assert_eq!(sliced_pages, pages(&whole));

    // Each slice says what became of its pages, and a page of a later slice is the document's.
    for (slice, wanted) in slices(&sliced).iter().zip([2, 2, 2]) {
        assert_eq!(slice["pageOutcomes"]["succeeded"], wanted, "{slice}");
        assert_eq!(slice["pageOutcomes"]["failed"], 0);
    }

    // The slice files are deleted as they are read.
    wait_until("the job directory is removed", || {
        !sliced_server.jobs_dir().join("sliced").exists()
    });
}

#[test]
fn a_resumed_job_skips_the_pages_before_from_page_and_keeps_the_documents_numbers() {
    if !need_qpdf() {
        return;
    }

    let scratch = Scratch::new("resume");
    let six = pdf_of(
        &scratch,
        &["two-pages.pdf", "two-pages.pdf", "two-pages.pdf"],
    );
    let server = Server::start(&[("DOC_PARSER_SLICE_PAGES", "2")]);

    // On a slice boundary: the first slice is not read again.
    assert_eq!(server.put("resume", 0, &six).status, 200);

    let events = server.extract("resume", "format=markdown&mime=application/pdf&fromPage=3");

    assert_eq!(kinds(&events), ["meta", "slice", "slice", "done"]);
    assert_eq!(events[0]["pages"], 6);
    assert_eq!(events[0]["slices"], 2);

    let ranges: Vec<(u64, u64)> = slices(&events)
        .iter()
        .map(|slice| {
            (
                slice["from"].as_u64().unwrap(),
                slice["to"].as_u64().unwrap(),
            )
        })
        .collect();

    assert_eq!(ranges, [(3, 4), (5, 6)]);
    assert_eq!(
        pages(&events).iter().map(|page| page.0).collect::<Vec<_>>(),
        [3, 4, 5, 6]
    );
    assert_eq!(events.last().unwrap()["readPages"], 4);

    // Inside a slice: it is read from there.
    let events = server.run(
        "middle",
        &six,
        "format=markdown&mime=application/pdf&fromPage=4",
    );

    assert_eq!(kinds(&events), ["meta", "slice", "slice", "done"]);
    assert_eq!(slices(&events)[0]["from"], 4);
    assert_eq!(
        pages(&events).iter().map(|page| page.0).collect::<Vec<_>>(),
        [4, 5, 6]
    );
}

#[test]
fn from_page_zero_is_refused() {
    let server = Server::start(&[]);

    assert_eq!(server.put("zero", 0, b"a").status, 200);
    assert_eq!(
        server
            .send("POST", "/jobs/zero/extract?parts=1&fromPage=0", b"")
            .status,
        400
    );
}

#[test]
fn a_plain_read_of_a_sliced_pdf_sends_each_slices_text_as_content() {
    if !need_qpdf() {
        return;
    }

    let scratch = Scratch::new("plain");
    let four = pdf_of(&scratch, &["two-pages.pdf", "two-pages.pdf"]);
    let server = Server::start(&[("DOC_PARSER_SLICE_PAGES", "2")]);
    let events = server.run("plain", &four, "mime=application/pdf");
    let read = slices(&events);

    assert_eq!(read.len(), 2);
    // No `pages` in plain mode: the text of the slice is in `content`.
    assert!(read.iter().all(|slice| slice.get("pages").is_none()));
    assert!(
        read.iter()
            .all(|slice| !slice["content"].as_str().unwrap().trim().is_empty())
    );
}

/// A PDF of `pages` pages, each a titled 3 x 4 table drawn with ruled lines.
fn table_pdf(pages: usize) -> Vec<u8> {
    let stream = |page: usize| {
        let (x0, column, row, y0) = (72, 120, 24, 700);
        let rows = [
            ["Name".to_owned(), "Qty".to_owned(), "Price".to_owned()],
            [format!("apple{page}"), "3".to_owned(), "1.50".to_owned()],
            [format!("pear{page}"), "5".to_owned(), "2.25".to_owned()],
            [format!("plum{page}"), "7".to_owned(), "0.99".to_owned()],
        ];
        // A letter, not a number: a title that changes only in its digits reads as a running header.
        let title = char::from(b'A' + u8::try_from(page).unwrap());
        let mut ops = vec![format!("BT /F1 14 Tf 72 740 Td (Table page {title}) Tj ET")];

        for line in 0..=rows.len() {
            let y = y0 - line * row + row - 6;

            ops.push(format!("{} {y} m {} {y} l S", x0 - 4, x0 - 4 + column * 3));
        }

        for line in 0..=3 {
            let x = x0 - 4 + line * column;

            ops.push(format!(
                "{x} {} m {x} {} l S",
                y0 + row - 6,
                y0 - rows.len() * row + row - 6
            ));
        }

        for (r, cells) in rows.iter().enumerate() {
            for (c, cell) in cells.iter().enumerate() {
                ops.push(format!(
                    "BT /F1 11 Tf {} {} Td ({cell}) Tj ET",
                    x0 + c * column,
                    y0 - r * row
                ));
            }
        }

        ops.join("\n")
    };
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        format!(
            "<< /Type /Pages /Kids [{}] /Count {pages} >>",
            (0..pages)
                .map(|page| format!("{} 0 R", 4 + 2 * page))
                .collect::<Vec<_>>()
                .join(" ")
        ),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
    ];

    for page in 0..pages {
        let content = stream(page + 1);

        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {} 0 R >>",
            5 + 2 * page
        ));
        objects.push(format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        ));
    }

    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();

    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{object}\nendobj\n", index + 1).into_bytes());
    }

    let xref = out.len();

    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).into_bytes());

    for offset in offsets {
        out.extend(format!("{offset:010} 00000 n \n").into_bytes());
    }

    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .into_bytes(),
    );

    out
}

#[test]
fn tables_keep_their_pages_across_slices() {
    if !need_qpdf() {
        return;
    }

    // Four pages with a table each, in slices of two: the table of page 2 is the last thing of the
    // first slice and the table of page 3 the first thing of the second. Whatever the whole read
    // finds, the sliced read finds again, on the same page numbers.
    let pdf = table_pdf(4);
    let tables = |events: &[Value]| -> Vec<(u64, String)> {
        slices(events)
            .iter()
            .flat_map(|slice| slice["tables"].as_array().cloned().unwrap_or_default())
            .map(|table| {
                (
                    table["pageNumber"].as_u64().unwrap(),
                    table["markdown"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    };
    let whole = Server::start(&[]).run("whole", &pdf, "format=markdown&mime=application/pdf");
    let sliced = Server::start(&[("DOC_PARSER_SLICE_PAGES", "2")]).run(
        "sliced",
        &pdf,
        "format=markdown&mime=application/pdf",
    );

    assert_eq!(kinds(&sliced), ["meta", "slice", "slice", "done"]);
    assert_eq!(
        tables(&whole)
            .iter()
            .map(|table| table.0)
            .collect::<Vec<_>>(),
        [1, 2, 3, 4],
        "{whole:?}"
    );
    assert_eq!(tables(&sliced), tables(&whole));
    assert!(tables(&sliced)[2].1.contains("apple3"));

    // Heading detection compares a page with the rest of its slice, so a title can be a heading in
    // one read and not in the other; the text and the numbers are the same.
    let bare = |pages: Vec<(u64, String)>| -> Vec<(u64, String)> {
        pages
            .into_iter()
            .map(|(number, text)| (number, text.trim_start_matches("# ").to_owned()))
            .collect()
    };

    assert_eq!(bare(pages(&sliced)), bare(pages(&whole)));
}

#[test]
fn a_blank_slice_among_text_is_sent_empty_and_the_job_is_done() {
    if !need_qpdf() {
        return;
    }

    let scratch = Scratch::new("blank");
    let pdf = pdf_of(&scratch, &["two-pages.pdf", "scanned.pdf"]);
    let events = Server::start(&[("DOC_PARSER_SLICE_PAGES", "2")]).run(
        "blank",
        &pdf,
        "format=markdown&mime=application/pdf",
    );

    assert_eq!(kinds(&events).last(), Some(&"done"), "{events:?}");
}

#[test]
fn a_pdf_with_no_text_anywhere_is_no_text_and_scanned() {
    let server = Server::start(&[]);
    let events = server.run("scan", &fixture("scanned.pdf"), "mime=application/pdf");
    let error = events.last().unwrap();

    assert_eq!(error["type"], "error");
    assert_eq!(error["status"], 422);
    assert_eq!(error["reason"], "no_text");
    assert_eq!(error["scanned"], true);
}

#[test]
fn a_document_that_is_not_a_pdf_is_read_whole_as_one_slice() {
    let server = Server::start(&[]);
    let docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    let events = server.run("docx", &fixture("sample.docx"), &format!("mime={docx}"));

    assert_eq!(kinds(&events), ["meta", "slice", "done"]);
    assert!(events[0]["pages"].is_null());
    assert_eq!(events[1]["from"], 1);
    assert!(
        events[1]["content"]
            .as_str()
            .unwrap()
            .contains("Quarterly Report")
    );
}

#[test]
fn an_email_is_read_as_its_headers_and_body_with_attachments_by_name_and_size() {
    let server = Server::start(&[]);
    let eml = b"From: Anna <anna@example.com>\r\nTo: bob@example.com\r\nBcc: hidden@example.com\r\nDate: Tue, 15 Dec 2026 10:30:00 +0100\r\nSubject: Plan\r\nMessage-ID: <m1@example.com>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"XX\"\r\n\r\n--XX\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nThe budget is approved.\r\n--XX\r\nContent-Type: text/plain; name=\"notes.txt\"\r\nContent-Disposition: attachment; filename=\"notes.txt\"\r\n\r\nATTACHMENT-BODY\r\n--XX--\r\n";
    let events = server.run("eml", eml, "mime=message/rfc822");

    assert_eq!(kinds(&events), ["meta", "slice", "done"]);

    let content = events[1]["content"].as_str().unwrap();

    assert!(
        content.starts_with(
            "Subject: Plan\nFrom: Anna <anna@example.com>\nTo: bob@example.com\nDate:"
        ),
        "{content}"
    );
    assert!(content.contains("The budget is approved."), "{content}");
    assert!(content.contains("notes.txt ("), "{content}");
    for left_out in ["hidden@example.com", "m1@example.com", "ATTACHMENT-BODY"] {
        assert!(!content.contains(left_out), "{left_out}: {content}");
    }
}

#[test]
fn a_pst_mailbox_is_a_415_event() {
    let server = Server::start(&[]);
    let events = server.run("pst", b"!BDN\0\0\0\0 more", "mime=application/octet-stream");
    let error = events.last().unwrap();

    assert_eq!(error["status"], 415);
    assert_eq!(error["reason"], "unsupported_format");
}

#[test]
fn an_unsupported_type_is_a_415_event() {
    let server = Server::start(&[]);
    let events = server.run("odd", &[0, 1, 2, 3], "mime=application/x-unknown");
    let error = events.last().unwrap();

    assert_eq!(error["status"], 415);
    assert_eq!(error["reason"], "unsupported_format");
    assert_eq!(error["error"], "Unsupported format");
}

#[test]
fn a_corrupt_pdf_is_a_422_event() {
    let server = Server::start(&[]);
    let events = server.run("bad", b"%PDF-1.4 not a pdf", "mime=application/pdf");
    let error = events.last().unwrap();

    assert_eq!(error["status"], 422);
    assert_eq!(error["reason"], "unreadable");
}

#[test]
fn a_pdf_over_the_page_cap_is_refused_from_its_page_count() {
    if !need_qpdf() {
        return;
    }

    let scratch = Scratch::new("cap");
    let pdf = pdf_of(&scratch, &["two-pages.pdf", "two-pages.pdf"]);
    let events =
        Server::start(&[("DOC_PARSER_MAX_PAGES", "3")]).run("cap", &pdf, "mime=application/pdf");

    assert_eq!(kinds(&events), ["error"]);
    assert_eq!(events[0]["status"], 422);
    assert_eq!(events[0]["reason"], "too_many_pages");
    assert_eq!(events[0]["maxPages"], 3);
}

#[test]
fn refuses_a_job_id_or_part_number_that_could_leave_the_jobs_directory() {
    let server = Server::start(&[]);
    let outside = server.root.0.clone();
    let before: Vec<_> = std::fs::read_dir(&outside)
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name())
        .collect();

    for path in [
        "/jobs/%2e%2e/parts/0",
        "/jobs/..%2F..%2Fetc/parts/0",
        "/jobs/a%2Fb/parts/0",
        "/jobs/a%5Cb/parts/0",
        "/jobs/a.b/parts/0",
        "/jobs/%2e%2e%2f%2e%2e%2fparts/0",
        "/jobs/job/parts/..",
        "/jobs/job/parts/%2e%2e",
        "/jobs/job/parts/1%2F2",
        "/jobs/job/parts/-1",
        "/jobs/job/parts/",
    ] {
        let response = server.send("PUT", path, b"x");

        assert!(
            matches!(response.status, 400 | 404),
            "{path} answered {}",
            response.status
        );
    }

    let long = "x".repeat(65);

    assert_eq!(
        server
            .send("PUT", &format!("/jobs/{long}/parts/0"), b"x")
            .status,
        400
    );
    assert_eq!(server.send("POST", "/jobs/a%2Fb/extract", b"").status, 400);
    assert_eq!(server.send("DELETE", "/jobs/%2e%2e", b"").status, 400);
    assert_eq!(server.send("DELETE", "/jobs/..%2Fjobs", b"").status, 400);

    // Nothing was written next to, or above, the jobs directory.
    let after: Vec<_> = std::fs::read_dir(&outside)
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name())
        .collect();

    assert_eq!(before, after);
    assert!(
        !server.jobs_dir().exists()
            || std::fs::read_dir(server.jobs_dir())
                .unwrap()
                .next()
                .is_none()
    );
}

#[test]
fn a_part_over_64_mib_is_refused() {
    let server = Server::start(&[]);
    let mut stream = TcpStream::connect(("127.0.0.1", server.port)).unwrap();

    write!(
        stream,
        "PUT /jobs/big/parts/0 HTTP/1.0\r\nContent-Length: {}\r\n\r\n",
        64 * 1024 * 1024 + 1
    )
    .unwrap();

    let mut raw = Vec::new();

    stream.read_to_end(&mut raw).unwrap();

    assert_eq!(Response::parse(&raw).status, 413);
    assert!(
        !server
            .jobs_dir()
            .join("big")
            .join("parts")
            .join("0")
            .exists()
    );
}

#[test]
fn extract_without_parts_is_404_and_a_bad_format_is_400() {
    let server = Server::start(&[]);

    assert_eq!(
        server
            .send("POST", "/jobs/none/extract?parts=1", b"")
            .status,
        404
    );
    // `parts` is required, and 0 and a count past what a job may hold are refused.
    assert_eq!(server.send("POST", "/jobs/none/extract", b"").status, 400);
    assert_eq!(
        server
            .send("POST", "/jobs/none/extract?parts=0", b"")
            .status,
        400
    );
    assert_eq!(
        server
            .send("POST", "/jobs/none/extract?parts=34", b"")
            .status,
        400
    );

    server.put("fmt", 0, b"x");

    assert_eq!(
        server
            .send("POST", "/jobs/fmt/extract?format=html&parts=1", b"")
            .status,
        400
    );
    // No OCR in this build: asking for it is refused, not ignored.
    #[cfg(not(feature = "ocr"))]
    assert_eq!(
        server
            .send("POST", "/jobs/fmt/extract?ocr=1&parts=1", b"")
            .status,
        400
    );
}

/// What a reader writes to a temporary file (xberg's OCR does) must land in the job's own
/// directory, which is deleted with the job, and not in the instance's `/tmp`.
#[cfg(debug_assertions)]
#[test]
fn a_child_gets_the_job_directory_as_its_temporary_directory() {
    let server = Server::start(&[]);

    assert_eq!(server.put("tmp", 0, b"anything").status, 200);

    let stream = server.open(
        "POST",
        "/jobs/tmp/extract?mime=application/x-test-slow&parts=1",
        b"",
    );
    let file = server.jobs_dir().join("tmp").join("in.tmpdir");

    wait_until("the child starts", || {
        std::fs::read_to_string(&file).is_ok_and(|text| !text.is_empty())
    });

    assert_eq!(
        PathBuf::from(std::fs::read_to_string(&file).unwrap()),
        server.jobs_dir().join("tmp")
    );

    assert_eq!(server.send("DELETE", "/jobs/tmp", b"").status, 204);
    stream.shutdown(std::net::Shutdown::Both).ok();
}

#[cfg(debug_assertions)]
#[test]
fn a_child_that_crashes_is_an_error_event_and_the_server_keeps_serving() {
    let server = Server::start(&[]);
    let events = server.run("crash", b"anything", "mime=application/x-test-crash");
    let error = events.last().unwrap();

    assert_eq!(error["type"], "error");
    assert_eq!(error["status"], 500);
    assert_eq!(error["reason"], "slice_crashed");

    // The next job, on the same server, reads fine.
    let events = server.run("after", &fixture("two-pages.pdf"), "mime=application/pdf");

    assert_eq!(kinds(&events), ["meta", "slice", "done"]);
    assert_eq!(server.active_jobs(), 0);
}

#[cfg(debug_assertions)]
#[test]
fn a_slice_that_exhausts_its_memory_limit_is_an_error_event_and_the_server_keeps_serving() {
    let server = Server::start(&[(
        "DOC_PARSER_MEMORY_LIMIT_BYTES",
        &(1024u64 * 1024 * 1024).to_string(),
    )]);
    let events = server.run("alloc", b"anything", "mime=application/x-test-alloc");
    let error = events.last().unwrap();

    assert_eq!(error["type"], "error");
    assert_eq!(error["reason"], "memory_limit");
    assert_eq!(error["status"], 422);

    let events = server.run("after", &fixture("two-pages.pdf"), "mime=application/pdf");

    assert_eq!(kinds(&events), ["meta", "slice", "done"]);
}

#[test]
fn a_real_document_too_big_for_the_memory_limit_ends_that_job_only() {
    // 240 MB of text into a child that may map 1 GiB: reading it, decoding it and xberg's own copies
    // do not fit. The input is made here, not shipped. How the child fails (the allocator aborts, a
    // thread cannot start, the read cannot reserve) depends on the machine, so this asserts the
    // error event and that the server reads the next document; the exact `reason` is above.
    let server = Server::start(&[(
        "DOC_PARSER_MEMORY_LIMIT_BYTES",
        &(1024u64 * 1024 * 1024).to_string(),
    )]);
    let part = "lorem ipsum dolor sit amet ".repeat(1_500_000);
    let part = &part.as_bytes()[..40_000_000];

    for number in 0..6 {
        assert_eq!(server.put("big", number, part).status, 200);
    }

    let events = server.extract("big", "mime=text/plain&parts=6");
    let error = events.last().unwrap();

    assert_eq!(error["type"], "error", "{:?}", kinds(&events));
    assert!(
        ["memory_limit", "slice_crashed", "extraction_failed"]
            .contains(&error["reason"].as_str().unwrap()),
        "{error}"
    );

    let events = server.run("small", &fixture("two-pages.pdf"), "mime=application/pdf");

    assert_eq!(kinds(&events), ["meta", "slice", "done"]);
}

/// A child's threads and address space do not follow the host's core count. Only a runner with more
/// than 4 cores can tell: with 4 or fewer, `min(cores, 4)` is what an unbounded pool would pick too.
#[cfg(all(debug_assertions, target_os = "linux"))]
#[test]
fn a_childs_threads_and_address_space_stay_under_the_cap_whatever_the_host_has() {
    let limit = 1024u64 * 1024 * 1024;
    let server = Server::start(&[("DOC_PARSER_MEMORY_LIMIT_BYTES", &limit.to_string())]);
    let events = server.run("threads", &fixture("two-pages.pdf"), "mime=application/pdf");

    assert_eq!(kinds(&events), ["meta", "slice", "done"]);

    let budget = std::thread::available_parallelism()
        .unwrap()
        .get()
        .clamp(1, 4);
    let status = std::fs::read_to_string(server.jobs_dir().join("threads.status"))
        .expect("the child wrote its status");
    let [threads, peak_kib, tokio_workers]: [&str; 3] = status
        .split_whitespace()
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
    let (threads, peak_kib): (usize, u64) = (threads.parse().unwrap(), peak_kib.parse().unwrap());

    // The shared tokio runtime takes its size from the variable, not from the host.
    assert_eq!(tokio_workers, budget.to_string());
    assert!(
        threads <= 2 * budget + 3,
        "{threads} threads for a budget of {budget}"
    );
    assert!(peak_kib * 1024 < limit / 2, "VmPeak {peak_kib} kB");
}

#[cfg(debug_assertions)]
#[test]
fn delete_cancels_the_job_and_kills_its_child() {
    let server = Server::start(&[]);

    assert_eq!(server.put("slow", 0, b"anything").status, 200);

    let stream = server.open(
        "POST",
        "/jobs/slow/extract?mime=application/x-test-slow&parts=1",
        b"",
    );
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let pid_file = server.jobs_dir().join("slow").join("in.pid");

    wait_until("the child starts", || {
        pid_file.exists() && std::fs::read_to_string(&pid_file).is_ok_and(|pid| !pid.is_empty())
    });

    let pid: u32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();

    assert!(Path::new(&format!("/proc/{pid}")).exists());
    assert_eq!(server.active_jobs(), 1);
    assert_eq!(server.send("DELETE", "/jobs/slow", b"").status, 204);

    // The stream ends, the child is gone, and so are the files.
    let mut rest = Vec::new();

    reader.read_to_end(&mut rest).unwrap();
    stream.shutdown(std::net::Shutdown::Both).ok();

    wait_until("the child is killed", || process_ended(pid));
    wait_until("the job ends", || server.active_jobs() == 0);
    wait_until("the files are deleted", || {
        !server.jobs_dir().join("slow").exists()
    });
}

#[cfg(debug_assertions)]
#[test]
fn a_client_that_disconnects_cancels_the_job() {
    // The child says nothing for two minutes; the pings are what show the server the client left.
    let server = Server::start(&[("DOC_PARSER_PING_SECS", "1")]);

    assert_eq!(server.put("gone", 0, b"anything").status, 200);

    let stream = server.open(
        "POST",
        "/jobs/gone/extract?mime=application/x-test-slow&parts=1",
        b"",
    );
    let pid_file = server.jobs_dir().join("gone").join("in.pid");

    wait_until("the child starts", || {
        pid_file.exists() && std::fs::read_to_string(&pid_file).is_ok_and(|pid| !pid.is_empty())
    });

    let pid: u32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();

    drop(stream);

    wait_until("the child is killed", || process_ended(pid));
    wait_until("the job ends", || server.active_jobs() == 0);
    wait_until("the files are deleted", || {
        !server.jobs_dir().join("gone").exists()
    });
}

#[cfg(debug_assertions)]
#[test]
fn a_slice_past_its_wall_time_is_killed_and_reported() {
    // The child's own timeout is 1 s; the server kills it 30 s later at the latest.
    let server = Server::start(&[("DOC_PARSER_SLICE_TIMEOUT_SECS", "1")]);
    let started = Instant::now();
    let events = server.run("slow", b"anything", "mime=application/x-test-slow");
    let error = events.last().unwrap();

    assert_eq!(error["reason"], "timeout");
    assert_eq!(error["status"], 422);
    assert!(started.elapsed() < Duration::from_secs(60));
}

#[test]
fn a_second_extract_of_a_running_job_is_refused() {
    let server = Server::start(&[]);

    server.put("twice", 0, b"x");

    // The first request is a slow one, so the second arrives while it runs.
    if cfg!(debug_assertions) {
        let _stream = server.open(
            "POST",
            "/jobs/twice/extract?mime=application/x-test-slow&parts=1",
            b"",
        );

        wait_until("the job is running", || server.active_jobs() == 1);

        assert_eq!(
            server
                .send("POST", "/jobs/twice/extract?parts=1", b"")
                .status,
            409
        );
        assert_eq!(server.put("twice", 1, b"y").status, 409);
    }
}

#[test]
fn a_job_may_not_hold_more_than_its_byte_budget_and_gives_back_a_refused_part() {
    let server = Server::start(&[
        ("DOC_PARSER_MAX_JOB_BYTES", "1000000"),
        ("DOC_PARSER_MAX_PARTS", "10"),
    ]);

    assert_eq!(server.put("budget", 0, &[b'a'; 600_000]).status, 200);
    // Over by what it declares, and over by what it sends: both are 413.
    assert_eq!(server.put("budget", 1, &[b'a'; 600_000]).status, 413);

    // The refused part's bytes were given back, so 300,000 more fit.
    assert_eq!(server.put("budget", 3, &[b'a'; 300_000]).status, 200);
    // A part sent again counts once, when it replaces the first: 90,000 for 600,000.
    assert_eq!(server.put("budget", 0, &[b'a'; 90_000]).status, 200);
    assert_eq!(server.put("budget", 4, &[b'a'; 600_000]).status, 200);
    assert_eq!(server.put("budget", 5, &[b'a'; 20_000]).status, 413);

    let parts = server.jobs_dir().join("budget").join("parts");
    let on_disk: u64 = std::fs::read_dir(parts)
        .unwrap()
        .flatten()
        .map(|entry| entry.metadata().unwrap().len())
        .sum();

    assert!(on_disk <= 1_000_000, "{on_disk}");
}

#[test]
fn one_job_per_instance_and_a_failed_first_upload_does_not_hold_it() {
    let server = Server::start(&[
        ("DOC_PARSER_MAX_JOB_BYTES", "1000000"),
        ("DOC_PARSER_MAX_PARTS", "10"),
    ]);

    // Refused for its size on arrival: nothing is kept.
    assert_eq!(server.put("big", 0, &[b'a'; 1_500_000]).status, 413);
    assert_eq!(server.put("first", 0, b"one").status, 200);
    assert_eq!(server.put("second", 0, b"two").status, 409);
    assert_eq!(server.put("first", 1, b"more").status, 200);
    assert_eq!(
        server
            .send("POST", "/jobs/second/extract?parts=1", b"")
            .status,
        404
    );

    assert_eq!(server.send("DELETE", "/jobs/first", b"").status, 204);
    assert_eq!(server.put("second", 0, b"two").status, 200);
    assert!(!server.jobs_dir().join("first").exists());
}

#[test]
fn the_instance_is_taken_until_the_job_has_gone_and_then_free() {
    let server = Server::start(&[]);

    server.run("one", &fixture("two-pages.pdf"), "mime=application/pdf");
    wait_until("the job is forgotten", || {
        server.put("two", 0, b"x").status == 200
    });
}

#[test]
fn files_a_stopped_server_left_are_removed_at_start() {
    let root = Scratch::new("restart");
    let jobs = root.0.join("jobs");
    let old = jobs.join("old").join("parts");

    std::fs::create_dir_all(&old).unwrap();
    std::fs::write(old.join("0"), b"left over").unwrap();
    std::fs::create_dir_all(jobs.join(".gone-7")).unwrap();
    // Not the server's: a directory set here by mistake keeps what is not named like its own.
    std::fs::write(jobs.join("notes.txt"), b"mine").unwrap();
    std::fs::create_dir_all(jobs.join("some.dir")).unwrap();

    let server = Server::start_in(root, &[]);

    assert!(!server.jobs_dir().join("old").exists());
    assert!(!server.jobs_dir().join(".gone-7").exists());
    assert_eq!(
        std::fs::read(server.jobs_dir().join("notes.txt")).unwrap(),
        b"mine"
    );
    assert!(server.jobs_dir().join("some.dir").is_dir());
    // And the instance is free for any id.
    assert_eq!(server.put("new", 0, b"x").status, 200);
}

#[test]
fn a_job_that_was_never_extracted_expires_and_frees_the_instance() {
    let server = Server::start(&[("DOC_PARSER_UPLOAD_TTL_SECS", "1")]);

    assert_eq!(server.put("idle", 0, b"x").status, 200);
    assert_eq!(server.put("other", 0, b"x").status, 409);

    wait_until("the idle job expires", || {
        !server.jobs_dir().join("idle").exists()
    });

    assert_eq!(
        server
            .send("POST", "/jobs/idle/extract?parts=1", b"")
            .status,
        404
    );
    assert_eq!(server.put("other", 0, b"x").status, 200);
}

#[test]
fn the_number_of_parts_is_capped_by_the_job_budget() {
    let server = Server::start(&[("DOC_PARSER_MAX_PARTS", "3")]);

    assert_eq!(server.put("cap", 2, b"x").status, 200);
    assert_eq!(server.put("cap", 3, b"x").status, 400);
    assert_eq!(
        server.send("POST", "/jobs/cap/extract?parts=4", b"").status,
        400
    );
}

#[test]
fn a_child_that_writes_past_the_output_cap_is_an_error_event_and_the_server_keeps_serving() {
    let server = Server::start(&[("DOC_PARSER_MAX_CHILD_OUTPUT_BYTES", "1000000")]);
    let text = "lorem ipsum dolor sit amet ".repeat(150_000);
    let events = server.run("loud", text.as_bytes(), "mime=text/plain");
    let error = events.last().unwrap();

    assert_eq!(error["type"], "error", "{:?}", kinds(&events));
    assert_eq!(error["reason"], "output_too_large");
    assert_eq!(error["status"], 422);

    let events = server.run("after", &fixture("two-pages.pdf"), "mime=application/pdf");

    assert_eq!(kinds(&events), ["meta", "slice", "done"]);
}

/// A PUT that has sent `first` of the `total` bytes it declared, and waits for the rest.
struct SlowPut {
    stream: TcpStream,
}

impl SlowPut {
    fn begin(server: &Server, id: &str, part: u32, total: usize, first: &[u8]) -> Self {
        let mut stream = TcpStream::connect(("127.0.0.1", server.port)).unwrap();

        stream
            .set_read_timeout(Some(Duration::from_secs(60)))
            .unwrap();
        write!(
            stream,
            "PUT /jobs/{id}/parts/{part} HTTP/1.0\r\nContent-Length: {total}\r\n\r\n"
        )
        .unwrap();
        stream.write_all(first).unwrap();
        stream.flush().unwrap();

        // `begin` returns once the server has the upload: its own file exists and holds what was
        // sent. Before that, a DELETE or another upload could be handled first.
        wait_until("the upload is registered", || {
            let prefix = format!("{part}.");

            std::fs::read_dir(server.jobs_dir().join(id).join("parts")).is_ok_and(|entries| {
                entries.flatten().any(|entry| {
                    entry.file_name().to_string_lossy().starts_with(&prefix)
                        && entry
                            .metadata()
                            .is_ok_and(|meta| meta.len() >= first.len() as u64)
                })
            })
        });

        Self { stream }
    }

    /// Sends the rest and returns the status.
    fn finish(mut self, rest: &[u8]) -> u16 {
        let _ = self.stream.write_all(rest);

        let mut raw = Vec::new();

        self.stream.read_to_end(&mut raw).unwrap();

        Response::parse(&raw).status
    }
}

fn tmp_files(server: &Server, id: &str) -> Vec<String> {
    std::fs::read_dir(server.jobs_dir().join(id).join("parts"))
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .filter(|name| name.ends_with(".tmp"))
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn two_uploads_of_one_part_never_interleave_and_the_second_is_a_409() {
    let server = Server::start(&[]);
    let first = SlowPut::begin(&server, "twin", 0, 2_000, &[b'A'; 1_000]);

    // The retry of a part whose first try is still arriving.
    let retry = server.put("twin", 0, &[b'B'; 2_000]);

    assert_eq!(retry.status, 409);
    // A different part of the same job is fine meanwhile.
    assert_eq!(server.put("twin", 1, &[b'C'; 10]).status, 200);

    assert_eq!(first.finish(&[b'A'; 1_000]), 200);

    // The stored part is the first upload, whole, and nothing is left over.
    let stored = std::fs::read(server.jobs_dir().join("twin").join("parts").join("0")).unwrap();

    assert_eq!(stored, vec![b'A'; 2_000]);
    assert!(tmp_files(&server, "twin").is_empty());

    // Once the first is done, the part may be sent again, and the last copy wins.
    assert_eq!(server.put("twin", 0, &[b'B'; 2_000]).status, 200);
    assert_eq!(
        std::fs::read(server.jobs_dir().join("twin").join("parts").join("0")).unwrap(),
        vec![b'B'; 2_000]
    );
}

#[test]
fn an_upload_of_a_deleted_job_does_not_touch_the_job_made_again_with_its_id() {
    let server = Server::start(&[]);
    let old = SlowPut::begin(&server, "again", 0, 1_000, &[b'o'; 100]);

    assert_eq!(server.send("DELETE", "/jobs/again", b"").status, 204);

    // The same id, a new job, with an upload of its own in flight.
    let new = SlowPut::begin(&server, "again", 0, 1_000, &[b'n'; 100]);

    // The old upload ends (the connection drops): the new job is as it was.
    drop(old);
    std::thread::sleep(Duration::from_millis(300));

    assert_eq!(new.finish(&[b'n'; 900]), 200);
    assert_eq!(
        std::fs::read(server.jobs_dir().join("again").join("parts").join("0")).unwrap(),
        vec![b'n'; 1_000]
    );
    assert_eq!(
        server
            .send("POST", "/jobs/again/extract?mime=text/plain&parts=1", b"")
            .status,
        200
    );
}

#[test]
fn a_part_that_finishes_after_its_job_was_deleted_is_not_installed() {
    let server = Server::start(&[]);
    let old = SlowPut::begin(&server, "late", 0, 1_000, &[b'o'; 100]);

    assert_eq!(server.send("DELETE", "/jobs/late", b"").status, 204);
    assert_eq!(server.put("late", 5, b"new").status, 200);
    // Finishing the old upload cannot put its bytes into the new job.
    assert_ne!(old.finish(&[b'o'; 900]), 200);
    assert!(
        !server
            .jobs_dir()
            .join("late")
            .join("parts")
            .join("0")
            .exists()
    );
}

#[test]
fn an_upload_that_stops_arriving_is_dropped_and_frees_the_instance() {
    let server = Server::start(&[("DOC_PARSER_PUT_IDLE_TIMEOUT_SECS", "1")]);
    let stalled = SlowPut::begin(&server, "stall", 0, 1_000, &[b'x'; 100]);
    let started = Instant::now();

    // The server answers 408 and gives the bytes and the file back.
    assert_eq!(stalled.finish(&[]), 408);
    assert!(started.elapsed() < Duration::from_secs(20));
    assert!(tmp_files(&server, "stall").is_empty());

    // The first upload failed, so nothing holds the instance: another id is let in.
    assert_eq!(server.put("other", 0, b"x").status, 200);
}

#[test]
fn a_server_refuses_to_start_on_a_directory_it_must_not_empty() {
    let root = Scratch::new("home");
    let home = root.0.join("home");

    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("keep.txt"), b"mine").unwrap();

    for dir in [home.clone(), PathBuf::from("/tmp"), PathBuf::from("/")] {
        let output = Command::new(env!("CARGO_BIN_EXE_server"))
            .env("BIND", "127.0.0.1")
            .env("PORT", "0")
            .env("HOME", &home)
            .env("DOC_PARSER_JOBS_DIR", &dir)
            .stdout(Stdio::null())
            .output()
            .unwrap();

        assert!(!output.status.success(), "{dir:?}");
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("DOC_PARSER_JOBS_DIR"),
            "{dir:?}"
        );
    }

    assert_eq!(std::fs::read(home.join("keep.txt")).unwrap(), b"mine");
}

#[test]
fn an_upload_that_trickles_is_dropped_at_its_time_limit() {
    let server = Server::start(&[("DOC_PARSER_PUT_TIMEOUT_SECS", "1")]);
    let mut slow = SlowPut::begin(&server, "trickle", 0, 1_000, &[b'x'; 10]);

    // A byte every 300 ms is never idle for the 60 s, and still not allowed to go on.
    for _ in 0..8 {
        std::thread::sleep(Duration::from_millis(300));

        if slow.stream.write_all(b"y").is_err() {
            break;
        }
    }

    assert_eq!(slow.finish(&[]), 408);
    assert!(tmp_files(&server, "trickle").is_empty());
    assert_eq!(server.put("other", 0, b"x").status, 200);
}
