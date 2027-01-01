//! App-wide settings and the list of recently opened workspaces. Both are small
//! JSON files in the operating system's configuration folder for the app.

use crate::address::Address;
use crate::error::Result;
use crate::names::{APPLICATION, ORGANISATION, QUALIFIER};
use crate::util;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// How many recent workspaces are remembered.
const RECENT_LIMIT: usize = 12;

/// Held by a function of this file while it writes a file of the config
/// folder. Each window of the app saves its settings, its session and its
/// place in the list of windows on a thread of its own, so two of them can
/// write at the same time. Without the lock, a function that reads a file,
/// changes what it read and writes the file again could drop what another
/// thread wrote in between.
static CONFIG_WRITES: Mutex<()> = Mutex::new(());

/// Takes `CONFIG_WRITES`. A thread that panicked while it held the lock
/// leaves nothing behind that the next writer depends on, so the lock is
/// taken all the same.
fn config_writes() -> MutexGuard<'static, ()> {
    CONFIG_WRITES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The folder the app keeps its own files in. The environment variable
/// `CODJIVA_CONFIG_DIR` overrides the operating system's location; tests and
/// automated checks use it so they never touch the user's real settings.
pub fn config_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("CODJIVA_CONFIG_DIR") {
        return PathBuf::from(dir);
    }
    directories::ProjectDirs::from(QUALIFIER, ORGANISATION, APPLICATION)
        .map(|dirs| dirs.config_dir().to_path_buf())
        .unwrap_or_else(|| PathBuf::from(".codjiva-config"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FilmLength {
    Short,
    Standard,
    Deep,
}

impl FilmLength {
    /// The target length of a film in real seconds.
    pub fn seconds(self) -> u32 {
        match self {
            FilmLength::Short => 60,
            FilmLength::Standard => 180,
            FilmLength::Deep => 300,
        }
    }
}

/// How much effort a model spends on thinking before it writes. More effort
/// takes longer and costs more.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    Medium,
    High,
}

impl Effort {
    /// The word agents and providers use for this level.
    pub fn as_str(self) -> &'static str {
        match self {
            Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
        }
    }

    /// The level a word names, or `None` for any other word.
    pub fn parse(word: &str) -> Option<Effort> {
        [Effort::Low, Effort::Medium, Effort::High]
            .into_iter()
            .find(|level| level.as_str() == word)
    }
}

/// What Settings says about thinking effort.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub enum EffortSetting {
    /// The app chooses by the kind of job. A still visual is drawn at low
    /// effort, which is enough for one picture and keeps the wait short. A film
    /// and a pipeline are made at medium effort, because they have to stay
    /// consistent over many scenes or several parts.
    #[default]
    Auto,
    /// Nothing is asked for, so the agent or provider uses its own default.
    Agent,
    Low,
    Medium,
    High,
}

/// Which colours the app's window uses. The visuals and films shown in it are
/// drawn in the same theme.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    /// Light or dark, whichever the operating system is set to.
    #[default]
    System,
    Light,
    Dark,
}

/// Which two colours the diff view gives the lines a change removed and
/// the lines it added.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize,
)]
#[serde(rename_all = "kebab-case")]
pub enum DiffColours {
    /// Removed lines are red and added lines are green.
    #[default]
    RedGreen,
    /// Removed lines are orange and added lines are blue. People who see
    /// red and green alike can tell these two apart.
    BlueOrange,
}

/// Which line break the source view writes when it saves a file that the
/// user changed, for a file whose own lines do not decide it. The lines of
/// a file do not decide it when some end with a line feed and others with
/// a carriage return and a line feed, and when the file has no line break
/// at all. A file whose lines all end the same way is always saved with
/// that line break.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub enum LineEnding {
    /// The line break git is set up to put in the working tree for the
    /// file (see `edit::git_line_break`). When git does not say, a file
    /// with both kinds gets the kind most of its lines have, and a file
    /// with no line break gets a line feed.
    #[default]
    Git,
    /// A line feed, as on macOS and Linux.
    Lf,
    /// A carriage return and a line feed, as on Windows.
    Crlf,
}

