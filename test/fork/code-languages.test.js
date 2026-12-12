// Fork: the code view's language table (tools/code-languages.js) against the real Lezer parsers.
const test = require('node:test');
const assert = require('node:assert/strict');

// Parse a source with the code view's real language table and report, per token, the semantic role the highlight
// tags resolve to (a tag -> label highlighter, so tests assert tags, not colours).
async function roles(name, source, hints) {
  const { resolveLanguage } = await import('../../tools/code-languages.js');
  const { tags: t, tagHighlighter, highlightTree } = await import('@lezer/highlight');
  const highlighter = tagHighlighter([
    { tag: t.function(t.definition(t.variableName)), class: 'def-function' },
    { tag: t.function(t.definition(t.propertyName)), class: 'def-method' },
    { tag: t.function(t.variableName), class: 'function' },
    { tag: t.function(t.propertyName), class: 'call-prop' },
    { tag: t.macroName, class: 'macro' },
    { tag: t.definition(t.typeName), class: 'def-type' },
    { tag: t.typeName, class: 'type' },
    { tag: t.className, class: 'type' },
    { tag: t.namespace, class: 'namespace' },
    { tag: t.definition(t.propertyName), class: 'def-prop' },
    { tag: t.propertyName, class: 'property' },
    { tag: t.definition(t.variableName), class: 'def-var' },
    { tag: t.controlKeyword, class: 'control' },
    { tag: t.keyword, class: 'keyword' },
    { tag: t.string, class: 'string' },
    { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.constant(t.name), t.special(t.variableName)], class: 'constant' },
    { tag: t.tagName, class: 'tag' },
    { tag: t.operator, class: 'operator' },
    { tag: t.punctuation, class: 'punct' },
    { tag: t.meta, class: 'meta' },
    { tag: t.comment, class: 'comment' },
    { tag: t.variableName, class: 'variable' },
    { tag: t.attributeName, class: 'attr' },
    { tag: t.labelName, class: 'label' },
    { tag: t.heading, class: 'heading' },
    { tag: t.strikethrough, class: 'strike' },
  ]);
  const description = resolveLanguage(name, hints);
  const support = await description.load();
  const found = {};
  const list = [];
  highlightTree(support.language.parser.parse(source), highlighter, (from, to, cls) => { found[source.slice(from, to)] = cls; list.push([source.slice(from, to), cls]); });
  return { found, list };
}

test('Go: qualified calls read as calls and method declarations as definitions', async () => {
  const found = (await roles('main.go', 'package main\nfunc (s *S) Close() error { return fmt.Errorf("x") }\n')).found;
  assert.equal(found.Errorf, 'call-prop');
  assert.equal(found.Close, 'def-function');
});

test('TypeScript and JavaScript: class method names are function definitions', async () => {
  assert.equal((await roles('a.ts', 'class A { run() { return 1 } }\n')).found.run, 'def-method');
  assert.equal((await roles('a.js', 'class A { run() { return 1 } }\n')).found.run, 'def-method');
  assert.equal((await roles('a.tsx', 'class A { run() { return 1 } }\n')).found.run, 'def-method');
});

test('Markdown loads with GFM and highlights fenced code', async () => {
  const { found } = await roles('notes.md', '# Title\n\n~~gone~~\n\n```js\nconst a = "x";\n```\n');
  assert.equal(found[' Title'], 'heading');
  assert.ok(Object.values(found).includes('strike'), 'GFM strikethrough is parsed');
  assert.equal(found.const, 'keyword');
  assert.equal(found['"x"'], 'string');
});

test('Diff highlights without the legacy mode\'s unknown-tag console warning', async () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const { languages } = await import('../../tools/code-languages.js');
    const { LanguageDescription } = await import('@codemirror/language');
    const { highlightTree, tagHighlighter, tags: t } = await import('@lezer/highlight');
    const support = await LanguageDescription.matchFilename(languages, 'change.diff').load();
    const source = '--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old  \n+new\n';
    const seen = [];
    highlightTree(support.language.parser.parse(source), tagHighlighter([{ tag: t.inserted, class: 'ins' }, { tag: t.deleted, class: 'del' }]), (a, b, c) => seen.push(c));
    assert.ok(seen.includes('ins') && seen.includes('del'));
  } finally { console.warn = original; }
  assert.deepEqual(warnings, []);
});

// Round 1 visual fixes: each asserts the semantic role the real parser's node resolves to.
test('Python: decorators are macros and annotations are types, with punctuation still winning', async () => {
  const { found } = await roles('a.py', '@dataclass\nclass A:\n    @app.route("/x")\n    def f(self, x: int, y: list[str] = None) -> dict[str, int]:\n        return None\n');
  assert.equal(found.dataclass, 'macro');
  assert.equal(found.app, 'macro');
  assert.equal(found.route, 'macro');
  assert.match(found.int, /\btype\b/);   // plain variableName is unstyled in the real highlight style
  assert.equal(found.x, 'variable');
  assert.equal(found['('], 'punct');
  assert.match(found[','], /\bpunct\b/);   // punctuation is styled after types, so it wins inside an annotation
});

test('YAML: plain scalars read as strings, keys as properties', async () => {
  const { found } = await roles('a.yaml', 'name: demo\nitems:\n  - foo\n  - "bar"\n');
  assert.equal(found.name, 'def-prop');
  assert.equal(found.demo, 'string');
  assert.equal(found.foo, 'string');
});

