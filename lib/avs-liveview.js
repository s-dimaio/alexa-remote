'use strict';

const http2 = require('http2');
const crypto = require('crypto');
const EventEmitter = require('events');

const DEFAULT_AVS_BOOTSTRAP_HOST = 'https://avs-alexa-13-na.amazon.com';
const DEFAULT_USER_AGENT = 'okhttp/4.12.0';
const DEFAULT_ACCEPT_LANGUAGE = 'en-US,en;q=0.9';
const DOWNCHANNEL_PING_INTERVAL_MS = 240000;
const REQUEST_TIMEOUT_MS = 15000;
const SESSION_CONNECTED_DELAY_MS = 250;
const POST_ANSWER_GRACE_MS = 1800;

/**
 * HTTP/2 AVS (Alexa Voice Service v20160207) signaling client for Echo Live View WebRTC sessions.
 * Manages AVS capability registration, regional SetEndpoint resolution, HTTP/2 downchannel directives,
 * and SmartHome-LiveView WebRTC SDP signaling (RequestStartLiveView -> OfferGeneratedForSession -> SessionConnected -> Stop).
 */
class AvsLiveViewClient extends EventEmitter {

    /**
     * Creates a new AvsLiveViewClient instance.
     *
     * @public
     * @method constructor
     * @param {object} options - Client configuration and token callbacks (mandatory).
     * @param {Function} options.getAccessToken - Async/callback-free Promise or callback function returning a valid Atna| bearer token (mandatory).
     * @param {Function} [options.registerCapabilities] - Optional async function returning boolean once @self capabilities are registered (optional).
     * @param {Function} [options.logger] - Optional logger function receiving single string messages (optional).
     * @param {string} [options.acceptLanguage='en-US,en;q=0.9'] - Accept-Language header sent on AVS requests (optional).
     * @param {string} [options.initialAvsEndpoint='https://avs-alexa-13-na.amazon.com'] - Bootstrap AVS endpoint for System.SetEndpoint resolution (optional).
     * @param {string} [options.userAgent='okhttp/4.12.0'] - HTTP/2 User-Agent header matching Android AVS client (optional).
     * @returns {AvsLiveViewClient} Configured client instance.
     * @example
     * const client = new AvsLiveViewClient({
     *   getAccessToken: () => Promise.resolve(token),
     *   logger: (msg) => console.log(msg)
     * });
     */
    constructor(options = {}) {
        super();

        this._options = options;
        this._getAccessToken = options.getAccessToken;
        this._registerCapabilities = options.registerCapabilities || null;
        this._acceptLanguage = options.acceptLanguage || DEFAULT_ACCEPT_LANGUAGE;
        this._userAgent = options.userAgent || DEFAULT_USER_AGENT;
        this._bootstrapEndpoint = options.initialAvsEndpoint || DEFAULT_AVS_BOOTSTRAP_HOST;

        this._avsEndpoint = null;
        this._capabilitiesRegistered = false;
        this._readyPromise = null;
        this._h2Clients = new Map();
        this._downchannelStream = null;
        this._downchannelBuffer = Buffer.alloc(0);
        this._downchannelBoundary = null;
        this._pingInterval = null;
        this._pendingTimers = new Set();
        this._activeSessions = new Map();
        this._stopped = false;
    }

    /**
     * Emits structured logs prefixed with Alexa-Remote so host loggers retain diagnostic visibility without exposing secrets.
     *
     * @private
     * @method _log
     * @param {string} methodName - Name of the originating method (mandatory).
     * @param {string} message - Diagnostic message without credentials or PII (mandatory).
     * @returns {void}
     * @example
     * this._log('startSession', 'Sending RequestStartLiveView');
     */
    _log(methodName, message) {
        if (typeof this._options.logger === 'function') {
            this._options.logger(`Alexa-Remote: [AvsLiveViewClient:${methodName}] ${message}`);
        }
    }

    /**
     * Generates a fresh UUID v4 string for AVS messageId, requestId, and multipart boundaries.
     *
     * @private
     * @method _uuid
     * @returns {string} Random UUID v4 string.
     * @example
     * const id = this._uuid();
     */
    _uuid() {
        return crypto.randomUUID();
    }

    /**
     * Normalizes an endpoint URL string to its canonical origin (https://host).
     *
     * @private
     * @method _normalizeEndpointUrl
     * @param {string} url - Raw URL or hostname string (mandatory).
     * @returns {string} Canonical https:// origin URL.
     * @example
     * const origin = this._normalizeEndpointUrl('https://bob-dispatch-prod-eu.amazon.com/');
     */
    _normalizeEndpointUrl(url) {
        const cleaned = String(url || '').trim().replace(/\/+$/, '');
        if (!cleaned) {
            return this._bootstrapEndpoint;
        }
        return cleaned.startsWith('http://') || cleaned.startsWith('https://')
            ? cleaned
            : `https://${cleaned}`;
    }

    /**
     * Extracts the multipart boundary parameter from an HTTP Content-Type header.
     *
     * @public
     * @method parseBoundary
     * @param {string} contentType - Content-Type header value (mandatory).
     * @returns {string|null} Extracted boundary string or null if absent.
     * @example
     * const boundary = client.parseBoundary('multipart/related; boundary=------abcde123; type="application/json"');
     */
    parseBoundary(contentType) {
        if (!contentType || typeof contentType !== 'string') {
            return null;
        }
        const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
        return match ? (match[1] || match[2] || '').trim() : null;
    }

    /**
     * Parses a complete AVS multipart/related (or plain JSON fallback) HTTP response buffer into directive/payload objects.
     *
     * @public
     * @method parseMultipartResponse
     * @param {string} contentType - Response Content-Type header value (mandatory).
     * @param {Buffer|string} rawBody - Raw HTTP/2 response body buffer or string (mandatory).
     * @returns {Array<object>} Array of parsed JSON part payloads (each typically containing directive or exception).
     * @example
     * const parts = client.parseMultipartResponse('multipart/related; boundary=------abcde123', buf);
     */
    parseMultipartResponse(contentType, rawBody) {
        const bodyText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
        if (!bodyText.trim()) {
            return [];
        }

        const boundary = this.parseBoundary(contentType);
        if (!boundary) {
            try {
                const parsed = JSON.parse(bodyText);
                return [parsed];
            } catch (_err) {
                return [];
            }
        }

        const escapedBoundary = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const splitter = new RegExp(`--${escapedBoundary}(?:--)?\\r?\\n?`);
        const rawParts = bodyText.split(splitter);
        const results = [];

        for (const rawPart of rawParts) {
            const trimmed = rawPart.trim();
            if (!trimmed || trimmed === '--') {
                continue;
            }
            const headerEndIdx = rawPart.indexOf('\r\n\r\n');
            const altHeaderEndIdx = rawPart.indexOf('\n\n');
            let payloadStr = trimmed;
            if (headerEndIdx !== -1) {
                payloadStr = rawPart.slice(headerEndIdx + 4).trim();
            } else if (altHeaderEndIdx !== -1) {
                payloadStr = rawPart.slice(altHeaderEndIdx + 2).trim();
            }
            if (!payloadStr || payloadStr === '--') {
                continue;
            }
            try {
                results.push(JSON.parse(payloadStr));
            } catch (err) {
                this._log('parseMultipartResponse', `Skipping non-JSON multipart chunk: ${err.message}`);
            }
        }

        return results;
    }

