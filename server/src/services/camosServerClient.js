const axios = require('axios');
const https = require('https');
const env = require('../config/env');

/**
 * Client of the CamOS Open API (camos-ai-camera protocol/open-api.md): FlyBot is a tenant of a CamOS server
 * (Ant Media Server). Backend only: the secret key and the access token never go to a browser.
 *
 *   POST /token {appId, secretKey} -> a Bearer token for 7 days, kept in memory and renewed on 401 or near its end
 *   success {data}, failure {error: {code, message}}; 429 carries Retry-After (600 calls a minute per tenant)
 *
 * A failed call throws an Error with `status` (HTTP), `code` (the API's error code, or NETWORK / NOT_CONFIGURED),
 * `retryAfter` (seconds, on 429) and `deviceCode` (DEVICE_ERROR).
 */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15000;
// POST /capture is synchronous and takes up to 60 s on the CamOS side
const CAPTURE_TIMEOUT_MS = 70000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

let token = null;
let tokenRequest = null;
let agent = null;

const configured = () => !!(env.CAMOS_API_URL && env.CAMOS_APP_ID && env.CAMOS_SECRET_KEY);

function fail(status, code, message, extra = {}) {
    const err = new Error(message);
    err.camos = true;
    err.status = status;
    err.code = code;
    Object.assign(err, extra);
    return err;
}

function httpsAgent() {
    if (env.CAMOS_TLS_VERIFY) return undefined;
    agent = agent || new https.Agent({ rejectUnauthorized: false });
    return agent;
}

/** An axios failure as a CamOS error: the API's own error body when there is one. */
function toError(err) {
    const res = err.response;
    if (!res && err.code === 'ERR_FR_REDIRECTION_FAILURE') return fail(400, 'BAD_URL', 'The image link redirects to another host.');
    if (!res) return fail(0, 'NETWORK', `CamOS server not reachable: ${err.code || err.message}`);
    const body = res.data && typeof res.data === 'object' ? res.data.error : null;
    const retryAfter = Number(res.headers?.['retry-after']);
    return fail(res.status, body?.code || `HTTP_${res.status}`, body?.message || `CamOS server answered ${res.status}`, {
        ...(Number.isFinite(retryAfter) ? { retryAfter } : {}),
        ...(body?.deviceCode !== undefined ? { deviceCode: body.deviceCode } : {}),
        ...(body?.path ? { path: body.path, limit: body.limit } : {})
    });
}

async function fetchToken() {
    try {
        const res = await axios.post(`${env.CAMOS_API_URL}/token`, { appId: env.CAMOS_APP_ID, secretKey: env.CAMOS_SECRET_KEY }, {
            timeout: REQUEST_TIMEOUT_MS,
            httpsAgent: httpsAgent()
        });
        const data = res.data?.data;
        if (!data?.accessToken) throw fail(502, 'BAD_RESPONSE', 'CamOS server sent no access token.');
        token = { value: data.accessToken, expiresAt: Number(data.expiresAt) || Date.now() + 24 * 60 * 60 * 1000 };
        return token.value;
    } catch (err) {
        throw err.camos ? err : toError(err);
    }
}

/** The Bearer token: cached, renewed near its end; concurrent callers share one request. */
async function getToken({ force = false } = {}) {
    if (!configured()) throw fail(503, 'NOT_CONFIGURED', 'CAMOS_API_URL, CAMOS_APP_ID and CAMOS_SECRET_KEY are not set.');
    if (!force && token && token.expiresAt - Date.now() > TOKEN_MARGIN_MS) return token.value;
    tokenRequest = tokenRequest || fetchToken().finally(() => { tokenRequest = null; });
    return tokenRequest;
}

/** One Open API call; the data of `{data}`. A 401 gets a new token and one more try. */
async function call(method, path, { params, data, timeout = REQUEST_TIMEOUT_MS } = {}, retried = false) {
    const bearer = await getToken({ force: retried });
    try {
        const res = await axios.request({
            method,
            url: `${env.CAMOS_API_URL}${path}`,
            params,
            data,
            timeout,
            headers: { Authorization: `Bearer ${bearer}` },
            httpsAgent: httpsAgent()
        });
        return res.data?.data ?? null;
    } catch (err) {
        const mapped = err.camos ? err : toError(err);
        if (mapped.status === 401 && !retried) return call(method, path, { params, data, timeout }, true);
        throw mapped;
    }
}

