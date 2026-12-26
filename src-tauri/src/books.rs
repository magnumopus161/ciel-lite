//! The book library: books.db next to the chat memory, with reading positions and an
//! FTS5 index per book, plus the reader window's commands.

use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
    path::Path,
    sync::Mutex,
};

use rusqlite::{Connection, OptionalExtension};
use serde::Serialize;
use tauri::{ipc, AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, Window, WindowEvent};

use crate::book_parse::{self, Chapter};

const MAX_BOOK_BYTES: usize = 60 * 1024 * 1024;
/// Size of one indexed piece of a chapter.
const CHUNK_CHARS: usize = 700;

pub struct Db {
    conn: Connection,
}

#[derive(Serialize, Debug)]
pub struct BookInfo {
    pub id: String,
    pub title: String,
}

#[derive(Serialize)]
pub struct Opened {
    title: String,
    chapters: Vec<String>,
    chapter: usize,
    paragraph: usize,
}

/// Vietnamese "đ" has no decomposition, so the tokenizer cannot strip it.
fn fold(text: &str) -> String {
    text.replace(['đ', 'Đ'], "d")
}

impl Db {
    pub fn open(path: &Path) -> rusqlite::Result<Db> {
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS books(
                 id TEXT PRIMARY KEY, title TEXT NOT NULL,
                 chapter INTEGER NOT NULL DEFAULT 0, paragraph INTEGER NOT NULL DEFAULT 0,
                 opened_at INTEGER NOT NULL DEFAULT (unixepoch()));
             CREATE TABLE IF NOT EXISTS chapters(
                 book TEXT NOT NULL, idx INTEGER NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL,
                 summary TEXT, PRIMARY KEY(book, idx));
             CREATE TABLE IF NOT EXISTS chunks(
                 id INTEGER PRIMARY KEY, book TEXT NOT NULL, chapter INTEGER NOT NULL, text TEXT NOT NULL);
             CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts
                 USING fts5(text, content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2');",
        )?;
        Ok(Db { conn })
    }

    pub fn add(&self, id: &str, title: &str, chapters: &[Chapter]) -> rusqlite::Result<()> {
        let transaction = self.conn.unchecked_transaction()?;
        let known = self.conn.execute("UPDATE books SET opened_at = unixepoch() WHERE id = ?1", [id])?;
        if known == 0 {
            self.conn.execute("INSERT INTO books(id, title) VALUES (?1, ?2)", (id, title))?;
            for (n, chapter) in chapters.iter().enumerate() {
                self.conn.execute(
                    "INSERT INTO chapters(book, idx, title, text) VALUES (?1, ?2, ?3, ?4)",
                    (id, n, &chapter.title, &chapter.text),
                )?;
                for chunk in chunks(&chapter.text) {
                    self.conn
                        .execute("INSERT INTO chunks(book, chapter, text) VALUES (?1, ?2, ?3)", (id, n, &chunk))?;
                    self.conn.execute(
                        "INSERT INTO chunks_fts(rowid, text) VALUES (?1, ?2)",
                        (self.conn.last_insert_rowid(), fold(&chunk)),
                    )?;
                }
            }
        }
        transaction.commit()
    }

    fn list(&self) -> rusqlite::Result<Vec<BookInfo>> {
        self.conn
            .prepare("SELECT id, title FROM books ORDER BY opened_at DESC, rowid DESC")?
            .query_map([], |r| Ok(BookInfo { id: r.get(0)?, title: r.get(1)? }))?
            .collect()
    }

