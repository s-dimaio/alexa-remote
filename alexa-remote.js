const crypto = require('crypto');
const https = require('https');
const querystring = require('querystring');
const os = require('os');
//const AlexaWsMqtt = require('./alexa-wsmqtt.js');
const AlexaHttp2Push = require('./alexa-http2push.js');
const AvsLiveViewClient = require('./lib/avs-liveview.js');
const { v1: uuidv1 } = require('uuid');
const zlib = require('zlib');
const fsPath = require('path');

const EventEmitter = require('events');

const officialUserAgent = 'PitanguiBridge/2.2.739222.0-[PLATFORM=Android][MANUFACTURER=Google][RELEASE=17][BRAND=google][SDK=37][MODEL=Pixel 6]';

const MARKETPLACE_BY_AMAZON_PAGE = {
    'amazon.it': 'APJ6JRA9NG5V4',
    'amazon.de': 'A1PA6795UKMFR9',
    'amazon.co.uk': 'A1F83G8C2ARO7P',
    'amazon.com': 'ATVPDKIKX0DER',
    'amazon.fr': 'A13V1IB3VIYZZH',
    'amazon.es': 'A1RKKUPIHCS9HS',
    'amazon.ca': 'A2EUQ1WTGCTBG2',
    'amazon.co.jp': 'A1VC38T7YXB528',
    'amazon.com.au': 'A39IBJ37TRP1C6',
    'amazon.in': 'A21TJRUUN4KGV',
    'amazon.nl': 'A1805IZSGTT6HS',
    'amazon.com.br': 'A2Q3Y263D00KWC',
    'amazon.com.mx': 'A1AM78C64UM0Y8',
    'amazon.se': 'A2NODRKZP88ZB9',
    'amazon.pl': 'A1C3SOZRARQ6R3',
    'amazon.com.tr': 'A33AVAJ2PDY3EV',
    'amazon.ae': 'A2VIGQ35RCS4UG',
    'amazon.sa': 'A17E79C6D8DWNP',
    'amazon.sg': 'A19VAU5U5O7RUS',
    'amazon.com.be': 'AMEN7PMS3EDWL',
    'amazon.eg': 'ARBP9OOSHTCHU'
};

const DevicesChannelListEndpointsGraphQlQuery = `query devicesChannelListEndpoints {
  listEndpoints(listEndpointsInput: {includeHouseholdDevices: true}) {
    endpoints {
      id
      enablement
      friendlyNameObject {
        value {
          text
        }
      }
      alexaEnabledMetadata {
        iconId
        isVisible
        category
        capabilities
      }
      legacyIdentifiers {
        dmsIdentifier {
          deviceSerialNumber {
            value {
              text
            }
          }
          deviceType {
            value {
              text
            }
          }
        }
        chrsIdentifier {
          entityId
        }
      }
    }
  }
}
`;

function _00(val) {
    let s = val.toString();
    while (s.length < 2) s = `0${s}`;
    return s;
}

const SmartHomeEndpointsGraphQlQuery = `query Endpoints {
  endpoints {
    items {
      endpointId
      id
      friendlyName
      displayCategories {
        primary {
          value
        }
      }
      legacyIdentifiers {
          dmsIdentifier {
              deviceType {
                  type
                  value {
                      text
                  }
              }
              deviceSerialNumber {
                  type
                  value {
                      text
                  }
              }
          }
      }
      legacyAppliance {
        applianceId
        applianceTypes
        endpointTypeId
        friendlyName
        friendlyDescription
        manufacturerName
        connectedVia
        modelName
        entityId
        actions
        mergedApplianceIds
        capabilities
        applianceNetworkState
        version
        isEnabled
        customerDefinedDeviceType
        customerPreference
        alexaDeviceIdentifierList
        aliases
        driverIdentity
        additionalApplianceDetails
        isConsentRequired
        applianceKey
        appliancePairs
        deduplicatedPairs
        entityPairs
        deduplicatedAliasesByEntityId
        relations
      }
      serialNumber {
        value {
          text
        }
      }
      enablement
      model {
        value {
          text
        }
      }
      manufacturer {
        value {
          text
        }
      }
      features {
        name
        operations {
          name
        }
      }
    }
  }
}
`;


class AlexaRemote extends EventEmitter {

    constructor() {
        super();

        this.serialNumbers = {};
        this.names = {};
        this.friendlyNames = {};
        this.lastAuthCheck = null;
        this.cookie = null;
        this.csrf = null;
        this.cookieData = null;
        this.ownerCustomerId = null;
        this.endpoints = null;

        this.baseUrl = 'alexa.amazon.de';

        this.authApiBearerToken = null;
        this.authApiBearerExpiry = null;

        this.activityCsrfToken = null;
        this.activityCsrfTokenExpiry = null;
        this.activityCsrfTokenReferer = null;

        this.lastVolumes = {};
        this.lastEqualizer = {};
        this.lastPushedActivity = {};
        this.lastWakePushed = {};
        this.lastPushedRecordKeys = [];

        this.activityUpdateQueue = [];
        this.activityUpdateNotFoundCounter = 0;
        this.activityUpdateTimeout = null;
        this.activityUpdateRunning = false;

        this.commsId = null;
        this._selfConversationId = null;
        this._selfLastMessageId = 0;

        this.avsLiveView = null;
        this._endpointIdMap = null;
        this._endpointIdMapFetchedAt = 0;
    }

    /**
     * Sets and parses the cookie session data for Alexa API requests.
     * Preserves all session cookies including extended registration cookies (x-acbit, sess-at-acbit, etc.).
     *
     * @public
     * @method setCookie
     * @param {string|object} _cookie - The cookie string or registration data object containing localCookie, csrf, and token metadata (mandatory).
     * @returns {void}
     * @example
     * alexaRemote.setCookie('csrf=12345; session-id=259-...; ubid-acbit=262-...; at-acbit=Atza|...; x-acbit=HvSt...; sess-at-acbit=xAOR...');
     * // Or passing registration object:
     * alexaRemote.setCookie({ localCookie: 'csrf=12345; ...', refreshToken: 'Atnr|...' });
     */
    setCookie(_cookie) {
        if (!_cookie) return;
        if (typeof _cookie === 'string') {
            this.cookie = _cookie;
        }
        else if (_cookie && typeof _cookie === 'object') {
            if (_cookie.localCookie && typeof _cookie.localCookie === 'string') {
                this.cookie = _cookie.localCookie;
                this._options.formerRegistrationData = this.cookieData = _cookie;
            }
            else if (_cookie.cookie && typeof _cookie.cookie === 'string') {
                this.cookie = _cookie.cookie;
                this._options.formerRegistrationData = this.cookieData = this.cookieData || _cookie;
            }
            else if (_cookie.cookie && typeof _cookie.cookie === 'object') {
                return this.setCookie(_cookie.cookie);
            }
        }

        if (!this.cookie || typeof this.cookie !== 'string') return;
        const ar = this.cookie.match(/csrf=([^;]+)/);
        if (ar && ar.length >= 2) {
            this.csrf = ar[1];
        }
        if (!this.csrf) {
            this.cookie = null;
            return;
        }
        this._options = this._options || {};
        this._options.csrf = this.csrf;
        this._options.cookie = this.cookie;
        this.macDms = this._options.macDms = this._options.macDms || (this.cookieData && this.cookieData.macDms);
        if (this._lastEmittedCookie !== this.cookie || this._lastEmittedCsrf !== this.csrf) {
            this._lastEmittedCookie = this.cookie;
            this._lastEmittedCsrf = this.csrf;
            this.emit('cookie', this.cookie, this.csrf, this.macDms);
        }
    }

