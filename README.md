# AuthChainJS

AuthChainJS is a browser-based sovereign identity wallet and integration SDK. It provides self-custody identity keys, blockchain-backed identity registration and challenge-response authentication, scoped profile sharing, signed application actions, origin-scoped plugin authorization, and peer-to-peer messaging.

The repository contains the wallet portal (Identity Hub), authorization flow, browser SDK, wallet persistence layer, and WebRTC messenger.

## Architecture

[![Architecture diagram of authchainjs/authchainjs.github.io](https://gitdiagram.com/authchainjs/authchainjs.github.io/diagram.png)](https://gitdiagram.com/authchainjs/authchainjs.github.io?utm_source=readme&utm_medium=picture)

## Project structure

| Path | Responsibility |
| --- | --- |
| `index.html` | Wallet and Identity Hub interface, identity card, profile, settings, and installed plugins |
| `auth.html` | Wallet authorization, login, signed actions, plugin requests, and chat-invitation preference flow |
| `chat.html` | Peer-to-peer messenger interface and session lifecycle |
| `sdk/authchain.mjs` | Public host SDK (`AuthChain`) and lower-level cryptographic, signaling, and WebRTC client (`AuthChainClient`) |
| `wallet-store.mjs` | Wallet schema, validation, profile authorization, QR generation/cache, local persistence, and messenger IndexedDB access |
| `js/index.mjs`, `js/auth.mjs` | Page scripts for the portal index and the authorization page, loaded as modules |
| `css/authchain.css` | Page styles that were previously inline style attributes |
| `identity-hub.css` | Identity Hub and identity-card presentation |
| `styles.css`, `wallet.css` | Shared and wallet presentation styles |
| `chat/` | Messenger modules for state, networking, storage, media, calls, UI, dialogs, and emoji selection |
| `chat/main.mjs` | Messenger entry point and module initialization |
| `chat/network.mjs` | Signaling, peer connections, message delivery, encrypted media transfer, and read receipts |
| `chat/state.mjs` | Shared messenger state and conversation helpers |
| `chat/storage.mjs` | Encrypted message persistence, history hydration, and conversation storage operations |
| `chat/media.mjs` | Media capture, attachment handling, and media presentation |
| `chat/calls.mjs` | Authenticated voice/video call flow, call controls, ICE recovery, and call history |
| `chat/ui.mjs`, `chat/modals.mjs` | Conversation interface, contact list, dialogs, and interaction flows |
| `chat/emoji-picker.mjs`, `emojis-data.mjs` | Emoji picker interface, catalog, categories, and search data |
| `media/video-compressor.worker.mjs` | Background video compression when supported by the browser |
| `jsqr.mjs` | Third-party jsQR 1.4.0 QR decoder used as a fallback when native QR detection is unavailable or unsuccessful |
| `assets/audio/` | Local audio assets used for call notifications and call-state sounds |

The JavaScript embedded in the HTML pages is documented with comments near its functions. The standalone SDK and wallet store expose the reusable integration and persistence APIs.

## Requirements

AuthChainJS runs in a modern browser with the relevant Web Platform APIs:

- Web Crypto (`crypto.subtle`) for P-256 signatures, ECDH, PBKDF2, and AES-GCM.
- `fetch` and WebSocket for node HTTP APIs and signaling.
- `postMessage` and popup/window APIs for wallet authorization and cross-window communication.
- IndexedDB and localStorage for wallet, session, QR, and messenger persistence.
- WebRTC peer connections and data channels for peer-to-peer communication.
- Media capture and playback APIs for voice/video calls, audio recording, camera capture, and media previews.
- WebCodecs and Web Workers for the optional video-compression path; browsers without the required support use the available non-compression path.

The portal is hosted at [authchainjs.github.io](https://authchainjs.github.io/). A compatible AuthChainJS node must expose the HTTP endpoints and signaling WebSocket expected by the SDK.

## Add AuthChainJS to a website

Import the SDK module and initialize it after the host page has its target element:

```html
<button id="authchain-login" type="button">Connect wallet</button>
<script type="module">
    import { AuthChain } from "https://authchainjs.github.io/sdk/authchain.mjs";

    AuthChain.init({
        target: "#authchain-login",
        portalUrl: "https://authchainjs.github.io",
        nodes: ["https://your-authchain-node.example"],
        scopes: ["nickname", "avatar", "publicEmail", "links", "bio", "plugins"],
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

The `target` element becomes an authentication trigger. When no active session is available, the trigger starts the wallet login flow. After authentication, it opens the SDK identity popover.

### Initialization options

| Option | Type | Description |
| --- | --- | --- |
| `portalUrl` | `string` | Base URL of the wallet portal. Defaults to the portal root derived from the SDK module location (`import.meta.url`). |
| `nodes` | `string[]` | Ordered list of preferred node URLs. The built-in bootstrap node is retained as a fallback. |
| `serverUrl` | `string` | Legacy single-node option used when `nodes` is not provided. |
| `scopes` | `string[]` | Default profile scopes requested by `login()` when that call does not provide its own list. |
| `storageKey` | `string` | Host-side localStorage key used for the authenticated session. |
| `target` | `string\|Element` | CSS selector or DOM element used as the authentication trigger. |
| `pluginMode` | `'embedded'\|'headless'` | Controls plugin presentation. `embedded` lets the SDK render its plugin list; `headless` leaves plugin presentation to the host application. |
| `autoConnectUnread` | `boolean` | Enables or disables the background connection used to monitor unread-message counts. Enabled by default. |
| `onAuthChange` | `function` | Optional callback invoked with the current session during initialization and on later session changes. |
| `onUnreadChange` | `function` | Optional callback invoked with the current unread-message count and whenever that count changes. |

### Public host API

All methods below are properties of the `AuthChain` object exported by the SDK module. The SDK does not set any global.

| Method | Returns | Purpose |
| --- | --- | --- |
| `init(options)` | `object|null` | Configure the SDK, restore the session, and bind the optional trigger element. |
| `getSession()` | `object|null` | Read the current authenticated session. |
| `onAuthChange(callback)` | `() => boolean` | Subscribe to session changes; returns an unsubscribe function. |
| `login({scopes})` | `Promise<session>` | Start the wallet login flow and request profile scopes. |
| `managePlugins()` | `Promise<session>` | Reopen the wallet to manage plugin permissions for the current origin. |
| `logout()` | `void` | Clear the host session and close SDK-owned popovers and messenger UI. |
| `signAction(payload, {reason})` | `Promise<object>` | Ask the wallet owner to approve and sign application-defined data. |
| `requestPluginInstall(descriptor)` | `Promise<object>` | Ask the wallet to approve and store a plugin descriptor. |
| `openPlugin(pluginId)` | `Promise<object>` | Open an authorized plugin through the Pluggeding SDK. |
| `clearPluginStorage(options)` | `Promise<boolean>` | Ask for confirmation, then permanently delete this website's Pluggeding database and authorized plugin list. Resolves to `false` if cancelled, or `true` after deletion and a page reload is requested. |
| `openChat(targetId, options)` | `Promise<HTMLIFrameElement\|Window>` | Open the messenger as an embedded widget or separate window, optionally targeting a conversation. |
| `closeChat(options)` | `void` | Hide or destroy the embedded messenger. |
| `getUnreadCount()` | `number` | Return the current unread-message count. |
| `onUnreadChange(callback)` | `() => boolean` | Subscribe to unread-count changes; returns an unsubscribe function. |
| `setChatInvitePermission(enabled)` | `Promise<object>` | Ask the wallet to save the user's preference for receiving chat invitations from authorized host sites. |
| `openWallet()` | `Window|null` | Open the wallet portal. |
| `resolveNode(preferred)` | `Promise<string>` | Resolve a responsive node from the configured candidates. |
| `verifySignedData(serverUrl, data)` | `Promise<object>` | Fetch an identity public key and verify a payload signature. |

### Example: login and logout

```js
const session = await AuthChain.login({
    scopes: ["nickname", "avatar", "bio"]
});

console.log(session.id);
console.log(session.profile.nickname);

// Later:
AuthChain.logout();
```

### Example: subscribe to authentication and unread-count changes

```js
const unsubscribeAuth = AuthChain.onAuthChange(session => {
    updateApplicationUI(session);
});

const unsubscribeUnread = AuthChain.onUnreadChange(count => {
    updateUnreadBadge(count);
});

// Call when the integration no longer needs updates:
unsubscribeAuth();
unsubscribeUnread();
```

## Profile scopes

The authorization flow lets the user approve the profile fields shared with the requesting origin. The recognized scopes are:

| Scope | Shared value |
| --- | --- |
| `nickname` | Profile nickname |
| `avatar` | Avatar URL or supported image data URL |
| `publicEmail` | Public profile email |
| `links` | Website, GitHub, and social links |
| `bio` | Profile biography |
| `plugins` | Selected plugin descriptors and granted permission strings |

Only the selected scopes are included in the signed profile package. Plugin manifests and granted permission strings are included only when the `plugins` scope is granted.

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

## Plugin authorization and integration

Plugin authorization is controlled by the wallet and scoped to the requesting origin:

1. The host requests the `plugins` scope during login, or calls `AuthChain.managePlugins()` later.
2. The wallet lists the plugins available in the user's Pluggeding catalog.
3. The user selects which plugin entries and permission strings to share with the requesting origin.
4. The wallet includes the selected plugin keys, manifests, and granted permission strings in its signed profile package.
5. The host SDK stores the verified plugin list in the host session and exposes authorized plugin actions.

The host can request an installation with `AuthChain.requestPluginInstall(pluginDescriptor)`. The wallet displays the descriptor and saves it only after user approval. An authorized plugin can be opened with `AuthChain.openPlugin(pluginId)`.

`pluginMode: 'embedded'` lets the SDK render the plugin list in its identity popover. `pluginMode: 'headless'` leaves plugin presentation to the host application while retaining the SDK's authorization and plugin-opening integration.

Removing a plugin from a host-side view does not remove it from the global catalog or silently change another website's authorization. Plugin availability and permissions remain subject to wallet approval.

### Clearing plugin storage

`AuthChain.clearPluginStorage(options)` displays a confirmation dialog before deleting the Pluggeding database used by this website and clearing its authorized plugin list. The optional `options` object accepts a `translations` object to customize the dialog text. Supported string properties are `title`, `description`, `cancel`, and `confirm`. Each property can be supplied independently; missing, blank, or non-string values use the default English text.

```js
await AuthChain.clearPluginStorage({
    translations: {
        title: "Clear plugin storage?",
        description: "This will permanently delete all plugin data and remove all authorized plugins from this website.",
        cancel: "Cancel",
        confirm: "Clear storage"
    }
});
```

The method returns `false` when the user cancels. After confirmation, it clears the host session's authorized plugin list, deletes the Pluggeding database, requests a page reload, and resolves to `true` when the deletion completes. If the Pluggeding SDK cannot be loaded or the database deletion fails, the promise rejects.

## Messenger integration

```js
// Open the embedded messenger:
const messengerFrame = await AuthChain.openChat();

// Open a conversation directly:
await AuthChain.openChat(peerIdentityId);

// Request a separate popup window:
await AuthChain.openChat(peerIdentityId, { popup: true });
```

`openChat()` requires an active host SDK session. The messenger then performs its wallet/storage access flow and checks the authorization associated with the requesting origin before loading the user's conversations. Depending on the options and browser capabilities, the messenger can run embedded or in a separate window. Applications should call `openChat()` from a user action and handle its returned Promise.

The host can use `getUnreadCount()` and `onUnreadChange()` to display unread-message indicators. The `autoConnectUnread` option controls the SDK's background unread-count monitoring.

Users can control whether an authorized host may request permission to send chat invitations. The host can request a preference change with `setChatInvitePermission(enabled)`; the wallet presents the request and saves the user's choice.

## Wallet, Identity Hub, and QR codes

The wallet portal includes the Identity Hub, which presents the user's identity and profile, account settings, and installed plugins. The identity card has two faces: one presents identity information and a chat-invitation QR code, while the other presents a QR code containing a digitally signed identity payload.

Chat-invitation QR data and the signed identity-card QR payload are cached in the wallet's IndexedDB database and can be regenerated when needed. The invitation QR view supports an enlarged presentation and copying the invitation link.

QR generation is implemented by the wallet store. QR decoding first uses the browser's native `BarcodeDetector` API when available; the bundled third-party `jsQR` decoder is used as a fallback when native detection is unavailable or cannot decode the QR code.

## Lower-level cryptographic client

The `AuthChainClient` class is exported by the SDK module for integrations that need lower-level operations. Its static methods include:

- `sha256Hex(input)`
- `generateKeyPair({passphrase, iterations})`
- `unlockKeyBundle(encryptedPrivateKey, passphrase)`
- `unlockPrivateKey(encryptedPrivateKey, passphrase)`
- `reencryptPrivateKey(encryptedPrivateKey, currentPassphrase, newPassphrase)`
- `importKeyPair({publicKeyJwk, privateKeyJwk})`
- `signChallenge(privateKey, challengeText)`
- `signPayload(privateKey, payload)`
- `verifyPayload(publicKeyXY, payload, signatureB64u)`
- `deriveSharedAesKey(myPrivateKeyJwk, peerPublicXY)`
- `encryptE2EE({myPrivateKeyJwk, mySigningKey, peerPublicKey, data})`
- `decryptE2EE({myPrivateKeyJwk, peerPublicKey, envelope, asBytes})`
- `solveRegistrationProof({salt, difficulty, x, y, privateKey})`

`generateKeyPair` requires a `passphrase` of 6 to 256 characters and rejects an `iterations` value below 300000, which is also the default. The returned `encryptedPrivateKey` record carries `version: 1`. The returned `privateKeyJwk` is intended only for in-memory use and must not be persisted unencrypted.

Instance methods cover identity registration, blockchain challenge-response login, signaling connection management, presence, call signaling, room announcements, peer connections, data transfer, and disconnect. Their signatures and parameter behavior are documented inline in `sdk/authchain.mjs`.

#### Constructor options

`new AuthChainClient(options)` accepts `iceServers`, an array of `RTCIceServer` entries used as the base ICE configuration. When it is omitted, the client uses the built-in STUN servers. TURN credentials issued by the TURN Worker are merged into this list when a peer connection is created. The SDK does not read ICE servers from any global variable.

`turnCredentialsUrl` sets the endpoint that issues short-lived TURN credentials. It defaults to the AuthChainJS TURN Worker (`https://worker-turn.dib.workers.dev/credentials`). The endpoint receives a signed request from the identity and must return an `iceServers` array and an `expiresAt` timestamp in milliseconds.

```js
import { AuthChainClient } from "https://authchainjs.github.io/sdk/authchain.mjs";

const client = new AuthChainClient({
    serverUrl: "https://your-authchain-node.example",
    iceServers: [{ urls: "stun:stun.example.com:3478" }]
});
```

## Messenger architecture and features

The messenger uses a signaling service to discover peers and exchange connection-negotiation messages. WebRTC establishes peer-to-peer connections; the data channel carries chat messages and file-transfer data. The signaling service coordinates discovery and negotiation rather than acting as the application-message transport.

### Messaging

- Persistent one-to-one conversations and local message history.
- Message delivery/read state and unread-message indicators.
- Replies, forwarding, pinned messages, and emoji reactions.
- Typing and presence indicators.
- Contact and conversation management.

### Media and files

- Image, video, audio, and document attachments.
- Audio recording and camera-based photo capture.
- Media previews and conversation media/file browsing.
- Binary transfer in authenticated blocks for large media.
- Optional video compression using WebCodecs in a Web Worker when supported by the browser.

### Voice and video calls

- Peer-to-peer voice and video calls.
- Incoming-call preview and local camera preview.
- Accepting a video call with or without enabling the local camera.
- Microphone and camera controls, including device selection.
- Upgrading an active voice call to video.
- Call history and call-state notifications.
- ICE connection-state handling and recovery attempts.

## Cryptography and security

AuthChainJS uses the browser Web Crypto API for identity and messaging cryptography:

- ECDSA P-256 identity keys for signatures and identity proofs.
- ECDH P-256 for deriving conversation-shared encryption keys.
- AES-256-GCM for authenticated encryption of application message content and media data.
- PBKDF2 with SHA-256 to derive a key that protects the locally stored private-key record with AES-GCM.
- Signed message envelopes and authenticated encrypted binary/block-transfer formats.

### Passphrase and key-record policy

Wallet passphrases must contain 6 to 256 characters, counted as Unicode code points. No composition rules apply, and spaces are allowed. The rule is enforced by the SDK and by the wallet store, not only by the interface.

Encrypted private-key records must have `version: 1` and at least 300000 PBKDF2 iterations. Records with any other version, or with fewer iterations, are rejected when they are read. The wallet does not migrate such records.

Message content is encrypted on the client before it is sent through the peer data channel. The receiving client verifies and decrypts the envelope. Large media is encrypted and transferred in blocks, with metadata bound to the transfer and ciphertext integrity checked by the receiver.

Conversation history is also encrypted before it is persisted locally. The storage layer uses the existing shared key for the corresponding conversation and a unique random IV for each stored encrypted record; content is decrypted when the history is assembled. Call-history entries are stored as call metadata and are not the same encrypted message-content records.

Voice and video media use the browser's WebRTC media transport security. This is distinct from the application-level encryption used for chat messages and file payloads; the two mechanisms should not be treated as interchangeable.

## WebRTC connectivity: STUN, TURN, and recovery

The low-level client accepts a custom `iceServers` configuration. When no custom list is supplied, it starts with public STUN endpoints from Google and Cloudflare. TURN configuration can be supplied through the client options and is refreshed through the configured TURN-credential service when applicable.

TURN credentials are temporary and cached locally with their expiration information so that valid credentials can be reused. WebRTC connection-state handling attempts recovery when an ICE or peer connection becomes disconnected or fails. Signaling reconnection is handled separately from the peer-to-peer connection.

## Wallet storage layer

The portal exposes `WalletStore` for its own pages and integrations that intentionally share the same wallet storage context. It provides:

- Wallet creation, loading, normalization, and persistence.
- Node URL, HTTP URL, avatar, media, and text sanitization.
- Per-origin authorization lookup and persistence.
- Scope-filtered profile construction and signed profile packages.
- Short-lived cached signing/session data.
- TURN credential caching with expiration.
- QR-code generation and per-identity QR payload caching.
- Messenger outbox, message, session, and media-chunk persistence.
- A storage-backend adapter for compatible localStorage and IndexedDB implementations.
- `clearStorage()` to remove AuthChainJS wallet and messenger keys from the configured localStorage backend and delete the messenger IndexedDB database.

The messenger database is named `authchain_messenger_db` and uses IndexedDB version 1. It contains these object stores:

| Object store | Purpose |
| --- | --- |
| `outbox` | Outgoing messages waiting for delivery. |
| `messages` | Persisted conversation messages and encrypted message content. |
| `session` | Messenger session records and cached temporary TURN credentials. |
| `wallet_qr` | Cached chat-invitation QR codes and signed identity-card QR payloads. |
| `media_chunks` | Persisted chunks used by large media transfers. |
| `backbones` | Discovered federation signaling backbone nodes used for rotation and failover. |

The wallet record itself is stored separately in localStorage. Temporary TURN credentials are cached in the IndexedDB `session` store under identity-specific keys with an expiration safety buffer, and are automatically removed when the database is deleted. The private identity key is stored as an encrypted record. The cached signing key has its own lifecycle, described in the session section below.

## Network bootstrap and federation backbones

The wallet uses this built-in bootstrap node when no other active node is available:

```text
https://97s4dzv5yo59-production-t3m1ce63.us-central1.suga.run
```

The wallet stores discovered federation backbone URLs in the `backbones` object store in its IndexedDB database. The active node is tried first; saved backbone URLs are available as sequential alternatives when a node cannot complete the required operation. The connected node's health and federation peer information are used to discover and save additional backbone records.

## Verifying an imported wallet backup

Importing a backup requires its passphrase. The wallet first decrypts the encrypted private-key bundle and checks that the recovered public-key coordinates match the identity recorded in the backup. It then verifies that the identity is registered and can authenticate against the AuthChainJS blockchain:

1. The wallet tries the currently active node (or the built-in bootstrap node when there is no active node).
2. If that node cannot complete challenge-response authentication, the wallet tries the saved backbone URLs from IndexedDB one at a time.
3. Each attempt uses the backup identity ID, block number, public-key coordinates, and decrypted signing key. The returned authentication result must match the backup identity.
4. The process stops at the first successful match. If no node verifies the identity, import is rejected with the generic message `Falha ao verificar a carteira.`

A failed verification does not replace the existing wallet or clear its stored data. Only after successful verification does the wallet clear the previous QR/session cache, save the imported wallet, and cache its unlocked signing keys for the active session.

## Session duration and key cache

After unlocking, the wallet caches the signing key so that the portal pages and the messenger can use it without asking for the passphrase again. The cache is kept in the messenger IndexedDB `session` store, because pages on the same origin do not share memory or `sessionStorage`.

- The session duration is 6, 12, or 48 hours, set in Settings. The default is 12 hours.
- The expiry time is fixed when the session is unlocked. Activity does not extend it.
- Changing the duration in Settings restarts the active session from that moment with the new duration. No passphrase is requested. If the session has already expired, the new value applies at the next unlock.
- The cached key is encrypted with an AES-256-GCM wrapping key created as non-extractable and stored in the same database. This prevents export of the raw key, but any script running on the same origin can use that wrapping key to decrypt the cached record while the session is valid. Cross-site scripting on the portal origin should be treated as compromise of an active session.
- Expired session records are removed when a page loads and when they are read.

## Authorization handshake

The host SDK and wallet authorization page communicate through `window.postMessage`. The implementation validates the popup origin and popup window reference before accepting messages.

For login and plugin authorization, the high-level sequence is:

1. The host opens `auth.html` with the requesting origin, selected scopes, and preferred node.
2. The wallet identifies the requesting origin and presents the relevant approval interface.
3. After user approval, the wallet provides the identity and node information needed for authentication.
4. The host obtains a one-time authentication challenge from the node.
5. The wallet signs the challenge with the identity private key.
6. The host submits the signature to the node for verification.
7. The wallet returns a signed profile package. The host verifies its signature and checks that the package origin and identity match the current request.
8. The SDK stores the verified session and notifies authentication listeners.

The popup protocol includes message types for readiness, identity exchange, challenge signing, login completion, signed actions, plugin requests/results, preference changes, cancellation, and errors. The exact message constants are defined in `sdk/authchain.mjs` and the wallet authorization page.

## Development notes

- Keep host-site integration on the host side and wallet approval UI inside the AuthChainJS portal.
- Use HTTPS in production so browser cryptographic, storage, and media APIs are available.
- Supply node URLs through SDK initialization instead of duplicating node configuration in host applications.
- Do not treat a profile received through a host message as trusted until its signature, origin, and identity have been verified.
- Do not generate or store identity keys without a passphrase. `generateKeyPair` requires one, and integrations must not persist the `privateKeyJwk` it returns.
- The implementation is browser-first and does not currently provide a package-manager build or TypeScript declaration bundle.

## Related Projects

- **[Pluggeding](https://github.com/Pluggeding/pluggeding.github.io)** — A plugin management system integrated with the AuthChainJS SDK. It allows the platform to discover, authorize, and run plugins while preserving execution isolation and user-controlled permissions.

- **[AuthChainJS Signaling](https://github.com/authchainjs/signaling)** — The server responsible for identity authentication, online presence, and WebRTC signaling. It also maintains the blockchain identity ledger and participates in the federated network by synchronizing blocks and relaying events between nodes.

## Third-party software and licenses

AuthChainJS application code is distributed under the MIT License. Third-party components bundled with or used by the project retain their own licenses and are not relicensed under the AuthChainJS MIT License.

### jsQR 1.4.0

AuthChainJS includes [jsQR](https://github.com/cozmo/jsQR), a QR Code decoding library by Cosmo Wolfe and contributors. It is used as a fallback decoder when the browser's native `BarcodeDetector` API is unavailable or cannot decode a QR code.

jsQR is distributed under the **Apache License, Version 2.0**. Its source code and license are available at [github.com/cozmo/jsQR](https://github.com/cozmo/jsQR) and [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0). The bundled `jsqr.mjs` file retains its third-party license and copyright notice. This component is not covered by the AuthChainJS MIT License.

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
