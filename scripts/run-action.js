#!/usr/bin/env node
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import { fireAction, formatRunSummary } from '../src/scheduler.js';

const TOKEN_FILE = path.resolve(process.env.TOKEN_FILE || '.keka-access-token');

const action = process.argv[2];
const mode = process.argv[3];
if (action !== 'login' && action !== 'logout') {
  console.error('Usage: run-action.js <login|logout> [simple|remote]');
  process.exit(1);
}

// Load access token from file if env var not set
if (!process.env.KEKA_ACCESS_TOKEN) {
  if (!fs.existsSync(TOKEN_FILE)) {
    console.error(`No KEKA_ACCESS_TOKEN env var and no token file at ${TOKEN_FILE}`);
    console.error('Run: node scripts/export-session.js > .keka-access-token');
    process.exit(1);
  }
  process.env.KEKA_ACCESS_TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
}

const logger = pino();
const force = process.env.FORCE === '1';

const entry = await fireAction(action, logger, { force, mode });
const summary = formatRunSummary(entry);
const exitCode = entry.status === 'failed' || entry.status === 'timeout' ? 1 : 0;

if (process.env.GITHUB_STEP_SUMMARY) {
  const icon = entry.status === 'ok' ? '✅' : entry.status === 'skipped' ? '⏭️' : '❌';
  const ist = entry.time
    ? `${entry.time.date} ${String(entry.time.hour).padStart(2, '0')}:${String(entry.time.minute).padStart(2, '0')} IST`
    : '-';
  const lines = [
    `### ${icon} ${summary}`,
    '',
    '| Field | Value |',
    '|---|---|',
    `| Action | \`${entry.action}\`${entry.mode ? ` (${entry.mode})` : ''} |`,
    `| Status | \`${entry.status}\` |`,
    ...(entry.wfh ? [`| WFH | \`${entry.wfh}\` |`] : []),
    ...(entry.reason ? [`| Reason | \`${entry.reason}\` |`] : []),
    `| Time (IST) | ${ist} |`,
    ...(entry.durationMs != null ? [`| Duration | ${entry.durationMs} ms |`] : []),
    ...(entry.error ? [`| Error | \`${entry.error.replace(/`/g, "'")}\` |`] : []),
    '',
  ];
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'), 'utf8');
}

if (exitCode !== 0) {
  logger.error({ ...entry, summary }, summary);
} else {
  logger.info({ ...entry, summary }, summary);
}
process.exit(exitCode);