/// What the Tab key of the source view puts in.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub enum IndentWith {
    /// As many spaces as `Settings::tab_size` says.
    #[default]
    Spaces,
    /// One tab character.
    Tabs,
}

/// How a margin line is drawn from the top of the code to its end.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub enum MarginStyle {
    /// One line without gaps.
    #[default]
    Solid,
    /// Short strokes with gaps between them.
    Broken,
    /// Dots with gaps between them.
    Dotted,
}

/// A thin vertical line that the source view and the diff view draw behind
/// the code, to show where a column is.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Margin {
    /// The line is drawn after this many characters of code, for example 80.
    /// With 0, no line is drawn.
    pub column: u32,
    pub style: MarginStyle,
    /// The name of the colour of the line, one of those a file tab can have.
    /// Only the interface reads the name. `None` means the colour the app
    /// draws its own borders in.
    pub colour: Option<String>,
}

/// Reads the margins from a list of them, or from one number. The number is
/// the column of a single margin with the default style and colour, and 0
/// means that there is no margin. `Settings::margins` says which key of a
/// settings file holds a number.
fn margins_setting<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Vec<Margin>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Written {
        Column(u32),
        Margins(Vec<Margin>),
    }

    Ok(match Written::deserialize(deserializer)? {
        Written::Column(0) => Vec::new(),
        Written::Column(column) => vec![Margin {
            column,
            ..Margin::default()
        }],
        Written::Margins(margins) => margins,
    })
}

/// Reads the effort setting. A settings file that holds `null` for it means
/// "leave it to the agent".
fn effort_setting<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<EffortSetting, D::Error> {
    Ok(Option::<EffortSetting>::deserialize(deserializer)?
        .unwrap_or(EffortSetting::Agent))
}

/// The panels around the editor area as the user left them: which are open, and
/// their sizes in pixels. The window is laid out from this when the app starts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Layout {
    pub sidebar_open: bool,
    pub sidebar_width: u32,
    pub inspector_open: bool,
    pub inspector_width: u32,
    /// The height the user dragged the job panel to. `None` means the height
    /// the app chooses by the kind of job.
    pub dock_height: Option<u32>,
    pub library_open: bool,
    /// The height the user dragged the library to. `None` means as tall as its
    /// list needs.
    pub library_height: Option<u32>,
    /// The height the user dragged the strip of panels under a step-through
    /// to. `None` means the height the step-through's own page starts with.
    pub step_panel_height: Option<u32>,
    /// The panel on the right of the source view. It has a width of its own,
    /// because it can hold a visual and is then much wider than the inspector
    /// beside a visual. It has two sections, one above the other: where the
    /// selected name is defined and used, and the discussion and the visual
    /// of the selected code. `source_split` is the share of the panel's
    /// height that the upper section has, in percent. With
    /// `source_swapped`, the discussion is the upper section. With
    /// `source_outline`, the first of the two sections shows the outline of
    /// the file in place of the definitions and uses of the selected name.
    pub source_panel_width: u32,
    pub source_split: u32,
    pub source_swapped: bool,
    pub source_outline: bool,
    /// How the diff view of a file is laid out. With `diff_split`, the old
    /// version is on the left and the new version on the right; without it,
    /// both are in one column. With `diff_whole_file`, every line of the
    /// file is shown; without it, the lines that did not change are folded
    /// away, except a few around each change.
    pub diff_split: bool,
    pub diff_whole_file: bool,
    /// With `diff_ignore_whitespace`, the diff view counts a line whose only
    /// changes are in its spaces, tabs or line ending as unchanged.
    pub diff_ignore_whitespace: bool,
    /// With `diff_words`, the diff view draws the parts of a changed line
    /// that differ between the two versions in a stronger colour than the
    /// rest of the line.
    pub diff_words: bool,
    /// With `show_whitespace`, the source view and the diff view draw a mark
    /// on each space and tab. With `show_line_endings`, they draw a mark at
    /// the end of each line that says whether it ends with LF, CRLF or CR.
    pub show_whitespace: bool,
    pub show_line_endings: bool,
    /// With `wrap_log_lines`, the view of a file the user treats as a log
    /// wraps a line that is wider than the view, and does not scroll
    /// sideways.
    pub wrap_log_lines: bool,
}

