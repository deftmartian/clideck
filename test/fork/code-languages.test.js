// Fork: the code view's language table (tools/code-languages.js) against the real Lezer parsers.
const test = require('node:test');
const assert = require('node:assert/strict');

async function classes(name, source) {
  const { languages } = await import('../../tools/code-languages.js');
  const { LanguageDescription } = await import('@codemirror/language');
  const { tags: t, tagHighlighter, highlightTree } = await import('@lezer/highlight');
  const description = LanguageDescription.matchFilename(languages, name);
  const support = await description.load();
  const highlighter = tagHighlighter([
    { tag: t.function(t.propertyName), class: 'call-prop' },
    { tag: t.function(t.definition(t.variableName)), class: 'def-fn' },
    { tag: t.function(t.definition(t.propertyName)), class: 'def-method' },
    { tag: t.propertyName, class: 'prop' },
    { tag: t.definition(t.propertyName), class: 'def-prop' },
    { tag: t.heading, class: 'heading' },
    { tag: t.strikethrough, class: 'strike' },
    { tag: t.keyword, class: 'keyword' },
    { tag: t.string, class: 'string' },
  ]);
  const found = {};
  highlightTree(support.language.parser.parse(source), highlighter, (from, to, cls) => { found[source.slice(from, to)] = cls; });
  return found;
}

test('Go: qualified calls read as calls and method declarations as definitions', async () => {
  const found = await classes('main.go', 'package main\nfunc (s *S) Close() error { return fmt.Errorf("x") }\n');
  assert.equal(found.Errorf, 'call-prop');
  assert.equal(found.Close, 'def-fn');
});

test('TypeScript and JavaScript: class method names are function definitions', async () => {
  assert.equal((await classes('a.ts', 'class A { run() { return 1 } }\n')).run, 'def-method');
  assert.equal((await classes('a.js', 'class A { run() { return 1 } }\n')).run, 'def-method');
  assert.equal((await classes('a.tsx', 'class A { run() { return 1 } }\n')).run, 'def-method');
});

test('Markdown loads with GFM and highlights fenced code', async () => {
  const found = await classes('notes.md', '# Title\n\n~~gone~~\n\n```js\nconst a = "x";\n```\n');
  assert.equal(found['# Title'] || found.Title, 'heading');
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

// Round 1 visual fixes: each asserts the semantic role the real parser's node resolves to (test/fork/code-roles.js).
const { roles } = require('./code-roles.js');

test('Python: decorators are macros and annotations are types, with punctuation still winning', async () => {
  const { found } = await roles('a.py', '@dataclass\nclass A:\n    @app.route("/x")\n    def f(self, x: int, y: list[str] = None) -> dict[str, int]:\n        return None\n');
  assert.equal(found.dataclass, 'macro');
  assert.equal(found.app, 'macro');
  assert.equal(found.route, 'macro');
  assert.match(found.int, /\btype\b/);   // plain variableName is unstyled in the real highlight style
  assert.equal(found.x, 'variable');
  assert.equal(found[':'] || found['('], 'punct');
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
  const { found } = await roles('a.rs', 'struct Limiter { n: u32 }\nenum Mode { A }\ntrait Run { fn go(&self); }\ntype Id = u8;\nimpl Limiter {}\n');
  for (const name of ['Limiter', 'Mode', 'Run', 'Id']) assert.ok(['def-type', 'type'].includes(found[name]), name);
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
  assert.ok(!list.some(([s]) => s === 'node' && s !== '"node"'), 'the exec-form array is not tokenized as a command');
  assert.equal(list.find(([s]) => s === '"node"')[1], 'string');
});
