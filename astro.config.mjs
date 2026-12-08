import { defineConfig } from 'astro/config';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.cwd();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.webp': 'image/webp',
  '.ico':  'image/x-icon',
  '.woff2':'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json',
};

// This integration serves Boomy's own legacy marketing pages. Client design galleries
// live under public/ and have separate booking destinations.
const BOOMY_LEGACY_FORM = /<form\b(?=[^>]*\s(?:id\s*=\s*["']bookingForm["']|action\s*=\s*["']\/(?:contact|api\/contact|api\/submit\.php)["']))[^>]*>[\s\S]*?<\/form\s*>/gi;
const OLD_PAGE_SCRIPTS = /<script\b[^>]*\bsrc=["']\/assets\/js\/(?:starfield|contact-protection)\.js(?:\?[^"']*)?["'][^>]*>\s*<\/script>/gi;
const OLD_MAIN_SCRIPT = /(\bsrc=["']\/assets\/js\/main\.js)(?:\?[^"']*)?(?=["'])/gi;

function addLegacyPageAssets(html) {
  const page = html
    .replace(BOOMY_LEGACY_FORM, '<a class="btn btn-primary" href="/booking/">Book a consultation</a>')
    .replace(/href=(["'])#bookingForm\1/gi, 'href="/booking/"')
    .replace(/Prefer to message\? Fill the form below[^<]*\./gi, 'Choose an available time online.')
    .replace(/or fill in the form below and we'll be in touch within 1 business day\./gi, 'or book a consultation online.');
  const styles = '<link rel="stylesheet" href="/assets/css/site-experience.css?v=2">';
  const stars = '<script defer src="/assets/js/starfield.js?v=20261122-2"></script>';
  return page
    .replace(OLD_PAGE_SCRIPTS, '')
    .replace(OLD_MAIN_SCRIPT, '$1?v=20261122')
    .replace(/<head\b[^>]*>/i, (head) => [head, styles, stars].join('\n'));
}

async function copyDir(src, dest, legacyPages = false) {
  await fsp.mkdir(dest, { recursive: true });
  for (const entry of await fsp.readdir(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) await copyDir(s, d, legacyPages);
    else if (legacyPages && entry.name.endsWith('.html')) {
      await fsp.writeFile(d, addLegacyPageAssets(await fsp.readFile(s, 'utf8')));
    }
    else await fsp.copyFile(s, d);
  }
}

function serveFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  res.setHeader('Content-Type', MIME[ext] ?? 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  res.end(ext === '.html'
    ? addLegacyPageAssets(fs.readFileSync(filePath, 'utf8'))
    : fs.readFileSync(filePath));
}

// Directories excluded from service-slug auto-detection
const SKIP_DIRS = new Set([
  'local', 'assets', 'services', 'sitemap', 'locations', 'node_modules',
  'dist', 'src', 'docs', 'scripts', 'generators', 'public', 'lazy-method',
  'api', 'projects', 'booking', 'thank-you', 'about-us', 'web-design',
  'seo', 'boomy-digital-marketing-blog',
]);

function isServiceDir(dirPath) {
  try {
    return fs.readdirSync(dirPath).some(sub => {
      const idx = path.join(dirPath, sub, 'index.html');
      return fs.existsSync(idx) && fs.statSync(idx).isFile();
    });
  } catch { return false; }
}

function resolveLocalPath(url) {
  const clean = url.split('?')[0].replace(/\/$/, '');

  // Legacy roots (local/, assets/, services/)
  const legacyRoots = ['local', 'assets', 'services'];
  const matched = legacyRoots.find(r => clean === `/${r}` || clean.startsWith(`/${r}/`));
  if (matched) {
    let filePath = path.join(root, clean);
    if (!path.extname(filePath)) filePath = path.join(filePath, 'index.html');
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile() ? filePath : null;
  }

  // New /{service}/{city} pattern — 2-level deep service pages
  const parts = clean.split('/').filter(Boolean);
  if (parts.length === 2 && !SKIP_DIRS.has(parts[0])) {
    const filePath = path.join(root, parts[0], parts[1], 'index.html');
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile() ? filePath : null;
  }

  return null;
}

/**
 * Astro integration — must use astro:server:setup hook so the middleware
 * runs BEFORE Astro's own router (which would otherwise 404 on .html URLs).
 */
function legacyStaticPages() {
  return {
    name: 'legacy-static-pages',

    hooks: {
      // Runs before Astro's routing — inject at the FRONT of the Connect stack
      'astro:server:setup': ({ server }) => {
        const handler = (req, res, next) => {
          const filePath = resolveLocalPath(req.url ?? '');
          if (filePath) serveFile(res, filePath);
          else next();
        };
        // Prepend so it runs before Astro's own router middleware
        server.middlewares.stack.unshift({ route: '', handle: handler });
      },

      // Production build: copy legacy dirs + auto-detected service dirs + SEO root files
      'astro:build:done': async ({ dir }) => {
        const distRoot = fileURLToPath(dir);

        // Known static dirs (including topical authority dirs)
        for (const dirName of ['local', 'assets', 'services', 'sitemap', 'locations',
                               'guides', 'best', 'industries']) {
          const src = path.join(root, dirName);
          if (fs.existsSync(src)) {
            await copyDir(src, path.join(distRoot, dirName), dirName !== 'assets');
          }
        }

        // Auto-detect directories: /{service}/{city}/ AND /{service}/ (direct index.html)
        const entries = fs.readdirSync(root);
        for (const entry of entries) {
          if (SKIP_DIRS.has(entry) || entry.startsWith('.') || entry.startsWith('_')) continue;
          const src = path.join(root, entry);
          if (!fs.statSync(src).isDirectory()) continue;
          // /{service}/{city}/ pattern (has sub-dirs with index.html)
          if (isServiceDir(src)) {
            await copyDir(src, path.join(distRoot, entry), true);
            continue;
          }
          // /{service}/ pattern (direct index.html — topical authority service pillars)
          const directIdx = path.join(src, 'index.html');
          if (fs.existsSync(directIdx)) {
            await copyDir(src, path.join(distRoot, entry), true);
          }
        }

        for (const fileName of ['robots.txt', 'llms.txt', 'manifest.json', 'sitemap.xml']) {
          const src = path.join(root, fileName);
          if (fs.existsSync(src)) {
            await fsp.copyFile(src, path.join(distRoot, fileName));
          }
        }
      },
    },
  };
}

export default defineConfig({
  site: 'https://boomymarketing.com',
  output: 'static',
  integrations: [
    legacyStaticPages(),
    // Manual sitemap.xml in root takes priority — copied by legacyStaticPages hook
  ],
  build: {
    format: 'directory',
  },
  vite: {
    optimizeDeps: {
      entries: ['src/**/*.{astro,ts,js}'],
    },
    build: {
      rollupOptions: {
        input: {},
      },
    },
  },
});