    /**
     * Builds a sanitized structural summary of an SDP offer or answer without exposing credentials, fingerprints, or raw IPs.
     *
     * @public
     * @method inspectSdp
     * @param {string} sdp - Full SDP text (mandatory).
     * @returns {object} Sanitized summary describing BUNDLE groups, media lines, codecs, setup, direction, and candidate types.
     * @example
     * const summary = client.inspectSdp(offerSdp);
     */
    inspectSdp(sdp) {
        if (!sdp || typeof sdp !== 'string') {
            return { valid: false, reason: 'empty_sdp' };
        }
        const lines = sdp.split(/\r?\n/);
        const summary = {
            valid: true,
            bundleGroup: null,
            mediaCount: 0,
            media: []
        };

        let currentMedia = null;

        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;

            if (line.startsWith('a=group:')) {
                summary.bundleGroup = line.slice('a=group:'.length);
                continue;
            }

            if (line.startsWith('m=')) {
                const parts = line.slice(2).split(/\s+/);
                currentMedia = {
                    type: parts[0] || 'unknown',
                    proto: parts[2] || 'unknown',
                    formatsCount: Math.max(0, parts.length - 3),
                    mid: null,
                    direction: null,
                    setup: null,
                    rtcpMux: false,
                    sctpPort: null,
                    codecs: [],
                    candidateTypes: {}
                };
                summary.media.push(currentMedia);
                summary.mediaCount += 1;
                continue;
            }

            if (!currentMedia) continue;

            if (line.startsWith('a=mid:')) {
                currentMedia.mid = line.slice('a=mid:'.length);
            } else if (line.startsWith('a=setup:')) {
                currentMedia.setup = line.slice('a=setup:'.length);
            } else if (line === 'a=rtcp-mux') {
                currentMedia.rtcpMux = true;
            } else if (line.startsWith('a=sctp-port:')) {
                currentMedia.sctpPort = line.slice('a=sctp-port:'.length);
            } else if (line === 'a=sendrecv' || line === 'a=recvonly' || line === 'a=sendonly' || line === 'a=inactive') {
                currentMedia.direction = line.slice(2);
            } else if (line.startsWith('a=rtpmap:')) {
                const rtpmapMatch = line.match(/^a=rtpmap:(\d+)\s+([^\s]+)/);
                if (rtpmapMatch && !currentMedia.codecs.includes(rtpmapMatch[2])) {
                    currentMedia.codecs.push(rtpmapMatch[2]);
                }
            } else if (line.startsWith('a=candidate:')) {
                const typMatch = line.match(/\styp\s+([a-z0-9_-]+)/i);
                const cType = typMatch ? typMatch[1].toLowerCase() : 'unknown';
                currentMedia.candidateTypes[cType] = (currentMedia.candidateTypes[cType] || 0) + 1;
            }
        }

