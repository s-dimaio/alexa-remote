'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const AvsLiveViewClient = require('../../avs-liveview.js');
const AlexaRemote = require('../../../alexa-remote.js');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
    try {
        await fn();
        console.log(`  PASS  ${name}`);
        passed += 1;
    } catch (err) {
        console.error(`  FAIL  ${name}: ${err.stack || err.message}`);
        failed += 1;
    }
}

(async () => {
    console.log('Running AVS LiveView unit tests...');

    await runTest('parseBoundary extracts quoted and unquoted boundaries', async () => {
        const client = new AvsLiveViewClient({});
        assert.strictEqual(
            client.parseBoundary('multipart/related; boundary=------abcde123; start=metadata.1796; type="application/json"'),
            '------abcde123'
        );
        assert.strictEqual(
            client.parseBoundary('multipart/related; boundary="quoted-123"'),
            'quoted-123'
        );
        assert.strictEqual(client.parseBoundary('application/json'), null);
    });

    await runTest('buildMultipartEventBody formats okhttp3-compatible multipart/mixed payload', async () => {
        const client = new AvsLiveViewClient({});
        const envelope = { event: { header: { namespace: 'System', name: 'SynchronizeState', messageId: 'm-1' }, payload: {} } };
        const buf = client.buildMultipartEventBody('b-uuid-1', envelope);
        const text = buf.toString('utf8');
        const expectedJson = JSON.stringify(envelope);

        assert.ok(text.startsWith('--b-uuid-1\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Length: '));
        assert.ok(text.includes(`Content-Length: ${Buffer.byteLength(expectedJson, 'utf8')}\r\n\r\n${expectedJson}\r\n--b-uuid-1--\r\n`));
    });

    await runTest('parseMultipartResponse parses single, multi-directive, chunked, and JSON responses', async () => {
        const client = new AvsLiveViewClient({});
        const dualBody = Buffer.from(
            '--------abcde123\r\n' +
            'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
            '{"directive":{"header":{"namespace":"Alexa.RTCSessionController","name":"InitiateSession","correlationToken":"tok-1"},"payload":{"sessionId":"S-1","iceServers":[]}}}\r\n' +
            '--------abcde123\r\n' +
            'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
            '{"directive":{"header":{"namespace":"Alexa.Camera.LiveViewController","name":"StartLiveView"},"payload":{"sessionId":"S-1"}}}\r\n' +
            '--------abcde123--\r\n',
            'utf8'
        );

        const parts = client.parseMultipartResponse('multipart/related; boundary=------abcde123; type="application/json"', dualBody);
        assert.strictEqual(parts.length, 2);
        assert.strictEqual(parts[0].directive.header.name, 'InitiateSession');
        assert.strictEqual(parts[0].directive.payload.sessionId, 'S-1');
        assert.strictEqual(parts[1].directive.header.name, 'StartLiveView');

        const plainJson = client.parseMultipartResponse('application/json', Buffer.from('{"directive":{"header":{"name":"Ping"}}}'));
        assert.strictEqual(plainJson.length, 1);
        assert.strictEqual(plainJson[0].directive.header.name, 'Ping');

        assert.deepStrictEqual(client.parseMultipartResponse('', Buffer.alloc(0)), []);
    });

    await runTest('inspectSdp summarizes media safely without exposing secrets or candidate IPs', async () => {
        const client = new AvsLiveViewClient({});
        const sampleSdp = [
            'v=0',
            'o=- 123 2 IN IP4 127.0.0.1',
            's=-',
            't=0 0',
            'a=group:BUNDLE audio video data',
            'm=audio 9 UDP/TLS/RTP/SAVPF 111',
            'a=mid:audio',
            'a=setup:actpass',
            'a=sendrecv',
            'a=ice-ufrag:SECRET_UFRAG',
            'a=ice-pwd:SECRET_PASSWORD_123456',
            'a=fingerprint:sha-256 AA:BB:CC:DD',
            'a=rtpmap:111 opus/48000/2',
            'a=rtcp-mux',
            'a=candidate:1 1 udp 2122 192.168.1.50 50000 typ host',
            'a=candidate:2 1 udp 1685 8.8.8.8 50001 typ srflx',
            'm=video 9 UDP/TLS/RTP/SAVPF 100',
            'a=mid:video',
            'a=setup:actpass',
            'a=recvonly',
            'a=rtpmap:100 H264/90000',
            'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
            'a=mid:data',
            'a=sctp-port:5000'
        ].join('\r\n');

        const summary = client.inspectSdp(sampleSdp);
        const serialized = JSON.stringify(summary);
        assert.strictEqual(summary.valid, true);
        assert.strictEqual(summary.bundleGroup, 'BUNDLE audio video data');
        assert.strictEqual(summary.mediaCount, 3);
        assert.strictEqual(summary.media[0].type, 'audio');
        assert.strictEqual(summary.media[0].direction, 'sendrecv');
        assert.deepStrictEqual(summary.media[0].candidateTypes, { host: 1, srflx: 1 });
        assert.strictEqual(summary.media[1].direction, 'recvonly');
        assert.deepStrictEqual(summary.media[1].codecs, ['H264/90000']);
        assert.strictEqual(summary.media[2].sctpPort, '5000');

        assert.ok(!serialized.includes('SECRET_UFRAG'));
        assert.ok(!serialized.includes('SECRET_PASSWORD_123456'));
        assert.ok(!serialized.includes('192.168.1.50'));
        assert.ok(!serialized.includes('8.8.8.8'));
        assert.ok(!serialized.includes('AA:BB:CC'));
    });

    await runTest('AvsLiveViewClient handles System.SetEndpoint redirect on downchannel and negotiates startSession/stopSession on EU endpoint', async () => {
        const postedEvents = [];
        const openedDownchannels = [];
        const pingEndpoints = [];
        const logs = [];
        let capabilitiesCalls = 0;

        class MockAvsClient extends AvsLiveViewClient {
            async _openDownchannel(endpointUrl) {
                openedDownchannels.push(endpointUrl);
                this._downchannelStream = { closed: false, destroyed: false, close() {}, destroy() {} };
            }

            _startPingLoop(endpoint) {
                pingEndpoints.push(endpoint);
            }

            async _postAvsEvent(endpointUrl, eventEnvelope) {
                postedEvents.push({ endpointUrl, eventEnvelope });
                const hdr = eventEnvelope.event.header;
                const full = `${hdr.namespace}.${hdr.name}`;

                if (full === 'System.SynchronizeState') {
                    if (endpointUrl === 'https://avs-alexa-13-na.amazon.com') {
                        return {
                            status: 200,
                            directives: [{
                                header: { namespace: 'System', name: 'SetEndpoint', messageId: 'm-ep' },
                                payload: { endpoint: 'https://bob-dispatch-prod-eu.amazon.com' }
                            }]
                        };
                    }
                    return { status: 204, directives: [] };
                }
                if (full === 'Alexa.Camera.LiveViewController.RequestStartLiveView') {
                    return {
                        status: 200,
                        directives: [
                            {
                                header: {
                                    namespace: 'Alexa.RTCSessionController',
                                    name: 'InitiateSession',
                                    messageId: 'm-init',
                                    correlationToken: 'corr-token-123'
                                },
                                payload: {
                                    sessionId: 'AAAA-SESSION-1',
                                    trickleICE: false,
                                    iceServers: [{ urls: ['turn:34.248.0.12:443'] }]
                                }
                            },
                            {
                                header: {
                                    namespace: 'Alexa.Camera.LiveViewController',
                                    name: 'StartLiveView',
                                    messageId: 'm-start'
                                },
                                payload: {
                                    sessionId: 'AAAA-SESSION-1',
                                    role: 'VIEWER'
                                }
                            }
                        ]
                    };
                }
                if (full === 'Alexa.Camera.LiveViewController.LiveViewStarted') {
                    return { status: 204, directives: [] };
                }
                if (full === 'Alexa.RTCSessionController.OfferGeneratedForSession') {
                    assert.strictEqual(hdr.payloadVersion, '3.1');
                    assert.strictEqual(hdr.correlationToken, 'corr-token-123');
                    return {
                        status: 200,
                        directives: [{
                            header: {
                                namespace: 'Alexa.RTCSessionController',
                                name: 'StartPeerConnection',
                                messageId: 'm-answer',
                                correlationToken: 'corr-token-123'
                            },
                            payload: {
                                sessionId: 'AAAA-SESSION-1',
                                sessionDomain: 'SmartHome-LiveView',
                                answer: {
                                    format: 'SDP',
                                    value: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=setup:active\r\na=sendrecv\r\n'
                                }
                            }
                        }]
                    };
                }
                return { status: 204, directives: [] };
            }
        }

        const client = new MockAvsClient({
            getAccessToken: async () => 'Atna|MOCK_TOKEN',
            registerCapabilities: async () => {
                capabilitiesCalls += 1;
                return true;
            },
            logger: (msg) => logs.push(msg)
        });

        const startRes = await client.startSession({
            endpointId: 'amzn1.alexa.endpoint.echo-show-8',
            offerSdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 100\r\na=recvonly\r\n'
        });

        assert.strictEqual(capabilitiesCalls, 1);
        assert.deepStrictEqual(openedDownchannels, [
            'https://avs-alexa-13-na.amazon.com',
            'https://bob-dispatch-prod-eu.amazon.com'
        ]);
        assert.deepStrictEqual(pingEndpoints, ['https://bob-dispatch-prod-eu.amazon.com']);
        assert.strictEqual(startRes.sessionId, 'AAAA-SESSION-1');
        assert.strictEqual(startRes.correlationToken, 'corr-token-123');
        assert.ok(startRes.answerSdp.includes('a=setup:active'));
        assert.strictEqual(startRes.iceServers.length, 1);

        // Wait briefly for SessionConnected background notification
        await new Promise((resolve) => setTimeout(resolve, 350));

        await client.stopSession(startRes.sessionId);

        const steps = postedEvents.map((e) => ({
            endpointUrl: e.endpointUrl,
            name: `${e.eventEnvelope.event.header.namespace}.${e.eventEnvelope.event.header.name}`
        }));
        assert.deepStrictEqual(steps, [
            { endpointUrl: 'https://avs-alexa-13-na.amazon.com', name: 'System.SynchronizeState' },
            { endpointUrl: 'https://bob-dispatch-prod-eu.amazon.com', name: 'System.SynchronizeState' },
            { endpointUrl: 'https://bob-dispatch-prod-eu.amazon.com', name: 'Alexa.Camera.LiveViewController.RequestStartLiveView' },
            { endpointUrl: 'https://bob-dispatch-prod-eu.amazon.com', name: 'Alexa.Camera.LiveViewController.LiveViewStarted' },
            { endpointUrl: 'https://bob-dispatch-prod-eu.amazon.com', name: 'Alexa.RTCSessionController.OfferGeneratedForSession' },
            { endpointUrl: 'https://bob-dispatch-prod-eu.amazon.com', name: 'Alexa.RTCSessionController.SessionConnected' },
            { endpointUrl: 'https://bob-dispatch-prod-eu.amazon.com', name: 'Alexa.Camera.LiveViewController.RequestStopLiveView' },
            { endpointUrl: 'https://bob-dispatch-prod-eu.amazon.com', name: 'Alexa.RTCSessionController.SessionDisconnected' }
        ]);
        assert.ok(logs.every((line) => line.startsWith('Alexa-Remote: ') && !line.includes('MOCK_TOKEN')));

        await client.disconnect();
    });

    await runTest('AlexaRemote.getEndpointIdMap maps DMS serials and prefers physical device over mobile app', async () => {
        const remote = new AlexaRemote();
        remote._options = { amazonPage: 'amazon.it', logger: () => {} };

        assert.strictEqual(remote._getMarketplaceId(), 'APJ6JRA9NG5V4');

        remote.httpsGet = (path, callback, flags) => {
            assert.strictEqual(path, '/nexus/v1/graphql');
            assert.strictEqual(flags.headers['x-amzn-marketplace-id'], 'APJ6JRA9NG5V4');
            assert.strictEqual(flags.headers['x-amzn-client'], 'AlexaApp');
            callback(null, [{
                data: {
                    listEndpoints: {
                        endpoints: [
                            {
                                id: 'amzn1.alexa.endpoint.show8',
                                enablement: 'ENABLED',
                                friendlyNameObject: { value: { text: 'Echo Sala' } },
                                alexaEnabledMetadata: { capabilities: ['SUPPORT_BOTTOM_SHEET_LIVEVIEW'] },
                                legacyIdentifiers: {
                                    dmsIdentifier: {
                                        deviceSerialNumber: { value: { text: 'G090XXXXXXXX0001' } },
                                        deviceType: { value: { text: 'A2UONLFQW0PADH' } }
                                    }
                                }
                            },
                            {
                                id: 'amzn1.alexa.endpoint.phone',
                                legacyIdentifiers: {
                                    dmsIdentifier: {
                                        deviceSerialNumber: { value: { text: 'G090XXXXXXXX0001' } },
                                        deviceType: { value: { text: 'A2TF17PFR55MTB' } }
                                    }
                                }
                            }
                        ]
                    }
                }
            }]);
        };

        const map = await new Promise((resolve, reject) => {
            remote.getEndpointIdMap(true, (err, res) => (err ? reject(err) : resolve(res)));
        });

        assert.strictEqual(map.G090XXXXXXXX0001.endpointId, 'amzn1.alexa.endpoint.show8');
        assert.strictEqual(map.G090XXXXXXXX0001.deviceType, 'A2UONLFQW0PADH');
    });

    await runTest('AlexaRemote.getDeviceLiveViewStatus checks privacy shutter only when ALEXA_PRIVACY_STATE_REPORTER is supported', async () => {
        const remote = new AlexaRemote();
        remote._options = { logger: () => {} };
        let queriedKeys = [];
        let fakeDev = {
            serialNumber: 'G090XXXXXXXX0001',
            deviceAccountId: 'A00872382LY4H4VFGX42Q',
            capabilities: ['LIVE_VIEW']
        };
        remote.find = () => fakeDev;
        remote.getDeviceSettings = (_dev, key, cb) => {
            queriedKeys.push(key);
            if (key === 'liveView') return cb(null, 'ENABLED');
            if (key === 'alexaPrivacyStateReporterPrivacyButtonState') return cb(null, 'ENABLED');
            return cb(null, null);
        };

        // Devices without ALEXA_PRIVACY_STATE_REPORTER (e.g. Echo Show 8) must skip shutter query
        const show8Status = await new Promise((resolve, reject) => {
            remote.getDeviceLiveViewStatus('G090XXXXXXXX0001', (err, res) => (err ? reject(err) : resolve(res)));
        });
        assert.deepStrictEqual(queriedKeys, ['liveView']);
        assert.strictEqual(show8Status.liveViewEnabled, true);
        assert.strictEqual(show8Status.privacyReporterSupported, false);
        assert.strictEqual(show8Status.privacyShutterClosed, false);
        assert.strictEqual(show8Status.privacyButtonStateRaw, null);

        // Devices with ALEXA_PRIVACY_STATE_REPORTER (e.g. Echo Show 5) must check shutter state
        queriedKeys = [];
        fakeDev = {
            serialNumber: 'G090XXXXXXXX0002',
            deviceAccountId: 'A01830053HDMSLEVW0YTG',
            capabilities: ['LIVE_VIEW', 'ALEXA_PRIVACY_STATE_REPORTER']
        };
        const show5Status = await new Promise((resolve, reject) => {
            remote.getDeviceLiveViewStatus('G090XXXXXXXX0002', (err, res) => (err ? reject(err) : resolve(res)));
        });
        assert.deepStrictEqual(queriedKeys, ['liveView', 'alexaPrivacyStateReporterPrivacyButtonState']);
        assert.strictEqual(show5Status.liveViewEnabled, true);
        assert.strictEqual(show5Status.privacyReporterSupported, true);
        assert.strictEqual(show5Status.privacyShutterClosed, true);
        assert.strictEqual(show5Status.privacyButtonStateRaw, 'ENABLED');

        // Graceful fallback when privacy button query returns an error (e.g. 404)
        remote.getDeviceSettings = (_dev, key, cb) => {
            if (key === 'liveView') return cb(null, 'ENABLED');
            return cb(new Error('404 Not Found'));
        };
        const fallbackStatus = await new Promise((resolve, reject) => {
            remote.getDeviceLiveViewStatus('G090XXXXXXXX0002', (err, res) => (err ? reject(err) : resolve(res)));
        });
        assert.strictEqual(fallbackStatus.liveViewEnabled, true);
        assert.strictEqual(fallbackStatus.privacyShutterClosed, false);
        assert.strictEqual(fallbackStatus.privacyButtonStateRaw, null);
    });

    await runTest('AvsLiveViewClient handles remote StopLiveView downchannel directive without RequestStopLiveView', async () => {
        const posted = [];
        const stoppedEvents = [];

        class RemoteStopClient extends AvsLiveViewClient {
            async _postAvsEvent(endpointUrl, eventEnvelope) {
                posted.push({ endpointUrl, name: `${eventEnvelope.event.header.namespace}.${eventEnvelope.event.header.name}`, eventEnvelope });
                return { status: 204, directives: [] };
            }
        }

        const client = new RemoteStopClient({
            getAccessToken: async () => 'Atna|MOCK',
            logger: () => {}
        });
        client._avsEndpoint = 'https://bob-dispatch-prod-eu.amazon.com';
        client._downchannelBoundary = 'test-boundary';
        client._activeSessions.set('AAAA-REMOTE-1', {
            sessionId: 'AAAA-REMOTE-1',
            correlationToken: 'corr-remote',
            endpointId: 'amzn1.alexa.endpoint.show8',
            endpointUrl: 'https://bob-dispatch-prod-eu.amazon.com',
            startedAt: Date.now()
        });
        client.on('sessionStopped', (info) => stoppedEvents.push(info));

        const stopDirectivePart =
            '--test-boundary\r\n' +
            'Content-Type: application/json\r\n\r\n' +
            JSON.stringify({
                directive: {
                    header: {
                        namespace: 'Alexa.Camera.LiveViewController',
                        name: 'StopLiveView',
                        messageId: 'msg-stop-1'
                    },
                    payload: { sessionId: 'AAAA-REMOTE-1' }
                }
            }) +
            '\r\n--test-boundary--\r\n';

        client._downchannelBuffer = Buffer.from(stopDirectivePart, 'utf8');
        client._consumeDownchannelBuffer();

        await new Promise((resolve) => setTimeout(resolve, 30));

        assert.strictEqual(client._activeSessions.has('AAAA-REMOTE-1'), false);
        assert.strictEqual(stoppedEvents.length, 1);
        assert.strictEqual(stoppedEvents[0].sessionId, 'AAAA-REMOTE-1');
        assert.strictEqual(stoppedEvents[0].reason, 'Alexa.Camera.LiveViewController.StopLiveView');
        assert.deepStrictEqual(posted.map((e) => e.name), [
            'Alexa.Camera.LiveViewController.LiveViewStopped',
            'Alexa.RTCSessionController.SessionDisconnected'
        ]);
        await client.disconnect();
    });

    await runTest('AvsLiveViewClient detects retryable HTTP/2 GOAWAY and NGHTTP2_REFUSED_STREAM errors', async () => {
        const client = new AvsLiveViewClient({
            getAccessToken: async () => 'Atna|MOCK',
            logger: () => {}
        });
        assert.strictEqual(client._isRetryableHttp2Error(new Error('Stream closed with error code NGHTTP2_REFUSED_STREAM')), true);
        assert.strictEqual(client._isRetryableHttp2Error({ code: 'ERR_HTTP2_SESSION_ERROR', message: 'GOAWAY' }), true);
        assert.strictEqual(client._isRetryableHttp2Error(new Error('AVS Exception')), false);
        await client.disconnect();
    });

    await runTest('AvsLiveViewClient aborts startSession when CameraConnectionFailed arrives before StartPeerConnection (Echo Show 8 closed shutter)', async () => {
        const posted = [];
        class PreAnswerFailClient extends AvsLiveViewClient {
            async _openDownchannel() {
                this._downchannelStream = { closed: false, destroyed: false, close() {}, destroy() {} };
                this._downchannelBoundary = 'mock-boundary';
            }
            _startPingLoop() {}
            async _postAvsEvent(endpointUrl, eventEnvelope) {
                const name = `${eventEnvelope.event.header.namespace}.${eventEnvelope.event.header.name}`;
                posted.push(name);
                if (name === 'System.SynchronizeState') {
                    return { status: 204, directives: [] };
                }
                if (name === 'Alexa.Camera.LiveViewController.RequestStartLiveView') {
                    return {
                        status: 200,
                        directives: [{
                            header: { namespace: 'Alexa.RTCSessionController', name: 'InitiateSession', correlationToken: 'corr-sh8' },
                            payload: { sessionId: 'AAAA-SH8-CLOSED', iceServers: [] }
                        }]
                    };
                }
                if (name === 'Alexa.Camera.LiveViewController.OfferGeneratedForSession' || name === 'Alexa.RTCSessionController.OfferGeneratedForSession') {
                    setTimeout(() => {
                        this._dispatchDownchannelDirective({
                            header: { namespace: 'Alexa.Camera.LiveViewController', name: 'CameraConnectionFailed' },
                            payload: {
                                sessionId: 'AAAA-SH8-CLOSED',
                                endpointId: 'amzn1.alexa.endpoint.show8',
                                error: { code: 'ENDPOINT_UNREACHABLE', message: 'Camera is turned off' }
                            }
                        });
                    }, 30);
                    return { status: 204, directives: [] };
                }
                return { status: 204, directives: [] };
            }
        }

        const client = new PreAnswerFailClient({
            getAccessToken: async () => 'Atna|MOCK',
            logger: () => {}
        });
        client._avsEndpoint = 'https://bob-dispatch-prod-eu.amazon.com';

        let caught = null;
        try {
            await client.startSession({
                endpointId: 'amzn1.alexa.endpoint.show8',
                offerSdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 100\r\n',
                postAnswerGraceMs: 200
            });
        } catch (err) {
            caught = err;
        }

        assert.ok(caught);
        assert.strictEqual(caught.code, 'LIVEVIEW_CAMERA_UNAVAILABLE');
        assert.strictEqual(caught.avsCode, 'ENDPOINT_UNREACHABLE');
        assert.ok(posted.includes('Alexa.Camera.LiveViewController.LiveViewStopped'));
        assert.ok(posted.includes('Alexa.RTCSessionController.SessionDisconnected'));
        assert.ok(!posted.includes('Alexa.Camera.LiveViewController.RequestStopLiveView'));
        await client.disconnect();
    });

    await runTest('AvsLiveViewClient aborts startSession when CameraConnectionFailed arrives during postAnswerGraceMs (Echo Show 5 closed shutter)', async () => {
        const posted = [];
        class PostAnswerFailClient extends AvsLiveViewClient {
            async _openDownchannel() {
                this._downchannelStream = { closed: false, destroyed: false, close() {}, destroy() {} };
                this._downchannelBoundary = 'mock-boundary';
            }
            _startPingLoop() {}
            async _postAvsEvent(endpointUrl, eventEnvelope) {
                const name = `${eventEnvelope.event.header.namespace}.${eventEnvelope.event.header.name}`;
                posted.push(name);
                if (name === 'System.SynchronizeState') {
                    return { status: 204, directives: [] };
                }
                if (name === 'Alexa.Camera.LiveViewController.RequestStartLiveView') {
                    return {
                        status: 200,
                        directives: [{
                            header: { namespace: 'Alexa.RTCSessionController', name: 'InitiateSession', correlationToken: 'corr-sh5' },
                            payload: { sessionId: 'AAAA-SH5-CLOSED', iceServers: [] }
                        }]
                    };
                }
                if (name === 'Alexa.RTCSessionController.OfferGeneratedForSession') {
                    setTimeout(() => {
                        this._dispatchDownchannelDirective({
                            header: { namespace: 'Alexa.Camera.LiveViewController', name: 'CameraConnectionFailed' },
                            payload: {
                                sessionId: 'AAAA-SH5-CLOSED',
                                endpointId: 'amzn1.alexa.endpoint.show5',
                                error: { code: 'ENDPOINT_UNREACHABLE', message: 'Camera turned off' }
                            }
                        });
                    }, 120);
                    return {
                        status: 200,
                        directives: [{
                            header: { namespace: 'Alexa.RTCSessionController', name: 'StartPeerConnection' },
                            payload: {
                                sessionId: 'AAAA-SH5-CLOSED',
                                answer: { format: 'SDP', value: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 100\r\na=setup:active\r\n' }
                            }
                        }]
                    };
                }
                return { status: 204, directives: [] };
            }
        }

        const client = new PostAnswerFailClient({
            getAccessToken: async () => 'Atna|MOCK',
            logger: () => {}
        });
        client._avsEndpoint = 'https://bob-dispatch-prod-eu.amazon.com';

        let caught = null;
        try {
            await client.startSession({
                endpointId: 'amzn1.alexa.endpoint.show5',
                offerSdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 100\r\n',
                postAnswerGraceMs: 400
            });
        } catch (err) {
            caught = err;
        }

        assert.ok(caught);
        assert.strictEqual(caught.code, 'LIVEVIEW_CAMERA_UNAVAILABLE');
        assert.strictEqual(client._activeSessions.has('AAAA-SH5-CLOSED'), false);
        assert.ok(posted.includes('Alexa.Camera.LiveViewController.LiveViewStopped'));
        await client.disconnect();
    });

    await runTest('AvsLiveViewClient maps CAMERA_BUSY failures from CameraConnectionFailed and StopLiveView', async () => {
        class BusyCameraClient extends AvsLiveViewClient {
            async _openDownchannel() {
                this._downchannelStream = { closed: false, destroyed: false, close() {}, destroy() {} };
                this._downchannelBoundary = 'mock-boundary';
            }
            _startPingLoop() {}
            async _postAvsEvent(endpointUrl, eventEnvelope) {
                const name = `${eventEnvelope.event.header.namespace}.${eventEnvelope.event.header.name}`;
                if (name === 'System.SynchronizeState') {
                    return { status: 204, directives: [] };
                }
                if (name === 'Alexa.Camera.LiveViewController.RequestStartLiveView') {
                    return {
                        status: 200,
                        directives: [{
                            header: { namespace: 'Alexa.Camera.LiveViewController', name: 'CameraConnectionFailed' },
                            payload: {
                                endpointId: 'amzn1.alexa.endpoint.busy',
                                error: { code: 'CAMERA_BUSY', message: 'Camera is busy' }
                            }
                        }]
                    };
                }
                return { status: 204, directives: [] };
            }
        }

        const client = new BusyCameraClient({
            getAccessToken: async () => 'Atna|MOCK',
            logger: () => {}
        });
        client._avsEndpoint = 'https://bob-dispatch-prod-eu.amazon.com';

        let caught = null;
        try {
            await client.startSession({
                endpointId: 'amzn1.alexa.endpoint.busy',
                offerSdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 100\r\n'
            });
        } catch (err) {
            caught = err;
        }

        assert.ok(caught);
        assert.strictEqual(caught.code, 'LIVEVIEW_CAMERA_BUSY');
        assert.strictEqual(caught.avsCode, 'CAMERA_BUSY');

        const stopFailures = [];
        client.on('sessionFailure', (info) => stopFailures.push(info));
        client._dispatchDownchannelDirective({
            header: { namespace: 'Alexa.Camera.LiveViewController', name: 'StopLiveView' },
            payload: {
                sessionId: 'AAAA-BUSY-STOP',
                endpointId: 'amzn1.alexa.endpoint.busy',
                status: 'MEDIA_SOURCE_NOT_FOUND',
                error: { code: 'CAMERA_BUSY', message: 'Camera is currently busy' }
            }
        });
        assert.strictEqual(stopFailures.length, 1);
        assert.strictEqual(stopFailures[0].avsCode, 'CAMERA_BUSY');
        await client.disconnect();
    });

    await runTest('AvsLiveViewClient supports async createOffer callback receiving InitiateSession iceServers and cleans up on error', async () => {
        const posted = [];
        let receivedIceServers = null;
        class DynamicOfferClient extends AvsLiveViewClient {
            async _openDownchannel() {
                this._downchannelStream = { closed: false, destroyed: false, close() {}, destroy() {} };
                this._downchannelBoundary = 'mock-boundary';
            }
            _startPingLoop() {}
            async _postAvsEvent(endpointUrl, eventEnvelope) {
                const name = `${eventEnvelope.event.header.namespace}.${eventEnvelope.event.header.name}`;
                posted.push(name);
                if (name === 'System.SynchronizeState') {
                    return { status: 204, directives: [] };
                }
                if (name === 'Alexa.Camera.LiveViewController.RequestStartLiveView') {
                    return {
                        status: 200,
                        directives: [{
                            header: { namespace: 'Alexa.RTCSessionController', name: 'InitiateSession', correlationToken: 'corr-dyn' },
                            payload: {
                                sessionId: 'AAAA-DYN-1',
                                iceServers: [{ urls: ['stun:mrs-eu.cmds-tachyon.com:3478'] }]
                            }
                        }]
                    };
                }
                if (name === 'Alexa.RTCSessionController.OfferGeneratedForSession') {
                    return {
                        status: 200,
                        directives: [{
                            header: { namespace: 'Alexa.RTCSessionController', name: 'StartPeerConnection' },
                            payload: {
                                sessionId: 'AAAA-DYN-1',
                                answer: { format: 'SDP', value: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 100\r\na=setup:active\r\n' }
                            }
                        }]
                    };
                }
                return { status: 204, directives: [] };
            }
        }

        const client = new DynamicOfferClient({
            getAccessToken: async () => 'Atna|MOCK',
            logger: () => {}
        });
        client._avsEndpoint = 'https://bob-dispatch-prod-eu.amazon.com';

        const session = await client.startSession({
            endpointId: 'amzn1.alexa.endpoint.dyn',
            postAnswerGraceMs: 0,
            createOffer: async (initCtx) => {
                receivedIceServers = initCtx.iceServers;
                return 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 100\r\n';
            }
        });

        assert.strictEqual(session.sessionId, 'AAAA-DYN-1');
        assert.ok(Array.isArray(receivedIceServers) && receivedIceServers.length === 1);
        assert.strictEqual(receivedIceServers[0].urls[0], 'stun:mrs-eu.cmds-tachyon.com:3478');
        await client.stopSession(session.sessionId);

        posted.length = 0;
        let factoryError = null;
        try {
            await client.startSession({
                endpointId: 'amzn1.alexa.endpoint.dyn',
                postAnswerGraceMs: 0,
                createOffer: async () => {
                    throw new Error('ICE gathering failed');
                }
            });
        } catch (err) {
            factoryError = err;
        }
        assert.ok(factoryError);
        assert.strictEqual(factoryError.message, 'ICE gathering failed');
        assert.ok(posted.includes('Alexa.Camera.LiveViewController.RequestStopLiveView'));
        await client.disconnect();
    });

    console.log(`\navs-liveview.test.js summary: ${passed} passed, ${failed} failed`);
    if (failed > 0) {
        process.exit(1);
    }
})();