test('YAML: booleans, null and numbers are found among plain scalars (not keys, not quoted)', async () => {
  const { scalarRanges } = await import('../../tools/code-yaml.js');
  const { languages } = await import('../../tools/code-languages.js');
  const { LanguageDescription } = await import('@codemirror/language');
  const src = 'on: true\nn: 42\nf: 1.5e3\nz: ~\nq: "true"\ns: hello\nNo: Off\nv: 1.2.3\n';
  const support = await LanguageDescription.matchFilename(languages, 'a.yaml').load();
  const tree = support.language.parser.parse(src);
  const hits = scalarRanges(tree, (a, b) => src.slice(a, b), 0, src.length).map(([a, b]) => src.slice(a, b));
  assert.deepEqual(hits, ['true', '42', '1.5e3', '~', 'Off']);
});

test('Go: default in a switch is a control keyword like case', async () => {
  const { found } = await roles('a.go', 'package m\nfunc f(x int) {\n switch x {\n case 1:\n default:\n }\n}\n');
  assert.equal(found.default, 'control');
  assert.equal(found.case, 'control');
});

test('Rust: scoped calls are function colour; use leaves read like the name elsewhere', async () => {
  const { list } = await roles('a.rs', 'use std::collections::HashMap;\nfn main(){ let m = HashMap::new(); let n: HashMap<i32, i32> = x; }\n');
  const of = (text, n) => list.filter(([s]) => s === text)[n][1];
  assert.equal(of('new', 0), 'function');
  assert.equal(of('HashMap', 0), 'namespace');   // the use leaf
  assert.equal(of('HashMap', 1), 'namespace');   // the scope of HashMap::new
});

test('TypeScript and TSX: generic calls are functions, new X is a class', async () => {
  for (const file of ['a.ts', 'a.tsx']) {
    const { list } = await roles(file, 'const [a] = useState<string>("");\nconst m = new Map<string, number>();\nconst f = new Foo(1);\n');
    const of = (text) => list.find(([s]) => s === text)[1];
    assert.equal(of('useState'), 'function', file);
    assert.equal(of('Map'), 'type', file);
    assert.equal(of('Foo'), 'type', file);
  }
});

test('CSS: function names are function colour', async () => {
  const { found } = await roles('a.css', 'a { width: calc(1px + var(--x)); background: url(a.png) }\n');
  assert.equal(found.calc, 'function');
  assert.equal(found.var, 'function');
  assert.equal(found.url, 'function');
});

test('SQL: common functions are function colour, keywords stay keywords', async () => {
  const { found } = await roles('q.sql', 'SELECT sum(a), coalesce(b, 0), row_number() OVER (ORDER BY c) FROM t WHERE x = now();\n');
  for (const fn of ['sum', 'coalesce', 'row_number', 'now']) assert.equal(found[fn], 'function', fn);
  assert.equal(found.SELECT, 'keyword');
  assert.equal(found.FROM, 'keyword');
});

test('Dockerfile: instructions, flags, stages, variables, keys, ports, strings and directives', async () => {
  const { list } = await roles('Dockerfile', '# syntax=docker/dockerfile:1\nFROM --platform=linux/amd64 node:22-alpine@sha256:abc AS build\nARG VERSION=1.0\nENV PORT=8080 NAME="x y"\nCOPY --from=build /app/dist ./dist\nRUN echo $HOME ${VERSION}\nEXPOSE 8080/tcp\nCMD ["node", "server.js"]\n');
  const of = (text, n = 0) => list.filter(([s]) => s === text)[n][1];
  assert.equal(of('# syntax=docker/dockerfile:1'), 'meta');
  assert.equal(of('FROM'), 'keyword');
  assert.equal(of('AS'), 'keyword');
  assert.equal(of('build', 0), 'def-var');
  assert.equal(of('build', 1), 'def-var');
  assert.equal(of('--platform'), 'attr');
  assert.equal(of('node:22-alpine@sha256:abc'), 'type');
  assert.equal(of('VERSION'), 'def-prop');
  assert.equal(of('PORT'), 'def-prop');
  assert.equal(of('8080'), 'constant');
  assert.equal(of('8080/tcp'), 'constant');
  assert.equal(of('"x y"'), 'string');
  assert.equal(of('$HOME'), 'def-var');   // inside a RUN body: shell variable colour, like the shell view
  assert.equal(of('${VERSION}'), 'def-var');
  assert.equal(of('"node"'), 'string');
  assert.equal(of('RUN'), 'keyword');
});

// Round 2.
test('Shell: the first word of every simple command is a function, definitions are bold function definitions', async () => {
  const { list } = await roles('deploy.sh', '#!/usr/bin/env bash\nbackup() {\n  tar -czf "out-$(date +%F).tgz" /data | tee log.txt\n  echo "done $HOME" && docker run --rm -e FOO=bar img\n}\nfunction other { ls; }\nX=1 make all\nif [ -f x ]; then cp a b; fi\ncat <<EOF2\ntar here\nEOF2\ncase $1 in\n  start) svc up ;;\nesac\n');
  const of = (text, n = 0) => list.filter(([s]) => s === text)[n][1];
  assert.equal(of('#!/usr/bin/env bash'), 'meta');
  assert.equal(of('backup'), 'def-function');
  assert.equal(of('other'), 'def-function');
  for (const cmd of ['tar', 'tee', 'echo', 'docker', 'date', 'ls', 'make', 'cp', 'cat', 'svc']) assert.equal(of(cmd), 'function', cmd);
  assert.equal(list.filter(([s]) => s === 'tar').length, 1, 'tar in a heredoc body is a string, not a command');
  assert.equal(of('-czf'), 'attr');
  assert.equal(of('--rm'), 'attr');
  assert.equal(of('FOO'), 'def-var');
  assert.equal(of('$HOME'), 'def-var');
  assert.equal(of('if'), 'control');
  assert.equal(of('then'), 'control');
  assert.equal(of('esac'), 'control');
  assert.ok(!list.some(([s]) => s === 'start'), 'a case pattern is plain');
  assert.ok(!list.some(([s]) => s === 'run' || s === 'img' || s === 'all'), 'arguments are plain');
});

