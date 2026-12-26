import { build as viteBuild } from 'vite';
import * as esbuild from 'esbuild';
import { mkdirSync, copyFileSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const distDir = resolve(rootDir, 'dist');
const publicDir = resolve(rootDir, 'public');
const publicIconsDir = resolve(publicDir, 'icons');
const distIconsDir = resolve(distDir, 'icons');

const manifestPath = resolve(publicDir, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

async function main() {
  await viteBuild({
    root: rootDir,
    configFile: resolve(rootDir, 'vite.config.ts'),
  });

  const sharedEsbuild = {
    bundle: true,
    platform: 'browser',
    target: `chrome${manifest.minimum_chrome_version}`,
    sourcemap: false,
    minify: false,
    logLevel: 'info',
  };

  await Promise.all([
    esbuild.build({
      ...sharedEsbuild,
      entryPoints: [resolve(rootDir, 'src/background/index.ts')],
      outfile: resolve(distDir, 'background.js'),
      format: 'esm',
    }),
    esbuild.build({
      ...sharedEsbuild,
      entryPoints: [resolve(rootDir, 'src/content/index.ts')],
      outfile: resolve(distDir, 'content.js'),
      format: 'iife',
    }),
    esbuild.build({
      ...sharedEsbuild,
      entryPoints: [resolve(rootDir, 'src/inpage/index.ts')],
      outfile: resolve(distDir, 'inpage.js'),
      format: 'iife',
    }),
  ]);

  copyFileSync(manifestPath, resolve(distDir, 'manifest.json'));
  mkdirSync(distIconsDir, { recursive: true });
  for (const size of [16, 48, 128]) {
    copyFileSync(
      resolve(publicIconsDir, `icon-${size}.png`),
      resolve(distIconsDir, `icon-${size}.png`),
    );
  }

  console.log('\nMinnow MV3 extension built successfully -> dist/');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
