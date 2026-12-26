//! Turns .txt, .epub and .pdf files into titled chapters of plain-text paragraphs.

use std::{
    collections::HashMap,
    io::{Cursor, Read, Write},
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

/// `text` holds one paragraph per line.
#[derive(Debug, PartialEq)]
pub struct Chapter {
    pub title: String,
    pub text: String,
}

/// A longer chapter is cut, so the reader never renders a whole novel at once.
const MAX_CHAPTER_CHARS: usize = 40_000;
/// Size of the parts a book without chapter headings is cut into.
const PART_CHARS: usize = 12_000;
const MAX_ENTRY_BYTES: u64 = 10_000_000;
const MAX_BOOK_TEXT: usize = 40_000_000;
const PDF_TIMEOUT: Duration = Duration::from_secs(90);
/// The argument that turns this program into a PDF text extractor.
pub const PDF_ARG: &str = "--pdf-text";

pub struct Parsed {
    pub title: Option<String>,
    pub chapters: Vec<Chapter>,
}

pub fn parse(name: &str, bytes: &[u8], scratch: &Path) -> Result<Parsed, String> {
    let extension = name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
    let parsed = match extension.as_str() {
        "txt" | "md" => Parsed { title: None, chapters: split_chapters(&paragraphs(&decode(bytes)?)) },
        "epub" => epub(bytes)?,
        "pdf" => Parsed { title: None, chapters: split_chapters(&paragraphs(&pdf(bytes, scratch)?)) },
        _ => return Err("only .txt, .epub and .pdf can be opened".into()),
    };
    if parsed.chapters.is_empty() {
        return Err("no text found in the book (scanned-image PDFs cannot be read yet)".into());
    }
    Ok(parsed)
}

fn decode(bytes: &[u8]) -> Result<String, String> {
    let utf16 = |rest: &[u8], unit: fn([u8; 2]) -> u16| {
        let units: Vec<u16> = rest.chunks_exact(2).map(|c| unit([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    };
    match bytes {
        [0xFF, 0xFE, rest @ ..] => Ok(utf16(rest, u16::from_le_bytes)),
        [0xFE, 0xFF, rest @ ..] => Ok(utf16(rest, u16::from_be_bytes)),
        _ => std::str::from_utf8(bytes)
            .map(|s| s.trim_start_matches('\u{feff}').to_string())
            .map_err(|_| "the text file is not UTF-8 or UTF-16; save it as UTF-8".into()),
    }
}

/// Paragraphs of a plain text. Hard-wrapped files (short lines, blank line between
/// paragraphs) get their lines joined; otherwise each line is a paragraph.
fn paragraphs(text: &str) -> Vec<String> {
    let lines: Vec<&str> = text.lines().map(str::trim).collect();
    let mut lengths: Vec<usize> = lines.iter().filter(|l| !l.is_empty()).map(|l| l.chars().count()).collect();
    lengths.sort_unstable();
    let median = lengths.get(lengths.len() / 2).copied().unwrap_or(0);
    let blanks = lines.len() - lengths.len();
    let wrapped = (30..=100).contains(&median) && blanks * 20 >= lines.len();
    let mut out = Vec::new();
    let mut current = String::new();
    for line in lines {
        if !line.is_empty() {
            if heading(line).is_some() && !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
            if !current.is_empty() {
                current.push(' ');
            }
            current.push_str(line);
        }
        if (!wrapped || line.is_empty() || heading(line).is_some()) && !current.is_empty() {
            out.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

/// The title, if a paragraph reads like the start of a chapter.
fn heading(paragraph: &str) -> Option<&str> {
    if paragraph.chars().count() > 90 {
        return None;
    }
    if let Some(title) = paragraph.strip_prefix("# ").or_else(|| paragraph.strip_prefix("## ")) {
        return Some(title.trim());
    }
    let mut words = paragraph.split_whitespace();
    let kind = words.next()?.to_lowercase();
    let number = words.next()?.trim_end_matches(['.', ':', '-', '–']);
    let numbered = number.chars().next().is_some_and(|c| c.is_ascii_digit())
        || (!number.is_empty() && number.chars().all(|c| "IVXLC".contains(c)));
    (["chương", "chapter", "phần", "hồi", "quyển"].contains(&kind.as_str()) && numbered).then_some(paragraph)
}

/// Adds a chapter, in several parts if it is too long to show at once.
fn push_chapter(chapters: &mut Vec<Chapter>, title: &str, paragraphs: &[String], limit: usize) {
    let (mut text, mut size, mut part) = (String::new(), 0, 1);
    for paragraph in paragraphs {
        if size > 0 && size + paragraph.chars().count() > limit {
            chapters.push(Chapter { title: part_title(title, part), text: std::mem::take(&mut text) });
            size = 0;
            part += 1;
        }
        if size > 0 {
            text.push('\n');
        }
        text.push_str(paragraph);
        size += paragraph.chars().count() + 1;
    }
    if size > 0 {
        chapters.push(Chapter { title: part_title(title, part), text });
    }
}

fn part_title(title: &str, part: usize) -> String {
    if part == 1 {
        title.to_string()
    } else {
        format!("{title} (cont. {part})")
    }
}

fn split_chapters(paragraphs: &[String]) -> Vec<Chapter> {
    let mut chapters = Vec::new();
    let starts: Vec<usize> = (0..paragraphs.len()).filter(|&i| heading(&paragraphs[i]).is_some()).collect();
    if starts.is_empty() {
        push_chapter(&mut chapters, "Part 1", paragraphs, PART_CHARS);
        for (n, chapter) in chapters.iter_mut().enumerate() {
            chapter.title = format!("Part {}", n + 1);
        }
        return chapters;
    }
    push_chapter(&mut chapters, "Opening", &paragraphs[..starts[0]], MAX_CHAPTER_CHARS);
    for (n, &start) in starts.iter().enumerate() {
        let end = starts.get(n + 1).copied().unwrap_or(paragraphs.len());
        let title = heading(&paragraphs[start]).unwrap_or_default();
        // A heading with nothing under it is a table-of-contents line.
        push_chapter(&mut chapters, title, &paragraphs[start + 1..end], MAX_CHAPTER_CHARS);
    }
    chapters
}

// ---- EPUB: a zip of XHTML files listed in reading order by an OPF file ----

enum Token<'a> {
    Text(&'a str),
    /// Lowercased local name, whether it closes, and the raw attribute text.
    Tag(String, bool, &'a str),
}

/// Just enough markup scanning for EPUB; never fails on bad input.
fn tokens(mut source: &str) -> impl Iterator<Item = Token<'_>> {
    std::iter::from_fn(move || loop {
        if source.is_empty() {
            return None;
        }
        if !source.starts_with('<') {
            let end = source.find('<').unwrap_or(source.len());
            let (text, rest) = source.split_at(end);
            source = rest;
            return Some(Token::Text(text));
        }
        if let Some(rest) = source.strip_prefix("<!--") {
            source = rest.split_once("-->").map_or("", |(_, after)| after);
            continue;
        }
        if let Some(rest) = source.strip_prefix("<![CDATA[") {
            let (text, after) = rest.split_once("]]>").unwrap_or((rest, ""));
            source = after;
            return Some(Token::Text(text));
        }
        let mut quote = None;
        let end = source.char_indices().find(|&(_, c)| {
            match quote {
                Some(q) if c == q => quote = None,
                Some(_) => {}
                None if c == '"' || c == '\'' => quote = Some(c),
                None => return c == '>',
            }
            false
        });
        let end = end.map_or(source.len(), |(i, _)| i);
        let inside = &source[1..end];
        source = source.get(end + 1..).unwrap_or("");
        let closing = inside.starts_with('/');
        let inside = inside.trim_start_matches('/');
        let split = inside.find(|c: char| c.is_whitespace() || c == '/').unwrap_or(inside.len());
        let name = &inside[..split];
        let name = name.rsplit(':').next().unwrap_or(name).to_ascii_lowercase();
        return Some(Token::Tag(name, closing, &inside[split..]));
    })
}

fn attribute(attributes: &str, name: &str) -> Option<String> {
    for (at, _) in attributes.match_indices(name) {
        if at > 0 && !attributes[..at].ends_with(char::is_whitespace) {
            continue;
        }
        let Some(rest) = attributes[at + name.len()..].trim_start().strip_prefix('=') else { continue };
        let rest = rest.trim_start();
        let quote = rest.chars().next().filter(|&c| c == '"' || c == '\'')?;
        return rest[1..].split(quote).next().map(unescape);
    }
    None
}

fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let decoded = rest.find(';').filter(|&end| end <= 10).and_then(|end| {
            let name = &rest[1..end];
            let c = match name {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "nbsp" => Some(' '),
                _ => match name.strip_prefix("#x").or_else(|| name.strip_prefix("#X")) {
                    Some(hex) => u32::from_str_radix(hex, 16).ok().and_then(char::from_u32),
                    None => name.strip_prefix('#').and_then(|d| d.parse().ok()).and_then(char::from_u32),
                },
            };
            c.map(|c| (c, end))
        });
        let (c, used) = decoded.unwrap_or(('&', 0));
        out.push(c);
        rest = &rest[used + 1..];
    }
    out.push_str(rest);
    out
}

/// The paragraphs of one XHTML page and its first heading.
fn xhtml(source: &str) -> (Option<String>, Vec<String>) {
    let (mut paragraphs, mut current) = (Vec::new(), String::new());
    let (mut title, mut heading_from) = (None, None);
    let mut hidden = 0usize;
    let flush = |current: &mut String, paragraphs: &mut Vec<String>| {
        let text = unescape(current).split_whitespace().collect::<Vec<_>>().join(" ");
        if !text.is_empty() {
            paragraphs.push(text);
        }
        current.clear();
    };
    for token in tokens(source) {
        match token {
            Token::Text(text) if hidden == 0 => current.push_str(text),
            Token::Text(_) => {}
            Token::Tag(name, closing, attributes) => match name.as_str() {
                "head" | "script" | "style" if !attributes.ends_with('/') => {
                    hidden = if closing { hidden.saturating_sub(1) } else { hidden + 1 };
                }
                "h1" | "h2" | "h3" => {
                    flush(&mut current, &mut paragraphs);
                    if !closing {
                        heading_from = Some(paragraphs.len());
                    } else if let Some(from) = heading_from.take() {
                        if title.is_none() && paragraphs.len() > from {
                            title = Some(paragraphs[from..].join(" "));
                        }
                    }
                }
                "p" | "div" | "br" | "li" | "tr" | "h4" | "h5" | "h6" | "blockquote" | "section" | "article"
                | "pre" | "dt" | "dd" | "body" => flush(&mut current, &mut paragraphs),
                _ => {}
            },
        }
    }
    flush(&mut current, &mut paragraphs);
    (title, paragraphs)
}

/// Resolves a manifest href against the OPF's folder.
fn resolve(base: &str, href: &str) -> String {
    let href = href.split('#').next().unwrap_or_default();
    let mut decoded = Vec::new();
    let mut bytes = href.bytes();
    while let Some(b) = bytes.next() {
        if b == b'%' {
            let hex: String = bytes.by_ref().take(2).map(char::from).collect();
            decoded.push(u8::from_str_radix(&hex, 16).unwrap_or(b'%'));
        } else {
            decoded.push(b);
        }
    }
    let mut parts: Vec<&str> = base.split('/').collect();
    parts.pop();
    let href = String::from_utf8_lossy(&decoded).into_owned();
    for part in href.split('/') {
        match part {
            ".." => {
                parts.pop();
            }
            "." | "" => {}
            _ => parts.push(part),
        }
    }
    parts.join("/")
}

fn epub(bytes: &[u8]) -> Result<Parsed, String> {
    let bad = |what: &str| format!("broken EPUB: {what}");
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| bad(&e.to_string()))?;
    let mut read = |name: &str| -> Result<String, String> {
        let file = zip.by_name(name).map_err(|e| bad(&format!("{name}: {e}")))?;
        let mut data = Vec::new();
        file.take(MAX_ENTRY_BYTES).read_to_end(&mut data).map_err(|e| bad(&e.to_string()))?;
        decode(&data)
    };
    let opf_path = tokens(&read("META-INF/container.xml")?)
        .find_map(|t| match t {
            Token::Tag(name, false, a) if name == "rootfile" => attribute(a, "full-path"),
            _ => None,
        })
        .ok_or_else(|| bad("no rootfile"))?;
    let opf = read(&opf_path)?;
    let (mut manifest, mut spine, mut title, mut in_title) = (HashMap::new(), Vec::new(), None, false);
    for token in tokens(&opf) {
        match token {
            Token::Tag(name, closing, a) => {
                in_title = name == "title" && !closing;
                if name == "item" {
                    if let (Some(id), Some(href)) = (attribute(a, "id"), attribute(a, "href")) {
                        manifest.insert(id, href);
                    }
                } else if name == "itemref" {
                    spine.extend(attribute(a, "idref"));
                }
            }
            Token::Text(text) if in_title && title.is_none() => {
                title = Some(unescape(text.trim())).filter(|t| !t.is_empty());
            }
            Token::Text(_) => {}
        }
    }
    let (mut chapters, mut total) = (Vec::new(), 0);
    for href in spine.iter().filter_map(|id| manifest.get(id)) {
        let (heading, mut paragraphs) = xhtml(&read(&resolve(&opf_path, href))?);
        total += paragraphs.iter().map(String::len).sum::<usize>();
        if total > MAX_BOOK_TEXT {
            return Err("the book is too large".into());
        }
        // The heading is shown as the chapter title; do not repeat it as the first paragraph.
        if heading.is_some() && paragraphs.first() == heading.as_ref() {
            paragraphs.remove(0);
        }
        let name = heading.unwrap_or_else(|| format!("Part {}", chapters.len() + 1));
        push_chapter(&mut chapters, &name, &paragraphs, MAX_CHAPTER_CHARS);
    }
    Ok(Parsed { title, chapters })
}

// ---- PDF ----

/// Extraction runs in a child process: the parser can panic on odd files, and the
/// release build aborts on panic, which must not take the companion down with it.
fn pdf(bytes: &[u8], scratch: &Path) -> Result<String, String> {
    let path = scratch.join("import.pdf");
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    let result = run_extractor(&path);
    let _ = std::fs::remove_file(&path);
    result
}

fn run_extractor(path: &Path) -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut child = Command::new(exe)
        .arg(PDF_ARG)
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("cannot run the PDF reader: {e}"))?;
    let mut out = child.stdout.take().ok_or("cannot read the PDF")?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        out.read_to_string(&mut text).map(|_| text)
    });
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if started.elapsed() > PDF_TIMEOUT {
            let _ = child.kill();
            return Err("this PDF takes too long to read".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let text = reader.join().ok().and_then(Result::ok);
    text.filter(|_| status.success()).ok_or_else(|| "cannot extract text from this PDF".into())
}

/// The child process side: prints the text and exits with whether it worked.
pub fn extract_pdf(path: &str) -> i32 {
    let text = std::fs::read(path).ok().and_then(|b| pdf_extract::extract_text_from_mem(&b).ok());
    match text {
        Some(text) if std::io::stdout().write_all(text.as_bytes()).is_ok() => 0,
        _ => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;

    fn titles(chapters: &[Chapter]) -> Vec<&str> {
        chapters.iter().map(|c| c.title.as_str()).collect()
    }

    fn txt(text: &str) -> Vec<Chapter> {
        split_chapters(&paragraphs(text))
    }

    #[test]
    fn headings_split_a_text_and_contents_lines_are_dropped() {
        let chapters = txt("Chương 1\nChương 2\nLời tựa dài.\nChương 1: Mèo\nCon mèo ngủ.\nCHƯƠNG II. Chó\nCon chó sủa.");
        assert_eq!(titles(&chapters), ["Chương 2", "Chương 1: Mèo", "CHƯƠNG II. Chó"]);
        assert_eq!(chapters[1].text, "Con mèo ngủ.");
    }

    #[test]
    fn a_text_without_headings_is_cut_into_parts() {
        let chapters = txt(&format!("{}\n", "Một câu văn khá dài ở đây. ".repeat(10)).repeat(100));
        assert!(chapters.len() > 1);
        assert_eq!(chapters[1].title, "Part 2");
        assert!(chapters.iter().all(|c| c.text.chars().count() <= PART_CHARS));
    }

    #[test]
    fn hard_wrapped_lines_are_joined_into_paragraphs() {
        let text = "Đây là một dòng được ngắt cứng ở giữa\ncâu như thường thấy trong tệp chữ cũ.\n\n\
                    Đoạn thứ hai cũng được ngắt cứng như\nvậy để thử bộ ghép dòng của chúng ta.\n";
        assert_eq!(paragraphs(text).len(), 2);
    }

    #[test]
    fn utf16_and_bom_decode() {
        assert_eq!(decode(b"\xef\xbb\xbfa").unwrap(), "a");
        assert_eq!(decode(&[0xFF, 0xFE, 0x11, 0x01]).unwrap(), "đ");
        assert!(decode(&[0xC3]).is_err());
    }

    fn zipped(files: &[(&str, &str)]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, text) in files {
            zip.start_file(*name, SimpleFileOptions::default()).unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn epub_follows_the_spine_and_reads_text_only() {
        let book = zipped(&[
            ("META-INF/container.xml", r#"<container><rootfiles><rootfile full-path="OEBPS/c.opf"/></rootfiles></container>"#),
            (
                "OEBPS/c.opf",
                r#"<package><metadata><dc:title>Đèn biển</dc:title></metadata><manifest>
                   <item id="b" href="text/b%20b.xhtml"/><item id="a" href="text/a.xhtml"/></manifest>
                   <spine><itemref idref="a"/><itemref idref="b"/></spine></package>"#,
            ),
            (
                "OEBPS/text/a.xhtml",
                "<html><head><title>x</title><style>p{}</style></head><body><h1>Chương <em>một</em></h1>\
                 <p>Ông &#x111;i &amp; về<br/>nhà.</p><!-- bỏ --></body></html>",
            ),
            ("OEBPS/text/b b.xhtml", "<html><body><p>Hết.</p></body></html>"),
        ]);
        let parsed = epub(&book).unwrap();
        assert_eq!(parsed.title.as_deref(), Some("Đèn biển"));
        assert_eq!(titles(&parsed.chapters), ["Chương một", "Part 2"]);
        assert_eq!(parsed.chapters[0].text, "Ông đi & về\nnhà.");
    }

    #[test]
    fn junk_is_an_error_not_a_panic() {
        assert!(epub(b"not a zip").is_err());
        assert!(parse("a.doc", b"x", Path::new(".")).is_err());
        assert!(parse("a.txt", b"  \n ", Path::new(".")).is_err());
        for junk in ["<", "<a b=\"", "&#xFFFFFFFF; &", "<!-- x", "</>"] {
            xhtml(junk);
        }
    }
}
