'use strict';

// Generates the app icon and the App Store images from the official AIMLAPI
// brand assets in tools/brand/. Run: node tools/make-images.js
//
// Icon: the official AIMLAPI mark (hexagon + wave) on a transparent canvas,
// drawn in ink + white so it stays recognisable on light and dark Homey UIs.
// Store images: AIMLAPI's own aurora gradient with the official lockup.

const fs = require('fs');
const path = require('path');
const sharp = require('/home/node/.npm-global/lib/node_modules/homey/node_modules/sharp');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'assets');
const BRAND = path.join(__dirname, 'brand');

const { lockup, letters } = JSON.parse(fs.readFileSync(path.join(BRAND, 'paths.json'), 'utf8'));
const { hex, wave } = JSON.parse(fs.readFileSync(path.join(BRAND, 'mark-parts.json'), 'utf8'));

const INK = '#FFFFFF';   // mark colour: Homey draws it on the brandColor backdrop
const NIGHT = '#090F1D'; // official brand background, used for the store images

/**
 * The official mark, scaled to fill a square canvas.
 *
 * Homey draws an app icon on the app's brandColor backdrop, so the mark is
 * drawn in white with a transparent canvas: that is exactly how AIMLAPI uses
 * its own logo on dark. The hexagon stays an outline and only the wave is
 * filled, because a fully filled hexagon reads as a solid blob at 40 px and
 * the App Store rejects filled illustrations as icons.
 */
function iconSvg(size = 960, { filled = false } = {}) {
  const pad = size * 0.05;
  const box = size - pad * 2;
  // The mark is 34.64 x 30; width is the limiting side.
  const scale = box / 34.64;
  const w = 34.64 * scale;
  const h = 30 * scale;
  const x = (size - w) / 2;
  const y = (size - h) / 2;

  const hexPath = filled
    ? `<path fill="${INK}" d="${hex}"/><path fill="${NIGHT}" d="${wave}"/>`
    : `<path fill="none" stroke="${INK}" stroke-width="2.4" stroke-linejoin="round" d="${hex}"/>
    <path fill="${INK}" d="${wave}"/>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <g transform="translate(${x} ${y}) scale(${scale})">
    ${hexPath.split('\n').join('\n    ')}
  </g>
</svg>`;
}

/** Official lockup (mark + AI/ML API wordmark) at an arbitrary width. */
function lockupGroup(width, color = '#FFFFFF') {
  const scale = width / 147;
  return `<g transform="scale(${scale})">
    <g fill="${color}">
      <path fill-rule="evenodd" clip-rule="evenodd" d="${lockup}"/>
      ${letters.map((d) => `<path d="${d}"/>`).join('')}
    </g>
  </g>`;
}

/** Oversized outline mark for depth in the background. */
function markGhost(cx, cy, size, opacity) {
  const scale = size / 34.64;
  return `<g transform="translate(${cx} ${cy}) scale(${scale})" opacity="${opacity}">
    <path fill="none" stroke="#D6FFF4" stroke-width="0.55" d="${hex}"/>
    <path fill="none" stroke="#84DBFF" stroke-width="0.9" stroke-linecap="round" d="${wave}"/>
  </g>`;
}

function storeSvg({ w, h }) {
  const pad = Math.round(Math.min(w, h) * 0.10);
  const lockW = Math.round(w * 0.50);
  const lockH = Math.round((lockW / 147) * 30);
  const x = Math.round((w - lockW) / 2);
  const y = Math.round((h - lockH) / 2);

  const ghost = Math.round(h * 0.95);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <defs>
    <radialGradient id="aurora" cx="0.20" cy="0.15" r="0.95">
      <stop offset="0%" stop-color="#00AAF0" stop-opacity="0.62"/>
      <stop offset="45%" stop-color="#1C38FF" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="#090F1D" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="warm" cx="0.88" cy="0.94" r="0.85">
      <stop offset="0%" stop-color="#FF4CE9" stop-opacity="0.50"/>
      <stop offset="55%" stop-color="#B0009A" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#090F1D" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="mint" cx="0.58" cy="0.02" r="0.85">
      <stop offset="0%" stop-color="#D6FFF4" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="#D6FFF4" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="rule" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#84DBFF" stop-opacity="0"/>
      <stop offset="50%" stop-color="#84DBFF" stop-opacity="0.55"/>
      <stop offset="100%" stop-color="#FF4CE9" stop-opacity="0"/>
    </linearGradient>
  </defs>

  <rect width="${w}" height="${h}" fill="${NIGHT}"/>
  <rect width="${w}" height="${h}" fill="url(#aurora)"/>
  <rect width="${w}" height="${h}" fill="url(#warm)"/>
  <rect width="${w}" height="${h}" fill="url(#mint)"/>

  ${markGhost(w * 0.97, h * 0.06, ghost, 0.13)}
  ${markGhost(w * 0.02, h * 0.97, ghost * 0.8, 0.09)}

  <g transform="translate(${x} ${y})">${lockupGroup(lockW)}</g>

  <rect x="${pad}" y="${h - pad}" width="${w - pad * 2}" height="${Math.max(2, Math.round(h * 0.006))}" fill="url(#rule)"/>
</svg>`;
}

async function main() {
  fs.mkdirSync(path.join(OUT, 'images'), { recursive: true });

  // Store images. Rendered at 2x and downsampled so the vector stays crisp.
  const targets = [
    ['images/small.png', 250, 175],
    ['images/large.png', 500, 350],
    ['images/xlarge.png', 1000, 700],
  ];

  for (const [file, w, h] of targets) {
    const dest = path.join(OUT, file);
    await sharp(Buffer.from(storeSvg({ w: w * 2, h: h * 2 })))
      .resize(w, h, { fit: 'fill' })
      .png({ compressionLevel: 9 })
      .toFile(dest);
    console.log('wrote', path.relative(ROOT, dest), `${w}x${h}`);
  }

  // App icon: official mark, transparent background, full canvas.
  const icon = iconSvg(960);
  fs.writeFileSync(path.join(OUT, 'icon.svg'), icon);
  console.log('wrote assets/icon.svg');

  await sharp(Buffer.from(icon), { density: 384 })
    .resize(960, 960)
    .png({ compressionLevel: 9 })
    .toFile(path.join(OUT, 'icon.png'));
  console.log('wrote assets/icon.png');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
