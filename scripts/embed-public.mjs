// Empaqueta public/ dentro del Worker (worker/public.gen.js). Así el deploy no depende de la subida
// de Workers Assets. Se regenera en cada `npm run cf:deploy`.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
const root = new URL('../public/', import.meta.url).pathname;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/manifest+json', '.png': 'image/png', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
const files = {};
(function walk(dir) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) { walk(p); continue; }
    const rel = '/' + relative(root, p).split('\\').join('/');
    if (rel === '/_headers') continue;
    files[rel] = { type: TYPES[extname(p)] || 'application/octet-stream', b64: readFileSync(p).toString('base64') };
  }
})(root);
writeFileSync(new URL('../worker/public.gen.js', import.meta.url), '// Generado por scripts/embed-public.mjs: no editar.\nexport default ' + JSON.stringify(files) + ';\n');
console.log(`public embebido: ${Object.keys(files).length} archivos`);