test('Dockerfile: bare ARG names, CMD after HEALTHCHECK and short flags', async () => {
  const { list } = await roles('Dockerfile', 'FROM node:22 AS build\nARG VERSION=dev\nARG BARE\nENV NODE_ENV=production\nRUN wget -qO- http://x | tar -xz\nHEALTHCHECK --interval=30s CMD wget -f http://localhost\nCMD ["node"]\n');
  const of = (text, n = 0) => list.filter(([s]) => s === text)[n][1];
  assert.equal(of('VERSION'), 'def-prop');
  assert.equal(of('BARE'), 'def-prop');
  assert.equal(of('NODE_ENV'), 'def-prop');
  assert.equal(of('CMD', 0), 'keyword');
  assert.equal(of('CMD', 1), 'keyword');
  assert.equal(of('-qO-'), 'attr');
  assert.equal(of('-f'), 'attr');
  assert.equal(of('--interval'), 'attr');
});

test('SQL: window and frame words are keywords', async () => {
  const { list } = await roles('q.sql', 'SELECT rank() OVER (PARTITION BY a ORDER BY b ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) FROM t WINDOW w AS (x);\n');
  for (const kw of ['OVER', 'PARTITION', 'WINDOW', 'ROWS', 'BETWEEN', 'UNBOUNDED', 'PRECEDING', 'CURRENT', 'ROW']) assert.equal(list.find(([s]) => s === kw)[1], 'keyword', kw);
  const pg = await roles('q.sql', 'select 1');
  assert.equal(pg.list[0][1], 'keyword');
});

test('Rust: struct, enum, trait and type alias names are bold type definitions', async () => {
  const { list } = await roles('a.rs', 'struct Limiter { n: u32 }\nenum Mode { A }\ntrait Run { fn go(&self); }\ntype Id = u8;\nimpl Limiter {}\n');
  for (const name of ['Limiter', 'Mode', 'Run', 'Id']) assert.equal(list.find(([s]) => s === name)[1], 'def-type', name);   // the declaration, not a later use
  const defs = (await roles('a.rs', 'struct Limiter { n: u32 }\nenum Mode { A }\ntrait Run {}\n')).list.filter(([, c]) => c === 'def-type').map(([s]) => s);
  assert.deepEqual(defs, ['Limiter', 'Mode', 'Run']);
});

test('CSS: custom properties are property colour, in declarations and inside var()', async () => {
  const { list } = await roles('a.css', ':root { --accent: red; color: var(--accent); }\n');
  assert.deepEqual(list.filter(([s]) => s === '--accent').map(([, c]) => c), ['property', 'property']);
});

test('Go: the pointer star is an operator', async () => {
  const { list } = await roles('a.go', 'package m\nfunc (s *S) F(p *T) *U { return nil }\n');
  assert.ok(list.filter(([s]) => s === '*').length >= 3 && list.filter(([s]) => s === '*').every(([, c]) => c === 'operator'));
});

// Round 3.
test('Dockerfile: a trailing bare flag does not swallow the next line', async () => {
  const { list } = await roles('Dockerfile', 'RUN npm cache clean --force\nARG VERSION=dev\n');
  assert.equal(list.find(([s]) => s === 'VERSION')[1], 'def-prop');
});

test('Dockerfile: shell-form RUN bodies colour their commands, exec form stays as it is', async () => {
  const { list } = await roles('Dockerfile', 'RUN npm ci && wget -qO- x || exit 1\nRUN --mount=type=cache,target=/c apt-get update \\\n  && apt-get install -y git\nCMD ["node", "x.js"]\n');
  const fn = list.filter(([, c]) => c === 'function').map(([s]) => s);
  assert.deepEqual(fn, ['npm', 'wget', 'exit', 'apt-get', 'apt-get']);
  assert.ok(!list.some(([s]) => s === 'node'), 'the exec-form array is not tokenized as a command');
  assert.equal(list.find(([s]) => s === '"node"')[1], 'string');
});

// Tokenizer fixes: shell (tools/code-shell.js) and Dockerfile (tools/code-dockerfile.js) inputs that used to miscolour.
const commandsOf = (list) => list.filter(([, c]) => c === 'function').map(([s]) => s.trim());
const classOf = (list, text, n = 0) => list.filter(([s]) => s === text)[n]?.[1];

test('Shell: a VAR= assignment never leaks to the next word, whatever its value looks like', async () => {
  const run = async (source) => commandsOf((await roles('a.sh', source)).list);
  assert.deepEqual(await run('NAME="world"\necho hi\n'), ['echo']);
  assert.deepEqual(await run('EMPTY=\necho hi\n'), ['echo']);
  assert.deepEqual(await run('EMPTY= echo hi\n'), ['echo']);
  assert.deepEqual(await run('X=$(date)\nls\n'), ['date', 'ls']);
  assert.deepEqual(await run('X=$(date) make all\n'), ['date', 'make']);
  assert.deepEqual(await run('X="$(date) now" make all\n'), ['date', 'make']);
  assert.deepEqual(await run('FOO="bar" make all\n'), ['make']);
  assert.deepEqual(await run("FOO='a b' BAR=$HOME make all\n"), ['make']);
  assert.deepEqual(await run('X=`date`\nls\n'), ['date', 'ls']);
  assert.deepEqual(await run('A=1; echo hi\n'), ['echo']);
  assert.deepEqual(await run('echo `date` after\n'), ['echo', 'date']);
});

