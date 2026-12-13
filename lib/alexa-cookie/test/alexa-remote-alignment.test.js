const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const testName = 'alexa-remote-alignment';
const outputDir = process.env.ALEXA_COOKIE_TEST_OUTPUT_DIR || path.join(__dirname, '..', 'test-output');
const outputFile = path.join(outputDir, `${testName}.txt`);
const lines = [];

function line(value = '') {
    lines.push(value);
}

function writeOutput() {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(outputFile, `${lines.join('\n')}\n`);
}

function recordAssertion(description, fn) {
    try {
        fn();
        line(`${description}: PASS`);
    } catch (err) {
        line(`${description}: FAIL`);
        writeOutput();
        throw err;
    }
}

const remoteFile = path.join(__dirname, '..', '..', '..', 'alexa-remote.js');
const http2File = path.join(__dirname, '..', '..', '..', 'alexa-http2push.js');
const remoteSource = fs.readFileSync(remoteFile, 'utf8');
const http2Source = fs.readFileSync(http2File, 'utf8');

function createMockHttps(calls) {
    return {
        request(options, callback) {
            const req = new EventEmitter();
            let body = '';
            req.write = (chunk) => {
                body += chunk;
            };
            req.end = () => {
                const call = {
                    host: options.host,
                    path: options.path,
                    method: options.method,
                    headers: Object.assign({}, options.headers),
                    body
                };
                calls.push(call);

                const res = new EventEmitter();
                res.statusCode = 200;
                res.headers = {};
                let responsePayload = '{}';
                if (options.path === '/auth/token') {
                    responsePayload = JSON.stringify({
                        access_token: 'Atna|SECRET_ACCESS_TOKEN_SHOULD_NOT_BE_LOGGED',
                        token_type: 'bearer',
                        expires_in: 3600
                    });
                } else if (options.path.includes('/app/secure/your-skills-page')) {
                    responsePayload = JSON.stringify([
                        {
                            block: 'data',
                            contents: [
                                {
                                    id: 'skillsPageData',
                                    contents: {
                                        products: [
                                            {
                                                productMetadata: { skillId: 'amzn1.ask.skill.1' },
                                                title: 'Test Skill',
                                                productDetails: { skillTypes: ['SMART_HOME'] }
                                            }
                                        ]
                                    }
                                }
                            ]
                        }
                    ]);
                }
                callback(res);
                res.emit('data', Buffer.from(responsePayload));
                res.emit('end');
            };
            return req;
        }
    };
}

function loadAlexaRemote(calls) {
    const module = { exports: {} };
    const sandbox = {
        Buffer,
        URL,
        setTimeout,
        clearTimeout,
        __dirname: path.dirname(remoteFile),
        console,
        module,
        exports: module.exports,
        require(name) {
            if (name === 'https') return createMockHttps(calls);
            if (name === './lib/alexa-cookie/alexa-cookie.js') {
                return { getDeviceAppName: () => 'com.amazon.dee.app' };
            }
            if (name.startsWith('./') || name.startsWith('../')) {
                return require(path.resolve(path.dirname(remoteFile), name));
            }
            return require(name);
        }
    };
    vm.runInNewContext(remoteSource, sandbox, { filename: remoteFile });
    return module.exports;
}

function testHttp2UserAgent() {
    let capturedHeaders = null;
    const module = { exports: {} };
    const sandbox = {
        Buffer,
        setTimeout,
        clearTimeout,
        __dirname: path.dirname(http2File),
        console,
        module,
        exports: module.exports,
        require(name) {
            if (name === 'http2') {
                return {
                    connect(_url, onConnect) {
                        const client = new EventEmitter();
                        client.request = (headers) => {
                            capturedHeaders = headers;
                            const stream = new EventEmitter();
                            stream.destroy = () => {};
                            return stream;
                        };
                        client.destroy = () => {};
                        setTimeout(onConnect, 0);
                        return client;
                    }
                };
            }
            if (name.startsWith('./') || name.startsWith('../')) {
                return require(path.resolve(path.dirname(http2File), name));
            }
            return require(name);
        }
    };
    vm.runInNewContext(http2Source, sandbox, { filename: http2File });
    const AlexaHttp2Push = module.exports;
    const push = new AlexaHttp2Push({ amazonPage: 'amazon.it' }, (cb) => cb('Atna|PUSH_TOKEN'));
    return new Promise((resolve) => {
        const originalConnect = push.connect.bind(push);
        push.connect();
        setTimeout(() => {
            push.disconnect();
            resolve(capturedHeaders);
        }, 25);
        void originalConnect;
    });
}