    init(cookie, callback) {
        if (typeof cookie === 'object') {
            this._options = cookie;
            if (!this._options.userAgent) {
                const platform = os.platform();
                if (platform === 'win32') {
                    this._options.userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
                }
                /*else if (platform === 'darwin') {
                    this._options.userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_12_4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/57.0.2987.133 Safari/537.36';
                }*/
                else {
                    this._options.userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
                }
            }
            if (this._options.apiUserAgentPostfix === undefined) {
                this._options.apiUserAgentPostfix = `AlexaRemote/${require(fsPath.join(__dirname, 'package.json')).version}`;
            }
            this._options.amazonPage = this._options.amazonPage || 'amazon.de';
            this.baseUrl = `alexa.${this._options.amazonPage}`;

            cookie = this._options.cookie;
        }
        this._options.logger && this._options.logger(`Alexa-Remote: Use as User-Agent: ${this._options.userAgent}`);
        this._options.logger && this._options.logger(`Alexa-Remote: Use as API User-Agent Postfix: ${this._options.apiUserAgentPostfix}`);
        this._options.logger && this._options.logger(`Alexa-Remote: Use as Login-Amazon-URL: ${this._options.amazonPage}`);
        if (this._options.alexaServiceHost) this.baseUrl = this._options.alexaServiceHost;
        this._options.logger && this._options.logger(`Alexa-Remote: Use as Base-URL: ${this.baseUrl}`);
        this._options.alexaServiceHost = this.baseUrl;
        if (this._options.refreshCookieInterval !== undefined && this._options.cookieRefreshInterval === undefined) {
            this._options.cookieRefreshInterval = this._options.refreshCookieInterval;
            delete this._options.refreshCookieInterval;
        }
        if (this._options.cookieRefreshInterval !== 0) {
            this._options.cookieRefreshInterval = this._options.cookieRefreshInterval || 4 * 24 * 60 * 60 * 1000; // Auto Refresh after 4 days
        }
        if (this._options.cookieRefreshInterval < 0 || this._options.cookieRefreshInterval > 2147483646) {
            this._options.cookieRefreshInterval = 4 * 24 * 60 * 60 * 1000; // Auto Refresh after 4 days
        }

        const self = this;
        function getCookie(callback) {
            if (!self.cookie) {
                self._options.logger && self._options.logger('Alexa-Remote: No cookie given, generate one');
                self._options.cookieJustCreated = true;
                self.generateCookie(self._options.email, self._options.password, function(err, res) {
                    if (!err && res) {
                        self.setCookie(res); // update
                        self.alexaCookie.stopProxyServer();
                        return callback (null);
                    }
                    callback(err);
                });
            }
            else {
                self._options.logger && self._options.logger('Alexa-Remote: cookie was provided');
                if (self._options.formerRegistrationData) {
                    const tokensValidSince = Date.now() - self._options.formerRegistrationData.tokenDate;
                    if (tokensValidSince < 24 * 60 * 60 * 1000 && self._options.macDms && self._options.formerRegistrationData.dataVersion === 2) {
                        return callback(null);
                    }
                    self._options.logger && self._options.logger('Alexa-Remote: former registration data exist, try refresh');
                    self._options.logger && self._options.logger(JSON.stringify(self._options.formerRegistrationData));
                    self.refreshCookie(function(err, res) {
                        if (err || !res) {
                            self._options.logger && self._options.logger('Alexa-Remote: Error from refreshing cookies');
                            self.cookie = null;
                            return getCookie(callback); // error on refresh
                        }
                        self.setCookie(res); // update
                        return callback(null);
                    });
                }
                else {
                    callback(null);
                }
            }
        }

        this.setCookie(cookie); // set initial cookie
        getCookie((err) => {
            if (typeof callback === 'function') callback = callback.bind(this);
            if (err) {
                this._options.logger && this._options.logger('Alexa-Remote: Error from retrieving cookies');
                return callback && callback(err);
            }
            if (!this.csrf) return callback && callback(new Error('no csrf found'));
            this.checkAuthentication((authenticated, err) => {
                if (err && authenticated === null) {
                    return callback && callback(new Error(`Error while checking Authentication: ${err}`));
                }
                this._options.logger && this._options.logger(`Alexa-Remote: Authentication checked: ${authenticated}`);
                if ((!authenticated && !this._options.cookieJustCreated) || !this.macDms) {
                    this._options.logger && !this.macDms && this._options.logger('Alexa-Remote: JWT missing, forcing a refresh ...');
                    this._options.logger && this._options.logger('Alexa-Remote: Cookie was set, but authentication invalid');
                    delete this._options.cookie;
                    delete this._options.csrf;
                    delete this._options.localCookie;
                    delete this._options.macDms;
                    return this.init(this._options, callback);
                }
                this.lastAuthCheck = new Date().getTime();
                if (this.cookieRefreshTimeout) {
                    clearTimeout(this.cookieRefreshTimeout);
                    this.cookieRefreshTimeout = null;
                }
                if (this._options.cookieRefreshInterval) {
                    this.cookieRefreshTimeout = setTimeout(() => {
                        this.cookieRefreshTimeout = null;
                        this._options.cookie = this.cookieData;
                        delete this._options.csrf;
                        this.init(this._options, callback);
                    }, this._options.cookieRefreshInterval);
                }
                this.getEndpoints((err, endpoints) => {
                    if (!err && endpoints && endpoints.websiteApiUrl) {
                        this.endpoints = endpoints;
                        this.baseUrl = this.endpoints.websiteApiUrl.replace(/^https?:\/\//, '');
                        this._options.logger && this._options.logger(`Alexa-Remote: Change Base URL for API calls to ${this.baseUrl}`);
                    } else {
                        this._options.logger && this._options.logger(`Alexa-Remote: Could not query endpoints: ${err}`);
                    }
                    this.prepare(() => {
                        if (this._options.useWsMqtt || this._options.usePushConnection) {
                            this.initPushConnection();
                        }
                        callback && callback();
                    });
                });
            });
        });
    }

    prepare(callback) {
        this.getAccount((err, result) => {
            if (!err && result && Array.isArray(result)) {
                const selectedCommsId = this._selectSignedInCommsId(result);
                if (selectedCommsId) {
                    this.commsId = selectedCommsId;
                }
            }

            this.initDeviceState(() =>
                this.initWakewords(() =>
                    this.initBluetoothState(() =>
                        this.initNotifications(() => {
                            if (this._options.autoQueryActivityOnTrigger) {
                                this.prefetchActivityCsrf(() => callback && callback());
                            } else {
                                callback && callback();
                            }
                        })
                    )
                )
            );
        });
        return this;
    }

    initNotifications(callback) {
        if (!this._options.notifications) return callback && callback();
        this.getNotifications((err, res) => {
            if (err || !res || !res.notifications || !Array.isArray(res.notifications)) return callback && callback();

            for (const serialNumber of Object.keys(this.serialNumbers)) {
                this.serialNumbers[serialNumber].notifications = [];
            }

            res.notifications.forEach((noti) => {
                const device = this.find(noti.deviceSerialNumber);
                if (!device) {
                    //TODO: new stuff
                    return;
                }
                if (noti.alarmTime && !noti.originalTime && noti.originalDate && noti.type !== 'Timer' && !noti.rRuleData) {
                    const now = new Date(noti.alarmTime);
                    noti.originalTime = `${_00(now.getHours())}:${_00(now.getMinutes())}:${_00(now.getSeconds())}.000`;
                }
                noti.set = this.changeNotification.bind(this, noti);
                noti.delete = this.deleteNotification.bind(this, noti);
                noti.cancel = this.cancelNotification.bind(this, noti);
                device.notifications.push(noti);
            });
            callback && callback();
        });
    }

    initWakewords(callback) {
        this.getWakeWords((err, wakeWords) => {
            if (err || !wakeWords || !Array.isArray(wakeWords.wakeWords)) return callback && callback();

            wakeWords.wakeWords.forEach((o) => {
                const device = this.find(o.deviceSerialNumber);
                if (!device) {
                    //TODO: new stuff
                    return;
                }
                if (typeof o.wakeWord === 'string') {
                    device.wakeWord = o.wakeWord.toLowerCase();
                }
            });
            callback && callback();
        });
    }

    initDeviceState(callback) {
        this.getDevices((err, result) => {
            if (!err && result && Array.isArray(result.devices)) {
                this.getDevicePreferences((err, devicePrefs) => {
                    const devicePreferences = {};
                    if (!err && devicePrefs && devicePrefs.devicePreferences && Array.isArray(devicePrefs.devicePreferences)) {
                        devicePrefs.devicePreferences.forEach(pref => {
                            devicePreferences[pref.deviceSerialNumber] = pref;
                        });
                    }

                    const customerIds = {};
                    const joinedDevices = [];

                    result.devices.forEach((device) => {
                        joinedDevices.push(device);
                        if (device.appDeviceList && device.appDeviceList.length) {
                            device.appDeviceList.forEach(subDevice => {
                                const appDevice = Object.assign({}, device, subDevice);
                                appDevice.parentDeviceSerialNumber = device.serialNumber;
                                appDevice.appDeviceList = [];
                                joinedDevices.push(appDevice);
                            });
                        }
                    });

                    const processedSerialNumbers = [];
                    joinedDevices.forEach((device) => {
                        const existingDevice = this.find(device.serialNumber);
                        if (!existingDevice) {
                            this.serialNumbers[device.serialNumber] = device;
                        }
                        else {
                            if (device.parentDeviceSerialNumber && processedSerialNumbers.includes(device.serialNumber)) return;
                            device = Object.assign(existingDevice, device);
                        }
                        processedSerialNumbers.push(device.serialNumber);

                        if (devicePreferences[device.serialNumber]) {
                            device.preferences = devicePreferences[device.serialNumber];
                        }

                        let name = device.accountName;
                        this.names[name] = device;
                        this.names[name.toLowerCase()] = device;
                        if (device.deviceTypeFriendlyName) {
                            name += ` (${device.deviceTypeFriendlyName})`;
                            this.names[name] = device;
                            this.names[name.toLowerCase()] = device;
                        }
                        //device._orig = JSON.parse(JSON.stringify(device));
                        device._name = name;
                        device.sendCommand = this.sendCommand.bind(this, device);
                        device.setTunein = this.setTunein.bind(this, device);
                        device.playAudible = this.playAudible.bind(this, device);
                        device.rename = this.renameDevice.bind(this, device);
                        device.setDoNotDisturb = this.setDoNotDisturb.bind(this, device);
                        device.delete = this.deleteDevice.bind(this, device);
                        device.getDevicePreferences = this.getDevicePreferences.bind(this, device);
                        device.setDevicePreferences = this.setDevicePreferences.bind(this, device);
                        device.getNotificationSounds = this.getNotificationSounds.bind(this, device);
                        device.setDevicePreferences = this.setDevicePreferences.bind(this, device);
                        device.getDeviceNotificationState = this.getDeviceNotificationState.bind(this, device);
                        device.setDeviceNotificationVolume = this.setDeviceNotificationVolume.bind(this, device);
                        device.setDeviceAscendingAlarmState = this.setDeviceAscendingAlarmState.bind(this, device);
                        device.getDeviceNotificationDefaultSound = this.getDeviceNotificationDefaultSound.bind(this, device);
                        device.setDeviceNotificationDefaultSound = this.setDeviceNotificationDefaultSound.bind(this, device);
                        if (device.deviceTypeFriendlyName) this.friendlyNames[device.deviceTypeFriendlyName] = device;
                        if (customerIds[device.deviceOwnerCustomerId] === undefined) customerIds[device.deviceOwnerCustomerId] = 0;
                        customerIds[device.deviceOwnerCustomerId] += 1;
                        device.isControllable = (
                            device.capabilities.includes('AUDIO_PLAYER') ||
                            device.capabilities.includes('AMAZON_MUSIC') ||
                            device.capabilities.includes('TUNE_IN')||
                            device.capabilities.includes('AUDIBLE') ||
                            device.deviceFamily === 'FIRE_TV'
                        );
                        device.hasMusicPlayer = (
                            device.capabilities.includes('AUDIO_PLAYER') ||
                            device.capabilities.includes('AMAZON_MUSIC') ||
                            device.deviceFamily === 'FIRE_TV'
                        );
                        device.isMultiroomDevice = (device.clusterMembers.length > 0);
                        device.isMultiroomMember = (device.parentClusters.length > 0);
                    });
                    //this.ownerCustomerId = Object.keys(customerIds)[0]; // this could end in the wrong one!
                    callback && callback();
                });
            }
            else {
                callback && callback();
            }
        });
    }

    initBluetoothState(callback) {
        if (this._options.bluetooth) {
            this.getBluetooth((err, res) => {
                if (err || !res || !Array.isArray(res.bluetoothStates)) {
                    this._options.bluetooth = false;
                    return callback && callback ();
                }
                const self = this;
                res.bluetoothStates.forEach((bt) => {
                    if (bt.pairedDeviceList && this.serialNumbers[bt.deviceSerialNumber]) {
                        this.serialNumbers[bt.deviceSerialNumber].bluetoothState = bt;
                        bt.pairedDeviceList.forEach((d) => {
                            bt[d.address] = d;
                            d.connect = function (on, cb) {
                                self[on ? 'connectBluetooth' : 'disconnectBluetooth'] (self.serialNumbers[bt.deviceSerialNumber], d.address, cb);
                            };
                            d.unpaire = function (val, cb) {
                                self.unpaireBluetooth (self.serialNumbers[bt.deviceSerialNumber], d.address, cb);
                            };
                        });
                    }
                });
                callback && callback();
            });
        } else {
            callback && callback();
        }
    }

    stopProxyServer(callback) {
        if (!this.alexaCookie) {
            return callback && callback();
        }
        this.alexaCookie.stopProxyServer(callback);
    }

    /** 
     * @deprecated Use isPushConnected instead
     */
    isWsMqttConnected() {
        return this.isPushConnected();
    }

    isPushConnected() {
        return this.alexahttp2Push && this.alexahttp2Push.isConnectedV2();
    }

    /**
     * Actively verify push connection with HTTP/2 ping
     * More reliable than isPushConnected() but slower (~100ms)
     * Use this when you need absolute certainty
     * @param {Function} callback - (isConnected: boolean)
     */
    verifyPushConnection(callback) {
        if (!this.alexahttp2Push) {
            return callback && callback(false);
        }

        // Fast pre-check
        if (!this.alexahttp2Push.isConnectedV2()) {
            return callback && callback(false);
        }

        // Active ping verification
        this.alexahttp2Push.ping((err, duration, isAlive) => {
            callback && callback(isAlive);
        });
    }

    /**
     * @deprecated
     */
    initWsMqttConnection() {
        return this.initPushConnection();
    }

    /**
     * Emits an instant ws-device-wake event for Level 1 wake identification with debounce.
     *
     * @private
     * @method _emitDeviceWake
     * @param {string} deviceSerialNumber - Device serial number (mandatory).
     * @param {string} [deviceType] - Device type identifier (optional).
     * @param {string} [destinationUserId] - Customer ID associated with the interaction (optional).
     * @param {string} [source='unknown'] - Internal directive source triggering wake detection (optional).
     * @returns {void}
     * @example
     * this._emitDeviceWake('G090XG09948232KQ', 'A1RABVCI4QCIKC', 'A2K2PM2ME3GRHJ', 'focus_change');
     */
    _emitDeviceWake(deviceSerialNumber, deviceType, destinationUserId, source = 'unknown') {
        if (!deviceSerialNumber) return;
        this.lastWakePushed = this.lastWakePushed || {};
        const now = Date.now();
        if (this.lastWakePushed[deviceSerialNumber] && (now - this.lastWakePushed[deviceSerialNumber] < 1500)) {
            return;
        }
        this.lastWakePushed[deviceSerialNumber] = now;
        this._options.logger && this._options.logger(`Alexa-Remote: ws-device-wake emitted for ${deviceSerialNumber} (source=${source})`);
        this.emit('ws-device-wake', {
            deviceSerialNumber: deviceSerialNumber,
            deviceType: deviceType || null,
            destinationUserId: destinationUserId || null,
            timestamp: now
        });
    }

    simulateActivity(deviceSerialNumber, destinationUserId) {
        if (!this._options.autoQueryActivityOnTrigger) return;
        const alreadyQueued = this.activityUpdateQueue.some(
            entry => entry.deviceSerialNumber === deviceSerialNumber && entry.destinationUserId === destinationUserId
        );
        if (alreadyQueued) return;

        this._options.logger && this._options.logger(`Alexa-Remote: Simulate activity for ${deviceSerialNumber} with destinationUserId ${destinationUserId} ... fetch in 1.5s`);

        this.activityUpdateQueue.push({
            deviceSerialNumber: deviceSerialNumber,
            destinationUserId: destinationUserId,
            activityTimestamp: Date.now(),
            notFoundCount: 0
        });

        if (this.activityUpdateRunning) {
            return;
        }

        if (this.activityUpdateTimeout) {
            clearTimeout(this.activityUpdateTimeout);
            this.activityUpdateTimeout = null;
        }
        this.activityUpdateTimeout = setTimeout(() => {
            this.activityUpdateTimeout = null;
            this.getPushedActivities();
        }, 1500);
    }

    initPushConnection() {
        if (this.alexahttp2Push) {
            this.alexahttp2Push.removeAllListeners();
            this.alexahttp2Push.disconnect();
            this.alexahttp2Push = null;
        }
        if (!this.authApiBearerToken) {
            this.updateApiBearerToken((err) => {
                if (err) {
                    this._options.logger && this._options.logger('Alexa-Remote: Initializing WS-MQTT Push Connection failed because no Access-Token available!');
                } else {
                    return this.initPushConnection();
                }
            });
            return;
        }
        this.alexahttp2Push = new AlexaHttp2Push(this._options, (callback) => {
            this._options.logger && this._options.logger('Alexa-Remote: Update access token ...');
            this.updateApiBearerToken((err) => {
                if (err) {
                    this._options.logger && this._options.logger('Alexa-Remote: Initializing WS-MQTT Push Connection failed because no Access-Token available!');
                    callback(null);
                } else {
                    callback(this.authApiBearerToken);
                }
            });
        });
        if (!this.alexahttp2Push) return;

        this._options.logger && this._options.logger('Alexa-Remote: Initialize WS-MQTT Push Connection');

        this.alexahttp2Push.on('disconnect', (retries, msg) => {
            this.emit('ws-disconnect', retries, msg);
        });
        this.alexahttp2Push.on('error', (error) => {
            this.emit('ws-error', error);
        });
        this.alexahttp2Push.on('connect', () => {
            this.emit('ws-connect');
        });
        this.alexahttp2Push.on('unknown', (incomingMsg) => {
            const summary = incomingMsg && typeof incomingMsg === 'object'
                ? `len=${incomingMsg.length ?? 0} contentType=${incomingMsg.contentType || 'none'} hasJson=${Boolean(incomingMsg.hasJson)}`
                : `type=${typeof incomingMsg} len=${incomingMsg ? String(incomingMsg).length : 0}`;
            this._options.logger && this._options.logger(
                `Alexa-Remote: Push unknown frame ${summary}`
            );
            this.emit('ws-unknown-message', incomingMsg);
        });
        this.alexahttp2Push.on('directive-other', (info) => {
            this._options.logger && this._options.logger(
                `Alexa-Remote: HTTP2 directive-other namespace=${info?.namespace || 'none'} name=${info?.name || 'none'} topKeys=${info?.topKeys || 'none'} directiveKeys=${info?.directiveKeys || 'none'} payloadKeys=${info?.payloadKeys || 'none'}`
            );
            this.emit('ws-directive-other', info);
        });
        this.alexahttp2Push.on('unexpected-response', (msg) => {
            const msgStr = msg ? String(msg) : '';
            const reason = msgStr.includes(':') ? msgStr.split(':').slice(-1)[0].trim() : 'unknown';
            this._options.logger && this._options.logger(
                `Alexa-Remote: HTTP2 unexpected-response len=${msgStr.length} reason=${reason}`
            );
            this.emit('ws-unexpected-response', { length: msgStr.length, reason });
        });
        this.alexahttp2Push.on('command', (command, payload) => {
            this.emit('command', { 'command': command, 'payload': payload });

            switch(command) {
                case 'PUSH_DOPPLER_CONNECTION_CHANGE':
                    /*
                    {
                        'destinationUserId': 'A3NSX4MMJVG96V',
                        'dopplerId': {
                            'deviceSerialNumber': 'c6c113ab49ff498185aa1ee5eb50cd73',
                            'deviceType': 'A3H674413M2EKB'
                        },
                        'dopplerConnectionState': 'OFFLINE' / 'ONLINE'
                    }
                    */
                    this.emit('ws-device-connection-change', {
                        destinationUserId: payload.destinationUserId,
                        deviceSerialNumber: payload.dopplerId.deviceSerialNumber,
                        deviceType: payload.dopplerId.deviceType,
                        connectionState: payload.dopplerConnectionState
                    });
                    return;
                case 'PUSH_BLUETOOTH_STATE_CHANGE':
                    /*
                    {
                        'destinationUserId': 'A3NSX4MMJVG96V',
                        'dopplerId': {
                            'deviceSerialNumber': 'G090LF09643202VS',
                            'deviceType': 'A3S5BH2HU6VAYF'
                        },
                        'bluetoothEvent': 'DEVICE_DISCONNECTED',
                        'bluetoothEventPayload': null,
                        'bluetoothEventSuccess': false/true
                    }
                    */
                    this.emit('ws-bluetooth-state-change', {
                        destinationUserId: payload.destinationUserId,
                        deviceSerialNumber: payload.dopplerId.deviceSerialNumber,
                        deviceType: payload.dopplerId.deviceType,
                        bluetoothEvent: payload.bluetoothEvent,
                        bluetoothEventPayload: payload.bluetoothEventPayload,
                        bluetoothEventSuccess: payload.bluetoothEventSuccess
                    });
                    return;
                case 'PUSH_AUDIO_PLAYER_STATE':
                    /*
                    {
                        'destinationUserId': 'A3NSX4MMJVG96V',
                        'mediaReferenceId': '2868373f-058d-464c-aac4-12e12aa58883:2',
                        'dopplerId': {
                            'deviceSerialNumber': 'G090LF09643202VS',
                            'deviceType': 'A3S5BH2HU6VAYF'
                        },
                        'error': false,
                        'audioPlayerState': 'INTERRUPTED', / 'FINISHED' / 'PLAYING'
                        'errorMessage': null
                    }
                    */
                    this.emit('ws-audio-player-state-change', {
                        destinationUserId: payload.destinationUserId,
                        deviceSerialNumber: payload.dopplerId.deviceSerialNumber,
                        deviceType: payload.dopplerId.deviceType,
                        mediaReferenceId: payload.mediaReferenceId,
                        audioPlayerState: payload.audioPlayerState, //  'INTERRUPTED', / 'FINISHED' / 'PLAYING'
                        error: payload.error,
                        errorMessage: payload.errorMessage
                    });
                    return;
                case 'PUSH_MEDIA_QUEUE_CHANGE':
                    /*
                    {
                        'destinationUserId': 'A3NSX4MMJVG96V',
                        'changeType': 'NEW_QUEUE',
                        'playBackOrder': null,
                        'trackOrderChanged': false,
                        'loopMode': null,
                        'dopplerId': {
                            'deviceSerialNumber': 'G090LF09643202VS',
                            'deviceType': 'A3S5BH2HU6VAYF'
                        }
                    }
                    */
                    this.emit('ws-media-queue-change', {
                        destinationUserId: payload.destinationUserId,
                        deviceSerialNumber: payload.dopplerId.deviceSerialNumber,
                        deviceType: payload.dopplerId.deviceType,
                        changeType: payload.changeType,
                        playBackOrder: payload.playBackOrder,
                        trackOrderChanged: payload.trackOrderChanged,
                        loopMode: payload.loopMode
                    });
                    return;
                case 'PUSH_MEDIA_CHANGE':
                    /*
                    {
                        'destinationUserId': 'A3NT1OXG4QHVPX',
                        'mediaReferenceId': '71c4d721-0e94-4b3e-b912-e1f27fcebba1:1',
                        'dopplerId': {
                            'deviceSerialNumber': 'G000JN0573370K82',
                            'deviceType': 'A1NL4BVLQ4L3N3'
                        }
                    }
                    */
                    this.emit('ws-media-change', {
                        destinationUserId: payload.destinationUserId,
                        deviceSerialNumber: payload.dopplerId.deviceSerialNumber,
                        deviceType: payload.dopplerId.deviceType,
                        mediaReferenceId: payload.mediaReferenceId
                    });
                    return;
                case 'PUSH_MEDIA_PROGRESS_CHANGE':
                    /*
                    {
                        "destinationUserId": "A2Z2SH760RV43M",
                        "progress": {
                            "mediaProgress": 899459,
                            "mediaLength": 0
                        },
                        "dopplerId": {
                            "deviceSerialNumber": "G2A0V7048513067J",
                            "deviceType": "A18O6U1UQFJ0XK"
                        },
                        "mediaReferenceId": "c4a72dbe-ef6b-42b7-8104-0766aa32386f:1"
                    }
                    */
                    this.emit('ws-media-progress-change', {
                        destinationUserId: payload.destinationUserId,
                        deviceSerialNumber: payload.dopplerId.deviceSerialNumber,
                        deviceType: payload.dopplerId.deviceType,
                        mediaReferenceId: payload.mediaReferenceId,
                        mediaProgress: payload.progress ? payload.progress.mediaProgress : null,
                        mediaLength: payload.progress ? payload.progress.mediaLength : null
                    });
                    return;
                case 'PUSH_VOLUME_CHANGE':
                    /*
                    {
                        'destinationUserId': 'A3NSX4MMJVG96V',
                        'dopplerId': {
                            'deviceSerialNumber': 'c6c113ab49ff498185aa1ee5eb50cd73',
                            'deviceType': 'A3H674413M2EKB'
                        },
                        'isMuted': false,
                        'volumeSetting': 50
                    }
                    */
                    // Only treat PUSH_VOLUME_CHANGE as an interaction trigger when paired with a recent unconsumed equalizer push;
                    // standalone unchanged PUSH_VOLUME_CHANGE messages are periodic device telemetry/heartbeats.
                    const volSerial = payload.dopplerId.deviceSerialNumber;
                    const volNow = Date.now();
                    let volWakeMatched = false;
                    if (
                        this.lastEqualizer[volSerial] &&
                        !this.lastEqualizer[volSerial].wakeConsumed &&
                        Math.abs(volNow - this.lastEqualizer[volSerial].updated) < 500
                    ) {
                        this.lastEqualizer[volSerial].wakeConsumed = true;
                        volWakeMatched = true;
                        this._emitDeviceWake(volSerial, payload.dopplerId.deviceType, payload.destinationUserId, 'volume+eq');
                        this.simulateActivity(volSerial, payload.destinationUserId);
                    }
                    this.lastVolumes[volSerial] = {
                        volumeSetting: payload.volumeSetting,
                        isMuted: payload.isMuted,
                        updated: volNow,
                        wakeConsumed: volWakeMatched
                    };
                    const devVol = this.find(payload.dopplerId.deviceSerialNumber);
                    if (devVol) {
                        devVol.volume = payload.volumeSetting;
                    }

                    this.emit('ws-volume-change', {
                        destinationUserId: payload.destinationUserId,
                        deviceSerialNumber: payload.dopplerId.deviceSerialNumber,
                        deviceType: payload.dopplerId.deviceType,
                        isMuted: payload.isMuted,
                        volume: payload.volumeSetting
                    });
                    return;
                case 'PUSH_CONTENT_FOCUS_CHANGE':
                    /*
                    {
                        'destinationUserId': 'A3NSX4MMJVG96V',
                        'clientId': '{value=Dee-Domain-Music}',
                        'dopplerId': {
                            'deviceSerialNumber': 'G090LF09643202VS',
                            'deviceType': 'A3S5BH2HU6VAYF'
                        },
                        'deviceComponent': 'com.amazon.dee.device.capability.audioplayer.AudioPlayer'
                    }
                    */
                    if (payload && payload.dopplerId && payload.dopplerId.deviceSerialNumber) {
                        this._emitDeviceWake(payload.dopplerId.deviceSerialNumber, payload.dopplerId.deviceType, payload.destinationUserId, 'focus_change');
                        this.simulateActivity(payload.dopplerId.deviceSerialNumber, payload.destinationUserId);
                    }

                    this.emit('ws-content-focus-change', {
                        destinationUserId: payload.destinationUserId,
                        deviceSerialNumber: payload.dopplerId.deviceSerialNumber,
                        deviceType: payload.dopplerId.deviceType,
                        deviceComponent: payload.deviceComponent
                    });
                    return;
                case 'PUSH_EQUALIZER_STATE_CHANGE':
                    /*
                    {
                        'destinationUserId': 'A3NSX4MMJVG96V',
                        'bass': 0,
                        'treble': 0,
                        'dopplerId': {
                            'deviceSerialNumber': 'G090LA09751707NU',
                            'deviceType': 'A2M35JJZWCQOMZ'
                        },
                        'midrange': 0
                    }
                    */
                    // Only treat PUSH_EQUALIZER_STATE_CHANGE as an interaction trigger when paired with a recent unconsumed volume push;
                    // standalone equalizer pushes do not reliably indicate a voice wake.
                    const eqSerial = payload.dopplerId.deviceSerialNumber;
                    const eqNow = Date.now();
                    let eqWakeMatched = false;
                    if (
                        this.lastVolumes[eqSerial] &&
                        !this.lastVolumes[eqSerial].wakeConsumed &&
                        Math.abs(eqNow - this.lastVolumes[eqSerial].updated) < 500
                    ) {
                        this.lastVolumes[eqSerial].wakeConsumed = true;
                        eqWakeMatched = true;
                        this._emitDeviceWake(eqSerial, payload.dopplerId.deviceType, payload.destinationUserId, 'eq+volume');
                        this.simulateActivity(eqSerial, payload.destinationUserId);
                    }
                    this.lastEqualizer[eqSerial] = {
                        bass: payload.bass,
                        treble: payload.treble,
                        midrange: payload.midrange,
                        updated: eqNow,
                        wakeConsumed: eqWakeMatched
                    };

                    this.emit('ws-equilizer-state-change', {
                        destinationUserId: payload.destinationUserId,
                        deviceSerialNumber: payload.dopplerId.deviceSerialNumber,
                        deviceType: payload.dopplerId.deviceType,
                        bass: payload.bass,
                        treble: payload.treble,
                        midrange: payload.midrange
                    });
                    return;
                case 'PUSH_NOTIFICATION_CHANGE':
                    /*
                    {
                        'destinationUserId': 'A3NSX4MMJVG96V',
                        'dopplerId': {
                            'deviceSerialNumber': 'G090LF09643202VS',
                            'deviceType': 'A3S5BH2HU6VAYF'
                        },
                        'eventType': 'UPDATE',
                        'notificationId': 'd676d954-3c34-3559-83ac-606754ff6ec1',
                        'notificationVersion': 2
                    }
                    */
                    this.emit('ws-notification-change', {
                        destinationUserId: payload.destinationUserId,
                        deviceSerialNumber: payload.dopplerId.deviceSerialNumber,
                        deviceType: payload.dopplerId.deviceType,
                        eventType: payload.eventType,
                        notificationId: payload.notificationId,
                        notificationVersion: payload.notificationVersion
                    });
                    return;

                case 'PUSH_ACTIVITY':
                    /*
                    {
                        'destinationUserId': 'A3NSX4MMJVG96V',
                        'key': {
                            'entryId': '1533932315288#A3S5BH2HU6VAYF#G090LF09643202VS',
                            'registeredUserId': 'A3NSX4MMJVG96V'
                        },
                        'timestamp': 1533932316865
                    }

                    {
                        '_disambiguationId': null,
                        'activityStatus': 'SUCCESS', // DISCARDED_NON_DEVICE_DIRECTED_INTENT // FAULT
                        'creationTimestamp': 1533932315288,
                        'description': '{\'summary\':\'spiel Mike Oldfield von meine bibliothek\',\'firstUtteranceId\':\'TextClient:1.0/2018/08/10/20/G090LF09643202VS/18:35::TNIH_2V.cb0c133b-3f90-4f7f-a052-3d105529f423LPM\',\'firstStreamId\':\'TextClient:1.0/2018/08/10/20/G090LF09643202VS/18:35::TNIH_2V.cb0c133b-3f90-4f7f-a052-3d105529f423LPM\'}',
                        'domainAttributes': '{\'disambiguated\':false,\'nBestList\':[{\'entryType\':\'PlayMusic\',\'mediaOwnerCustomerId\':\'A3NSX4MMJVG96V\',\'playQueuePrime\':false,\'marketplace\':\'A1PA6795UKMFR9\',\'imageURL\':\'https://album-art-storage-eu.s3.amazonaws.com/93fff3ba94e25a666e300facd1ede29bf84e6e17083dc7e60c6074a77de71a1e_256x256.jpg?response-content-type=image%2Fjpeg&x-amz-security-token=FQoGZXIvYXdzEP3%2F%2F%2F%2F%2F%2F%2F%2F%2F%2FwEaDInhZqxchOhE%2FCQ3bSKrAWGE9OKTrShkN7rSKEYzYXH486T6c%2Bmcbru4RGEGu9Sq%2BL%2FpG5o2EWsHnRULSM4cpreC1KG%2BIfzo8nuskQk8fklDgIyrK%2B%2B%2BFUm7rxmTKWBjavbKQxEtrnQATgo7%2FghmztEmXC5r742uvyUyAjZcZ4chCezxa%2Fkbr00QTv1HX18Hj5%2FK4cgItr5Kyv2bfmFTZ2Jlvr8IbAQn0X0my1XpGJyjUuW8IGIPhqiCQyi627fbBQ%3D%3D&AWSAccessKeyId=ASIAZZLLX6KM4MGDNROA&Expires=1533935916&Signature=OozE%2FmJbIVVvK2CRhpa2VJPYudE%3D\',\'artistName\':\'Mike Oldfield\',\'serviceName\':\'CLOUD_PLAYER\',\'isAllSongs\':true,\'isPrime\':false}]}',
                        'domainType': null,
                        'feedbackAttributes': null,
                        'id': 'A3NSX4MMJVG96V#1533932315288#A3S5BH2HU6VAYF#G090LF09643202VS',
                        'intentType': null,
                        'providerInfoDescription': null,
                        'registeredCustomerId': 'A3NSX4MMJVG96V',
                        'sourceActiveUsers': null,
                        'sourceDeviceIds': [{
                            'deviceAccountId': null,
                            'deviceType': 'A3S5BH2HU6VAYF',
                            'serialNumber': 'G090LF09643202VS'
                        }],
                        'utteranceId': 'TextClient:1.0/2018/08/10/20/G090LF09643202VS/18:35::TNIH_2V.cb0c133b-3f90-4f7f-a052-3d105529f423LPM',
                        'version': 1
                    }
                    */
                    this.activityUpdateQueue.push(payload);
                    if (this.activityUpdateTimeout) {
                        clearTimeout(this.activityUpdateTimeout);
                        this.activityUpdateTimeout = null;
                    }
                    this.activityUpdateTimeout = setTimeout(() => {
                        this.activityUpdateTimeout = null;
                        this.getPushedActivities();
                    }, 200);
                    return;

                case 'PUSH_TODO_CHANGE': // does not exist?
                case 'PUSH_LIST_CHANGE': // does not exist?
                case 'PUSH_LIST_ITEM_CHANGE':
                    /*
					{
						destinationUserId:'A12XXXXXWISGT',
						listId:'YW16bjEuYWNjb3VudC5BRzJGWEpGWE5DRDZNVzNRSUdFM0xLWkZCWFhRLVRBU0s=',
						eventName:'itemCreated',
						version:1,
						listItemId:'c6852978-bb79-44dc-b7e5-8f5e577432cf'
					}
					*/
                    this.emit('ws-todo-change', {
                        destinationUserId: payload.destinationUserId,
                        eventType: payload.eventName, // itemCreated, itemUpdated (including checked ToDo), itemDeleted
                        listId: payload.listId,
                        listItemVersion: payload.version,
                        listItemId: payload.listItemId
                    });
                    return;

                case 'NotifyNowPlayingUpdated': 
                /*
                {
                    "customerId": "xxxxxxxxxxxxxx",
                    "taskSessionId": "amzn1.echo-api.session.xxxx4c76-xxxx-4973-xxxx-991ab77fxxxx",
                    "cause": "PLAYBACK_STARTED",
                    "mediaId": "spotify:track:xxxxMr6RmIusYH7Kkgxxxx",
                    "playerState": "PLAYING",
                    "nowPlayingData": {
                        "@class": "com.amazon.alexa.media.access.shared.model.MusicNowPlayingData",
                        "transport": {
                            "playPause": "ENABLED",
                            "next": "ENABLED",
                            "previous": "ENABLED",
                            "shuffle": "ENABLED",
                            "repeat": "ENABLED",
                            "seekForward": "HIDDEN",
                            "seekBackward": "HIDDEN",
                            "thumbsUp": "HIDDEN",
                            "thumbsDown": "HIDDEN"
                        },
                        "progress": {
                            "visible": true,
                            "mediaProgress": 613,
                            "mediaLength": 199773,
                            "allowScrubbing": true,
                            "showTiming": true
                        },
                        "playerState": "PLAYING",
                        "queueId": "spotify:playlist:xxxxdQZF1DZ06evO2fxxxx",
                        "mediaId": "spotify:track:xxxxMr6RmIusYH7Kkgxxxx",
                        "quality": {
                            "name": "Default Quality",
                            "badge": {
                                "altText": null,
                                "url": "",
                                "contentType": null
                            }
                        },
                        "provider": {
                            "providerName": "Spotify",
                            "providerLogo": {
                                "altText": "Spotify",
                                "url": "https://music-service-provider-logos.s3.amazonaws.com/dms-gui-logos/wordmark-logos/Spotify.png",
                                "contentType": "image/*"
                            }
                        },
                        "mainArt": {
                            "altText": null,
                            "contentType": "image/jpeg",
                            "tinyUrl": "https://i.scdn.co/image/xxxx16d000048517xxxx60b64750a177449xxxx",
                            "smallUrl": "https://i.scdn.co/image/xxxx16d000048517xxxx60b64750a177449xxxx",
                            "mediumUrl": "https://i.scdn.co/image/xxxx16d000048517xxxx60b64750a177449xxxx",
                            "largeUrl": "https://i.scdn.co/image/xxxx16d000048517xxxx60b64750a177449xxxx",
                            "fullUrl": "https://i.scdn.co/image/xxxx16d000048517xxxx60b64750a177449xxxx"
                        },
                        "infoText": {
                            "title": "[Song Title]",
                            "subText1": "[Song Artist]",
                            "subText2": "[Albumn Title]]",
                            "multiLineMode": false
                        },
                        "mediaReference": {
                            "namespace": "Alexa.Media.ExternalMediaPlayer",
                            "name": "item",
                            "value": "{\"contentId\":\"spotify:playlist:xxxxdQZF1DZ06evO2fxxxx\",\"externalItemId\":\"spotify:track:xxxxMr6RmIusYH7Kkgxxxx\"}"
                        }
                    }
                    */
                   const nowPlaying = payload?.update?.update?.nowPlayingData ?? null;
                   
                   this.emit('ws-now-playing-updated', {
                        customerId: payload?.customerId ?? null,
                        taskSessionId: payload?.update?.taskSessionId ?? null,
                        cause: payload?.update?.update?.cause ?? null,
                        mediaId: nowPlaying?.mediaId ?? null,
                        playerState: nowPlaying?.playerState ?? null,
                        nowPlayingData: nowPlaying
                    });
                    return; 
                case 'PUSH_MICROPHONE_STATE':
                case 'PUSH_DELETE_DOPPLER_ACTIVITIES':
                case 'PUSH_DEVICE_SETUP_STATE_CHANGE':
                case 'NotifyMediaSessionsUpdated':
                    return;

            }

            const unmappedKeys = payload && typeof payload === 'object' ? Object.keys(payload).join(',') : typeof payload;
            this._options.logger && this._options.logger(`Alexa-Remote: Unmapped push command=${command} keys=${unmappedKeys}`);
            this.emit('ws-unknown-command', command, payload);
        });

        this.alexahttp2Push.connect();
    }

    getPushedActivities() {
        if (!this._options.autoQueryActivityOnTrigger) return;
        this._options.logger && this._options.logger(`Alexa-Remote: Get pushed activities ... ${this.activityUpdateQueue.length} entries in queue (already running: ${this.activityUpdateRunning})`);
        if (this.activityUpdateRunning || !this.activityUpdateQueue.length) return;
        this.activityUpdateRunning = true;
        let earliestActionDate = Date.now();
        this.activityUpdateQueue.forEach(entry => {
            if (entry.activityTimestamp < earliestActionDate) earliestActionDate = entry.activityTimestamp;
        });
        this.getCustomerHistoryRecords({
            maxRecordSize: this.activityUpdateQueue.length + 2,
            filter: false,
            forceRequest: true,
            startTime: earliestActionDate - 60000,
        }, (err, res) => {
            this.activityUpdateRunning = false;
            if (err && (!err.message || !err.message.includes('no body'))) {
                const errText = this._formatError(err);
                this._options.logger && this._options.logger(`Alexa-Remote: Error querying customer history records: ${errText}`);
                const isTransportError = Boolean(
                    err.name === 'AggregateError' ||
                    ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE'].includes(err.code) ||
                    (typeof err.message === 'string' && /^(Timeout|Connection Closed)$/i.test(err.message))
                );
                if (!isTransportError) {
                    this.activityCsrfToken = null;
                    this.activityCsrfTokenExpiry = null;
                }
                err = null;
                res = [];
            } else if (!res || (err && err.message.includes('no body'))) {
                err = null;
                res = [];
            }
            if (!err) {
                res.reverse();
                this._options.logger && this._options.logger(`Alexa-Remote: Activity data ${JSON.stringify(res)}`); // TODO REMOVE

                let lastFoundQueueIndex = -1;
                const completedEntries = new Set();
                const resolvedByUser = [];
                this.activityUpdateQueue.forEach((entry, queueIndex) => {
                    if (entry.key) { // deprecated
                        const found = res.findIndex(activity => activity.data.recordKey.endsWith(`#${entry.key.entryId}`) && activity.data.customerId === entry.key.registeredUserId);

                        if (found === -1) {
                            entry.notFoundCount = (entry.notFoundCount || 0) + 1;
                            this._options.logger && this._options.logger(`Alexa-Remote: Activity for id ${entry.key.entryId} not found`);
                            if (entry.notFoundCount > 1) {
                                completedEntries.add(entry);
                            }
                        } else {
                            lastFoundQueueIndex = queueIndex;
                            completedEntries.add(entry);
                            const activity = res.splice(found, 1)[0];
                            this._options.logger && this._options.logger(`Alexa-Remote: Activity found entry ${found} for Activity ID ${entry.key.entryId}`);
                            activity.destinationUserId = entry.destinationUserId;
                            this.emit('ws-device-activity', activity);
                        }
                    } else {
                        const lastPushedActivity = this.lastPushedActivity[entry.deviceSerialNumber] || Date.now() - 30000;
                        const found = res.filter(activity => activity.data.recordKey.endsWith(`#${entry.deviceSerialNumber}`) && activity.data.customerId === entry.destinationUserId && activity.creationTimestamp >= entry.activityTimestamp - 10000 && activity.creationTimestamp > lastPushedActivity); // Only if current stuff is found

                        if (found.length === 0) {
                            entry.notFoundCount = (entry.notFoundCount || 0) + 1;
                            const maxRetries = entry.hasWakeWord ? 6 : 1;
                            this._options.logger && this._options.logger(`Alexa-Remote: Activity for device ${entry.deviceSerialNumber} not found`);
                            if (entry.notFoundCount > maxRetries) {
                                this._options.logger && this._options.logger(`Alexa-Remote: Reset expected activity for ${entry.deviceSerialNumber} after ${entry.notFoundCount} tries`);
                                completedEntries.add(entry);
                            } else if (entry.hasWakeWord && lastFoundQueueIndex === -1) {
                                lastFoundQueueIndex = -2;
                            }
                        } else {
                            let foundSomething = false;
                            let foundTerminalResponse = false;
                            let foundWakeWordOnly = false;
                            found.forEach((activity, index) => {
                                if (activity.data.utteranceType === 'WAKE_WORD_ONLY') {
                                    entry.hasWakeWord = true;
                                }
                                const recordKey = activity.data && activity.data.recordKey;
                                if (recordKey) {
                                    this.lastPushedRecordKeys = this.lastPushedRecordKeys || [];
                                    if (this.lastPushedRecordKeys.includes(recordKey)) {
                                        this._options.logger && this._options.logger(`Alexa-Remote: Duplicate activity for recordKey ${recordKey} ignored`);
                                        return;
                                    }
                                    this.lastPushedRecordKeys.push(recordKey);
                                    if (this.lastPushedRecordKeys.length > 100) {
                                        this.lastPushedRecordKeys.shift();
                                    }
                                }
                                if (activity.data.utteranceType === 'WAKE_WORD_ONLY' && index === 0 && (entry.notFoundCount > 0 || this.activityUpdateNotFoundCounter > 0) && found.length > 1) return;
                                this._options.logger && this._options.logger(`Alexa-Remote: Activity (ts=${activity.creationTimestamp}, type=${activity.data.utteranceType}) found for device ${entry.deviceSerialNumber}`);
                                activity.destinationUserId = entry.destinationUserId;
                                this.emit('ws-device-activity', activity);
                                if (activity.data.utteranceType === 'ROUTINES_3P') {
                                    // Routine/TTS playback records (e.g. a prior Alexa.Speak) must not terminate polling while awaiting a voice utterance
                                    this._options.logger && this._options.logger(`Alexa-Remote: Ignoring non-terminal ${activity.data.utteranceType} activity for queue completion on ${entry.deviceSerialNumber}`);
                                } else if (activity.data.utteranceType !== 'WAKE_WORD_ONLY') {
                                    this.lastPushedActivity[entry.deviceSerialNumber] = activity.creationTimestamp;
                                    foundSomething = true;
                                    if (activity.data.utteranceType !== 'ASR_TIMEOUT' && activity.data.utteranceType !== 'DISCARDED_NON_DEVICE_DIRECTED_INTENT') {
                                        foundTerminalResponse = true;
                                    }
                                } else {
                                    foundWakeWordOnly = true;
                                }
                            });
                            if (foundSomething) {
                                lastFoundQueueIndex = queueIndex;
                                completedEntries.add(entry);
                                if (foundTerminalResponse) {
                                    resolvedByUser.push({
                                        deviceSerialNumber: entry.deviceSerialNumber,
                                        destinationUserId: entry.destinationUserId,
                                        activityTimestamp: entry.activityTimestamp
                                    });
                                }
                            } else {
                                entry.notFoundCount = (entry.notFoundCount || 0) + 1;
                                const maxRetries = entry.hasWakeWord ? 6 : 1;
                                if (entry.notFoundCount > maxRetries) {
                                    this._options.logger && this._options.logger(`Alexa-Remote: Reset expected activity for ${entry.deviceSerialNumber} after ${entry.notFoundCount} tries`);
                                    completedEntries.add(entry);
                                } else {
                                    if (foundWakeWordOnly) {
                                        this._options.logger && this._options.logger(`Alexa-Remote: Only Wakeword activity for device ${entry.deviceSerialNumber} found. try again in 0.8s`);
                                    }
                                    if (entry.hasWakeWord && lastFoundQueueIndex === -1) {
                                        lastFoundQueueIndex = -2;
                                    }
                                }
                            }
                        }
                    }
                });
                if (resolvedByUser.length > 0) {
                    this.activityUpdateQueue.forEach(entry => {
                        if (completedEntries.has(entry) || !entry.deviceSerialNumber) return;
                        const matchingPeer = resolvedByUser.find(resolved =>
                            resolved.deviceSerialNumber !== entry.deviceSerialNumber &&
                            resolved.destinationUserId === entry.destinationUserId &&
                            Math.abs(entry.activityTimestamp - resolved.activityTimestamp) <= 1500
                        );
                        if (matchingPeer) {
                            this._options.logger && this._options.logger(`Alexa-Remote: Cancelling co-woken sibling activity poll for ${entry.deviceSerialNumber} (handled by ${matchingPeer.deviceSerialNumber})`);
                            completedEntries.add(entry);
                        }
                    });
                }
                if (completedEntries.size > 0) {
                    this.activityUpdateQueue = this.activityUpdateQueue.filter(entry => !completedEntries.has(entry));
                }

                if (this.activityUpdateQueue.length === 0) {
                    this.activityUpdateNotFoundCounter = 0;
                } else if (lastFoundQueueIndex < 0) {
                    this.activityUpdateNotFoundCounter++;
                    this._options.logger && this._options.logger(`Alexa-Remote: No terminal activities found for ${this.activityUpdateQueue.length} pending entries in queue (poll #${this.activityUpdateNotFoundCounter})`);
                } else {
                    this.activityUpdateNotFoundCounter = 0;
                    this._options.logger && this._options.logger(`Alexa-Remote: ${this.activityUpdateQueue.length} entries left in activity queue`);
                }
            }

            if (!err && this.activityUpdateQueue.length) {
                if (this.activityUpdateTimeout) {
                    clearTimeout(this.activityUpdateTimeout);
                    this.activityUpdateTimeout = null;
                }
                this.activityUpdateTimeout = setTimeout(() => {
                    this.activityUpdateTimeout = null;
                    this.getPushedActivities();
                }, 800);
            }

        });
    }

    stop() {
        if (this.cookieRefreshTimeout) {
            clearTimeout(this.cookieRefreshTimeout);
            this.cookieRefreshTimeout = null;
        }
        if (this.alexahttp2Push) {
            this.alexahttp2Push.disconnect();
        }
        if (this.avsLiveView) {
            this.avsLiveView.disconnect().catch(() => {});
            this.avsLiveView = null;
        }
        this._endpointIdMap = null;
        this._endpointIdMapFetchedAt = 0;
    }

    generateCookie(email, password, callback) {
        if (!this.alexaCookie) this.alexaCookie = require('./lib/alexa-cookie/alexa-cookie.js');
        this.alexaCookie.generateAlexaCookie(email, password, this._options, callback);
    }

    refreshCookie(callback) {
        if (!this.alexaCookie) this.alexaCookie = require('./lib/alexa-cookie/alexa-cookie.js');
        this.alexaCookie.refreshAlexaCookie(this._options, callback);
    }

    getAuthApiBearerToken(callback) {
        if (!this.alexaCookie) this.alexaCookie = require('./lib/alexa-cookie/alexa-cookie.js');
        const regData = (this._options && this._options.formerRegistrationData) || this.cookieData || {};
        const deviceAppName = regData.deviceAppName || this.alexaCookie.getDeviceAppName(); // Use the App Name from last cookie response or use default one
        const appVersion = this._options.softwareVersion || '130050002';
        const sdkVersion = this._options.sdkVersion || '20260904N';
        const deviceSerial = regData.deviceSerial || '';
        const tokenPayload = {
            app_name: deviceAppName,
            app_version: appVersion,
            source_token_type: 'refresh_token',
            source_token: this.cookieData && this.cookieData.refreshToken,
            requested_token_type: 'access_token',
            device_metadata: Object.assign({
                device_os_family: 'android',
                device_type: this._options.deviceType || 'A2TF17PFR55MTB',
                device_serial: deviceSerial,
                manufacturer: 'Google',
                model: this._options.deviceModel || 'Pixel 6',
                os_version: '37',
                product: 'oriole'
            }, this._options.deviceMetadata || {}),
            map_version: {
                current_version: sdkVersion,
                package_name: deviceAppName,
                platform: 'Android',
                client_metrics_integrated: true
            },
            age_info: this._options.ageInfo || {
                third_party_age_category: 'NO_SIGNAL'
            },
            token_app_id: deviceAppName
        };
        this.httpsGet(true, `https://api.${this._options.amazonPage}/auth/token`, (err, res) => {
            if (err) {
                this._options.logger && this._options.logger(`Alexa-Remote: Error getting auth token: ${err.message}`);
                callback(err);
            }
            else {
                this._options.logger && this._options.logger(`Alexa-Remote: Auth token refreshed (expires_in=${res && res.expires_in})`);
                callback(null, res);
            }
        }, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': this._options.apiMapUserAgent || 'AmazonWebView/MAPClientLib/130050002/Android/17/Pixel 6',
                'X-Amzn-RequestId': crypto.randomUUID(),
                'x-amzn-identity-auth-domain': `api.${this._options.amazonPage}`
            },
            data: JSON.stringify(tokenPayload),
            redactLogs: true
        });
    }

    updateApiBearerToken(callback) {
        if (this.authApiBearerToken && Date.now() < this.authApiBearerExpiry) {
            return callback && callback(null);
        }
        this.getAuthApiBearerToken((err, res) => {
            if (err || !res || !res.access_token || res.token_type !== 'bearer') {
                this._options.logger && this._options.logger(`Alexa-Remote: Error getting auth token: ${err ? err.message : res}`);
                return callback && callback(err);
            }
            this.authApiBearerToken = res.access_token;
            this.authApiBearerExpiry = Date.now() + res.expires_in * 1000;
            callback && callback(err);
        });
    }

    httpsGetAuthApi(path, callback, flags = {}) {
        if (!this.endpoints || !this.endpoints.alexaApiUrl) {
            this._options.logger && this._options.logger(`Alexa-Remote: No endpoint set for alexaApiUrl: ${JSON.stringify(this.endpoints)}`);
            return callback && callback(new Error(`No endpoint set for alexaApiUrl: ${JSON.stringify(this.endpoints)}`));
        }
        flags = flags || {};
        flags.host = this.endpoints.alexaApiUrl.replace(/^https?:\/\//, '');
        flags.cleanHeader = true;
        flags.headers = flags.headers || {};
        const formatBearer = (token) => (String(token || '').startsWith('Bearer ') ? token : `Bearer ${token}`);
        flags.headers.authorization = formatBearer(this.authApiBearerToken);
        flags.headers.authority = flags.host;
        flags.headers['user-agent'] = `${officialUserAgent} ${this._options.apiUserAgentPostfix}`.trim();
        if (!this.authApiBearerToken || Date.now() >= this.authApiBearerExpiry) {
            this.updateApiBearerToken(err => {
                if (err) {
                    return callback && callback(err);
                }
                flags.headers.authorization = formatBearer(this.authApiBearerToken);
                this.httpsGet(true, path, callback, flags);
            });
        } else {
            this.httpsGet(true, path, callback, flags);
        }
    }

    httpsGet(noCheck, path, callback, flags = {}) {
        if (typeof noCheck !== 'boolean') {
            flags = callback;
            callback = path;
            path = noCheck;
            noCheck = false;
        }
        // bypass check because set or last check done before less than 30 mins
        if (noCheck || (new Date().getTime() - this.lastAuthCheck) < 1800000) {
            this._options.logger && this._options.logger(`Alexa-Remote: No authentication check needed (time elapsed ${new Date().getTime() - this.lastAuthCheck})`);
            return this.httpsGetCall(path, callback, flags);
        }
        this.checkAuthentication((authenticated, err) => {
            if (authenticated) {
                this._options.logger && this._options.logger('Alexa-Remote: Authentication check successfull');
                this.lastAuthCheck = new Date().getTime();
                return this.httpsGetCall(path, callback, flags);
            }
            else if (err && authenticated === null) {
                this._options.logger && this._options.logger(`Alexa-Remote: Authentication check returned error: ${err}. Still try request`);
                return this.httpsGetCall(path, callback, flags);
            }
            this._options.logger && this._options.logger('Alexa-Remote: Authentication check Error, try re-init');
            delete this._options.csrf;
            delete this._options.cookie;
            this.init(this._options, function(err) {
                if (err) {
                    this._options.logger && this._options.logger('Alexa-Remote: Authentication check Error and renew unsuccessful. STOP');
                    return callback && callback(new Error('Cookie invalid, Renew unsuccessful'));
                }
                return this.httpsGet(path, callback, flags);
            });
        });
    }

    // API Host call without Authorization header
    httpsApiGet(path, callback, flags) {
        if (!this.endpoints || !this.endpoints.alexaApiUrl) {
            this._options.logger && this._options.logger(`Alexa-Remote: No endpoint set for alexaApiUrl: ${JSON.stringify(this.endpoints)}`);
            return callback && callback(new Error(`No endpoint set for alexaApiUrl: ${JSON.stringify(this.endpoints)}`));
        }
        flags = flags || {};
        if (!flags.host) {
            flags.host = this.endpoints.alexaApiUrl.replace(/^https?:\/\//, '');
        }
        return this.httpsGetCall(path,callback, flags);
    }

    /**
     * Formats an Error or AggregateError into a readable diagnostic string including inner error codes.
     *
     * @private
     * @method _formatError
     * @param {Error|AggregateError|string|null} err - Error object or value to format (mandatory).
     * @returns {string} Human-readable error summary.
     * @example
     * const msg = this._formatError(new AggregateError([new Error('ETIMEDOUT')]));
     */
    _formatError(err) {
        if (!err) return 'Unknown error';
        if (typeof err === 'string') return err;
        if (err.name === 'AggregateError' && Array.isArray(err.errors) && err.errors.length > 0) {
            const inner = err.errors
                .map(e => (e && (e.code || e.message)) ? `${e.code ? `${e.code}: ` : ''}${e.message || ''}`.trim() : String(e))
                .filter(Boolean);
            return inner.length > 0 ? `AggregateError (${inner.join('; ')})` : 'AggregateError';
        }
        if (err.code && err.message && !err.message.includes(err.code)) {
            return `${err.code}: ${err.message}`;
        }
        return err.message || err.code || err.name || String(err);
    }

    httpsGetCall(path, callback, flags = {}) {
        const originalPath = path;
        const handleResponse = (err, res, body) => {
            if (!err && typeof res.statusCode === 'number' && res.statusCode === 401) {
                this._options.logger && this._options.logger('Alexa-Remote: Response: 401 Unauthorized');
                return callback(new Error('401 Unauthorized'), null);
            }

            if (!err && typeof res.statusCode === 'number' && res.statusCode === 503 && !flags.isRetry) {
                this._options.logger && this._options.logger('Alexa-Remote: Response: 503 ... Retrying once');
                flags.isRetry = true;
                return setTimeout(() => this.httpsGetCall(path, callback, flags), Math.floor(Math.random() * 500) + 500);
            }

            if (err || !body) { // Method 'DELETE' may return HTTP STATUS 200 without body
                this._options.logger && this._options.logger(`Alexa-Remote: Response: No body (code=${res && res.statusCode})`);
                return typeof res.statusCode === 'number' && res.statusCode >= 200 && res.statusCode < 300 ? callback(null, {'success': true}) : callback(new Error('no body'), null);
            }

            if (flags && flags.handleAsText) {
                return callback(null, body);
            }

            let ret;
            try {
                ret = JSON.parse(body);
            } catch (e) {
                if (typeof res.statusCode === 'number' && res.statusCode >= 500 && res.statusCode < 510) {
                    this._options.logger && this._options.logger(`Alexa-Remote: Response: Status: ${res.statusCode}`);
                    callback(new Error('no body'), null);
                    callback = null;
                    return;
                }

                this._options.logger && this._options.logger(`Alexa-Remote: Response: No/Invalid JSON : ${body}`);
                if ((body.includes('ThrottlingException')  || body.includes('Rate exceeded') || body.includes('Too many requests')) && !flags.isRetry) {
                    let delay = Math.floor(Math.random() * 3000) + 10000;
                    if (body.includes('Too many requests')) {
                        delay += 20000 + Math.floor(Math.random() * 30000);
                    }
                    this._options.logger && this._options.logger(`Alexa-Remote: rate exceeded response ... Retrying once in ${delay}ms`);
                    flags.isRetry = true;
                    return setTimeout(() => this.httpsGetCall(path, callback, flags), delay);
                }
                callback && callback(new Error('no JSON'), body);
                callback = null;
                return;
            }

            // TODO maybe handle the case of "non HTTP 200 responses" better and return accordingly?
            // maybe set err AND body?
            // add x-amzn-ErrorType header to err? (e.g. 400 on /player: ExpiredPlayQueueException:http://internal.amazon.com/coral/com.amazon.dee.web.coral.model/)
            this._options.logger && this._options.logger(
                flags.redactLogs ? 'Alexa-Remote: Response: [REDACTED]' : `Alexa-Remote: Response: ${JSON.stringify(ret)}`
            );
            if ((body.includes('ThrottlingException') || body.includes('Rate exceeded') || body.includes('Too many requests')) && !flags.isRetry) {
                let delay = Math.floor(Math.random() * 3000) + 10000;
                if (body.includes('Too many requests')) {
                    delay += 20000 + Math.floor(Math.random() * 30000);
                }
                this._options.logger && this._options.logger(`Alexa-Remote: rate exceeded response ... Retrying once in ${delay}ms`);
                flags.isRetry = true;
                return setTimeout(() => this.httpsGetCall(path, callback, flags), delay);
            }
            callback(null, ret);
            callback = null;
        };

        flags = flags || {};

        const options = {
            host: flags.host || this.baseUrl,
            path: '',
            method: 'GET',
            timeout: flags.timeout || 10000,
            autoSelectFamilyAttemptTimeout: flags.autoSelectFamilyAttemptTimeout || 1500,
            headers: {
                'User-Agent': `${officialUserAgent} ${this._options.apiUserAgentPostfix || ''}`.trim(),
                'Content-Type': 'application/json; charset=utf-8',
                'Accept': 'application/json; charset=utf-8',
                'Accept-Language': this._options.acceptLanguage || 'en-US,en;q=0.9',
                'x-amzn-alexa-app': 'eyJhcHBJZCI6ImFtem4xLmFwcGxpY2F0aW9uLmQ4MjQ4YzcxMWU4ODRlN2JhZjk5ZTZiMzdjN2MyOGIwIiwidmVyc2lvbiI6IjEuMCIsImFwcFZlcnNpb24iOiIyMDIyLjEwLjEwIn0=',
                'routines-version': '3.0.294761',
                'x-amzn-timezoneid': this._options.timezone || 'UTC',
                'Referer': `https://alexa.${this._options.amazonPage}/spa/index.html`,
                'Origin': `https://alexa.${this._options.amazonPage}`,
                'csrf': this.csrf,
                'Cookie': this.cookie,
                'Accept-Encoding': 'gzip, deflate'
            }
        };

        if (flags.family) {
            options.family = flags.family;
        }

        if (flags.cleanHeader) {
            delete options.headers.Referer;
            delete options.headers.Origin;
            delete options.headers.Cookie;
            delete options.headers.csrf;
            delete options.headers['User-Agent'];
        }
        path = path.replace(/[\n ]/g, '');
        if (!path.startsWith('/')) {
            path = path.replace(/^https:\/\//, '');
            //let ar = path.match(/^([^\/]+)(\/.*$)/);
            const ar = path.match(/^([^/]+)(\/*.*$)/);
            options.host = ar[1];
            path = ar[2];
        }
        const time = new Date().getTime();
        path = path.replace(/%t/g, time);

        options.path = path;
        options.method = flags.method ? flags.method : flags.data ? 'POST' : 'GET';

        if ((options.method === 'GET' || options.method === 'DELETE') && !flags.data) {
            delete options.headers['Content-Type'];
        }

        if (flags.headers) Object.keys(flags.headers).forEach(n => {
            options.headers [n] = flags.headers[n];
        });

        const logOptions = JSON.parse(JSON.stringify(options));
        delete logOptions.headers.Cookie;
        delete logOptions.headers.csrf;
        delete logOptions.headers['Accept-Encoding'];
        delete logOptions.headers['User-Agent'];
        delete logOptions.headers['Content-Type'];
        delete logOptions.headers.Accept;
        delete logOptions.headers.Referer;
        delete logOptions.headers.Origin;
        delete logOptions.headers.authorization;
        delete logOptions.headers.authority;
        delete logOptions.headers['user-agent'];
        const bodyLogSuffix = (options.method === 'POST' || options.method === 'PUT' || options.method === 'DELETE')
            ? ` and data=${flags.redactLogs ? '[REDACTED]' : flags.data}`
            : '';
        this._options.logger && this._options.logger(`Alexa-Remote: Sending Request with ${JSON.stringify(logOptions)} ${options.authorization ? '+AccessToken' : ''}${bodyLogSuffix}`);

        let req;
        let responseReceived = false;
        try {
            req = https.request(options, (res) => {
                const chunks = [];

                res.on('data', (chunk) => {
                    chunks.push(chunk);
                });

                res.on('end', () => {
                    responseReceived = true;
                    if (typeof callback === 'function') {
                        const resBuffer = Buffer.concat(chunks);
                        const encoding = res.headers['content-encoding'];
                        if (encoding === 'gzip') {
                            zlib.gunzip(resBuffer, (err, decoded) => {
                                if (typeof callback === 'function') {
                                    handleResponse(err, res, decoded && decoded.toString());
                                } else {
                                    this._options.logger && this._options.logger(`Alexa-Remote: Response Status ${res.statusCode}: ${decoded && decoded.toString()}`);
                                }
                            });
                        } else if (encoding === 'deflate') {
                            zlib.inflate(resBuffer, (err, decoded) => {
                                if (typeof callback === 'function') {
                                    handleResponse(err, res, decoded && decoded.toString());
                                } else {
                                    this._options.logger && this._options.logger(`Alexa-Remote: Response Status ${res.statusCode}: ${decoded && decoded.toString()}`);
                                }
                            });
                        } else {
                            if (typeof callback === 'function') {
                                handleResponse(null, res, resBuffer.toString());
                            } else {
                                this._options.logger && this._options.logger(`Alexa-Remote: Response Status ${res.statusCode}: ${resBuffer.toString()}`);
                            }
                        }
                    }
                });
            });
        } catch(err) {
            this._options.logger && this._options.logger(`Alexa-Remote: Response: Exception: ${err}`);
            if (typeof callback === 'function'/* && callback.length >= 2*/) {
                callback (err, null);
                callback = null;
            }
            return;
        }

        req.on('error', (e) => {
            const errText = this._formatError(e);
            this._options.logger && this._options.logger(`Alexa-Remote: Response: Error: ${errText}`);
            if (!responseReceived && e && e.name === 'AggregateError' && !flags.isFamily4Retry && !flags.family && typeof callback === 'function') {
                const retryCb = callback;
                callback = null;
                this._options.logger && this._options.logger('Alexa-Remote: AggregateError on dual-stack connect, retrying over IPv4...');
                const retryFlags = Object.assign({}, flags, { family: 4, isFamily4Retry: true });
                return this.httpsGetCall(originalPath, retryCb, retryFlags);
            }
            if (!responseReceived && typeof callback === 'function'/* && callback.length >= 2*/) {
                callback (e, null);
                callback = null;
            }
        });

        req.on('timeout', () => {
            if (!responseReceived && typeof callback === 'function'/* && callback.length >= 2*/) {
                this._options.logger && this._options.logger('Alexa-Remote: Response: Timeout');
                callback (new Error('Timeout'), null);
                callback = null;
            }
        });

        req.on('close', () => {
            if (!responseReceived && typeof callback === 'function'/* && callback.length >= 2*/) {
                this._options.logger && this._options.logger('Alexa-Remote: Response: Closed');
                callback (new Error('Connection Closed'), null);
                callback = null;
            }
        });

        if (flags && flags.data) {
            req.write(flags.data);
        }

        req.end();
    }

    /// Public
    checkAuthentication(callback) {
        // If we don't have a cookie assigned, we can't be authenticated
        if (this.cookie && this.csrf) {
            this.httpsGetCall('/api/customer-status',  (err, res) => {
                if (!err && res) {
                    //this.ownerCustomerId = res.authentication.customerId;
                    return callback(true, null);
                }
                if (err && !err.message.includes('401')) {
                    return callback(null, err);
                }
                callback(false, err);
            });
        } else {
            callback(false, null);
        }
    }

    getEndpoints(callback) {
        this.httpsGetCall('/api/endpoints', callback);
    }

    getDevices(callback) {
        this.httpsGet('/api/devices-v2/device?cached=true&_=%t', callback);
    }

    getCards(limit, beforeCreationTime, callback) {
        if (typeof limit === 'function') {
            callback = limit;
            limit = 10;
        }
        if (typeof beforeCreationTime === 'function') {
            callback = beforeCreationTime;
            beforeCreationTime = '%t';
        }
        if (beforeCreationTime === undefined) beforeCreationTime = '%t';
        this.httpsGet(`/api/cards?limit=${limit}&beforeCreationTime=${beforeCreationTime}000&_=%t`, callback);
    }

    getUsersMe(callback) {
        this.httpsGetCall('/api/users/me?platform=android&version=', callback);
    }

    getHousehold(callback) {
        this.httpsGet('/api/household', callback);
    }

    getMedia(serialOrName, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/media/state?deviceSerialNumber=${dev.serialNumber}&deviceType=${dev.deviceType}&screenWidth=1392&_=%t`, callback);
    }

    /**
     * Gets detailed player info (track title, artist, album art URL, progress) for a specific Echo device.
     *
     * @public
     * @method getPlayerInfo
     * @param {string|object} serialOrName - Device serial number, device object, or friendly name (mandatory).
     * @param {Function} callback - Callback function receiving (err, playerInfoData) (mandatory).
     * @returns {void}
     * @example
     * alexaRemote.getPlayerInfo('Echo Test', (err, res) => {
     *   if (!err) console.log('Playing title:', res.playerInfo.infoText.title);
     * });
     */
    getPlayerInfo(serialOrName, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/np/player?deviceSerialNumber=${dev.serialNumber}&deviceType=${dev.deviceType}&screenWidth=1392&_=%t`, callback);
    }

    /**
     * Retrieves all active media sessions across Echo devices in the account.
     * Uses the modern /api/np/list-media-sessions batch endpoint discovered via reverse engineering.
     *
     * @public
     * @method listMediaSessions
     * @param {string|object} [serialOrName] - Optional device serial number, device object, or options object.
     * @param {Function} callback - Callback function receiving (err, responseData) (mandatory).
     * @returns {void}
     * @example
     * alexaRemote.listMediaSessions((err, res) => {
     *   if (!err) console.log('Active media sessions:', res.mediaSessionList);
     * });
     */
    listMediaSessions(serialOrName, callback) {
        if (typeof serialOrName === 'function') {
            callback = serialOrName;
            serialOrName = null;
        }

        let queryPath = '/api/np/list-media-sessions';
        if (serialOrName) {
            const dev = this.find(serialOrName);
            if (dev) {
                queryPath += `?deviceSerialNumber=${dev.serialNumber}&deviceType=${dev.deviceType}`;
            }
        }

        return this.httpsGet(queryPath, callback);
    }

    /** @deprecated Use getListsV2 instead */
    getLists(callback) {
        this.getListsV2((err, lists) => {
            if (err) {
                this._options.logger && this._options.logger(`Alexa-Remote: Error getting lists: ${err.message}`);
                return callback && callback(err);
            }
            const mappedList = lists.map(list => {
                let count = null;
                try {
                    count = JSON.parse(list.totalActiveItemsCount).count;
                } catch (e) {
                    // Ignore
                }
                return {
                    id: Array.isArray(list.id) && list.id.length > 0 ? list.id[0] : list.listId,
                    listId: list.listId,
                    itemId: list.listId,
                    name: list.listName || list.listType,
                    createdDateTime: list.createAt,
                    updatedDateTime: list.updateAt,
                    totalActiveItemsCount: count,
                    ownerCustomerId: list.customerId,
                };
            });
            callback && callback(null, mappedList);
        });
    }

    getListsV2(callback) {
        // request options
        const request = {
            'method': 'POST',
            'data': JSON.stringify({
                listAttributesToAggregate:[
                    /*{ type:'listCategories' },
                    { type:'categoryOverride' },
                    { type:'shareableInfo','marketplaceId':'A1PA6795UKMFR9','clientId':'AlexaApp' },
                    { type:'sharedListOwnerInfo' },
                    { type:'collaboratorInfo' },*/
                    { type:'totalActiveItemsCount' }
                ],
                listOwnershipType: null
            })
        };

        this.httpsGet(`https://www.${this._options.amazonPage}/alexashoppinglists/api/v2/lists/fetch`, (err, res) => callback && callback(err, res && res.listInfoList), request);
    }

    /** @deprecated Use getListV2 instead */
    getList(listId, callback) {
        this.getListV2(listId, (err, list) => {
            if (err) {
                this._options.logger && this._options.logger(`Alexa-Remote: Error getting lists: ${err.message}`);
                return callback && callback(err);
            }
            let count = null;
            try {
                count = JSON.parse(list.totalActiveItemsCount).count;
            } catch (e) {
                // Ignore
            }
            const mappedList = {
                id: Array.isArray(list.id) && list.id.length > 0 ? list.id[0] : list.listId,
                listId: list.listId,
                itemId: list.listId,
                name: list.listName || list.listType,
                createdDateTime: list.createAt,
                updatedDateTime: list.updateAt,
                totalActiveItemsCount: count,
                ownerCustomerId: list.customerId,
            };
            callback && callback(null, mappedList);
        });
    }

    getListV2(listId, callback, limit) {
        // request options
        const request = {
            'method': 'POST',
            'data': JSON.stringify({
                listAttributesToAggregate: [
                    /*{'type':'listCategories'},
                    {'type':'shareableInfo','marketplaceId':'A1PA6795UKMFR9','clientId':'AlexaApp'},
                    {'type':'keywordRecommendations','clientId':'AlexaApp','marketplaceId':'A1PA6795UKMFR9','locale':'de_DE'},*/
                    {'type':'totalActiveItemsCount'},
                    /*{'type':'categoryOverride'}*/
                ]
            })
        };

        this.httpsGet(`https://www.${this._options.amazonPage}/alexashoppinglists/api/v2/lists/${listId}/items/fetch?limit=${limit || 100}`, (err, res) => callback && callback(err, res && res.listInfo), request);
    }

    /**
     * Get items from a list.
     *
     * @param {String} listId List ID to retrieve items from
     * @param {Object} options Options to pass to the request
     * @param {number} options.limit Limit of items to retrieve
     * @param {function} callback
     *
     * @deprecated Use getListItemsV2 instead
     */
    getListItems(listId, options, callback) {
        if (typeof options === 'function') {
            callback = options;
            options = {};
        }

        this.getListItemsV2(listId, options, (err, items) => {
            if (err) {
                this._options.logger && this._options.logger(`Alexa-Remote: Error getting list: ${err.message}`);
                return callback && callback(err);
            }
            const mappedItems = items.map(item => ({
                id: item.itemId,
                listId: item.listId,
                value: item.itemName,
                customerId: item.customerId,
                completed: item.itemStatus === 'COMPLETE',
                createdDateTime: item.createAt,
                updatedDateTime: item.updateAt,
                version: item.version,
                note: item.note,
            }));
            callback && callback(null, mappedItems);
        });
    }

    /**
	 * Get items from a list with v2 API.
	 *
	 * @param {String} listId List ID to retrieve items from
     * @param {Object} options Options to pass to the request
     * @param {number} options.limit Limit of items to retrieve
     * @param {function} callback
	 *
	 */
    getListItemsV2(listId, options, callback) {
        if (typeof options === 'function') {
            callback = options;
            options = {};
        }

        if (!listId) {
            this._options.logger && this._options.logger('Alexa-Remote: Error getting list items: No listId provided');
            return callback && callback(new Error('No listId provided'));
        }

        const limit = options.limit || 100;

        const request = {
            'method': 'POST',
            'data': JSON.stringify({
                itemAttributesToProject:['quantity',/*'speakerId','asinInfo',*/'note',/*'dealInfo'*/],
                /*itemAttributesToAggregate:[
                    {type:'categorization'},{type:'speakerInfo','marketplaceId':'A1PA6795UKMFR9'}
                ],*/
                /*listAttributesToAggregate:[
                    {type:'listCategories'},
                    {type:'shareableInfo','marketplaceId':'A1PA6795UKMFR9','clientId':'AlexaApp'},
                    {type:'keywordRecommendations','clientId':'AlexaApp','marketplaceId':'A1PA6795UKMFR9','locale':'de_DE'},
                    {type:'totalActiveItemsCount'},{type:'categoryOverride'}
                ]*/
            })
        };

        // send request
        this.httpsGet(`https://www.${this._options.amazonPage}/alexashoppinglists/api/v2/lists/${listId}/items/fetch?limit=${limit}`, (err, res) => callback && callback(err, res && res.itemInfoList), request);
    }

    addListItem(listId, options, callback) {
        // get function params
        if (typeof options === 'string') {
            options = { value: options };
        }

        // request options
        const request = {
            'method': 'POST',
            'data': JSON.stringify({
                items : [{
                    itemType:'KEYWORD',
                    itemName: options.value,
                    /*itemAttributesToCreate: [{ type : 'speakerId'}],
                    itemAttributesToAggregate : [
                        { type:'categorization'},
                        { type:'speakerInfo', marketplaceId: 'A1PA6795UKMFR9'}
                    ]*/
                }]
            })
        };

        // send request
        this.httpsGet(`https://www.${this._options.amazonPage}/alexashoppinglists/api/v2/lists/${listId}/items`, (err, res) => callback && callback(err, res && res.itemInfoList), request);
    }

    updateListItem(listId, listItemId, options, callback) {
        // providing a version is mandatory
        if (typeof options !== 'object' || !options.version || !options.value) {
            const errors = [];

            if (!options.version && callback) {
                errors.push('Providing the current version via options is mandatory!');
            }

            if (!options.value && callback) {
                errors.push('Providing a new value (description) via options is mandatory!');
            }

            callback && callback(errors);
            return false;
        }

        const itemAttributesToUpdate = [];
        const itemAttributesToRemove = [];
        for (const key in options) {
            switch (key) {
                case 'value':
                    itemAttributesToUpdate.push({ type: 'itemName', value: options.value });
                    break;
                case 'note':
                    if (options.note === null || options.note === undefined) {
                        //itemAttributesToRemove.push({ type: 'note' });
                        break;
                    }
                    itemAttributesToUpdate.push({ type: 'note', value: options.note });
                    break;
                case 'completed':
                    itemAttributesToUpdate.push({ type: 'itemStatus', value: options.completed ? 'COMPLETE' : 'ACTIVE' });
                    break;
                case 'itemStatus':
                    if (options.completed !== undefined) {
                        break; // ignore, because itemStatus is handled by completed
                    }
                    itemAttributesToUpdate.push({ type: 'itemStatus', value: options.itemStatus });
                    break;
                case 'quantity':
                    if (options.quantity === null || options.quantity === undefined) {
                        //itemAttributesToRemove.push({ type: 'quantity' });
                        break;
                    }
                    itemAttributesToUpdate.push({ type: 'quantity', value: options.quantity });
                    break;
            }
        }

        // request options
        const request = {
            'method': 'PUT',
            'data': JSON.stringify({
                itemAttributesToUpdate,
                itemAttributesToRemove,
            })
        };

        // send request
        this.httpsGet(`https://www.${this._options.amazonPage}/alexashoppinglists/api/v2/lists/${listId}/items/${listItemId}?version =${options.version}`, (err, res) => callback && callback(err, res && res.itemInfoList), request);
    }

    deleteListItem(listId, listItemId, options, callback) {
        // providing a version is mandatory
        if (typeof options !== 'object' || !options.version) {
            const errors = [];

            if (!options.version && callback) {
                errors.push('Providing the current version via options is mandatory!');
            }

            callback && callback(errors);
            return false;
        }

        // request options
        const request = {
            'method': 'DELETE',
        };

        // send request
        this.httpsGet(`https://www.${this._options.amazonPage}/alexashoppinglists/api/v2/lists/${listId}/items/${listItemId}?version=${options.version}`, callback, request);
    }

    getWakeWords(callback) {
        this.httpsGet(`/api/wake-word?_=%t`, callback);
    }

    getReminders(cached, callback) {
        return this.getNotifications(cached, callback);
    }
    getNotifications(cached, callback) {
        if (typeof cached === 'function') {
            callback = cached;
            cached = true;
        }
        if (cached === undefined) cached = true;
        this.httpsGet(`/api/notifications?cached=${cached}&_=%t`, callback);
    }

    getNotificationSounds(serialOrName, alertType, callback) {
        if (typeof alertType === 'function') {
            callback = alertType;
            alertType = '';
        }
        const device = this.find(serialOrName);
        if (!device) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/notification/sounds?deviceType=${device.deviceType}&deviceSerialNumber=${device.serialNumber}&softwareVersion=${device.softwareVersion}${alertType ? `&alertType=${alertType}` : ''}`, callback);
    }

    // alarm volume
    getDeviceNotificationState(serialOrName, callback) {
        const device = this.find(serialOrName);
        if (!device) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/device-notification-state/${device.deviceType}/${device.softwareVersion}/${device.serialNumber}`, callback);
    }

    setDeviceNotificationVolume(serialOrName, volumeLevel, callback) {
        const device = this.find(serialOrName);
        if (!device) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/device-notification-state/${device.deviceType}/${device.softwareVersion}/${device.serialNumber}`, callback , {
            'method': 'PUT',
            'data': JSON.stringify({
                volumeLevel
            })
        });
    }

    setDeviceNotificationDefaultSound(serialOrName, notificationType, soundId, callback) {
        const device = this.find(serialOrName);
        if (!device) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/notification/default-sound`, callback, {
            'method': 'PUT',
            'data': JSON.stringify({
                'deviceType': device.deviceType,
                'deviceSerialNumber': device.serialNumber,
                notificationType,
                soundId
            })
        });
    }

    getDeviceNotificationDefaultSound(serialOrName, notificationType, callback) {
        const device = this.find(serialOrName);
        if (!device) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/notification/default-sound?deviceType=${device.deviceType}&deviceSerialNumber=${device.serialNumber}&notificationType=${notificationType}`, callback);
    }

    getAscendingAlarmState(serialOrName, callback) {
        if (typeof serialOrName === 'function') {
            callback = serialOrName;
            serialOrName = undefined;
        }

        this.httpsGet(`/api/ascending-alarm`, (err, res) => {
            if (serialOrName) {
                const device = this.find(serialOrName);
                if (!device) return callback && callback(new Error('Unknown Device or Serial number'), null);
                callback && callback(err, res && res.ascendingAlarmModelList && res.ascendingAlarmModelList.find(d => d.deviceSerialNumber === device.serialNumber));
            } else {
                callback && callback(err, res ? res.ascendingAlarmModelList : res);
            }
        });
    }

    setDeviceAscendingAlarmState(serialOrName, ascendingAlarmEnabled, callback) {
        const device = this.find(serialOrName);
        if (!device) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/ascending-alarm/${device.serialNumber}`, callback, {
            'method': 'PUT',
            'data': JSON.stringify({
                deviceSerialNumber: device.serialNumber,
                deviceType: device.deviceType,
                ascendingAlarmEnabled
            })
        });
    }

    getSkills(callback) {
        // request options
        const request = {
            'method': 'GET',
            'headers': {
                'Accept': 'application/vnd+amazon.uitoolkit+json;ns=1;fl=0'
            }
        };

        // send request
        const skillsStoreBase = (this.endpoints && this.endpoints.skillsStoreUrl)
            ? this.endpoints.skillsStoreUrl.replace(/\/$/, '')
            : `https://skills-store.${this._options.amazonPage}`;
        this.httpsGet(`${skillsStoreBase}/app/secure/your-skills-page?deviceType=app&ref-suffix=ysa_gw&pfm=A1PA6795UKMFR9&cor=DE&lang=en-us&_=%t`, function (err, res) {
            const data = res.find(o => o.block === 'data' && Array.isArray(o.contents))
                .contents
                .find(o => o.id === 'skillsPageData')
                .contents
                .products
                .map(o => ({
                    id: o.productMetadata.skillId,
                    name: o.title,
                    type: o.productDetails.skillTypes[0]
                }));

            callback && callback(err, data);

        }, request);
    }

    getWholeHomeAudioGroups(callback) {
        this.httpsGet('/api/wholeHomeAudio/v1/groups', (err, res) => callback && callback(err, res && res.groups));
    }

    createNotificationObject(serialOrName, type, label, value, status, sound, recurring) { // type = Reminder, Alarm
        if (status && typeof status === 'object') {
            sound = status;
            status = 'ON';
        }
        if (value === null || value === undefined) {
            value = new Date().getTime() + 5000;
        }

        const dev = this.find(serialOrName);
        if (!dev) return null;

        const now = new Date();
        let notification = {
            'alarmTime': now.getTime(), // will be overwritten
            'createdDate': now.getTime(),
            'type': type, // Alarm ...
            'deviceSerialNumber': dev.serialNumber,
            'deviceType': dev.deviceType,
            'reminderLabel': type !== 'Timer' ? (label || null) : null,
            'timerLabel': type === 'Timer' ? (label || null) : null,
            'sound': (sound && typeof sound === 'object') ? sound: null,
            /*{
                'displayName': 'Countertop',
                'folder': null,
                'id': 'system_alerts_repetitive_04',
                'providerId': 'ECHO',
                'sampleUrl': 'https://s3.amazonaws.com/deeappservice.prod.notificationtones/system_alerts_repetitive_04.mp3'
            }*/
            'originalDate': `${now.getFullYear()}-${_00(now.getMonth() + 1)}-${_00(now.getDate())}`,
            'originalTime': `${_00(now.getHours())}:${_00(now.getMinutes())}:${_00(now.getSeconds())}.000`,
            'id': null,

            'isRecurring' : !!recurring,
            'recurringPattern': null,

            'timeZoneId': null,
            'reminderIndex': null,

            'isSaveInFlight': true,

            'status': status ? 'ON' : 'OFF',
        };
        if (recurring) {
            notification.rRuleData = {
                byWeekDays: recurring.byDay,
                intervals: [recurring.interval],
                frequency: recurring.freq,
                flexibleRecurringPatternType: 'EVERY_X_WEEKS',
                notificationTimes: [notification.originalTime],
                recurStartDate: notification.originalDate,
                recurStartTime: '00:00:00.000'
            };
        }

        notification = this.parseValue4Notification(notification, value);

        // New style we need to add device!
        if (notification.trigger && notification.extensions) {
            notification.endpointId = `${dev.serialNumber}@${dev.deviceType}`;
            if (recurring) {
                notification.trigger.recurrence = recurring;
            }
        }

        return notification;
    }

    //TODO: Hack for now, make better and clean
    convertNotificationToV2(notification) {
        return this.parseValue4Notification(notification, null);
    }

    parseValue4Notification(notification, value) {
        let dateOrTimeAdjusted = false;
        switch (typeof value) {
            case 'object':
                if (value instanceof Date) {
                    if (notification.type !== 'Timer') {
                        notification.alarmTime = value.getTime();
                        notification.originalDate = `${value.getFullYear()}-${_00(value.getMonth() + 1)}-${_00(value.getDate())}`;
                        notification.originalTime = `${_00(value.getHours ())}:${_00(value.getMinutes ())}:${_00(value.getSeconds ())}.000`;
                        dateOrTimeAdjusted = true;
                    }
                } else {
                    notification = extend(notification, value); // we combine the objects
                    /*
                    {
                        'alarmTime': 0,
                        'createdDate': 1522585752734,
                        'deferredAtTime': null,
                        'deviceSerialNumber': 'G090LF09643202VS',
                        'deviceType': 'A3S5BH2HU6VAYF',
                        'geoLocationTriggerData': null,
                        'id': 'A3S5BH2HU6VAYF-G090LF09643202VS-17ef9b04-cb1d-31ed-ab2c-245705d904be',
                        'musicAlarmId': null,
                        'musicEntity': null,
                        'notificationIndex': '17ef9b04-cb1d-31ed-ab2c-245705d904be',
                        'originalDate': '2018-04-01',
                        'originalTime': '20:00:00.000',
                        'provider': null,
                        'recurringPattern': null,
                        'remainingTime': 0,
                        'reminderLabel': null,
                        'sound': {
                            'displayName': 'Countertop',
                            'folder': null,
                            'id': 'system_alerts_repetitive_04',
                            'providerId': 'ECHO',
                            'sampleUrl': 'https://s3.amazonaws.com/deeappservice.prod.notificationtones/system_alerts_repetitive_04.mp3'
                        },
                        'status': 'OFF',
                        'timeZoneId': null,
                        'timerLabel': null,
                        'triggerTime': 0,
                        'type': 'Alarm',
                        'version': '4'
                    }
                    */
                }
                break;
            case 'number':
                if (notification.type !== 'Timer') {
                    value = new Date(value);
                    notification.alarmTime = value.getTime();
                    notification.originalDate = `${value.getFullYear()}-${_00(value.getMonth() + 1)}-${_00(value.getDate())}`;
                    notification.originalTime = `${_00 (value.getHours ())}:${_00 (value.getMinutes ())}:${_00 (value.getSeconds ())}.000`;
                    dateOrTimeAdjusted = true;
                }
                break;
            case 'boolean':
                notification.status = value ? 'ON' : 'OFF';
                break;
            case 'string': {
                if (notification.type !== 'Timer') {
                    const date = new Date(notification.alarmTime);
                    if (value.match(/^\d{4}-\d{1,2}-\d{1,2}$/)) {
                        // Does not work that way!!
                        const ar = value.split('-');
                        date.setFullYear(ar[0]);
                        date.setMonth(ar[1] - 1);
                        date.setDate(ar[2]);
                        notification.originalDate = `${date.getFullYear()}-${_00(date.getMonth() + 1)}-${_00(date.getDate())}`;
                        dateOrTimeAdjusted = true;
                    } else if (value.match(/^\d{1,2}:\d{1,2}:?\d{0,2}$/)) {
                        const ar = value.split(':');
                        date.setHours(parseInt(ar[0], 10), ar.length > 1 ? parseInt(ar[1], 10) : 0, ar.length > 2 ? parseInt(ar[2], 10) : 0);
                        notification.originalTime = `${_00(date.getHours())}:${_00(date.getMinutes())}:${_00(date.getSeconds())}.000`;
                        dateOrTimeAdjusted = true;
                    }
                }
                break;
            }
        }

        const originalDateTime = `${notification.originalDate} ${notification.originalTime}`;
        const bits = originalDateTime.split(/\D/);
        const date = new Date(bits[0], --bits[1], bits[2], bits[3], bits[4], bits[5]);
        if (date.getTime() < Date.now()) {
            date.setDate(date.getDate() + 1);
            notification.originalDate =  `${date.getFullYear()}-${_00(date.getMonth() + 1)}-${_00(date.getDate())}`;
            notification.originalTime = `${_00(date.getHours())}:${_00(date.getMinutes())}:${_00(date.getSeconds())}.000`;
        }

        if ((typeof value === 'boolean' || value === null || dateOrTimeAdjusted) && (notification.type === 'Alarm' || notification.type === 'MusicAlarm')) {
            const newPutNotification = {
                trigger: {
                    scheduledTime: `${notification.originalDate}T${notification.originalTime.substring(0, notification.originalTime.length - 4)}`
                },
                extensions: []
            };
            if (notification.sound && notification.sound.id && !notification.musicAlarmId) {
                newPutNotification.assets = [{
                    type: 'TONE',
                    assetId: notification.sound.id
                }];
            } else if (notification.musicAlarmId) {
                newPutNotification.assets = [{
                    type: 'TONE',
                    assetId: `MUSIC-${notification.musicAlarmId}`
                }];
            }
            return newPutNotification;
        }

        return notification;
    }

    createNotification(notification, callback) {
        // Alarm new style
        if (notification.trigger && notification.extensions) {
            const flags = {
                method: 'POST',
                data: JSON.stringify(notification)
            };
            return this.httpsGetAuthApi(`/v1/alerts/alarms`, callback, flags);
        }

        const flags = {
            data: JSON.stringify(notification),
            method: 'PUT'
        };
        this.httpsGet(`/api/notifications/null`, callback, flags);
    }

    changeNotification(notification, value, callback) {
        const finalNotification = this.parseValue4Notification(notification, value);

        if (finalNotification.trigger && finalNotification.assets && finalNotification.extensions) {
            if (typeof value === 'boolean') { // Switch on/off
                if (value) {
                    return this.activateNotificationV2(notification.notificationIndex, finalNotification, callback);
                } else {
                    return this.deactivateNotificationV2(notification.notificationIndex, callback);
                }
            }

            return this.setNotificationV2(notification.notificationIndex, finalNotification, callback);
        }

        return this.setNotification(finalNotification, callback);
    }

    setNotification(notification, callback) {
        if (notification.type === 'Reminder') {
            delete notification.alarmTime;
            delete notification.originalTime;
            delete notification.originalDate;
        }
        if (notification.rRuleData) {
            delete notification.rRuleData.recurrenceRules;
            if ((notification.rRuleData.notificationTimes && notification.rRuleData.notificationTimes.length) || notification.recurringPattern === 'P1D') {
                notification.rRuleData.frequency = 'DAILY';
            } else {
                notification.rRuleData.frequency = 'WEEKLY';
            }
        }

        const flags = {
            method: 'PUT',
            data: JSON.stringify(notification)
        };
        this.httpsGet(`/api/notifications/${notification.id}`, function(err, res) {
            //  {'Message':null}
            callback && callback(err, res);
        },
        flags
        );
    }

    setNotificationV2(notificationIndex, notification, callback) {
        const flags = {
            method: 'PUT',
            data: JSON.stringify(notification)
        };
        this.httpsGetAuthApi (`/v1/alerts/alarms/${notificationIndex}`, callback, flags);
    }

    activateNotificationV2(notificationIndex, notification, callback) {
        const flags = {
            method: 'PUT',
            data: JSON.stringify(notification)
        };
        this.httpsGetAuthApi (`/v1/alerts/alarms/${notificationIndex}/activate`, callback, flags);
    }

    deactivateNotificationV2(notificationIndex, callback) {
        const flags = {
            method: 'PUT',
            data: ''
        };
        this.httpsGetAuthApi (`/v1/alerts/alarms/${notificationIndex}/cancel`, callback, flags);
    }

    deleteNotification(notification, callback) {
        const flags = {
            data: JSON.stringify (notification),
            method: 'DELETE'
        };
        this.httpsGet(`/api/notifications/${notification.id}`, function(err, res) {
            //  {'Message':null}
            callback && callback(err, res);
        },
        flags
        );
    }

    cancelNotification(notification, callback) {
        if (notification.type === 'Alarm' || notification.type === 'MusicAlarm') {
            const flags = {
                method: 'PUT'
            };

            this.httpsGetAuthApi(`/v1/alerts/alarms/${notification.notificationIndex}/nextOccurrence/cancel`, callback, flags);
        } else if (notification.type === 'Reminder') {
            notification.status = 'INSTANCE_CANCELED';

            const flags = {
                data: JSON.stringify (notification),
                method: 'PUT'
            };
            this.httpsGet(`/api/notifications/${notification.id}`, callback, flags);
        }
    }

    getDoNotDisturb(callback) {
        return this.getDeviceStatusList(callback);
    }
    getDeviceStatusList(callback) {
        this.httpsGet(`/api/dnd/device-status-list?_=%t`, callback);
    }

    getBluetooth(cached, callback) {
        if (typeof cached === 'function') {
            callback = cached;
            cached = true;
        }
        if (cached === undefined) cached = true;
        this.httpsGet(`/api/bluetooth?cached=${cached}`, callback);
    }

    tuneinSearchRaw(query, callback) {
        if (!this.ownerCustomerId) {
            this.getUsersMe((err, res) => {
                if (err || !res || !res.id) return callback && callback(err, null);

                this.ownerCustomerId = res.id;
                this.tuneinSearchRaw(query, callback);
            });
        } else {
            this.httpsGet(`/api/tunein/search?query=${query}&mediaOwnerCustomerId=${this.ownerCustomerId}&_=%t`, callback);
        }
    }

    tuneinSearch(query, callback) {
        query = querystring.escape(query);
        this.tuneinSearchRaw(query, callback);
    }

    setTunein(serialOrName, guideId, contentType, callback) {
        if (typeof contentType === 'function') {
            callback = contentType;
            contentType = 'station';
        }
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        const encodedStationId = `["music/tuneIn/${contentType}Id","${guideId}"]|{"previousPageId":"TuneIn_SEARCH"}`;
        const encoding1 = Buffer.from(encodedStationId).toString('base64');
        const encoding2 = Buffer.from(encoding1).toString('base64');
        const tuneInJson = {
            contentToken: `music:${encoding2}`
        };
        const flags = {
            data: JSON.stringify(tuneInJson),
            method: 'PUT'
        };
        this.httpsGet(`/api/entertainment/v1/player/queue?deviceSerialNumber=${dev.serialNumber}&deviceType=${dev.deviceType}`, callback, flags);

        /*
        this.httpsGet(`/api/tunein/queue-and-play
           ?deviceSerialNumber=${dev.serialNumber}
           &deviceType=${dev.deviceType}
           &guideId=${guideId}
           &contentType=${contentType}
           &callSign=
           &mediaOwnerCustomerId=${dev.deviceOwnerCustomerId}`, callback, { method: 'POST' });
         */
    }

    _getCustomerHistoryRecords(options, callback) {
        let url = `https://www.${this._options.amazonPage}/alexa-privacy/apd/rvh/customer-history-records-v2` +
            `?startTime=${options.startTime || (Date.now() - 24 * 60 * 60 * 1000)}` +
            `&endTime=${options.endTime || Date.now() + 24 * 60 * 60 * 1000}`;
        if (options.recordType && options.recordType !== 'VOICE_HISTORY') {
            url += `&pageType=${options.recordType}`;
        }
        //ignoring maxSize for now and just take the 10 that are returned. `&maxRecordSize=${options.maxRecordSize || 1}`,
        this.httpsGet(
            url,
            (err, result) => {
                if (err || !result) return callback/*.length >= 2*/ && callback(err, result);

                const ret = [];
                if (result.customerHistoryRecords) {
                    for (let r = 0; r < result.customerHistoryRecords.length; r++) {
                        const res = result.customerHistoryRecords[r];
                        const o = {
                            data: res
                        };
                        const convParts = {};
                        if (res.voiceHistoryRecordItems && Array.isArray(res.voiceHistoryRecordItems)) {
                            res.voiceHistoryRecordItems.forEach(item => {
                                convParts[item.recordItemType] = convParts[item.recordItemType] || [];
                                convParts[item.recordItemType].push(item);
                            });
                            o.conversionDetails = convParts;
                        }

                        const recordKey = res.recordKey.split('#'); // A3NSX4MMJVG96V#1612297041815#A1RABVCI4QCIKC#G0911W0793360TLG

                        o.deviceType = recordKey[2] || null;
                        //o.deviceAccountId = res.sourceDeviceIds[i].deviceAccountId || null;
                        o.creationTimestamp = res.timestamp || null;
                        //o.activityStatus = res.activityStatus || null; // DISCARDED_NON_DEVICE_DIRECTED_INTENT, SUCCESS, FAIL, SYSTEM_ABANDONED

                        o.deviceSerialNumber = recordKey[3];
                        if (!this.serialNumbers[o.deviceSerialNumber]) continue;
                        o.name = this.serialNumbers[o.deviceSerialNumber].accountName;
                        const dev = this.find(o.deviceSerialNumber);
                        const wakeWord = (dev && dev.wakeWord) ? dev.wakeWord : null;

                        o.description = {'summary': ''};
                        if (convParts.CUSTOMER_TRANSCRIPT || convParts.ASR_REPLACEMENT_TEXT) {
                            if (convParts.CUSTOMER_TRANSCRIPT) {
                                convParts.CUSTOMER_TRANSCRIPT.forEach(trans => {
                                    let text = trans.transcriptText;
                                    if (wakeWord && text.startsWith(wakeWord)) {
                                        text = text.substr(wakeWord.length).trim();
                                    } else if (text.startsWith('alexa')) {
                                        text = text.substr(5).trim();
                                    }
                                    o.description.summary += `${text}, `;
                                });
                            }
                            if (convParts.ASR_REPLACEMENT_TEXT) {
                                convParts.ASR_REPLACEMENT_TEXT.forEach(trans => {
                                    let text = trans.transcriptText;
                                    if (wakeWord && text.startsWith(wakeWord)) {
                                        text = text.substr(wakeWord.length).trim();
                                    } else if (text.startsWith('alexa')) {
                                        text = text.substr(5).trim();
                                    }
                                    o.description.summary += `${text}, `;
                                });
                            }
                            o.description.summary = o.description.summary.substring(0, o.description.summary.length - 2).trim();
                        }
                        o.alexaResponse = '';
                        if (convParts.ALEXA_RESPONSE || convParts.TTS_REPLACEMENT_TEXT) {
                            if (convParts.ALEXA_RESPONSE) {
                                convParts.ALEXA_RESPONSE.forEach(trans => o.alexaResponse += `${trans.transcriptText}, `);
                            }
                            if (convParts.TTS_REPLACEMENT_TEXT) {
                                convParts.TTS_REPLACEMENT_TEXT.forEach(trans => o.alexaResponse += `${trans.transcriptText}, `);
                            }
                            o.alexaResponse = o.alexaResponse.substring(0, o.alexaResponse.length - 2).trim();
                        }
                        if (options.filter) {
                            if (!o.description || !o.description.summary.length) continue;

                            if (res.utteranceType === 'WAKE_WORD_ONLY') {
                                continue;
                            }

                            switch (o.description.summary) {
                                case 'stopp':
                                case 'alexa':
                                case 'echo':
                                case 'computer':
                                case 'amazon':
                                case 'ziggy':
                                case ',':
                                case '':
                                    continue;
                            }
                        }

                        if (o.description.summary || !options.filter) ret.push(o);
                    }
                }
                if (typeof callback === 'function') return callback (err, ret);
            },
            {
                headers: {
                    'authority': `www.${this._options.amazonPage}`,
                    'anti-csrftoken-a2z': this.activityCsrfToken,
                    'referer': this.activityCsrfTokenReferer
                },
                method: 'POST',
                data: '{"previousRequestToken": null}'
            }
        );
    }

    /**
     * Pre-fetches and caches the anti-csrftoken-a2z token for customer activity queries.
     * Prefers the lightweight `/alexa-privacy/apd/csrf-token` plain-text endpoint and
     * falls back to scraping the HTML activity page if needed.
     *
     * @public
     * @method prefetchActivityCsrf
     * @param {Function} [callback] - Callback receiving (err, token) (optional).
     * @returns {void}
     * @example
     * alexaRemote.prefetchActivityCsrf((err, token) => {
     *   if (!err) console.log('CSRF token cached:', token);
     * });
     */
    prefetchActivityCsrf(callback) {
        if (this.activityCsrfToken && this.activityCsrfTokenExpiry > Date.now()) {
            return callback && callback(null, this.activityCsrfToken);
        }

        const csrfEndpointUrl = `https://www.${this._options.amazonPage}/alexa-privacy/apd/csrf-token`;
        const csrfPageUrl = `https://www.${this._options.amazonPage}/alexa-privacy/apd/activity?disableGlobalNav=true&ref=activityHistory`;

        this.httpsGet(csrfEndpointUrl, (err, result) => {
            const token = (!err && typeof result === 'string') ? result.trim() : '';
            // Ensure response is a single plain-text token and not an HTML redirect/login page
            if (token && token.length < 256 && !token.includes('<') && !/\s/.test(token)) {
                this.activityCsrfToken = token;
                this.activityCsrfTokenExpiry = Date.now() + 2 * 60 * 60 * 1000;
                this.activityCsrfTokenReferer = csrfPageUrl;
                this._options.logger && this._options.logger('Alexa-Remote: Prefetched activity CSRF token successfully via /csrf-token endpoint');
                return callback && callback(null, this.activityCsrfToken);
            }

            this._options.logger && this._options.logger(`Alexa-Remote: Lightweight CSRF endpoint unavailable (${err ? this._formatError(err) : 'invalid body'}), falling back to HTML page`);
            this._prefetchActivityCsrfFromHtml(csrfPageUrl, callback);
        }, {
            handleAsText: true,
            headers: {
                'Accept': 'text/plain, text/html, */*'
            }
        });
    }

    /**
     * Fallback helper that scrapes the anti-csrftoken-a2z token from the Alexa privacy HTML page.
     *
     * @private
     * @method _prefetchActivityCsrfFromHtml
     * @param {string} csrfPageUrl - Full URL of the Alexa privacy activity HTML page (mandatory).
     * @param {Function} [callback] - Callback receiving (err, token) (optional).
     * @returns {void}
     * @example
     * this._prefetchActivityCsrfFromHtml('https://www.amazon.it/alexa-privacy/apd/activity', (err, token) => {
     *   if (!err) console.log('Fallback token:', token);
     * });
     */
    _prefetchActivityCsrfFromHtml(csrfPageUrl, callback) {
        this.httpsGet(csrfPageUrl, (err, result) => {
            if (err || !result) {
                this._options.logger && this._options.logger(`Alexa-Remote: Failed to prefetch activity CSRF: ${this._formatError(err)}`);
                return callback && callback(err || new Error('Empty CSRF response'));
            }

            const regex = /meta name="csrf-token" content="([^"]+)"/g;
            const csrfTokenRes = regex.exec(result);
            if (csrfTokenRes && csrfTokenRes[1]) {
                this.activityCsrfToken = csrfTokenRes[1];
                this.activityCsrfTokenExpiry = Date.now() + 2 * 60 * 60 * 1000;
                this.activityCsrfTokenReferer = csrfPageUrl;
                this._options.logger && this._options.logger('Alexa-Remote: Prefetched activity CSRF token successfully via HTML fallback');
                return callback && callback(null, this.activityCsrfToken);
            }
            return callback && callback(new Error('CSRF Page has no token'));
        }, {
            handleAsText: true
        });
    }

    getCustomerHistoryRecords(options, callback) {
        if (typeof options === 'function') {
            callback = options;
            options = {};
        }
        if (!options.forceRequest && this.activityUpdateQueue && this.activityUpdateQueue.length) {
            return callback && callback(new Error('Activity update is running, please try again later.'));
        }

        if (this.activityCsrfToken && this.activityCsrfTokenExpiry > Date.now()) {
            return this._getCustomerHistoryRecords(options, callback);
        }

        this.prefetchActivityCsrf((err) => {
            if (err) return callback && callback(err);
            this._getCustomerHistoryRecords(options, callback);
        });
    }

    /**
     * Executes an HTTPS request against the Alexa Communications Mobile Service (ACMS),
     * targeting the canonical global endpoint first with a regional fallback if needed.
     *
     * @private
     * @method _commsHttpsGet
     * @param {string} path - The relative ACMS endpoint path (mandatory).
     * @param {Function} [callback] - Callback receiving (err, responseData) (optional).
     * @param {Object} [flags] - Optional HTTPS request flags such as method and data (optional).
     * @returns {void}
     * @example
     * this._commsHttpsGet('/accounts', (err, res) => {
     *   if (!err) console.log('Accounts count:', res.length);
     * });
     */
    _commsHttpsGet(path, callback, flags) {
        const cleanPath = `/${String(path || '').replace(/[\n ]/g, '').replace(/^\/+/, '')}`;
        const primaryUrl = `https://alexa-comms-mobile-service.amazon.com${cleanPath}`;
        const primaryFlags = flags ? Object.assign({}, flags) : undefined;

        this.httpsGet(primaryUrl, (err, res) => {
            const errMsg = err && err.message ? err.message : '';
            const shouldRetryRegional = Boolean(
                err &&
                (!res || /401|403|no body|no JSON/i.test(errMsg)) &&
                this._options.amazonPage &&
                this._options.amazonPage.toLowerCase() !== 'amazon.com'
            );

            if (shouldRetryRegional) {
                const regionalHost = `alexa-comms-mobile-service.${this._options.amazonPage}`;
                this._options.logger && this._options.logger(
                    `Alexa-Remote: ACMS primary host failed (${this._formatError(err)}), retrying on regional host ${regionalHost}`
                );
                const regionalUrl = `https://${regionalHost}${cleanPath}`;
                const regionalFlags = flags ? Object.assign({}, flags) : undefined;
                return this.httpsGet(regionalUrl, callback, regionalFlags);
            }

            return callback && callback(err, res);
        }, primaryFlags);
    }

    /**
     * Selects the primary Alexa Communications commsId from the accounts list,
     * prioritizing the signed-in user and provisioned accounts.
     *
     * @private
     * @method _selectSignedInCommsId
     * @param {Array<Object>} accounts - The account objects returned by /accounts (mandatory).
     * @returns {string|null} The resolved commsId or null if unavailable.
     * @example
     * const commsId = this._selectSignedInCommsId(accounts);
     */
    _selectSignedInCommsId(accounts) {
        if (!Array.isArray(accounts) || accounts.length === 0) {
            return null;
        }
        const signedIn = accounts.find((account) => account && account.signedInUser === true && account.commsId);
        if (signedIn) {
            return signedIn.commsId;
        }
        const provisioned = accounts.find((account) => account && account.commsProvisioned === true && account.commsId);
        if (provisioned) {
            return provisioned.commsId;
        }
        const firstWithComms = accounts.find((account) => account && account.commsId);
        return firstWithComms ? firstWithComms.commsId : null;
    }

    /**
     * Ensures that this.commsId is populated, querying /accounts lazily if necessary.
     *
     * @private
     * @method _ensureCommsId
     * @param {Function} callback - Callback receiving (err, commsId) (mandatory).
     * @returns {void}
     * @example
     * this._ensureCommsId((err, commsId) => {
     *   if (!err) console.log('Resolved commsId');
     * });
     */
    _ensureCommsId(callback) {
        if (this.commsId) {
            return callback && callback(null, this.commsId);
        }

        this.getAccount((err, result) => {
            if (err) {
                return callback && callback(err, null);
            }
            const resolved = this._selectSignedInCommsId(result);
            if (!resolved) {
                return callback && callback(new Error('Alexa Communications commsId not available for this account'), null);
            }
            this.commsId = resolved;
            return callback && callback(null, this.commsId);
        });
    }

    /**
     * Retrieves the Alexa Communications accounts associated with the signed-in user.
     *
     * @public
     * @method getAccount
     * @param {boolean|Function} [includeActors=false] - Whether to include actor metadata, or callback if omitted (optional).
     * @param {Function} [callback] - Callback receiving (err, accounts) (optional).
     * @returns {void}
     * @example
     * alexaRemote.getAccount((err, accounts) => {
     *   if (!err) console.log('Accounts:', accounts.length);
     * });
     */
    getAccount(includeActors, callback) {
        if (typeof includeActors === 'function') {
            callback = includeActors;
            includeActors = false;
        }
        this._commsHttpsGet(`/accounts${includeActors ? '?includeActors=true' : ''}`, callback);
    }

    /**
     * Retrieves the Alexa Communications contacts list for the active commsId.
     *
     * @public
     * @method getContacts
     * @param {Object|Function} [options] - Optional query filters or callback if omitted (optional).
     * @param {Function} [callback] - Callback receiving (err, contactsResponse) (optional).
     * @returns {void}
     * @example
     * alexaRemote.getContacts((err, res) => {
     *   if (!err) console.log('Contacts loaded');
     * });
     */
    getContacts(options, callback) {
        if (typeof options === 'function') {
            callback = options;
            options = undefined;
        }
        if (options === undefined) options = {};
        if (options.includePreferencesByLevel === undefined) options.includePreferencesByLevel = 'HomeGroup';
        if (options.includeNonAlexaContacts === undefined) options.includeNonAlexaContacts = true;
        if (options.includeHomeGroupMembers === undefined) options.includeHomeGroupMembers = true;
        if (options.bulkImportOnly === undefined) options.bulkImportOnly = false;
        if (options.includeBlockStatus === undefined) options.includeBlockStatus = false;
        if (options.dedupeMode === undefined) options.dedupeMode = 'RemoveCloudOnlyContactDuplicates';
        if (options.homeGroupId === undefined) options.homeGroupId = '';

        this._ensureCommsId((err, commsId) => {
            if (err) {
                return callback && callback(err, null);
            }
            const query = `/users/${commsId}/contacts` +
                `?includePreferencesByLevel=${options.includePreferencesByLevel}` +
                `&includeNonAlexaContacts=${options.includeNonAlexaContacts}` +
                `&includeHomeGroupMembers=${options.includeHomeGroupMembers}` +
                `&bulkImportOnly=${options.bulkImportOnly}` +
                `&includeBlockStatus=${options.includeBlockStatus}` +
                `&dedupeMode=${options.dedupeMode}` +
                `&homeGroupId=${options.homeGroupId}`;
            this._commsHttpsGet(query, (reqErr, result) => {
                callback && callback(reqErr, result);
            });
        });
    }

    /**
     * Retrieves Alexa Communications conversations for the active commsId.
     *
     * @public
     * @method getConversations
     * @param {Object|Function} [options] - Optional conversation query parameters or callback if omitted (optional).
     * @param {Function} [callback] - Callback receiving (err, conversationsResponse) (optional).
     * @returns {void}
     * @example
     * alexaRemote.getConversations({ latest: true, includeHomegroup: true }, (err, res) => {
     *   if (!err) console.log('Conversations:', res.conversations?.length || 0);
     * });
     */
    getConversations(options, callback) {
        if (typeof options === 'function') {
            callback = options;
            options = undefined;
        }
        if (options === undefined) options = {};
        if (options.latest === undefined) options.latest = true;
        if (options.includeHomegroup === undefined) options.includeHomegroup = true;
        if (options.unread === undefined) options.unread = false;
        if (options.modifiedSinceDate === undefined) options.modifiedSinceDate = '1970-01-01T00:00:00.000Z';

        this._ensureCommsId((err, commsId) => {
            if (err) {
                return callback && callback(err, null);
            }
            let query = `/users/${commsId}/conversations` +
                `?modifiedSinceDate=${options.modifiedSinceDate}` +
                `&unread=${options.unread}` +
                `&includeHomegroup=${options.includeHomegroup}` +
                `&latest=${options.latest}`;
            if (options.includeUserName === true) {
                query += '&includeUserName=true';
            }
            this._commsHttpsGet(query, (reqErr, result) => {
                callback && callback(reqErr, result);
            });
        });
    }

    /**
     * Resolves and caches the user's self or HomeGroup Alexa Communications conversation.
     *
     * @public
     * @method getSelfConversation
     * @param {boolean|Function} [forceRefresh=false] - Whether to bypass the cached conversationId, or callback if omitted (optional).
     * @param {Function} [callback] - Callback receiving (err, { conversationId, lastMessageId, commsId }) (optional).
     * @returns {void}
     * @example
     * alexaRemote.getSelfConversation(false, (err, conv) => {
     *   if (!err) console.log('Self conversation ready:', conv.lastMessageId);
     * });
     */
    getSelfConversation(forceRefresh, callback) {
        if (typeof forceRefresh === 'function') {
            callback = forceRefresh;
            forceRefresh = false;
        }

        this._ensureCommsId((err, commsId) => {
            if (err) {
                return callback && callback(err, null);
            }

            if (!forceRefresh && this._selfConversationId) {
                return callback && callback(null, {
                    conversationId: this._selfConversationId,
                    lastMessageId: this._selfLastMessageId || 0,
                    commsId
                });
            }

            this.getConversations({ latest: true, includeHomegroup: true, unread: false }, (convErr, res) => {
                if (convErr) {
                    return callback && callback(convErr, null);
                }

                const list = Array.isArray(res && res.conversations)
                    ? res.conversations
                    : (Array.isArray(res) ? res : []);

                const selected =
                    list.find((c) => c && c.conversationId && Array.isArray(c.participants) && c.participants.length === 1 && c.participants[0] === commsId) ||
                    list.find((c) => c && c.conversationId && Array.isArray(c.participants) && c.participants.some((p) => typeof p === 'string' && p.startsWith('amzn1.comms.id.hg.'))) ||
                    list.find((c) => c && c.conversationId && c.sendAsCommsId === commsId && c.viewAsCommsId === commsId);

                if (!selected) {
                    return callback && callback(new Error('No self or HomeGroup conversation found in Alexa Communications'), null);
                }

                this._selfConversationId = selected.conversationId;
                this._selfLastMessageId = Number(selected.lastMessageId) || 0;

                this._options.logger && this._options.logger(
                    `Alexa-Remote: Resolved Alexa Comms self conversation (total=${list.length}, lastMessageId=${this._selfLastMessageId})`
                );

                return callback && callback(null, {
                    conversationId: this._selfConversationId,
                    lastMessageId: this._selfLastMessageId,
                    commsId
                });
            });
        });
    }

    connectBluetooth(serialOrName, btAddress, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        const flags = {
            data: JSON.stringify({ bluetoothDeviceAddress: btAddress}),
            method: 'POST'
        };
        this.httpsGet(`/api/bluetooth/pair-sink/${dev.deviceType}/${dev.serialNumber}`, callback, flags);
    }

    disconnectBluetooth(serialOrName, btAddress, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        const flags = {
            //data: JSON.stringify({ bluetoothDeviceAddress: btAddress}),
            method: 'POST'
        };
        this.httpsGet(`/api/bluetooth/disconnect-sink/${dev.deviceType}/${dev.serialNumber}`, callback, flags);
    }

    setDoNotDisturb(serialOrName, enabled, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        const flags = {
            data: JSON.stringify({
                deviceSerialNumber: dev.serialNumber,
                deviceType: dev.deviceType,
                enabled: enabled
            }),
            method: 'PUT'
        };
        this.httpsGet(`/api/dnd/status`, callback, flags);
    }

    find(serialOrName) {
        if (typeof serialOrName === 'object') return serialOrName;
        if (!serialOrName) return null;
        let dev = this.serialNumbers[serialOrName];
        if (dev !== undefined) return dev;
        dev = this.names[serialOrName];
        if (!dev && typeof serialOrName === 'string') dev = this.names [serialOrName.toLowerCase()];
        if (!dev) dev = this.friendlyNames[serialOrName];
        return dev;
    }

    setAlarmVolume(serialOrName, volume, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        const flags = {
            data: JSON.stringify ({
                deviceSerialNumber: dev.serialNumber,
                deviceType: dev.deviceType,
                softwareVersion: dev.softwareVersion,
                volumeLevel: volume
            }),
            method: 'PUT'
        };
        this.httpsGet(`/api/device-notification-state/${dev.deviceType}/${dev.softwareVersion}/${dev.serialNumber}`, callback, flags);
    }

    /**
     * Sets the speaker volume level for a specific Echo device using the modern v2 audio API.
     * Supports optional muting/unmuting of the speaker.
     *
     * @public
     * @method setDeviceVolume
     * @param {string|object} serialOrName - The device serial number, device object, or friendly name (mandatory).
     * @param {number|string} volume - Target volume level between 0 and 100 (mandatory).
     * @param {boolean|Function} [mutedOrCallback] - Whether the device should be muted (optional, boolean), or callback if omitted.
     * @param {Function} [callback] - Callback function receiving (err, responseData) (optional).
     * @returns {void}
     * @example
     * alexaRemote.setDeviceVolume('Echo Test', 25, (err, res) => {
     *   if (!err) console.log('Volume set to:', res.speakerVolume);
     * });
     * @example
     * alexaRemote.setDeviceVolume('Echo Test', 0, true, (err, res) => {
     *   if (!err) console.log('Muted speaker at volume 0');
     * });
     */
    setDeviceVolume(serialOrName, volume, mutedOrCallback, callback) {
        let isMuted = false;
        let cb = callback;
        if (typeof mutedOrCallback === 'function') {
            cb = mutedOrCallback;
        } else if (typeof mutedOrCallback === 'boolean') {
            isMuted = mutedOrCallback;
        }

        const dev = this.find(serialOrName);
        if (!dev) return cb && cb(new Error('Unknown Device or Serial number'), null);

        const targetVolume = Math.max(0, Math.min(100, parseInt(volume, 10) || 0));

        const executeSetVolume = (currentVol) => {
            const amount = targetVolume - currentVol;
            const flags = {
                method: 'PUT',
                data: JSON.stringify({
                    dsn: dev.serialNumber,
                    deviceType: dev.deviceType,
                    amount: amount,
                    volume: targetVolume,
                    muted: isMuted,
                    synchronous: true
                })
            };

            this.httpsGet(`/api/devices/${dev.deviceType}/${dev.serialNumber}/audio/v2/speakerVolume`, (err, res) => {
                if (!err && res && typeof res.speakerVolume === 'number') {
                    dev.volume = res.speakerVolume;
                    if (this.lastVolumes) {
                        this.lastVolumes[dev.serialNumber] = {
                            volumeSetting: res.speakerVolume,
                            isMuted: res.speakerMuted || false,
                            updated: Date.now()
                        };
                    }
                }
                cb && cb(err, res);
            }, flags);
        };

        let currentVol = null;
        if (dev.volume !== undefined && dev.volume !== null) {
            currentVol = parseInt(dev.volume, 10);
        } else if (dev.volumeLevel !== undefined && dev.volumeLevel !== null) {
            currentVol = parseInt(dev.volumeLevel, 10);
        } else if (this.lastVolumes && this.lastVolumes[dev.serialNumber] && typeof this.lastVolumes[dev.serialNumber].volumeSetting === 'number') {
            currentVol = parseInt(this.lastVolumes[dev.serialNumber].volumeSetting, 10);
        }

        if (currentVol === null || isNaN(currentVol)) {
            currentVol = targetVolume;
        }

        executeSetVolume(currentVol);
    }

    /**
     * Sends modern media player control commands (play, pause, next, previous) to an Echo device.
     * Uses the modern /api/np/control-media-session API endpoint.
     *
     * @public
     * @method sendMediaControlCommand
     * @param {string|object} serialOrName - The device serial number, device object, or friendly name (mandatory).
     * @param {string} command - Media command: 'play', 'pause', 'next', or 'previous' (mandatory).
     * @param {Function} [callback] - Callback function receiving (err, responseData) (optional).
     * @returns {void}
     * @example
     * alexaRemote.sendMediaControlCommand('Echo Test', 'pause', (err, res) => {
     *   if (!err) console.log('Media paused successfully');
     * });
     */
    sendMediaControlCommand(serialOrName, command, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        let commandType;
        let legacyType;
        switch ((command || '').toLowerCase()) {
            case 'play':
            case 'resume':
                commandType = 'NPResumeCommand';
                legacyType = 'PlayCommand';
                break;
            case 'pause':
                commandType = 'NPPauseCommand';
                legacyType = 'PauseCommand';
                break;
            case 'next':
                commandType = 'NPNextCommand';
                legacyType = 'NextCommand';
                break;
            case 'previous':
                commandType = 'NPPreviousCommand';
                legacyType = 'PreviousCommand';
                break;
            default:
                return callback && callback(new Error(`Unsupported media command: ${command}`));
        }

        const executeLegacyCommand = () => {
            const commandObj = { contentFocusClientId: null, type: legacyType };
            return this.httpsGet(
                `/api/np/command?deviceSerialNumber=${dev.serialNumber}&deviceType=${dev.deviceType}`,
                callback,
                {
                    method: 'POST',
                    data: JSON.stringify(commandObj)
                }
            );
        };

        this.listMediaSessions((err, res) => {
            if (err || !res || !Array.isArray(res.mediaSessionList) || res.mediaSessionList.length === 0) {
                return executeLegacyCommand();
            }

            const session = res.mediaSessionList.find(s =>
                s.endpointList && s.endpointList.some(ep => ep.id && ep.id.deviceSerialNumber === dev.serialNumber)
            ) || res.mediaSessionList[0];

            if (!session || !session.taskSessionId) {
                return executeLegacyCommand();
            }

            const targetEndpoint = (session.endpointList && session.endpointList[0]) || {
                id: {
                    deviceSerialNumber: dev.serialNumber,
                    deviceType: dev.deviceType,
                    __type: 'NPEndpointIdentifier:http://internal.amazon.com/coral/com.amazon.dee.web.coral.model/'
                },
                __type: 'NPSingletonEndpoint:http://internal.amazon.com/coral/com.amazon.dee.web.coral.model/'
            };

            const flags = {
                method: 'POST',
                data: JSON.stringify({
                    taskSessionId: session.taskSessionId,
                    command: {
                        type: commandType
                    },
                    controllerEndpoint: targetEndpoint
                })
            };

            if (this.endpoints && this.endpoints.alexaApiUrl) {
                flags.host = this.endpoints.alexaApiUrl.replace(/^https?:\/\//, '');
            }

            return this.httpsGet('/api/np/control-media-session', (callErr, callRes) => {
                if (callErr) {
                    return executeLegacyCommand();
                }
                callback && callback(null, callRes);
            }, flags);
        });
    }

    sendCommand(serialOrName, command, value, callback) {
        return this.sendMessage(serialOrName, command, value, callback);
    }
    sendMessage(serialOrName, command, value, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        const commandObj = { contentFocusClientId: null };
        switch (command) {
            case 'play':
            case 'resume':
            case 'pause':
            case 'next':
            case 'previous':
                return this.sendMediaControlCommand(dev, command, callback);
            case 'forward':
            case 'rewind':
                commandObj.type = `${command.substr(0, 1).toUpperCase() + command.substr(1)}Command`;
                break;
            case 'volume': {
                const targetVolume = parseInt(value, 10);
                if (isNaN(targetVolume) || targetVolume < 0 || targetVolume > 100) {
                    return callback && callback(new Error('Volume needs to be between 0 and 100'));
                }
                return this.setDeviceVolume(dev, targetVolume, callback);
            }
            case 'shuffle':
                commandObj.type = 'ShuffleCommand';
                commandObj.shuffle = (value === 'on' || value === true);
                break;
            case 'repeat':
                commandObj.type = 'RepeatCommand';
                commandObj.repeat = (value === 'on' || value === true);
                break;
            case 'jump':
                commandObj.type = 'JumpCommand';
                commandObj.mediaId = value;
                break;
            default:
                return;
        }

        this.httpsGet(`/api/np/command?deviceSerialNumber=${dev.serialNumber}&deviceType=${dev.deviceType}`,
            callback,
            {
                method: 'POST',
                data: JSON.stringify(commandObj)
            }
        );
    }

    createSequenceNode(command, value, serialOrName, overrideCustomerId) {
        let deviceSerialNumber = 'ALEXA_CURRENT_DSN';
        let deviceType= 'ALEXA_CURRENT_DEVICE_TYPE';
        let deviceOwnerCustomerId = 'ALEXA_CUSTOMER_ID';
        let deviceAccountId;
        let deviceFamily;
        let deviceTimezoneId;
        if (serialOrName && !Array.isArray(serialOrName)) {
            const currDevice = this.find(serialOrName);
            if (currDevice) {
                deviceSerialNumber = currDevice.serialNumber;
                deviceType = currDevice.deviceType;
                deviceOwnerCustomerId = currDevice.deviceOwnerCustomerId;
                deviceAccountId = currDevice.deviceAccountId;
                deviceFamily = currDevice.deviceFamily;
                if (currDevice.preferences && currDevice.preferences.timeZoneId !== undefined) {
                    deviceTimezoneId = currDevice.preferences.timeZoneId;
                }
            }
        } else {
            const currDevice = this.find(serialOrName[0]);
            if (currDevice) {
                if (currDevice.preferences && currDevice.preferences.timeZoneId !== undefined) {
                    deviceTimezoneId = currDevice.preferences.timeZoneId;
                }
            }
        }
        if (overrideCustomerId) {
            deviceOwnerCustomerId = overrideCustomerId;
        }
        const seqNode = {
            '@type': 'com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode',
            'operationPayload': {
                'deviceType': deviceType,
                'deviceSerialNumber': deviceSerialNumber,
                'locale': 'ALEXA_CURRENT_LOCALE',
                'customerId': deviceOwnerCustomerId
            }
        };
        switch (command) {
            case 'weather':
                seqNode.type = 'Alexa.Weather.Play';
                break;
            case 'traffic':
                seqNode.type = 'Alexa.Traffic.Play';
                break;
            case 'flashbriefing':
                seqNode.type = 'Alexa.FlashBriefing.Play';
                break;
            case 'goodmorning':
                seqNode.type = 'Alexa.GoodMorning.Play';
                break;
            case 'funfact':
                seqNode.type = 'Alexa.FunFact.Play';
                break;
            case 'joke':
                seqNode.type = 'Alexa.Joke.Play';
                break;
            case 'cleanup':
                seqNode.type = 'Alexa.CleanUp.Play';
                break;
            case 'singasong':
                seqNode.type = 'Alexa.SingASong.Play';
                break;
            case 'tellstory':
                seqNode.type = 'Alexa.TellStory.Play';
                break;
            case 'calendarToday':
                seqNode.type = 'Alexa.Calendar.PlayToday';
                break;
            case 'calendarTomorrow':
                seqNode.type = 'Alexa.Calendar.PlayTomorrow';
                break;
            case 'calendarNext':
                seqNode.type = 'Alexa.Calendar.PlayNext';
                break;
            case 'wait':
                seqNode.type = 'Alexa.System.Wait';
                seqNode.operationPayload.waitTimeInSeconds = parseInt(value, 10);
                break;
            case 'textCommand':
                seqNode.type = 'Alexa.TextCommand';
                seqNode.skillId = 'amzn1.ask.1p.tellalexa';
                seqNode.operationPayload.text = value.toString().toLowerCase();
                break;
            case 'sound':
                seqNode.type = 'Alexa.Sound';
                seqNode.skillId = 'amzn1.ask.1p.sound';
                seqNode.operationPayload.soundStringId = value.toString();
                break;
            case 'curatedtts': {
                const supportedValues = ['goodbye', 'confirmations', 'goodmorning', 'compliments', 'birthday', 'goodnight', 'iamhome'];
                if (!supportedValues.includes(value)) {
                    return null;
                }
                seqNode.type = 'Alexa.CannedTts.Speak';
                seqNode.operationPayload.cannedTtsStringId = `alexa.cannedtts.speak.curatedtts-category-${value}/alexa.cannedtts.speak.curatedtts-random`;
                break;
            }
            case 'fireTVTurnOn':
            case 'fireTVTurnOff':
            case 'fireTVTurnOnOff':
            case 'fireTVPauseVideo':
            case 'fireTVResumeVideo':
            case 'fireTVNavigateHome':
                if (!deviceAccountId) {
                    throw new Error('No deviceAccountId found');
                }
                if (!deviceFamily || deviceFamily !== 'FIRE_TV') {
                    throw new Error('Device is not a Fire TV');
                }
                if (command === 'fireTVTurnOnOff') {
                    command = value ? 'fireTVTurnOn' : 'fireTVTurnOff';
                }
                if (command === 'fireTVTurnOn') {
                    seqNode.type = 'Alexa.Operation.FireTV.TurnOn';
                } else if (command === 'fireTVTurnOff') {
                    seqNode.type = 'Alexa.Operation.FireTV.TurnOff';
                } else if (command === 'fireTVPauseVideo') {
                    seqNode.type = 'Alexa.Operation.FireTV.PauseVideo';
                } else if (command === 'fireTVResumeVideo') {
                    seqNode.type = 'Alexa.Operation.FireTV.ResumeVideo';
                } else if (command === 'fireTVNavigateHome') {
                    seqNode.type = 'Alexa.Operation.FireTV.NavigateHome';
                }
                seqNode.skillId = 'amzn1.ask.1p.routines.firetv';
                seqNode.operationPayload.deviceAccountId = deviceAccountId;
                delete seqNode.operationPayload.deviceType;
                delete seqNode.operationPayload.deviceSerialNumber;
                delete seqNode.operationPayload.locale;
                break;
            case 'volume':
                seqNode.type = 'Alexa.DeviceControls.Volume';
                value = ~~value;
                if (value < 0 || value > 100) {
                    throw new Error('Volume needs to be between 0 and 100');
                }
                seqNode.operationPayload.value = value;
                seqNode.skillId = 'amzn1.ask.1p.alexadevicecontrols';
                break;
            case 'deviceStop':
            case 'deviceStopAll':
                seqNode.type = 'Alexa.DeviceControls.Stop';
                if (command === 'deviceStopAll') {
                    seqNode.operationPayload.devices = [
                        {
                            'deviceSerialNumber': 'ALEXA_ALL_DSN',
                            'deviceType': 'ALEXA_ALL_DEVICE_TYPE'
                        }
                    ];
                } else {
                    seqNode.operationPayload.devices = [
                        {
                            'deviceSerialNumber': deviceSerialNumber,
                            'deviceType': deviceType
                        }
                    ];

                    if (serialOrName && Array.isArray(serialOrName)) {
                        seqNode.operationPayload.devices = [];
                        serialOrName.forEach((deviceId) => {
                            const currDevice = this.find(deviceId);
                            if (!currDevice) return;
                            seqNode.operationPayload.devices.push({
                                'deviceSerialNumber': currDevice.serialNumber,
                                'deviceType': currDevice.deviceType
                            });
                        });
                    }
                }
                seqNode.skillId = 'amzn1.ask.1p.alexadevicecontrols';
                seqNode.operationPayload.isAssociatedDevice = false;
                delete seqNode.operationPayload.deviceType;
                delete seqNode.operationPayload.deviceSerialNumber;
                delete seqNode.operationPayload.locale;
                break;
            case 'deviceDoNotDisturb':
            case 'deviceDoNotDisturbAll': {
                seqNode.type = 'Alexa.DeviceControls.DoNotDisturb';
                if (command === 'deviceDoNotDisturbAll') {
                    seqNode.operationPayload.devices = [
                        {
                            'deviceSerialNumber': 'ALEXA_ALL_DSN',
                            'deviceTypeId': 'ALEXA_ALL_DEVICE_TYPE'
                        }
                    ];
                } else {
                    seqNode.operationPayload.devices = [
                        {
                            'deviceSerialNumber': deviceSerialNumber,
                            'deviceTypeId': deviceType,
                            'deviceAccountId': deviceAccountId
                        }
                    ];

                    if (serialOrName && Array.isArray(serialOrName)) {
                        seqNode.operationPayload.devices = [];
                        serialOrName.forEach((deviceId) => {
                            const currDevice = this.find(deviceId);
                            if (!currDevice) return;
                            seqNode.operationPayload.devices.push({
                                'deviceSerialNumber': currDevice.serialNumber,
                                'deviceTypeId': currDevice.deviceType,
                                'deviceAccountId': currDevice.deviceAccountId
                            });
                        });
                    }
                }
                seqNode.operationPayload.isAssociatedDevice = false;
                seqNode.skillId = 'amzn1.ask.1p.alexadevicecontrols';
                seqNode.operationPayload.action = value ? 'Enable' : 'Disable';
                const valueType = typeof value;
                if (valueType === 'number' && value <= 12 * 60 * 60) {
                    const hours = Math.floor(value / 3600);
                    const minutes = Math.floor((value - hours * 3600) / 60);
                    const seconds = value - hours * 3600 - minutes * 60;
                    let durationString = 'DURATION#PT';
                    if (hours > 0) {
                        durationString += `${hours}H`;
                    }
                    durationString += `${minutes}M`;
                    durationString += `${seconds}S`;
                    seqNode.operationPayload.duration = durationString;
                    //seqNode.operationPayload.timeZoneId = 'Europe/Berlin';
                } else if (valueType === 'string') {
                    if (!/^\d{2}:\d{2}$/.test(value)) {
                        throw new Error('Invalid timepoint value provided');
                    }
                    seqNode.operationPayload.until = `TIME#T${value}`;
                    seqNode.operationPayload.timeZoneId = deviceTimezoneId || 'Europe/Berlin';
                } else if (valueType !== 'boolean') {
                    throw new Error('Invalid timepoint provided');
                }
                seqNode.operationPayload.isAssociatedDevice = false;
                delete seqNode.operationPayload.deviceType;
                delete seqNode.operationPayload.deviceSerialNumber;
                delete seqNode.operationPayload.locale;
                break;
            }
            case 'speak':
                seqNode.type = 'Alexa.Speak';
                if (typeof value !== 'string') value = String(value);
                if (!this._options.amazonPage || !this._options.amazonPage.endsWith('.com')) {
                    value = value.replace(/([^0-9]?[0-9]+)\.([0-9]+[^0-9])?/g, '$1,$2');
                }
                /*value = value
                    .replace(/Â|À|Å|Ã/g, 'A')
                    .replace(/á|â|à|å|ã/g, 'a')
                    .replace(/Ä/g, 'Ae')
                    .replace(/ä/g, 'ae')
                    .replace(/Ç/g, 'C')
                    .replace(/ç/g, 'c')
                    .replace(/É|Ê|È|Ë/g, 'E')
                    .replace(/é|ê|è|ë/g, 'e')
                    .replace(/Ó|Ô|Ò|Õ|Ø/g, 'O')
                    .replace(/ó|ô|ò|õ/g, 'o')
                    .replace(/Ö/g, 'Oe')
                    .replace(/ö/g, 'oe')
                    .replace(/Š/g, 'S')
                    .replace(/š/g, 's')
                    .replace(/ß/g, 'ss')
                    .replace(/Ú|Û|Ù/g, 'U')
                    .replace(/ú|û|ù/g, 'u')
                    .replace(/Ü/g, 'Ue')
                    .replace(/ü/g, 'ue')
                    .replace(/Ý|Ÿ/g, 'Y')
                    .replace(/ý|ÿ/g, 'y')
                    .replace(/Ž/g, 'Z')
                    .replace(/ž/, 'z')
                    .replace(/&/, 'und')
                    .replace(/[^-a-zA-Z0-9_,.?! ]/g,'')
                    .replace(/ /g,'_');*/
                value = value.replace(/[ ]+/g, ' ');
                if (value.length === 0) {
                    throw new Error('Can not speak empty string', null);
                }
                if (value.length > 250) {
                    throw new Error('text too long, limit are 250 characters', null);
                }
                seqNode.skillId = 'amzn1.ask.1p.saysomething';
                seqNode.operationPayload.textToSpeak = value;
                break;
            case 'skill':
                seqNode.type = 'Alexa.Operation.SkillConnections.Launch';
                if (typeof value !== 'string') value = String(value);
                if (value.length === 0) {
                    throw new Error('Can not launch empty skill', null);
                }
                seqNode.skillId = value;
                seqNode.operationPayload.targetDevice = {
                    deviceType: seqNode.operationPayload.deviceType,
                    deviceSerialNumber: seqNode.operationPayload.deviceSerialNumber
                };
                seqNode.operationPayload.connectionRequest = {
                    uri: `connection://AMAZON.Launch/${value}`,
                    input: {}
                };
                seqNode.name = null;
                delete seqNode.operationPayload.deviceType;
                delete seqNode.operationPayload.deviceSerialNumber;
                break;
            case 'notification': {
                seqNode.type = 'Alexa.Notifications.SendMobilePush';
                let title = 'ioBroker';
                if (value && typeof value === 'object') {
                    title = value.title || title;
                    value = value.text || value.value;
                }
                if (typeof value !== 'string') value = String(value);
                if (value.length === 0) {
                    throw new Error('Can not notify empty string');
                }
                seqNode.operationPayload.notificationMessage = value;
                seqNode.operationPayload.alexaUrl = '#v2/behaviors';
                seqNode.operationPayload.title = title;
                delete seqNode.operationPayload.deviceType;
                delete seqNode.operationPayload.deviceSerialNumber;
                delete seqNode.operationPayload.locale;
                seqNode.skillId = 'amzn1.ask.1p.routines.messaging';
                break;
            }
            case 'announcement':
            case 'ssml':
                seqNode.type = 'AlexaAnnouncement';
                if (typeof value !== 'string') value = String(value);
                if (command === 'announcement') {
                    if (!this._options.amazonPage || !this._options.amazonPage.endsWith('.com')) {
                        value = value.replace(/([^0-9]?[0-9]+)\.([0-9]+[^0-9])?/g, '$1,$2');
                    }
                    value = value.replace(/[ ]+/g, ' ');
                    if (value.length === 0) {
                        throw new Error('Can not speak empty string', null);
                    }
                }
                else if (command === 'ssml') {
                    if (!value.startsWith('<speak>')) {
                        throw new Error('Value needs to be a valid SSML XML string', null);
                    }
                }
                seqNode.skillId = 'amzn1.ask.1p.routines.messaging';
                seqNode.operationPayload.expireAfter = 'PT5S';
                seqNode.operationPayload.content = [
                    {
                        'locale': 'de-DE',
                        'display': {
                            'title': 'ioBroker',
                            'body': value.replace(/<[^>]+>/g, '')
                        },
                        'speak': {
                            'type': (command === 'ssml') ? 'ssml' : 'text',
                            'value': value
                        }
                    }
                ];
                seqNode.operationPayload.target = {
                    'customerId': deviceOwnerCustomerId,
                    'devices': [
                        {
                            'deviceSerialNumber': deviceSerialNumber,
                            'deviceTypeId': deviceType
                        }
                    ]
                };
                if (serialOrName && Array.isArray(serialOrName)) {
                    seqNode.operationPayload.target.devices = [];
                    serialOrName.forEach((deviceId) => {
                        const currDevice = this.find(deviceId);
                        if (!currDevice) return;
                        seqNode.operationPayload.target.devices.push({
                            'deviceSerialNumber': currDevice.serialNumber,
                            'deviceTypeId': currDevice.deviceType
                        });
                    });
                }

                delete seqNode.operationPayload.deviceType;
                delete seqNode.operationPayload.deviceSerialNumber;
                delete seqNode.operationPayload.locale;
                break;
            default:
                return;
        }
        return seqNode;
    }

    buildSequenceNodeStructure(serialOrName, commands, sequenceType, overrideCustomerId) {
        if (!sequenceType) sequenceType = 'SerialNode'; // or ParallelNode

        const nodes = [];
        for (const command of commands) {
            if (command.nodes) {
                const subSequence = this.buildSequenceNodeStructure(serialOrName, command.nodes, command.sequenceType || sequenceType, overrideCustomerId);
                if (subSequence) {
                    nodes.push(subSequence);
                }
            } else {
                const commandNode = this.createSequenceNode(command.command, command.value, command.device || serialOrName, overrideCustomerId);
                if (commandNode) {
                    nodes.push(commandNode);
                }
            }
        }

        return {
            '@type': `com.amazon.alexa.behaviors.model.${sequenceType}`,
            'name': null,
            'nodesToExecute': nodes
        };
    }

    sendMultiSequenceCommand(serialOrName, commands, sequenceType, overrideCustomerId, callback) {
        try {
            const sequenceObj = {
                'sequence': {
                    '@type': 'com.amazon.alexa.behaviors.model.Sequence',
                    'startNode': this.buildSequenceNodeStructure(serialOrName, commands, sequenceType, overrideCustomerId)
                }
            };

            this.sendSequenceCommand(serialOrName, sequenceObj, callback);
        } catch (err) {
            callback && callback(err, null);
        }
    }

    sendSequenceCommand(serialOrName, command, value, overrideCustomerId, callback) {
        if (typeof overrideCustomerId === 'function') {
            callback = overrideCustomerId;
            overrideCustomerId = null;
        }

        const dev = this.find(Array.isArray(serialOrName) ? serialOrName[0] : serialOrName);
        if (!dev && !command.endsWith('All')) return callback && callback(new Error('Unknown Device or Serial number'), null);

        if (typeof value === 'function') {
            callback = value;
            value = null;
        }

        let seqCommandObj;
        if (typeof command === 'object') {
            seqCommandObj = command.sequence || command;
        }
        else {
            try {
                seqCommandObj = {
                    '@type': 'com.amazon.alexa.behaviors.model.Sequence',
                    'startNode': this.createSequenceNode(command, value, serialOrName, overrideCustomerId)
                };
            } catch (err) {
                return callback && callback(err, null);
            }
        }

        const reqObj = {
            'behaviorId': seqCommandObj.sequenceId ? command.automationId : 'PREVIEW',
            'sequenceJson': JSON.stringify(seqCommandObj),
            'status': 'ENABLED'
        };
        if (dev) {
            reqObj.sequenceJson = reqObj.sequenceJson.replace(/"deviceType":"ALEXA_CURRENT_DEVICE_TYPE"/g, `"deviceType":"${dev.deviceType}"`);
            reqObj.sequenceJson = reqObj.sequenceJson.replace(/"deviceTypeId":"ALEXA_CURRENT_DEVICE_TYPE"/g, `"deviceTypeId":"${dev.deviceType}"`);
            reqObj.sequenceJson = reqObj.sequenceJson.replace(/"deviceSerialNumber":"ALEXA_CURRENT_DSN"/g, `"deviceSerialNumber":"${dev.serialNumber}"`);
            reqObj.sequenceJson = reqObj.sequenceJson.replace(/"customerId":"ALEXA_CUSTOMER_ID"/g, `"customerId":"${dev.deviceOwnerCustomerId}"`);
        }
        reqObj.sequenceJson = reqObj.sequenceJson.replace(/"locale":"ALEXA_CURRENT_LOCALE"/g, `"locale":"de-DE"`);

        this.httpsGet(`/api/behaviors/preview`,
            callback,
            {
                method: 'POST',
                data: JSON.stringify(reqObj)
            }
        );
    }

    getAutomationRoutines(limit, callback) {
        if (typeof limit === 'function') {
            callback = limit;
            limit = 0;
        }
        limit = limit || 2000;
        this.httpsGet(`/api/behaviors/v2/automations?limit=${limit}`, callback, {
            timeout: 30000
        });
    }

    executeAutomationRoutine(serialOrName, routine, callback) {
        return this.sendSequenceCommand(serialOrName, routine, callback);
    }

    /**
     * Get  the Skill catalog that can be used for routines
     *
     * @param catalogId string defaults to "Root"
     * @param limit number defaults to 100
     * @param callback response callback
     */
    getRoutineSkillCatalog(catalogId, limit, callback) {
        if (typeof limit === 'function') {
            callback = limit;
            limit = 100;
        }
        if (typeof catalogId === 'function') {
            callback = catalogId;
            catalogId = 'Root';
        }

        // request options
        const request = {
            'method': 'POST',
            'data': JSON.stringify({
                actions: [],
                triggers: [{
                    skill: 'amzn1.ask.1p.customutterance',
                    type: 'CustomUtterance'
                }],
                limit
            })
        };

        // send request
        this.httpsGet(`/api/routines/catalog/action/${catalogId}`, callback, request);
    }

    getMusicProviders(callback) {
        this.httpsGet('/api/behaviors/entities?skillId=amzn1.ask.1p.music', callback);
    }

    playMusicProvider(serialOrName, providerId, searchPhrase, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);
        if (searchPhrase === '') return callback && callback(new Error('Searchphrase empty'), null);

        const operationPayload = {
            'deviceType': dev.deviceType,
            'deviceSerialNumber': dev.serialNumber,
            'locale': 'de-DE', // TODO!!
            'customerId': dev.deviceOwnerCustomerId,
            'musicProviderId': providerId,
            'searchPhrase': searchPhrase
        };

        const validateObj = {
            'type': 'Alexa.Music.PlaySearchPhrase',
            'operationPayload': JSON.stringify(operationPayload)
        };

        this.httpsGet(`/api/behaviors/operation/validate`,
            (err, res) => {
                if (err) {
                    return callback && callback(err, res);
                }
                if (res.result !== 'VALID') {
                    return callback && callback(new Error('Request invalid'), res);
                }
                validateObj.operationPayload = res.operationPayload;

                const seqCommandObj = {
                    '@type': 'com.amazon.alexa.behaviors.model.Sequence',
                    'startNode': validateObj
                };
                seqCommandObj.startNode['@type'] = 'com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode';

                return this.sendSequenceCommand(serialOrName, seqCommandObj, callback);
            },
            {
                method: 'POST',
                data: JSON.stringify(validateObj)
            }
        );
    }

    playAudible(serialOrName, searchPhrase, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);
        if (searchPhrase === '') return callback && callback(new Error('Searchphrase empty'), null);

        const operationPayload = {
            'deviceType': dev.deviceType,
            'deviceSerialNumber': dev.serialNumber,
            'locale': 'de', // TODO!!
            'customerId': dev.deviceOwnerCustomerId,
            'searchPhrase': searchPhrase
        };

        const validateObj = {
            'type': 'Alexa.Audible.Read',
            'operationPayload': JSON.stringify(operationPayload)
        };

        this.httpsGet(`/api/behaviors/operation/validate`,
            (err, res) => {
                if (err) {
                    return callback && callback(err, res);
                }
                if (res.result !== 'VALID') {
                    return callback && callback(new Error('Request invalid'), res);
                }
                validateObj.operationPayload = res.operationPayload;

                const seqCommandObj = {
                    '@type': 'com.amazon.alexa.behaviors.model.Sequence',
                    'startNode': validateObj
                };
                seqCommandObj.startNode['@type'] = 'com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode';
                seqCommandObj.startNode.skillId = 'amzn1.ask.skill.3b150b52-cedb-4792-a4b2-f656523a06f5';

                return this.sendSequenceCommand(serialOrName, seqCommandObj, callback);
            },
            {
                method: 'POST',
                data: JSON.stringify(validateObj)
            }
        );
    }

    /*playFireTV(serialOrName, searchPhrase, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);
        if (searchPhrase === '') return callback && callback(new Error('Searchphrase empty'), null);

        if (dev.deviceFamily !== 'FIRE_TV') {
            return callback && callback(new Error('Device is not a FireTV'), null);
        }

        const operationPayload = {
            //'deviceType': dev.deviceType,
            //'deviceSerialNumber': dev.serialNumber,
            'locale': 'de', // TODO!!
            'customerId': dev.deviceOwnerCustomerId,
            'deviceAccountId': dev.deviceAccountId,
            'searchPhrase': searchPhrase,
            'speakerId': 'ALEXA_CURRENT_SPEAKER_ID'
        };

        const validateObj = {
            'type': 'Alexa.Operation.Video.PlaySearchPhrase',
            'operationPayload': JSON.stringify(operationPayload)
        };

        this.httpsGet(`/api/behaviors/operation/validate`,
            (err, res) => {
                if (err) {
                    return callback && callback(err, res);
                }
                if (res.result !== 'VALID') {
                    return callback && callback(new Error('Request invalid'), res);
                }
                validateObj.operationPayload = res.operationPayload;

                const seqCommandObj = {
                    '@type': 'com.amazon.alexa.behaviors.model.Sequence',
                    'startNode': validateObj
                };
                seqCommandObj.startNode['@type'] = 'com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode';
                seqCommandObj.startNode.skillId = 'amzn1.ask.skill.3b150b52-cedb-4792-a4b2-f656523a06f5';

                return this.sendSequenceCommand(serialOrName, seqCommandObj, callback);
            },
            {
                method: 'POST',
                data: JSON.stringify(validateObj)
            }
        );
    }*/

    /**
     * Sends a text message to an Alexa Communications conversation (which lights up the yellow ring on Echo devices).
     *
     * @public
     * @method sendTextMessage
     * @param {string} conversationId - Target Alexa Communications conversation identifier (mandatory).
     * @param {string} text - Text content to send (1 to 1000 characters) (mandatory).
     * @param {Object|Function} [optionsOrCallback] - Optional options object (`{ lastMessageId }`) or callback if omitted (optional).
     * @param {Function} [callback] - Callback receiving (err, responseData) (optional).
     * @returns {void}
     * @example
     * alexaRemote.sendTextMessage(conversationId, 'Custom notification text', { lastMessageId: 5 }, (err, res) => {
     *   if (!err) console.log('Message sent');
     * });
     */
    sendTextMessage(conversationId, text, optionsOrCallback, callback) {
        let options = {};
        let cb = callback;
        if (typeof optionsOrCallback === 'function') {
            cb = optionsOrCallback;
        } else if (optionsOrCallback && typeof optionsOrCallback === 'object') {
            options = optionsOrCallback;
        }

        if (!conversationId || typeof conversationId !== 'string' || !conversationId.trim()) {
            return cb && cb(new Error('Conversation ID must be a non-empty string'), null);
        }
        if (typeof text !== 'string' || !text.trim()) {
            return cb && cb(new Error('Message text must be a non-empty string'), null);
        }
        const trimmedText = text.trim();
        if (trimmedText.length > 1000) {
            return cb && cb(new Error('Message text exceeds maximum length of 1000 characters'), null);
        }

        const nextMessageId = (options && typeof options.lastMessageId === 'number' && options.lastMessageId >= 0)
            ? Math.floor(options.lastMessageId) + 1
            : 1;

        this._ensureCommsId((err, commsId) => {
            if (err) {
                return cb && cb(err, null);
            }

            const targetConversationId = conversationId.trim();
            const message = [{
                conversationId: targetConversationId,
                clientMessageId: uuidv1(),
                messageId: nextMessageId,
                time: new Date().toISOString(),
                sender: commsId,
                type: 'message/text',
                payload: {
                    text: trimmedText
                },
                status: 1
            }];

            this._commsHttpsGet(
                `/users/${commsId}/conversations/${targetConversationId}/messages`,
                cb,
                {
                    method: 'POST',
                    data: JSON.stringify(message)
                }
            );
        });
    }

    /**
     * Sends a custom text message to the signed-in user's own or HomeGroup Alexa Communications conversation,
     * triggering the persistent yellow ring on Echo devices until the user asks to read messages.
     *
     * @public
     * @method sendSelfTextMessage
     * @param {string} text - Custom text message to send (1 to 1000 characters) (mandatory).
     * @param {Function} [callback] - Callback receiving (err, { conversationId, response }) (optional).
     * @returns {void}
     * @example
     * alexaRemote.sendSelfTextMessage('Front door package arrived', (err, res) => {
     *   if (!err) console.log('Yellow ring triggered on Echo devices');
     * });
     */
    sendSelfTextMessage(text, callback) {
        if (typeof text !== 'string' || !text.trim()) {
            return callback && callback(new Error('Message text must be a non-empty string'), null);
        }
        const trimmedText = text.trim();
        if (trimmedText.length > 1000) {
            return callback && callback(new Error('Message text exceeds maximum length of 1000 characters'), null);
        }

        this.getSelfConversation(false, (convErr, conv) => {
            if (convErr || !conv || !conv.conversationId) {
                return callback && callback(convErr || new Error('No self or HomeGroup conversation found in Alexa Communications'), null);
            }

            this.sendTextMessage(conv.conversationId, trimmedText, { lastMessageId: conv.lastMessageId }, (sendErr, sendRes) => {
                if (sendErr) {
                    this._selfConversationId = null;
                    return callback && callback(sendErr, null);
                }

                this._selfLastMessageId = (conv.lastMessageId || 0) + 1;
                return callback && callback(null, {
                    conversationId: conv.conversationId,
                    response: sendRes
                });
            });
        });
    }

    /**
     * Deletes an Alexa Communications conversation up to the given message ID.
     *
     * @public
     * @method deleteConversation
     * @param {string} conversationId - The conversation identifier to delete (mandatory).
     * @param {number|Function} [lastMessageId=1] - Last visible message ID, or callback if omitted (optional).
     * @param {Function} [callback] - Callback receiving (err, responseData) (optional).
     * @returns {void}
     * @example
     * alexaRemote.deleteConversation(conversationId, 1, (err) => {
     *   if (!err) console.log('Conversation deleted');
     * });
     */
    deleteConversation(conversationId, lastMessageId, callback) {
        if (typeof lastMessageId === 'function') {
            callback = lastMessageId;
            lastMessageId = 1;
        }
        if (lastMessageId === undefined) {
            lastMessageId = 1;
        }
        this._ensureCommsId((err, commsId) => {
            if (err) {
                return callback && callback(err, null);
            }
            const flags = {
                method: 'DELETE'
            };
            this._commsHttpsGet(`/users/${commsId}/conversations/${conversationId}?lastMessageId=${lastMessageId}`, callback, flags);
        });
    }

    setReminder(serialOrName, timestamp, label, callback) {
        const notification = this.createNotificationObject(serialOrName, 'Reminder', label, new Date(timestamp));
        this.createNotification(notification, callback);
    }

    /**
     * Retrieves HomeGroup identity details for the signed-in Alexa Communications account.
     *
     * @public
     * @method getHomeGroup
     * @param {Function} [callback] - Callback receiving (err, identityDetails) (optional).
     * @returns {void}
     * @example
     * alexaRemote.getHomeGroup((err, res) => {
     *   if (!err) console.log('HomeGroup ID:', res.homeGroupId);
     * });
     */
    getHomeGroup(callback) {
        this._ensureCommsId((err, commsId) => {
            if (err) {
                return callback && callback(err, null);
            }
            this._commsHttpsGet(`/users/${commsId}/identities?includeUserName=true`, callback);
        });
    }

    getDevicePreferences(serialOrName, callback) {
        if (typeof serialOrName === 'function') {
            callback = serialOrName;
            serialOrName = null;
        }
        this.httpsGet('/api/device-preferences?cached=true', (err, res) => {
            if (serialOrName) {
                const device = this.find(serialOrName);
                if (!device) {
                    return callback && callback(new Error('Unknown Device or Serial number'), null);
                }

                if (!err && res && res.devicePreferences && Array.isArray(res.devicePreferences)) {
                    const devicePreferences = res.devicePreferences.filter(pref => pref.deviceSerialNumber === device.serialNumber);
                    if (devicePreferences.length > 0) {
                        return callback && callback(null, devicePreferences[0]);
                    } else {
                        return callback && callback(new Error(`No Device Preferences found for ${device.serialNumber}`), null);
                    }
                }
            }
            callback && callback(err, res);
        });
    }

    setDevicePreferences(serialOrName, preferences, callback) {
        const device = this.find(serialOrName);
        if (!device) {
            return callback && callback(new Error('Unknown Device or Serial number'), null);
        }

        this.httpsGet(`/api/device-preferences/${device.serialNumber}`, callback, {
            method: 'PUT',
            data: JSON.stringify(preferences)
        });
    }

    getDeviceWifiDetails(serialOrName, callback) {
        const dev = this.find(serialOrName);
        if (!dev) {
            return callback && callback(new Error('Unknown Device or Serial number'), null);
        }
        this.httpsGet(`/api/device-wifi-details?deviceSerialNumber=${dev.serialNumber}&deviceType=${dev.deviceType}`, callback);
    }

    getAllDeviceVolumes(callback) {
        this.httpsGet('/api/devices/deviceType/dsn/audio/v1/allDeviceVolumes', callback);
    }

    /** @deprecated Use getSmarthomeDevicesV2 instead */
    getSmarthomeDevices(callback) {
        this.getSmarthomeDevicesV2((err, devices) => {
            if (err) {
                return callback && callback(err);
            }
            const mappedResults = devices.map(device => ({
                ...device,
                ...device.legacyAppliance,
                ...device.legacyIdentifiers,
                legacyAppliance: undefined,
                legacyIdentifiers: undefined,
            }));
            const amazonBridgeDetails = {};
            mappedResults.forEach(device => {
                const id = device.applianceId;
                if (!id) {
                    this._options.logger && this._options.logger(`Ignoring device without applianceId: ${JSON.stringify(device)}`);
                    return;
                }
                if (
                    device &&
                    device.dmsIdentifier &&
                    device.dmsIdentifier.deviceType &&
                    device.dmsIdentifier.deviceType.value &&
                    (
                        device.dmsIdentifier.deviceType.value.text === 'A2IVLV5VM2W81' ||
                        device.dmsIdentifier.deviceType.value.text === 'A2TF17PFR55MTB'
                    )
                ) {
                    return; // Ignore Alexa App devices
                }

                amazonBridgeDetails[`LambdaBridge_${id}`] = amazonBridgeDetails[`LambdaBridge_${id}`] || {
                    applianceDetails: {
                        applianceDetails: {}
                    }
                };
                amazonBridgeDetails[`LambdaBridge_${id}`].applianceDetails.applianceDetails[id] = device;
            });
            const result = {
                locationDetails: {
                    Default_Location: {
                        locationId: 'Default_Location',
                        amazonBridgeDetails: {
                            amazonBridgeDetails
                        }
                    }
                }
            };
            callback && callback(null, result);
        });
    }

    getSmarthomeDevicesV2(callback) {
        const request = {
            method: 'POST',
            data: JSON.stringify({ query: SmartHomeEndpointsGraphQlQuery}),
            timeout: 30000
        };

        this.httpsGet('/nexus/v1/graphql', function (err, res) {
            if (!err && (!res.data || !res.data.endpoints || !Array.isArray(res.data.endpoints.items))) {
                err = new Error('Invalid response from server');
            }
            if (err) {
                return callback && callback(err, res);
            }
            callback && callback (null, res.data.endpoints.items);
        }, request);
    }

    getSmarthomeGroups(callback) {
        this.httpsGet('/api/phoenix/group?_=%t', callback);
    }

    getSmarthomeEntities(callback) {
        this.httpsGet('/api/behaviors/entities?skillId=amzn1.ask.1p.smarthome',
            callback,
            {
                timeout: 30000
            }
        );
    }

    getFireTVEntities(callback) {
        this.httpsGet('/api/behaviors/entities?skillId=amzn1.ask.1p.routines.firetv',
            callback,
            {
                timeout: 30000
            }
        );
    }

    getSmarthomeBehaviourActionDefinitions(callback) {
        this.httpsGet('/api/behaviors/actionDefinitions?skillId=amzn1.ask.1p.smarthome',
            callback,
            {
                timeout: 30000
            }
        );
    }

    getRoutineSoundList(callback) {
        this.httpsGet('/api/behaviors/entities?skillId=amzn1.ask.1p.sound',
            callback,
            {
                timeout: 30000
            }
        );
    }

    renameDevice(serialOrName, newName, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        const o = {
            accountName: newName,
            serialNumber: dev.serialNumber,
            deviceAccountId: dev.deviceAccountId,
            deviceType: dev.deviceType,
            //deviceOwnerCustomerId: oo.deviceOwnerCustomerId
        };
        this.httpsGet(`/api/devices-v2/device/${dev.serialNumber}`,
            callback,
            {
                method: 'PUT',
                data: JSON.stringify (o),
            }
        );
    }

    deleteSmarthomeDevice(smarthomeDevice, callback) {
        const flags = {
            method: 'DELETE'
            //data: JSON.stringify (o),
        };
        this.httpsGet(`/api/phoenix/appliance/${smarthomeDevice}`, callback, flags);
    }

    setEnablementForSmarthomeDevice(smarthomeDevice, enabled, callback) {
        const flags = {
            method: 'PUT',
            data: JSON.stringify ({
                'applianceId': smarthomeDevice,
                'enabled': !!enabled
            }),
        };
        this.httpsGet(`/api/phoenix/v2/appliance/${smarthomeDevice}/enablement`, callback, flags);
    }

    deleteSmarthomeGroup(smarthomeGroup, callback) {
        const flags = {
            method: 'DELETE'
            //data: JSON.stringify (o),
        };
        this.httpsGet(`/api/phoenix/group/${smarthomeGroup}`, callback, flags);
    }

    deleteAllSmarthomeDevices(callback) {
        const flags = {
            method: 'DELETE'
            //data: JSON.stringify (o),
        };
        this.httpsGet(`/api/phoenix`, callback, flags);
    }

    discoverSmarthomeDevice(callback) {
        const flags = {
            method: 'POST'
            //data: JSON.stringify (o),
        };
        this.httpsGet('/api/phoenix/discovery', callback, flags);
    }

    querySmarthomeDevices(toQuery, entityType, maxTimeout, callback) {
        if (typeof maxTimeout === 'function') {
            callback = maxTimeout;
            maxTimeout = null;
        }
        if (typeof entityType === 'function') {
            callback = entityType;
            entityType = 'APPLIANCE'; // other value 'GROUP', 'ENTITY'
        }

        const reqArr = [];
        if (!Array.isArray(toQuery)) toQuery = [toQuery];
        for (const id of toQuery) {
            if (!id) continue;
            if (typeof id === 'object') {
                reqArr.push(id);
            } else {
                reqArr.push({
                    'entityId': id,
                    'entityType': entityType
                });
            }
        }

        const flags = {
            method: 'POST',
            data: JSON.stringify ({
                'stateRequests': reqArr
            }),
            timeout: Math.min(maxTimeout || 60000, Math.max(15000, toQuery.length * 200))
        };


        this.httpsGet(`/api/phoenix/state`, callback, flags);
        /*
        {
            'stateRequests': [
                {
                    'entityId': 'AAA_SonarCloudService_00:17:88:01:04:1D:4C:A0',
                    'entityType': 'APPLIANCE'
                }
            ]
        }
        {
        	'deviceStates': [],
        	'errors': [{
        		'code': 'ENDPOINT_UNREACHABLE',
        		'data': null,
        		'entity': {
        			'entityId': 'AAA_SonarCloudService_00:17:88:01:04:1D:4C:A0',
        			'entityType': ''
        		},
        		'message': null
        	}]
        }
        */
    }

    executeSmarthomeDeviceAction(entityIds, parameters, entityType, callback) {
        if (typeof entityType === 'function') {
            callback = entityType;
            entityType = 'APPLIANCE'; // other value 'GROUP'
        }

        const reqArr = [];
        if (!Array.isArray(entityIds)) entityIds = [entityIds];
        for (const id of entityIds) {
            reqArr.push({
                'entityId': id,
                'entityType': entityType,
                'parameters': parameters
            });
        }

        const flags = {
            method: 'PUT',
            data: JSON.stringify ({
                'controlRequests': reqArr
            })
        };
        this.httpsGet(`/api/phoenix/state`, callback, flags);
        /*
        {
            'controlRequests': [
                {
                    'entityId': 'bbd72582-4b16-4d1f-ab1b-28a9826b6799',
                    'entityType':'APPLIANCE',
                    'parameters':{
                        'action':'turnOn'
                    }
                }
            ]
        }
        {
        	'controlResponses': [],
        	'errors': [{
        		'code': 'ENDPOINT_UNREACHABLE',
        		'data': null,
        		'entity': {
        			'entityId': 'bbd72582-4b16-4d1f-ab1b-28a9826b6799',
        			'entityType': 'APPLIANCE'
        		},
        		'message': null
        	}]
        }
        */
    }


    unpaireBluetooth(serialOrName, btAddress, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        const flags = {
            method: 'POST',
            data: JSON.stringify ({
                bluetoothDeviceAddress: btAddress,
                bluetoothDeviceClass: 'OTHER'
            })
        };
        this.httpsGet(`/api/bluetooth/unpair-sink/${dev.deviceType}/${dev.serialNumber}`, callback, flags);
    }

    deleteDevice(serialOrName, callback) {
        const dev = this.find(serialOrName, callback);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        const flags = {
            method: 'DELETE',
            data: JSON.stringify ({
                deviceType: dev.deviceType
            })
        };
        this.httpsGet(`/api/devices/device/${dev.serialNumber}?deviceType=${dev.deviceType}`, callback, flags);
    }

    getDeviceSettings(serialOrName, settingName, callback) {
        const dev = this.find(serialOrName, callback);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/v1/devices/${dev.deviceAccountId}/settings/${settingName}`, (err, res) => {
            if (!err && res && typeof res.value === 'string') {
                try {
                    res.value = JSON.parse(res.value);
                } catch (err) {
                    // ignore
                    return callback && callback(new Error(`Invalid value for setting ${settingName}: ${res}`));
                }
            }
            callback && callback(err, res && res.value);
        });
    }

    setDeviceSettings(serialOrName, settingName, value, callback) {
        const dev = this.find(serialOrName, callback);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        const flags = {
            method: 'PUT',
            data: JSON.stringify ({
                value: JSON.stringify(value)
            })
        };
        this.httpsGet(`/api/v1/devices/${dev.deviceAccountId}/settings/${settingName}`, callback, flags);
    }

    getConnectedSpeakerOptionSetting(serialOrName, callback) {
        this.getDeviceSettings(serialOrName, 'connectedSpeakerOption', callback);
    }

    setConnectedSpeakerOptionSetting(serialOrName, speakerType, callback) {
        this.setDeviceSettings(serialOrName, 'connectedSpeakerOption', speakerType, callback);
    }

    getAttentionSpanSetting(serialOrName, callback) {
        this.getDeviceSettings(serialOrName, 'attentionSpan', callback);
    }

    setAttentionSpanSetting(serialOrName, enabled, callback) {
        this.setDeviceSettings(serialOrName, 'attentionSpan', !!enabled, callback);
    }

    getAlexaGesturesSetting(serialOrName, callback) {
        this.getDeviceSettings(serialOrName, 'alexaGestures', callback);
    }

    setAlexaGesturesSetting(serialOrName, enabled, callback) {
        this.setDeviceSettings(serialOrName, 'alexaGestures', !!enabled, callback);
    }

    getDisplayPowerSetting(serialOrName, callback) {
        this.getDeviceSettings(serialOrName, 'displayPower', (err, res) => {
            if (!err && res !== undefined) {
                res = res === 'ON';
            }
            callback && callback(err, res);
        });
    }

    setDisplayPowerSetting(serialOrName, enabled, callback) {
        this.setDeviceSettings(serialOrName, 'displayPower', enabled ? 'ON' : 'OFF', callback);
    }

    getAdaptiveBrightnessSetting(serialOrName, callback) {
        this.getDeviceSettings(serialOrName, 'adaptiveBrightness', (err, res) => {
            if (!err && res !== undefined) {
                res = res === 'ON';
            }
            callback && callback(err, res);
        });
    }

    setAdaptiveBrightnessSetting(serialOrName, enabled, callback) {
        this.setDeviceSettings(serialOrName, 'adaptiveBrightness', enabled ? 'ON' : 'OFF', callback);
    }

    getClockTimeFormatSetting(serialOrName, callback) {
        this.getDeviceSettings(serialOrName, 'timeFormat', callback);
    }

    setClockTimeFormatSetting(serialOrName, format, callback) {
        this.setDeviceSettings(serialOrName, 'timeFormat', format, callback);
    }

    getBrightnessSetting(serialOrName, callback) {
        this.getDeviceSettings(serialOrName, 'brightness', callback);
    }

    setBrightnessSetting(serialOrName, brightness, callback) {
        if (typeof brightness !== 'number') {
            return callback && callback(new Error('Brightness must be a number'), null);
        }
        if (brightness < 0 || brightness > 100) {
            return callback && callback(new Error('Brightness must be between 0 and 100'), null);
        }
        this.setDeviceSettings(serialOrName, 'brightness', brightness, callback);
    }

    /**
     * Response:
     * {
     * 	"enabled": true
     * }
     */
    getEqualizerEnabled(serialOrName, callback) {
        const dev = this.find(serialOrName, callback);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/equalizer/enabled/${dev.serialNumber}/${dev.deviceType}`, callback);
    }

    /**
     * Response:
     * {
     * 	"max": 6,
     * 	"min": -6
     * }
     */
    getEqualizerRange(serialOrName, callback) {
        const dev = this.find(serialOrName, callback);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/devices/${dev.serialNumber}/${dev.deviceType}/audio/v1/getEQRange`, callback);
    }

    /**
     * Response:
     * {
     * 	"bass": 0,
     * 	"mid": 0,
     * 	"treble": 0
     * }
     */
    getEqualizerSettings(serialOrName, callback) {
        const dev = this.find(serialOrName, callback);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/equalizer/${dev.serialNumber}/${dev.deviceType}`, callback);
    }

    setEqualizerSettings(serialOrName, bass, midrange, treble, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        if (bass !== undefined && typeof bass !== 'number') {
            return callback && callback(new Error('Bass value must be a number'), null);
        }
        if (midrange !== undefined && typeof midrange !== 'number') {
            return callback && callback(new Error('Midrange value must be a number'), null);
        }
        if (treble !== undefined && typeof treble !== 'number') {
            return callback && callback(new Error('Treble value must be a number'), null);
        }
        if (bass === undefined && midrange === undefined && treble === undefined) {
            return callback && callback(new Error('At least one value must be provided'), null);
        }

        const flags = {
            method: 'POST',
            data: JSON.stringify ({
                bass,
                mid: midrange,
                treble
            })
        };
        this.httpsGet(`/api/equalizer/${dev.serialNumber}/${dev.deviceType}`, callback, flags);
    }

    /**
     * Response:
     * {
     * 	"ports": [{
     * 		"direction": "OUTPUT",
     * 		"id": "aux0",
     * 		"inputActivity": null,
     * 		"isEnabled": false,
     * 		"isPlugged": false
     * 	}]
     * }
     */
    getAuxControllerState(serialOrName, callback) {
        const dev = this.find(serialOrName, callback);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.httpsGet(`/api/auxcontroller/${dev.deviceType}/${dev.serialNumber}/state`, callback);
    }

    setAuxControllerPortDirection(serialOrName, direction, port, callback) {
        if (typeof port === 'function') {
            callback = port;
            port = 'aux0';
        }
        const dev = this.find(serialOrName, callback);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        const flags = {
            method: 'POST',
            data: JSON.stringify ({
                direction,
                deviceId: dev.serialNumber
            })
        };
        this.httpsGet(`/api/auxcontroller/${dev.deviceType}/${dev.serialNumber}/ports/${port}/setDirection`, callback, flags);
    }

    getPlayerQueue(serialOrName, size, callback) {
        if (typeof size === 'function') {
            callback = size;
            size = 50;
        }
        const dev = this.find(serialOrName, callback);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);


        this.httpsGet(`/api/np/queue?deviceSerialNumber=${dev.serialNumber}&deviceType=${dev.deviceType}&size=${size}&_=%t`, callback);
    }

    /**
     * Resolves the Amazon marketplace ID corresponding to the configured amazonPage or explicit option.
     *
     * @private
     * @method _getMarketplaceId
     * @returns {string} Amazon marketplace ID string (e.g. APJ6JRA9NG5V4).
     * @example
     * const marketplaceId = this._getMarketplaceId();
     */
    _getMarketplaceId() {
        if (this._options && this._options.marketplaceId) {
            return this._options.marketplaceId;
        }
        const page = String((this._options && this._options.amazonPage) || 'amazon.de').toLowerCase();
        return MARKETPLACE_BY_AMAZON_PAGE[page] || 'ATVPDKIKX0DER';
    }

    /**
     * Executes a GraphQL request against `/nexus/v1/graphql` using Android AlexaApp metadata headers.
     *
     * @private
     * @method _graphqlNexusRequest
     * @param {object|Array<object>} payload - Single GraphQL payload or array of batched GraphQL operations (mandatory).
     * @param {Function} callback - Node callback invoked with (err, parsedJson) (mandatory).
     * @returns {void}
     * @example
     * this._graphqlNexusRequest([{ operationName: 'devicesChannelListEndpoints', variables: {}, query }], (err, res) => {});
     */
    _graphqlNexusRequest(payload, callback) {
        const marketplaceId = this._getMarketplaceId();
        const request = {
            method: 'POST',
            headers: {
                'Accept': '*/*',
                'x-amzn-marketplace-id': marketplaceId,
                'x-amzn-client': 'AlexaApp',
                'x-amzn-os-name': 'android',
                'x-amzn-devicetype-id': (this._options && this._options.deviceType) || 'A2TF17PFR55MTB',
                'x-amzn-build-version': (this._options && this._options.softwareVersion) || '967522205',
                'x-amzn-os-version': '17',
                'x-amzn-devicetype': 'phone',
                'Content-Type': 'application/json'
            },
            data: JSON.stringify(payload),
            timeout: 15000
        };
        this.httpsGet('/nexus/v1/graphql', callback, request);
    }

    /**
     * Retrieves and caches a serialNumber-to-endpointId lookup map for Alexa Echo / SmartHome endpoints.
     * Uses `devicesChannelListEndpoints` first and falls back to `getSmarthomeDevicesV2` when needed.
     *
     * @public
     * @method getEndpointIdMap
     * @param {boolean|Function} [forceRefresh=false] - Bypass cached endpoint map if true, or callback when omitted (optional).
     * @param {Function} [callback] - Callback receiving (err, endpointMap) keyed by DMS deviceSerialNumber (optional).
     * @returns {void}
     * @example
     * alexaRemote.getEndpointIdMap(false, (err, map) => {
     *   if (!err) console.log(map['G090XXXXXXXX0001']?.endpointId);
     * });
     */
    getEndpointIdMap(forceRefresh, callback) {
        if (typeof forceRefresh === 'function') {
            callback = forceRefresh;
            forceRefresh = false;
        }

        const cacheFresh = this._endpointIdMap && (Date.now() - this._endpointIdMapFetchedAt < 10 * 60 * 1000);
        if (!forceRefresh && cacheFresh) {
            return callback && callback(null, this._endpointIdMap);
        }

        const payload = [{
            operationName: 'devicesChannelListEndpoints',
            variables: {},
            query: DevicesChannelListEndpointsGraphQlQuery
        }];

        this._graphqlNexusRequest(payload, (err, res) => {
            const buildMapFromEndpoints = (endpointsList) => {
                const map = {};
                if (!Array.isArray(endpointsList)) return map;
                for (const ep of endpointsList) {
                    const serial = ep &&
                        ep.legacyIdentifiers &&
                        ep.legacyIdentifiers.dmsIdentifier &&
                        ep.legacyIdentifiers.dmsIdentifier.deviceSerialNumber &&
                        ep.legacyIdentifiers.dmsIdentifier.deviceSerialNumber.value &&
                        ep.legacyIdentifiers.dmsIdentifier.deviceSerialNumber.value.text;
                    const deviceType = ep &&
                        ep.legacyIdentifiers &&
                        ep.legacyIdentifiers.dmsIdentifier &&
                        ep.legacyIdentifiers.dmsIdentifier.deviceType &&
                        ep.legacyIdentifiers.dmsIdentifier.deviceType.value &&
                        ep.legacyIdentifiers.dmsIdentifier.deviceType.value.text;
                    const endpointId = (ep && (ep.id || ep.endpointId)) || null;
                    if (!serial || !endpointId) continue;
                    // Skip virtual Alexa app endpoints so physical Echo hardware wins if duplicate serials exist
                    if (deviceType === 'A2TF17PFR55MTB' || deviceType === 'A2IVLV5VM2W81') continue;

                    map[serial] = {
                        endpointId,
                        deviceType: deviceType || null,
                        enablement: ep.enablement || null,
                        friendlyName: ep.friendlyNameObject && ep.friendlyNameObject.value && ep.friendlyNameObject.value.text || ep.friendlyName || null,
                        capabilities: ep.alexaEnabledMetadata && Array.isArray(ep.alexaEnabledMetadata.capabilities)
                            ? ep.alexaEnabledMetadata.capabilities
                            : []
                    };
                }
                return map;
            };

            let endpoints = null;
            if (!err && res) {
                const first = Array.isArray(res) ? res[0] : res;
                endpoints = first && first.data && first.data.listEndpoints && first.data.listEndpoints.endpoints;
            }

            if (Array.isArray(endpoints) && endpoints.length > 0) {
                const map = buildMapFromEndpoints(endpoints);
                this._endpointIdMap = map;
                this._endpointIdMapFetchedAt = Date.now();
                this._options.logger && this._options.logger(`Alexa-Remote: Cached ${Object.keys(map).length} DMS endpointId mappings via devicesChannelListEndpoints`);
                return callback && callback(null, map);
            }

            // Fallback to getSmarthomeDevicesV2 if devicesChannelListEndpoints returned error or empty
            this.getSmarthomeDevicesV2((fallbackErr, items) => {
                if (fallbackErr) {
                    return callback && callback(err || fallbackErr, null);
                }
                const map = buildMapFromEndpoints(items);
                this._endpointIdMap = map;
                this._endpointIdMapFetchedAt = Date.now();
                this._options.logger && this._options.logger(`Alexa-Remote: Cached ${Object.keys(map).length} DMS endpointId mappings via fallback`);
                return callback && callback(null, map);
            });
        });
    }

    /**
     * Queries pre-flight camera Live View settings (Home Monitoring / liveView and privacy shutter state) for an Echo device.
     *
     * @public
     * @method getDeviceLiveViewStatus
     * @param {string|object} serialOrName - Device serial number, name, or device object (mandatory).
     * @param {Function} callback - Callback receiving (err, statusObject) (mandatory).
     * @returns {void}
     * @example
     * alexaRemote.getDeviceLiveViewStatus('G090XXXXXXXX0001', (err, status) => {
     *   if (!err) console.log(status.liveViewEnabled, status.privacyShutterClosed);
     * });
     */
    getDeviceLiveViewStatus(serialOrName, callback) {
        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);

        this.getDeviceSettings(dev, 'liveView', (liveErr, liveViewVal) => {
            if (liveErr) {
                return callback && callback(liveErr, null);
            }

            const hasPrivacyReporter = Array.isArray(dev.capabilities) && dev.capabilities.includes('ALEXA_PRIVACY_STATE_REPORTER');
            const buildResult = (privacyVal) => ({
                serialNumber: dev.serialNumber,
                liveViewRaw: liveViewVal === undefined ? null : liveViewVal,
                liveViewEnabled: liveViewVal === 'ENABLED',
                privacyReporterSupported: hasPrivacyReporter,
                privacyButtonStateRaw: privacyVal === undefined ? null : privacyVal,
                privacyShutterClosed: hasPrivacyReporter && privacyVal === 'ENABLED'
            });

            if (!hasPrivacyReporter) {
                return callback && callback(null, buildResult(null));
            }

            this.getDeviceSettings(dev, 'alexaPrivacyStateReporterPrivacyButtonState', (privErr, privacyVal) => {
                if (privErr) {
                    this._options.logger && this._options.logger(
                        `Alexa-Remote: Ignoring privacy shutter query error for ${dev.serialNumber}: ${privErr.message}`
                    );
                    return callback && callback(null, buildResult(null));
                }
                return callback && callback(null, buildResult(privacyVal));
            });
        });
    }

    /**
     * Lazily creates or returns the shared AVS HTTP/2 LiveView signaling client.
     *
     * @private
     * @method _getLiveViewClient
     * @returns {AvsLiveViewClient} Active AvsLiveViewClient instance.
     * @example
     * const client = this._getLiveViewClient();
     */
    _getLiveViewClient() {
        if (!this.avsLiveView) {
            this.avsLiveView = new AvsLiveViewClient({
                logger: this._options && this._options.logger,
                acceptLanguage: (this._options && this._options.acceptLanguage) || 'en-US,en;q=0.9',
                getAccessToken: (forceRefresh) => new Promise((resolve, reject) => {
                    if (forceRefresh) {
                        this.authApiBearerExpiry = 0;
                    }
                    this.updateApiBearerToken((err) => {
                        if (err || !this.authApiBearerToken) {
                            return reject(err || new Error('Unable to refresh Alexa API bearer token'));
                        }
                        return resolve(this.authApiBearerToken);
                    });
                }),
                registerCapabilities: () => new Promise((resolve) => {
                    this.registerAvsCapabilities((err, ok) => {
                        resolve(!err && Boolean(ok));
                    });
                })
            });

            this.avsLiveView.on('sessionStopped', (info) => {
                this.emit('liveview-session-stopped', info);
            });
            this.avsLiveView.on('sessionFailure', (info) => {
                this.emit('liveview-session-failure', info);
            });
        }
        return this.avsLiveView;
    }

    /**
     * Explicitly registers AVS device capabilities (@self) using a fresh Atna| access token.
     *
     * @public
     * @method registerAvsCapabilities
     * @param {Function} [callback] - Optional callback receiving (err, registeredBoolean) (optional).
     * @returns {void}
     * @example
     * alexaRemote.registerAvsCapabilities((err, ok) => console.log('Registered:', ok));
     */
    registerAvsCapabilities(callback) {
        if (!this.alexaCookie) {
            this.alexaCookie = require('./lib/alexa-cookie/alexa-cookie.js');
        }
        if (typeof this.alexaCookie.registerCapabilities !== 'function') {
            return callback && callback(new Error('alexaCookie.registerCapabilities is unavailable'), false);
        }
        this.updateApiBearerToken((err) => {
            if (err || !this.authApiBearerToken) {
                return callback && callback(err || new Error('No bearer token available'), false);
            }
            this.alexaCookie.registerCapabilities(this.authApiBearerToken, (regErr, ok) => {
                callback && callback(regErr || null, Boolean(ok));
            }, this._options);
        });
    }

    /**
     * Starts an AVS WebRTC LiveView camera session for a compatible Echo Show device.
     *
     * @public
     * @method startLiveView
     * @param {string|object} serialOrName - Device serial number, name, or device object (mandatory).
     * @param {string|Function} offerSdpOrFactory - WebRTC SDP offer string or async `(initContext) => Promise<string>` factory (mandatory).
     * @param {object|Function} [options] - Optional settings (`{ sdpTransformer, postAnswerGraceMs }`), or callback if omitted (optional).
     * @param {Function} [callback] - Callback receiving (err, { sessionId, correlationToken, answerSdp, iceServers, startLiveView, endpointId }) (optional).
     * @returns {void}
     * @example
     * alexaRemote.startLiveView('G090XXXXXXXX0001', offerSdp, (err, res) => {
     *   if (!err) console.log('Session:', res.sessionId);
     * });
     */
    startLiveView(serialOrName, offerSdpOrFactory, options, callback) {
        if (typeof options === 'function') {
            callback = options;
            options = {};
        }
        options = options || {};

        const dev = this.find(serialOrName);
        if (!dev) return callback && callback(new Error('Unknown Device or Serial number'), null);
        const isOfferFactory = typeof offerSdpOrFactory === 'function';
        const isOfferString = typeof offerSdpOrFactory === 'string' && offerSdpOrFactory.length > 0;
        if (!isOfferFactory && !isOfferString) {
            return callback && callback(new Error('Invalid offerSdp'), null);
        }

        const startWithEndpointId = (endpointId) => {
            const sessionParams = {
                endpointId,
                offerSdp: isOfferString ? offerSdpOrFactory : undefined,
                createOffer: isOfferFactory ? offerSdpOrFactory : undefined,
                sdpTransformer: options.sdpTransformer
            };
            if (typeof options.postAnswerGraceMs === 'number') {
                sessionParams.postAnswerGraceMs = options.postAnswerGraceMs;
            }
            this._getLiveViewClient()
                .startSession(sessionParams)
                .then((res) => {
                    callback && callback(null, Object.assign({ endpointId }, res));
                })
                .catch((err) => {
                    callback && callback(err, null);
                });
        };

        this.getEndpointIdMap(false, (mapErr, endpointMap) => {
            if (mapErr) {
                return callback && callback(mapErr, null);
            }
            const cachedEntry = endpointMap && endpointMap[dev.serialNumber];
            if (cachedEntry && cachedEntry.endpointId) {
                return startWithEndpointId(cachedEntry.endpointId);
            }

            // Refresh GraphQL endpoint map once in case device was recently provisioned
            this.getEndpointIdMap(true, (refreshErr, refreshedMap) => {
                if (refreshErr) {
                    return callback && callback(refreshErr, null);
                }
                const refreshedEntry = refreshedMap && refreshedMap[dev.serialNumber];
                if (!refreshedEntry || !refreshedEntry.endpointId) {
                    return callback && callback(new Error(`Unable to resolve SmartHome endpointId for device ${dev.serialNumber}`), null);
                }
                return startWithEndpointId(refreshedEntry.endpointId);
            });
        });
    }

    /**
     * Stops an active AVS LiveView WebRTC session cleanly.
     *
     * @public
     * @method stopLiveView
     * @param {string} sessionId - AVS sessionId returned by startLiveView (mandatory).
     * @param {Function} [callback] - Optional callback receiving (err) when stop signaling finishes (optional).
     * @returns {void}
     * @example
     * alexaRemote.stopLiveView(sessionId, () => console.log('LiveView stopped'));
     */
    stopLiveView(sessionId, callback) {
        if (!sessionId || typeof sessionId !== 'string') {
            return callback && callback(null);
        }
        this._getLiveViewClient()
            .stopSession(sessionId)
            .then(() => callback && callback(null))
            .catch((err) => callback && callback(err));
    }
}

module.exports = AlexaRemote;