    fn open_book(&self, id: &str) -> rusqlite::Result<Opened> {
        self.conn.execute("UPDATE books SET opened_at = unixepoch() WHERE id = ?1", [id])?;
        let chapters = self
            .conn
            .prepare("SELECT title FROM chapters WHERE book = ?1 ORDER BY idx")?
            .query_map([id], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        self.conn.query_row("SELECT title, chapter, paragraph FROM books WHERE id = ?1", [id], |r| {
            Ok(Opened { title: r.get(0)?, chapters, chapter: r.get(1)?, paragraph: r.get(2)? })
        })
    }

    pub fn book_title(&self, id: &str) -> rusqlite::Result<String> {
        self.conn.query_row("SELECT title FROM books WHERE id = ?1", [id], |r| r.get(0))
    }

    /// A chapter's title, text and summary, if it exists.
    pub fn chapter(&self, id: &str, n: usize) -> rusqlite::Result<Option<(String, String, Option<String>)>> {
        self.conn
            .query_row(
                "SELECT title, text, summary FROM chapters WHERE book = ?1 AND idx = ?2",
                (id, n),
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
    }

    pub fn chapter_titles(&self, id: &str) -> rusqlite::Result<Vec<String>> {
        self.conn
            .prepare("SELECT title FROM chapters WHERE book = ?1 ORDER BY idx")?
            .query_map([id], |r| r.get(0))?
            .collect()
    }

    pub fn save_summary(&self, id: &str, n: usize, summary: &str) -> rusqlite::Result<()> {
        self.conn
            .execute("UPDATE chapters SET summary = ?3 WHERE book = ?1 AND idx = ?2", (id, n, summary))?;
        Ok(())
    }

    fn set_position(&self, id: &str, chapter: usize, paragraph: usize) -> rusqlite::Result<()> {
        self.conn
            .execute("UPDATE books SET chapter = ?2, paragraph = ?3 WHERE id = ?1", (id, chapter, paragraph))?;
        Ok(())
    }

    fn delete(&self, id: &str) -> rusqlite::Result<()> {
        let transaction = self.conn.unchecked_transaction()?;
        self.conn.execute("DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE book = ?1)", [id])?;
        for table in ["chunks WHERE book", "chapters WHERE book", "books WHERE id"] {
            self.conn.execute(&format!("DELETE FROM {table} = ?1"), [id])?;
        }
        transaction.commit()
    }

    /// The pieces of this book that share the most telling words with the query.
    pub fn search(&self, id: &str, query: &str, limit: usize) -> rusqlite::Result<Vec<(usize, String)>> {
        let mut words = crate::memory::words(query);
        words.retain(|w| w.chars().count() > 1 && !crate::memory::STOPWORDS.split(' ').any(|s| s == w));
        if words.is_empty() {
            return Ok(Vec::new());
        }
        // `words` only yields letters, digits and marks, so quoting is enough.
        let query = words.iter().map(|w| format!("\"{}\"", fold(w))).collect::<Vec<_>>().join(" OR ");
        self.conn
            .prepare(
                "SELECT c.chapter, c.text FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
                 WHERE chunks_fts MATCH ?1 AND c.book = ?2 ORDER BY bm25(chunks_fts) LIMIT ?3",
            )?
            .query_map((query, id, limit), |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect()
    }
}

/// Whole paragraphs grouped up to about `CHUNK_CHARS`; a huge paragraph is cut.
fn chunks(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut size = 0;
    for paragraph in text.split('\n') {
        let chars: Vec<char> = paragraph.chars().collect();
        for piece in chars.chunks(CHUNK_CHARS) {
            match out.last_mut() {
                Some(last) if size + piece.len() < CHUNK_CHARS => {
                    last.push('\n');
                    last.extend(piece);
                    size += piece.len() + 1;
                }
                _ => {
                    out.push(piece.iter().collect());
                    size = piece.len();
                }
            }
        }
    }
    out
}

// ---- state and commands ----

#[derive(Default)]
pub struct Library(Mutex<Option<Db>>);

pub fn with_db<T>(app: &AppHandle, run: impl FnOnce(&Db) -> rusqlite::Result<T>) -> Result<T, String> {
    let library = app.state::<Library>();
    let mut guard = library.0.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        *guard = Some(Db::open(&dir.join("books.db")).map_err(|e| format!("cannot open the bookshelf: {e}"))?);
    }
    let db = guard.as_ref().ok_or("the bookshelf is not open")?;
    run(db).map_err(|e| format!("bookshelf error: {e}"))
}

/// Async, because building a window from a synchronous command deadlocks on Windows.
#[tauri::command]
pub async fn open_reader(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("reader") {
        let _ = window.unminimize();
        return window.set_focus().map_err(|e| e.to_string());
    }
    WebviewWindowBuilder::new(&app, "reader", WebviewUrl::App("reader.html".into()))
        .title("Book reader")
        .inner_size(1080.0, 760.0)
        .min_inner_size(520.0, 420.0)
        .build()
        .map(drop)
        .map_err(|e| e.to_string())
}

/// Closing the companion closes the whole app, reader included.
pub fn window_event(window: &Window, event: &WindowEvent) {
    if window.label() == "main" && matches!(event, WindowEvent::Destroyed) {
        window.app_handle().exit(0);
    }
}

/// The raw IPC body is the file; its percent-encoded name comes in a header.
#[tauri::command]
pub async fn book_import(app: AppHandle, request: ipc::Request<'_>) -> Result<BookInfo, String> {
    let ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("no book data".into()) };
    if bytes.len() > MAX_BOOK_BYTES {
        return Err("the book file is larger than 60 MB".into());
    }
    let name = request.headers().get("name").and_then(|v| v.to_str().ok()).unwrap_or_default();
    let name = percent_decode(name);
    let bytes = bytes.clone();
    let task = tauri::async_runtime::spawn_blocking(move || {
        let mut hasher = DefaultHasher::new();
        bytes.hash(&mut hasher);
        let id = format!("{:016x}", hasher.finish());
        let scratch = app.path().app_config_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&scratch).map_err(|e| e.to_string())?;
        if with_db(&app, |db| db.book_title(&id)).is_err() {
            let parsed = book_parse::parse(&name, &bytes, &scratch)?;
            let stem = name.rsplit_once('.').map_or(name.as_str(), |(stem, _)| stem);
            let title = parsed.title.unwrap_or_else(|| stem.to_string());
            with_db(&app, |db| db.add(&id, &title, &parsed.chapters))?;
        }
        let title = with_db(&app, |db| db.book_title(&id))?;
        Ok(BookInfo { id, title })
    });
    task.await.map_err(|e| e.to_string())?
}

