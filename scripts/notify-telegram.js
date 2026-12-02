const admin = require('firebase-admin');
const fetch = require('node-fetch');

// Exprexa Performance — one morning digest on Telegram.
//
//   1. Yesterday's fails, one line per person
//   2. Challenger tasks created yesterday, with their points
//   3. Reviews waiting right now, one line per person
//   4. Yesterday's top earners
//
// Sent once a day, on the first run from 9:00am Malaysia time. By then
// workers have opened the app, which is what closes off yesterday's daily
// tasks and records their fails. The day it was sent for is remembered, so a
// late or skipped run still sends it once, and never twice.

const STATE_DOC = 'appdata/telegram-notify-state';
const SEND_FROM_HOUR = 9;   // Malaysia time

async function main() {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  const db = admin.firestore();

  const state = await getState(db);
  const my = myParts(Date.now());
  const force = process.env.FORCE_DIGEST === '1';   // manual run from the Actions tab
  if (!force && (my.hour < SEND_FROM_HOUR || state.digestFor === my.yesterday)) {
    console.log(`Nothing to do (Malaysia ${my.today} ${my.hour}:00, last digest for ${state.digestFor || 'never'}).`);
    return;
  }

  const ledgerMonthDoc = 'perf-ledger-' + my.yesterday.slice(0, 7);
  const [workersDoc, failsDoc, questsDoc, ledgerDoc, ledgerPastDoc] = await Promise.all([
    db.collection('appdata').doc('perf-workers').get(),
    db.collection('appdata').doc('perf-fails').get(),
    db.collection('appdata').doc('perf-sidequests').get(),
    db.collection('appdata').doc('perf-ledger').get(),
    db.collection('appdata').doc(ledgerMonthDoc).get(),
  ]);
  const val = d => (d.exists ? d.data().value : null) || [];
  const workers = val(workersDoc);
  const nameById = {};
  workers.forEach(w => { nameById[w.id] = w.name || 'Unnamed'; });
  const activeIds = new Set(workers.filter(w => w && !w.disabled).map(w => w.id));

  const [pendingSnap, extraSnap] = await Promise.all([
    db.collection('perf_submissions_docs').where('status', '==', 'pending').get(),
    db.collection('perf_extra_work').where('status', '==', 'pending').get().catch(() => null),
  ]);

  const day = my.yesterday;
  const nice = niceDate(day);
  const sections = [
    failSection(val(failsDoc), nameById, day),
    challengerSection(val(questsDoc), nameById, day),
    pendingSection(pendingSnap.docs.map(d => d.data()),
      extraSnap ? extraSnap.docs.map(d => d.data()) : [], nameById),
    topSection(val(ledgerPastDoc).concat(val(ledgerDoc)), nameById, activeIds, day),
  ];
  const message = [`*Exprexa Performance — ${nice}*`, '', sections.join('\n\n')].join('\n');
  await sendTelegramMessage(message);
  console.log('Sent:\n' + message);

  await setState(db, { ...state, digestFor: my.yesterday, lastRunMs: Date.now() });
}

// ---- 1. Fails ----
// A daily task belongs to its own date; a weekly or challenger task to the
// day it was recorded as failed.
function failDay(f) {
  if (f.type === 'daily' && f.taskDate) return String(f.taskDate).slice(0, 10);
  return f.failedAt ? myDateOf(f.failedAt) : '';
}
function failSection(fails, nameById, day) {
  const rows = countBy(fails.filter(f => failDay(f) === day), f => nameById[f.workerId] || 'Unknown worker');
  if (!rows.length) return '✅ *Fails*\nNo fails yesterday.';
  const total = rows.reduce((n, r) => n + r[1], 0);
  return [`❌ *Fails* — ${total} in total, ${people(rows.length)}`,
    ...rows.map(([name, n]) => `${name} - ${n} fail`)].join('\n');
}

// ---- 2. Challenger tasks created ----
function challengerSection(quests, nameById, day) {
  const made = quests.filter(q => q && q.createdAt && myDateOf(q.createdAt) === day)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  if (!made.length) return '🎯 *Challenger tasks created*\nNone yesterday.';
  return [`🎯 *Challenger tasks created* — ${made.length}`,
    ...made.map(q => {
      const who = q.assignedDirectly
        ? `assigned to ${people(Number(q.capacity) || 0)}`
        : (q.roles || []).concat((q.workerIds || []).map(id => nameById[id] || '')).filter(Boolean).length
          ? `open to ${(q.roles || []).concat((q.workerIds || []).map(id => nameById[id] || '')).filter(Boolean).join(', ')}`
          : 'open to everyone';
      return `• ${q.title || 'Untitled'} - ${Number(q.points) || 0} pts (${who})`;
    })].join('\n');
}

// ---- 3. Pending reviews, right now ----
function pendingSection(subs, extra, nameById) {
  // A Do list day is one submission covering several jobs.
  const items = [];
  subs.forEach(s => {
    const n = Array.isArray(s.targetIds) && s.targetIds.length ? s.targetIds.length : 1;
    for (let i = 0; i < n; i++) items.push(s.workerId);
  });
  extra.forEach(c => items.push(c.workerId));
  const rows = countBy(items, id => nameById[id] || 'Unknown worker');
  if (!rows.length) return '📋 *Pending reviews*\nNothing waiting.';
  const total = rows.reduce((n, r) => n + r[1], 0);
  return [`📋 *Pending reviews* — ${total} waiting, ${people(rows.length)}`,
    ...rows.map(([name, n]) => `${name} - ${n} pending`)].join('\n');
}

