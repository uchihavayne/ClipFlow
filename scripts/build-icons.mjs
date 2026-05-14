// Renders assets/icon.svg into all the sizes Tauri + PWA need.
// For Tauri-specific icons we delegate to `tauri icon` (handles platform-
// specific formats like ICO/ICNS), then we add our PWA-specific sizes
// directly with sharp.
import sharp from 'sharp';
import { mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');

async function ensureDir(p) {
  if (!existsSync(p)) await mkdir(p, { recursive: true });
}

async function main() {
  const svg = await readFile(resolve(root, 'assets/icon.svg'));

  // ── Tauri bundle icons ──────────────────────────────────────────
  // Tauri's icon CLI generates ICO (Windows), ICNS (macOS), and PNGs in all
  // the right places. It needs a high-res square PNG as input.
  const tauriIcons = resolve(root, 'src-tauri/icons');
  await ensureDir(tauriIcons);
  const sourcePng = resolve(root, 'assets/icon-1024.png');
  await sharp(svg).resize(1024, 1024).png().toFile(sourcePng);
  console.log('  ✓ assets/icon-1024.png (source)');

  try {
    // Quotes around paths to survive spaces in user directory.
    execSync(`npx tauri icon "${sourcePng}"`, { stdio: 'inherit', cwd: root });
    console.log('  ✓ src-tauri/icons/ (ICO + ICNS + PNGs via tauri icon)');
  } catch (e) {
    console.error('  ✗ tauri icon failed, falling back to PNG-only:', e.message);
    for (const { name, size } of [
      { name: '32x32.png', size: 32 },
      { name: '128x128.png', size: 128 },
      { name: '128x128@2x.png', size: 256 },
      { name: 'icon.png', size: 512 },
    ]) {
      await sharp(svg).resize(size, size).png().toFile(resolve(tauriIcons, name));
      console.log(`    ✓ src-tauri/icons/${name}`);
    }
  }

  // ── PWA icons ───────────────────────────────────────────────────
  const pwaIcons = resolve(root, 'public/icons');
  await ensureDir(pwaIcons);
  const pwaSizes = [
    { name: 'icon-192.png', size: 192 },
    { name: 'icon-512.png', size: 512 },
    { name: 'icon-512-maskable.png', size: 512, maskable: true },
  ];
  for (const { name, size, maskable } of pwaSizes) {
    let pipeline = sharp(svg).resize(size, size);
    if (maskable) {
      // Add 12% safe-zone padding so the icon won't get cropped by
      // Android's adaptive icon mask.
      const inner = Math.round(size * 0.76);
      pipeline = sharp({
        create: { width: size, height: size, channels: 4, background: { r: 124, g: 58, b: 237, alpha: 1 } },
      }).composite([
        { input: await sharp(svg).resize(inner, inner).png().toBuffer(),
          top: Math.round((size - inner) / 2), left: Math.round((size - inner) / 2) }
      ]);
    }
    await pipeline.png({ compressionLevel: 9 }).toFile(resolve(pwaIcons, name));
    console.log(`  ✓ public/icons/${name}`);
  }

  console.log('Icons built.');
}

main().catch((e) => { console.error(e); process.exit(1); });
