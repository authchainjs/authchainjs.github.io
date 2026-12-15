# AuthChainJS

AuthChainJS is a browser-based identity wallet and integration SDK. It provides blockchain-backed identity registration and challenge-response authentication, scoped profile sharing, signed application actions, plugin authorization, and peer-to-peer messaging.

The repository contains the wallet portal, the authorization popup, the messenger, the browser SDK, and the wallet persistence layer.

## Project structure

| Path | Responsibility |
| --- | --- |
| `index.html` | Wallet interface: identity profile, account settings, and installed plugins |
| `auth.html` | Wallet-side authorization popup for login, signing, and plugin operations |
| `chat.html` | Peer-to-peer messenger interface and session lifecycle |
| `sdk/authchain.js` | Public host SDK (`AuthChain`) and lower-level cryptographic/signaling client (`AuthChainClient`) |
| `wallet-store.js` | Wallet schema, input normalization, profile packaging, local persistence, and messenger IndexedDB stores |
| `emojis-data.js` | Lazy-loaded emoji picker catalog and search metadata |
| `styles.css`, `wallet.css` | Shared, wallet, and portal presentation styles |

The JavaScript embedded in the HTML pages is documented with JSDoc near its functions. The standalone SDK and wallet store expose the reusable integration and persistence APIs.

## Requirements

AuthChainJS runs in a modern browser with the relevant Web Platform APIs:

- Web Crypto (`crypto.subtle`) for P-256 signatures, ECDH, PBKDF2, and AES-GCM.
- `fetch` and WebSocket for node HTTP APIs and signaling.
- `postMessage` and popup windows for the wallet authorization handshake.
- IndexedDB and localStorage for wallet/session and messenger persistence.
- WebRTC data channels for peer-to-peer data transport.
- Media APIs are required only for the corresponding audio/video messaging features.

