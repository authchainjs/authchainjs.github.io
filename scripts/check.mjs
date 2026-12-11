import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const CHECK_DIRS = ['sdk', 'media', 'chat', 'scripts'];
const ROOT_FILES = ['server.js', 'wallet-store.js', 'emojis-data.js'];
const HTML_FILES = ['index.html', 'auth.html', 'chat.html'];

function collectJsFiles() {
  const files = [];
  for (const name of ROOT_FILES) {
    const full = path.join(ROOT, name);
    if (fs.existsSync(full)) files.push(full);
  }
  for (const dir of CHECK_DIRS) {
    const dirPath = path.join(ROOT, dir);
    if (!fs.existsSync(dirPath)) continue;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.isFile() && /\.(?:m?js)$/.test(entry.name)) {
        files.push(path.join(dirPath, entry.name));
      }
    }
  }
  return files;
}

function checkSyntax(filePath) {
  execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' });
}

function checkChatModuleWiring() {
  const chatDir = path.join(ROOT, 'chat');
  const exportsMap = new Map();
  for (const file of fs.readdirSync(chatDir)) {
    if (!file.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(chatDir, file), 'utf8');
    const exported = new Set();
    for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
      exported.add(m[1]);
    }
    for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) {
      for (const part of m[1].split(',')) {
        const cleaned = part.trim().split(/\s+as\s+/).pop().trim();
        if (cleaned) exported.add(cleaned);
      }
    }
    exportsMap.set(`./${file}`, exported);
  }

  const errors = [];
  for (const file of fs.readdirSync(chatDir)) {
    if (!file.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(chatDir, file), 'utf8');
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"](\.\/[^'"]+)['"]/g)) {
      const target = m[2].split('?')[0];
      const exported = exportsMap.get(target);
      if (!exported) {
        errors.push(`${file}: missing target module ${target}`);
        continue;
      }
      for (const part of m[1].split(',')) {
        const symbol = part.trim().split(/\s+as\s+/)[0].trim();
        if (symbol && !exported.has(symbol)) {
          errors.push(`${file}: symbol "${symbol}" not exported from ${target}`);
        }
      }
    }
  }
  if (errors.length) {
    throw new Error(`Chat module wiring error(s):\n${errors.join('\n')}`);
  }
}

function checkInlineScriptsAndDomIds() {
  const chatHtml = fs.readFileSync(path.join(ROOT, 'chat.html'), 'utf8');
  const htmlIds = new Set();
  for (const m of chatHtml.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)) {
    htmlIds.add(m[1]);
  }
  const dynamicIds = new Set([
    'waJumpBtn',
    'waLoadMoreWrap',
    'waOverlay',
    'waImageLightbox',
    'waSkinOverlay',
    'waSkinBar',
    'chat-contact-actions'
  ]);

  const chatDir = path.join(ROOT, 'chat');
  const missingIds = [];
  for (const entry of fs.readdirSync(chatDir)) {
    if (!entry.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(chatDir, entry), 'utf8');
    for (const m of src.matchAll(/document\.getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const id = m[1];
      if (!htmlIds.has(id) && !dynamicIds.has(id)) {
        missingIds.push({ file: `chat/${entry}`, id });
      }
    }
  }
  if (missingIds.length) {
    throw new Error(`Missing DOM IDs referenced in /chat modules: ${JSON.stringify(missingIds)}`);
  }

  for (const htmlName of HTML_FILES) {
    const html = fs.readFileSync(path.join(ROOT, htmlName), 'utf8');
    let idx = 0;
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = m[1] || '';
      const body = (m[2] || '').trim();
      idx += 1;
      if (!body || /\bsrc\s*=/i.test(attrs)) continue;
      if (/\btype\s*=\s*["']module["']/i.test(attrs)) {
        execFileSync(process.execPath, ['--check', '--input-type=module'], {
          input: body,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } else {
        new vm.Script(body, { filename: `${htmlName}#inline-${idx}` });
      }
    }
  }
}

const files = collectJsFiles();
for (const file of files) {
  checkSyntax(file);
}
checkChatModuleWiring();
checkInlineScriptsAndDomIds();
console.log(`Checked ${files.length} JS/MJS files and ${HTML_FILES.length} HTML documents cleanly.`);
