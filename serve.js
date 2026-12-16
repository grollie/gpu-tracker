// Optional local viewer for the dashboard: serves the static files at http://localhost:4174.
// Not required — index.html can also be opened directly from disk. Listens on this PC only.
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = 4174;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };
const STATIC = ['index.html', 'data.js', 'data.json'];

http.createServer((req, res) => {
  const name = req.url.split('?')[0] === '/' ? 'index.html' : req.url.split('?')[0].slice(1);
  if (!STATIC.includes(name)) { res.writeHead(404); return res.end('not found'); }
  fs.readFile(path.join(__dirname, name), (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': types[path.extname(name)], 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}).on('error', (e) => { console.error(e.message); process.exit(e.code === 'EADDRINUSE' ? 0 : 1); })
  .listen(PORT, '127.0.0.1', () => console.log('GPU tracker dashboard: http://localhost:' + PORT));
