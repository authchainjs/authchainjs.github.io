"""
@file tests/network_guard.py
@description Network guard for browser tests: refuses every request that leaves localhost, including HTTP, WebSocket, and WebRTC ICE servers, so tests can exercise the code without registering identities or touching the public network.
@license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
@copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
"""
from urllib.parse import urlparse

LOCAL_HOSTS = {'127.0.0.1', 'localhost'}

# Runs before any page script. Replaces RTCPeerConnection so that ICE servers outside localhost are removed,
# both at construction and in setConfiguration. Refused entries are recorded in window.__guardBlocked.
RTC_GUARD_JS = r"""
(() => {
  window.__guardBlocked = window.__guardBlocked || [];
  const Original = window.RTCPeerConnection;
  if (!Original) return;
  const isLocal = (url) => /^(stun|stuns|turn|turns):(localhost|127\.0\.0\.1)([:/?]|$)/.test(String(url));
  const filterServers = (servers) => (servers || []).map((server) => {
    const urls = [].concat(server.urls || []);
    const kept = urls.filter((url) => {
      if (isLocal(url)) return true;
      window.__guardBlocked.push('ice:' + url);
      return false;
    });
    return kept.length ? { ...server, urls: kept } : null;
  }).filter(Boolean);
  const Guarded = function RTCPeerConnection(config = {}, ...rest) {
    return new Original({ ...config, iceServers: filterServers(config.iceServers) }, ...rest);
  };
  Guarded.prototype = Original.prototype;
  Object.setPrototypeOf(Guarded, Original);
  const originalSet = Original.prototype.setConfiguration;
  if (originalSet) {
    Original.prototype.setConfiguration = function (config = {}) {
      return originalSet.call(this, { ...config, iceServers: filterServers(config.iceServers) });
    };
  }
  window.RTCPeerConnection = Guarded;
})();
"""


class NetworkGuard:
    """Records and refuses every request whose host is not localhost.

    `stubs` maps an exact external URL to a JavaScript body. Those responses are served by the guard,
    so the external module never leaves the test machine. They are recorded in `stubbed`.
    """

    def __init__(self, stubs=None):
        self.blocked = []
        self.stubs = dict(stubs or {})
        self.stubbed = []

    def is_local(self, url):
        parsed = urlparse(url)
        return parsed.scheme in ('data', 'blob') or parsed.hostname in LOCAL_HOSTS

    def _route_http(self, route):
        url = route.request.url
        if url in self.stubs:
            self.stubbed.append(url)
            route.fulfill(status=200, content_type='text/javascript', body=self.stubs[url])
        elif self.is_local(url):
            route.continue_()
        else:
            self.blocked.append(url)
            route.abort()

    def _route_ws(self, ws):
        if self.is_local(ws.url):
            ws.connect_to_server()
        else:
            self.blocked.append(ws.url)
            ws.close()

    def install(self, context):
        context.route('**/*', self._route_http)
        context.route_web_socket('**/*', self._route_ws)
        context.add_init_script(RTC_GUARD_JS)

    def rtc_blocked(self, page):
        return page.evaluate('() => window.__guardBlocked || []')
