#!/usr/bin/env python3
"""Regenerates the accuracy corpus in `test/corpus/` (inputs only).

    python3 scripts/make-corpus.py [output directory]

Standard library only. Every byte is derived from the text below: nothing private and
nothing downloaded is committed. The output is deterministic (fixed zip timestamps, nothing
compressed, so no zlib build can change a byte), so a re-run leaves `git status` clean.

The expected outputs (`*.expected.md`) are NOT written here: they are what the parser
produces, recorded by `UPDATE_CORPUS=1 cargo test accuracy` and reviewed by a person.
"""

import sys
import zipfile
from pathlib import Path

OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "test" / "corpus"
STAMP = (2026, 1, 1, 0, 0, 0)


def write(name, data):
    if isinstance(data, str):
        data = data.encode("utf-8")
    (OUT / name).write_bytes(data)


def package(name, parts):
    path = OUT / name
    with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as z:
        for part, content in parts:
            info = zipfile.ZipInfo(part, STAMP)
            info.compress_type = zipfile.ZIP_STORED
            z.writestr(info, content)


# ---------------------------------------------------------------------------------------------
# PDF: minimal, hand-written. Each page is a list of (font, size, x, y, text) lines; a page may
# instead be a dict with an `image` (a 1-bit raster) for a scan.
# ---------------------------------------------------------------------------------------------


def escape(text):
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def pdf(pages):
    objects = ["<< /Type /Catalog /Pages 2 0 R >>", None]
    objects.append("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    objects.append("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>")
    kids = []

    for page in pages:
        page_id = len(objects) + 1
        content_id = page_id + 1
        kids.append(f"{page_id} 0 R")

        if isinstance(page, dict):
            image = page["image"]
            width, height, raster = image
            body = f"q {width * 2} 0 0 {height * 2} 0 0 cm /Im0 Do Q".encode()
            image_id = content_id + 1
            objects.append(
                f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width * 2} {height * 2}] /Contents {content_id} 0 R "
                f"/Resources << /XObject << /Im0 {image_id} 0 R >> >> >>"
            )
            objects.append(("stream", "", body))
            data = raster
            objects.append(
                (
                    "stream",
                    f"/Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /DeviceGray "
                    "/BitsPerComponent 1",
                    data,
                )
            )
            continue

        lines = "\n".join(
            f"BT /{font} {size} Tf {x} {y} Td ({escape(text)}) Tj ET" for font, size, x, y, text in page
        )
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {content_id} 0 R "
            "/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> >>"
        )
        objects.append(("stream", "", lines.encode("latin-1")))

    objects[1] = f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {len(kids)} >>"
    out = bytearray(b"%PDF-1.4\n")
    offsets = []

    for index, obj in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{index} 0 obj\n".encode()

        if isinstance(obj, tuple):
            _, entries, data = obj
            out += f"<< /Length {len(data)} {entries} >>\nstream\n".encode() + data + b"\nendstream"
        else:
            out += obj.encode()

        out += b"\nendobj\n"

    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()

    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()

    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()

    return bytes(out)


def wrap(text, width=38):
    lines, line = [], ""

    for word in text.split():
        if line and len(line) + 1 + len(word) > width:
            lines.append(line)
            line = word
        else:
            line = f"{line} {word}".strip()

    return lines + [line]


def two_columns():
    left = wrap(
        "The harbour authority publishes tide tables every spring. Each table lists the high and low water "
        "for the fishing berths along the northern quay, and the pilots check it before the first boat leaves."
    )
    right = wrap(
        "Maintenance of the lock gates follows a fixed schedule. The engineers grease the hinges in March, "
        "replace the seals in June, and test the sluices again in October before the autumn storms."
    )
    page = [("F2", 18, 72, 720, "Harbour Notes")]

    for column, x in ((left, 72), (right, 330)):
        for index, line in enumerate(column):
            page.append(("F1", 11, x, 680 - index * 15, line))

    return pdf([page])