test('Shell: # starts a comment only at the start of a word', async () => {
  const run = async (source) => (await roles('a.sh', source)).list;
  let list = await run('curl http://x/page#frag -o out\nls\n');
  assert.deepEqual(commandsOf(list), ['curl', 'ls']);
  assert.ok(!list.some(([, c]) => c === 'comment'));
  assert.equal(classOf(list, '-o'), 'attr');
  list = await run('echo a#b c\nls\n');
  assert.deepEqual(commandsOf(list), ['echo', 'ls']);
  assert.ok(!list.some(([, c]) => c === 'comment'));
  list = await run('echo $((16#ff)) ok\nls\n');
  assert.deepEqual(commandsOf(list), ['echo', 'ls']);
  assert.ok(!list.some(([, c]) => c === 'comment'));
  list = await run('echo a # real\nls # also\n# whole\n');
  assert.deepEqual(list.filter(([, c]) => c === 'comment').map(([s]) => s), ['# real', '# also', '# whole']);
  list = await run('ls;# after a separator\n');
  assert.equal(classOf(list, '# after a separator'), 'comment');
});

test('Shell: array literals hold words, not commands', async () => {
  const run = async (source) => commandsOf((await roles('a.sh', source)).list);
  assert.deepEqual(await run('arr=(one two three)\nls\n'), ['ls']);
  assert.deepEqual(await run('arr=(\n  one\n  two # note\n  "three four"\n)\nls\n'), ['ls']);
  assert.deepEqual(await run('arr=(a b) make\n'), ['make']);
  assert.deepEqual(await run('(cd x && make)\nls\n'), ['cd', 'make', 'ls']);
});

test('Shell: &> redirects and brace expansion do not make false commands', async () => {
  const run = async (source) => commandsOf((await roles('a.sh', source)).list);
  assert.deepEqual(await run('cmd &> /dev/null\nls\n'), ['cmd', 'ls']);
  assert.deepEqual(await run('cmd &>> log.txt\nls\n'), ['cmd', 'ls']);
  assert.deepEqual(await run('cmd & other\n'), ['cmd', 'other']);
  assert.deepEqual(await run('cp foo.{js,ts} dst\nls\n'), ['cp', 'ls']);
  assert.deepEqual(await run('mkdir -p out/{a,b}/x\nls\n'), ['mkdir', 'ls']);
  assert.deepEqual(await run('{ echo a; }\nf() { ls; }\ng(){ pwd; }\n'), ['echo', 'ls', 'pwd']);
});

test('Shell: << inside arithmetic is a shift, not a heredoc', async () => {
  const run = async (source) => (await roles('a.sh', source)).list;
  let list = await run('echo $((1 << n))\nls\nn\nwhoami\n');
  assert.deepEqual(commandsOf(list), ['echo', 'ls', 'n', 'whoami']);   // `n` is a command here: no heredoc swallowed it
  list = await run('x=$(( (1 << 2) + 3 ))\nls\n');
  assert.deepEqual(commandsOf(list), ['ls']);
  list = await run('(( x << 2 ))\nls\n');
  assert.deepEqual(commandsOf(list), ['ls']);
  list = await run('echo "$((1 << n))"\nls\n');
  assert.deepEqual(commandsOf(list), ['echo', 'ls']);
  list = await run('cat <<EOT\nbody\nEOT\nls\n');   // a real heredoc still works
  assert.deepEqual(commandsOf(list), ['cat', 'ls']);
});

test('Dockerfile: the image after --platform=$VAR is an image', async () => {
  const { list } = await roles('Dockerfile', 'FROM --platform=$BUILDPLATFORM golang:1.22 AS build\nFROM --platform=${TARGETPLATFORM} alpine:3\n');
  assert.equal(classOf(list, 'golang:1.22'), 'type');
  assert.equal(classOf(list, 'alpine:3'), 'type');
  assert.equal(classOf(list, 'build'), 'def-var');
});

test('Dockerfile: a comment line inside a continued RUN does not end it', async () => {
  const { list } = await roles('Dockerfile', 'RUN a && \\\n# note\n  b && \\\n  c\nEXPOSE 80\n');
  assert.deepEqual(commandsOf(list), ['a', 'b', 'c']);
  assert.equal(classOf(list, '# note'), 'comment');
  assert.equal(classOf(list, 'EXPOSE'), 'keyword');
  assert.equal(classOf(list, '80'), 'constant');
});

test('Dockerfile: BuildKit RUN <<EOF bodies are shell and end at the tag', async () => {
  const { list } = await roles('Dockerfile', 'RUN <<EOF\nFROM not-an-instruction\n# not a comment\nEOF\nRUN <<-"END" cat > /x\n\tbody\n\tEND\nCMD ["node"]\n');
  assert.equal(classOf(list, 'FROM'), undefined, 'a heredoc line is text, not an instruction');
  assert.equal(classOf(list, 'FROM not-an-instruction'), 'string');
  assert.equal(classOf(list, '# not a comment'), 'string');
  assert.equal(classOf(list, 'CMD'), 'keyword');
  assert.equal(classOf(list, '"node"'), 'string');
  assert.deepEqual(commandsOf(list), ['cat']);
  const two = await roles('Dockerfile', 'RUN <<EOF\nset -e\nEOF\nENV A=1\n');
  assert.equal(classOf(two.list, 'ENV'), 'keyword');
  assert.equal(classOf(two.list, 'A'), 'def-prop');
});

