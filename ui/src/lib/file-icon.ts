// Which icon a file has in the file tree, worked out from its name alone.
// FileIcon.svelte draws the icon.
//
// A file has one of two kinds of icon.
//   - A mark: one to three characters that name the language of the file,
//     such as `C++`, `h` or `py`.
//   - A shape: a small drawing for a kind of file that is not code of one
//     of those languages, such as a picture or a build file.
// A C or C++ header has the mark `h`, and a C++ source file has the mark
// `C++`, so the two files of one class are told apart at a glance.

// The shapes. Each is the name of an icon of Icon.svelte.
//   - `doc`: a file of text for people, such as Markdown.
//   - `config`: a file of settings, such as YAML.
//   - `image`: a picture.
//   - `build`: a file that says how the project is built.
//   - `code`: code of a language that has no mark.
//   - `file`: any other file.
export type FileShape = 'doc' | 'config' | 'image' | 'build' | 'code' | 'file';

export type FileIcon = { mark: string } | { shape: FileShape };

const mark = (text: string): FileIcon => ({ mark: text });
const shape = (name: FileShape): FileIcon => ({ shape: name });

// The icon for each extension, written in small letters and without the
// dot. The lists follow the table of extensions in
// crates/codjiva-core/src/lang.rs, and file-icon.test.ts fails when an
// extension of that table is missing here.
const BY_EXTENSION = new Map<string, FileIcon>();
const give = (icon: FileIcon, extensions: string) => {
  for (const extension of extensions.split(' '))
    BY_EXTENSION.set(extension, icon);
};
give(mark('C'), 'c');
give(mark('C++'), 'cc cpp cxx');
give(mark('h'), 'h hh hpp hxx');
give(mark('rs'), 'rs');
give(mark('go'), 'go');
give(mark('jv'), 'java');
give(mark('kt'), 'kt kts');
give(mark('C#'), 'cs');
give(mark('py'), 'py pyi');
give(mark('rb'), 'rb');
give(mark('sw'), 'swift');
give(mark('js'), 'js mjs cjs jsx');
give(mark('ts'), 'ts mts cts tsx');
give(mark('<>'), 'html htm xml svelte vue');
give(mark('#'), 'css scss less');
give(mark('{}'), 'json jsonc');
give(mark('sq'), 'sql');
give(mark('sh'), 'sh bash zsh fish');
give(
  shape('code'),
  'm mm scala fs vb php dart lua pl pm r jl ex exs erl hs ml clj zig nim ' +
    'ps1 bat cmd proto graphql gql tf rl asm s',
);
give(shape('config'), 'yaml yml toml ini cfg');
give(shape('doc'), 'md rst txt');
give(shape('build'), 'cmake gradle');
give(shape('image'), 'png jpg jpeg gif webp svg ico bmp');

// The icon for each file that is known by its whole name. A name of this
// list counts before the extension, so `CMakeLists.txt` is a build file and
// not a file of text.
const BY_NAME = new Map<string, FileIcon>([
  ['Makefile', shape('build')],
  ['makefile', shape('build')],
  ['GNUmakefile', shape('build')],
  ['CMakeLists.txt', shape('build')],
  ['Dockerfile', shape('build')],
  ['Jenkinsfile', shape('build')],
  ['BUILD', shape('build')],
  ['WORKSPACE', shape('build')],
  ['Gemfile', mark('rb')],
  ['Rakefile', mark('rb')],
]);

// The icon of the file called `name`. `name` is the name of the file
// without its folders. Capital and small letters of the extension count as
// the same. A file whose name says nothing has the shape `file`.
export function fileIconOf(name: string): FileIcon {
  const known = BY_NAME.get(name);
  if (known) return known;
  const dot = name.lastIndexOf('.');
  const extension = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  return BY_EXTENSION.get(extension) ?? shape('file');
}