impl Default for Layout {
    fn default() -> Self {
        Layout {
            sidebar_open: true,
            sidebar_width: 280,
            inspector_open: true,
            inspector_width: 320,
            dock_height: None,
            library_open: true,
            library_height: None,
            step_panel_height: None,
            source_panel_width: 380,
            source_split: 40,
            source_swapped: false,
            source_outline: false,
            diff_split: false,
            diff_whole_file: false,
            diff_ignore_whitespace: false,
            diff_words: true,
            show_whitespace: false,
            show_line_endings: false,
            wrap_log_lines: false,
        }
    }
}

/// Every setting has a default, and a settings file may leave any of them out.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// The id of the agent or API provider that runs jobs. `None` means "the
    /// first one that is available".
    pub agent: Option<String>,
    /// The model to ask each agent for, by agent id. An agent that is not
    /// listed uses its own default model.
    pub models: BTreeMap<String, String>,
    /// How much effort the model spends on thinking.
    #[serde(deserialize_with = "effort_setting")]
    pub effort: EffortSetting,
    /// The address of each API provider, by provider id, for providers that are
    /// not reached at their usual address. The OpenAI-compatible provider has
    /// no usual address and needs one.
    pub api_base_urls: BTreeMap<String, String>,
    /// Where an agent's program is, by agent id, for programs the app cannot
    /// find by itself.
    pub agent_paths: BTreeMap<String, String>,
    /// How many times a failed self-test is sent back to the agent before the
    /// app gives up. A job makes one round more than this when one of its
    /// reports has only build problems or exceptions, because such a report
    /// cannot list the layout problems yet.
    pub max_fix_iterations: u32,
    /// How many hours terminals, commands and jobs go on on a remote machine
    /// after the connection to it was lost. With 0 they end at once.
    pub remote_keep_hours: u32,
    /// Whether a command-line agent may load the user's own setup for it:
    /// instruction files such as CLAUDE.md, skills, plugins and hooks. With
    /// false, which is the default, an agent whose definition has `plainArgs`
    /// is started with them, so that a job gets only Codjiva's instructions.
    pub agent_customizations: bool,
    pub film_length: FilmLength,
    pub sound_on_by_default: bool,
    /// Animation seconds per real second in normal playback of new films.
    pub base_playback_speed: f64,
    /// The most companion files a film job may be given.
    pub max_companion_files: u32,
    /// Patterns for files and folders that are never suggested as companions,
    /// written like the lines of a `.gitignore` file. See
    /// `companions::IgnoreList` for the forms.
    pub companion_ignore: Vec<String>,
    pub theme: Theme,
    /// The size of the code in the source view, in pixels. The interface
    /// offers a few sizes and also scales the text of its side panels by
    /// this size.
    pub code_font_size: u32,
    /// The most a single job may spend, in US dollars, for agents that can
    /// enforce a budget.
    pub max_budget_usd: Option<f64>,
    pub layout: Layout,
    /// Whether the app asks GitHub for a newer version by itself, shortly
    /// after it starts and every two hours. With this off, it asks only when
    /// the user clicks the button in Settings.
    pub check_for_updates: bool,
    /// Whether the source view takes the keys of the Vim editor that move
    /// through a file, such as `j`, `k`, `/` and `:`. The interface describes
    /// them in `ui/src/lib/vim.ts`.
    pub vim_keys: bool,
    /// Whether the file tree also lists the files and folders that an ignore
    /// file such as `.gitignore` leaves out.
    pub show_ignored_files: bool,
    /// How the two columns of the diff view scroll up and down. With true,
    /// which is the default, both columns are inside one scrolling element.
    /// With false, each column is a scrolling element of its own and the
    /// interface moves the other column when one was scrolled.
    pub diff_scroll_as_one: bool,
    /// The colours of removed and added lines in the diff view.
    pub diff_colours: DiffColours,
    /// The line break of a saved file whose own lines do not decide it.
    pub line_ending: LineEnding,
    /// Whether the Tab key of the source view puts in the indentation the
    /// file itself uses. With true, which is the default, `indent_with` and
    /// `tab_size` are used only for a file that has no indented line. With
    /// false they are used for every file.
    pub detect_indent: bool,
    pub indent_with: IndentWith,
    /// How many characters apart the tab stops of a line of code are in the
    /// source view and the diff view, which is how wide a tab character is
    /// drawn at the start of a line. It is also how many spaces the Tab key
    /// puts in when `indent_with` is `Spaces`. The interface offers 2, 4
    /// and 8.
    pub tab_size: u32,
    /// Whether a save in the source view first removes the spaces and tabs
    /// at the end of every line of the file. False is the default.
    pub trim_trailing_whitespace: bool,
    /// The margin lines of the source view and the diff view. The list is
    /// empty by default. The interface offers up to three margins. A
    /// settings file can also hold the key `marginColumn` with one number,
    /// which is read as `margins_setting` describes.
    #[serde(alias = "marginColumn", deserialize_with = "margins_setting")]
    pub margins: Vec<Margin>,
    /// The families of languages whose files are formatted when the user
    /// saves one in the source view (see `format.rs`). A family is named
    /// as `lsp::Family` is written in JSON, such as `go` or `cpp`. The
    /// list is empty by default, so no file is formatted on a save until
    /// the user turns that on for its language.
    pub format_on_save: Vec<String>,
    /// The formatter the user picked for a family of languages that has
    /// more than one, by the name of the family: `ruff` or `black` for
    /// `python`. A family without an entry uses the first formatter that
    /// is installed.
    pub formatters: BTreeMap<String, String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            agent: None,
            models: BTreeMap::new(),
            effort: EffortSetting::Auto,
            api_base_urls: BTreeMap::new(),
            agent_paths: BTreeMap::new(),
            max_fix_iterations: 3,
            remote_keep_hours: 3,
            agent_customizations: false,
            film_length: FilmLength::Standard,
            sound_on_by_default: false,
            base_playback_speed: 0.6,
            max_companion_files: 12,
            // The usual folders for code that was copied in from other
            // projects.
            companion_ignore: vec![
                "vendor/".to_string(),
                "third_party/".to_string(),
                "node_modules/".to_string(),
            ],
            theme: Theme::System,
            code_font_size: 13,
            max_budget_usd: None,
            layout: Layout::default(),
            check_for_updates: true,
            vim_keys: false,
            show_ignored_files: false,
            diff_scroll_as_one: true,
            diff_colours: DiffColours::RedGreen,
            line_ending: LineEnding::Git,
            detect_indent: true,
            indent_with: IndentWith::Spaces,
            tab_size: 4,
            trim_trailing_whitespace: false,
            margins: Vec::new(),
            format_on_save: Vec::new(),
            formatters: BTreeMap::new(),
        }
    }
}