fn percent_decode(text: &str) -> String {
    let mut out = Vec::new();
    let mut bytes = text.bytes();
    while let Some(b) = bytes.next() {
        if b == b'%' {
            let hex: String = bytes.by_ref().take(2).map(char::from).collect();
            out.push(u8::from_str_radix(&hex, 16).unwrap_or(b'%'));
        } else {
            out.push(b);
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[tauri::command]
pub fn book_list(app: AppHandle) -> Result<Vec<BookInfo>, String> {
    with_db(&app, Db::list)
}

#[tauri::command]
pub fn book_open(app: AppHandle, book: String) -> Result<Opened, String> {
    with_db(&app, |db| db.open_book(&book))
}

#[tauri::command]
pub fn book_chapter(app: AppHandle, book: String, chapter: usize) -> Result<String, String> {
    let found = with_db(&app, |db| db.chapter(&book, chapter))?;
    found.map(|(_, text, _)| text).ok_or_else(|| "there is no such chapter".into())
}

#[tauri::command]
pub fn book_position(app: AppHandle, book: String, chapter: usize, paragraph: usize) -> Result<(), String> {
    with_db(&app, |db| db.set_position(&book, chapter, paragraph))
}

#[tauri::command]
pub fn book_delete(app: AppHandle, book: String) -> Result<(), String> {
    with_db(&app, |db| db.delete(&book))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub fn sample() -> Db {
        let db = Db::open(Path::new(":memory:")).unwrap();
        let chapter = |title: &str, text: &str| Chapter { title: title.into(), text: text.into() };
        let chapters = [
            chapter("Chương 1", "Ông Thạc canh đèn biển ở mũi Sậy.\nÔng có con mèo tên Đậu Đỏ."),
            chapter("Chương 2", "Đêm bão, máy phát chết lặng.\nÔng quay tấm kính bằng tay."),
        ];
        db.add("b", "Đèn biển", &chapters).unwrap();
        db
    }

    #[test]
    fn search_finds_vietnamese_with_or_without_diacritics() {
        let db = sample();
        for query in ["đậu đỏ", "dau do", "ĐẬU ĐỎ là con gì"] {
            let found = db.search("b", query, 3).unwrap();
            assert!(found[0].1.contains("Đậu Đỏ"), "{query}: {found:?}");
        }
        assert_eq!(db.search("b", "máy phát", 3).unwrap()[0].0, 1);
        assert!(db.search("other", "đậu đỏ", 3).unwrap().is_empty());
        for query in ["", "\"", "NEAR( a* OR", "là gì"] {
            db.search("b", query, 3).unwrap();
        }
    }

    #[test]
    fn position_survives_importing_again_and_delete_removes_everything() {
        let db = sample();
        db.set_position("b", 1, 1).unwrap();
        db.add("b", "tên khác", &[]).unwrap();
        let opened = db.open_book("b").unwrap();
        assert_eq!((opened.title.as_str(), opened.chapter, opened.paragraph), ("Đèn biển", 1, 1));
        db.delete("b").unwrap();
        assert!(db.list().unwrap().is_empty() && db.search("b", "đậu đỏ", 3).unwrap().is_empty());
    }

    #[test]
    fn chunks_stay_bounded_and_keep_all_text() {
        let text = format!("{}\nngắn\nngắn", "a".repeat(2000));
        let found = chunks(&text);
        assert!(found.iter().all(|c| c.chars().count() <= CHUNK_CHARS));
        assert_eq!(found.concat().replace('\n', ""), text.replace('\n', ""));
    }
}
