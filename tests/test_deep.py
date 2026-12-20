#!/usr/bin/env python3
"""
@file tests/test_deep.py
@description Deep local test suite for AuthChainJS: static project checks, browser load checks under the network guard, passphrase rules, key-record cryptography, passphrase hint states, jsQR decoding of a generated QR code, and print stylesheet wiring. Makes no network calls outside localhost.
@license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
@copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
"""
import functools
import http.server
import os
import re
import socketserver
import sys
import threading

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from network_guard import NetworkGuard  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
HTML_PAGES = ['index.html', 'auth.html', 'chat.html']
# Hosts the application is expected to try to reach. Anything else blocked is a failure.
PLUGGEDING_URL = 'https://pluggeding.github.io/assets/js/sdk/pluggeding-sdk.mjs'
EXPECTED_EXTERNAL = ('fonts.googleapis.com', 'fonts.gstatic.com', 'pluggeding.github.io',
                     'signaling-um.onrender.com', 'dptrulazr7rr-production-t3m1ce63.us-central1.suga.run',
                     'worker-turn.dib.workers.dev', 'cdn.jsdelivr.net')
results = []


def check(name, ok, detail=''):
    results.append((name, bool(ok), '' if ok else str(detail)[:300]))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding='utf-8') as fh:
        return fh.read()


def project_files(exts):
    out = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in ('tests', '.git', 'node_modules')]
        for f in filenames:
            if f.endswith(exts):
                out.append(os.path.relpath(os.path.join(dirpath, f), ROOT))
    return sorted(out)


# ---------- static checks: no browser needed ----------
def pluggeding_stub():
    """Test double for the Pluggeding SDK: same export names as index.mjs imports, no-op bodies."""
    src = read('js/index.mjs')
    m = re.search(r"import \{([^}]*)\} from '" + re.escape(PLUGGEDING_URL) + "'", src)
    names = [n.strip() for n in m.group(1).split(',') if n.strip()]
    return '\n'.join(f'export const {n} = () => {{}};' for n in names) + '\n'


def static_checks():
    for page in HTML_PAGES:
        s = read(page)
        check(f'static:{page}:no-inline-style-attribute', 'style="' not in s)
        check(f'static:{page}:no-classic-script', not re.findall(r'<script(?![^>]*\btype="module")[^>]*>', s))
        check(f'static:{page}:no-cache-busting', '?v=' not in s)
        for ref in re.findall(r'(?:src|href)="(\./[^"?#]+)', s):
            check(f'static:{page}:ref-exists:{ref}', os.path.exists(os.path.join(ROOT, ref[2:])), ref)

    for rel in project_files(('.mjs',)):
        s = read(rel)
        check(f'static:{rel}:has-file-header', '@file' in s)
        if rel != 'jsqr.mjs':
            check(f'static:{rel}:license-url-bracketed', re.search(r'@license .* - \[https?://', s) is not None)
            check(f'static:{rel}:copyright-url-bracketed', re.search(r'@copyright .* - \[https?://', s) is not None)
        check(f'static:{rel}:no-global-exports',
              not re.search(r'window\.(AuthChain|AuthChainClient|WalletStore)\b|globalThis\.(AuthChain|WalletStore)\b', s))
        if rel != 'jsqr.mjs':
            check(f'static:{rel}:no-cjs-or-root', not re.search(r'module\.exports|\broot\.(Auth|Wallet)', s))
        for target in re.findall(r"(?:from|import\()\s*['\"](\.{1,2}/[^'\"]+)['\"]", s):
            full = os.path.normpath(os.path.join(ROOT, os.path.dirname(rel), target))
            check(f'static:{rel}:import-exists:{target}', os.path.exists(full), target)

    for rel in project_files(('.css',)):
        check(f'static:{rel}:has-file-header', '@file' in read(rel))

    idx = read('js/index.mjs')
    check('static:print:waits-for-stylesheet-before-print',
          idx.index('await new Promise((resolve, reject)') < idx.index('printWindow.print()'))
    check('static:print:no-style-element-in-template', '<style>' not in idx)
    sdk = read('sdk/authchain.mjs')
    check('static:sdk:portal-from-import-meta', "new URL('..', import.meta.url)" in sdk)
    check('static:sdk:no-global-ice-read', 'AUTHCHAIN_ICE_SERVERS' not in sdk)