test('Dockerfile: ONBUILD hands its instruction on', async () => {
  const { list } = await roles('Dockerfile', 'ONBUILD RUN make all && ls\nONBUILD COPY --chown=1:1 . /app\nONBUILD ENV A=1\n');
  assert.equal(classOf(list, 'ONBUILD', 0), 'keyword');
  assert.equal(classOf(list, 'RUN'), 'keyword');
  assert.deepEqual(commandsOf(list), ['make', 'ls']);
  assert.equal(classOf(list, 'COPY'), 'keyword');
  assert.equal(classOf(list, '--chown'), 'attr');
  assert.equal(classOf(list, 'A'), 'def-prop');
});

test('Shell: multi-part assignment values, += arrays and escapes keep the command position', async () => {
  const run = async (source) => commandsOf((await roles('a.sh', source)).list);
  assert.deepEqual(await run('PATH=$PATH:/usr/local/bin make all\n'), ['make']);
  assert.deepEqual(await run('OUT=$DIR/file.txt\nls\n'), ['ls']);
  assert.deepEqual(await run('x=a#b; ls\n'), ['ls']);
  assert.deepEqual(await run('A=1\\ 2 make\n'), ['make']);
  assert.deepEqual(await run('args+=(--foo x)\nls\n'), ['ls']);
  assert.deepEqual(await run('N=5 M=$N make\n'), ['make']);
});

test('Dockerfile: indented instructions and a backslash straight after RUN flags', async () => {
  let { list } = await roles('Dockerfile', 'FROM x\n  RUN make && ls\n\tENV A=1\n');
  assert.deepEqual(commandsOf(list), ['make', 'ls']);
  assert.equal(classOf(list, 'A'), 'def-prop');
  ({ list } = await roles('Dockerfile', 'RUN --mount=type=cache,target=/c \\\n    apt-get update && ls\nEXPOSE 80\n'));
  assert.deepEqual(commandsOf(list), ['apt-get', 'ls']);
  assert.equal(classOf(list, 'EXPOSE'), 'keyword');
});

test('Shell: unclosed parentheses and long (( lines stay fast and bounded', async () => {
  const time = async (source) => { const t0 = Date.now(); await roles('a.sh', source); return Date.now() - t0; };
  assert.ok(await time('echo $(\n'.repeat(10000)) < 5000, 'unclosed $( on 10k lines');
  assert.ok(await time('(\n'.repeat(10000)) < 5000, 'unclosed ( on 10k lines');
  assert.ok(await time('((x;'.repeat(100000) + '\n') < 5000, 'a 400 KB line of (( without ))');
  const { list } = await roles('a.sh', 'echo $(\n'.repeat(200) + 'ls\n');
  assert.ok(list.length > 0);
});

test('Shell: the nesting state is capped however many parentheses stay open', async () => {
  const { StringStream } = await import('@codemirror/language');
  const { shellMode } = await import('../../tools/code-shell.js');
  const state = shellMode.startState();
  for (const line of ['echo $(', '(', 'a=(', '$((', '`'].flatMap((l) => Array(2000).fill(l))) {
    const stream = new StringStream(line, 2, 2);
    while (!stream.eol()) { shellMode.token(stream, state); stream.start = stream.pos; }
  }
  assert.ok(state.stack.length <= 64 && state.saved.length <= 64, 'stack ' + state.stack.length);
});

test('Shell: heredoc tags with dashes, and backslash quoting end at the tag', async () => {
  const run = async (source) => (await roles('a.sh', source)).list;
  // `END-OF` used to close on `END`, so the rest of the file became one string.
  let list = await run('cat <<END-OF\nbody tar\nEND-OF\nls\n');
  assert.deepEqual(commandsOf(list), ['cat', 'ls']);
  list = await run('cat <<\\EOF\nbody tar\nEOF\nls\n');
  assert.deepEqual(commandsOf(list), ['cat', 'ls']);
  list = await run('cat <<-v1.2\n\tbody tar\n\tv1.2\nls\n');
  assert.deepEqual(commandsOf(list), ['cat', 'ls']);
});

test('Shell: process substitution runs a command and an indexed assignment is not a command', async () => {
  const run = async (source) => (await roles('a.sh', source)).list;
  let list = await run('diff <(sort a) <(sort b)\n');
  assert.deepEqual(commandsOf(list), ['diff', 'sort', 'sort']);
  list = await run('tee >(gzip) < in\n');
  assert.deepEqual(commandsOf(list), ['tee', 'gzip']);
  list = await run('arr[0]=x\narr[i]+=y\nls\n');
  assert.deepEqual(commandsOf(list), ['ls']);
});

// ── Terraform / OpenTofu, Ansible and unit files ──
async function matchName(name, hints) {
  const { resolveLanguage } = await import('../../tools/code-languages.js');
  const description = resolveLanguage(name, hints);
  return description ? description.name : null;
}

test('Language table: Terraform, Ansible and unit-file names map to their languages', async () => {
  for (const name of ['main.tf', 'terraform.tfvars', 'prod.auto.tfvars', 'x.hcl', '.terraform.lock.hcl', 'x.tofu']) assert.equal(await matchName(name), 'Terraform', name);
  for (const name of ['terraform.tfstate', 'terraform.tfstate.backup', 'x.tf.json']) assert.equal(await matchName(name), 'JSON', name);
  for (const name of ['ansible.cfg', 'setup.cfg', 'unit.service', 'x.timer', 'x.socket', 'x.mount', 'x.target', 'x.path', 'x.nmconnection', 'x.link', 'x.network', 'x.netdev', 'epel.repo', 'app.ini']) assert.equal(await matchName(name), 'Properties files', name);
  assert.equal(await matchName('site.yml'), 'YAML');
  assert.equal(await matchName('mystery.zzz'), null);
  assert.equal(await matchName('Makefile.txt'), null);
});