        return summary;
    }

    /**
     * Builds the minimal AVS event context array aligned with Android LiveView captures.
     *
     * @private
     * @method _buildContext
     * @param {object} [options] - Optional context overrides (optional).
     * @param {object} [options.rtcSessionState] - Optional RTCSessionControllerState session entry ({ sessionId, state }) (optional).
     * @returns {Array<object>} AVS context component state objects.
     * @example
     * const ctx = this._buildContext({ rtcSessionState: { sessionId: 'abc', state: 'INITIALIZING' } });
     */
    _buildContext(options = {}) {
        const context = [
            {
                header: { namespace: 'Speaker', name: 'VolumeState' },
                payload: { volume: 32, muted: false }
            },
            {
                header: { namespace: 'AudioActivityTracker', name: 'ActivityState' },
                payload: {
                    dialog: { interface: 'SpeechSynthesizer', idleTimeInMilliseconds: 60000 },
                    communications: { interface: 'SipClient', idleTimeInMilliseconds: 60000 },
                    alert: { interface: 'Alerts', idleTimeInMilliseconds: 60000 },
                    content: { interface: 'Alexa.Camera.LiveViewController', idleTimeInMilliseconds: 0 }
                }
            },
            {
                header: { namespace: 'SpeechSynthesizer', name: 'SpeechState' },
                payload: { token: '', offsetInMilliseconds: 0, playerActivity: 'FINISHED' }
            },
            {
                header: { namespace: 'AudioPlayer', name: 'PlaybackState' },
                payload: { token: '', offsetInMilliseconds: 0, playerActivity: 'IDLE' }
            },
            {
                header: { namespace: 'VisualActivityTracker', name: 'ActivityState' },
                payload: { focused: { interface: 'Text' } }
            },
            {
                header: { namespace: 'Alexa.Display.Window', name: 'WindowState' },
                payload: {
                    defaultWindowId: 'app_window',
                    instances: [{
                        id: 'app_window',
                        templateId: 'app_window_template',
                        configuration: { interactionMode: 'mobile_mode', sizeConfigurationId: 'fullscreen' }
                    }]
                }
            }
        ];

        if (options.rtcSessionState && options.rtcSessionState.sessionId) {
            context.push({
                header: { namespace: 'Alexa.RTCSessionController', name: 'RTCSessionControllerState' },
                payload: {
                    sessions: [{
                        sessionId: options.rtcSessionState.sessionId,
                        sessionDomain: 'SmartHome-LiveView',
                        state: options.rtcSessionState.state || 'INITIALIZING'
                    }]
                }
            });
        }

        return context;
    }

    /**
     * Serializes an AVS event payload into a multipart/mixed body buffer matching okhttp3 MultipartBody.
     *
     * @public
     * @method buildMultipartEventBody
     * @param {string} boundary - Unique boundary UUID string (mandatory).
     * @param {object} eventEnvelope - AVS JSON payload ({ event, context? }) (mandatory).
     * @returns {Buffer} Complete HTTP request body buffer.
     * @example
     * const body = client.buildMultipartEventBody('uuid-1', { event: { header: {}, payload: {} } });
     */
    buildMultipartEventBody(boundary, eventEnvelope) {
        const jsonBuf = Buffer.from(JSON.stringify(eventEnvelope), 'utf8');
        const preamble = Buffer.from(
            `--${boundary}\r\n` +
            'Content-Disposition: form-data; name="metadata"\r\n' +
            `Content-Length: ${jsonBuf.length}\r\n\r\n`,
            'utf8'
        );
        const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
        return Buffer.concat([preamble, jsonBuf, epilogue]);
    }

    /**
     * Resolves a fresh Atna| bearer token using the configured provider.
     *
     * @private
     * @method _fetchAccessToken
     * @param {boolean} [forceRefresh=false] - Whether the provider should bypass cached expiry if supported (optional).
     * @returns {Promise<string>} Valid bearer token string (without Bearer prefix).
     * @example
     * const token = await this._fetchAccessToken();
     */
    async _fetchAccessToken(forceRefresh = false) {
        if (typeof this._getAccessToken !== 'function') {
            throw new Error('AvsLiveViewClient missing getAccessToken provider');
        }
        const token = await this._getAccessToken(forceRefresh);
        if (!token || typeof token !== 'string') {
            throw new Error('Failed to obtain Alexa access token for AVS LiveView');
        }
        return token.replace(/^Bearer\s+/i, '').trim();
    }

    /**
     * Ensures AVS capabilities (LiveViewController v2.2 + RTCSessionController v3.1) are registered on @self once.
     *
     * @private
     * @method _ensureCapabilities
     * @returns {Promise<void>} Resolves once capabilities registration has completed or is skipped.
     * @example
     * await this._ensureCapabilities();
     */
    async _ensureCapabilities() {
        if (this._capabilitiesRegistered || typeof this._registerCapabilities !== 'function') {
            return;
        }
        try {
            const ok = await this._registerCapabilities();
            if (ok) {
                this._capabilitiesRegistered = true;
                this._log('_ensureCapabilities', 'Registered @self capabilities (LiveViewController 2.2 / RTCSessionController 3.1)');
            } else {
                this._log('_ensureCapabilities', 'Capability registration returned non-OK; continuing LiveView diagnostics');
            }
        } catch (err) {
            this._log('_ensureCapabilities', `Capability registration failed (continuing): ${err.message}`);
        }
    }

    /**
     * Obtains or creates a live HTTP/2 ClientHttp2Session for the given origin URL.
     *
     * @private
     * @method _getOrCreateHttp2Client
     * @param {string} endpointUrl - Target https:// origin URL (mandatory).
     * @returns {http2.ClientHttp2Session} Active HTTP/2 session instance.
     * @example
     * const session = this._getOrCreateHttp2Client('https://bob-dispatch-prod-eu.amazon.com');
     */
    _getOrCreateHttp2Client(endpointUrl) {
        const origin = this._normalizeEndpointUrl(endpointUrl);
        const existing = this._h2Clients.get(origin);
        if (existing && !existing.destroyed && !existing.closed) {
            return existing;
        }

        const client = http2.connect(origin);
        this._h2Clients.set(origin, client);

        client.on('error', (err) => {
            this._log('_getOrCreateHttp2Client', `HTTP/2 session error on ${origin}: ${err.message}`);
            if (this._h2Clients.get(origin) === client) {
                this._h2Clients.delete(origin);
            }
        });

        client.on('goaway', (errorCode) => {
            this._log('_getOrCreateHttp2Client', `HTTP/2 GOAWAY on ${origin} (code=${errorCode})`);
            if (this._h2Clients.get(origin) === client) {
                this._h2Clients.delete(origin);
            }
            if (origin === this._avsEndpoint) {
                this._closeDownchannel();
            }
        });

        client.on('close', () => {
            if (this._h2Clients.get(origin) === client) {
                this._h2Clients.delete(origin);
            }
            if (origin === this._avsEndpoint) {
                this._closeDownchannel();
            }
        });

        return client;
    }

    /**
     * Closes a cached HTTP/2 client session for the given origin URL if present.
     *
     * @private
     * @method _closeHttp2Client
     * @param {string} endpointUrl - Target https:// origin URL (mandatory).
     * @returns {void}
     * @example
     * this._closeHttp2Client('https://avs-alexa-13-na.amazon.com');
     */
    _closeHttp2Client(endpointUrl) {
        const origin = this._normalizeEndpointUrl(endpointUrl);
        const client = this._h2Clients.get(origin);
        if (client) {
            this._h2Clients.delete(origin);
            try {
                client.close();
            } catch (_err) {
                try {
                    client.destroy();
                } catch (_destroyErr) {
                    // ignore cleanup error
                }
            }
        }
    }

    /**
     * Checks whether a network/HTTP/2 error represents a transient session reset safe to retry once.
     *
     * @private
     * @method _isRetryableHttp2Error
     * @param {Error} err - Error thrown during HTTP/2 request execution (mandatory).
     * @returns {boolean} True when retrying on a fresh HTTP/2 session is safe.
     * @example
     * if (this._isRetryableHttp2Error(err)) { ... }
     */
    _isRetryableHttp2Error(err) {
        if (!err) return false;
        const code = String(err.code || '');
        const msg = String(err.message || '');
        return /NGHTTP2_REFUSED_STREAM|GOAWAY|ERR_HTTP2_SESSION_ERROR|ERR_HTTP2_INVALID_SESSION|ERR_HTTP2_STREAM_CANCEL|ECONNRESET/i.test(`${code} ${msg}`);
    }

    /**
     * Sends an HTTP/2 POST event to `/v20160207/events` and returns parsed directives plus HTTP status.
     *
     * @private
     * @method _postAvsEvent
     * @param {string} endpointUrl - Target AVS https:// origin (mandatory).
     * @param {object} eventEnvelope - Full AVS `{ event, context? }` JSON payload (mandatory).
     * @param {boolean} [isAuthRetry=false] - Internal guard preventing infinite 401/403 retry loops (optional).
     * @param {boolean} [isTransportRetry=false] - Internal guard preventing infinite HTTP/2 GOAWAY/stream-reset retries (optional).
     * @returns {Promise<{ status: number, directives: Array<object>, rawText: string }>} Parsed response outcome.
     * @example
     * const res = await this._postAvsEvent(endpoint, { event: { header: {}, payload: {} } });
     */
    async _postAvsEvent(endpointUrl, eventEnvelope, isAuthRetry = false, isTransportRetry = false) {
        const origin = this._normalizeEndpointUrl(endpointUrl);
        const token = await this._fetchAccessToken(isAuthRetry);
        const boundary = this._uuid();
        const bodyBuf = this.buildMultipartEventBody(boundary, eventEnvelope);
        const eventName = eventEnvelope && eventEnvelope.event && eventEnvelope.event.header
            ? `${eventEnvelope.event.header.namespace}.${eventEnvelope.event.header.name}`
            : 'UnknownEvent';

        this._log('_postAvsEvent', `Sending ${eventName} to ${origin} (bytes=${bodyBuf.length})`);

        let result;
        try {
            const client = this._getOrCreateHttp2Client(origin);
            result = await new Promise((resolve, reject) => {
                let settled = false;
                let req;
                let timeoutId;

                const finish = (err, data) => {
                    if (settled) return;
                    settled = true;
                    if (timeoutId) {
                        clearTimeout(timeoutId);
                        this._pendingTimers.delete(timeoutId);
                    }
                    if (err) reject(err);
                    else resolve(data);
                };

                timeoutId = setTimeout(() => {
                    if (req && !req.closed) {
                        try {
                            req.close(http2.constants.NGHTTP2_CANCEL);
                        } catch (_err) {
                            // ignore close error
                        }
                    }
                    finish(new Error(`AVS event timeout (${eventName}) after ${REQUEST_TIMEOUT_MS}ms`));
                }, REQUEST_TIMEOUT_MS);
                if (typeof timeoutId.unref === 'function') {
                    timeoutId.unref();
                }
                this._pendingTimers.add(timeoutId);

                try {
                    req = client.request({
                        ':method': 'POST',
                        ':path': '/v20160207/events',
                        'authorization': `Bearer ${token}`,
                        'accept-language': this._acceptLanguage,
                        'content-type': `multipart/mixed; boundary=${boundary}`,
                        'content-length': String(bodyBuf.length),
                        'accept-encoding': 'identity',
                        'user-agent': this._userAgent
                    });
                } catch (reqErr) {
                    finish(reqErr);
                    return;
                }

                let responseHeaders = {};
                const chunks = [];

                req.on('response', (headers) => {
                    responseHeaders = headers || {};
                });

                req.on('data', (chunk) => {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                });

                req.on('error', (err) => {
                    finish(err);
                });

                req.on('end', () => {
                    const status = Number(responseHeaders[':status'] || 0);
                    const resContentType = responseHeaders['content-type'] || '';
                    const resBuf = Buffer.concat(chunks);
                    const rawText = resBuf.toString('utf8');
                    const parsedParts = status === 204 ? [] : this.parseMultipartResponse(resContentType, resBuf);
                    const directives = parsedParts
                        .filter((item) => item && item.directive)
                        .map((item) => item.directive);

                    finish(null, { status, directives, parsedParts, rawText, contentType: resContentType });
                });

                req.end(bodyBuf);
            });
        } catch (transportErr) {
            if (!isTransportRetry && !this._stopped && this._isRetryableHttp2Error(transportErr)) {
                this._log('_postAvsEvent', `Retrying ${eventName} once after HTTP/2 transport reset: ${transportErr.message}`);
                this._closeHttp2Client(origin);
                return this._postAvsEvent(endpointUrl, eventEnvelope, isAuthRetry, true);
            }
            throw transportErr;
        }

        const dirNames = result.directives
            .map((d) => (d && d.header ? `${d.header.namespace}.${d.header.name}` : 'unknown'))
            .join(', ');
        this._log(
            '_postAvsEvent',
            `Received status=${result.status} for ${eventName} (directives=${result.directives.length}${dirNames ? `: ${dirNames}` : ''})`
        );

        if ((result.status === 401 || result.status === 403) && !isAuthRetry) {
            this._log('_postAvsEvent', `Auth rejected (${result.status}) on ${eventName}, refreshing API access token and retrying once`);
            this._closeHttp2Client(origin);
            return this._postAvsEvent(endpointUrl, eventEnvelope, true);
        }

        if (result.status < 200 || result.status >= 300) {
            const snippet = (result.rawText || '').slice(0, 300);
            const err = new Error(`AVS ${eventName} failed with HTTP ${result.status}${snippet ? `: ${snippet}` : ''}`);
            err.statusCode = result.status;
            throw err;
        }

        const exceptionDirective = result.directives.find((d) =>
            d && d.header && (d.header.name === 'Exception' || d.header.namespace === 'System' && d.header.name === 'Exception')
        );
        if (exceptionDirective) {
            const errCode = exceptionDirective.payload && exceptionDirective.payload.code;
            const errMsg = exceptionDirective.payload && exceptionDirective.payload.description;
            const err = new Error(`AVS Exception on ${eventName}: ${errCode || 'UNKNOWN'} ${errMsg || ''}`.trim());
            err.avsCode = errCode;
            throw err;
        }

        return result;
    }

    /**
     * Extracts and normalizes the target endpoint URL from a System.SetEndpoint directive if present.
     *
     * @private
     * @method _extractSetEndpoint
     * @param {Array<object>} directives - Parsed AVS directive objects returned by an event or downchannel (mandatory).
     * @returns {string|null} Normalized https:// endpoint URL or null when no SetEndpoint directive exists.
     * @example
     * const redirected = this._extractSetEndpoint(res.directives);
     */
    _extractSetEndpoint(directives) {
        if (!Array.isArray(directives)) {
            return null;
        }
        const setEndpointDir = directives.find((d) =>
            d && d.header && d.header.namespace === 'System' && d.header.name === 'SetEndpoint'
        );
        if (setEndpointDir && setEndpointDir.payload && setEndpointDir.payload.endpoint) {
            return this._normalizeEndpointUrl(setEndpointDir.payload.endpoint);
        }
        return null;
    }

    /**
     * Ensures the regional AVS downchannel and endpoint redirect resolution are initialized.
     *
     * @private
     * @method _resolveEndpoint
     * @returns {Promise<string>} Resolved regional AVS origin (e.g. https://bob-dispatch-prod-eu.amazon.com).
     * @example
     * const url = await this._resolveEndpoint();
     */
    async _resolveEndpoint() {
        return this._ensureDownchannel();
    }

    /**
     * Sends LiveViewStopped and SessionDisconnected acknowledgements cleanly after a remote termination.
     *
     * @private
     * @method _sendRemoteStopAcknowledgements
     * @param {string} sessionId - AVS sessionId that ended (mandatory).
     * @param {string} endpointUrl - Target regional AVS https:// origin (mandatory).
     * @param {string} correlationToken - Session correlationToken (optional).
     * @returns {Promise<void>} Resolves once stop acknowledgements finish or warn.
     * @example
     * await this._sendRemoteStopAcknowledgements(sessionId, endpoint, correlationToken);
     */
    async _sendRemoteStopAcknowledgements(sessionId, endpointUrl, correlationToken = '') {
        const liveViewStoppedEvent = {
            context: this._buildContext({
                rtcSessionState: { sessionId, state: 'FINISHED' }
            }),
            event: {
                header: {
                    namespace: 'Alexa.Camera.LiveViewController',
                    name: 'LiveViewStopped',
                    messageId: this._uuid()
                },
                payload: { sessionId }
            }
        };

        try {
            await this._postAvsEvent(endpointUrl, liveViewStoppedEvent);
        } catch (err) {
            this._log('_sendRemoteStopAcknowledgements', `LiveViewStopped acknowledgement warning: ${err.message}`);
        }

        const disconnectedEvent = {
            event: {
                header: {
                    namespace: 'Alexa.RTCSessionController',
                    name: 'SessionDisconnected',
                    messageId: this._uuid(),
                    correlationToken: correlationToken || '',
                    payloadVersion: '3.1'
                },
                payload: {
                    sessionId,
                    sessionDomain: 'SmartHome-LiveView'
                }
            }
        };

        try {
            await this._postAvsEvent(endpointUrl, disconnectedEvent);
        } catch (err) {
            this._log('_sendRemoteStopAcknowledgements', `SessionDisconnected acknowledgement warning: ${err.message}`);
        }
    }

    /**
     * Cleans up an active session terminated remotely via an AVS downchannel directive.
     *
     * @private
     * @method _handleRemoteSessionStop
     * @param {string} sessionId - AVS sessionId named in StopLiveView/TerminateSession (mandatory).
     * @param {string} reason - Originating directive identifier (mandatory).
     * @param {string} [status] - Optional termination status (e.g. MEDIA_SOURCE_TURNED_OFF) (optional).
     * @returns {Promise<void>} Resolves once local state cleanup and SessionDisconnected acknowledgement complete.
     * @example
     * await this._handleRemoteSessionStop('AAAA...', 'Alexa.Camera.LiveViewController.StopLiveView');
     */
    async _handleRemoteSessionStop(sessionId, reason, status) {
        if (!sessionId || !this._activeSessions.has(sessionId)) {
            return;
        }

        const cached = this._activeSessions.get(sessionId);
        this._activeSessions.delete(sessionId);
        this.emit('sessionStopped', {
            sessionId,
            endpointId: cached ? cached.endpointId : null,
            reason,
            status: status || null
        });

        const endpoint = (cached && cached.endpointUrl) || this._avsEndpoint || this._bootstrapEndpoint;
        await this._sendRemoteStopAcknowledgements(sessionId, endpoint, (cached && cached.correlationToken) || '');
    }

    /**
     * Builds a structured Error for AVS camera session failures, preserving the AVS error code
     * and mapping busy states (`CAMERA_BUSY`) separately from generic camera unavailability.
     *
     * @private
     * @method _buildSessionFailureError
     * @param {string} [avsCode='CAMERA_CONNECTION_FAILED'] - AVS error or status code (optional).
     * @param {string} [avsMessage=''] - Optional descriptive message from AVS (optional).
     * @returns {Error} Error instance enriched with `code`, `avsCode`, and `avsMessage`.
     * @example
     * throw this._buildSessionFailureError('CAMERA_BUSY', 'Camera is currently in another session');
     */
    _buildSessionFailureError(avsCode = 'CAMERA_CONNECTION_FAILED', avsMessage = '') {
        const normalizedCode = avsCode || 'CAMERA_CONNECTION_FAILED';
        const isCameraBusy = normalizedCode === 'CAMERA_BUSY';
        const err = new Error(
            avsMessage ||
            (isCameraBusy
                ? `LiveView camera busy (${normalizedCode})`
                : `LiveView camera unavailable (${normalizedCode})`)
        );
        err.code = isCameraBusy ? 'LIVEVIEW_CAMERA_BUSY' : 'LIVEVIEW_CAMERA_UNAVAILABLE';
        err.avsCode = normalizedCode;
        err.avsMessage = avsMessage || '';
        return err;
    }

    /**
     * Checks an inline AVS response directives array for a synchronous `CameraConnectionFailed` directive.
     *
     * @private
     * @method _findInlineSessionFailureError
     * @param {Array<object>} directives - Directives array returned directly by `_postAvsEvent` (mandatory).
     * @returns {Error|null} Structured session failure Error if found, otherwise null.
     * @example
     * const inlineErr = this._findInlineSessionFailureError(startRes.directives);
     * if (inlineErr) throw inlineErr;
     */
    _findInlineSessionFailureError(directives) {
        if (!Array.isArray(directives)) {
            return null;
        }
        const failDir = directives.find((d) =>
            d && d.header && d.header.namespace === 'Alexa.Camera.LiveViewController' && d.header.name === 'CameraConnectionFailed'
        );
        if (!failDir) {
            return null;
        }
        const errPayload = (failDir.payload && failDir.payload.error) || {};
        return this._buildSessionFailureError(errPayload.code, errPayload.message);
    }

    /**
     * Logs and dispatches a single parsed AVS downchannel directive, handling remote session failures and stops.
     *
     * @private
     * @method _dispatchDownchannelDirective
     * @param {object} directive - Parsed AVS directive object containing header and payload (mandatory).
     * @returns {void}
     * @example
     * this._dispatchDownchannelDirective(parsed.directive);
     */
    _dispatchDownchannelDirective(directive) {
        if (!directive) {
            return;
        }
        const hdr = directive.header || {};
        const payload = directive.payload || {};
        const fullName = `${hdr.namespace || 'unknown'}.${hdr.name || 'unknown'}`;
        this._log('_dispatchDownchannelDirective', `Downchannel directive: ${fullName}`);
        this.emit('directive', directive);

        if (hdr.namespace === 'Alexa.Camera.LiveViewController' && hdr.name === 'CameraConnectionFailed') {
            const errCode = (payload.error && payload.error.code) || 'CAMERA_CONNECTION_FAILED';
            const errMsg = (payload.error && payload.error.message) || '';
            this._log('_dispatchDownchannelDirective', `CameraConnectionFailed: code=${errCode}`);
            this.emit('sessionFailure', {
                sessionId: payload.sessionId || null,
                endpointId: payload.endpointId || null,
                avsCode: errCode,
                avsMessage: errMsg,
                directive
            });
            return;
        }

        const isRemoteStop =
            (hdr.namespace === 'Alexa.Camera.LiveViewController' && hdr.name === 'StopLiveView') ||
            (hdr.namespace === 'Alexa.RTCSessionController' && hdr.name === 'TerminateSession');

        if (isRemoteStop && payload.sessionId) {
            const failureStatuses = new Set([
                'MEDIA_SOURCE_TURNED_OFF',
                'MEDIA_SOURCE_NOT_FOUND',
                'MEDIA_SOURCE_ASLEEP',
                'BATTERY_LEVEL_TOO_LOW'
            ]);
            if (failureStatuses.has(payload.status)) {
                this.emit('sessionFailure', {
                    sessionId: payload.sessionId,
                    endpointId: payload.endpointId || null,
                    avsCode: (payload.error && payload.error.code) || payload.status,
                    avsMessage: (payload.error && payload.error.message) || '',
                    directive
                });
            }
            this._handleRemoteSessionStop(payload.sessionId, fullName, payload.status).catch((err) => {
                this._log('_dispatchDownchannelDirective', `Remote session stop warning: ${err.message}`);
            });
        }
    }

    /**
     * Processes buffered data chunks arriving over the HTTP/2 `/v20160207/directives` downchannel stream.
     *
     * @private
     * @method _consumeDownchannelBuffer
     * @returns {void}
     * @example
     * this._consumeDownchannelBuffer();
     */
    _consumeDownchannelBuffer() {
        if (!this._downchannelBoundary) {
            return;
        }

        const marker = `--${this._downchannelBoundary}`;
        let text = this._downchannelBuffer.toString('utf8');

        while (true) {
            const firstIdx = text.indexOf(marker);
            if (firstIdx === -1) {
                break;
            }
            if (firstIdx > 0) {
                // Handle any complete directive payload sent before the next boundary marker
                const leadingChunk = text.slice(0, firstIdx);
                const leadingParsed = this._extractJsonFromPart(leadingChunk);
                if (leadingParsed && leadingParsed.directive) {
                    this._dispatchDownchannelDirective(leadingParsed.directive);
                }
            }
            const afterFirst = firstIdx + marker.length;
            const secondIdx = text.indexOf(marker, afterFirst);
            if (secondIdx === -1) {
                if (firstIdx > 0) {
                    text = text.slice(firstIdx);
                }
                break;
            }

            const partText = text.slice(afterFirst, secondIdx);
            text = text.slice(secondIdx);

            const parsed = this._extractJsonFromPart(partText);
            if (parsed && parsed.directive) {
                this._dispatchDownchannelDirective(parsed.directive);
            }
        }

        this._downchannelBuffer = Buffer.from(text, 'utf8');
    }

    /**
     * Extracts a JSON object from a single multipart chunk string.
     *
     * @private
     * @method _extractJsonFromPart
     * @param {string} partText - Text slice between two multipart boundaries (mandatory).
     * @returns {object|null} Parsed JSON object or null if incomplete/non-JSON.
     * @example
     * const obj = this._extractJsonFromPart('Content-Type: application/json\r\n\r\n{"directive":{}}');
     */
    _extractJsonFromPart(partText) {
        if (!partText) return null;
        const headerEnd = partText.indexOf('\r\n\r\n');
        const altHeaderEnd = partText.indexOf('\n\n');
        let body = partText.trim();
        if (headerEnd !== -1) {
            body = partText.slice(headerEnd + 4).trim();
        } else if (altHeaderEnd !== -1) {
            body = partText.slice(altHeaderEnd + 2).trim();
        }
        if (!body || body === '--') return null;
        try {
            return JSON.parse(body);
        } catch (_err) {
            return null;
        }
    }

    /**
     * Opens the HTTP/2 GET `/v20160207/directives` downchannel stream on the specified AVS origin.
     *
     * @private
     * @method _openDownchannel
     * @param {string} endpointUrl - Target AVS https:// origin (mandatory).
     * @returns {Promise<void>} Resolves once HTTP 2xx downchannel headers arrive or rejects on timeout/error.
     * @example
     * await this._openDownchannel('https://bob-dispatch-prod-eu.amazon.com');
     */
    async _openDownchannel(endpointUrl) {
        const endpoint = this._normalizeEndpointUrl(endpointUrl);
        const token = await this._fetchAccessToken();
        const client = this._getOrCreateHttp2Client(endpoint);

        await new Promise((resolve, reject) => {
            let settled = false;
            const stream = client.request({
                ':method': 'GET',
                ':path': '/v20160207/directives',
                'authorization': `Bearer ${token}`,
                'accept-encoding': 'identity',
                'user-agent': this._userAgent
            });

            this._downchannelStream = stream;
            this._downchannelBuffer = Buffer.alloc(0);
            this._downchannelBoundary = null;

            const timeoutId = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    this._closeDownchannel();
                    reject(new Error('Timeout waiting for AVS downchannel response headers'));
                }
            }, REQUEST_TIMEOUT_MS);
            if (typeof timeoutId.unref === 'function') {
                timeoutId.unref();
            }
            this._pendingTimers.add(timeoutId);

            stream.on('response', (headers) => {
                clearTimeout(timeoutId);
                this._pendingTimers.delete(timeoutId);
                const status = Number(headers && headers[':status'] || 0);
                const contentType = headers && headers['content-type'] || '';
                this._downchannelBoundary = this.parseBoundary(contentType);
                this._log('_openDownchannel', `AVS downchannel opened on ${endpoint} (status=${status}, boundary=${Boolean(this._downchannelBoundary)})`);

                if (!settled) {
                    settled = true;
                    if (status >= 200 && status < 300) {
                        resolve();
                    } else {
                        this._closeDownchannel();
                        reject(new Error(`AVS downchannel failed with HTTP ${status}`));
                    }
                }
            });

            stream.on('data', (chunk) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                this._downchannelBuffer = Buffer.concat([this._downchannelBuffer, buf]);
                this._consumeDownchannelBuffer();
            });

            stream.on('error', (err) => {
                clearTimeout(timeoutId);
                this._pendingTimers.delete(timeoutId);
                this._log('_openDownchannel', `Downchannel stream error: ${err.message}`);
                if (this._downchannelStream === stream) {
                    this._downchannelStream = null;
                }
                if (!settled) {
                    settled = true;
                    reject(err);
                }
            });

            stream.on('close', () => {
                clearTimeout(timeoutId);
                this._pendingTimers.delete(timeoutId);
                if (this._downchannelStream === stream) {
                    this._downchannelStream = null;
                }
                if (!settled) {
                    settled = true;
                    reject(new Error('AVS downchannel closed before ready'));
                }
            });

            stream.end();
        });
    }

    /**
     * Ensures the HTTP/2 `/v20160207/directives` downchannel, regional System.SetEndpoint redirect, and `/ping` keepalive are active.
     *
     * @private
     * @method _ensureDownchannel
     * @returns {Promise<string>} Resolved regional AVS endpoint URL.
     * @example
     * const endpoint = await this._ensureDownchannel();
     */
    async _ensureDownchannel() {
        if (this._downchannelStream && !this._downchannelStream.closed && !this._downchannelStream.destroyed && this._avsEndpoint) {
            return this._avsEndpoint;
        }

        const initialEndpoint = this._avsEndpoint || this._normalizeEndpointUrl(this._bootstrapEndpoint);
        await this._openDownchannel(initialEndpoint);

        const buildSyncEvent = () => ({
            context: this._buildContext(),
            event: {
                header: {
                    namespace: 'System',
                    name: 'SynchronizeState',
                    messageId: this._uuid()
                },
                payload: {}
            }
        });

        const syncRes = await this._postAvsEvent(initialEndpoint, buildSyncEvent());
        const redirectedEndpoint = this._extractSetEndpoint(syncRes.directives);

        if (redirectedEndpoint && redirectedEndpoint !== initialEndpoint) {
            this._log('_ensureDownchannel', `Redirecting AVS endpoint via System.SetEndpoint: ${initialEndpoint} -> ${redirectedEndpoint}`);
            this._closeDownchannel();
            this._closeHttp2Client(initialEndpoint);
            this._avsEndpoint = redirectedEndpoint;

            await this._openDownchannel(redirectedEndpoint);
            await this._postAvsEvent(redirectedEndpoint, buildSyncEvent());
        } else {
            this._avsEndpoint = initialEndpoint;
        }

        this._startPingLoop(this._avsEndpoint);
        return this._avsEndpoint;
    }

    /**
     * Starts or refreshes the periodic `/ping` keepalive on the regional AVS HTTP/2 session.
     *
     * @private
     * @method _startPingLoop
     * @param {string} endpoint - Regional AVS origin URL (mandatory).
     * @returns {void}
     * @example
     * this._startPingLoop('https://bob-dispatch-prod-eu.amazon.com');
     */
    _startPingLoop(endpoint) {
        if (this._pingInterval) {
            clearInterval(this._pingInterval);
            this._pingInterval = null;
        }

        this._pingInterval = setInterval(async () => {
            if (this._stopped || !this._downchannelStream || this._downchannelStream.closed) {
                return;
            }
            try {
                const token = await this._fetchAccessToken();
                const client = this._getOrCreateHttp2Client(endpoint);
                const pingReq = client.request({
                    ':method': 'GET',
                    ':path': '/ping',
                    'authorization': `Bearer ${token}`,
                    'user-agent': this._userAgent
                });
                pingReq.on('response', (headers) => {
                    const status = Number(headers && headers[':status'] || 0);
                    this._log('_startPingLoop', `AVS /ping response status=${status}`);
                });
                pingReq.on('error', (err) => {
                    this._log('_startPingLoop', `AVS /ping error: ${err.message}`);
                });
                pingReq.end();
            } catch (err) {
                this._log('_startPingLoop', `AVS /ping setup failed: ${err.message}`);
            }
        }, DOWNCHANNEL_PING_INTERVAL_MS);

        if (typeof this._pingInterval.unref === 'function') {
            this._pingInterval.unref();
        }
    }

    /**
     * Closes the active HTTP/2 `/v20160207/directives` downchannel stream and stops `/ping`.
     *
     * @private
     * @method _closeDownchannel
     * @returns {void}
     * @example
     * this._closeDownchannel();
     */
    _closeDownchannel() {
        if (this._pingInterval) {
            clearInterval(this._pingInterval);
            this._pingInterval = null;
        }
        if (this._downchannelStream) {
            try {
                this._downchannelStream.close();
            } catch (_err) {
                try {
                    this._downchannelStream.destroy();
                } catch (_destroyErr) {
                    // ignore cleanup error
                }
            }
            this._downchannelStream = null;
        }
        this._downchannelBuffer = Buffer.alloc(0);
        this._downchannelBoundary = null;
    }

    /**
     * Ensures AVS capabilities, regional endpoint resolution, and downchannel initialization are ready.
     *
     * @public
     * @method ensureReady
     * @returns {Promise<string>} Resolved regional AVS endpoint URL.
     * @example
     * const endpoint = await client.ensureReady();
     */
    async ensureReady() {
        if (this._stopped) {
            this._stopped = false;
        }
        if (this._readyPromise) {
            return this._readyPromise;
        }

        this._readyPromise = (async () => {
            await this._ensureCapabilities();
            return await this._ensureDownchannel();
        })();

        try {
            return await this._readyPromise;
        } finally {
            this._readyPromise = null;
        }
    }

    /**
     * Waits briefly for a specific directive name/sessionId either already returned inline or delivered on downchannel.
     *
     * @private
     * @method _awaitDownchannelDirective
     * @param {string} namespace - Expected directive header namespace (mandatory).
     * @param {string} name - Expected directive header name (mandatory).
     * @param {string} sessionId - Matching sessionId if applicable (optional).
     * @param {number} [timeoutMs=8000] - Maximum wait time in milliseconds (optional).
     * @returns {Promise<object>} Matching AVS directive object.
     * @example
     * const dir = await this._awaitDownchannelDirective('Alexa.RTCSessionController', 'StartPeerConnection', sessionId);
     */
    _awaitDownchannelDirective(namespace, name, sessionId, timeoutMs = 8000) {
        return new Promise((resolve, reject) => {
            let timer;
            const onDirective = (directive) => {
                const hdr = directive && directive.header;
                const payload = directive && directive.payload;
                if (!hdr || hdr.namespace !== namespace || hdr.name !== name) {
                    return;
                }
                if (sessionId && payload && payload.sessionId && payload.sessionId !== sessionId) {
                    return;
                }
                cleanup();
                resolve(directive);
            };
            const cleanup = () => {
                if (timer) {
                    clearTimeout(timer);
                    this._pendingTimers.delete(timer);
                    timer = null;
                }
                this.removeListener('directive', onDirective);
            };
            timer = setTimeout(() => {
                cleanup();
                reject(new Error(`Timeout waiting on downchannel for ${namespace}.${name}`));
            }, timeoutMs);
            if (typeof timer.unref === 'function') {
                timer.unref();
            }
            this._pendingTimers.add(timer);
            this.on('directive', onDirective);
        });
    }

    /**
     * Starts a LiveView WebRTC session with an Echo Show target endpoint and exchanges offerSdp for answerSdp.
     *
     * @public
     * @method startSession
     * @param {object} params - Session start parameters (mandatory).
     * @param {string} params.endpointId - SmartHome / GraphQL endpoint identifier (amzn1.alexa.endpoint...) (mandatory).
     * @param {string} [params.offerSdp] - Static WebRTC SDP offer generated by the viewer (optional if `createOffer` is provided).
     * @param {Function} [params.createOffer] - Optional async factory `(initContext) => Promise<string>` invoked after `InitiateSession` receives Amazon STUN/TURN `iceServers` (optional).
     * @param {Function} [params.sdpTransformer] - Optional hook `(offerSdp, initiatePayload) => string` to normalize SDP (optional).
     * @param {number} [params.postAnswerGraceMs=1800] - Grace window after StartPeerConnection to catch delayed CameraConnectionFailed directives (optional).
     * @returns {Promise<{ sessionId: string, correlationToken: string, answerSdp: string, iceServers: Array<object>, startLiveView: object }>} Negotiated session result.
     * @example
     * const res = await client.startSession({
     *   endpointId: 'amzn1.alexa.endpoint.b0632814-7e5d-4bf1-a2e6-b6e7e963b14b',
     *   offerSdp
     * });
     */
    async startSession({ endpointId, offerSdp, createOffer, sdpTransformer, postAnswerGraceMs = POST_ANSWER_GRACE_MS } = {}) {
        if (!endpointId || typeof endpointId !== 'string') {
            throw new Error('endpointId is required to start LiveView session');
        }
        const hasStaticOffer = typeof offerSdp === 'string' && offerSdp.length > 0;
        const hasOfferFactory = typeof createOffer === 'function';
        if (!hasStaticOffer && !hasOfferFactory) {
            throw new Error('offerSdp or createOffer is required to start LiveView session');
        }

        let endpoint = await this.ensureReady();
        const requestId = this._uuid();
        let sessionId = null;
        let correlationToken = null;

        // 1. RequestStartLiveView -> expect InitiateSession + StartLiveView
        const startEvent = {
            context: this._buildContext(),
            event: {
                header: {
                    namespace: 'Alexa.Camera.LiveViewController',
                    name: 'RequestStartLiveView',
                    messageId: this._uuid()
                },
                payload: {
                    deviceRequestStartTime: new Date().toISOString(),
                    requestId,
                    sessionType: 'SINGLEVIEW',
                    targets: [endpointId]
                }
            }
        };

        this._log('startSession', `Requesting LiveView for target=${endpointId}`);
        const downchannelInitWaiter = this._awaitDownchannelDirective('Alexa.RTCSessionController', 'InitiateSession', null, 8000);
        downchannelInitWaiter.catch(() => {});

        let startRes = await this._postAvsEvent(endpoint, startEvent);
        const lateRedirect = this._extractSetEndpoint(startRes.directives);
        if (lateRedirect && lateRedirect !== endpoint) {
            this._log('startSession', `Redirecting AVS endpoint from RequestStartLiveView response: ${endpoint} -> ${lateRedirect}`);
            this._closeDownchannel();
            this._closeHttp2Client(endpoint);
            this._avsEndpoint = lateRedirect;
            endpoint = await this._ensureDownchannel();
            startRes = await this._postAvsEvent(endpoint, startEvent);
        }

        let initDirective = startRes.directives.find((d) =>
            d && d.header && d.header.namespace === 'Alexa.RTCSessionController' && d.header.name === 'InitiateSession'
        );
        const startLiveViewDir = startRes.directives.find((d) =>
            d && d.header && d.header.namespace === 'Alexa.Camera.LiveViewController' && d.header.name === 'StartLiveView'
        );

        if (!initDirective) {
            const inlineFailError = this._findInlineSessionFailureError(startRes.directives);
            if (inlineFailError) {
                throw inlineFailError;
            }
            if (startRes.directives.length > 0) {
                const unexpectedNames = startRes.directives
                    .map((d) => (d && d.header ? `${d.header.namespace}.${d.header.name}` : 'unknown'))
                    .join(', ');
                this._log('startSession', `Unexpected directives on RequestStartLiveView: ${unexpectedNames}`);
            }
            this._log('startSession', 'InitiateSession not inline, waiting briefly on downchannel');
            initDirective = await downchannelInitWaiter;
        }

        if (!initDirective || !initDirective.payload || !initDirective.payload.sessionId) {
            throw new Error('AVS InitiateSession missing sessionId');
        }

        sessionId = initDirective.payload.sessionId;
        correlationToken = (initDirective.header && initDirective.header.correlationToken) ||
            initDirective.payload.correlationToken ||
            (startLiveViewDir && startLiveViewDir.header && startLiveViewDir.header.correlationToken) ||
            '';
        const iceServers = Array.isArray(initDirective.payload.iceServers) ? initDirective.payload.iceServers : [];

        this._log(
            'startSession',
            `InitiateSession received (iceServers=${iceServers.length}, trickleICE=${Boolean(initDirective.payload.trickleICE)}, startLiveView=${Boolean(startLiveViewDir)})`
        );

        let remoteFailed = false;
        let onSessionFailure = null;
        let graceTimer = null;
        const failureRejectPromise = new Promise((_, reject) => {
            onSessionFailure = (info) => {
                if (!info || (info.sessionId && info.sessionId !== sessionId)) {
                    return;
                }
                if (!info.sessionId && info.endpointId && info.endpointId !== endpointId) {
                    return;
                }
                remoteFailed = true;
                reject(this._buildSessionFailureError(info.avsCode, info.avsMessage));
            };
            this.on('sessionFailure', onSessionFailure);
        });
        failureRejectPromise.catch(() => {});

        try {
            // 2. Acknowledge LiveViewStarted (204) and generate dynamic WebRTC Offer if requested
            const startedEvent = {
                context: this._buildContext({
                    rtcSessionState: { sessionId, state: 'INITIALIZING' }
                }),
                event: {
                    header: {
                        namespace: 'Alexa.Camera.LiveViewController',
                        name: 'LiveViewStarted',
                        messageId: this._uuid()
                    },
                    payload: { sessionId }
                }
            };

            let rawOfferSdp = offerSdp;
            if (hasOfferFactory) {
                const [, dynamicOfferSdp] = await Promise.race([
                    Promise.all([
                        this._postAvsEvent(endpoint, startedEvent),
                        Promise.resolve().then(() => createOffer({
                            sessionId,
                            correlationToken,
                            endpointId,
                            iceServers,
                            startLiveView: startLiveViewDir ? startLiveViewDir.payload : null,
                            initiateSession: initDirective.payload
                        }))
                    ]),
                    failureRejectPromise
                ]);
                rawOfferSdp = dynamicOfferSdp;
                if (!rawOfferSdp || typeof rawOfferSdp !== 'string') {
                    throw new Error('createOffer callback must return a non-empty SDP string');
                }
            } else {
                await Promise.race([
                    this._postAvsEvent(endpoint, startedEvent),
                    failureRejectPromise
                ]);
            }

            // 3. Log sanitized Offer SDP structure and send OfferGeneratedForSession
            const finalOfferSdp = typeof sdpTransformer === 'function'
                ? sdpTransformer(rawOfferSdp, initDirective.payload)
                : rawOfferSdp;
            this._log('startSession', `Offer SDP summary: ${JSON.stringify(this.inspectSdp(finalOfferSdp))}`);

            const offerEvent = {
                event: {
                    header: {
                        namespace: 'Alexa.RTCSessionController',
                        name: 'OfferGeneratedForSession',
                        messageId: this._uuid(),
                        correlationToken,
                        payloadVersion: '3.1'
                    },
                    payload: {
                        sessionId,
                        sessionDomain: 'SmartHome-LiveView',
                        offer: {
                            format: 'SDP',
                            value: finalOfferSdp
                        }
                    }
                }
            };

            const downchannelPeerWaiter = this._awaitDownchannelDirective('Alexa.RTCSessionController', 'StartPeerConnection', sessionId, 10000);
            downchannelPeerWaiter.catch(() => {});

            const offerRes = await Promise.race([
                this._postAvsEvent(endpoint, offerEvent),
                failureRejectPromise
            ]);
            let peerConnDir = offerRes.directives.find((d) =>
                d && d.header && d.header.namespace === 'Alexa.RTCSessionController' && d.header.name === 'StartPeerConnection'
            );

            if (!peerConnDir) {
                const inlineOfferFailError = this._findInlineSessionFailureError(offerRes.directives);
                if (inlineOfferFailError) {
                    throw inlineOfferFailError;
                }
                this._log('startSession', 'StartPeerConnection not inline, waiting briefly on downchannel');
                peerConnDir = await Promise.race([downchannelPeerWaiter, failureRejectPromise]);
            }

            const answerSdp = peerConnDir && peerConnDir.payload && peerConnDir.payload.answer && peerConnDir.payload.answer.value;
            if (!answerSdp || typeof answerSdp !== 'string') {
                throw new Error('AVS StartPeerConnection response missing answer SDP');
            }

            this._log('startSession', `Answer SDP summary: ${JSON.stringify(this.inspectSdp(answerSdp))}`);

            this._activeSessions.set(sessionId, {
                sessionId,
                correlationToken,
                endpointId,
                endpointUrl: endpoint,
                startedAt: Date.now()
            });

            // 4. Signal SessionConnected and allow a brief grace window to catch delayed CameraConnectionFailed (e.g. closed lens shutter on Echo Show 5)
            const connectedTimer = setTimeout(() => {
                this._pendingTimers.delete(connectedTimer);
                if (!this._activeSessions.has(sessionId) || this._stopped) {
                    return;
                }
                const connectedEvent = {
                    event: {
                        header: {
                            namespace: 'Alexa.RTCSessionController',
                            name: 'SessionConnected',
                            messageId: this._uuid(),
                            correlationToken,
                            payloadVersion: '3.1'
                        },
                        payload: {
                            sessionId,
                            sessionDomain: 'SmartHome-LiveView'
                        }
                    }
                };
                this._postAvsEvent(endpoint, connectedEvent).catch((err) => {
                    this._log('startSession', `SessionConnected non-fatal error: ${err.message}`);
                });
            }, SESSION_CONNECTED_DELAY_MS);
            if (typeof connectedTimer.unref === 'function') {
                connectedTimer.unref();
            }
            this._pendingTimers.add(connectedTimer);

            if (postAnswerGraceMs > 0) {
                const graceWaitPromise = new Promise((resolve) => {
                    graceTimer = setTimeout(() => {
                        this._pendingTimers.delete(graceTimer);
                        graceTimer = null;
                        resolve();
                    }, postAnswerGraceMs);
                    this._pendingTimers.add(graceTimer);
                });
                await Promise.race([graceWaitPromise, failureRejectPromise]);
            }

            return {
                sessionId,
                correlationToken,
                answerSdp,
                iceServers,
                startLiveView: startLiveViewDir ? startLiveViewDir.payload : null
            };
        } catch (err) {
            this._log('startSession', `LiveView negotiation failed after InitiateSession: ${err.message}`);
            if (sessionId) {
                if (remoteFailed) {
                    this._activeSessions.delete(sessionId);
                    await this._sendRemoteStopAcknowledgements(sessionId, endpoint, correlationToken).catch(() => {});
                } else {
                    await this.stopSession(sessionId, correlationToken).catch((stopErr) => {
                        this._log('startSession', `Cleanup stopSession error: ${stopErr.message}`);
                    });
                }
            }
            throw err;
        } finally {
            if (onSessionFailure) {
                this.removeListener('sessionFailure', onSessionFailure);
            }
            if (graceTimer) {
                clearTimeout(graceTimer);
                this._pendingTimers.delete(graceTimer);
            }
        }
    }

    /**
     * Stops an active AVS LiveView session by sending RequestStopLiveView and SessionDisconnected.
     *
     * @public
     * @method stopSession
     * @param {string} sessionId - AVS sessionId returned by startSession (mandatory).
     * @param {string} [correlationToken] - Optional correlationToken if session is not in active cache (optional).
     * @returns {Promise<void>} Resolves once stop events complete.
     * @example
     * await client.stopSession(sessionId);
     */
    async stopSession(sessionId, correlationToken) {
        if (!sessionId || typeof sessionId !== 'string') {
            return;
        }

        const cached = this._activeSessions.get(sessionId);
        this._activeSessions.delete(sessionId);

        const endpoint = (cached && cached.endpointUrl) || this._avsEndpoint || this._bootstrapEndpoint;
        const resolvedCorrelation = correlationToken || (cached && cached.correlationToken) || '';

        const stopLiveViewEvent = {
            context: this._buildContext({
                rtcSessionState: { sessionId, state: 'FINISHING' }
            }),
            event: {
                header: {
                    namespace: 'Alexa.Camera.LiveViewController',
                    name: 'RequestStopLiveView',
                    messageId: this._uuid()
                },
                payload: { sessionId }
            }
        };

        try {
            await this._postAvsEvent(endpoint, stopLiveViewEvent);
        } catch (err) {
            this._log('stopSession', `RequestStopLiveView failed: ${err.message}`);
        }

        const disconnectedEvent = {
            event: {
                header: {
                    namespace: 'Alexa.RTCSessionController',
                    name: 'SessionDisconnected',
                    messageId: this._uuid(),
                    correlationToken: resolvedCorrelation,
                    payloadVersion: '3.1'
                },
                payload: {
                    sessionId,
                    sessionDomain: 'SmartHome-LiveView'
                }
            }
        };

        try {
            await this._postAvsEvent(endpoint, disconnectedEvent);
        } catch (err) {
            this._log('stopSession', `SessionDisconnected failed: ${err.message}`);
        }
    }

    /**
     * Closes downchannels, timers, HTTP/2 connections, and best-effort stops any active LiveView sessions.
     *
     * @public
     * @method disconnect
     * @returns {Promise<void>} Resolves after cleanup finishes.
     * @example
     * await client.disconnect();
     */
    async disconnect() {
        this._stopped = true;
        this._readyPromise = null;

        for (const timer of this._pendingTimers) {
            clearTimeout(timer);
        }
        this._pendingTimers.clear();

        const activeIds = Array.from(this._activeSessions.keys());
        for (const id of activeIds) {
            await this.stopSession(id).catch((err) => {
                this._log('disconnect', `Failed stopping session on disconnect: ${err.message}`);
            });
        }

        this._closeDownchannel();

        for (const origin of Array.from(this._h2Clients.keys())) {
            this._closeHttp2Client(origin);
        }

        this.removeAllListeners();
    }
}

module.exports = AvsLiveViewClient;
