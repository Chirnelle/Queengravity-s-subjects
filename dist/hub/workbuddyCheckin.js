"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.WORKBUDDY_CHECKIN_REGION_PROFILES = exports.WORKBUDDY_CHECKIN_API_PREFIX = void 0;
exports.readWorkbuddyCheckinCredential = readWorkbuddyCheckinCredential;
exports.buildCheckinHeaders = buildCheckinHeaders;
exports.performWorkbuddyCheckin = performWorkbuddyCheckin;
exports.checkinWorkbuddySource = checkinWorkbuddySource;
const fs = __importStar(require("node:fs"));
const workbuddyProfiles_1 = require("./workbuddyProfiles");
exports.WORKBUDDY_CHECKIN_API_PREFIX = '/v2/billing/meter';
exports.WORKBUDDY_CHECKIN_REGION_PROFILES = {
    cn: { billingBase: 'https://www.codebuddy.cn', timezone: 'Asia/Shanghai' },
    intl: { billingBase: 'https://www.workbuddy.ai', timezone: 'UTC' },
};
const REQUEST_TIMEOUT_MS = 15000;
function asObj(v) {
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}
function str(v) {
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}
/** Read-only credential load from the isolated profile auth file. Never logs values. */
function readWorkbuddyCheckinCredential(profileDir) {
    let parsed;
    try {
        parsed = asObj(JSON.parse(fs.readFileSync((0, workbuddyProfiles_1.getWorkbuddyProfileAuthPath)(profileDir), 'utf8')));
    }
    catch {
        return null;
    }
    const auth = asObj(parsed?.auth);
    const account = asObj(parsed?.account);
    const accessToken = str(auth?.accessToken) ?? str(auth?.access_token);
    if (!accessToken)
        return null;
    const sso = asObj(account?.sso);
    const exp = Number(auth?.expiresAt);
    return {
        accessToken,
        uid: str(account?.uid),
        domain: str(auth?.domain),
        enterpriseId: str(account?.enterpriseId) ?? str(sso?.enterpriseId),
        ...(Number.isFinite(exp) && exp > 0 ? { expiresAt: exp < 1e12 ? exp * 1000 : exp } : {}),
    };
}
function buildCheckinHeaders(cred) {
    const headers = {
        Authorization: `Bearer ${cred.accessToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
    };
    if (cred.uid)
        headers['X-User-Id'] = cred.uid;
    if (cred.enterpriseId) {
        headers['X-Enterprise-Id'] = cred.enterpriseId;
        headers['X-Tenant-Id'] = cred.enterpriseId;
    }
    if (cred.domain)
        headers['X-Domain'] = cred.domain;
    return headers;
}
async function post(fetchFn, region, pathName, cred) {
    const url = `${exports.WORKBUDDY_CHECKIN_REGION_PROFILES[region].billingBase}${exports.WORKBUDDY_CHECKIN_API_PREFIX}/${pathName}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
        const res = await fetchFn(url, {
            method: 'POST',
            headers: buildCheckinHeaders(cred),
            body: '{}',
            signal: ctrl.signal,
        });
        const text = await res.text();
        let json = {};
        try {
            json = asObj(JSON.parse(text)) ?? {};
        }
        catch {
            /* non-JSON body */
        }
        const code = Number(json.code);
        return {
            httpStatus: res.status,
            code: Number.isFinite(code) ? code : res.status >= 200 && res.status < 300 ? 0 : -1,
            message: str(json.message) ?? str(json.msg) ?? '',
            data: asObj(json.data) ?? {},
        };
    }
    finally {
        clearTimeout(timer);
    }
}
const isOk = (e) => e.httpStatus >= 200 && e.httpStatus < 300 && (e.code === 0 || e.code === 200);
const isAuthFail = (e) => e.httpStatus === 401 || e.httpStatus === 403 || e.code === 401 || e.code === 403;
const isAlreadyMsg = (m) => /已签到|已经签到|repeat|already/i.test(m);
function credits(data) {
    const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    return {
        dailyCredit: n(data.daily_credit),
        todayCredit: n(data.today_credit),
        totalCredits: n(data.total_credits),
        streakDays: n(data.streak_days),
    };
}
function failure(region, e) {
    if (isAuthFail(e)) {
        return { ok: false, outcome: 'auth_required', region, code: e.code, message: 'WorkBuddy login expired; please sign in again.' };
    }
    if (e.httpStatus === 404 || e.httpStatus === 405) {
        return { ok: false, outcome: 'unsupported', region, code: e.code, message: 'Check-in is not supported by this edition.' };
    }
    const retryable = e.httpStatus === 429 || e.httpStatus >= 500 || e.httpStatus === 0;
    return {
        ok: false,
        outcome: retryable ? 'retryable' : 'fatal',
        region,
        code: e.code,
        message: e.message ? `${e.message} (code=${e.code})` : `HTTP ${e.httpStatus} (code=${e.code})`,
    };
}
/** Status -> (if needed) daily-checkin. Already-checked-in is a success. */
async function performWorkbuddyCheckin(region, cred, fetchFn = (url, init) => fetch(url, init), now = Date.now()) {
    if (!cred)
        return { ok: false, outcome: 'auth_required', region, message: 'No WorkBuddy login found for this edition.' };
    if (cred.expiresAt && cred.expiresAt <= now) {
        return { ok: false, outcome: 'auth_required', region, message: 'WorkBuddy access token expired; reopen WorkBuddy to refresh.' };
    }
    try {
        let status = await post(fetchFn, region, 'checkin-activity-status', cred);
        if (!isOk(status) && !isAuthFail(status))
            status = await post(fetchFn, region, 'checkin-status', cred);
        if (isAuthFail(status))
            return failure(region, status);
        let reward = {};
        if (isOk(status)) {
            reward = credits(status.data);
            const done = status.data.today_checked_in ?? status.data.todayCheckedIn;
            if (done === true) {
                return { ok: true, outcome: 'already_checked_in', region, ...reward };
            }
        }
        const res = await post(fetchFn, region, 'daily-checkin', cred);
        const resReward = credits(res.data);
        const mergedReward = { ...reward };
        for (const key of ['dailyCredit', 'todayCredit', 'totalCredits', 'streakDays']) {
            if (resReward[key] !== undefined)
                mergedReward[key] = resReward[key];
        }
        if (isOk(res))
            return { ok: true, outcome: 'checked_in_now', region, ...mergedReward };
        if (isAlreadyMsg(res.message))
            return { ok: true, outcome: 'already_checked_in', region, message: res.message, ...mergedReward };
        return failure(region, res);
    }
    catch (err) {
        const message = err instanceof Error ? err.message : 'Check-in request failed.';
        return { ok: false, outcome: 'retryable', region, message };
    }
}
/** Convenience: resolve the isolated profile of a virtual source and run the check-in. */
async function checkinWorkbuddySource(hubDir, sourceId, fetchFn, nowMs = Date.now()) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? 'workbuddy-cn';
    const region = (0, workbuddyProfiles_1.editionForSourceId)(canonical);
    const profileDir = (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(hubDir, canonical);
    return performWorkbuddyCheckin(region, readWorkbuddyCheckinCredential(profileDir), fetchFn, nowMs);
}
//# sourceMappingURL=workbuddyCheckin.js.map