impl Settings {
    pub fn load(dir: &Path) -> Result<Settings> {
        Ok(util::read_json(&dir.join("settings.json"))?.unwrap_or_default())
    }

    pub fn save(&self, dir: &Path) -> Result<()> {
        let _writing = config_writes();
        util::write_json(&dir.join("settings.json"), self)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentWorkspace {
    pub path: String,
    pub name: String,
    pub opened_at: String,
}

/// False for a folder of the user's own disk that is gone. A folder on a
/// remote machine is taken to be there, because only that machine knows.
fn may_exist(folder: &str) -> bool {
    Address::parse(folder).is_some() || Path::new(folder).is_dir()
}

/// The recently opened workspaces, most recent first. Folders that no longer
/// exist are left out (see `may_exist`).
pub fn recent_workspaces(dir: &Path) -> Vec<RecentWorkspace> {
    let list: Vec<RecentWorkspace> = util::read_json(&dir.join("recents.json"))
        .ok()
        .flatten()
        .unwrap_or_default();
    list.into_iter().filter(|r| may_exist(&r.path)).collect()
}

/// Puts a workspace at the top of the recent list.
pub fn remember_workspace(dir: &Path, path: &str, name: &str) -> Result<()> {
    let _writing = config_writes();
    let mut list = recent_workspaces(dir);
    list.retain(|r| r.path != path);
    list.insert(
        0,
        RecentWorkspace {
            path: path.to_string(),
            name: name.to_string(),
            opened_at: util::now_rfc3339(),
        },
    );
    list.truncate(RECENT_LIMIT);
    util::write_json(&dir.join("recents.json"), &list)
}

/// One window of the app as it is kept in `windows.json`: the folder that
/// is open in the window, and how the panels of the window are laid out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedWindow {
    pub folder: String,
    #[serde(default)]
    pub layout: Layout,
}

/// The windows that had a folder open when the app last stopped, in the
/// order they were opened in, as they are kept in `windows.json`. The next
/// start of the app opens them again. A window whose folder no longer
/// exists is left out, and so is a second window with the same folder.
///
/// A config folder that was last used by a version of the app with one
/// window has no `windows.json`. It has the folder of that window in
/// `last.json`. That folder is then returned as one window with the layout
/// `layout`.
pub fn saved_windows(dir: &Path, layout: &Layout) -> Vec<SavedWindow> {
    let kept: Option<Vec<SavedWindow>> =
        util::read_json(&dir.join("windows.json")).ok().flatten();
    let Some(kept) = kept else {
        return last_workspace(dir)
            .map(|folder| SavedWindow {
                folder,
                layout: layout.clone(),
            })
            .into_iter()
            .collect();
    };
    let mut windows: Vec<SavedWindow> = Vec::new();
    for window in kept {
        let known = windows.iter().any(|w| w.folder == window.folder);
        if !known && may_exist(&window.folder) {
            windows.push(window);
        }
    }
    windows
}

/// Keeps `windows` as the windows that have a folder open now, so that the
/// next start of the app can open them again.
pub fn remember_windows(dir: &Path, windows: &[SavedWindow]) -> Result<()> {
    let _writing = config_writes();
    util::write_json(&dir.join("windows.json"), &windows)
}

/// The path of the folder in `last.json`, or `None` when the file names no
/// folder or the folder no longer exists (see `saved_windows`).
fn last_workspace(dir: &Path) -> Option<String> {
    let path: Option<String> = util::read_json(&dir.join("last.json"))
        .ok()
        .flatten()
        .unwrap_or_default();
    path.filter(|path| Path::new(path).is_dir())
}

/// One file tab of a workspace, as the interface describes it.
///
///   - `path` is what the tab stands for: a file's path inside the workspace,
///     a folder's path with a slash at its end, or the id of a pipeline after
///     the prefix the interface gives pipelines.
///   - `view` is which view of it was showing, such as `visual` or `source`.
///   - `line` is the line the source view was at, when it was at one.
///   - `colour` is the name of the colour the user gave the tab, when they
///     gave it one. Only the interface reads the name.
///   - `side` is 1 for a tab of the second side of a split editor area.
///   - `top` is the first line that was in view in the text of the file, when
///     the text was on screen.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTab {
    pub path: String,
    pub view: String,
    #[serde(default)]
    pub line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub colour: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top: Option<u64>,
}