# ---------- browser checks under the network guard ----------
PAGE_CHECKS_JS = """
() => ({
  AuthChain: typeof window.AuthChain,
  AuthChainClient: typeof window.AuthChainClient,
  WalletStore: typeof window.WalletStore,
  styleElements: document.querySelectorAll('style').length,
  adoptedSheetsSupported: typeof CSSStyleSheet !== 'undefined' && 'replaceSync' in CSSStyleSheet.prototype
})
"""

CRYPTO_JS = """
async () => {
  const out = {};
  const sdk = await import('/sdk/authchain.mjs');
  const ws = await import('/wallet-store.mjs');
  const C = sdk.AuthChainClient;
  const attempt = async (fn) => { try { await fn(); return 'ok'; } catch (e) { return 'error: ' + e.message; } };
  out.exports = {
    AuthChain: typeof sdk.AuthChain,
    AuthChainClient: typeof C,
    setTurnCredentialStore: typeof sdk.setTurnCredentialStore,
    renewSessionExpiry: typeof ws.WalletStore.renewSessionExpiry,
    purgeExpiredSessions: typeof ws.WalletStore.purgeExpiredSessions,
    generateQrSvg: typeof ws.WalletStore.generateQrSvg
  };
  out.isValid = {
    empty: ws.WalletStore.isValidPassphrase(''),
    five: ws.WalletStore.isValidPassphrase('abcde'),
    six: ws.WalletStore.isValidPassphrase('abcdef'),
    spaces: ws.WalletStore.isValidPassphrase('ab cdef'),
    max: ws.WalletStore.isValidPassphrase('a'.repeat(256)),
    over: ws.WalletStore.isValidPassphrase('a'.repeat(257)),
    emoji6: ws.WalletStore.isValidPassphrase('\\u{1F600}'.repeat(6))
  };
  out.generateNoPass = await attempt(() => C.generateKeyPair({}));
  out.generateFive = await attempt(() => C.generateKeyPair({ passphrase: 'abcde' }));
  out.generateLowIter = await attempt(() => C.generateKeyPair({ passphrase: 'abcdef', iterations: 1000 }));
  const gen = await C.generateKeyPair({ passphrase: 'abcdef' });
  out.recordVersion = gen.encryptedPrivateKey.version;
  out.recordIterations = gen.encryptedPrivateKey.iterations;
  out.noPlainKey = !('privateKeyJwk' in gen.encryptedPrivateKey);
  out.unlockOk = await attempt(() => C.unlockKeyBundle(gen.encryptedPrivateKey, 'abcdef'));
  out.unlockWrong = await attempt(() => C.unlockKeyBundle(gen.encryptedPrivateKey, 'abcdeX'));
  out.unlockLowIter = await attempt(() => C.unlockKeyBundle({ ...gen.encryptedPrivateKey, iterations: 299999 }, 'abcdef'));
  out.unlockBadVersion = await attempt(() => C.unlockKeyBundle({ ...gen.encryptedPrivateKey, version: 2 }, 'abcdef'));
  const re = await C.reencryptPrivateKey(gen.encryptedPrivateKey, 'abcdef', 'ghijkl');
  out.reencryptVersion = re.version;
  out.reencryptNewWorks = await attempt(() => C.unlockKeyBundle(re, 'ghijkl'));
  out.reencryptOldFails = await attempt(() => C.unlockKeyBundle(re, 'abcdef'));
  out.sameIdentity = (await C.unlockKeyBundle(re, 'ghijkl')).x === gen.x;
  return out;
}
"""

