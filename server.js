const { ZipArchive } = require('archiver');
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const BLOCKED_PATHS = new Set([
  '/server.js',
  '/package.json',
  '/package-lock.json',
  '/.env',
  '/.env.example'
]);

app.use((req, res, next) => {
  if (BLOCKED_PATHS.has(req.path) || req.path.startsWith('/node_modules') || req.path.startsWith('/.git')) {
    return res.status(404).send('Not found');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  next();
});

function handleProjectZipDownload(req, res) {
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="authchainjs-project.zip"');
  res.setHeader('Cache-Control', 'no-store');

  const archive = new ZipArchive({ zlib: { level: 9 } });

  archive.on('warning', (err) => {
    if (err.code !== 'ENOENT') {
      console.warn('ZIP warning:', err);
    }
  });

  archive.on('error', (err) => {
    console.error('ZIP error:', err);
    if (!res.headersSent) {
      res.status(500).send('Could not generate ZIP archive.');
    } else {
      res.destroy(err);
    }
  });

  archive.pipe(res);

  archive.glob('**/*', {
    cwd: __dirname,
    dot: false,
    ignore: [
      'node_modules/**',
      '.git/**',
      'authchainjs.zip',
      'bun.lock',
      'download.html',
      'package-lock.json'
    ]
  });

  const envExamplePath = path.join(__dirname, '.env.example');
  if (fs.existsSync(envExamplePath)) {
    archive.file(envExamplePath, { name: '.env.example' });
  }

  archive.finalize();
}

app.get('/api/project.zip', handleProjectZipDownload);
app.get('/download-project.zip', handleProjectZipDownload);

app.use(express.static(__dirname, {
  extensions: ['html'],
  setHeaders(res, filePath) {
    if (path.extname(filePath).toLowerCase() === '.html') {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.listen(PORT, HOST, () => {
  console.log(`AuthChainJS portal listening on http://${HOST}:${PORT}`);
});