/// How the editor area of a workspace was split. Only the interface reads
/// it.
///
///   - `way` says where the second side was: `right` or `down`.
///   - `share` is the share of the first side, in percent.
///   - `beside` is the `path` of the tab that was on screen on the side that
///     did not have the focus.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSplit {
    pub way: String,
    pub share: f64,
    #[serde(default)]
    pub beside: Option<String>,
}

/// A line of a file that the user bookmarked in the source view: the number
/// of the line, counted from 1, and the code that was on it. The interface
/// uses the code to find the line again after the file changed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    pub line: u64,
    pub text: String,
}

/// What the app keeps about a workspace between two times the user opens
/// it. The interface shows all of it again when the user opens the same
/// folder.
///   - `open_files` are the file tabs from left to right.
///   - `selected` is the `path` of the tab that was on screen. In a split
///     editor area it is the tab of the side that had the focus.
///   - `split` says how the editor area was split, when it was.
///   - `bookmarks` are the bookmarks of each file, by the file's path inside
///     the workspace.
///   - `pins` are the pinned lines of each file, by the file's path inside
///     the workspace. A pinned line is kept like a bookmark. The interface
///     lists the pinned lines of every file together.
///   - `pinned_threads` are the ids of the discussions the user pinned. A
///     pinned discussion stays open in the panel beside the source view when
///     the user goes to another file. Only the interface reads them. An id
///     can name a discussion that no longer exists.
///   - `log_files` are the files the user told the app to treat as logs,
///     by their path inside the workspace (see `Workspace::set_log_files`).
///   - `trail` is the code trail: the record of how the user went from one
///     place in the code to another. It is `null` for a workspace that has
///     none. Only the interface reads what is in it (see
///     `ui/src/lib/trail.ts`), so it is kept here as the JSON the interface
///     gave, whatever its form.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkspaceSession {
    pub open_files: Vec<SessionTab>,
    pub selected: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub split: Option<SessionSplit>,
    pub bookmarks: BTreeMap<String, Vec<Bookmark>>,
    pub pins: BTreeMap<String, Vec<Bookmark>>,
    pub pinned_threads: Vec<String>,
    pub log_files: Vec<String>,
    pub trail: serde_json::Value,
}