test('Language table: .j2 is Jinja over the language of the inner name, not over HTML', async () => {
  assert.equal(await matchName('site.yml.j2'), 'Jinja (YAML)');
  assert.equal(await matchName('unit.service.j2'), 'Jinja (Properties files)');
  assert.equal(await matchName('main.tf.jinja'), 'Jinja (Terraform)');
  assert.equal(await matchName('index.html.j2'), 'Jinja (HTML)');
  assert.equal(await matchName('thing.zzz.jinja2'), 'Jinja');
  assert.equal(await matchName('motd.j2'), 'Jinja');
  assert.equal(await matchName('.j2'), 'Jinja');   // a bare ".j2" has no inner name: plain Jinja
  assert.equal(await matchName('hosts.j2', { path: 'roles/x/templates/hosts.j2', text: '---\na: 1\n' }), 'Jinja (YAML)');
});

test('Language table: extensionless Ansible variable files and --- files are YAML; a vault is none', async () => {
  assert.equal(await matchName('all', { path: 'inventory/group_vars/all' }), 'YAML');
  assert.equal(await matchName('web1', { path: '/srv/ansible/host_vars/web1' }), 'YAML');
  assert.equal(await matchName('all', { path: 'group_vars\\all' }), 'YAML');
  assert.equal(await matchName('inventory', { path: 'inventory', text: '---\nall:\n' }), 'YAML');
  assert.equal(await matchName('inventory', { path: 'inventory', text: '--- \r\nall:\n' }), 'YAML');
  assert.equal(await matchName('inventory', { path: 'inventory', text: '----\nx' }), null);
  assert.equal(await matchName('notes', { path: 'docs/notes', text: 'plain words\n' }), null);
  assert.equal(await matchName('all', { path: 'other/all', text: 'x\n' }), null);
  assert.equal(await matchName('vault.yml', { path: 'group_vars/all/vault.yml', text: '$ANSIBLE_VAULT;1.1;AES256\n6162\n' }), null);
  assert.equal(await matchName('all', { path: 'group_vars/all', text: '$ANSIBLE_VAULT;1.1;AES256\n6162\n' }), null);
  assert.equal(await matchName('vault.yml.j2', { text: '$ANSIBLE_VAULT;1.1;AES256\n' }), null);
});

const TF_SAMPLE = [
  '# comment',
  'resource "aws_instance" "web" {',
  '  ami   = var.ami',
  '  count = length(var.list) > 0 ? 1 : 0',
  '  tags = {',
  '    Name = "web-${local.env}-$${x}"',
  '  }',
  '  dynamic "ingress" {',
  '    for_each = [for s in var.ports : s if s > 1]',
  '  }',
  '}',
  'variable foo { type = list(string) }',
  'locals { on = true, off = null }',
  '',
].join('\n');

test('Terraform: block types, keys, labels, functions, namespaces, types and literals', async () => {
  const { found, list } = await roles('main.tf', TF_SAMPLE);
  assert.equal(found['# comment'], 'comment');
  assert.equal(found.resource, 'keyword');
  assert.equal(found.dynamic, 'keyword');
  assert.equal(found.variable, 'keyword');
  assert.equal(found['"aws_instance"'], 'string');
  assert.equal(found.foo, 'def-var');           // a bare block label
  assert.equal(found.ami, 'def-prop');
  assert.equal(found.tags, 'def-prop');
  assert.equal(found.Name, 'def-prop');
  assert.equal(found.for_each, 'def-prop');
  assert.equal(found.length, 'function');
  assert.equal(found.var, 'namespace');
  assert.equal(found.local, 'namespace');
  assert.equal(found.for, 'control');
  assert.equal(found.in, 'control');
  assert.equal(found.if, 'control');
  assert.equal(found.list, 'type');
  assert.equal(found.string, 'type');
  assert.equal(found['0'], 'constant');
  assert.equal(found.true, 'constant');
  assert.equal(found.null, 'constant');
  assert.equal(found['='], 'operator');
  assert.equal(found['>'], 'operator');
  // attribute access after a dot is plain: var.ami, var.list
  assert.ok(!list.some(([text, cls]) => (text === 'ami' && cls !== 'def-prop') || text === 'ports'), 'attributes after a dot stay plain');
});

test('Terraform: interpolation nests inside strings, $${ is an escape, directives are control words', async () => {
  const { list } = await roles('main.tf', 'a = "x-${upper(var.n["k${y}"])}-$${z}-%{ if v }1%{ else }2%{ endif }"\n');
  const at = (text, nth = 0) => list.filter(([t]) => t === text)[nth][1];
  assert.equal(at('upper'), 'function');
  assert.equal(at('var'), 'namespace');
  assert.equal(at('"k'), 'string');   // a string inside an expression inside a string
  assert.equal(at('if'), 'control');
  assert.equal(at('else'), 'control');
  assert.equal(at('endif'), 'control');
  assert.ok(list.some(([t, c]) => /\$\$\{z\}/.test(t) && c === 'string'), 'the escape stays inside the string');
  assert.ok(!list.some(([t]) => t === 'z'), 'nothing inside $${ } is an expression');
});

test('Terraform: heredocs run to their tag, hold interpolation, and `<<-` allows an indented tag', async () => {
  const src = 'a = <<EOT\n  text ${var.x} and "quote\n  not = "key"\nEOT\nb = 1\nc = <<-IND\n    body\n    IND\nd = 2\n';
  const { list } = await roles('main.tf', src);
  const cls = (text) => (list.find(([t]) => t === text) || [])[1];
  assert.equal(cls('<<EOT'), 'meta');
  assert.equal(cls('EOT'), 'meta');
  assert.equal(cls('var'), 'namespace');
  assert.ok(!list.some(([t, c]) => /not/.test(t) && c === 'def-prop'), 'no key inside a heredoc body');
  assert.equal(cls('b'), 'def-prop');
  assert.equal(cls('<<-IND'), 'meta');
  assert.equal(cls('d'), 'def-prop');
  assert.equal(list.filter(([t]) => t === '2').length, 1);
});