The portal is hosted at [authchainjs.github.io](https://authchainjs.github.io/). A compatible AuthChainJS node must expose the HTTP endpoints and signaling WebSocket expected by the SDK.

## Add AuthChainJS to a website

Load the browser SDK and initialize it after the host page has its target element:

```html
<script src="https://authchainjs.github.io/sdk/authchain.js"></script>
<button id="authchain-login" type="button">Connect wallet</button>
<script>
    AuthChain.init({
        target: "#authchain-login",
        portalUrl: "https://authchainjs.github.io",
        nodes: ["https://your-authchain-node.example"],
        scopes: ["nickname", "avatar", "publicEmail", "links", "plugins"],
        onAuthChange(session) {
            if (session) {
                console.log("Authenticated identity:", session.id);
            } else {
                console.log("No authenticated identity");
            }
        }
    });
</script>
```

The `target` element becomes an authentication trigger. When the user has no active session, clicking it opens the wallet authorization popup. After authentication, clicking it toggles the SDK identity popover.

### Initialization options

| Option | Type | Description |
| --- | --- | --- |
| `portalUrl` | `string` | Base URL of the wallet portal. Defaults to the portal URL inferred from the loaded SDK script, or the official portal URL. |
| `nodes` | `string[]` | Ordered list of preferred node URLs. The built-in bootstrap node is also retained as a fallback. |
| `serverUrl` | `string` | Legacy single-node option used when `nodes` is not provided. |
| `scopes` | `string[]` | Profile scopes requested by `login()` when that call does not supply its own list. |
| `storageKey` | `string` | Host-side localStorage key used for the authenticated session. |
| `target` | `string\|Element` | CSS selector or DOM element used as the authentication trigger. |
| `onAuthChange` | `function` | Optional callback invoked with the current session during initialization and on later session changes. |

### Public host API

All methods below are exposed on the global `AuthChain` object.

| Method | Returns | Purpose |
| --- | --- | --- |
| `init(options)` | `object|null` | Configure the SDK, restore the session, and bind the optional trigger element. |
| `getSession()` | `object|null` | Read the current authenticated session. |
| `onAuthChange(callback)` | `() => boolean` | Subscribe to session changes; returns an unsubscribe function. |
| `login({scopes})` | `Promise<session>` | Start the wallet popup flow and request profile scopes. |
| `managePlugins()` | `Promise<session>` | Reopen the wallet to add or restore plugin permissions incrementally. |
| `logout()` | `void` | Clear the host session and close SDK-owned popovers and messenger UI. |
| `signAction(payload, {reason})` | `Promise<object>` | Ask the wallet to sign application-defined data. |
| `requestPluginInstall(descriptor)` | `Promise<object>` | Ask the wallet to approve and store a plugin descriptor. |
| `openChat(targetId, options)` | `Promise<HTMLIFrameElement\|Window>` | Verify the host authorization in the wallet, then open the messenger as an embedded widget or popup. |
| `closeChat(options)` | `void` | Hide or destroy the embedded messenger. |
| `openWallet()` | `Window|null` | Open the wallet portal. |
| `resolveNode(preferred)` | `Promise<string>` | Resolve a responsive node from the configured candidates. |
| `verifySignedData(serverUrl, data)` | `Promise<object>` | Fetch an identity public key and verify a payload signature. |

### Example: login and logout

```js
const session = await AuthChain.login({
    scopes: ["nickname", "avatar"]
});

console.log(session.id);
console.log(session.profile.nickname);

// Later:
AuthChain.logout();
```

### Example: subscribe to authentication changes

```js
const unsubscribe = AuthChain.onAuthChange(session => {
    updateApplicationUI(session);
});

// Call when the integration no longer needs updates:
unsubscribe();
```

## Profile scopes

The authorization popup lets the user approve the profile fields shared with the requesting origin. The recognized scopes are:

| Scope | Shared value |
| --- | --- |
| `nickname` | Profile nickname |
| `avatar` | Avatar URL or supported image data URL |
| `publicEmail` | Public profile email |
| `links` | Website, GitHub, and social links |
| `plugins` | The selected plugin descriptors and granted permission strings |

Only the selected scopes are included in the signed profile package. Plugin manifests are included only when the `plugins` scope is granted.

## Sign application data

Use `signAction` when an application needs the wallet owner to approve a specific payload:

```js
const result = await AuthChain.signAction(
    { action: "publish", documentId: "doc-123" },
    { reason: "Approve publishing this document" }
);

console.log(result.id);
console.log(result.payloadText);
console.log(result.signature);
```

The wallet displays the payload and reason, then signs the serialized payload with the identity's ECDSA P-256 private key. The result also includes a signed profile package for the requesting origin.

## Verify signed data

```js
const verification = await AuthChain.verifySignedData(
    "https://your-authchain-node.example",
    {
        id: signerIdentityId,
        payload: originalPayload,
        signature: signatureFromSigner
    }
);

if (!verification.valid) {
    throw new Error(verification.error || "Signature verification failed");
}
```

The payload supplied for verification must have the same representation used when it was signed. Non-string payloads are serialized with `JSON.stringify`.

## Plugin authorization

Plugin authorization is origin-scoped and wallet-controlled:

1. The host requests the `plugins` scope during login, or calls `AuthChain.managePlugins()` later.
2. The wallet lists the plugins installed in the user's Pluggeding catalog.
3. The user selects which plugin entries to share with the requesting origin.
4. The wallet includes the selected plugin keys, manifests, and granted permission strings in its signed profile package.
5. The host SDK stores the verified plugin list in the host session and exposes plugin actions in its identity popover.

The host can request a plugin installation with `AuthChain.requestPluginInstall(pluginDescriptor)`. The wallet displays the descriptor and saves it only after user approval.

Removing a plugin from the host popover removes it from that website's local authorized/installed view through the Pluggeding SDK. It does not remove the plugin from the global catalog or silently change another website's authorization.

## Messenger integration

```js
// Open the embedded messenger after the wallet confirms this host is authorized:
const messengerFrame = await AuthChain.openChat();

// Open a conversation directly:
await AuthChain.openChat(peerIdentityId);

// Force a separate popup window:
await AuthChain.openChat(peerIdentityId, { popup: true });

`openChat()` requires an active host SDK session and checks the requesting origin's current authorization in the wallet before showing or opening the messenger. The wallet check uses a brief popup; when popup mode is requested, that same window is redirected to the messenger after authorization succeeds. If the wallet reports that authorization is missing or revoked, the SDK clears the host session. If the check cannot complete (for example, because the popup is blocked or closed), the call rejects without clearing the session. Applications should therefore call `openChat()` from a user action and use `await` or handle its returned Promise.

The messenger uses the signaling service to discover peers and negotiate WebRTC data channels. Message content is encrypted on the client using ECDH P-256-derived AES-256-GCM keys and authenticated with ECDSA signatures. The signaling service coordinates connections; the peer data channel carries the application messages.

## Lower-level cryptographic client

The global `AuthChainClient` class is available for integrations that need lower-level operations. Its static methods include:

- `sha256Hex(input)`
- `generateKeyPair({passphrase, iterations})`
- `unlockKeyBundle(encryptedPrivateKey, passphrase)`
- `unlockPrivateKey(encryptedPrivateKey, passphrase)`
- `importKeyPair({publicKeyJwk, privateKeyJwk})`
- `signChallenge(privateKey, challengeText)`
- `signPayload(privateKey, payload)`
- `verifyPayload(publicKeyXY, payload, signatureB64u)`
- `deriveSharedAesKey(myPrivateKeyJwk, peerPublicXY)`
- `encryptE2EE({myPrivateKeyJwk, mySigningKey, peerPublicKey, data})`
- `decryptE2EE({myPrivateKeyJwk, peerPublicKey, envelope, asBytes})`
- `solveRegistrationProof({salt, difficulty, x, y, privateKey})`

Instance methods cover public-key registration, blockchain challenge-response login, signaling connection management, presence, call signaling, room announcements, peer connections, data transfer, and disconnect. Their signatures and parameter behavior are documented inline in `sdk/authchain.js`.

## Wallet storage layer

The portal exposes `WalletStore` for its own pages and integrations that intentionally share the same wallet storage context. It provides:

- Wallet creation, loading, normalization, and persistence.
- Node URL, HTTP URL, avatar, media, and text sanitization.
- Per-origin authorization lookup and persistence.
- Scope-filtered profile construction and signed profile packages.
- Short-lived cached signing keys in IndexedDB.
- Messenger outbox and message persistence.

The canonical wallet record contains a version, node list, public identity metadata, encrypted private-key record, profile, settings, contacts, plugins, and per-origin host authorizations. The private key is stored encrypted; session caching is separate and time-limited.

The messenger IndexedDB database contains `outbox`, `messages`, and `session` object stores. The outbox is keyed by `msgId` and indexed by `toId`; messages are keyed by `msgId` and indexed by `peerId`.

## Authorization handshake overview

The host SDK and wallet popup communicate through `window.postMessage`. The implementation validates both the popup origin and the popup window reference before accepting messages.

For login and plugin authorization, the high-level sequence is:

1. The host opens `auth.html` with the requesting origin, selected scopes, and preferred node.
2. The wallet replies that the popup is ready and returns the wallet identity and node URL after user approval.
3. The host requests a one-time authentication challenge from the node.
4. The wallet signs the challenge with the identity private key.
5. The host submits the signature to the node for verification.
6. The wallet also returns a signed profile package. The host verifies that signature and checks that the package origin and identity match the current request.
7. The SDK stores the verified session and notifies authentication listeners.

The popup uses the message types `AUTHCHAIN_POPUP_READY`, `AUTHCHAIN_IDENTITY_READY`, `AUTHCHAIN_SIGN_CHALLENGE`, `AUTHCHAIN_LOGIN_SIGNED`, `AUTHCHAIN_SIGN_REQUEST`, `AUTHCHAIN_ACTION_SIGNED`, `AUTHCHAIN_PLUGIN_REQUEST`, `AUTHCHAIN_PLUGIN_RESULT`, `AUTHCHAIN_CANCELLED`, and `AUTHCHAIN_ERROR`.

## Development notes

- Keep the host integration on the host side and wallet approval UI inside the AuthChainJS portal.
- Use HTTPS in production so browser cryptographic and media APIs are available.
- Supply node URLs through SDK initialization instead of duplicating node configuration in host applications.
- Do not treat a profile received from a host message as trusted until its signature, origin, and identity have been verified.
- The implementation is browser-first and does not currently provide a package-manager build or TypeScript declaration bundle.

## License

MIT License

Copyright (c) 2018 - 2026 Lauro Moraes [[AKA Subversivo58]](https://github.com/subversivo58)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.