// ---- 4. Top earners ----
// Same rule as the app's "Yesterday's top earners": points earned for work
// SUBMITTED yesterday, whenever it was approved. Yesterday is the WORK day,
// which runs to 5am the next morning like the daily tasks, so a task sent at
// 12:30am counts for the day it belonged to. Entries with no submission time
// count on the day they were given. Disabled workers left out.
function workDayOf(iso) {
  const t = new Date(iso).getTime();
  return isNaN(t) ? '' : new Date(t + 8 * 60 * 60 * 1000 - 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function earnedDay(l) {
  if (l && l.at) { const d = workDayOf(l.at); if (d) return d; }
  return (l && l.date) || '';
}
function topSection(ledger, nameById, activeIds, day) {
  const sum = {}, seen = new Set();
  ledger.forEach(l => {
    if (!l || seen.has(l.id)) return; seen.add(l.id);
    if (l.type !== 'earned' || earnedDay(l) !== day || !activeIds.has(l.workerId)) return;
    sum[l.workerId] = (sum[l.workerId] || 0) + (Number(l.points) || 0);
  });
  const rows = Object.entries(sum).filter(([, p]) => p > 0)
    .sort((a, b) => b[1] - a[1] || String(nameById[a[0]]).localeCompare(String(nameById[b[0]])));
  if (!rows.length) return '🏅 *Top earner*\nNo points earned yesterday.';
  // Places 1 to 3, as in the app: equal points share a place, so two on
  // 200 are both 🥇 and the next is 🥉.
  const medals = ['🥇', '🥈', '🥉'];
  const places = [];
  rows.forEach(([, p], i) => places.push(i && p === rows[i - 1][1] ? places[i - 1] : i + 1));
  return ['🏅 *Top earners*',
    ...rows.filter((r, i) => places[i] <= 3)
      .map(([id, p], i) => `${medals[places[i] - 1]} ${nameById[id] || 'Unknown'} - ${p} pts`)].join('\n');
}

// ---- Helpers ----
function countBy(list, keyFn) {
  const c = {};
  list.forEach(x => { const k = keyFn(x); c[k] = (c[k] || 0) + 1; });
  return Object.entries(c).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
function people(n) { return `${n} ${n === 1 ? 'person' : 'people'}`; }

// Malaysia is UTC+8 all year, no daylight saving.
function myParts(ms) {
  const d = new Date(ms + 8 * 60 * 60 * 1000);
  return { hour: d.getUTCHours(), today: d.toISOString().slice(0, 10),
    yesterday: new Date(d.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10) };
}
function myDateOf(iso) {
  const t = new Date(iso).getTime();
  return isNaN(t) ? '' : new Date(t + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function niceDate(day) {
  return new Date(day + 'T00:00:00Z').toLocaleDateString('en-GB',
    { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

async function getState(db) {
  const doc = await db.doc(STATE_DOC).get();
  return doc.exists ? doc.data() : {};
}
async function setState(db, state) {
  await db.doc(STATE_DOC).set(state);
}

// Telegram rejects any single message over 4096 characters, so a long
// digest is split at line boundaries and sent in parts.
const TELEGRAM_MAX_CHARS = 3900;

function splitIntoChunks(text) {
  if (text.length <= TELEGRAM_MAX_CHARS) return [text];
  const lines = text.split('\n');
  const chunks = [];
  let current = '';
  for (const line of lines) {
    if (line.length > TELEGRAM_MAX_CHARS) {
      if (current) { chunks.push(current); current = ''; }
      for (let i = 0; i < line.length; i += TELEGRAM_MAX_CHARS) chunks.push(line.slice(i, i + TELEGRAM_MAX_CHARS));
      continue;
    }
    if ((current + '\n' + line).length > TELEGRAM_MAX_CHARS) { chunks.push(current); current = line; }
    else current = current ? current + '\n' + line : line;
  }
  if (current) chunks.push(current);
  return chunks;
}

async function sendTelegramMessage(text) {
  const url = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  const chunks = splitIntoChunks(text);
  for (let i = 0; i < chunks.length; i++) {
    const body = chunks.length > 1 ? `${chunks[i]}\n\n_(part ${i + 1} of ${chunks.length})_` : chunks[i];
    let res = await post(url, body, 'Markdown');
    // A name with a stray * or _ breaks Markdown; send that part as plain text instead.
    if (!res.ok && res.status === 400) res = await post(url, body.replace(/[*_]/g, ''), null);
    if (!res.ok) throw new Error(`Telegram send failed (${res.status}): ${await res.text()}`);
  }
}
function post(url, text, mode) {
  const body = { chat_id: process.env.TELEGRAM_CHAT_ID, text };
  if (mode) body.parse_mode = mode;
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

if (require.main === module) {
  main().catch(err => { console.error(err); process.exit(1); });
}
module.exports = { failSection, challengerSection, pendingSection, topSection, myParts, niceDate };
