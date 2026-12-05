// Fork: the code view's language table (tools/code-languages.js) against the real Lezer parsers.
const test = require('node:test');
const assert = require('node:assert/strict');

// Parse a source with the code view's real language table and report, per token, the semantic role the highlight
// tags resolve to (a tag -> label highlighter, so tests assert tags, not colours).
async function roles(name, source) {
  const { languages } = await import('../../tools/code-languages.js');
  const { LanguageDescription } = await import('@codemirror/language');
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
  const description = LanguageDescription.matchFilename(languages, name);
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
