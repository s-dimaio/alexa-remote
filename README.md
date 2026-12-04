# @s-dimaio/alexa-remote

[![CI](https://github.com/s-dimaio/alexa-remote/actions/workflows/ci.yml/badge.svg)](https://github.com/s-dimaio/alexa-remote/actions/workflows/ci.yml)

Node.js library to remote control Amazon Echo / Alexa devices and handle OAuth2 PKCE cookie authentication via a unified, self-contained package.

## Disclaimer
**All product and company names or logos are trademarks™ or registered® trademarks of their respective holders. Use of them does not imply any affiliation with or endorsement by them or any associated subsidiaries! This personal project is maintained in spare time and has no business goal.**
**ALEXA is a trademark of AMAZON TECHNOLOGIES, INC.**

## Origin & Credits
This repository is an independent hard fork maintained by **Simone Di Maio** (`@s-dimaio`), unifying and extending two upstream MIT-licensed libraries created and maintained by **Apollon77**:
- **Forked from [Apollon77/alexa-remote](https://github.com/Apollon77/alexa-remote)** at **`v8.1.0`** (originally based on the initial work by **soef** and **bbindreiter**).
- **Forked from [Apollon77/alexa-cookie](https://github.com/Apollon77/alexa-cookie)** at **`v5.0.5`** (integrated internally under [`lib/alexa-cookie/`](lib/alexa-cookie/)).

A huge thank you to **Apollon77**, **soef**, **bbindreiter**, **mgeramb**, and all community contributors, as well as the foundational projects:
- [Amazon Alexa Remote Control](http://blog.loetzimmer.de/2017/10/amazon-alexa-hort-auf-die-shell-echo.html) (PLAIN shell)
- [alexa-remote-control](https://github.com/thorsten-gehrig/alexa-remote-control)
- [OpenHAB Amazon Echo Control Addon](https://github.com/openhab/openhab2-addons)

All original MIT copyright notices and attributions are preserved in [`LICENSE`](LICENSE).

## Project Structure

The codebase keeps remote control and cookie authentication cleanly separated within a single package:

```text
.
├── alexa-remote.js               # Core AlexaRemote client (REST/GraphQL APIs, sequences, activity queue)
├── alexa-remote.d.ts             # TypeScript declarations for @s-dimaio/alexa-remote
├── alexa-http2push.js            # Persistent HTTP/2 Push directives stream client
├── alexa-wsmqtt.js               # Legacy WebSocket/MQTT gateway
├── example/
│   └── example.js                # AlexaRemote usage example
└── lib/
    └── alexa-cookie/             # Isolated OAuth2 PKCE login proxy & cookie/CSRF subsystem
        ├── alexa-cookie.js       # Cookie generation, token exchange, and refresh engine
        ├── lib/
        │   └── proxy.js          # Local Express HTTP proxy interceptor for Amazon login
        ├── example/              # Standalone cookie generation & refresh examples
        └── test/                 # Automated unit test suite (run-tests.js)
```

## Installation & Usage

Install directly from GitHub pinning an immutable release tag in `package.json`:

```json
{
  "dependencies": {
    "@s-dimaio/alexa-remote": "git+https://github.com/s-dimaio/alexa-remote.git#v1.0.0"
  }
}
```

Basic usage:

```js
const Alexa = require('@s-dimaio/alexa-remote');
const alexa = new Alexa();

alexa.on('cookie', (cookie, csrf, macDms) => {
    // Persist alexa.cookieData / formerRegistrationData for subsequent starts
});

alexa.init({
    cookie: savedCookieData,
    proxyOnly: true,
    proxyOwnIp: '192.168.1.10',
    proxyPort: 3001,
    usePushConnection: true
}, (err) => {
    if (err) {
        console.error('Initialization failed:', err);
    }
});
```

See [`example/example.js`](example/example.js) and [`lib/alexa-cookie/example/`](lib/alexa-cookie/example/) for full examples.

## Troubleshooting

### Issues when getting the cookie and tokens initially
- If you still use the E-Mail or SMS based 2FA flow, update the 2FA/OTP method in your Amazon account settings to an authenticator app (TOTP).
- If you open the Proxy URL from a mobile device where the Amazon Alexa App is installed, Amazon might intercept the redirect and open the app instead of completing the proxy login. Use a desktop browser or a device without the Alexa App installed.
- The `proxyOwnIp` setting **must** match the exact IP/hostname used in your browser to reach the proxy URL.

### Push Connections do not connect
If the HTTP/2 push connection fails to establish due to stale device registration state:
1. Delete persisted `cookie`, `formerRegistrationData`, and `macDms` from your application storage.
2. Check if `node_modules/@s-dimaio/alexa-remote/lib/alexa-cookie/lib/formerDataStore.json` exists and delete it.
3. Re-authenticate via the local login proxy.

## Testing

Run the integrated cookie and proxy unit test suite:

```bash
npm test
```

## Changelog

### 1.0.0 (2026-12-04)
- **Unified hard fork (`@s-dimaio/alexa-remote`)**: integrated `alexa-cookie` as an isolated internal subsystem (`lib/alexa-cookie/`) with independent SemVer starting at `1.0.0` (forked from `Apollon77/alexa-remote v8.1.0` and `Apollon77/alexa-cookie v5.0.5`).
- **OAuth2 Proxy & Registration Hardening**: prevented HTTPS upgrade loops on local HTTP login proxy (`autoRewrite`, `protocolRewrite: 'http'`, HSTS/CSP `upgrade-insecure-requests` stripping, case-insensitive `Secure` cookie flag removal), added configured `amazonPage` hosts to proxy routing, updated Android `PitanguiBridge`/`MAPClientLib` headers and `com.amazon.dee.app` registration metadata, and hardened cookie sanitization.
- **HTTP/2 Push & Wakeword Detection**: added instant `ws-device-wake` emission with diagnostic source tracking (`focus_change`, `volume+eq`), `PUSH_CONTENT_FOCUS_CHANGE` idle command capture, symmetric equalizer/volume wake consumption filter, `1.5s` `simulateActivity` timer, `recordKey` deduplication, per-entry isolated retry tracking, and co-woken sibling poll cancellation.
- **Activity CSRF Prefetch & Network Resilience**: added `prefetchActivityCsrf` with lightweight `/alexa-privacy/apd/csrf-token` endpoint + HTML fallback, selective 401/403 CSRF cache invalidation, `AggregateError` formatting with automatic IPv4 (`family: 4`) retry fallback in `httpsGetCall`, and regional push dispatch host fixes.
- **Media & Volume APIs**: added `listMediaSessions`, modernized playback/album art resolution with legacy fallback, migrated speaker volume control to synchronous v2 API with `setDeviceVolume` TypeScript definitions, and prevented duplicate `cookie` event emissions.

*For historical releases prior to the fork (`alexa-remote2 <= 8.1.0` and `alexa-cookie2 <= 5.0.5`), refer to the upstream repositories [Apollon77/alexa-remote](https://github.com/Apollon77/alexa-remote) and [Apollon77/alexa-cookie](https://github.com/Apollon77/alexa-cookie).*