test('Terraform: block comments span lines; # and // end at the line', async () => {
  const { list } = await roles('main.tf', 'a = 1 /* one\ntwo = 3\nthree */ b = 2 // tail\nc = 3 # tail\n');
  const comments = list.filter(([, c]) => c === 'comment').map(([t]) => t);
  assert.deepEqual(comments, ['/* one', 'two = 3', 'three */', '// tail', '# tail']);
  assert.equal(list.find(([t]) => t === 'b')[1], 'def-prop');
});

test('Terraform: an unterminated string ends with its line and the next line is code again', async () => {
  const { list } = await roles('main.tf', 'a = "never closed ${var.x\nb = 2\nresource "t" "n" {\n  c = 1\n}\n');
  const cls = (text) => (list.find(([t]) => t === text) || [])[1];
  assert.equal(cls('b'), 'def-prop');
  assert.equal(cls('resource'), 'keyword');
  assert.equal(cls('c'), 'def-prop');
});

test('Terraform: nesting is capped however many openers stay unclosed', async () => {
  const { hclMode } = await import('../../tools/code-hcl.js');
  const state = hclMode.startState();
  const { StringStream } = await import('@codemirror/language');
  for (const opener of ['{"', '(', '[', '"${', '<<EOT\n${']) {
    for (let i = 0; i < 400; i++) {
      const line = opener.repeat(8);
      const stream = new StringStream(line, 2, 2);
      while (!stream.eol()) { stream.start = stream.pos; hclMode.token(stream, state); }
      assert.ok(state.stack.length <= 64, 'stack stays within the cap');
    }
  }
  const copy = hclMode.copyState(state);
  assert.notEqual(copy.stack, state.stack);
});

test('Terraform: a long unterminated heredoc and a long line stay fast and bounded', async () => {
  const body = ('x = <<EOT\n' + 'line ${a} %{ if b }\n'.repeat(5000));
  const started = Date.now();
  const { list } = await roles('main.tf', body + 'a'.repeat(100000) + '\n');
  assert.ok(list.length > 0);
  assert.ok(Date.now() - started < 5000, 'tokenizes in a bounded time');
});

test('Jinja over YAML: keys and Jinja tags colour together', async () => {
  const { found, list } = await roles('site.yml.j2', '---\nname: {{ item.name }}\n{% for a in b %}\nx: 1\n{% endfor %}\n');
  assert.equal(list.find(([t]) => t === 'name')[1], 'def-prop');
  assert.equal(found.x, 'def-prop');
  assert.equal(found.for, 'control');
  assert.equal(found.endfor, 'control');
});

test('Jinja over a unit file: sections and keys colour; Jinja tags colour; there are no HTML tags', async () => {
  const { found, list } = await roles('unit.service.j2', '[Service]\nExecStart={{ bin }} -x\n{% if a %}\nRestart=always\n{% endif %}\n');
  assert.equal(found.ExecStart, 'def-var');
  assert.equal(found.if, 'control');
  assert.ok(!list.some(([, c]) => c === 'tag'), 'no HTML tag colours');
});

test('Jinja over an unknown type: only the Jinja syntax is coloured, never HTML', async () => {
  const { list } = await roles('thing.zzz.j2', '<div class="a">{{ x }}</div> & {% if y %}z{% endif %}\n');
  assert.ok(!list.some(([, c]) => c === 'tag' || c === 'attr'), 'the template text is not parsed as HTML');
  assert.ok(list.some(([t, c]) => t === 'if' && c === 'control'));
});

test('ansible.cfg is INI (Properties), not TTCN-CFG', async () => {
  const { list } = await roles('ansible.cfg', '[defaults]\ninventory = hosts\n# note\n');
  assert.deepEqual(list.filter(([, c]) => c === 'comment').map(([t]) => t), ['# note']);
  assert.ok(list.some(([t, c]) => /inventory/.test(t) && c === 'def-var'));
});

test('group_vars/all and a leading --- are YAML', async () => {
  const a = await roles('all', 'ntp_server: pool.ntp.org\nlist:\n  - a\n', { path: 'inventory/group_vars/all' });
  assert.equal(a.found.ntp_server, 'def-prop');
  const b = await roles('inventory', 'ntp: 1\n', { path: 'inventory', text: '---\nntp: 1\n' });
  assert.equal(b.found.ntp, 'def-prop');
});

test('usesYaml: YAML and Jinja over YAML get the scalar colouring; nothing else does', async () => {
  const { usesYaml, resolveLanguage } = await import('../../tools/code-languages.js');
  assert.equal(usesYaml(resolveLanguage('a.yaml')), true);
  assert.equal(usesYaml(resolveLanguage('site.yml.j2')), true);
  for (const name of ['main.tf', 'unit.service.j2', 'motd.j2', 'a.json']) assert.equal(usesYaml(resolveLanguage(name)), false, name);
  assert.equal(usesYaml(null), false);
  assert.equal(usesYaml(undefined), false);
});

test('TTCN-CFG keeps its name and alias but gives up .cfg', async () => {
  const { languages, resolveLanguage } = await import('../../tools/code-languages.js');
  const ttcn = languages.find((language) => language.name === 'TTCN_CFG');
  assert.ok(ttcn, 'still listed');
  assert.deepEqual(ttcn.extensions, []);
  assert.ok(ttcn.alias.includes('ttcn_cfg'));
  assert.equal(resolveLanguage('x.cfg').name, 'Properties files');
});

