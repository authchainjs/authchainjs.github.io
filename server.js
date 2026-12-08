const express = require('express');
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
  if (BLOCKED_PATHS.has(req.path) || req.path.startsWith('/node_modules')) {
    return res.status(404).send('Not found');
  }
  next();
});

app.use(express.static(__dirname, {
  extensions: ['html']
}));

app.listen(PORT, HOST, () => {
  console.log(`AuthChainJS portal listening on http://${HOST}:${PORT}`);
});