(async () => {
    try {
        line('TEST: alexa-remote alignment and bugfixes');
        line('');

        const calls = [];
        const logs = [];
        const AlexaRemote = loadAlexaRemote(calls);
        const alexa = new AlexaRemote();
        alexa.baseUrl = 'eu-api-alexa.amazon.it';
        alexa.cookie = 'csrf=-123456; session-id=123';
        alexa.csrf = '-123456';
        alexa.cookieData = {
            refreshToken: 'Atnr|REFRESH',
            deviceAppName: 'com.amazon.dee.app',
            deviceSerial: 'dd013f12e2bd4ef98b1949dc8ef25a32'
        };
        alexa._options = {
            amazonPage: 'amazon.it',
            logger: (msg) => logs.push(msg)
        };

        await new Promise((resolve, reject) => {
            alexa.getAuthApiBearerToken((err) => (err ? reject(err) : resolve()));
        });
        const tokenCall = calls.find((c) => c.path === '/auth/token');

        recordAssertion('getAuthApiBearerToken uses JSON body and hides token from logs', () => {
            assert.ok(tokenCall);
            assert.strictEqual(tokenCall.headers['Content-Type'], 'application/json');
            assert.strictEqual(tokenCall.headers['x-amzn-identity-auth-domain'], 'api.amazon.it');
            assert.ok(tokenCall.headers['X-Amzn-RequestId']);
            assert.ok(tokenCall.headers['User-Agent'].includes('Android/17/Pixel 6'));
            const body = JSON.parse(tokenCall.body);
            assert.strictEqual(body.requested_token_type, 'access_token');
            assert.strictEqual(body.map_version.current_version, '20260904N');
            assert.strictEqual(body.device_metadata.device_serial, 'dd013f12e2bd4ef98b1949dc8ef25a32');
            assert.ok(!logs.some((msg) => msg.includes('SECRET_ACCESS_TOKEN_SHOULD_NOT_BE_LOGGED')));
            assert.ok(!logs.some((msg) => msg.includes('Atnr|REFRESH')));
        });

        await new Promise((resolve) => {
            alexa.endpoints = null;
            alexa.httpsGetAuthApi('/v1/test', (err) => {
                recordAssertion('httpsGetAuthApi guards null endpoints cleanly without throwing', () => {
                    assert.ok(err && typeof err.message === 'string');
                    assert.match(err.message, /No endpoint set for alexaApiUrl/);
                });
                resolve();
            });
        });

        await new Promise((resolve, reject) => {
            alexa.endpoints = {
                alexaApiUrl: 'https://api.eu.amazonalexa.com',
                skillsStoreUrl: 'https://skills-store-eu.amazon.it'
            };
            alexa.authApiBearerToken = 'Atna|CACHED_TOKEN';
            alexa.authApiBearerExpiry = Date.now() + 60000;
            alexa.httpsGetAuthApi('/v1/test', (err) => (err ? reject(err) : resolve()));
        });
        const authApiCall = calls.find((c) => c.path === '/v1/test');
        recordAssertion('httpsGetAuthApi prefixes Bearer on Authorization header', () => {
            assert.ok(authApiCall);
            assert.strictEqual(authApiCall.headers.authorization, 'Bearer Atna|CACHED_TOKEN');
        });

        await new Promise((resolve, reject) => {
            alexa.getUsersMe((err) => (err ? reject(err) : resolve()));
        });
        const usersMeCall = calls.find((c) => c.path.startsWith('/api/users/me'));
        recordAssertion('getUsersMe targets Android platform and PitanguiBridge Pixel 6 UA', () => {
            assert.ok(usersMeCall);
            assert.strictEqual(usersMeCall.path, '/api/users/me?platform=android&version=');
            assert.ok(usersMeCall.headers['User-Agent'].startsWith('PitanguiBridge/2.2.739222.0-[PLATFORM=Android][MANUFACTURER=Google][RELEASE=17][BRAND=google][SDK=37][MODEL=Pixel 6]'));
        });

        await new Promise((resolve, reject) => {
            alexa.getMusicProviders(() =>
                alexa.getSmarthomeEntities(() =>
                    alexa.getFireTVEntities(() =>
                        alexa.getSmarthomeBehaviourActionDefinitions(() =>
                            alexa.getRoutineSoundList((err) => (err ? reject(err) : resolve()))
                        )
                    )
                )
            );
        });
        const routineCalls = calls.filter((c) => c.path.startsWith('/api/behaviors/'));
        recordAssertion('Routines & SmartHome endpoints send single routines-version 3.0.294761 without 3.0.264101 override', () => {
            assert.strictEqual(routineCalls.length, 5);
            for (const c of routineCalls) {
                assert.strictEqual(c.headers['routines-version'], '3.0.294761');
                assert.strictEqual(c.headers['Routines-Version'], undefined);
            }
        });

        await new Promise((resolve, reject) => {
            alexa.getSkills((err) => (err ? reject(err) : resolve()));
        });
        const skillsCall = calls.find((c) => c.path.startsWith('/app/secure/your-skills-page'));
        recordAssertion('getSkills uses endpoints.skillsStoreUrl when resolved', () => {
            assert.ok(skillsCall);
            assert.strictEqual(skillsCall.host, 'skills-store-eu.amazon.it');
        });

        const http2Headers = await testHttp2UserAgent();
        recordAssertion('AlexaHttp2Push uses okhttp/4.12.0 user-agent', () => {
            assert.ok(http2Headers);
            assert.strictEqual(http2Headers['user-agent'], 'okhttp/4.12.0');
        });

        line('');
        line('RESULT: PASS');
        writeOutput();
    } catch (err) {
        if (!lines.includes('RESULT: PASS')) {
            line('');
            line('RESULT: FAIL');
            writeOutput();
        }
        throw err;
    }
})();