const dev = (serial) => `/devices/${encodeURIComponent(serial)}`;

// ---------- Devices ----------

/** Take the camera into this tenant (serial + the code on its label); `externalRef` is FlyBot's camera id. */
const activate = ({ serial, verifyCode, name, externalRef }) => call('post', '/devices/activate', {
    data: { serial, verifyCode, ...(name ? { name } : {}), ...(externalRef ? { externalRef } : {}) }
});
const deactivate = (serial, { deleteCloudData = true } = {}) => call('post', `${dev(serial)}/deactivate`, { data: { deleteCloudData } });
const getDevice = (serial) => call('get', dev(serial));
const listDevices = ({ page = 1, size = 50, online } = {}) => call('get', '/devices', { params: { page, size, ...(online !== undefined ? { online } : {}) } });
const patchDevice = (serial, fields) => call('patch', dev(serial), { data: fields });
const getSettings = (serial) => call('get', `${dev(serial)}/settings`);
const patchSettings = (serial, settings) => call('patch', `${dev(serial)}/settings`, { data: settings });

// ---------- Commands ----------

/** A photo now: { imageUrl, expiresAt, ai? } (the URL lasts an hour). */
const capture = (serial, { detectionId } = {}) => call('post', `${dev(serial)}/capture`, { data: detectionId ? { detectionId } : {}, timeout: CAPTURE_TIMEOUT_MS });
/** A live view: { streamId, playToken, webrtc: { websocketUrl, streamId }, hls: { url }, expiresAt }. */
const live = (serial, { quality = 'auto', externalUserId } = {}) => call('post', `${dev(serial)}/live`, { data: { quality, ...(externalUserId ? { externalUserId } : {}) } });
const stopLive = (serial, streamId) => call('delete', `${dev(serial)}/live/${encodeURIComponent(streamId)}`);
const sdRecords = (serial, { from, to } = {}) => call('get', `${dev(serial)}/sd-records`, { params: { from, to } });
const sdPlayback = (serial, { start, end, externalUserId } = {}) => call('post', `${dev(serial)}/sd-playback`, { data: { start, end, ...(externalUserId ? { externalUserId } : {}) } });
const job = (jobId) => call('get', `/jobs/${encodeURIComponent(jobId)}`);
const reboot = (serial) => call('post', `${dev(serial)}/reboot`);

// ---------- Events ----------

/** Events of every camera of the tenant since `since` (ms), oldest first by cursor: { items, next }. */
const events = ({ since, types, limit = 500, cursor } = {}) => call('get', '/events', {
    params: { since, limit, ...(types ? { types: [].concat(types).join(',') } : {}), ...(cursor ? { cursor } : {}) }
});

/** A photo from a CamOS image URL (pre-signed, no Authorization header), at most 8 MB. */
async function downloadImage(url) {
    if (!/^https?:\/\//i.test(String(url || ''))) throw fail(400, 'BAD_URL', 'The image URL is not http(s).');
    try {
        // CamOS answers a signed link directly; a file server in front of it (a CDN) may redirect, but only on its own host
        const host = new URL(url).host;
        const res = await axios.get(url, {
            responseType: 'arraybuffer',
            timeout: 30000,
            maxContentLength: MAX_IMAGE_BYTES,
            httpsAgent: httpsAgent(),
            maxRedirects: 3,
            beforeRedirect: (options) => {
                if (options.host !== host && `${options.hostname}:${options.port || ''}` !== host && options.hostname !== host) throw fail(400, 'BAD_URL', 'The image link redirects to another host.');
            }
        });
        return Buffer.from(res.data);
    } catch (err) {
        throw err.camos ? err : toError(err);
    }
}

/** Forget the cached token (tests, and a changed secret key). */
function reset() {
    token = null;
    tokenRequest = null;
    agent = null;
}

module.exports = {
    configured,
    getToken,
    call,
    activate,
    deactivate,
    getDevice,
    listDevices,
    patchDevice,
    getSettings,
    patchSettings,
    capture,
    live,
    stopLive,
    sdRecords,
    sdPlayback,
    job,
    reboot,
    events,
    downloadImage,
    reset,
    MAX_IMAGE_BYTES
};
