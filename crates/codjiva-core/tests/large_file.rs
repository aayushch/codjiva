//! Timing check of the source view's reading of a very large file.
//!
//! It only runs when the environment variable `CODJIVA_BIG_FILE_MB` gives a
//! size in megabytes. It then writes a log file of that size into a
//! temporary folder, and prints how long the core takes to map its chunks,
//! to read a chunk, to search it, to map it again after it was added to,
//! and to filter and paint it for the log view:
//!
//!   CODJIVA_BIG_FILE_MB=1024 cargo test --release -p codjiva-core --test
//!   large_file -- --nocapture

use codjiva_core::logs::FilterSpec;
use codjiva_core::syntax::{Syntax, BUNDLED};
use codjiva_core::table::{Op, TableFilter, TableSort, TableView};
use codjiva_core::workspace::Workspace;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::time::Instant;

#[test]
fn a_very_large_log_file_is_read_in_parts() {
    let Some(megabytes) = std::env::var("CODJIVA_BIG_FILE_MB")
        .ok()
        .and_then(|text| text.parse::<u64>().ok())
    else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("big.log");
    let mut lines = 0u64;
    {
        let mut out = BufWriter::new(File::create(&path).unwrap());
        let mut written = 0u64;
        while written < megabytes * 1024 * 1024 {
            lines += 1;
            let line = format!(
                "2026-03-14 09:00:00.{:04} INFO  gateway request {lines} | \
                 200 | 10.0.0.1 | GET /api/v1/items/{lines} | the handler \
                 answered from the cache\n",
                lines % 10_000
            );
            out.write_all(line.as_bytes()).unwrap();
            written += line.len() as u64;
        }
        out.write_all(b"the needle is on the last line\n").unwrap();
        lines += 1;
    }
    let ws = Workspace::open(dir.path()).unwrap();

    let began = Instant::now();
    let info = ws.open_lines("big.log").unwrap();
    println!(
        "mapped {} lines in {} chunks in {:?}",
        info.lines,
        info.chunks.len(),
        began.elapsed()
    );
    assert_eq!(info.lines, lines);

    let last = info.chunks.len() as u64 - 1;
    let began = Instant::now();
    let end = ws.read_chunk("big.log", last, &info.stamp, None).unwrap();
    println!("read the last chunk in {:?}", began.elapsed());
    assert!(end.text.ends_with("the needle is on the last line\n"));

    let began = Instant::now();
    let middle = ws
        .read_chunk("big.log", last / 2, &info.stamp, None)
        .unwrap();
    println!("read a chunk in the middle in {:?}", began.elapsed());
    let first = info.chunks[(last / 2) as usize];
    assert!(middle.text.contains(&format!("request {} |", first + 1)));

    let began = Instant::now();
    let found = ws
        .find_in_file("big.log", "NEEDLE", false, 1, &info.stamp)
        .unwrap();
    println!("searched the whole file in {:?}", began.elapsed());
    assert_eq!(found.total, 1);
    assert_eq!(found.chunks, vec![(last, 1)]);
    let began = Instant::now();
    let places = ws
        .find_in_chunk("big.log", "NEEDLE", false, last, &found.stamp)
        .unwrap();
    println!("found the place in its chunk in {:?}", began.elapsed());
    assert_eq!(places.matches[0].line, lines);
    let began = Instant::now();
    ws.find_in_file("big.log", "NEEDLE", false, 2, &info.stamp)
        .unwrap();
    println!("the same search again took {:?}", began.elapsed());
    let began = Instant::now();
    let many = ws
        .find_in_file("big.log", "request", false, 3, &info.stamp)
        .unwrap();
    println!(
        "a search with {} places took {:?}",
        many.total,
        began.elapsed()
    );

    // A log that is added to is indexed from where its index ended.
    let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
    file.write_all(b"one more line\n").unwrap();
    drop(file);
    let began = Instant::now();
    let grown = ws.open_lines("big.log").unwrap();
    println!("mapped the added line in {:?}", began.elapsed());
    assert_eq!(grown.lines, lines + 1);
    assert_eq!(grown.stamp, info.stamp);

    // The log view: the filter, the colours of a syntax and the marks of
    // the errors.
    let spec = |query: &str| FilterSpec {
        query: query.to_string(),
        regex: false,
        match_case: false,
        invert: false,
        levels: Vec::new(),
    };
    let began = Instant::now();
    let few = ws
        .filter_lines("big.log", &info.stamp, &spec("needle"), None, 1)
        .unwrap();
    println!(
        "a filter that shows {} of {} lines took {:?}",
        few.total,
        few.lines,
        began.elapsed()
    );
    assert_eq!(few.total, 1);
    let began = Instant::now();
    let all = ws
        .filter_lines("big.log", &info.stamp, &spec("request"), None, 2)
        .unwrap();
    println!(
        "a filter that shows {} lines took {:?}",
        all.total,
        began.elapsed()
    );
    let began = Instant::now();
    let rows = ws
        .filter_rows(
            "big.log",
            &info.stamp,
            &spec("request"),
            all.total - 200,
            200,
            None,
        )
        .unwrap();
    println!("its last {} rows took {:?}", rows.len(), began.elapsed());
    let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
    file.write_all(b"one more request\n").unwrap();
    drop(file);
    ws.open_lines("big.log").unwrap();
    let began = Instant::now();
    let more = ws
        .filter_lines("big.log", &info.stamp, &spec("request"), None, 3)
        .unwrap();
    println!(
        "the same filter after one more line took {:?}",
        began.elapsed()
    );
    assert_eq!(more.total, all.total + 1);

    let syntax = Syntax::parse(BUNDLED[0].1).unwrap();
    let began = Instant::now();
    let painted = ws
        .paint_chunk("big.log", last, &info.stamp, &syntax, None, None)
        .unwrap();
    println!(
        "painted the {} lines of a chunk in {:?}",
        painted.lines.len(),
        began.elapsed()
    );
    let began = Instant::now();
    let marks = ws.log_marks("big.log", &info.stamp, &syntax, 1).unwrap();
    println!(
        "found {} errors and {} warnings in {:?}",
        marks.errors,
        marks.warnings,
        began.elapsed()
    );

    // The table: its rows, a sort by the message of each row, a filter on
    // the message, and the count of the values of the level.
    let began = Instant::now();
    let table = ws.table_open("big.log", &info.stamp, &syntax).unwrap();
    println!(
        "opened a table of {} rows in {:?}",
        table.rows,
        began.elapsed()
    );
    let message = table
        .columns
        .iter()
        .position(|column| column.name == "message")
        .unwrap();
    let level = table
        .columns
        .iter()
        .position(|column| column.name == "level")
        .unwrap();
    let sorted = TableView {
        sort: Some(TableSort {
            column: message,
            descending: true,
        }),
        filters: Vec::new(),
        search: String::new(),
    };
    let began = Instant::now();
    let page = ws.table_rows("big.log", &sorted, 0, 100, 1).unwrap();
    println!(
        "sorted {} rows by their message in {:?}",
        page.total,
        began.elapsed()
    );
    assert_eq!(page.total, table.rows);
    let filtered = TableView {
        sort: None,
        filters: vec![TableFilter {
            column: message,
            op: Op::Contains,
            value: "request 1234 ".into(),
        }],
        search: String::new(),
    };
    let began = Instant::now();
    let page = ws.table_rows("big.log", &filtered, 0, 100, 2).unwrap();
    println!(
        "filtered the table to {} rows in {:?}",
        page.total,
        began.elapsed()
    );
    assert_eq!(page.total, 1);
    let everything = TableView {
        sort: None,
        filters: Vec::new(),
        search: String::new(),
    };
    let began = Instant::now();
    let stats = ws.table_stats("big.log", &everything, level, 3).unwrap();
    println!(
        "counted {} values of the level, {} of them different, in {:?}",
        stats.count,
        stats.distinct,
        began.elapsed()
    );
}
