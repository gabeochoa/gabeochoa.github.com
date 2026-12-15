// node scripts/import-screenshots.cjs <spec.json>
// node scripts/import-screenshots.cjs --thumbs   (rebuild preview thumbnails + preload only)
//
// Converts freshly captured PNGs into the webp the projects page serves, swaps
// them into projects-data.js, records provenance in sources.json, and deletes
// whatever webp the project no longer references.
//
// Spec shape:
//   { "project": "wm_afterhours",
//     "date": "2026-09-18",                 // optional, defaults to today
//     "shots": [ { "file": "/abs/path.png", "name": "wm-kart-select",
//                  "caption": "Kart select screen" } ] }
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const OUT_DIR = 'images/projects/2026-09';
const dataPath = path.join(root, 'projects-data.js');
const projects = eval(fs.readFileSync(dataPath, 'utf8') + '; PROJECTS');

// Cards show the first screenshot at 478px (featured) or 240px (list), so
// previews get thumbnails and only the gallery loads the full 1280px file.
// projects.js and scripts/verify-projects.cjs assume these widths/names.
const THUMB_WIDTHS = [480, 960];
const FEATURED_SIZES = '(max-width: 640px) calc(100vw - 32px), (max-width: 1020px) calc((100vw - 64px) / 2), 478px';
const thumbSrc = (shot, width) => shot.src.replace(/\.webp$/, `-${width}w.webp`);
const thumbsFor = shot => THUMB_WIDTHS.filter(w => w < shot.width).map(w => thumbSrc(shot, w));
const previews = () => projects.filter(p => p.screenshots.length).map(p => p.screenshots[0]);

function syncThumbnails() {
  const expected = new Set();
  let made = 0;
  for (const shot of previews()) {
    for (const width of THUMB_WIDTHS.filter(w => w < shot.width)) {
      const dest = path.join(root, thumbSrc(shot, width));
      expected.add(thumbSrc(shot, width));
      // Rebuild when missing or older than the full-size shot it came from.
      if (fs.existsSync(dest) && fs.statSync(dest).mtimeMs >= fs.statSync(path.join(root, shot.src)).mtimeMs) continue;
      execFileSync('magick', [path.join(root, shot.src), '-resize', `${width}x`, '-strip', '-quality', '80', dest], { stdio: 'pipe' });
      made++;
    }
  }
  // A re-import can change which shot leads a project; don't leave its old thumbs behind.
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true })
    .flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  let removed = 0;
  const full = new Set(projects.flatMap(p => p.screenshots.map(x => x.src)));
  for (const file of walk(path.join(root, 'images/projects'))) {
    const rel = path.relative(root, file);
    if (/-\d+w\.webp$/.test(rel) && !expected.has(rel) && !full.has(rel)) { fs.rmSync(file); removed++; }
  }

  // Point the projects.html preload at whatever leads the featured grid now.
  const first = projects.find(p => p.featured && p.screenshots.length)?.screenshots[0];
  if (first) {
    const thumbs = thumbsFor(first);
    const widths = THUMB_WIDTHS.filter(w => w < first.width);
    const line = thumbs.length
      ? `  <link rel="preload" as="image" fetchpriority="high" href="${thumbs[thumbs.length - 1]}" imagesrcset="${thumbs.map((t, i) => `${t} ${widths[i]}w`).join(', ')}" imagesizes="${FEATURED_SIZES}">`
      : `  <link rel="preload" as="image" fetchpriority="high" href="${first.src}">`;
    const htmlPath = path.join(root, 'projects.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    if (!/^  <link rel="preload" as="image".*$/m.test(html)) throw new Error('projects.html: no image preload line to update');
    fs.writeFileSync(htmlPath, html.replace(/^  <link rel="preload" as="image".*$/m, line));
  }
  console.log(`thumbnails: ${made} made, ${removed} removed, preload synced`);
}

if (process.argv[2] === '--thumbs') {
  syncThumbnails();
  process.exit(0);
}

const spec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const date = spec.date || new Date().toISOString().slice(0, 10);
const project = projects.find(p => p.name === spec.project);
if (!project) throw new Error(`no project named ${spec.project}`);

const manifestPath = path.join(root, 'images/projects/sources.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const dimensions = file => {
  const out = execFileSync('magick', ['identify', '-format', '%w %h', file]).toString().split(' ');
  return { width: +out[0], height: +out[1] };
};

const before = new Set(project.screenshots.map(s => s.src));
const screenshots = [];
for (const shot of spec.shots) {
  if (!fs.existsSync(shot.file)) throw new Error(`missing source ${shot.file}`);
  const src = `${OUT_DIR}/${shot.name}.webp`;
  const dest = path.join(root, src);
  // Cap the long edge at 1280 so a 4K capture doesn't ship as a 2MB webp.
  execFileSync('cwebp', ['-q', '82', '-resize', '1280', '0', shot.file, '-o', dest], { stdio: 'pipe' });
  const { width, height } = dimensions(dest);
  screenshots.push({ src, caption: shot.caption, date, width, height });
  manifest.screenshots = manifest.screenshots.filter(s => s.src !== src);
  manifest.screenshots.push({ src, caption: shot.caption, date, width, height, source: shot.file });
}

project.screenshots = screenshots;
fs.writeFileSync(dataPath, 'const PROJECTS = ' + JSON.stringify(projects, null, 2) + ';\n');

// Drop webp that nothing references any more, and their manifest rows.
const used = new Set(projects.flatMap(p => p.screenshots.map(s => s.src)));
let removed = 0;
for (const src of before) {
  if (used.has(src)) continue;
  fs.rmSync(path.join(root, src), { force: true });
  manifest.screenshots = manifest.screenshots.filter(s => s.src !== src);
  removed++;
}

manifest.reviewed = date;
manifest.screenshots.sort((a, b) => a.src.localeCompare(b.src));
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

syncThumbnails();
console.log(`${spec.project}: ${screenshots.length} new, ${removed} removed`);
