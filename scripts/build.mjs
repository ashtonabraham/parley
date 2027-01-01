// Bundles the three parts of the app: main process, preload, interface.
import { build, context } from 'esbuild';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';

const watch = process.argv.includes('--watch');
const common = { bundle: true, sourcemap: true, minify: !watch, logLevel: 'info' };

await rm('dist', { recursive: true, force: true });
await mkdir('dist/ui', { recursive: true });
await cp('src/ui/index.html', 'dist/ui/index.html');
await writeFile('dist/build.txt', new Date().toISOString()); // Lets a running Parley notice it's out of date.

const parts = [
  { ...common, entryPoints: ['src/main/main.ts', 'src/main/preload.ts'], outdir: 'dist', outExtension: { '.js': '.cjs' }, platform: 'node', format: 'cjs', target: 'node24', external: ['electron', 'node-pty'] },
  // The speech library can also handle pictures and run in a browser. Parley needs neither, so those parts stay out.
  { ...common, sourcemap: false, entryPoints: ['src/main/listener.ts'], outdir: 'dist', outExtension: { '.js': '.cjs' }, platform: 'node', format: 'cjs', target: 'node24', external: ['onnxruntime-node'], alias: { '@huggingface/transformers': './node_modules/@huggingface/transformers/dist/transformers.node.cjs', sharp: './scripts/nothing.cjs' } },
  { ...common, entryPoints: ['src/ui/index.tsx'], outdir: 'dist/ui', format: 'iife', target: 'chrome140', jsx: 'automatic', loader: { '.wav': 'binary' }, define: { 'process.env.NODE_ENV': watch ? '"development"' : '"production"' } },
];
if (watch) for (const p of parts) await (await context(p)).watch();
else await Promise.all(parts.map((p) => build(p)));