def running_headers():
    pages = []
    bodies = [
        ["Chapter one describes the survey method.", "Samples were taken from twelve sites along the river.", "Every sample was weighed twice."],
        ["Chapter two reports the first results.", "Nine of the twelve sites showed a rise in reed cover.", "Three sites stayed unchanged."],
        ["Chapter three discusses the findings.", "The rise follows the wetter spring of the survey year.", "A second survey is planned for next year."],
    ]

    for number, body in enumerate(bodies, start=1):
        page = [
            ("F1", 9, 72, 760, f"Riverbank Survey - Page {number}"),
            ("F2", 16, 72, 700, f"Part {number}"),
        ]
        page += [("F1", 11, 72, 660 - index * 16, line) for index, line in enumerate(body)]
        pages.append(page)

    return pdf(pages)


def alternating_headers():
    pages = []
    sentences = [
        "The estuary floods twice a day.",
        "Reed beds shelter the young eels.",
        "Anglers learn the tide by heart.",
        "The old ferry crossed at dusk.",
        "Salt marsh grass binds the mud.",
        "Herons fish along the channel.",
    ]

    for number, sentence in enumerate(sentences, start=1):
        header = f"Page {number} | The Long River" if number % 2 == 0 else f"The Long River | Page {number}"
        pages.append(
            [
                ("F1", 9, 72, 760, header),
                ("F2", 16, 72, 700, f"Section {number}"),
                ("F1", 11, 72, 660, sentence),
            ]
        )

    return pdf(pages)


def cover_pages():
    pages = [
        [("F2", 24, 72, 700, "Harbour Report"), ("F1", 12, 72, 660, "Annual edition")],
        [("F2", 18, 72, 700, "Prepared for the council"), ("F1", 12, 72, 660, "Internal copy")],
    ]
    sentences = [
        "The north quay was repaved in spring.",
        "Two new berths opened for the ferries.",
        "Dredging cleared the approach channel.",
        "The lighthouse lamp was replaced.",
        "Visitor numbers rose by a tenth.",
    ]

    for number, sentence in enumerate(sentences, start=1):
        pages.append([("F2", 16, 72, 700, f"Part {number}"), ("F1", 11, 72, 660, sentence), ("F1", 9, 300, 40, str(number))])

    return pdf(pages)


def table_across_pages():
    rows = [("Item", "Qty", "Price")] + [(f"Widget {chr(65 + i)}", str(10 + i * 5), f"{2 + i}.50") for i in range(16)]
    pages = []

    for chunk, title in ((rows[:9], "Price list"), ([rows[0]] + rows[9:], None)):
        page = []

        if title:
            page.append(("F2", 16, 72, 720, title))

        for index, (a, b, c) in enumerate(chunk):
            y = 680 - index * 20
            font = "F2" if index == 0 else "F1"
            page += [(font, 11, 72, y, a), (font, 11, 220, y, b), (font, 11, 300, y, c)]

        pages.append(page)

    return pdf(pages)


# A 5x7 bitmap font for the few letters a scan needs.
FONT = {
    "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    "C": ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
    "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "G": ["01110", "10001", "10000", "10111", "10001", "10001", "01111"],
    " ": ["00000"] * 7,
}


def scanned():
    """An image-only page that says SCANNED PAGE: white 1-bit raster, black glyphs, no text layer."""
    text, scale = "SCANNED PAGE", 3
    width, height = 240, 60
    rows = [[1] * width for _ in range(height)]

    for index, ch in enumerate(text):
        for gy, glyph_row in enumerate(FONT[ch]):
            for gx, bit in enumerate(glyph_row):
                if bit == "1":
                    for dy in range(scale):
                        for dx in range(scale):
                            rows[16 + gy * scale + dy][8 + index * 6 * scale + gx * scale + dx] = 0

    stride = (width + 7) // 8
    raster = bytearray()

    for row in rows:
        row = row + [1] * (stride * 8 - width)
        raster += bytes(sum(bit << (7 - i) for i, bit in enumerate(row[b * 8 : b * 8 + 8])) for b in range(stride))

    return pdf([{"image": (width, height, bytes(raster))}])


# ---------------------------------------------------------------------------------------------
# Office files and the rest
# ---------------------------------------------------------------------------------------------

REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"


def rels(entries):
    body = "".join(f'<Relationship Id="{i}" Type="{REL}/{t}" Target="{target}"/>' for i, t, target in entries)
    return f'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="{PKG_REL}">{body}</Relationships>'


def content_types(overrides):
    body = "".join(f'<Override PartName="{p}" ContentType="{c}"/>' for p, c in overrides)
    return (
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        f'<Default Extension="xml" ContentType="application/xml"/>{body}</Types>'
    )


