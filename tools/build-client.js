const { build } = require('esbuild');
const { execFileSync } = require('child_process');
const { cpSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, statSync } = require('fs');
const { resolve, join, extname, dirname, relative } = require('path');
const { gzipSync, brotliCompressSync, constants } = require('zlib');

const root = resolve(__dirname, '..');
// Fork: copy what git tracks under public/, so a stray local file (a scratch screenshot, an editor backup) never ships,
// minus the README screenshots at the top level. Outside a git checkout every file is copied.
function publicFilter() {
  let tracked = null;
  try {
    tracked = new Set(execFileSync('git', ['ls-files', '-z', '--', 'public'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0').filter(Boolean).map(file => resolve(root, file)));
  } catch { /* no git: copy everything */ }
  if (tracked && !tracked.size) tracked = null;
  const screenshot = /^clideck-[^/]*\.png$/;
  return source => {
    if (screenshot.test(relative(resolve(root, 'public'), source))) return false;
    return !tracked || !statSync(source).isFile() || tracked.has(source);
  };
}
// Replace a pattern in the page and fail loudly when it is absent: a silent no-op would ship an unbundled page.
function swap(html, pattern, replacement, label) {
  const result = html.replace(pattern, replacement);
  if (result === html) throw new Error(`build-client: ${label} not found in public/index.html`);
  return result;
}

async function buildClient(output = resolve(__dirname, '../dist/public')) {
  require('./sync-git-styles').syncGitStyles({check:true});
  rmSync(output, { recursive:true, force:true }); mkdirSync(output,{recursive:true});
  cpSync(resolve(root, 'public'),output,{recursive:true,filter:publicFilter()});
  mkdirSync(join(output,'vendor'),{recursive:true});
  const xterm = require.resolve('@xterm/xterm');
  for (const [name,source] of [
    ['xterm.css',resolve(dirname(xterm),'../css/xterm.css')],
    ['xterm-webgl.js',require.resolve('@xterm/addon-webgl')],['addon-unicode11.js',require.resolve('@xterm/addon-unicode11')],
  ]) cpSync(source,join(output,'vendor',name));
  // Fork: mermaid goes through esbuild too so the client loads a single self-contained /vendor/mermaid.js bundle
  // without any node_modules runtime dependency. charset:'ascii' escapes non-ASCII regexes safely regardless of headers.
  // The client still loads /vendor/mermaid.js as a classic script that sets window.mermaid.
  await build({
    stdin:{ contents:"import mermaid from 'mermaid'; window.mermaid = mermaid;", resolveDir:root, sourcefile:'mermaid-entry.js' },
    bundle:true, format:'iife', target:'es2020', charset:'ascii', minify:true, legalComments:'eof', outfile:join(output,'vendor','mermaid.js'),
  });
  const result = await build({
    stdin:{ contents:"import { Terminal } from '@xterm/xterm'; window.Terminal = Terminal; import('./public/js/app.js');", resolveDir:resolve(__dirname,'..'), sourcefile:'client-entry.js' },
    bundle:true, format:'esm', target:'es2020', minify:true, metafile:true,
    outdir:join(output,'build'), entryNames:'app-[hash]', write:true,
  });
  // Fork: the code view (CodeMirror) is a separate, lazily imported, code-split bundle: core.js plus one chunk per
  // language pack. Nothing in the main bundle references it by specifier (public/js/fork-code-view.js imports its URL).
  await build({
    // Fork: the Changes view's @codemirror/merge entry is a second entry of the same code-split build (merge.js), so the
    // language chunks, highlight style and theme are shared with core.js rather than duplicated.
    entryPoints:{core:resolve(__dirname,'code-editor-entry.js'),merge:resolve(__dirname,'code-merge-entry.js')},
    bundle:true, format:'esm', splitting:true, target:'es2020', minify:true,
    outdir:join(output,'vendor','code'), entryNames:'[name]', chunkNames:'chunk-[hash]', write:true,
  });
  const script = Object.keys(result.metafile.outputs).find(path=>path.endsWith('.js'));
  let html=readFileSync(join(output,'index.html'),'utf8');
  html=swap(html,'<script src="/vendor/xterm.js"></script>','','xterm script tag');
  html=swap(html,/<script type="module" src="\/js\/app.js"><\/script>/,`<script type="module" src="/build/${script.split('/').at(-1)}"></script>`,'app.js module tag');
  writeFileSync(join(output,'index.html'),html);
  function compress(dir) {
    for(const file of readdirSync(dir,{withFileTypes:true})) {
      const path=join(dir,file.name);
      if(file.isDirectory()){compress(path);continue;}
      if(!['.js','.css','.html','.svg','.json','.webmanifest'].includes(extname(path)))continue;
      const bytes=readFileSync(path);
      writeFileSync(path+'.gz',gzipSync(bytes,{level:9}));
      writeFileSync(path+'.br',brotliCompressSync(bytes,{params:{[constants.BROTLI_PARAM_QUALITY]:9}}));
    }
  }
  compress(output);
  return {output,script};
}
if(require.main===module)buildClient().then(result=>console.log(`Built ${result.output}`)).catch(error=>{console.error(error);process.exitCode=1;});
module.exports={buildClient,swap};
