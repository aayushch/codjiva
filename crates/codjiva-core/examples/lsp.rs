//! Tries the language servers of this computer on a folder from the
//! command line, without starting the app.
//!
//!   lsp <folder>                         the installed servers
//!   lsp <folder> <file> [line column]    opens <file>, prints its
//!                                        diagnostics, and for the place
//!                                        (line from 1, column from 0)
//!                                        the hover, the completions, the
//!                                        definition and the references
//!
//! It waits until the server of the file says it has read the project,
//! for at most two minutes.

use codjiva_core::env::ShellEnv;
use codjiva_core::lsp::{Family, Lsp, Report};
use std::path::Path;
use std::sync::mpsc;
use std::time::{Duration, Instant};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(folder) = args.first() else {
        eprintln!("usage: lsp <folder> [<file> [line column]]");
        std::process::exit(2);
    };
    let (sender, reports) = mpsc::channel::<Report>();
    let lsp = Lsp::new(
        Path::new(folder),
        Box::new(move |report| {
            let _ = sender.send(report);
        }),
    );
    let began = Instant::now();
    lsp.detect(&ShellEnv::capture());
    println!("looked for the servers in {:?}", began.elapsed());
    for one in lsp.status() {
        println!(
            "  {:26} {:9} {} {}",
            one.label,
            one.phase,
            one.path.unwrap_or_default(),
            one.version.unwrap_or_default(),
        );
    }
    let Some(file) = args.get(1) else { return };
    let Some((family, _)) = Family::of(file) else {
        eprintln!("{file} is not in a language that has a server");
        return;
    };
    let text = std::fs::read_to_string(Path::new(folder).join(file))
        .expect("the file can be read");
    let began = Instant::now();
    let opened = lsp.open(file, &text);
    println!("opened in {:?}: {opened:?}", began.elapsed());
    let phase = |lsp: &Lsp| {
        lsp.status()
            .into_iter()
            .find(|one| one.family == family)
            .map(|one| (one.phase, one.detail))
            .expect("every family has a status")
    };
    if !opened.attached {
        println!("not attached: {:?}", phase(&lsp));
        return;
    }
    // The reports are printed until the server is ready and has been
    // quiet for a second.
    let mut quiet_since = Instant::now();
    while began.elapsed() < Duration::from_secs(120) {
        match reports.recv_timeout(Duration::from_millis(100)) {
            Ok(report) => {
                quiet_since = Instant::now();
                for file in report.diagnostics {
                    for (how, list) in
                        [("sent", file.sent), ("asked", file.asked)]
                    {
                        let Some(list) = list else { continue };
                        println!(
                            "{:?} {} diagnostics {how} for version {:?} of {}",
                            began.elapsed(),
                            list.items.len(),
                            list.version,
                            file.path,
                        );
                        for one in list.items.iter().take(5) {
                            println!(
                                "    {}:{} {} {}",
                                one.line,
                                one.column,
                                one.severity,
                                one.message.lines().next().unwrap_or(""),
                            );
                        }
                    }
                }
                if report.servers.is_some() {
                    println!("{:?} {}", began.elapsed(), phase(&lsp).0);
                }
            }
            Err(_) => {
                let ready = phase(&lsp).0 == "ready";
                if ready && quiet_since.elapsed() > Duration::from_secs(1) {
                    break;
                }
            }
        }
    }
    println!("{:?} after {:?}", phase(&lsp), began.elapsed());
    let (Some(line), Some(column)) = (
        args.get(2).and_then(|n| n.parse::<u32>().ok()),
        args.get(3).and_then(|n| n.parse::<u32>().ok()),
    ) else {
        lsp.close_all();
        return;
    };
    let timed = Instant::now();
    let hover = lsp.hover(file, line, column);
    println!(
        "hover ({:?}): {:?}",
        timed.elapsed(),
        hover.map(|hover| hover.text.chars().take(200).collect::<String>())
    );
    let timed = Instant::now();
    let found = lsp.completion(file, line, column, "", None);
    println!(
        "completion ({:?}): {} items{}: {:?}",
        timed.elapsed(),
        found.items.len(),
        if found.more { ", and more" } else { "" },
        found
            .items
            .iter()
            .take(6)
            .map(|one| one.label.as_str())
            .collect::<Vec<_>>(),
    );
    let timed = Instant::now();
    let located = lsp.definition(file, line, column, false);
    println!("definition ({:?}): {located:?}", timed.elapsed());
    let timed = Instant::now();
    let uses = lsp.references(file, line, column);
    println!(
        "references ({:?}): {:?} places, first {:?}",
        timed.elapsed(),
        uses.as_ref().map(Vec::len),
        uses.as_ref().and_then(|uses| uses.first()),
    );
    lsp.close_all();
    // The servers get a moment to end by themselves.
    std::thread::sleep(Duration::from_millis(300));
}