def docx():
    w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    document = (
        f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{w}"><w:body>'
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Field Report</w:t></w:r></w:p>'
        '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Observations</w:t></w:r></w:p>'
        '<w:p><w:r><w:t xml:space="preserve">The heron colony grew by a third this year.</w:t></w:r>'
        '<w:r><w:footnoteReference w:id="2"/></w:r>'
        '<w:r><w:rPr><w:vanish/></w:rPr><w:t xml:space="preserve"> SECRET-HIDDEN-RUN</w:t></w:r>'
        '<w:commentRangeStart w:id="0"/><w:r><w:t xml:space="preserve"> Nesting started early.</w:t></w:r>'
        '<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>'
        '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Conclusion</w:t></w:r></w:p>'
        '<w:p><w:r><w:t>The colony is healthy.</w:t></w:r></w:p>'
        "</w:body></w:document>"
    )
    footnotes = (
        f'<?xml version="1.0" encoding="UTF-8"?><w:footnotes xmlns:w="{w}">'
        '<w:footnote w:type="separator" w:id="0"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>'
        '<w:footnote w:type="continuationSeparator" w:id="1"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
        '<w:footnote w:id="2"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> Counted from the east bank in April.</w:t></w:r></w:p></w:footnote>'
        "</w:footnotes>"
    )
    comments = (
        f'<?xml version="1.0" encoding="UTF-8"?><w:comments xmlns:w="{w}">'
        '<w:comment w:id="0" w:author="Reviewer" w:date="2026-01-01T00:00:00Z"><w:p><w:r><w:t>Check the nest count with the warden.</w:t></w:r></w:p></w:comment>'
        "</w:comments>"
    )
    base = "application/vnd.openxmlformats-officedocument.wordprocessingml"
    package(
        "docx-footnote-comment.docx",
        [
            (
                "[Content_Types].xml",
                content_types(
                    [
                        ("/word/document.xml", f"{base}.document.main+xml"),
                        ("/word/footnotes.xml", f"{base}.footnotes+xml"),
                        ("/word/comments.xml", f"{base}.comments+xml"),
                    ]
                ),
            ),
            ("_rels/.rels", rels([("rId1", "officeDocument", "word/document.xml")])),
            (
                "word/_rels/document.xml.rels",
                rels([("rId1", "footnotes", "footnotes.xml"), ("rId2", "comments", "comments.xml")]),
            ),
            ("word/document.xml", document),
            ("word/footnotes.xml", footnotes),
            ("word/comments.xml", comments),
        ],
    )


def xlsx():
    main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    strings = ["Species", "Count", "Heron", "Egret", "Site", "Reeds", "North", "South"]
    shared = (
        f'<?xml version="1.0" encoding="UTF-8"?><sst xmlns="{main}" count="{len(strings)}" uniqueCount="{len(strings)}">'
        + "".join(f"<si><t>{s}</t></si>" for s in strings)
        + "</sst>"
    )

    def sheet(rows):
        body = ""

        for r, row in enumerate(rows, start=1):
            cells = ""

            for c, (kind, value) in enumerate(row):
                ref = f"{'AB'[c]}{r}"
                cells += f'<c r="{ref}" t="s"><v>{value}</v></c>' if kind == "s" else f'<c r="{ref}"><v>{value}</v></c>'

            body += f'<row r="{r}">{cells}</row>'

        return f'<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="{main}"><sheetData>{body}</sheetData></worksheet>'

    sheet1 = sheet([[("s", 0), ("s", 1)], [("s", 2), ("n", 42)], [("s", 3), ("n", 17)]])
    sheet2 = sheet([[("s", 4), ("s", 5)], [("s", 6), ("n", 120)], [("s", 7), ("n", 85)]])
    workbook = (
        f'<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="{main}" xmlns:r="{REL}"><sheets>'
        '<sheet name="Birds" sheetId="1" r:id="rId1"/><sheet name="Habitat" sheetId="2" r:id="rId2"/></sheets></workbook>'
    )
    base = "application/vnd.openxmlformats-officedocument.spreadsheetml"
    package(
        "xlsx-two-sheets.xlsx",
        [
            (
                "[Content_Types].xml",
                content_types(
                    [
                        ("/xl/workbook.xml", f"{base}.sheet.main+xml"),
                        ("/xl/worksheets/sheet1.xml", f"{base}.worksheet+xml"),
                        ("/xl/worksheets/sheet2.xml", f"{base}.worksheet+xml"),
                        ("/xl/sharedStrings.xml", f"{base}.sharedStrings+xml"),
                    ]
                ),
            ),
            ("_rels/.rels", rels([("rId1", "officeDocument", "xl/workbook.xml")])),
            (
                "xl/_rels/workbook.xml.rels",
                rels(
                    [
                        ("rId1", "worksheet", "worksheets/sheet1.xml"),
                        ("rId2", "worksheet", "worksheets/sheet2.xml"),
                        ("rId3", "sharedStrings", "sharedStrings.xml"),
                    ]
                ),
            ),
            ("xl/workbook.xml", workbook),
            ("xl/sharedStrings.xml", shared),
            ("xl/worksheets/sheet1.xml", sheet1),
            ("xl/worksheets/sheet2.xml", sheet2),
        ],
    )