test('Jinja over YAML: booleans, null and numbers in the template text are found too (the YAML tree is an overlay)', async () => {
  const { scalarRanges } = await import('../../tools/code-yaml.js');
  const { resolveLanguage } = await import('../../tools/code-languages.js');
  const src = '---\nname: {{ item.name }}\non: true\n{% for a in b %}\nport: 8080\nq: "1"\n{% endfor %}\nz: ~\n';
  const tree = (await resolveLanguage('site.yml.j2').load()).language.parser.parse(src);
  const ranges = scalarRanges(tree, (a, b) => src.slice(a, b), 0, src.length);
  assert.deepEqual(ranges.map(([a, b]) => src.slice(a, b)), ['true', '8080', '~']);
  assert.ok(ranges.every(([a], i) => i === 0 || ranges[i - 1][0] < a), 'in document order');
  const part = scalarRanges(tree, (a, b) => src.slice(a, b), src.indexOf('port'), src.length);
  assert.deepEqual(part.map(([a, b]) => src.slice(a, b)), ['8080', '~'], 'limited to the range asked for');
});

test('Jinja over YAML: an overlay that starts after a leading tag is offset correctly and not searched outside the window', async () => {
  const { scalarRanges } = await import('../../tools/code-yaml.js');
  const { resolveLanguage } = await import('../../tools/code-languages.js');
  const { NodeProp } = await import('@lezer/common');
  const parse = async (src) => (await resolveLanguage('site.yml.j2').load()).language.parser.parse(src);
  const overlayStart = (tree) => { let at = null; tree.iterate({ enter(n) { const m = n.tree && n.tree.prop(NodeProp.mounted); if (m && m.overlay && at === null) at = n.from + m.overlay[0].from; } }); return at; };

  const src = '{# header #}\na: true\n';
  const tree = await parse(src);
  assert.ok(overlayStart(tree) > 0, '(set-up) the YAML overlay starts after the comment');
  const all = scalarRanges(tree, (a, b) => src.slice(a, b), 0, src.length);
  assert.deepEqual(all, [[src.indexOf('true'), src.indexOf('true') + 4]], 'document positions, offset by where the overlay starts');
  assert.deepEqual(scalarRanges(tree, (a, b) => src.slice(a, b), 0, 10), []);

  // A constant at the very start of the overlay, with the window ending before the overlay begins.
  const edge = '{# header #}true\n';
  const edgeTree = await parse(edge);
  assert.equal(overlayStart(edgeTree), edge.indexOf('true'), '(set-up) the overlay starts at the constant');
  assert.deepEqual(scalarRanges(edgeTree, (a, b) => edge.slice(a, b), 0, edge.length), [[12, 16]]);
  assert.deepEqual(scalarRanges(edgeTree, (a, b) => edge.slice(a, b), 0, 10), [], 'an overlay after the window is not walked');
});

test('Terraform: object keys take `:` or `=`, a block body only `=`; `==` is not an assignment', async () => {
  const { list } = await roles('main.tf', 'm = {\n  a: 1\n  b = 2\n  c == 3\n}\nresource "t" "n" {\n  k: 1\n  j = 2\n}\n');
  const cls = (text) => (list.find(([t]) => t === text) || [])[1];
  assert.equal(cls('a'), 'def-prop');
  assert.equal(cls('b'), 'def-prop');
  assert.notEqual(cls('c'), 'def-prop');
  assert.equal(cls('k'), 'keyword', 'a colon in a block body is no key: the word starts a statement');
  assert.equal(cls('j'), 'def-prop');
});

test('Terraform: directive words are control words only inside %{ }', async () => {
  const { list } = await roles('main.tf', 'a = "%{ for x in y }${x}%{ endfor }"\nb = "${ endfor }"\nc = endif\nd = else\n');
  assert.deepEqual(list.filter(([t]) => ['endfor', 'endif', 'else'].includes(t)).map(([t, c]) => `${t}:${c}`), ['endfor:control']);
});

test('Terraform: ... && || != are operators, a lone dot is punctuation', async () => {
  const { found } = await roles('main.tf', 'v = f(xs...) && a || b != c\nw = var.x\n');
  for (const op of ['...', '&&', '||', '!=']) assert.equal(found[op], 'operator', op);
  assert.equal(found['.'], 'punct');
});

test('Terraform: a namespace word is a namespace only before .name', async () => {
  const { list } = await roles('main.tf', 'a = var.x\nb = var\nc = local.0\nd = foo.bar\ne = self.id\n');
  assert.deepEqual(list.filter(([, c]) => c === 'namespace').map(([t]) => t), ['var', 'self']);
});

test('Terraform: openers beyond the depth cap are counted, so their closers balance and the next line is code', async () => {
  const { hclMode } = await import('../../tools/code-hcl.js');
  const { StringStream } = await import('@codemirror/language');
  const run = (state, line) => {
    const stream = new StringStream(line, 2, 2), out = [];
    while (!stream.eol()) { stream.start = stream.pos; const style = hclMode.token(stream, state); out.push([stream.current(), style]); }
    return out;
  };
  for (const [open, close] of [['(', ')'], ['{', '}'], ['[', ']']]) {
    const state = hclMode.startState();
    run(state, 'x = ' + open.repeat(70));
    assert.deepEqual([state.stack.length, state.over], [64, 6], `${open}: 64 frames kept, 6 counted`);
    run(state, close.repeat(70));
    assert.deepEqual([state.stack.length, state.over], [0, 0], `${close}: all closed`);
    assert.deepEqual(run(state, 'b = 1')[0], ['b', 'key'], 'back at the top level');
    assert.deepEqual(run(state, 'resource "t" "n" {')[0], ['resource', 'keyword']);
  }
});
