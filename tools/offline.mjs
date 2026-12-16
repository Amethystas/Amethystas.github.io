// Keep the index small at startup: gzip each resource separately, decode on demand.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
const read = path => readFileSync(join('dist', path));
const encode = data => gzipSync(data, {level: 6}).toString('base64');
const catalog = JSON.parse(read('models/catalog.json'));
const files = new Set();
for (const model of catalog.models) {
  for (const item of [model, ...Object.values(model.views)]) {
    for (const name of [item.url, item.glb, item.edges]) if (name) files.add(name);
  }
}
const embedded = { 'models/catalog.json': encode(JSON.stringify(catalog)) };
for (const file of files) embedded[file] = encode(read(file));
const html = read('index.html').toString()
  .replace(/<link rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g,
    (_, path) => '<style>' + read(path) + '</style>')
  .replace(/<script type="module"[^>]*src="([^"]+)"[^>]*><\/script>/,
    (_, path) => '<script id="embedded" type="application/json" data-compression="gzip">' + JSON.stringify(embedded)
      + '</script><script type="module">' + read(path).toString().replaceAll('</script', '<\\/script') + '</script>');
if (!html.includes('id="embedded"') || !html.includes('<style>')) throw Error('Unexpected Vite output');
writeFileSync('preview.html', html);