def pptx():
    ns = (
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
        f'xmlns:r="{REL}"'
    )

    def shape(text, ident):
        return (
            f'<p:sp><p:nvSpPr><p:cNvPr id="{ident}" name="Text {ident}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/>'
            f"<p:txBody><a:bodyPr/><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>"
        )

    def part(root, shapes):
        return f'<?xml version="1.0" encoding="UTF-8"?><p:{root} {ns}><p:cSld><p:spTree>{shapes}</p:spTree></p:cSld></p:{root}>'

    base = "application/vnd.openxmlformats-officedocument.presentationml"
    slides = [("Launch plan", "Ship the beta in March.", "Mention the pilot customers."), ("Risks", "Staffing is thin in April.", "Ask finance about contractors.")]
    parts = [
        ("_rels/.rels", rels([("rId1", "officeDocument", "ppt/presentation.xml")])),
        ("ppt/presentation.xml", f'<?xml version="1.0" encoding="UTF-8"?><p:presentation {ns}/>'),
        ("ppt/_rels/presentation.xml.rels", rels([(f"rId{i}", "slide", f"slides/slide{i}.xml") for i in (1, 2)])),
    ]
    overrides = [("/ppt/presentation.xml", f"{base}.presentation.main+xml")]

    for number, (title, body, note) in enumerate(slides, start=1):
        parts += [
            (f"ppt/slides/slide{number}.xml", part("sld", shape(title, 2) + shape(body, 3))),
            (f"ppt/slides/_rels/slide{number}.xml.rels", rels([("rId1", "notesSlide", f"../notesSlides/notesSlide{number}.xml")])),
            (f"ppt/notesSlides/notesSlide{number}.xml", part("notes", shape(note, 2))),
        ]
        overrides += [
            (f"/ppt/slides/slide{number}.xml", f"{base}.slide+xml"),
            (f"/ppt/notesSlides/notesSlide{number}.xml", f"{base}.notesSlide+xml"),
        ]

    package("pptx-notes.pptx", [("[Content_Types].xml", content_types(overrides))] + parts)


def odp():
    """A LibreOffice-style presentation: xberg 1.5.5 reads it as just `page1`, `page2` (upstream issue 5137)."""
    ns = (
        'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
        'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" '
        'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" '
        'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '
        'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"'
    )

    # What LibreOffice writes for a converted slide: the text sits in `draw:custom-shape`, which
    # xberg 1.5.5 does not read. `text:s` is a run of spaces, and a `text:span` holds the runs.
    def shape(name, text):
        return (
            f'<draw:custom-shape draw:name="{name}" draw:style-name="gr1" svg:width="0.001cm" svg:height="0.001cm">'
            f'<text:p text:style-name="P1"><text:span text:style-name="T1">{text}</text:span></text:p>'
            '<draw:enhanced-geometry draw:type="ooxml-non-primitive" draw:enhanced-path="M"/></draw:custom-shape>'
        )

    def notes(text):
        return (
            '<presentation:notes draw:style-name="dp2"><draw:frame presentation:class="notes" svg:width="17cm" svg:height="12cm">'
            f'<draw:text-box><text:p text:style-name="P1">{text}</text:p></draw:text-box></draw:frame></presentation:notes>'
        )

    slides = [
        ("Launch plan", "Ship the beta in March.", "Mention the pilot customers."),
        ("Risks", "Staffing is thin in April.", "Ask finance about contractors."),
    ]
    pages = "".join(
        f'<draw:page draw:name="page{number}">{shape("Title", title)}{shape("Body", body)}{notes(note)}</draw:page>'
        for number, (title, body, note) in enumerate(slides, start=1)
    )
    content = (
        f'<?xml version="1.0" encoding="UTF-8"?><office:document-content {ns} office:version="1.3">'
        f"<office:body><office:presentation>{pages}</office:presentation></office:body></office:document-content>"
    )
    manifest = (
        '<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">'
        '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.presentation"/>'
        '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>'
    )
    package(
        "odp-two-slides.odp",
        [
            ("mimetype", "application/vnd.oasis.opendocument.presentation"),
            ("content.xml", content),
            ("META-INF/manifest.xml", manifest),
        ],
    )