/// The sessions of all workspaces, by the path of the workspace folder, as
/// they are kept in `sessions.json`.
fn sessions(dir: &Path) -> BTreeMap<String, WorkspaceSession> {
    util::read_json(&dir.join("sessions.json"))
        .ok()
        .flatten()
        .unwrap_or_default()
}

/// What was open in the workspace at `path` when it was last used. Returns an
/// empty session for a workspace that has none.
pub fn workspace_session(dir: &Path, path: &str) -> WorkspaceSession {
    sessions(dir).remove(path).unwrap_or_default()
}

/// Keeps `session` as what is open in the workspace at `path`.
///
/// Sessions are kept only for the workspaces in the recent list, and for
/// `path` itself. The session of a workspace that has left that list is
/// dropped here, so the file does not grow without limit.
pub fn remember_session(
    dir: &Path,
    path: &str,
    session: &WorkspaceSession,
) -> Result<()> {
    let _writing = config_writes();
    let recent: Vec<String> =
        recent_workspaces(dir).into_iter().map(|r| r.path).collect();
    let mut all = sessions(dir);
    all.retain(|known, _| recent.contains(known));
    all.insert(path.to_string(), session.clone());
    util::write_json(&dir.join("sessions.json"), &all)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_on_a_remote_machine_stays_in_the_lists() {
        let config = tempfile::tempdir().unwrap();
        let there = "ssh://build/srv/shop";
        remember_workspace(config.path(), there, "shop").unwrap();
        remember_workspace(config.path(), "/no/such/folder", "gone").unwrap();
        let recent = recent_workspaces(config.path());
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].path, there);
        let window = SavedWindow {
            folder: there.into(),
            layout: Layout::default(),
        };
        remember_windows(config.path(), std::slice::from_ref(&window)).unwrap();
        let saved = saved_windows(config.path(), &Layout::default());
        assert_eq!(saved, [window]);
    }

    #[test]
    fn a_session_is_kept_per_workspace_and_dropped_with_its_recent_entry() {
        let config = tempfile::tempdir().unwrap();
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let (pa, pb) = (
            a.path().to_string_lossy().to_string(),
            b.path().to_string_lossy().to_string(),
        );
        assert_eq!(
            workspace_session(config.path(), &pa),
            WorkspaceSession::default()
        );
        let of_a = WorkspaceSession {
            open_files: vec![
                SessionTab {
                    path: "internal/orders/handler.go".into(),
                    view: "source".into(),
                    line: Some(42),
                    colour: Some("blue".into()),
                    side: Some(1),
                    top: Some(30),
                },
                SessionTab {
                    path: "internal/".into(),
                    view: "map".into(),
                    line: None,
                    colour: None,
                    side: None,
                    top: None,
                },
            ],
            selected: Some("internal/orders/handler.go".into()),
            split: Some(SessionSplit {
                way: "right".into(),
                share: 40.0,
                beside: Some("internal/".into()),
            }),
            bookmarks: BTreeMap::from([(
                "internal/orders/handler.go".to_string(),
                vec![Bookmark {
                    line: 20,
                    text: "func (h *Handler) Submit() {".to_string(),
                }],
            )]),
            pins: BTreeMap::from([(
                "internal/orders/store.go".to_string(),
                vec![Bookmark {
                    line: 6,
                    text: "func (s *Store) WriteBatch() error {".to_string(),
                }],
            )]),
            pinned_threads: vec!["t-20261208-1".to_string()],
            log_files: vec!["logs/service.log".to_string()],
            trail: serde_json::json!({
                "stops": [{ "id": 1, "path": "internal/orders/handler.go" }],
                "current": 1,
            }),
        };
        let of_b = WorkspaceSession {
            open_files: vec![SessionTab {
                path: "README.md".into(),
                view: "source".into(),
                line: None,
                colour: None,
                side: None,
                top: None,
            }],
            selected: Some("README.md".into()),
            split: None,
            bookmarks: BTreeMap::new(),
            pins: BTreeMap::new(),
            pinned_threads: Vec::new(),
            log_files: Vec::new(),
            trail: serde_json::Value::Null,
        };
        remember_workspace(config.path(), &pa, "a").unwrap();
        remember_session(config.path(), &pa, &of_a).unwrap();
        remember_workspace(config.path(), &pb, "b").unwrap();
        remember_session(config.path(), &pb, &of_b).unwrap();
        assert_eq!(workspace_session(config.path(), &pa), of_a);
        assert_eq!(workspace_session(config.path(), &pb), of_b);

        // The folder of `b` is deleted, so it leaves the recent list. Its
        // session is dropped the next time any session is saved.
        drop(b);
        remember_session(config.path(), &pa, &of_a).unwrap();
        assert_eq!(
            workspace_session(config.path(), &pb),
            WorkspaceSession::default()
        );
        assert_eq!(workspace_session(config.path(), &pa), of_a);
    }

    #[test]
    fn the_open_windows_are_kept_with_their_folders_and_layouts() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config");
        let shop = dir.path().join("shop");
        let depot = dir.path().join("depot");
        std::fs::create_dir_all(&shop).unwrap();
        std::fs::create_dir_all(&depot).unwrap();
        let window = |folder: &Path, sidebar_width: u32| SavedWindow {
            folder: folder.to_string_lossy().into_owned(),
            layout: Layout {
                sidebar_width,
                ..Layout::default()
            },
        };
        let usual = Layout::default();

        assert_eq!(saved_windows(&config, &usual), vec![]);
        let both = vec![window(&shop, 300), window(&depot, 410)];
        remember_windows(&config, &both).unwrap();
        assert_eq!(saved_windows(&config, &usual), both);

        // A folder that is listed twice is opened in one window.
        let twice = vec![window(&shop, 300), window(&shop, 410)];
        remember_windows(&config, &twice).unwrap();
        assert_eq!(saved_windows(&config, &usual), vec![window(&shop, 300)]);

        // A folder that was deleted since is not opened.
        remember_windows(&config, &both).unwrap();
        std::fs::remove_dir_all(&shop).unwrap();
        assert_eq!(saved_windows(&config, &usual), vec![window(&depot, 410)]);

        // With no window to open, the list is empty.
        remember_windows(&config, &[]).unwrap();
        assert_eq!(saved_windows(&config, &usual), vec![]);
    }

    #[test]
    fn the_folder_of_last_json_is_opened_when_there_is_no_windows_json() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config");
        let folder = dir.path().join("shop");
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.to_string_lossy().into_owned();
        let layout = Layout {
            sidebar_width: 333,
            ..Layout::default()
        };

        util::write_json(&config.join("last.json"), &Some(&path)).unwrap();
        assert_eq!(
            saved_windows(&config, &layout),
            vec![SavedWindow {
                folder: path.clone(),
                layout: layout.clone(),
            }]
        );

        // `windows.json` is used as soon as it exists, also when it lists
        // no window.
        remember_windows(&config, &[]).unwrap();
        assert_eq!(saved_windows(&config, &layout), vec![]);
    }

    #[test]
    fn a_partial_settings_file_keeps_the_defaults_for_what_it_omits() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("settings.json"),
            r#"{"maxFixIterations": 5, "filmLength": "deep"}"#,
        )
        .unwrap();
        let settings = Settings::load(dir.path()).unwrap();
        assert_eq!(settings.max_fix_iterations, 5);
        assert!(!settings.agent_customizations);
        assert_eq!(settings.film_length.seconds(), 300);
        assert_eq!(settings.effort, EffortSetting::Auto);
        assert_eq!(settings.theme, Theme::System);
        assert!(settings.companion_ignore.contains(&"vendor/".to_string()));
        assert_eq!(settings.layout, Layout::default());
        assert!(settings.check_for_updates);
        assert!(!settings.vim_keys);
        assert!(settings.diff_scroll_as_one);
        assert_eq!(settings.diff_colours, DiffColours::RedGreen);
        assert_eq!(settings.line_ending, LineEnding::Git);
        assert!(settings.detect_indent);
        assert_eq!(settings.indent_with, IndentWith::Spaces);
        assert_eq!(settings.tab_size, 4);
        assert!(!settings.trim_trailing_whitespace);
        assert_eq!(settings.margins, vec![]);
        std::fs::write(dir.path().join("settings.json"), r#"{"effort": null}"#)
            .unwrap();
        assert_eq!(
            Settings::load(dir.path()).unwrap().effort,
            EffortSetting::Agent
        );
        std::fs::write(
            dir.path().join("settings.json"),
            r#"{"effort": "high"}"#,
        )
        .unwrap();
        assert_eq!(
            Settings::load(dir.path()).unwrap().effort,
            EffortSetting::High
        );
    }

    #[test]
    fn margins_are_read_from_a_list_and_from_one_column() {
        let read = |json: &str| {
            serde_json::from_str::<Settings>(json).unwrap().margins
        };
        let solid = |column: u32| Margin {
            column,
            style: MarginStyle::Solid,
            colour: None,
        };

        assert_eq!(read(r#"{"marginColumn": 80}"#), vec![solid(80)]);
        assert_eq!(read(r#"{"marginColumn": 0}"#), vec![]);
        assert_eq!(
            read(
                r#"{"margins": [{"column": 80}, {"column": 100,
                    "style": "broken", "colour": "blue"}]}"#
            ),
            vec![
                solid(80),
                Margin {
                    column: 100,
                    style: MarginStyle::Broken,
                    colour: Some("blue".into()),
                }
            ]
        );
    }

    #[test]
    fn settings_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let mut settings = Settings {
            agent: Some("claude-code".into()),
            ..Settings::default()
        };
        settings
            .models
            .insert("claude-code".into(), "sonnet".into());
        settings.companion_ignore = vec!["/gen/".into()];
        settings.theme = Theme::Light;
        settings.margins = vec![Margin {
            column: 80,
            style: MarginStyle::Dotted,
            colour: Some("red".into()),
        }];
        settings.save(dir.path()).unwrap();
        assert_eq!(Settings::load(dir.path()).unwrap(), settings);
    }

    #[test]
    fn recents_are_most_recent_first_without_duplicates_or_missing_folders() {
        let config = tempfile::tempdir().unwrap();
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let (pa, pb) = (
            a.path().to_string_lossy().to_string(),
            b.path().to_string_lossy().to_string(),
        );
        remember_workspace(config.path(), &pa, "a").unwrap();
        remember_workspace(config.path(), &pb, "b").unwrap();
        remember_workspace(config.path(), &pa, "a").unwrap();
        let names: Vec<String> = recent_workspaces(config.path())
            .into_iter()
            .map(|r| r.name)
            .collect();
        assert_eq!(names, vec!["a", "b"]);
        drop(b);
        assert_eq!(recent_workspaces(config.path()).len(), 1);
    }
}
