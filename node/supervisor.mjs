// Han River Steady Crypto supervisor + watchdog: keeps node/bot.mjs alive
// for the whole seven-day crypto race. A pidfile guard stops two supervisors
// (and therefore two bots) running at once. The watchdog checks the bot
// heartbeat file every minute and kills/restarts the bot if the heartbeat
// is stale for over 12 minutes, so a silently hung bot cannot sit dead
// until the next daily stage check. Stops for good once the bot state file
// says done, or after the deadline plus ninety minutes.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, unlinkSync, statSync } from 'node:fs';

const PID_FILE = process.env.BOT_PID_FILE || new URL('./supervisor.pid', import.meta.url).pathname;
const STATE_FILE = process.env.BOT_STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const HEARTBEAT_FILE = process.env.BOT_HEARTBEAT_FILE || new URL('./bot-heartbeat.txt', import.meta.url).pathname;
const STOP_AFTER_MS = Date.parse('2027-01-04T23:24:00Z');
const STALE_MS = 12 * 60_000;

function log(event, fields = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (existsSync(PID_FILE)) {
  const old = Number(readFileSync(PID_FILE, 'utf8').trim());
  if (old && old !== process.pid) {
    try {
      process.kill(old, 0);
      log('supervisor_already_running', { pid: old });
      process.exit(2);
    } catch { /* stale pidfile, take over */ }
  }
}
writeFileSync(PID_FILE, String(process.pid));
log('supervisor_start', { pid: process.pid, stateFile: STATE_FILE, heartbeatFile: HEARTBEAT_FILE });

function botDone() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')).done === true; }
  catch { return false; }
}

let restarts = 0;
for (;;) {
  if (botDone()) { log('supervisor_stop_bot_done', { restarts }); break; }
  if (Date.now() > STOP_AFTER_MS) { log('supervisor_stop_past_deadline', { restarts }); break; }
  const spawnedAt = Date.now();
  const child = spawn('node', [new URL('./bot.mjs', import.meta.url).pathname], {
    env: process.env, stdio: ['ignore', 'inherit', 'inherit'],
  });
  log('bot_spawned', { pid: child.pid, restarts });
  let exited = false;
  const exitPromise = new Promise((resolve) => child.on('exit', (c, signal) => {
    exited = true; resolve({ c, signal });
  }));
  const watchdog = setInterval(() => {
    if (exited) return;
    let ageMs = Date.now() - spawnedAt;
    try { ageMs = Date.now() - statSync(HEARTBEAT_FILE).mtimeMs; } catch { /* no heartbeat yet */ }
    if (Date.now() - spawnedAt > STALE_MS && ageMs > STALE_MS) {
      log('watchdog_stale_heartbeat_kill', { pid: child.pid, heartbeatAgeMin: Number((ageMs / 60000).toFixed(1)) });
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }, 60_000);
  const code = await exitPromise;
  clearInterval(watchdog);
  log('bot_exited', { code: code.c, signal: code.signal, restarts });
  if (botDone()) { log('supervisor_stop_bot_done', { restarts }); break; }
  restarts += 1;
  const backoff = Math.min(30_000 * restarts, 5 * 60_000);
  log('bot_restart_scheduled', { restarts, backoffMs: backoff });
  await sleep(backoff);
}
try { unlinkSync(PID_FILE); } catch { /* already gone */ }