def epub():
    xhtml = lambda title, body: (  # noqa: E731
        '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head>'
        f"<title>{title}</title></head><body><h1>{title}</h1>{body}</body></html>"
    )
    opf = (
        '<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:00000000-0000-0000-0000-000000000042</dc:identifier>'
        "<dc:title>The Lighthouse Keeper</dc:title><dc:language>en</dc:language><dc:creator>A. Writer</dc:creator></metadata>"
        '<manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>'
        '<item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/></manifest>'
        '<spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>'
    )
    package(
        "epub-two-chapters.epub",
        [
            ("mimetype", "application/epub+zip"),
            (
                "META-INF/container.xml",
                '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
                '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
            ),
            ("OEBPS/content.opf", opf),
            ("OEBPS/c1.xhtml", xhtml("The Arrival", "<p>The keeper climbed the stairs at dusk and lit the lamp.</p>")),
            ("OEBPS/c2.xhtml", xhtml("The Storm", "<p>By midnight the waves reached the lower windows.</p>")),
        ],
    )


def html():
    write(
        "html-table.html",
        '<!doctype html><html><head><meta charset="utf-8"><title>Fleet</title></head><body>'
        "<h1>Fleet overview</h1><p>Three vessels are in service this season.</p>"
        "<table><thead><tr><th>Vessel</th><th>Crew</th></tr></thead><tbody>"
        "<tr><td>Aurora</td><td>12</td></tr><tr><td>Borealis</td><td>9</td></tr><tr><td>Cirrus</td><td>7</td></tr>"
        "</tbody></table><script>var hiddenScript = 1;</script></body></html>\n",
    )


def csvs():
    rows = [
        ("Müller", "Köln", "Größe der Straße", "12,50"),
        ("Böhm", "Düsseldorf", "Übergangsregelung für Äpfel", "8"),
        ("Weiß", "Zürich", "Fußgängerzone und Süßwaren", "3"),
        ("Schäfer", "Nürnberg", "Öffnungszeiten über Mittag", "21,90"),
        ("Jäger", "München", "Gemütliche Gaststätte", "17"),
    ]
    german = "Name;Stadt;Beschreibung;Preis\n" + "".join(";".join(r) + "\n" for r in rows)
    # Three lines: too little text for the charset guess, so main misreads it (a known defect).
    write("csv-cp1252-short.csv", "Name;Stadt\nMüller;Köln\nBöhm;Düsseldorf\n".encode("cp1252"))
    write("csv-utf8.csv", "name,city,amount\nZoë,Reykjavík,12\nNaïve Café,København,7\n")
    write("csv-cp1252-german.csv", german.encode("cp1252"))
    write("csv-utf16.csv", b"\xff\xfe" + "name,city,amount\nZoë,Reykjavík,12\nNaïve Café,København,7\n".encode("utf-16-le"))
    write("csv-shift-jis.csv", "名前,年齢\n山田,42\n佐藤,37\n".encode("shift_jis"))


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    write("pdf-two-columns.pdf", two_columns())
    write("pdf-running-headers.pdf", running_headers())
    write("pdf-alternating-headers.pdf", alternating_headers())
    write("pdf-cover-pages.pdf", cover_pages())
    write("pdf-table-across-pages.pdf", table_across_pages())
    write("pdf-scanned.pdf", scanned())
    docx()
    xlsx()
    pptx()
    odp()
    epub()
    html()
    csvs()


main()
