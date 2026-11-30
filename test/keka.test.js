import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { resolveClockInMode, saveWfh, runAction } from '../src/keka.js';

let prevToken;
let prevMode;
let prevNote;

beforeEach(() => {
  prevToken = process.env.KEKA_ACCESS_TOKEN;
  prevMode = process.env.CLOCKIN_MODE;
  prevNote = process.env.WFH_NOTE;
  process.env.KEKA_ACCESS_TOKEN = 'test-token';
  delete process.env.CLOCKIN_MODE;
  delete process.env.WFH_NOTE;
});

afterEach(() => {
  if (prevToken === undefined) delete process.env.KEKA_ACCESS_TOKEN;
  else process.env.KEKA_ACCESS_TOKEN = prevToken;
  if (prevMode === undefined) delete process.env.CLOCKIN_MODE;
  else process.env.CLOCKIN_MODE = prevMode;
  if (prevNote === undefined) delete process.env.WFH_NOTE;
  else process.env.WFH_NOTE = prevNote;
});

test('resolveClockInMode defaults to simple and honors override/env', () => {
  assert.equal(resolveClockInMode(), 'simple');
  process.env.CLOCKIN_MODE = 'REMOTE';
  assert.equal(resolveClockInMode(), 'remote');
  assert.equal(resolveClockInMode('simple'), 'simple');
  assert.throws(() => resolveClockInMode('hybrid'), /invalid clockin mode/);
});

test('saveWfh sends expected payload and succeeds on 200 empty body', async () => {
  const calls = [];
  const post = async (url, body, headers) => {
    calls.push({ url, body: JSON.parse(body), headers });
    return { status: 200, body: '' };
  };

  const res = await saveWfh('2026-12-03', { post });
  assert.deepEqual(res, { applied: true, alreadyApplied: false });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/k\/attendance\/api\/mytime\/attendance\/savewfh$/);
  assert.equal(calls[0].headers.authorization, 'Bearer test-token');
  assert.deepEqual(calls[0].body, {
    fromDate: '2026-12-03',
    toDate: '2026-12-03',
    note: 'wfh',
    fromSession: 0,
    toSession: 1,
    notifyTo: [],
    isHourlyRequest: false,
  });
});

test('saveWfh treats already-applied 4xx and succeeded:false responses as alreadyApplied', async () => {
  const post400 = async () => ({
    status: 400,
    body: JSON.stringify({ succeeded: false, message: 'WFH request already exists for this date' }),
  });
  const res1 = await saveWfh('2026-12-03', { post: post400 });
  assert.equal(res1.alreadyApplied, true);

  const post200False = async () => ({
    status: 200,
    body: JSON.stringify({ succeeded: false, message: 'Overlapping WFH request found' }),
  });
  const res2 = await saveWfh('2026-12-03', { post: post200False });
  assert.equal(res2.alreadyApplied, true);

  const postKeka400 = async () => ({
    status: 400,
    body: JSON.stringify({
      errorCode: null,
      message: 'Previous WFH / On Duty request is in pending / approved for the selected dates\r\n',
      succeeded: false,
      errors: null,
    }),
  });
  const res3 = await saveWfh('2026-12-03', { post: postKeka400 });
  assert.equal(res3.alreadyApplied, true);
});

test('saveWfh throws on non-already-applied errors', async () => {
  const post500 = async () => ({ status: 500, body: 'Internal error' });
  await assert.rejects(() => saveWfh('2026-12-03', { post: post500 }), /WFH request failed: HTTP 500/);

  const postLimit = async () => ({
    status: 400,
    body: JSON.stringify({ succeeded: false, message: 'Max remote work days limit exceeded' }),
  });
  await assert.rejects(() => saveWfh('2026-12-03', { post: postLimit }), /limit exceeded/);
});

test('runAction simple login calls only webclockin', async () => {
  const urls = [];
  const post = async (url, body) => {
    urls.push({ url, body: JSON.parse(body) });
    return { status: 200, body: '' };
  };

  const res = await runAction('login', { mode: 'simple', date: '2026-12-03', post });
  assert.equal(res.exitCode, 0);
  assert.equal(urls.length, 1);
  assert.match(urls[0].url, /\/webclockin$/);
  assert.equal(urls[0].body.originalPunchStatus, 0);
});

test('runAction remote login calls savewfh then webclockin', async () => {
  const urls = [];
  const post = async (url, body) => {
    urls.push({ url, body: JSON.parse(body) });
    return { status: 200, body: '' };
  };

  const res = await runAction('login', { mode: 'remote', date: '2026-12-03', post });
  assert.equal(res.exitCode, 0);
  assert.equal(res.wfhDone, true);
  assert.equal(urls.length, 2);
  assert.match(urls[0].url, /\/savewfh$/);
  assert.match(urls[1].url, /\/webclockin$/);
  assert.deepEqual(JSON.parse(res.stdout), { punched: true, mode: 'remote', wfh: 'applied' });
});

test('runAction remote login skips savewfh when wfhApplied is cached', async () => {
  const urls = [];
  const post = async (url) => {
    urls.push(url);
    return { status: 200, body: '' };
  };

  const res = await runAction('login', { mode: 'remote', date: '2026-12-03', wfhApplied: true, post });
  assert.equal(res.exitCode, 0);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/webclockin$/);
  assert.deepEqual(JSON.parse(res.stdout), { punched: true, mode: 'remote', wfh: 'cached' });
});

test('runAction remote login proceeds to webclockin if WFH already exists', async () => {
  const urls = [];
  const post = async (url) => {
    urls.push(url);
    if (url.endsWith('/savewfh')) {
      return { status: 400, body: JSON.stringify({ message: 'Request already exists' }) };
    }
    return { status: 200, body: '' };
  };

  const res = await runAction('login', { mode: 'remote', date: '2026-12-03', post });
  assert.equal(res.exitCode, 0);
  assert.equal(res.wfhDone, true);
  assert.equal(urls.length, 2);
  assert.deepEqual(JSON.parse(res.stdout), { punched: true, mode: 'remote', wfh: 'already_applied' });
});

test('runAction remote login aborts webclockin on fatal savewfh error', async () => {
  const urls = [];
  const post = async (url) => {
    urls.push(url);
    if (url.endsWith('/savewfh')) return { status: 500, body: 'boom' };
    return { status: 200, body: '' };
  };

  const res = await runAction('login', { mode: 'remote', date: '2026-12-03', post });
  assert.equal(res.exitCode, 1);
  assert.equal(res.wfhDone, false);
  assert.equal(urls.length, 1);
});

test('runAction remote logout does not call savewfh', async () => {
  const urls = [];
  const post = async (url, body) => {
    urls.push({ url, body: JSON.parse(body) });
    return { status: 200, body: '' };
  };

  const res = await runAction('logout', { mode: 'remote', date: '2026-12-03', post });
  assert.equal(res.exitCode, 0);
  assert.equal(urls.length, 1);
  assert.match(urls[0].url, /\/webclockin$/);
  assert.equal(urls[0].body.originalPunchStatus, 1);
});
