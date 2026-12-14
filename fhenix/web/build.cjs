const fs = require('node:fs/promises');
const path = require('node:path');
const esbuild = require('esbuild');

async function build() {
  const outdir = path.resolve(__dirname, '../.cache/web-assets');
  await fs.mkdir(outdir, { recursive: true });
  await esbuild.build({
    entryPoints: {
      encrypt: path.join(__dirname, 'encrypt.js'),
      'zkProve.worker': require.resolve('@cofhe/sdk/web').replace(/web\.cjs$/, 'zkProve.worker.js'),
    },
    bundle: true,
    format: 'esm',
    target: 'es2022',
    outdir,
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'tfhe-wasm-module',
        setup(build) {
          build.onResolve({ filter: /^tfhe$/ }, () => ({ path: '/crypto/tfhe.js', external: true }));
        },
      },
    ],
  });
  const dir = path.dirname(require.resolve('tfhe'));
  for (const file of ['tfhe.js', 'tfhe_bg.wasm', 'snippets']) {
    await fs.cp(path.join(dir, file), path.join(outdir, file), { recursive: true });
  }
}
build().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