JSQR_JS = """
async () => {
  const ws = await import('/wallet-store.mjs');
  const jsqrModule = await import('/jsqr.mjs');
  const jsQR = jsqrModule.default;
  const text = 'https://authchainjs.github.io/chat.html?invite=deep-test-1234';
  const qr = ws.WalletStore.generateQrSvg(text, 4);
  const img = new Image();
  await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = qr.dataUrl; });
  const canvas = document.createElement('canvas');
  canvas.width = 512; canvas.height = 512;
  const c2d = canvas.getContext('2d');
  c2d.fillStyle = '#ffffff';
  c2d.fillRect(0, 0, 512, 512);
  c2d.drawImage(img, 0, 0, 512, 512);
  const pixels = c2d.getImageData(0, 0, 512, 512);
  const decoded = jsQR(pixels.data, 512, 512);
  return { type: typeof jsQR, text: decoded ? decoded.data : null, expected: text };
}
"""


def browser_pages(browser, base, guard):
    for page_name in HTML_PAGES:
        ctx = browser.new_context()
        guard.install(ctx)
        page = ctx.new_page()
        errors, console = [], []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.on('console', lambda m: console.append(m.text) if m.type == 'error' else None)
        before = len(guard.blocked)
        page.goto(f'{base}/{page_name}', wait_until='load', timeout=30000)
        page.wait_for_timeout(2000)
        check(f'browser:{page_name}:no-page-errors', not errors, errors[:2])
        real_console = [c for c in console if 'Failed to load resource' not in c]
        check(f'browser:{page_name}:no-console-errors-besides-blocked', not real_console, real_console[:3])
        unknown = [u for u in guard.blocked[before:] if not any(h in u for h in EXPECTED_EXTERNAL)]
        check(f'browser:{page_name}:only-expected-hosts-blocked', not unknown, unknown[:3])
        state = page.evaluate(PAGE_CHECKS_JS)
        check(f'browser:{page_name}:no-globals', state['AuthChain'] == 'undefined'
              and state['AuthChainClient'] == 'undefined' and state['WalletStore'] == 'undefined', state)
        check(f'browser:{page_name}:no-style-elements', state['styleElements'] == 0, state['styleElements'])
        check(f'browser:{page_name}:adopted-sheets-supported', state['adoptedSheetsSupported'], state)
        if page_name == 'index.html':
            index_flow(page, base, errors, guard)
        ctx.close()


def index_flow(page, base, errors, guard):
    page.evaluate("() => document.getElementById('btnToggleSidebar').click()")
    page.wait_for_timeout(300)
    opened = page.evaluate("() => document.getElementById('walletSidebar').classList.contains('is-open')")
    check('index:module-executes-menu-toggles-sidebar', opened, 'sidebar did not open: module did not run')
    hint_cases = [('', 'neutral'), ('abcde', 'invalid'), ('abcdef', 'valid'),
                  ('a' * 256, 'valid'), ('a' * 257, 'invalid')]
    for value, expected in hint_cases:
        state = page.evaluate("""(v) => {
          const input = document.getElementById('newPassphrase');
          input.value = v;
          input.dispatchEvent(new Event('input'));
          return document.getElementById('newPassphraseHint').dataset.state;
        }""", value)
        check(f'hint:{len(value)}-chars:{expected}', state == expected, state)

    errors_before = len(errors)
    page.evaluate("""() => {
      const input = document.getElementById('newPassphrase');
      input.value = 'abcdef';
      input.dispatchEvent(new Event('input'));
      document.getElementById('createWalletForm').requestSubmit();
    }""")
    page.wait_for_timeout(2500)
    check('flow:create-wallet-under-guard:no-page-errors', len(errors) == errors_before, errors[errors_before:][:2])


