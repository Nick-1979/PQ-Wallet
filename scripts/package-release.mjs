import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';

const extensionDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const artifactsDir = path.join(extensionDir, 'release-artifacts');
const stagingDir = path.join(artifactsDir, 'staging');
const requestedVersion = process.argv[2];
const sourceManifest = JSON.parse(await readFile(path.join(extensionDir, 'manifest.json'), 'utf8'));
const version = requestedVersion || sourceManifest.version;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(`Invalid release version: ${version}`);
}

const chromeDir = path.join(stagingDir, 'chrome');
const firefoxDir = path.join(stagingDir, 'firefox');
const sourceDir = path.join(stagingDir, 'source');

await rm(artifactsDir, { recursive: true, force: true });
await mkdir(artifactsDir, { recursive: true });
await Promise.all([
  copyTree(extensionDir, chromeDir, isStoreRuntimeFile),
  copyTree(extensionDir, firefoxDir, isStoreRuntimeFile),
  copyTree(extensionDir, sourceDir, isSourceFile),
]);

for (const packageDir of [chromeDir, firefoxDir]) {
  const manifestPath = path.join(packageDir, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.version = version;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

const firefoxManifestPath = path.join(firefoxDir, 'manifest.json');
const firefoxManifest = JSON.parse(await readFile(firefoxManifestPath, 'utf8'));
firefoxManifest.background = { scripts: ['src/worker.js'] };
firefoxManifest.permissions = firefoxManifest.permissions.filter((permission) => permission !== 'sidePanel');
delete firefoxManifest.side_panel;
delete firefoxManifest.minimum_chrome_version;
firefoxManifest.sidebar_action = {
  default_title: 'Poqum Wallet',
  default_panel: 'sidepanel.html',
  default_icon: 'icons/pq-owl-mark-32.png',
  open_at_install: false,
};
firefoxManifest.browser_specific_settings = {
  gecko: {
    id: 'poqum-wallet@nick-1979.github.io',
    strict_min_version: '140.0',
    data_collection_permissions: { required: ['financialAndPaymentInfo'] },
  },
};
await writeFile(firefoxManifestPath, `${JSON.stringify(firefoxManifest, null, 2)}\n`);

await build({
  absWorkingDir: extensionDir,
  entryPoints: ['src/worker.js'],
  outfile: path.join(firefoxDir, 'src/worker.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['firefox140'],
});

const sourceManifestPath = path.join(sourceDir, 'manifest.json');
const packagedSourceManifest = JSON.parse(await readFile(sourceManifestPath, 'utf8'));
packagedSourceManifest.version = version;
await writeFile(sourceManifestPath, `${JSON.stringify(packagedSourceManifest, null, 2)}\n`);
const packageJsonPath = path.join(sourceDir, 'package.json');
const sourcePackageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'));
sourcePackageJson.version = version;
await writeFile(packageJsonPath, `${JSON.stringify(sourcePackageJson, null, 2)}\n`);

for (const [browser, packageDir] of [['chrome', chromeDir], ['firefox', firefoxDir]]) {
  await validateManifestFiles(packageDir);
  const archiveName = `poqum-wallet-v${version}-${browser}.zip`;
  execFileSync('zip', ['-q', '-X', '-r', path.join(artifactsDir, archiveName), '.'], { cwd: packageDir });
}
const sourceArchive = `poqum-wallet-v${version}-source.zip`;
execFileSync('zip', ['-q', '-X', '-r', path.join(artifactsDir, sourceArchive), '.'], { cwd: sourceDir });

await rm(stagingDir, { recursive: true, force: true });
console.log(`Created Chrome, Firefox, and source packages for v${version} in ${artifactsDir}`);

async function copyTree(from, to, include) {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const relative = path.relative(extensionDir, path.join(from, entry.name));
    if (!include(relative, entry)) continue;
    const sourcePath = path.join(from, entry.name);
    const destinationPath = path.join(to, entry.name);
    if (entry.isDirectory()) await copyTree(sourcePath, destinationPath, include);
    else if (entry.isFile()) await cp(sourcePath, destinationPath);
  }
}

function isStoreRuntimeFile(relative) {
  const normalized = relative.split(path.sep).join('/');
  const excludedDirectory = ['node_modules', 'engine', 'tests', 'docs', 'design', 'dapp', 'release-artifacts', 'scripts', '.github'];
  if (normalized.split('/').some((part) => excludedDirectory.includes(part) || part === '.git')) return false;
  return !normalized.split('/').some((part) => part === '.DS_Store')
    && !['.gitignore', '.releaserc.json', 'package.json', 'package-lock.json', 'README.md', 'KEYRING.md', 'build-wasm.sh'].includes(normalized);
}

function isSourceFile(relative) {
  const normalized = relative.split(path.sep).join('/');
  if (normalized.split('/').some((part) => ['node_modules', 'release-artifacts', '.git'].includes(part))) return false;
  return !normalized.startsWith('.git/')
    && !normalized.split('/').some((part) => part === '.DS_Store')
    && !normalized.startsWith('engine/target/');
}

async function validateManifestFiles(packageDir) {
  const manifest = JSON.parse(await readFile(path.join(packageDir, 'manifest.json'), 'utf8'));
  const referenced = [
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
    manifest.action?.default_popup,
    manifest.options_ui?.page,
    manifest.background?.service_worker,
    ...(manifest.background?.scripts || []),
    manifest.side_panel?.default_path,
    manifest.sidebar_action?.default_panel,
  ].filter(Boolean);
  for (const relativePath of referenced) {
    try {
      await readFile(path.join(packageDir, relativePath));
    } catch {
      throw new Error(`Manifest references missing file: ${relativePath}`);
    }
  }
}
