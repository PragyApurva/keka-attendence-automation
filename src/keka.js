import https from 'node:https';
import { istDateString } from './holidays.js';

const _subdomain = (process.env.KEKA_SUBDOMAIN || 'app.keka.com').replace(/^https?:\/\//, '').replace(/\/$/, '');
const KEKA_BASE = `https://${_subdomain}`;
const ACTION_TIMEOUT_MS = 30_000;
const ALREADY_APPLIED_RE = /already|exist|overlap|duplicate|previous\s+wfh|pending\s*\/\s*approved/i;

function httpsPost(url, body, headers) {
  return new Promise((resolve, reject) => {
    const { hostname, pathname, search } = new URL(url);
    const bodyBuf = Buffer.from(body);
    const req = https.request(
      {
        hostname,
        path: pathname + (search ?? ''),
        method: 'POST',
        headers: { ...headers, 'Content-Length': bodyBuf.length },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.write(bodyBuf);
    req.end();
  });
}

function getAccessToken() {
  const rawToken = process.env.KEKA_ACCESS_TOKEN;
  if (!rawToken) throw new Error('KEKA_ACCESS_TOKEN env var is required');
  // Accept both "Bearer <token>" and raw token
  return rawToken.startsWith('Bearer ') ? rawToken.slice(7) : rawToken;
}

function kekaPost(pathname, payload, post = httpsPost) {
  const accessToken = getAccessToken();
  return post(
    `${KEKA_BASE}${pathname}`,
    JSON.stringify(payload),
    {
      'accept': 'application/json, text/plain, */*',
      'authorization': `Bearer ${accessToken}`,
      'content-type': 'application/json; charset=UTF-8',
      'origin': KEKA_BASE,
      'referer': `${KEKA_BASE}/`,
      'x-requested-with': 'XMLHttpRequest',
    },
  );
}

export function resolveClockInMode(mode) {
  const resolved = (mode || process.env.CLOCKIN_MODE || 'simple').toLowerCase();
  if (resolved !== 'simple' && resolved !== 'remote') {
    throw new Error(`invalid clockin mode: ${resolved} (expected simple or remote)`);
  }
  return resolved;
}

export async function saveWfh(date = istDateString(), { note, post } = {}) {
  const { status, body } = await kekaPost(
    '/k/attendance/api/mytime/attendance/savewfh',
    {
      fromDate: date,
      toDate: date,
      note: note ?? (process.env.WFH_NOTE || 'wfh'),
      fromSession: 0,
      toSession: 1,
      notifyTo: [],
      isHourlyRequest: false,
    },
    post,
  );

  let parsed = null;
  if (body) {
    try { parsed = JSON.parse(body); } catch {}
  }

  if (status >= 200 && status < 300 && parsed?.succeeded !== false) {
    return { applied: true, alreadyApplied: false };
  }

  const errText = Array.isArray(parsed?.errors)
    ? parsed.errors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).filter(Boolean).join(', ')
    : '';
  const detail = parsed?.message || errText || body || '';
  if (((status >= 400 && status < 500) || parsed?.succeeded === false) && ALREADY_APPLIED_RE.test(detail)) {
    return { applied: false, alreadyApplied: true, message: detail };
  }

  throw new Error(`WFH request failed: HTTP ${status}${detail ? ` (${detail})` : ''}`);
}

async function clockAction(action, { post } = {}) {
  const { status } = await kekaPost(
    '/k/dashboard/api/mytime/attendance/webclockin',
    {
      timestamp: new Date().toISOString(),
      attendanceLogSource: 1,
      locationAddress: null,
      manualClockinType: 1,
      note: '',
      // 0 = clock-in, 1 = clock-out
      originalPunchStatus: action === 'login' ? 0 : 1,
    },
    post,
  );

  if (status < 200 || status >= 300) throw new Error(`Clock ${action} failed: HTTP ${status}`);
  return { punched: true };
}

export async function runAction(action, { logger, mode, date, wfhApplied = false, post } = {}) {
  if (action !== 'login' && action !== 'logout') {
    throw new Error(`invalid action: ${action}`);
  }
  const resolvedMode = resolveClockInMode(mode);

  const startedAt = Date.now();
  let wfhDone = wfhApplied;

  const execute = async () => {
    let wfhStatus;
    if (action === 'login' && resolvedMode === 'remote') {
      const targetDate = date || istDateString();
      if (wfhApplied) {
        wfhStatus = 'cached';
      } else {
        const wfh = await saveWfh(targetDate, { post });
        wfhDone = true;
        wfhStatus = wfh.alreadyApplied ? 'already_applied' : 'applied';
        logger?.info({ date: targetDate, wfhStatus }, 'wfh step completed');
      }
    }

    const result = await clockAction(action, { post });
    return wfhStatus ? { ...result, mode: resolvedMode, wfh: wfhStatus } : { ...result, mode: resolvedMode };
  };

  let timer;
  try {
    const result = await Promise.race([
      execute(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`action timed out after ${ACTION_TIMEOUT_MS}ms`)),
          ACTION_TIMEOUT_MS,
        );
      }),
    ]);
    return {
      exitCode: 0,
      stdout: JSON.stringify(result),
      stderr: '',
      durationMs: Date.now() - startedAt,
      timedOut: false,
      wfhDone,
    };
  } catch (err) {
    const timedOut = err.message.includes('timed out');
    return {
      exitCode: 1,
      stdout: '',
      stderr: err.stack || String(err),
      durationMs: Date.now() - startedAt,
      timedOut,
      wfhDone,
    };
  } finally {
    clearTimeout(timer);
  }
}

const KEKA_CLIENT_ID = '987cc971-fc22-4454-99f9-16c078fa7ff6';

export async function refreshAccessToken(refreshToken) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: KEKA_CLIENT_ID,
  }).toString();

  const subdomain = process.env.KEKA_SUBDOMAIN || 'thinkhat.keka.com';
  const { status, body: respBody } = await httpsPost(
    'https://app.keka.com/connect/token',
    body,
    {
      'content-type': 'application/x-www-form-urlencoded',
      'origin': `https://${subdomain}`,
      'referer': `https://${subdomain}/`,
    },
  );

  if (status < 200 || status >= 300) {
    let parsed = {};
    try { parsed = JSON.parse(respBody); } catch {}
    const err = new Error(`Token refresh failed: HTTP ${status}`);
    err.code = parsed.error ?? 'refresh_failed';
    throw err;
  }

  const data = JSON.parse(respBody);
  return { accessToken: data.access_token, refreshToken: data.refresh_token };
}

export function tail(str, n = 500) {
  if (!str) return '';
  return str.length > n ? str.slice(-n) : str;
}