def crypto_checks(browser, base):
    ctx = browser.new_context()
    page = ctx.new_page()
    page.goto(f'{base}/index.html', wait_until='load', timeout=30000)
    data = page.evaluate(CRYPTO_JS)
    check('crypto:exports', data['exports']['AuthChain'] == 'object'
          and all(data['exports'][k] == 'function' for k in data['exports'] if k != 'AuthChain'), data['exports'])
    check('crypto:passphrase-rules', data['isValid'] == {'empty': False, 'five': False, 'six': True,
          'spaces': True, 'max': True, 'over': False, 'emoji6': True}, data['isValid'])
    check('crypto:generate-requires-passphrase', data['generateNoPass'].startswith('error'), data['generateNoPass'])
    check('crypto:generate-rejects-5-chars', data['generateFive'].startswith('error'), data['generateFive'])
    check('crypto:generate-rejects-low-iterations', data['generateLowIter'].startswith('error'), data['generateLowIter'])
    check('crypto:record-version-1', data['recordVersion'] == 1, data['recordVersion'])
    check('crypto:record-iterations-300000', data['recordIterations'] == 300000, data['recordIterations'])
    check('crypto:record-has-no-plain-key', data['noPlainKey'])
    check('crypto:unlock-correct', data['unlockOk'] == 'ok', data['unlockOk'])
    check('crypto:unlock-wrong-fails', data['unlockWrong'].startswith('error'), data['unlockWrong'])
    check('crypto:unlock-rejects-low-iterations', data['unlockLowIter'].startswith('error'), data['unlockLowIter'])
    check('crypto:unlock-rejects-version-2', data['unlockBadVersion'].startswith('error'), data['unlockBadVersion'])
    check('crypto:reencrypt-keeps-version', data['reencryptVersion'] == 1, data['reencryptVersion'])
    check('crypto:reencrypt-new-passphrase-works', data['reencryptNewWorks'] == 'ok', data['reencryptNewWorks'])
    check('crypto:reencrypt-old-passphrase-fails', data['reencryptOldFails'].startswith('error'), data['reencryptOldFails'])
    check('crypto:reencrypt-same-identity', data['sameIdentity'])
    ctx.close()


def jsqr_check(browser, base):
    ctx = browser.new_context()
    page = ctx.new_page()
    page.goto(f'{base}/index.html', wait_until='load', timeout=30000)
    data = page.evaluate(JSQR_JS)
    check('jsqr:default-export-is-function', data['type'] == 'function', data['type'])
    check('jsqr:decodes-generated-qr', data['text'] == data['expected'], data['text'])
    ctx.close()


def print_check(browser, base):
    ctx = browser.new_context()
    page = ctx.new_page()
    page.goto(f'{base}/index.html', wait_until='load', timeout=30000)
    status = page.evaluate("async () => { const r = await fetch('/css/print.css'); return { status: r.status, text: await r.text() }; }")
    check('print:stylesheet-served', status['status'] == 200, status['status'])
    check('print:stylesheet-has-page-rule', '@page' in status['text'])
    ctx.close()


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def log_message(self, *args):
        pass


def main():
    static_checks()
    server = socketserver.ThreadingTCPServer(('127.0.0.1', 0), QuietHandler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{server.server_address[1]}'
    guard = NetworkGuard(stubs={PLUGGEDING_URL: pluggeding_stub()})
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            for section in (lambda: browser_pages(browser, base, guard),
                            lambda: crypto_checks(browser, base),
                            lambda: jsqr_check(browser, base),
                            lambda: print_check(browser, base)):
                try:
                    section()
                except Exception as exc:
                    check(f'section-error:{section.__name__ if hasattr(section, "__name__") else "section"}', False, repr(exc)[:300])
            browser.close()
    finally:
        server.shutdown()

    passed = sum(1 for _, ok, _ in results if ok)
    print(f'{passed} of {len(results)} checks passed')
    for name, ok, detail in results:
        if not ok:
            print(f'FAIL {name} -> {detail}')
    print(f'stubbed external modules: {len(guard.stubbed)}')
    for url in sorted(set(guard.stubbed)):
        print(f'  stubbed: {url[:120]}')
    print(f'blocked network attempts during browser checks: {len(guard.blocked)}')
    for url in sorted(set(guard.blocked)):
        print(f'  blocked: {url[:120]}')
    return 0 if passed == len(results) else 1


if __name__ == '__main__':
    sys.exit(main())
