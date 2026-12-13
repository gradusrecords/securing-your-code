/* ZAYA — backend of the personal cabinet (Cloudflare Pages Functions + D1 + R2).
   Everything lives under /api/*. See cabinet/README.md for setup.
   Bindings:  DB (D1), BUCKET (R2, optional: without it photos are kept in D1)
   Secrets:   BOT_TOKEN, TG_SECRET, PEPPER
   Variables: BOT_USERNAME, MANAGER_PHONES (digits, comma separated), FORM_URL (optional Apps Script), TG_API (dev only)
   Variable:  ROSTER_CODES (optional, comma separated sheet codes): replaces the built-in list of catalog models who get the quest and the dashboard
   Variable:  OWNER_PHONES (digits, comma separated): the owner sees the dashboard with every model; the owner also has all manager rights
   Secret:    QUEST_KEY (the GitHub Action that sends the morning quest tasks calls POST /api/quest/tick with it)
   Secret:    SHEET_KEY (same value as the API_KEY script property in the Google Apps Script: lets the server read a sheet row by its application code) */

import { TOTAL, LEVELS, profileOf, taskFor, taskText, finalText, progressOf, todayYmd, dayNumber, normLang, msgs, rulesOf, rulesText, progressText, WARN_DAYS, warnText, resultText, staffRiskText, ANNOUNCEMENTS, announceText, PASS, lv2 } from '../_quest/quest.js';
import { rosterOf } from '../_quest/roster.js';
import { salesTurn, SALES_GREETING } from '../_sales/sales.js';
import { staffTurn, STAFF_HELP } from '../_bot/admin.js';
import { bt, actionOf, menuKeyboard, langKeyboard, doneButton } from '../_bot/texts.js';
import { quoteFor, loungeText, nudgeText, nightText } from '../_quest/daily.js';
import { PRODUCTS, PAY_SCHEMA, providers, payLink, productName, handlePayme, handleClick } from '../_pay/pay.js';

const enc = new TextEncoder();
const NOW = () => Math.floor(Date.now() / 1000);
const BUILD = '2026-12-13-morning-window';
/* the marketing sales assistant is switched off (15.11.2026: zaya.uz is only ZAYA Models and ZAYA Academy); the code stays for a future Academy assistant */
const SALES_ON = false;   // change it with every deploy that matters: GET /api/health shows what is live
const DEFAULT_FORM_URL = 'https://script.google.com/macros/s/AKfycbxxezmfOLH33McpeAim-GdP__7HaZnNHBh1BCWQGijX5xH6vYeNofXUeYBk-QOhHniTrQ/exec';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT UNIQUE NOT NULL, role TEXT NOT NULL DEFAULT 'user', name TEXT, tg_id TEXT, tg_chat TEXT, profile TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS otps(phone TEXT PRIMARY KEY, hash TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS links(token TEXT PRIMARY KEY, phone TEXT NOT NULL, chat TEXT, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS apps(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', name TEXT, lang TEXT, payload TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS apps_phone ON apps(phone)`,
  `CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, thread INTEGER NOT NULL, from_role TEXT NOT NULL, from_id INTEGER, body TEXT NOT NULL, created_at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS msg_thread ON messages(thread, id)`,
  `CREATE TABLE IF NOT EXISTS photos(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, key TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS hits(k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS photo_data(photo_id INTEGER PRIMARY KEY, b64 TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS quest(user_id INTEGER PRIMARY KEY, start TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'on', last_sent INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS quest_msgs(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, day INTEGER NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, sent_at INTEGER NOT NULL, ok INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS sales_chats(id TEXT PRIMARY KEY, channel TEXT NOT NULL, msgs TEXT NOT NULL DEFAULT '[]', leads INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS quest_log(user_id INTEGER NOT NULL, day INTEGER NOT NULL, done_at INTEGER NOT NULL, note TEXT, PRIMARY KEY(user_id, day))`,
  `CREATE TABLE IF NOT EXISTS consents(user_id INTEGER NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(user_id, kind))`,
  `CREATE TABLE IF NOT EXISTS quest2_log(user_id INTEGER NOT NULL, day INTEGER NOT NULL, done_at INTEGER NOT NULL, note TEXT, PRIMARY KEY(user_id, day))`,
];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([...SCHEMA, ...PAY_SCHEMA].map(s => env.DB.prepare(s)));
  for (const col of ['code TEXT', 'synced_at INTEGER']) {       // columns added later: ignore "duplicate column"
    try { await env.DB.prepare(`ALTER TABLE apps ADD COLUMN ${col}`).run(); } catch (e) { /* already there */ }
  }
  for (const q of ['ALTER TABLE users ADD COLUMN last_seen INTEGER', 'ALTER TABLE quest ADD COLUMN lang TEXT', 'ALTER TABLE users ADD COLUMN tg_lang TEXT', 'ALTER TABLE quest ADD COLUMN stage INTEGER NOT NULL DEFAULT 1', 'ALTER TABLE quest ADD COLUMN crown INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE quest ADD COLUMN s2_start TEXT', 'ALTER TABLE quest ADD COLUMN s2_sent INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE quest ADD COLUMN s2_off INTEGER NOT NULL DEFAULT 0']) {
    try { await env.DB.prepare(q).run(); } catch (e) { /* already there */ }
  }
  await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS apps_code ON apps(code) WHERE code IS NOT NULL').run();
  schemaReady = true;
}

/* ---------- small helpers ---------- */
const json = (o, status = 200, headers = {}) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const fail = (status, error) => json({ ok: false, error }, status);
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const rnd = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)));
const code6 = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
const same = (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
const normPhone = p => {
  let d = String(p || '').replace(/\D/g, '');
  if (d.length === 9) d = '998' + d;
  return /^998\d{9}$/.test(d) ? d : null;
};
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const ip = req => req.headers.get('CF-Connecting-IP') || 'local';
const lang3 = l => (['ru', 'uz', 'en'].includes(l) ? l : 'ru');

async function hit(env, key, limit, windowSec) {
  const now = NOW();
  if (Math.random() < 0.02) await env.DB.prepare('DELETE FROM hits WHERE reset_at<?').bind(now).run();
  const r = await env.DB.prepare('SELECT n, reset_at FROM hits WHERE k=?').bind(key).first();
  if (!r || r.reset_at <= now) {
    await env.DB.prepare('INSERT OR REPLACE INTO hits(k,n,reset_at) VALUES(?,?,?)').bind(key, 1, now + windowSec).run();
    return true;
  }
  if (r.n >= limit) return false;
  await env.DB.prepare('UPDATE hits SET n=n+1 WHERE k=?').bind(key).run();
  return true;
}

async function body(req, max = 40000) {
  const t = await req.text();
  if (t.length > max) throw new Error('too large');
  try { return JSON.parse(t || '{}'); } catch { throw new Error('bad json'); }
}

/* ---------- Telegram ---------- */
async function tg(env, method, payload) {
  if (!env.BOT_TOKEN) return { ok: false };
  const base = env.TG_API || 'https://api.telegram.org';
  try {
    const r = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    return await r.json();
  } catch { return { ok: false }; }
}
const say = (env, chat, text, extra = {}) => tg(env, 'sendMessage', { chat_id: chat, text, ...extra });

/* ---------- sessions ---------- */
const isOwnerPhone = (env, phone) => String(env.OWNER_PHONES || '').split(/[,\s]+/).map(normPhone).filter(Boolean).includes(phone);
const roleFor = (env, phone) => isOwnerPhone(env, phone) ? 'owner' : isManagerPhone(env, phone) ? 'manager' : 'user';
const isStaff = u => !!u && (u.role === 'manager' || u.role === 'owner');
const isManagerPhone = (env, phone) => String(env.MANAGER_PHONES || '').split(/[,\s]+/).map(normPhone).filter(Boolean).includes(phone);
function cookie(req, name) {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|; )' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
async function me(req, env) {
  const t = cookie(req, 'zs');
  if (!t || !/^[a-f0-9]{64}$/.test(t)) return null;
  const h = await sha(t);
  const u = await env.DB.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires>?').bind(h, NOW()).first();
  if (u && (!u.last_seen || u.last_seen < NOW() - 300)) { await env.DB.prepare('UPDATE users SET last_seen=? WHERE id=?').bind(NOW(), u.id).run(); u.last_seen = NOW(); }
  return u;
}
async function startSession(req, env, userId) {
  const t = rnd(32), exp = NOW() + 30 * 86400;
  await env.DB.prepare('INSERT INTO sessions(hash,user_id,expires) VALUES(?,?,?)').bind(await sha(t), userId, exp).run();
  await env.DB.prepare('DELETE FROM sessions WHERE expires<?').bind(NOW()).run();
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return `zs=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${secure}`;
}

/* ---------- statuses ---------- */
const STATUS = {
  apply: ['new', 'review', 'casting', 'contract', 'portfolio', 'reserve', 'declined'],
  brief: ['new', 'review', 'work', 'done', 'declined'],
};
const STATUS_TEXT = {
  new: ['Заявка получена', 'Ariza qabul qilindi', 'Application received'],
  review: ['На рассмотрении', 'Ko‘rib chiqilmoqda', 'Under review'],
  casting: ['Приглашение на кастинг', 'Kastingga taklif', 'Invited to casting'],
  contract: ['Договор', 'Shartnoma', 'Contract'],
  portfolio: ['Портфолио', 'Portfolio', 'Portfolio'],
  reserve: ['В резерве', 'Zaxirada', 'In reserve'],
  work: ['Проект в работе', 'Loyiha ishda', 'Project in progress'],
  done: ['Проект завершён', 'Loyiha yakunlandi', 'Project completed'],
  declined: ['Отклонена', 'Rad etildi', 'Declined'],
};
const L = l => ({ ru: 0, uz: 1, en: 2 })[l] ?? 0;

/* sanitize a form payload: flat object of short strings */
function cleanPayload(d) {
  const out = {};
  for (const [k, v] of Object.entries(d)) {
    if (!/^[a-zA-Z0-9_]{1,40}$/.test(k) || ['website', 'consent', 'type', 'lang'].includes(k)) continue;
    if (Array.isArray(v)) out[k] = v.slice(0, 20).map(x => clip(x, 200));
    else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = clip(v, 2000);
  }
  return out;
}

/* ---------- routes ---------- */
export async function onRequest(ctx) {
  const { request: req, env } = ctx;
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/?/, '').replace(/\/+$/, '');
  const method = req.method;
  try {
    if (!env.DB) return fail(503, 'database is not configured');
    await ensureSchema(env);

    /* Telegram webhook: authenticated by the secret token header, not by cookies */
    if (path === 'tg/webhook' && method === 'POST') return tgWebhook(req, env);
    if (path === 'tg/setup' && method === 'GET') return tgSetup(req, env, url);
    if (path === 'health' && method === 'GET') return json({ ok: true, build: BUILD });   // which version of the code is live
    /* payment services call these themselves: authenticated by their own key or signature, not by cookies */
    if (path === 'pay/payme' && method === 'POST') return handlePayme(env, req, o => orderPaid(env, o), o => notifyManagers(env, `↩️ Payme отменил оплату после проведения: заказ №${o.id}, ${productName(o.product, 'ru')}, ${o.name}. Проверьте в кабинете Payme.`));
    if (path === 'pay/click/prepare' && method === 'POST') return handleClick(env, req, 'prepare', o => orderPaid(env, o));
    if (path === 'pay/click/complete' && method === 'POST') return handleClick(env, req, 'complete', o => orderPaid(env, o));
    if (path === 'pay/config' && method === 'GET') return json({ ok: true, providers: providers(env), products: Object.fromEntries(Object.entries(PRODUCTS).map(([k, v]) => [k, v.amount])) });

    if (method !== 'GET' && method !== 'HEAD') {
      if (req.headers.get('x-zaya') !== '1') return fail(403, 'forbidden');
      const o = req.headers.get('origin');
      if (o && new URL(o).host !== url.host) return fail(403, 'forbidden');
    }

    if (path === 'submit' && method === 'POST') return submit(req, env, ctx);
    if (path === 'pay/order' && method === 'POST') return payOrder(req, env, url);
    if (path === 'sales/chat' && method === 'POST') return salesWeb(req, env, ctx);
    if (path === 'auth/start' && method === 'POST') return authStart(req, env);
    if (path === 'auth/verify' && method === 'POST') return authVerify(req, env);
    if (path === 'auth/logout' && method === 'POST') {
      const t = cookie(req, 'zs');
      if (t && /^[a-f0-9]{64}$/.test(t)) await env.DB.prepare('DELETE FROM sessions WHERE hash=?').bind(await sha(t)).run();
      return json({ ok: true }, 200, { 'set-cookie': 'zs=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
    }

    if (path === 'quest/tick' && method === 'POST') return questTickKey(req, env);
    if (path === 'quest/status' && method === 'GET') return questStatus(req, env);
    if (path === 'quest/msgs' && method === 'GET') {   // the delivery log of one person (QUEST_KEY): when each message went out
      if (!env.QUEST_KEY || !same(req.headers.get('x-quest-key') || '', env.QUEST_KEY)) return fail(403, 'forbidden');
      const uid = +url.searchParams.get('user'), since = +url.searchParams.get('since') || NOW() - 3 * 86400;
      const rows = (await env.DB.prepare('SELECT day,kind,sent_at,ok,substr(body,1,90) b FROM quest_msgs WHERE user_id=? AND sent_at>=? ORDER BY sent_at').bind(uid, since).all()).results || [];
      return json({ ok: true, items: rows.map(r => ({ ...r, tashkent: new Date((r.sent_at + 5 * 3600) * 1000).toISOString().slice(0, 16).replace('T', ' ') })) });
    }
    if (path === 'quest/report' && method === 'GET') return questReport(req, env);

    const user = await me(req, env);
    if (path === 'me' && method === 'GET') return json(user ? { ok: true, user: pubUser(user) } : { ok: false });   // 200 either way: no console noise for visitors
    if (!user) return fail(401, 'auth');

    if (path === 'my' && method === 'GET') return myData(env, user);
    if (path === 'profile' && method === 'POST') return saveProfile(req, env, user);
    if (path === 'link' && method === 'POST') return linkCode(req, env, user);
    if (path === 'sync' && method === 'POST') return syncMine(env, user);
    if (path === 'photos' && method === 'POST') return uploadPhoto(req, env, user);
    let m;
    if ((m = path.match(/^photos\/(\d+)$/))) {
      if (method === 'GET') return getPhoto(env, user, +m[1]);
      if (method === 'DELETE') return delPhoto(env, user, +m[1]);
    }
    if (path === 'quest' && method === 'GET') return questMe(env, user, url.searchParams.get('lang'));
    if (path === 'quest/done' && method === 'POST') return questDone(req, env, user);
    if (path === 'quest/stop' && method === 'POST') return questToggle(env, user, 'off');
    if (path === 'quest/start' && method === 'POST') return questToggle(env, user, 'on');
    if (path === 'messages' && method === 'GET') return listMessages(env, user.id, 'user');
    if (path === 'messages' && method === 'POST') return sendUserMessage(req, env, user, ctx);

    if (path.startsWith('owner/')) {
      if (user.role !== 'owner') return fail(403, 'forbidden');
      if (path === 'owner/overview' && method === 'GET') return ownerOverview(env);
      if (path === 'owner/user' && method === 'GET') return ownerUser(env, +url.searchParams.get('id') || 0);
      if (path === 'owner/feed' && method === 'GET') return ownerFeed(env);
    }
    if (path.startsWith('admin/')) {
      if (!isStaff(user)) return fail(403, 'forbidden');
      if (path === 'admin/apps' && method === 'GET') return adminApps(env, url);
      if ((m = path.match(/^admin\/apps\/(\d+)$/)) && method === 'GET') return adminApp(env, +m[1]);
      if ((m = path.match(/^admin\/apps\/(\d+)\/status$/)) && method === 'POST') return adminStatus(req, env, +m[1], ctx);
      if (path === 'admin/threads' && method === 'GET') return adminThreads(env);
      if (path === 'admin/link' && method === 'POST') return adminLink(req, env);
      if (path === 'admin/quest' && method === 'GET') return adminQuest(env);

      if (path === 'admin/quest/tick' && method === 'POST') return json({ ok: true, ...(await questTick(env)) });
      if (path === 'admin/messages' && method === 'GET') return listMessages(env, +url.searchParams.get('user') || 0, 'manager');
      if (path === 'admin/messages' && method === 'POST') return sendManagerMessage(req, env, user, ctx);
    }
    return fail(404, 'not found');
  } catch (e) {
    const msg = String(e && e.message || e);
    if (msg === 'too large') return fail(413, msg);
    if (msg === 'bad json') return fail(400, msg);
    return fail(500, 'server error');
  }
}

const pubUser = u => ({ id: u.id, phone: u.phone, name: u.name || '', role: u.role, profile: safeJson(u.profile) });
const safeJson = s => { try { return JSON.parse(s || '{}'); } catch { return {}; } };

/* ---------- public form submit (stores in D1 and forwards to Google Sheets) ---------- */
async function submit(req, env, ctx) {
  const d = await body(req);
  if (d.website) return json({ ok: true });
  const type = d.type;
  if (type !== 'apply' && type !== 'brief') return fail(400, 'bad type');
  if (!d.consent) return fail(400, 'consent required');
  const phone = normPhone(d.phone);
  const name = clip(d.name, 120);
  if (name.length < 2 || !phone) return fail(400, 'name and phone required');
  if (!(await hit(env, 'sub:' + ip(req), 12, 3600))) return fail(429, 'too many requests');
  const dup = await env.DB.prepare('SELECT id FROM apps WHERE phone=? AND kind=? AND created_at>?').bind(phone, type, NOW() - 120).first();
  if (dup) return json({ ok: true, duplicate: true, id: dup.id });
  const lang = lang3(d.lang);
  const r = await env.DB.prepare('INSERT INTO apps(phone,kind,status,name,lang,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .bind(phone, type, 'new', name, lang, JSON.stringify(cleanPayload(d)), NOW(), NOW()).run();
  // forward the original payload to the Google Sheet (server to server, best effort)
  const target = env.FORM_URL || DEFAULT_FORM_URL;
  if (target) ctx.waitUntil(fetch(target, { method: 'POST', headers: { 'content-type': 'text/plain;charset=utf-8' }, body: JSON.stringify(d), redirect: 'follow' }).catch(() => {}));
  // tell managers
  ctx.waitUntil(notifyManagers(env, `🆕 ${type === 'apply' ? 'Анкета модели' : 'Бриф бизнеса'}: ${name}, +${phone}`));
  return json({ ok: true, id: r.meta.last_row_id });
}

/* ---------- Academy payments: orders (the payment services themselves are in ../_pay/pay.js) ---------- */
const sum = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const ORDER_STATUS = { new: ['Ждёт оплаты', 'To‘lov kutilmoqda', 'Awaiting payment'], pending: ['Оплата в процессе', 'To‘lov jarayonda', 'Payment in progress'], paid: ['Оплачено, ждите старта группы', 'To‘langan, guruh boshlanishini kuting', 'Paid, wait for the group to start'], cancelled: ['Отменено', 'Bekor qilingan', 'Cancelled'] };
const PAID_TEXT = [
  (o) => `✅ Оплата получена: ${productName(o.product, 'ru')}, ${sum(o.amount)} сум (заказ №${o.id}).\nМесто в группе за вами. Менеджер ZAYA Academy напишет вам о дате старта и расписании.`,
  (o) => `✅ To‘lov qabul qilindi: ${productName(o.product, 'uz')}, ${sum(o.amount)} so‘m (buyurtma №${o.id}).\nGuruhdagi joy sizniki. ZAYA Academy menejeri boshlanish sanasi va jadval haqida yozadi.`,
  (o) => `✅ Payment received: ${productName(o.product, 'en')}, ${sum(o.amount)} UZS (order No. ${o.id}).\nYour place in the group is reserved. A ZAYA Academy manager will write to you about the start date and schedule.`,
];
async function payOrder(req, env, url) {
  const on = providers(env);
  if (!on.length) return fail(503, 'payments are not connected yet');
  const d = await body(req, 4000);
  if (d.website) return json({ ok: true });
  const prod = PRODUCTS[d.product];
  if (!prod) return fail(400, 'bad product');
  if (!on.includes(d.provider)) return fail(400, 'bad provider');
  if (!d.consent) return fail(400, 'consent required');
  const phone = normPhone(d.phone), name = clip(d.name, 120), parent = clip(d.parent, 120);
  if (name.length < 2 || !phone) return fail(400, 'name and phone required');
  if (prod.parent && parent.length < 2) return fail(400, 'parent required');
  if (!(await hit(env, 'pay:' + ip(req), 10, 3600)) || !(await hit(env, 'pay:' + phone, 6, 3600))) return fail(429, 'too many requests');
  const lang = lang3(d.lang);
  const r = await env.DB.prepare("INSERT INTO orders(product,amount,name,phone,parent,lang,provider,status,created_at) VALUES(?,?,?,?,?,?,?,'new',?)")
    .bind(d.product, prod.amount, name, phone, parent || null, lang, d.provider, NOW()).run();
  const order = { id: r.meta.last_row_id, amount: prod.amount, lang };
  return json({ ok: true, id: order.id, amount: prod.amount, url: payLink(env, d.provider, order, url.origin) });
}
async function orderPaid(env, o) {
  await notifyManagers(env, `💳 Оплата Академии: ${productName(o.product, 'ru')}, ${sum(o.amount)} сум, ${o.provider}. ${o.name}${o.parent ? ' (родитель: ' + o.parent + ')' : ''}, +${o.phone}. Заказ №${o.id}.`);
  const u = await env.DB.prepare('SELECT tg_chat, tg_lang FROM users WHERE phone=? AND tg_chat IS NOT NULL').bind(o.phone).first();
  if (u) await say(env, u.tg_chat, PAID_TEXT[L(lang3(u.tg_lang || o.lang))](o));
}
const myOrders = async (env, phone, limit = 20) => ((await env.DB.prepare("SELECT id,product,amount,status,provider,created_at,paid_at FROM orders WHERE phone=? AND status IN ('paid','pending','cancelled') ORDER BY id DESC LIMIT ?").bind(phone, limit).all()).results || []);

async function notifyManagers(env, text) {
  const rows = await env.DB.prepare("SELECT tg_chat FROM users WHERE role IN ('manager','owner') AND tg_chat IS NOT NULL").all();
  await Promise.all((rows.results || []).map(r => say(env, r.tg_chat, text)));
}

/* ---------- login: phone + code delivered by the Telegram bot ---------- */
async function authStart(req, env) {
  const d = await body(req, 2000);
  const phone = normPhone(d.phone);
  if (!phone) return fail(400, 'bad phone');
  if (!(await hit(env, 'as:ip:' + ip(req), 30, 3600)) || !(await hit(env, 'as:' + phone, 6, 3600))) return fail(429, 'too many requests');
  const user = await env.DB.prepare('SELECT * FROM users WHERE phone=?').bind(phone).first();
  if (user && user.tg_chat) {
    const sent = await sendCode(env, phone, user.tg_chat);
    if (sent) return json({ ok: true, mode: 'telegram' });
  }
  const bot = String(env.BOT_USERNAME || '').trim().replace(/^@/, '');
  if (!bot) return fail(503, 'bot is not configured');
  const token = rnd(12);
  await env.DB.prepare('INSERT INTO links(token,phone,expires) VALUES(?,?,?)').bind(token, phone, NOW() + 900).run();
  return json({ ok: true, mode: 'link', url: `https://t.me/${bot}?start=${token}` });
}

async function sendCode(env, phone, chat) {
  const code = code6();
  await env.DB.prepare('INSERT OR REPLACE INTO otps(phone,hash,expires,attempts) VALUES(?,?,?,0)').bind(phone, await sha(code + (env.PEPPER || '') + phone), NOW() + 300).run();
  const r = await say(env, chat, `ZAYA — код входа: ${code}\nДействует 5 минут. Никому его не сообщайте.`, { reply_markup: { remove_keyboard: true } });
  return !!(r && r.ok);
}

async function authVerify(req, env) {
  const d = await body(req, 2000);
  const phone = normPhone(d.phone), code = String(d.code || '').replace(/\D/g, '');
  if (!phone || code.length !== 6) return fail(400, 'bad request');
  if (!(await hit(env, 'av:' + phone, 12, 3600)) || !(await hit(env, 'av:ip:' + ip(req), 60, 3600))) return fail(429, 'too many requests');
  const o = await env.DB.prepare('SELECT * FROM otps WHERE phone=?').bind(phone).first();
  if (!o || o.expires < NOW() || o.attempts >= 5) return fail(400, 'code expired');
  await env.DB.prepare('UPDATE otps SET attempts=attempts+1 WHERE phone=?').bind(phone).run();
  if (!same(o.hash, await sha(code + (env.PEPPER || '') + phone))) return fail(400, 'wrong code');
  await env.DB.prepare('DELETE FROM otps WHERE phone=?').bind(phone).run();
  let user = await env.DB.prepare('SELECT * FROM users WHERE phone=?').bind(phone).first();
  if (!user) return fail(400, 'no account');
  const role = roleFor(env, phone);
  if (role !== user.role) await env.DB.prepare('UPDATE users SET role=? WHERE id=?').bind(role, user.id).run();
  user = { ...user, role };
  try { await autoLink(env, user); } catch {}   // everything written with this number is ready right after login
  try { await questEnroll(env, user); } catch {}
  const c = await startSession(req, env, user.id);
  return json({ ok: true, user: pubUser(user) }, 200, { 'set-cookie': c });
}

/* Telegram accepts only A-Z a-z 0-9 _ - in the webhook secret; whatever is saved in TG_SECRET (even with a stray space or symbol) is turned into a valid token */
const tgToken = async env => { const raw = String(env.TG_SECRET || '').trim(); return /^[A-Za-z0-9_-]{1,256}$/.test(raw) ? raw : 'z' + (await sha('tg:' + raw)).slice(0, 48); };
async function tgSetup(req, env, url) {
  if (!env.TG_SECRET || !same((url.searchParams.get('key') || '').trim(), String(env.TG_SECRET).trim())) return fail(403, 'forbidden');
  const r = await tg(env, 'setWebhook', { url: `${url.origin}/api/tg/webhook`, secret_token: await tgToken(env), allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
  return json({ ok: true, telegram: r });
}

/* joining through the bot only: the model taps the invite link, presses "Share number", and the cabinet, the applications and the quest are connected (no website needed) */
const JOIN_HELLO = `Здравствуйте! Это бот ZAYA.\nЧтобы подключить личный кабинет и квест «30 дней», нажмите кнопку «Поделиться номером» ниже.\n\nAssalomu alaykum! Bu ZAYA boti.\nShaxsiy kabinet va «30 kun» kvestini ulash uchun pastdagi «Raqamni ulashish» tugmasini bosing.\n\nHello! This is the ZAYA bot.\nTo connect your personal cabinet and the “30 days” quest, press the “Share number” button below.`;
const JOIN = {
  ru: { none: 'Мы не нашли заявку с этим номером. Подайте анкету на zaya.uz или напишите менеджеру: @zaya_booking.', ok: '✅ Готово! Ваши данные подключены. Личный кабинет: zaya.uz → «Войти» (код придёт в этот бот).', quest: 'Квест «30 дней» уже начался: первое задание выше.', many: 'Слишком много попыток. Попробуйте позже.' },
  uz: { none: 'Bu raqam bilan ariza topilmadi. zaya.uz da anketa yuboring yoki menejerga yozing: @zaya_booking.', ok: '✅ Tayyor! Ma’lumotlaringiz ulandi. Shaxsiy kabinet: zaya.uz → «Kirish» (kod shu botga keladi).', quest: '«30 kun» kvesti boshlandi: birinchi topshiriq yuqorida.', many: 'Urinishlar juda ko‘p. Keyinroq urinib ko‘ring.' },
  en: { none: 'We could not find an application with this number. Submit an application at zaya.uz or write to the manager: @zaya_booking.', ok: '✅ Done! Your data is connected. Personal cabinet: zaya.uz → “Sign in” (the code arrives in this bot).', quest: 'The “30 days” quest has started: the first task is above.', many: 'Too many attempts. Please try later.' },
};
async function joinByContact(env, chat, m, phone) {
  const off = { reply_markup: { remove_keyboard: true } };
  if (!phone) { await say(env, chat, JOIN.ru.none, off); return; }
  if (!(await hit(env, 'join:' + chat, 6, 3600))) { await say(env, chat, JOIN.ru.many, off); return; }
  let user = await env.DB.prepare('SELECT * FROM users WHERE phone=?').bind(phone).first();
  const app = (await env.DB.prepare('SELECT name,lang FROM apps WHERE phone=? ORDER BY id DESC LIMIT 1').bind(phone).first())
    || (await env.DB.prepare("SELECT name,lang FROM orders WHERE phone=? AND status='paid' ORDER BY id DESC LIMIT 1").bind(phone).first());   // paid for the Academy without an application: the cabinet opens too
  const rows = user || app ? [] : await fetchSheetByPhone(env, phone);        // the number must be in an application (site or sheet)
  if (!user && !app && !rows.length) { await say(env, chat, JOIN.ru.none, off); return; }
  const role = roleFor(env, phone);
  if (user) await env.DB.prepare('UPDATE users SET tg_id=?, tg_chat=?, role=? WHERE id=?').bind(String(m.from.id), chat, role, user.id).run();
  else {
    const r0 = (rows[0] && rows[0].row) || {};
    const name = (app && app.name) || clip(r0['Имя и фамилия'] || r0['Имя'] || ((m.from.first_name || '') + ' ' + (m.from.last_name || '')), 120);
    await env.DB.prepare('INSERT INTO users(phone,role,name,tg_id,tg_chat,created_at) VALUES(?,?,?,?,?,?)').bind(phone, role, name, String(m.from.id), chat, NOW()).run();
  }
  user = await env.DB.prepare('SELECT * FROM users WHERE phone=?').bind(phone).first();
  try { await autoLink(env, user); } catch { /* the sheet may be unavailable: the next login links it */ }
  const lang = normLang((app && app.lang) || (rows[0] && String(rows[0].row['Язык'] || '').toLowerCase()));
  let started = false;
  try { started = !!(await questEnroll(env, user)); } catch { /* not a catalog model */ }
  await say(env, chat, JOIN[lang].ok + (started ? '\n' + JOIN[lang].quest : ''), off);
  await botMenu(env, chat, user);
}
async function tgWebhook(req, env) {
  const hdr = req.headers.get('x-telegram-bot-api-secret-token') || '';
  if (!env.TG_SECRET || !(same(hdr, await tgToken(env)) || same(hdr, String(env.TG_SECRET)))) return fail(403, 'forbidden');
  const u = await body(req, 20000);
  if (u.callback_query) { await botCallback(env, u.callback_query); return json({ ok: true }); }
  const m = u.message;
  if (!m || !m.chat || m.chat.type !== 'private') return json({ ok: true });
  const chat = String(m.chat.id);
  if (m.contact) {
    if (!m.from || m.contact.user_id !== m.from.id) { await say(env, chat, 'Отправьте свой номер кнопкой «Поделиться номером».'); return json({ ok: true }); }
    const phone = normPhone(m.contact.phone_number);
    const link = phone && await env.DB.prepare('SELECT * FROM links WHERE chat=? AND expires>? ORDER BY expires DESC').bind(chat, NOW()).first();
    if (!link) { await joinByContact(env, chat, m, phone); return json({ ok: true }); }
    if (link.phone !== phone) { await say(env, chat, 'Этот номер не совпадает с введённым на сайте. Вернитесь на zaya.uz и введите свой номер.', { reply_markup: { remove_keyboard: true } }); return json({ ok: true }); }
    const role = roleFor(env, phone);
    const ex = await env.DB.prepare('SELECT id FROM users WHERE phone=?').bind(phone).first();
    if (ex) await env.DB.prepare('UPDATE users SET tg_id=?, tg_chat=?, role=? WHERE id=?').bind(String(m.from.id), chat, role, ex.id).run();
    else {
      const first = clip((m.from.first_name || '') + ' ' + (m.from.last_name || ''), 120);
      const apps = await env.DB.prepare('SELECT name FROM apps WHERE phone=? ORDER BY id DESC LIMIT 1').bind(phone).first();
      await env.DB.prepare('INSERT INTO users(phone,role,name,tg_id,tg_chat,created_at) VALUES(?,?,?,?,?,?)').bind(phone, role, (apps && apps.name) || first, String(m.from.id), chat, NOW()).run();
    }
    await env.DB.prepare('DELETE FROM links WHERE token=?').bind(link.token).run();
    await sendCode(env, phone, chat);
    return json({ ok: true });
  }
  const text = String(m.text || '');
  if (SALES_ON && /^\/start\s+biz\b/.test(text) && env.ANTHROPIC_API_KEY) {
    await say(env, chat, SALES_GREETING.ru + '\n\n' + SALES_GREETING.uz + '\n\n' + SALES_GREETING.en);
    return json({ ok: true });
  }
  const start = text.match(/^\/start(?:\s+([a-f0-9]{24}))?/);
  if (start) {
    const token = start[1];
    const link = token && await env.DB.prepare('SELECT * FROM links WHERE token=? AND expires>?').bind(token, NOW()).first();
    if (link) {
      await env.DB.prepare('UPDATE links SET chat=? WHERE token=?').bind(chat, token).run();
      await say(env, chat, 'Чтобы войти в кабинет ZAYA, подтвердите номер телефона кнопкой ниже. Мы пришлём код сюда.', {
        reply_markup: { keyboard: [[{ text: '📱 Поделиться номером', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true },
      });
    } else if (await env.DB.prepare('SELECT id FROM users WHERE tg_chat=?').bind(chat).first()) {
      const ku = await env.DB.prepare('SELECT * FROM users WHERE tg_chat=?').bind(chat).first();
      await botMenu(env, chat, ku);
    } else {
      await say(env, chat, JOIN_HELLO, { reply_markup: { keyboard: [[{ text: '📱 Поделиться номером / Raqamni ulashish / Share number', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } });
    }
    return json({ ok: true });
  }
  if (/^\/(rules|progress)\b/.test(text)) {
    const u3 = await env.DB.prepare('SELECT * FROM users WHERE tg_chat=?').bind(chat).first();
    const q3 = u3 && await env.DB.prepare('SELECT * FROM quest WHERE user_id=?').bind(u3.id).first();
    if (q3) {
      const ql = normLang(q3.lang);
      if (/^\/rules\b/.test(text)) await say(env, chat, rulesText(ql));
      else await botProgress(env, u3, chat, ql);
    } else await say(env, chat, msgs('ru').noQuest);
    return json({ ok: true });
  }
  if (/^\/(stop|quest)\b/.test(text)) {
    const u2 = await env.DB.prepare('SELECT * FROM users WHERE tg_chat=?').bind(chat).first();
    if (u2) {
      const off = /^\/stop\b/.test(text);
      const r = await questToggle(env, u2, off ? 'off' : 'on');
      const ql = (await env.DB.prepare('SELECT lang FROM quest WHERE user_id=?').bind(u2.id).first() || {}).lang, mm = msgs(ql);
      await say(env, chat, (await r.json()).ok ? (off ? mm.stopped : mm.resumed) : mm.noQuest);
      return json({ ok: true });
    }
  }
  // людям из кабинета (модели, менеджеры) отвечает служебная подсказка, остальным — ИИ-менеджер по продажам
  const known = await env.DB.prepare('SELECT * FROM users WHERE tg_chat=?').bind(chat).first();
  if (known) { await botUserText(env, known, chat, text, m); return json({ ok: true }); }
  if (!SALES_ON || !env.ANTHROPIC_API_KEY) {
    await say(env, chat, 'Это бот ZAYA Models. Чтобы подключить кабинет, нажмите /start и «Поделиться номером». Стать моделью: анкета на zaya.uz. Вопросы: @zaya_booking.\n\nBu ZAYA Models boti. Kabinetni ulash uchun /start va «Raqamni ulashish»ni bosing. Model bo‘lish: zaya.uz dagi anketa. Savollar: @zaya_booking.');
    return json({ ok: true });
  }
  if (!text.trim()) { await say(env, chat, 'Напишите, пожалуйста, текстом: чем занимается ваш бизнес и что хотите улучшить.'); return json({ ok: true }); }
  if (!(await hit(env, 'sales:tg:' + chat, 40, 3600)) || !(await hit(env, 'sales:day', 3000, 86400))) { await say(env, chat, 'Слишком много сообщений. Напишите менеджеру: @zaya_booking.'); return json({ ok: true }); }
  tg(env, 'sendChatAction', { chat_id: chat, action: 'typing' });
  const who = { username: m.from && m.from.username, name: m.from ? ((m.from.first_name || '') + ' ' + (m.from.last_name || '')).trim() : '' };
  const lg = m.from && ['uz', 'en', 'ru'].includes(m.from.language_code) ? m.from.language_code : 'ru';
  try {
    const out = await salesTurn(env, 'tg:' + chat, text, { channel: 'tg', lang: lg, tgUser: who, onLead: lead => saveSalesLead(env, lead, 'Telegram-бот', who) });
    await say(env, chat, out.reply);
    if (out.leadSaved) await say(env, chat, bt(lg).shareToOpen, { reply_markup: { keyboard: [[{ text: bt(lg).share, request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } });
  } catch {
    await say(env, chat, 'Сейчас не получилось ответить. Напишите менеджеру: @zaya_booking.');
  }
  return json({ ok: true });
}


/* ---------- личный кабинет внутри бота: меню, задания, заявки, чат с менеджером ---------- */
async function botLang(env, user) {
  if (user.tg_lang) return normLang(user.tg_lang);
  const q = await env.DB.prepare('SELECT lang FROM quest WHERE user_id=?').bind(user.id).first();
  if (q && q.lang) return normLang(q.lang);
  const a = await env.DB.prepare('SELECT lang FROM apps WHERE phone=? ORDER BY id DESC LIMIT 1').bind(user.phone).first();
  return normLang(a && a.lang);
}
async function botMenu(env, chat, user, text) {
  if (isStaff(user)) { await say(env, chat, text || STAFF_HELP, { reply_markup: { remove_keyboard: true } }); return; }
  const lang = await botLang(env, user);
  const q = isStaff(user) ? null : await env.DB.prepare('SELECT status,s2_start,s2_off FROM quest WHERE user_id=?').bind(user.id).first();
  await say(env, chat, text || bt(lang).menu(firstNameOf(user.name)), { reply_markup: menuKeyboard(lang, { quest: !!q, paused: !!q && (q.s2_start ? !!q.s2_off : q.status === 'off') }) });
}
async function botSetDone(env, user, n, undo, stage = 1) {
  const q = await env.DB.prepare('SELECT * FROM quest WHERE user_id=?').bind(user.id).first();
  if (!q || (stage === 2 && !q.s2_start)) return { err: 'noquest' };
  const cur = Math.min(dayNumber(stage === 2 ? q.s2_start : q.start), TOTAL), T = LOGT(stage);
  if (!Number.isInteger(n) || n < 1 || n > cur) return { err: 'bad' };
  const had = !!(await env.DB.prepare(`SELECT 1 x FROM ${T} WHERE user_id=? AND day=?`).bind(user.id, n).first());
  if (undo) await env.DB.prepare(`DELETE FROM ${T} WHERE user_id=? AND day=?`).bind(user.id, n).run();
  else if (!had) await env.DB.prepare(`INSERT OR REPLACE INTO ${T}(user_id,day,done_at,note) VALUES(?,?,?,?)`).bind(user.id, n, NOW(), '').run();
  const done = await doneDays(env, user.id, stage);
  if (!undo && stage === 1) await questLevelUp(env, user, q, done);
  return { q, cur, n, had, stage, prog: progressOf(done, cur) };
}
const LOGT = stage => (stage === 2 ? 'quest2_log' : 'quest_log');
const progLine = (stage, prog, cur, lang) => (stage === 2 ? lv2(lang).prog(cur, prog.doneCount, prog.points, prog.streak) : progressText({}, prog, cur, lang));
async function botProgress(env, user, chat, lang) {
  const q = await env.DB.prepare('SELECT * FROM quest WHERE user_id=?').bind(user.id).first();
  if (!q) { await say(env, chat, bt(lang).noQuest); return; }
  const stage = q.s2_start ? 2 : 1, cur = Math.min(Math.max(dayNumber(stage === 2 ? q.s2_start : q.start), 1), TOTAL);
  await say(env, chat, (q.crown ? '👑 ' : '') + progLine(stage, progressOf(await doneDays(env, user.id, stage), cur), cur, lang));
}
async function botTask(env, user, chat, lang) {
  const B = bt(lang);
  const q = await env.DB.prepare('SELECT * FROM quest WHERE user_id=?').bind(user.id).first();
  const pf = q && await questSubject(env, user);
  if (!q || !pf) { await say(env, chat, B.noQuest); return; }
  if (q.s2_start) {
    const c2 = dayNumber(q.s2_start);
    if (c2 > TOTAL) { await botProgress(env, user, chat, lang); return; }
    const d2 = (await doneDays(env, user.id, 2)).includes(c2);
    await say(env, chat, taskText(taskFor(c2, pf, lang, 2), pf, { lang }), { reply_markup: doneButton(lang, c2, d2, 2) });
    return;
  }
  const cur = dayNumber(q.start);
  if (cur > TOTAL) {
    const dd = new Set(await doneDays(env, user.id)), miss = [];
    for (let d = 1; d <= TOTAL; d++) if (!dd.has(d)) miss.push(d);
    if ((q.stage || 1) >= 2 || dd.size >= PASS || !miss.length) { await say(env, chat, (q.crown ? '👑 ' : '') + lv2(lang).wait); await botProgress(env, user, chat, lang); return; }
    const d = miss[0];
    await say(env, chat, lv2(lang).head(d, PASS - dd.size) + '\n\n' + taskText(taskFor(d, pf, lang), pf, { lang }), { reply_markup: doneButton(lang, d, false) });
    return;
  }
  const done = (await doneDays(env, user.id)).includes(cur);
  await say(env, chat, taskText(taskFor(cur, pf, lang), pf, { lang, quote: quoteFor(cur, lang) }), { reply_markup: doneButton(lang, cur, done) });
}
async function botApps(env, user, chat, lang) {
  const B = bt(lang);
  const rows = (await env.DB.prepare('SELECT kind,status,code,created_at FROM apps WHERE phone=? ORDER BY id DESC LIMIT 8').bind(user.phone).all()).results || [];
  const ords = await myOrders(env, user.phone, 5);
  if (!rows.length && !ords.length) { await say(env, chat, B.noApps); return; }
  const ol = ords.map(o => `• ${productName(o.product, lang)}, ${sum(o.amount)} — ${ORDER_STATUS[o.status][L(lang)]} (№${o.id})`);
  await say(env, chat, B.appsTitle + '\n' + [...ol, ...rows.map(a => `• ${B.kind[a.kind] || a.kind}${a.code ? ' ' + a.code : ''} — ${STATUS_TEXT[a.status] ? STATUS_TEXT[a.status][L(lang)] : a.status} (${new Date(a.created_at * 1000).toISOString().slice(0, 10)})`)].join('\n'));
}
async function botUserText(env, user, chat, text, m) {
  if (isStaff(user)) return botStaff(env, user, chat, text, m);
  const lang = await botLang(env, user), B = bt(lang);
  let act = actionOf(text);
  if (!act) {
    const c = text.match(/^\/(menu|task|done|apps|progress|rules|lang)\b/);
    if (c) act = { menu: 'menu', task: 'task', done: 'done', apps: 'apps', progress: 'prog', rules: 'rules', lang: 'lang' }[c[1]];
  }
  if (act && act.startsWith('setlang:')) {
    const nl = act.slice(8);
    await env.DB.prepare('UPDATE users SET tg_lang=? WHERE id=?').bind(nl, user.id).run();
    await env.DB.prepare('UPDATE quest SET lang=? WHERE user_id=?').bind(nl, user.id).run();
    user.tg_lang = nl;
    await botMenu(env, chat, user, bt(nl).langSet);
    return;
  }
  switch (act) {
    case 'menu': return botMenu(env, chat, user);
    case 'task': return botTask(env, user, chat, lang);
    case 'prog': return botProgress(env, user, chat, lang);
    case 'rules': return say(env, chat, rulesText(lang));
    case 'apps': return botApps(env, user, chat, lang);
    case 'site': return say(env, chat, B.site);
    case 'lang': return say(env, chat, B.pickLang, { reply_markup: langKeyboard() });
    case 'chat': return say(env, chat, B.chatPrompt);
    case 'pause': case 'resume': {
      const r = await questToggle(env, user, act === 'pause' ? 'off' : 'on');
      if (!(await r.json()).ok) return say(env, chat, B.noQuest);
      return botMenu(env, chat, user, act === 'pause' ? B.paused : msgs(lang).resumed);
    }
    case 'done': {
      const q = await env.DB.prepare('SELECT * FROM quest WHERE user_id=?').bind(user.id).first();
      if (!q) return say(env, chat, B.noQuest);
      const stage = q.s2_start ? 2 : 1, cur = dayNumber(stage === 2 ? q.s2_start : q.start);
      if (cur > TOTAL) return stage === 2 ? botProgress(env, user, chat, lang) : botTask(env, user, chat, lang);   // after level 1: show the next missed task with its own button
      const r = await botSetDone(env, user, cur, false, stage);
      if (r.err) return say(env, chat, B.noQuest);
      if (r.had) return say(env, chat, B.alreadyDone(cur));
      return say(env, chat, B.doneOk(cur) + '\n\n' + progLine(stage, r.prog, r.cur, lang));
    }
  }
  // any other text goes to the managers (the same chat as in the website cabinet)
  const t = clip(text, 2000);
  if (!t || t.startsWith('/')) return botMenu(env, chat, user);
  if (!(await hit(env, 'botmsg:' + user.id, 30, 3600))) return say(env, chat, B.limit);
  await env.DB.prepare('INSERT INTO messages(thread,from_role,from_id,body,created_at) VALUES(?,?,?,?,?)').bind(user.id, 'user', user.id, t, NOW()).run();
  await notifyManagers(env, `💬 ${user.name || '+' + user.phone} (Telegram): ${t.slice(0, 1000)}` + `\n↩️ Ответьте на это сообщение, чтобы написать человеку. #u${user.id}`);
  await say(env, chat, B.sent);
}
async function botCallback(env, cq) {
  const chat = String(cq && cq.message && cq.message.chat && cq.message.chat.id || '');
  const ans = text => tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: text || undefined });
  const mt = String(cq && cq.data || '').match(/^([duev]):(\d{1,2})$/);
  const user = chat && cq.from ? await env.DB.prepare('SELECT * FROM users WHERE tg_chat=? AND tg_id=?').bind(chat, String(cq.from.id)).first() : null;
  if (user && !isStaff(user) && cq.data === 'c:l2') { await consentL2(env, user, chat, ans, cq); return; }
  if (!user || !mt || isStaff(user)) { await ans(); return; }
  if (!(await hit(env, 'botcb:' + user.id, 120, 3600))) { await ans(); return; }
  const lang = await botLang(env, user), B = bt(lang), undo = mt[1] === 'u' || mt[1] === 'v', n = +mt[2], stage = 'ev'.includes(mt[1]) ? 2 : 1;
  const r = await botSetDone(env, user, n, undo, stage);
  if (r.err) { await ans(B.noQuest); return; }
  await ans(undo ? '↩️' : B.doneOk(n));
  await tg(env, 'editMessageReplyMarkup', { chat_id: chat, message_id: cq.message.message_id, reply_markup: doneButton(lang, n, !undo, stage) });
  if (!undo && !r.had) await say(env, chat, B.doneOk(n) + '\n\n' + progLine(stage, r.prog, r.cur, lang));
  if (stage === 1 && !undo && !r.had && dayNumber(r.q.start) > TOTAL && (r.q.stage || 1) < 2) await botTask(env, user, chat, lang);   // catching up after the season: straight to the next missed task
}


/* ---------- владелец и менеджер в боте: вопросы помощнику, ответы людям ---------- */
/* a message from the team to a person: saved in the cabinet chat and delivered to their Telegram */
async function staffSend(env, staff, uid, text) {
  const body = clip(text, 2000);
  const target = Number.isInteger(uid) && uid > 0 ? await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(uid).first() : null;
  if (!target || !body) return { ok: false, error: 'person not found' };
  if (isStaff(target)) return { ok: false, error: 'this is a team member' };
  await env.DB.prepare('INSERT INTO messages(thread,from_role,from_id,body,created_at) VALUES(?,?,?,?,?)').bind(target.id, 'manager', staff.id, body, NOW()).run();
  await env.DB.prepare("UPDATE messages SET seen=1 WHERE thread=? AND from_role='user' AND seen=0").bind(target.id).run();
  if (!target.tg_chat) return { ok: true, name: target.name, delivered: 'cabinet only: the person has not connected the bot' };
  const r = await say(env, target.tg_chat, bt(await botLang(env, target)).managerMsg(body));
  return r && r.ok ? { ok: true, name: target.name, delivered: 'telegram' } : { ok: false, name: target.name, error: 'telegram did not accept the message (saved in the cabinet chat)' };
}
/* what the assistant may know: quest by model, applications, unread messages. No phone numbers. */
async function staffSnapshot(env) {
  const quest = questRowsOut(env, await questRowsRaw(env)).map(m => ({ id: m.id, name: m.name, codes: m.codes, lang: m.lang, day: m.day, done: m.doneCount, missedPast: Math.max(0, m.day - 1 - m.doneDays.filter(d => d < m.day).length), doneToday: m.doneDays.includes(m.day), points: m.points, level: m.level, streak: m.streak, daysSinceLastDone: m.daysSinceDone, paused: m.status !== 'on', wroteToManager: m.chatMsgs, botConnected: m.tgChat, questLevel: m.questLevel, zayaCrown: m.crown, leftToLevel2: m.leftToLevel2, level2: m.level2 && { consentConfirmed: !!m.level2.consent, day: m.level2.day, done: m.level2.doneCount, doneToday: m.level2.doneToday, points: m.level2.points, streak: m.level2.streak } }));
  const known = new Set(quest.flatMap(m => String(m.codes || '').split(',').map(c => c.trim().toUpperCase())));
  const apps = (await env.DB.prepare("SELECT a.id,a.kind,a.status,a.name,a.code,a.created_at,a.payload,(SELECT id FROM users u WHERE u.phone=a.phone) uid FROM apps a ORDER BY a.id DESC LIMIT 40").all()).results || [];
  const counts = (await env.DB.prepare('SELECT kind,status,COUNT(*) c FROM apps GROUP BY kind,status').all()).results || [];
  const unread = (await env.DB.prepare(`SELECT u.id,u.name,
      (SELECT body FROM messages m WHERE m.thread=u.id AND m.from_role='user' ORDER BY m.id DESC LIMIT 1) last,
      (SELECT created_at FROM messages m WHERE m.thread=u.id AND m.from_role='user' ORDER BY m.id DESC LIMIT 1) at,
      (SELECT COUNT(*) FROM messages m WHERE m.thread=u.id AND m.from_role='user' AND m.seen=0) n
    FROM users u WHERE EXISTS(SELECT 1 FROM messages m WHERE m.thread=u.id AND m.from_role='user' AND m.seen=0) LIMIT 30`).all()).results || [];
  const iso = ts => new Date(ts * 1000 + 5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  const pays = (await env.DB.prepare("SELECT o.id,o.product,o.amount,o.name,o.provider,o.status,o.paid_at,o.created_at,(SELECT id FROM users u WHERE u.phone=o.phone) uid FROM orders o WHERE o.status IN ('paid','cancelled') ORDER BY o.id DESC LIMIT 30").all()).results || [];
  return {
    academyPayments: pays.map(o => ({ order: o.id, userId: o.uid || null, name: o.name, product: productName(o.product, 'ru'), amountUzs: o.amount, service: o.provider, status: ORDER_STATUS[o.status][0], at: iso(o.paid_at || o.created_at) })),
    nowTashkent: iso(NOW()), questTotalDays: TOTAL,
    questModels: quest, rosterCodesWithoutBot: [...rosterOf(env)].filter(c => !known.has(c)),
    applicationCounts: counts.map(c => ({ kind: c.kind === 'apply' ? 'анкета модели' : 'бриф бизнеса', status: STATUS_TEXT[c.status] ? STATUS_TEXT[c.status][0] : c.status, count: c.c })),
    latestApplications: apps.map(a => { const p = safeJson(a.payload); return { userId: a.uid || null, kind: a.kind === 'apply' ? 'анкета модели' : 'бриф бизнеса', code: a.code || null, name: a.name, status: STATUS_TEXT[a.status] ? STATUS_TEXT[a.status][0] : a.status, created: iso(a.created_at), ...(a.kind === 'brief' ? { company: clip(p.company, 80), need: clip(p.dirs, 80), task: clip(p.task, 300), budget: clip(p.budget, 40) } : {}) }; }),
    unreadFromPeople: unread.map(u => ({ id: u.id, name: u.name, unread: u.n, lastMessage: clip(u.last, 300), at: u.at ? iso(u.at) : null })),
  };
}
async function botStaff(env, staff, chat, text, m) {
  const t = clip(text, 2000);
  // a reply to an incoming notification goes straight to that person
  const src = m && m.reply_to_message && String(m.reply_to_message.text || '').match(/#u(\d+)\s*$/);
  if (src) {
    if (!t) { await say(env, chat, 'Напишите ответ текстом.'); return; }
    const r = await staffSend(env, staff, +src[1], t);
    await say(env, chat, r.ok ? `✅ Отправлено: ${r.name || ''}${r.delivered === 'telegram' ? '' : ' (только в кабинет: бот у человека не подключён)'}` : `Не отправлено${r.name ? ' (' + r.name + ')' : ''}: ${r.error}`);
    return;
  }
  if (!t || /^\/(start|menu|help)\b/.test(t)) { await say(env, chat, STAFF_HELP, { reply_markup: { remove_keyboard: true } }); return; }
  if (!env.ANTHROPIC_API_KEY) { await say(env, chat, STAFF_HELP); return; }
  if (!(await hit(env, 'staff:' + staff.id, 120, 3600))) { await say(env, chat, 'Слишком много запросов. Попробуйте чуть позже.'); return; }
  tg(env, 'sendChatAction', { chat_id: chat, action: 'typing' });
  try {
    const out = await staffTurn(env, staff.id, t, await staffSnapshot(env), (uid, body) => staffSend(env, staff, uid, body));
    await say(env, chat, out.reply);
  } catch {
    await say(env, chat, 'Сейчас не получилось ответить. Попробуйте ещё раз или откройте панель: https://zaya.uz/#cabinet');
  }
}

/* ---------- ИИ-менеджер по продажам: чат на сайте и сохранение заявки ---------- */
async function salesWeb(req, env, ctx) {
  if (!SALES_ON || !env.ANTHROPIC_API_KEY) return fail(503, 'ai manager is not configured');
  const d = await body(req, 6000);
  const sid = String(d.sid || '');
  if (!/^[A-Za-z0-9]{16,40}$/.test(sid)) return fail(400, 'bad session');
  const text = clip(d.text, 1500);
  if (!text) return fail(400, 'empty');
  if (!(await hit(env, 'sales:ip:' + ip(req), 60, 3600)) || !(await hit(env, 'sales:web:' + sid, 40, 3600)) || !(await hit(env, 'sales:day', 3000, 86400))) return fail(429, 'too many requests');
  const lang = lang3(d.lang);
  try {
    const out = await salesTurn(env, 'web:' + sid, text, { channel: 'web', lang, onLead: lead => saveSalesLead(env, lead, 'чат на сайте', null) });
    return json({ ok: true, reply: out.reply, lead: out.leadSaved });
  } catch {
    return fail(502, 'ai unavailable');
  }
}
async function saveSalesLead(env, lead, source, tgUser) {
  const phone = normPhone(lead.phone);
  const name = clip(lead.name, 120);
  const task = clip(lead.task, 1400);
  if (!phone || name.length < 2 || task.length < 3) return { ok: false, error: 'name, valid phone and task are required' };
  const tgNick = clip(lead.telegram, 60) || (tgUser && tgUser.username ? '@' + tgUser.username : '');
  const d = {
    type: 'brief', consent: true, lang: 'ru', name, phone: '+' + phone,
    company: clip(lead.company, 120), position: clip(lead.position, 80), industry: clip(lead.industry, 120),
    city: clip(lead.city, 60), team: clip(lead.team, 20), dirs: Array.isArray(lead.dirs) ? lead.dirs.slice(0, 7).map(x => clip(x, 40)).join(', ') : clip(lead.dirs, 200),
    task: task + ` [Источник: ИИ-менеджер, ${source}]`, budget: clip(lead.budget, 40), timing: clip(lead.timing, 40),
    telegram: tgNick, email: clip(lead.email, 120), contact: clip(lead.contact, 20) || (tgUser ? 'Telegram' : ''),
  };
  const dup = await env.DB.prepare('SELECT id FROM apps WHERE phone=? AND kind=? AND created_at>?').bind(phone, 'brief', NOW() - 120).first();
  if (dup) return { ok: true, id: dup.id, duplicate: true };
  const r = await env.DB.prepare('INSERT INTO apps(phone,kind,status,name,lang,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .bind(phone, 'brief', 'new', name, 'ru', JSON.stringify(cleanPayload(d)), NOW(), NOW()).run();
  const target = env.FORM_URL || DEFAULT_FORM_URL;
  if (target) { try { await fetch(target, { method: 'POST', headers: { 'content-type': 'text/plain;charset=utf-8' }, body: JSON.stringify(d), redirect: 'follow' }); } catch { /* таблица недоступна: заявка уже в базе */ } }
  await notifyManagers(env, `🤖 Заявка от ИИ-менеджера (${source})\n${name}, +${phone}${tgNick ? ', ' + tgNick : ''}\n${d.company ? d.company + '. ' : ''}${d.industry ? d.industry + '. ' : ''}${d.team ? 'Команда: ' + d.team + '. ' : ''}\nЗадача: ${task}${d.dirs ? '\nНаправления: ' + d.dirs : ''}${d.budget ? '\nБюджет: ' + d.budget : ''}${d.timing ? '\nСроки: ' + d.timing : ''}`);
  return { ok: true, id: r.meta.last_row_id };
}

/* ---------- application code: pull the person's record from the Google Sheet ---------- */
const SHEET_MAP = {
  apply: { 'Имя и фамилия': 'name', 'Дата рождения': 'birth', 'Возраст': 'age', 'Пол': 'gender', 'Телефон': 'phone', 'Instagram': 'instagram', 'Telegram': 'telegram', 'Город': 'city', 'Родитель': 'parent', 'Рост': 'height', 'Вес': 'weight', 'Параметры (Г-Т-Б)': 'params', 'Обувь': 'shoe', 'Волосы': 'hair', 'Глаза': 'eyes', 'Опыт': 'exp', 'Направления': 'dirs', 'Контракт с агентством': 'contract', 'Портфолио': 'portfolio', 'О себе': 'about' },
  brief: { 'Имя': 'name', 'Компания': 'company', 'Должность': 'position', 'Телефон': 'phone', 'Telegram': 'telegram', 'E-mail': 'email', 'Город': 'city', 'Сфера бизнеса': 'industry', 'Команда': 'team', 'Что нужно': 'dirs', 'Задача': 'task', 'Бюджет': 'budget', 'Сроки': 'timing', 'Как связаться': 'contact' },
};
function sheetStatus(kind, raw) {
  const s = String(raw || '').toLowerCase();
  if (kind === 'apply') {
    if (!s) return 'new';
    if (/нет/.test(s)) return 'declined';
    if (/контракт/.test(s)) return 'contract';
    if (/запас|резерв/.test(s)) return 'reserve';
    if (/вопрос|детск/.test(s)) return 'review';
    return 'new';
  }
  if (!s || /нов/.test(s)) return 'new';
  if (/готов|заверш|закрыт|выполн/.test(s)) return 'done';
  if (/работ/.test(s)) return 'work';
  if (/отказ|нет/.test(s)) return 'declined';
  return 'review';
}
const last9 = v => String(v || '').replace(/\D/g, '').slice(-9);
/* every phone number written in a text (several numbers may be separated by / , ; spaces) */
function numbersIn(text) {
  const out = new Set();
  for (const part of String(text || '').split(/[\/,;]|\sи\s|\s{2,}/)) { const d = part.replace(/\D/g, ''); if (d.length >= 9) out.add(d.slice(-9)); }
  const all = String(text || '').replace(/[^\d]/g, ' ').match(/\d{9,12}/g) || [];
  all.forEach(d => out.add(d.slice(-9)));
  return out;
}
async function fetchSheet(env, code) {
  if (!env.SHEET_KEY) return { ok: false, error: 'sheet is not configured' };
  const u = new URL(env.FORM_URL || DEFAULT_FORM_URL);
  u.searchParams.set('action', 'lookup'); u.searchParams.set('code', code); u.searchParams.set('key', env.SHEET_KEY);
  try {
    const r = await fetch(u.toString(), { redirect: 'follow', signal: AbortSignal.timeout(9000) });
    return await r.json();
  } catch { return { ok: false, error: 'sheet unavailable' }; }
}
/* every sheet row (models and business) where this phone is the applicant's or the parent's number */
async function fetchSheetByPhone(env, phone) {
  if (!env.SHEET_KEY) return [];
  const u = new URL(env.FORM_URL || DEFAULT_FORM_URL);
  u.searchParams.set('action', 'byphone'); u.searchParams.set('phone', last9(phone)); u.searchParams.set('key', env.SHEET_KEY);
  try {
    const r = await fetch(u.toString(), { redirect: 'follow', signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    return j && j.ok && Array.isArray(j.items) ? j.items.slice(0, 20) : [];
  } catch { return []; }
}
/* the person logged in with a Telegram-verified number: attach all the sheet applications written with that number */
async function autoLink(env, user) {
  let n = 0;
  for (const it of await fetchSheetByPhone(env, user.phone)) {
    const row = it && it.row || {}, code = String(row['Заявка №'] || '').trim().toUpperCase();
    if (!CODE_RE.test(code)) continue;
    const allowed = new Set([...numbersIn(row['Телефон']), ...numbersIn(row['Родитель'])]);
    if (!allowed.has(last9(user.phone))) continue;
    const taken = await env.DB.prepare('SELECT phone FROM apps WHERE code=?').bind(code).first();
    if (taken && taken.phone !== user.phone) continue;
    await saveLinked(env, user.phone, code, code.charAt(0) === 'B' ? 'brief' : 'apply', row);
    n++;
  }
  return n;
}
function rowToApp(kind, row) {
  const payload = {};
  for (const [h, k] of Object.entries(SHEET_MAP[kind])) { const v = clip(row[h], 2000); if (v) payload[k] = v; }
  const raw = clip(kind === 'apply' ? row['Отбор'] : row['Статус'], 100);
  if (raw) payload.sheet_status = raw;
  return { payload, raw, status: sheetStatus(kind, raw), name: clip(payload.name, 120), lang: lang3(String(row['Язык'] || '').trim().toLowerCase()) };
}
/* create or refresh the cabinet record of a sheet row; the sheet is the source of truth for linked applications */
async function saveLinked(env, phone, code, kind, row) {
  const m = rowToApp(kind, row);
  const ex = await env.DB.prepare('SELECT id,status,payload FROM apps WHERE code=?').bind(code).first();
  if (ex) {
    const before = safeJson(ex.payload).sheet_status || '';
    // keep a status set in the cabinet unless the sheet's own status changed since the last sync
    const status = (m.raw || '') !== before ? m.status : ex.status;
    await env.DB.prepare('UPDATE apps SET status=?, name=?, payload=?, updated_at=?, synced_at=? WHERE id=?').bind(status, m.name, JSON.stringify(m.payload), NOW(), NOW(), ex.id).run();
  } else {
    // the same application was already saved from the site form (no code yet): give it the code instead of making a duplicate
    const own = await env.DB.prepare('SELECT id FROM apps WHERE phone=? AND kind=? AND code IS NULL ORDER BY id DESC LIMIT 1').bind(phone, kind).first();
    if (own) {
      await env.DB.prepare('UPDATE apps SET code=?, status=?, name=?, lang=?, payload=?, updated_at=?, synced_at=? WHERE id=?').bind(code, m.status, m.name, m.lang, JSON.stringify(m.payload), NOW(), NOW(), own.id).run();
    } else
    await env.DB.prepare('INSERT INTO apps(phone,kind,status,name,lang,payload,created_at,updated_at,code,synced_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .bind(phone, kind, m.status, m.name, m.lang, JSON.stringify(m.payload), NOW(), NOW(), code, NOW()).run();
  }
  // fill the (still empty) profile fields from the sheet
  const u = await env.DB.prepare('SELECT id,name,profile FROM users WHERE phone=?').bind(phone).first();
  if (u) {
    const prof = safeJson(u.profile), p = m.payload, put = (k, v) => { if (v && !prof[k]) prof[k] = clip(v, k === 'about' ? 1500 : 200); };
    put('city', p.city); put('instagram', p.instagram); put('telegram', p.telegram); put('height', p.height); put('weight', p.weight);
    put('shoes', p.shoe); put('hair', p.hair); put('eyes', p.eyes); put('company', p.company); put('position', p.position); put('email', p.email); put('about', p.about);
    if (p.params) { const g = String(p.params).split(/[-–\/ ]+/).filter(Boolean); put('bust', g[0]); put('waist', g[1]); put('hips', g[2]); }
    // the real name from the application wins over the Telegram name, unless the person has typed their own name in the profile
    let name = u.name;
    // only the person's first linked application names them, and later fixes of the name in the sheet follow automatically
    const first = await env.DB.prepare('SELECT code FROM apps WHERE phone=? AND code IS NOT NULL ORDER BY id LIMIT 1').bind(phone).first();
    if (!prof.name_set && m.name && (!prof.name_app || (first && first.code === code))) { name = m.name; prof.name_app = '1'; }
    await env.DB.prepare('UPDATE users SET name=?, profile=? WHERE id=?').bind(name || m.name, JSON.stringify(prof), u.id).run();
  }
}
const CODE_RE = /^[ZB]-[A-Z0-9]{4,8}$/;
async function linkCode(req, env, user) {
  const d = await body(req, 1000);
  const code = String(d.code || '').trim().toUpperCase().replace(/[\u2010-\u2015\u2212\s]+/g, '-');
  if (!CODE_RE.test(code)) return fail(400, 'bad code');
  if (!(await hit(env, 'lk:' + user.id, 10, 3600)) || !(await hit(env, 'lk:ip:' + ip(req), 40, 3600))) return fail(429, 'too many requests');
  const taken = await env.DB.prepare('SELECT phone FROM apps WHERE code=?').bind(code).first();
  if (taken && taken.phone !== user.phone) return fail(409, 'already linked');
  const r = await fetchSheet(env, code);
  if (!r || !r.ok) return fail(r && r.error === 'not found' ? 404 : r && r.error === 'sheet is not configured' ? 503 : r && r.error === 'sheet unavailable' ? 502 : 404, (r && r.error) || 'not found');
  const kind = r.kind === 'brief' ? 'brief' : 'apply';
  // the number from the application must be the number that logged in (or the parent's number written in the application)
  const row = r.row || {};
  const mine = last9(user.phone);
  const allowed = new Set([...numbersIn(row['Телефон']), ...numbersIn(row['Родитель'])]);
  if (!allowed.has(mine)) return fail(403, 'phone mismatch');
  await saveLinked(env, user.phone, code, kind, row);
  return json({ ok: true });
}
async function syncMine(env, user) {
  if (!(await hit(env, 'sy:' + user.id, 30, 3600))) return fail(429, 'too many requests');
  // pick up applications that appeared in the sheet after login (at most once in 10 minutes)
  if (await hit(env, 'ph:' + user.id, 1, 600)) { try { await autoLink(env, user); } catch {} }
  // remove a leftover duplicate: the same application saved from the form (no code) next to its linked copy
  await env.DB.prepare('DELETE FROM apps WHERE phone=? AND code IS NULL AND EXISTS (SELECT 1 FROM apps b WHERE b.phone=apps.phone AND b.kind=apps.kind AND b.code IS NOT NULL AND b.name=apps.name)').bind(user.phone).run();
  const rows = await env.DB.prepare('SELECT code,kind FROM apps WHERE phone=? AND code IS NOT NULL AND (synced_at IS NULL OR synced_at<?) LIMIT 5').bind(user.phone, NOW() - 120).all();
  let n = 0;
  for (const a of rows.results || []) {
    const r = await fetchSheet(env, a.code);
    if (r && r.ok) { await saveLinked(env, user.phone, a.code, r.kind === 'brief' ? 'brief' : 'apply', r.row || {}); n++; }
  }
  return json({ ok: true, synced: n });
}
/* manager links a code to a person by hand (phone may differ) */
async function adminLink(req, env) {
  const d = await body(req, 1000);
  const code = String(d.code || '').trim().toUpperCase().replace(/[\u2010-\u2015\u2212\s]+/g, '-');
  if (!CODE_RE.test(code) || !+d.user) return fail(400, 'bad request');
  const target = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(+d.user).first();
  if (!target) return fail(404, 'not found');
  const r = await fetchSheet(env, code);
  if (!r || !r.ok) return fail(r && r.error === 'sheet is not configured' ? 503 : 404, (r && r.error) || 'not found');
  const taken = await env.DB.prepare('SELECT id FROM apps WHERE code=?').bind(code).first();
  if (taken) await env.DB.prepare('UPDATE apps SET phone=? WHERE id=?').bind(target.phone, taken.id).run();
  await saveLinked(env, target.phone, code, r.kind === 'brief' ? 'brief' : 'apply', r.row || {});
  return json({ ok: true });
}

/* ---------- 30-day quest for models ---------- */
async function questSubject(env, user) {
  const a = await env.DB.prepare("SELECT payload,status FROM apps WHERE phone=? AND kind='apply' ORDER BY id DESC LIMIT 1").bind(user.phone).first();
  if (!a) return null;
  const payload = safeJson(a.payload); payload.sheet_status = payload.sheet_status || '';
  return profileOf({ name: user.name, profile: safeJson(user.profile) }, payload);
}
/* the quest is only for the models of the catalog (an application code from the roster) */
async function questEligible(env, user) {
  const codes = ((await env.DB.prepare("SELECT code FROM apps WHERE phone=? AND kind='apply' AND code IS NOT NULL").bind(user.phone).all()).results || []).map(r => String(r.code).toUpperCase());
  const roster = rosterOf(env);
  return codes.some(c => roster.has(c));
}
const inRoster = (env, codes) => { const r = rosterOf(env); return String(codes || '').split(',').some(c => r.has(c.trim().toUpperCase())); };
const doneDays = async (env, uid, stage = 1) => ((await env.DB.prepare(`SELECT day FROM ${LOGT(stage)} WHERE user_id=?`).bind(uid).all()).results || []).map(r => r.day);
/* sends a quest message and keeps a copy: the owner dashboard shows exactly what each model received */
async function questSay(env, uid, chat, day, kind, text, extra = {}) {
  const res = await say(env, chat, text, extra);
  try { await env.DB.prepare('INSERT INTO quest_msgs(user_id,day,kind,body,sent_at,ok) VALUES(?,?,?,?,?,?)').bind(uid, day, kind, text, NOW(), res && res.ok ? 1 : 0).run(); } catch { /* the log must never block the delivery */ }
  return res;
}
async function questEnroll(env, user) {
  if (isStaff(user) || !(await questEligible(env, user))) return null;
  let q = await env.DB.prepare('SELECT * FROM quest WHERE user_id=?').bind(user.id).first();
  if (q) return q;
  const pf = await questSubject(env, user);
  if (!pf) return null;
  const lang = normLang((await env.DB.prepare("SELECT lang FROM apps WHERE phone=? AND kind='apply' ORDER BY id DESC LIMIT 1").bind(user.phone).first() || {}).lang);
  await env.DB.prepare('INSERT OR IGNORE INTO quest(user_id,start,status,last_sent,created_at,lang) VALUES(?,?,?,?,?,?)').bind(user.id, todayYmd(), 'on', 1, NOW(), lang).run();
  q = await env.DB.prepare('SELECT * FROM quest WHERE user_id=?').bind(user.id).first();
  if (user.tg_chat) await questSay(env, user.id, user.tg_chat, 1, 'enroll', msgs(lang).enroll + '\n' + msgs(lang).principle + '\n\n' + taskText(taskFor(1, pf, lang), pf, { lang, quote: quoteFor(1, lang) }), { reply_markup: doneButton(lang, 1, false) });
  return q;
}
async function questMe(env, user, wantLang) {
  if (isStaff(user)) return json({ ok: true, enabled: false });
  const q = await questEnroll(env, user);
  if (!q || !(await questEligible(env, user))) return json({ ok: true, enabled: false });
  if (wantLang && ['ru', 'uz', 'en'].includes(wantLang) && wantLang !== q.lang) {   // the cabinet language also becomes the language of the Telegram tasks
    await env.DB.prepare('UPDATE quest SET lang=? WHERE user_id=?').bind(wantLang, user.id).run(); q.lang = wantLang;
  }
  const lang = normLang(q.lang);
  const pf = await questSubject(env, user);
  const track = q.s2_start ? 2 : 1;   // level 2 replaces level 1 in the cabinet once it has started
  const day = dayNumber(track === 2 ? q.s2_start : q.start), cur = Math.min(Math.max(day, 1), TOTAL);
  const log = (await env.DB.prepare(`SELECT day,done_at,note FROM ${LOGT(track)} WHERE user_id=?`).bind(user.id).all()).results || [];
  const byDay = Object.fromEntries(log.map(l => [l.day, l]));
  const tasks = [];
  for (let d = 1; d <= cur; d++) tasks.push({ ...taskFor(d, pf, lang, track), done: !!byDay[d], doneAt: byDay[d] ? byDay[d].done_at : null, note: byDay[d] ? byDay[d].note || '' : '' });
  const prog = progressOf(log.map(l => l.day), cur);
  return json({ ok: true, enabled: true, lang, rules: rulesOf(lang), status: track === 2 ? (q.s2_off ? 'off' : 'on') : q.status, day: cur, total: TOTAL, finished: day > TOTAL, tasks, progress: prog, levels: LEVELS.map(l => l[1]), stage: q.stage || 1, crown: !!q.crown, pass: PASS, track });
}
async function questDone(req, env, user) {
  const d = await body(req, 2000);
  const q = await env.DB.prepare('SELECT * FROM quest WHERE user_id=?').bind(user.id).first();
  if (!q) return fail(404, 'no quest');
  const track = d.track === 2 && q.s2_start ? 2 : 1, T = LOGT(track);
  const cur = Math.min(dayNumber(track === 2 ? q.s2_start : q.start), TOTAL), n = +d.day;
  if (!Number.isInteger(n) || n < 1 || n > cur) return fail(400, 'bad day');
  if (d.undo) await env.DB.prepare(`DELETE FROM ${T} WHERE user_id=? AND day=?`).bind(user.id, n).run();
  else {
    await env.DB.prepare(`INSERT OR REPLACE INTO ${T}(user_id,day,done_at,note) VALUES(?,?,?,?)`).bind(user.id, n, NOW(), clip(d.note, 500)).run();
    if (track === 1) await questLevelUp(env, user, q, await doneDays(env, user.id));
  }
  return questMe(env, user);
}
async function questToggle(env, user, status) {
  const q = await env.DB.prepare('SELECT * FROM quest WHERE user_id=?').bind(user.id).first();
  if (!q) return fail(404, 'no quest');
  if (q.s2_start) {   // level 2 has its own pause; level 1 stays finished
    await env.DB.prepare('UPDATE quest SET s2_off=? WHERE user_id=?').bind(status === 'off' ? 1 : 0, user.id).run();
    return json({ ok: true, status });
  }
  if (q.status === 'done') return json({ ok: true, status: 'done' });   // the season is over: nothing to pause (a "resume" would only bring back the idle warnings)
  await env.DB.prepare('UPDATE quest SET status=? WHERE user_id=?').bind(status, user.id).run();
  return json({ ok: true, status });
}
/* read-only report by model (QUEST_KEY): who does the quest tasks and how */
async function questReport(req, env) {
  if (!env.QUEST_KEY || !same(req.headers.get('x-quest-key') || '', env.QUEST_KEY)) return fail(403, 'forbidden');
  const rows = await questRowsRaw(env);
  return json({ ok: true, today: todayYmd(), total: TOTAL, models: questRowsOut(env, rows) });
}
const questRowsRaw = async env => (await env.DB.prepare(`SELECT u.id,u.name,u.tg_chat,u.last_seen,q.start,q.status,q.lang,q.created_at qcreated,q.stage,q.crown,q.s2_start,
      (SELECT group_concat(day) FROM quest2_log l WHERE l.user_id=u.id) done2,
      (SELECT at FROM consents c WHERE c.user_id=u.id AND c.kind='l2') consent2,
      (SELECT group_concat(code) FROM apps a WHERE a.phone=u.phone AND a.kind='apply') codes,
      (SELECT group_concat(day) FROM quest_log l WHERE l.user_id=u.id) done,
      (SELECT MAX(done_at) FROM quest_log l WHERE l.user_id=u.id) last_done,
      (SELECT COUNT(*) FROM messages m WHERE m.thread=u.id AND m.from_role='user') chat_msgs
    FROM users u JOIN quest q ON q.user_id=u.id WHERE u.role='user'`).all()).results || [];
function questRowsOut(env, rows) {
  const people = rows.filter(r => inRoster(env, r.codes));
  return people.map(r => {
    const day = Math.min(Math.max(dayNumber(r.start), 1), TOTAL), done = String(r.done || '').split(',').filter(Boolean).map(Number).sort((x, y) => x - y);
    const st = progressOf(done, day);
    return { id: r.id, lang: r.lang || 'ru', name: r.name || '#' + r.id, codes: r.codes, startedDay: r.start, day, status: r.status, doneDays: done, doneCount: st.doneCount, missed: day - done.filter(d => d <= day).length, points: st.points, level: st.level, streak: st.streak,
      lastDone: r.last_done ? new Date(r.last_done * 1000).toISOString() : null, daysSinceDone: r.last_done ? Math.floor((NOW() - r.last_done) / 86400) : null, lastSeen: r.last_seen ? new Date(r.last_seen * 1000).toISOString() : null, chatMsgs: r.chat_msgs, tgChat: !!r.tg_chat, questLevel: r.stage || 1, crown: !!r.crown, leftToLevel2: (r.stage || 1) >= 2 ? 0 : Math.max(0, PASS - done.length),
      level2: r.s2_start ? (d2 => { const day2 = Math.min(Math.max(dayNumber(r.s2_start), 1), TOTAL), p2 = progressOf(d2, day2); return { started: r.s2_start, consent: r.consent2 ? new Date(r.consent2 * 1000).toISOString() : null, day: day2, doneDays: d2, doneCount: p2.doneCount, points: p2.points, streak: p2.streak, doneToday: d2.includes(day2) }; })(String(r.done2 || '').split(',').filter(Boolean).map(Number).sort((x, y) => x - y)) : null };
  }).sort((x, y) => y.points - x.points);
}
/* sends today's task to everybody who has not got it yet; called every morning by the GitHub Action (and by a manager button) */
/* catalog models who have an account and a bot chat but never got a quest row (they logged in before the quest existed): start it for them */
async function questAutoEnroll(env, limit) {
  const rows = (await env.DB.prepare(`SELECT u.*,
      (SELECT group_concat(code) FROM apps a WHERE a.phone=u.phone AND a.kind='apply') codes
    FROM users u WHERE u.role='user' AND u.tg_chat IS NOT NULL AND NOT EXISTS (SELECT 1 FROM quest q WHERE q.user_id=u.id)`).all()).results || [];
  const todo = rows.filter(r => inRoster(env, r.codes));
  let n = 0;
  for (const u of todo.slice(0, limit)) { if (await questEnroll(env, u)) n++; }
  return { sent: n, remaining: Math.max(0, todo.length - limit) };
}
async function questTick(env, limit = 20) {
  const en = await questAutoEnroll(env, 8);
  const rows = (await env.DB.prepare(`SELECT q.user_id,q.start,q.last_sent,q.lang,u.name,u.profile,u.tg_chat,
      (SELECT payload FROM apps a WHERE a.phone=u.phone AND a.kind='apply' ORDER BY a.id DESC LIMIT 1) payload,
      (SELECT group_concat(code) FROM apps a WHERE a.phone=u.phone AND a.kind='apply') codes,
      (SELECT group_concat(day) FROM quest_log l WHERE l.user_id=q.user_id) done
    FROM quest q JOIN users u ON u.id=q.user_id WHERE q.status='on' AND q.last_sent<=?`).bind(TOTAL).all()).results || [];
  const due = rows.filter(r => inRoster(env, r.codes) && r.tg_chat && dayNumber(r.start) > r.last_sent && dayNumber(r.start) >= 2);
  const an = await questAnnounce(env, limit);
  let sent = 0;
  for (const r of due.slice(0, Math.max(0, limit - an.sent))) {
    const day = Math.min(dayNumber(r.start), TOTAL + 1);
    const claim = await env.DB.prepare('UPDATE quest SET last_sent=? WHERE user_id=? AND last_sent<?').bind(day, r.user_id, day).run();
    if (!claim.meta || claim.meta.changes !== 1) continue;
    const payload = safeJson(r.payload), pf = profileOf({ name: r.name, profile: safeJson(r.profile) }, payload);
    const done = String(r.done || '').split(',').filter(Boolean).map(Number);
    if (day > TOTAL) {
      const pr = progressOf(done, TOTAL);
      await questSay(env, r.user_id, r.tg_chat, day, 'final', finalText(pf, pr, normLang(r.lang)));
      await env.DB.prepare("UPDATE quest SET status='done' WHERE user_id=?").bind(r.user_id).run();
    } else {
      const missed = day - 1 - done.filter(x => x < day).length;
      const lg = normLang(r.lang);
      await questSay(env, r.user_id, r.tg_chat, day, 'task', taskText(taskFor(day, pf, lg), pf, { morning: true, missed, lang: lg, quote: quoteFor(day, lg) }), { reply_markup: doneButton(lg, day, false) });
    }
    sent++;
  }
  const l2 = await l2Tick(env, Math.max(0, limit - sent - an.sent));
  sent += l2.sent;
  let remaining = Math.max(0, due.length - (sent - l2.sent)) + an.remaining + en.remaining + l2.remaining;
  if (!remaining) { const w = await questWarn(env, Math.max(0, limit - sent - an.sent)); sent += w.sent; remaining = w.remaining; }
  return { sent: sent + an.sent + en.sent, remaining };
}
/* one-off announcements for every catalog model who has the bot chat: once per person, from the announcement date on */
async function questAnnounce(env, limit) {
  const live = ANNOUNCEMENTS.filter(a => todayYmd() >= (env.ANNOUNCE_FROM || a.date));   // ANNOUNCE_FROM: optional override of the date (YYYY-MM-DD)
  if (!live.length) return { sent: 0, remaining: 0 };
  const users = (await env.DB.prepare(`SELECT u.id,u.name,u.tg_chat,
      (SELECT group_concat(code) FROM apps a WHERE a.phone=u.phone AND a.kind='apply') codes,
      (SELECT lang FROM quest q WHERE q.user_id=u.id) qlang,
      (SELECT lang FROM apps a WHERE a.phone=u.phone AND a.kind='apply' ORDER BY a.id DESC LIMIT 1) alang,
      (SELECT group_concat(kind) FROM quest_msgs m WHERE m.user_id=u.id AND m.kind LIKE 'announce:%') got
    FROM users u WHERE u.tg_chat IS NOT NULL AND u.role='user'`).all()).results || [];
  let sent = 0, left = 0;
  for (const u of users) {
    if (!inRoster(env, u.codes)) continue;
    for (const a of live) {
      if (String(u.got || '').split(',').includes('announce:' + a.id)) continue;
      if (sent >= limit) { left++; continue; }
      const al = normLang(u.qlang || u.alang);
      await questSay(env, u.id, u.tg_chat, 0, 'announce:' + a.id, announceText(a.id, firstNameOf(u.name), al), a.menu ? { reply_markup: menuKeyboard(al, { quest: true }) } : {});
      sent++;
    }
  }
  return { sent, remaining: left };
}
/* inactivity warnings to the model (after 3, 7 and 14 days) and an alert to the managers; the team decides about cooperation, nothing is automatic */
async function questWarn(env, limit) {
  const rows = (await env.DB.prepare(`SELECT q.user_id,q.lang,q.created_at,u.name,u.phone,u.tg_chat,
      (SELECT group_concat(code) FROM apps a WHERE a.phone=u.phone AND a.kind='apply') codes,
      (SELECT MAX(done_at) FROM quest_log l WHERE l.user_id=q.user_id) last_done
    FROM quest q JOIN users u ON u.id=q.user_id WHERE q.status='on' AND u.tg_chat IS NOT NULL`).all()).results || [];
  const cand = [];
  for (const r of rows) {
    if (!inRoster(env, r.codes)) continue;
    const base = r.last_done || r.created_at, idle = Math.floor((NOW() - base) / 86400);
    const days = [...WARN_DAYS].reverse().find(d => idle >= d);
    if (days) cand.push({ ...r, base, idle, days });
  }
  let sent = 0, left = 0;
  for (const r of cand) {
    const done = await env.DB.prepare("SELECT 1 x FROM quest_msgs WHERE user_id=? AND kind=? AND sent_at>?").bind(r.user_id, 'warn' + r.days, r.base).first();
    if (done) continue;
    if (sent >= limit) { left++; continue; }
    await questSay(env, r.user_id, r.tg_chat, 0, 'warn' + r.days, warnText(r.days, firstNameOf(r.name), normLang(r.lang)));
    if (r.days >= 7) await notifyManagers(env, staffRiskText(r.name, r.phone, r.idle, r.days));
    sent++;
  }
  return { sent, remaining: left };
}
/* level 2: opens at PASS (26 of 30) done tasks once the 30 days are over; announced once to the model and to the team */
async function questLevelUp(env, user, q, done) {
  const n = new Set(done.filter(d => d >= 1 && d <= TOTAL)).size;
  if (!q || (q.stage || 1) >= 2 || n < PASS || dayNumber(q.start) <= TOTAL) return false;
  const up = await env.DB.prepare('UPDATE quest SET stage=2 WHERE user_id=? AND stage<2').bind(user.id).run();
  if (!up.meta || up.meta.changes !== 1) return false;
  q.stage = 2;
  if (user.tg_chat) await questSay(env, user.id, user.tg_chat, 0, 'level2', lv2(q.lang).up(firstNameOf(user.name), n));
  await notifyManagers(env, `🎉 ${user.name || '#' + user.id} выполнил(а) ${n} из ${TOTAL} заданий и перешёл(ла) на 2-й уровень квеста.`);
  await l2Start(env, user, q);
  return true;
}
/* level 2 starts for one person: day 1 today (intro + the first task); the morning run sends the next days */
async function l2Start(env, user, q) {
  if (!q || (q.stage || 1) < 2 || q.s2_start) return false;
  const up = await env.DB.prepare('UPDATE quest SET s2_start=?, s2_sent=1 WHERE user_id=? AND s2_start IS NULL').bind(todayYmd(), user.id).run();
  if (!up.meta || up.meta.changes !== 1) return false;
  q.s2_start = todayYmd(); q.s2_sent = 1;
  const pf = await questSubject(env, user), lang = normLang(q.lang);
  if (pf && user.tg_chat) await consentAsk(env, user, lang);
  if (pf && user.tg_chat) await questSay(env, user.id, user.tg_chat, 1, 'l2start', lv2(lang).start(pf.name) + '\n\n' + taskText(taskFor(1, pf, lang, 2), pf, { lang }), { reply_markup: doneButton(lang, 1, false, 2) });
  return true;
}
/* level 2 consent: the rules with a button; the answer is kept in consents and reported to the team */
const consentButton = lang => ({ inline_keyboard: [[{ text: lv2(lang).btn, callback_data: 'c:l2' }]] });
async function consentAsk(env, user, lang) {
  if (!user.tg_chat) return null;
  return questSay(env, user.id, user.tg_chat, 0, 'consent:l2', lv2(lang).ask(firstNameOf(user.name)), { reply_markup: consentButton(lang) });
}
async function consentL2(env, user, chat, ans, cq) {
  const q = await env.DB.prepare('SELECT lang,s2_start FROM quest WHERE user_id=?').bind(user.id).first();
  const lang = normLang(q && q.lang);
  if (!q || !q.s2_start) { await ans(); return; }
  const r = await env.DB.prepare('INSERT OR IGNORE INTO consents(user_id,kind,at) VALUES(?,?,?)').bind(user.id, 'l2', NOW()).run();
  const fresh = r.meta && r.meta.changes === 1;
  await ans(fresh ? '✓' : lv2(lang).already);
  if (cq && cq.message) await tg(env, 'editMessageReplyMarkup', { chat_id: chat, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
  if (!fresh) return;
  await say(env, chat, lv2(lang).okMsg);
  await notifyManagers(env, `✅ ${user.name || '#' + user.id} ознакомился(лась) с правилами 2-го уровня квеста и подтвердил(а) согласие.`);
}
/* sends the consent request to everybody on level 2 who has not confirmed and has not been asked yet (?dry=1 lists them; ?again=1 asks again those who did not answer) */
async function consentSend(env, dry, again) {
  const rows = (await env.DB.prepare(`SELECT u.*,q.lang qlang,
      (SELECT group_concat(code) FROM apps a WHERE a.phone=u.phone AND a.kind='apply') codes,
      (SELECT at FROM consents c WHERE c.user_id=u.id AND c.kind='l2') agreed,
      (SELECT COUNT(*) FROM quest_msgs m WHERE m.user_id=u.id AND m.kind='consent:l2' AND m.ok=1) asked
    FROM quest q JOIN users u ON u.id=q.user_id WHERE q.s2_start IS NOT NULL`).all()).results || [];
  const out = [];
  for (const r of rows.filter(x => inRoster(env, x.codes))) {
    const item = { id: r.id, name: r.name, agreed: r.agreed ? new Date(r.agreed * 1000).toISOString() : null, asked: r.asked > 0, bot: !!r.tg_chat };
    if (!dry && !r.agreed && r.tg_chat && (!r.asked || again)) { const res = await consentAsk(env, r, normLang(r.qlang)); item.sent = !!(res && res.ok); }
    out.push(item);
  }
  return { models: out };
}
/* a copy of what the level 2 models received (intro with the first task, and the rules with the consent button), sent to the owner's bot chat only */
async function copyToOwner(env) {
  const owners = String(env.OWNER_PHONES || '').split(/[,\s]+/).map(normPhone).filter(Boolean);
  const rows = (await env.DB.prepare("SELECT id,phone,tg_chat FROM users WHERE role='owner' AND tg_chat IS NOT NULL").all()).results || [];
  const to = rows.filter(r => owners.includes(r.phone));
  const ppl = (await env.DB.prepare(`SELECT u.name,(SELECT at FROM consents c WHERE c.user_id=u.id AND c.kind='l2') agreed FROM quest q JOIN users u ON u.id=q.user_id WHERE q.s2_start IS NOT NULL`).all()).results || [];
  const list = ppl.map(p => `• ${p.name}${p.agreed ? ' — ✅ подтвердил(а)' : ' — ждём ответа'}`).join('\n');
  const pf = { name: '', gender: '', level: 'mid', dirs: [], minor: false };
  const msgsOut = [
    `📨 Копия того, что получили модели 2-го уровня (${ppl.length}):\n${list}\n\nНиже два сообщения в том виде, как их видят модели (на русском; узбекоязычным ушло на узбекском). Вместо «Имя» стоит имя модели.`,
    '1️⃣ Старт 2-го уровня и первое задание:\n\n' + lv2('ru').start('Имя') + '\n\n' + taskText(taskFor(1, pf, 'ru', 2), pf, { lang: 'ru' }),
    '2️⃣ Правила и подтверждение (под сообщением кнопка «' + lv2('ru').btn + '»):\n\n' + lv2('ru').ask('Имя'),
  ];
  let sent = 0;
  for (const r of to) for (const t of msgsOut) { const res = await say(env, r.tg_chat, t); if (res && res.ok) sent++; }
  return { owners: to.length, sent };
}
/* the launch of level 2 for everybody who has already reached it (POST /api/quest/tick?slot=level2start, ?dry=1 only lists them) */
async function l2Launch(env, dry) {
  const rows = (await env.DB.prepare(`SELECT u.*,q.stage,q.s2_start,q.lang qlang,
      (SELECT group_concat(code) FROM apps a WHERE a.phone=u.phone AND a.kind='apply') codes
    FROM quest q JOIN users u ON u.id=q.user_id WHERE q.stage>=2 AND q.s2_start IS NULL`).all()).results || [];
  const out = [];
  for (const r of rows.filter(x => inRoster(env, x.codes))) {
    const item = { id: r.id, name: r.name, bot: !!r.tg_chat };
    if (!dry) item.started = await l2Start(env, r, { stage: r.stage, s2_start: null, lang: r.qlang });
    out.push(item);
  }
  return { models: out };
}
/* level 2, every morning: the task of the day (and the final message after day 30) */
async function l2Tick(env, limit) {
  const rows = (await env.DB.prepare(`SELECT q.user_id,q.s2_start,q.s2_sent,q.lang,u.name,u.profile,u.tg_chat,
      (SELECT payload FROM apps a WHERE a.phone=u.phone AND a.kind='apply' ORDER BY a.id DESC LIMIT 1) payload,
      (SELECT group_concat(code) FROM apps a WHERE a.phone=u.phone AND a.kind='apply') codes,
      (SELECT group_concat(day) FROM quest2_log l WHERE l.user_id=q.user_id) done
    FROM quest q JOIN users u ON u.id=q.user_id WHERE q.s2_start IS NOT NULL AND q.s2_off=0 AND q.s2_sent<=? AND u.tg_chat IS NOT NULL`).bind(TOTAL).all()).results || [];
  const due = rows.filter(r => inRoster(env, r.codes) && dayNumber(r.s2_start) > r.s2_sent);
  let sent = 0;
  for (const r of due.slice(0, Math.max(0, limit))) {
    const day = Math.min(dayNumber(r.s2_start), TOTAL + 1);
    const claim = await env.DB.prepare('UPDATE quest SET s2_sent=? WHERE user_id=? AND s2_sent<?').bind(day, r.user_id, day).run();
    if (!claim.meta || claim.meta.changes !== 1) continue;
    const pf = profileOf({ name: r.name, profile: safeJson(r.profile) }, safeJson(r.payload)), lg = normLang(r.lang);
    const done = String(r.done || '').split(',').filter(Boolean).map(Number);
    if (day > TOTAL) await questSay(env, r.user_id, r.tg_chat, day, 'l2final', lv2(lg).fin(pf.name, new Set(done).size, progressOf(done, TOTAL).points));
    else await questSay(env, r.user_id, r.tg_chat, day, 'l2task', taskText(taskFor(day, pf, lg, 2), pf, { morning: true, missed: day - 1 - done.filter(x => x < day).length, lang: lg }), { reply_markup: doneButton(lg, day, false, 2) });
    sent++;
  }
  return { sent, remaining: Math.max(0, due.length - sent) };
}
/* level 2: the lounge, nudge and night messages (logged as l2:<slot>, so they never clash with the level 1 log) */
async function l2Slot(env, slot, limit = 20) {
  const hour = new Date(Date.now() + 5 * 3600e3).getUTCHours(), w = SLOT_HOURS[slot];
  if (!w || ((hour < w[0] || hour >= w[1]) && !env.SLOT_ANYTIME)) return { sent: 0, remaining: 0 };
  const rows = (await env.DB.prepare(`SELECT q.user_id,q.s2_start,q.lang,u.name,u.profile,u.tg_chat,
      (SELECT payload FROM apps a WHERE a.phone=u.phone AND a.kind='apply' ORDER BY a.id DESC LIMIT 1) payload,
      (SELECT group_concat(code) FROM apps a WHERE a.phone=u.phone AND a.kind='apply') codes,
      (SELECT group_concat(day) FROM quest2_log l WHERE l.user_id=q.user_id) done,
      (SELECT group_concat(day) FROM quest_msgs m WHERE m.user_id=q.user_id AND m.kind=?) got
    FROM quest q JOIN users u ON u.id=q.user_id WHERE q.s2_start IS NOT NULL AND q.s2_off=0 AND u.tg_chat IS NOT NULL`).bind('l2:' + slot).all()).results || [];
  let sent = 0, left = 0;
  for (const r of rows) {
    const day = dayNumber(r.s2_start);
    if (day < 1 || day > TOTAL || !inRoster(env, r.codes)) continue;
    if (String(r.got || '').split(',').map(Number).includes(day)) continue;
    if (sent >= limit) { left++; continue; }
    const lang = normLang(r.lang), pf = profileOf({ name: r.name, profile: safeJson(r.profile) }, safeJson(r.payload));
    const done = String(r.done || '').split(',').filter(Boolean).map(Number).includes(day);
    const task = taskFor(day, pf, lang, 2), nextTask = day < TOTAL ? taskFor(day + 1, pf, lang, 2) : null;
    const text = slot === 'lounge' ? loungeText(day, lang) : slot === 'nudge' ? nudgeText({ day, task, done, name: pf.name, lang }) : nightText({ day, task, nextTask, done, name: pf.name, lang });
    await questSay(env, r.user_id, r.tg_chat, day, 'l2:' + slot, text, slot === 'nudge' && !done ? { reply_markup: doneButton(lang, day, false, 2) } : {});
    sent++;
  }
  return { sent, remaining: left };
}
/* the end of season 1 (sent once on the owner's request: POST /api/quest/tick?slot=season1, ?dry=1 only shows the plan):
   PASS or more: level 2 and congratulations; the best result: the ZAYA crown; below PASS: the result and how to open level 2 */
async function questSeason(env, dry) {
  const rows = (await questRowsRaw(env)).filter(r => inRoster(env, r.codes) && r.start && dayNumber(r.start) > TOTAL);
  const people = rows.map(r => ({ ...r, n: new Set(String(r.done || '').split(',').filter(Boolean).map(Number).filter(d => d >= 1 && d <= TOTAL)).size }));
  const best = Math.max(0, ...people.map(p => p.n));
  const got = new Set(((await env.DB.prepare("SELECT user_id FROM quest_msgs WHERE kind='season1' AND ok=1").all()).results || []).map(r => r.user_id));
  const plan = [];
  let sent = 0;
  for (const p of people.sort((a, b) => b.n - a.n)) {
    const pass = p.n >= PASS, crown = best > 0 && p.n === best, lang = normLang(p.lang);
    const st = progressOf(String(p.done || '').split(',').filter(Boolean).map(Number), TOTAL);
    const text = pass ? lv2(lang).pass(firstNameOf(p.name), p.n, st.points, crown) : lv2(lang).catch(firstNameOf(p.name), p.n);
    const item = { id: p.id, name: p.name, done: p.n, points: st.points, level: pass ? 2 : 1, crown, left: pass ? 0 : PASS - p.n, bot: !!p.tg_chat, already: got.has(p.id) };
    plan.push(item);
    if (dry) { item.text = text; continue; }
    if (pass) await env.DB.prepare('UPDATE quest SET stage=2 WHERE user_id=? AND stage<2').bind(p.id).run();
    if (crown) await env.DB.prepare('UPDATE quest SET crown=1 WHERE user_id=?').bind(p.id).run();
    if (item.already || !p.tg_chat) continue;
    const r = await questSay(env, p.id, p.tg_chat, 0, 'season1', text);
    item.sent = !!(r && r.ok);
    if (item.sent) sent++;
  }
  return { pass: PASS, best, sent, models: plan };
}
const firstNameOf = full => (profileOf({ name: full, profile: {} }, {}).name) || '';
async function questTickKey(req, env) {
  if (!env.QUEST_KEY || !same(req.headers.get('x-quest-key') || '', env.QUEST_KEY)) return fail(403, 'forbidden');
  const slot = new URL(req.url).searchParams.get('slot') || 'morning';
  if (slot === 'ownernote') {   // a reminder for the owner only (text in the JSON body), sent to the owner's bot chat
    const d = await body(req, 5000), text = clip(d.text, 3000);
    if (!text) return fail(400, 'no text');
    const owners = String(env.OWNER_PHONES || '').split(/[,\s]+/).map(normPhone).filter(Boolean);
    const rows = ((await env.DB.prepare("SELECT phone,tg_chat FROM users WHERE role='owner' AND tg_chat IS NOT NULL").all()).results || []).filter(r => owners.includes(r.phone));
    let sent = 0;
    for (const r of rows) { const res = await say(env, r.tg_chat, '⏰ Напоминание\n\n' + text); if (res && res.ok) sent++; }
    return json({ ok: true, slot, owners: rows.length, sent });
  }
  if (slot === 'copyowner') return json({ ok: true, slot, ...(await copyToOwner(env)) });
  if (slot === 'consent2') { const sp = new URL(req.url).searchParams; return json({ ok: true, slot, ...(await consentSend(env, sp.get('dry') === '1', sp.get('again') === '1')) }); }
  if (slot === 'level2start') return json({ ok: true, slot, ...(await l2Launch(env, new URL(req.url).searchParams.get('dry') === '1')) });
  if (slot === 'season1') return json({ ok: true, slot, ...(await questSeason(env, new URL(req.url).searchParams.get('dry') === '1')) });
  if (slot !== 'morning' && !['lounge', 'nudge', 'night', 'result'].includes(slot)) return fail(400, 'bad slot');
  if (slot === 'morning') {   // GitHub can start a schedule hours late: a "good morning" at midnight or at lunch is worse than none (the 09:12 backup run sends it)
    const h = new Date(Date.now() + 5 * 3600e3).getUTCHours(), w = SLOT_HOURS.morning;
    if ((h < w[0] || h >= w[1]) && !env.SLOT_ANYTIME) return json({ ok: true, slot, sent: 0, remaining: 0, skipped: 'outside the time window' });
    return json({ ok: true, slot, ...(await questTick(env)) });
  }
  const a = await questSlot(env, slot), b = slot === 'result' || a.skipped ? { sent: 0, remaining: 0 } : await l2Slot(env, slot);
  return json({ ok: true, slot, ...a, sent: a.sent + b.sent, remaining: a.remaining + b.remaining });
}
/* read-only report for today: who got which message (protected by QUEST_KEY, sends nothing) */
async function questStatus(req, env) {
  if (!env.QUEST_KEY || !same(req.headers.get('x-quest-key') || '', env.QUEST_KEY)) return fail(403, 'forbidden');
  const roster = rosterOf(env);
  const rows = (await env.DB.prepare(`SELECT u.id,u.name,u.tg_chat,q.start,q.status,
      (SELECT group_concat(code) FROM apps a WHERE a.phone=u.phone AND a.kind='apply') codes,
      (SELECT group_concat(kind||':'||day) FROM quest_msgs m WHERE m.user_id=u.id) msgs
    FROM users u LEFT JOIN quest q ON q.user_id=u.id WHERE u.role='user'`).all()).results || [];
  const people = rows.filter(r => inRoster(env, r.codes));
  const known = new Set(people.flatMap(r => String(r.codes || '').split(',').map(c => c.trim().toUpperCase())));
  const hour = new Date(Date.now() + 5 * 3600e3).getUTCHours();
  const slots = { morning: ['task', 'enroll'], lounge: ['lounge'], nudge: ['nudge'], night: ['night'] };
  const out = {}, label = r => (r.name || '').split(/\s+/).slice(0, 2).join(' ') || ('#' + r.id);
  const active = people.filter(r => r.start && r.status === 'on' && r.tg_chat && dayNumber(r.start) >= 1 && dayNumber(r.start) <= TOTAL);
  for (const [slot, kinds] of Object.entries(slots)) {
    const miss = [];
    let sent = 0;
    for (const r of active) {
      const d = dayNumber(r.start), got = String(r.msgs || '').split(',');
      if (kinds.some(k => got.includes(k + ':' + d))) sent++; else miss.push(label(r));
    }
    out[slot] = { eligible: active.length, sent, missing: miss };
  }
  const annMiss = people.filter(r => r.tg_chat && !String(r.msgs || '').includes('announce:')).map(label);
  return json({ ok: true, today: todayYmd(), hourTashkent: hour, models: { inRoster: roster.size, withAccount: people.length, withChat: people.filter(r => r.tg_chat).length, inQuest: active.length, paused: people.filter(r => r.status === 'off').length },
    withoutQuest: people.filter(r => r.tg_chat && !r.start).map(label),
    slots: out, announcement: { sent: people.filter(r => r.tg_chat).length - annMiss.length, missing: annMiss },
    notLoggedInCodes: [...roster].filter(c => !known.has(c)) });
}
/* the other three messages of the day: lounge (13:00), nudge or compliment (14:00), night (22:00); each is sent once per person per quest day */
/* local (Tashkent) hours in which each message makes sense; a delayed run outside the window sends nothing (a "lunch lounge" at 21:00 would be odd) */
const SLOT_HOURS = { morning: [7, 12], lounge: [13, 15], nudge: [14, 17], night: [21, 24] };
async function questSlot(env, slot, limit = 20) {
  const hour = new Date(Date.now() + 5 * 3600e3).getUTCHours(), w = SLOT_HOURS[slot];
  if (w && (hour < w[0] || hour >= w[1]) && !env.SLOT_ANYTIME) return { sent: 0, remaining: 0, skipped: 'outside the time window' };
  const rows = (await env.DB.prepare(`SELECT q.user_id,q.start,q.lang,u.name,u.profile,u.tg_chat,
      (SELECT payload FROM apps a WHERE a.phone=u.phone AND a.kind='apply' ORDER BY a.id DESC LIMIT 1) payload,
      (SELECT group_concat(code) FROM apps a WHERE a.phone=u.phone AND a.kind='apply') codes,
      (SELECT group_concat(day) FROM quest_log l WHERE l.user_id=q.user_id) done,
      (SELECT group_concat(day) FROM quest_msgs m WHERE m.user_id=q.user_id AND m.kind=?) got
    FROM quest q JOIN users u ON u.id=q.user_id WHERE q.status='on' AND u.tg_chat IS NOT NULL`).bind(slot).all()).results || [];
  let sent = 0, left = 0;
  for (const r of rows) {
    const day = dayNumber(r.start);
    if (day < 1 || day > TOTAL || !inRoster(env, r.codes)) continue;
    if (String(r.got || '').split(',').map(Number).includes(day)) continue;
    if (sent >= limit) { left++; continue; }
    const lang = normLang(r.lang), pf = profileOf({ name: r.name, profile: safeJson(r.profile) }, safeJson(r.payload));
    const done = String(r.done || '').split(',').filter(Boolean).map(Number).includes(day);
    const task = taskFor(day, pf, lang), nextTask = day < TOTAL ? taskFor(day + 1, pf, lang) : null;
    const text = slot === 'result' ? (dd => resultText(pf.name, progressOf(dd, day), day, lang, day - 1 - dd.filter(x => x < day).length))(String(r.done || '').split(',').filter(Boolean).map(Number)) : slot === 'lounge' ? loungeText(day, lang) : slot === 'nudge' ? nudgeText({ day, task, done, name: pf.name, lang }) : nightText({ day, task, nextTask, done, name: pf.name, lang });
    await questSay(env, r.user_id, r.tg_chat, day, slot, text, (slot === 'nudge' || slot === 'result') && !done ? { reply_markup: doneButton(lang, day, false) } : {});
    sent++;
  }
  return { sent, remaining: left };
}
async function adminQuest(env) {
  const rows = (await env.DB.prepare(`SELECT q.user_id,q.start,q.status,u.name,u.phone,
      (SELECT group_concat(day) FROM quest_log l WHERE l.user_id=q.user_id) done,
      (SELECT MAX(done_at) FROM quest_log l WHERE l.user_id=q.user_id) last_done
    FROM quest q JOIN users u ON u.id=q.user_id ORDER BY q.created_at DESC LIMIT 300`).all()).results || [];
  return json({ ok: true, today: todayYmd(), items: rows.map(r => {
    const day = Math.min(Math.max(dayNumber(r.start), 1), TOTAL), done = String(r.done || '').split(',').filter(Boolean).map(Number);
    return { user: r.user_id, name: r.name, phone: r.phone, status: r.status, day, ...progressOf(done, day), lastDone: r.last_done };
  }) });
}

/* ---------- owner dashboard ---------- */
let sheetCache = { at: 0, items: [] };
async function sheetList(env) {
  if (Date.now() - sheetCache.at < 120000) return sheetCache.items;
  if (!env.SHEET_KEY) return sheetCache.items;
  const u = new URL(env.FORM_URL || DEFAULT_FORM_URL);
  u.searchParams.set('action', 'list'); u.searchParams.set('key', env.SHEET_KEY);
  try {
    const j = await (await fetch(u.toString(), { redirect: 'follow', signal: AbortSignal.timeout(9000) })).json();
    if (j && j.ok && Array.isArray(j.items)) {
      const seen = new Set(), items = [];
      for (const it of j.items) {
        const code = String(it.code || '').toUpperCase();
        if (it.kind !== 'apply' || !CODE_RE.test(code) || seen.has(code)) continue;
        if (/^\d{1,2}\.\d{1,2}\.\d{4}$/.test(String(it.name || '').trim())) continue;   // a broken row with a date instead of the name
        seen.add(code); items.push({ code, name: clip(it.name, 120), status: clip(it.status, 60) });
      }
      sheetCache = { at: Date.now(), items };
    }
  } catch { /* keep the stale list */ }
  return sheetCache.items;
}
const PCT_KEYS = ['city', 'height', 'weight', 'shoes', 'hair', 'eyes', 'instagram', 'about'];
const profilePct = p => Math.round(PCT_KEYS.filter(k => p && p[k]).length / PCT_KEYS.length * 100);
const dayStartTs = () => Math.floor(Date.parse(todayYmd() + 'T00:00:00Z') / 1000) - 5 * 3600;
async function ownerOverview(env) {
  const rows = (await env.DB.prepare(`SELECT a.id app_id,a.code,a.status app_status,a.name,a.phone,a.created_at app_created,
      u.id uid,u.last_seen,u.tg_chat,u.profile,u.created_at user_created,q.start qstart,q.status qstatus,q.lang qlang,q.created_at qcreated,
      (SELECT group_concat(day) FROM quest_log l WHERE l.user_id=u.id) done,
      (SELECT MAX(done_at) FROM quest_log l WHERE l.user_id=u.id) last_done,
      (SELECT COUNT(*) FROM photos p WHERE p.user_id=u.id) photos,
      (SELECT COUNT(*) FROM messages m WHERE m.thread=u.id AND m.from_role='user' AND m.seen=0) unread,
      (SELECT MAX(created_at) FROM messages m WHERE m.thread=u.id) last_msg
    FROM apps a LEFT JOIN users u ON u.phone=a.phone LEFT JOIN quest q ON q.user_id=u.id
    WHERE a.kind='apply' ORDER BY a.id DESC LIMIT 600`).all()).results || [];
  const byCode = new Map(), seenUser = new Set(), mine = [];
  for (const r of rows) {                                        // one record per person, the one with a sheet code first
    if (r.uid && seenUser.has(r.uid) && !r.code) continue;
    if (r.uid && !r.code && rows.some(x => x.uid === r.uid && x.code)) continue;
    if (r.uid) seenUser.add(r.uid);
    const day = r.qstart ? Math.min(Math.max(dayNumber(r.qstart), 1), TOTAL) : 0;
    const done = String(r.done || '').split(',').filter(Boolean).map(Number);
    const item = {
      code: r.code || '', name: r.name || '', phone: r.phone, appStatus: r.app_status, sheetStatus: '', uid: r.uid || 0, inCabinet: !!r.uid, tg: !!r.tg_chat,
      lastSeen: r.last_seen || 0, joined: r.user_created || 0, photos: r.photos || 0, unread: r.unread || 0, lastMsg: r.last_msg || 0,
      profilePct: r.uid ? profilePct(safeJson(r.profile)) : 0,
      quest: r.qstart ? { status: r.qstatus, day, lastDone: r.last_done || 0, todayTitle: (taskFor(day, { dirs: [], level: 'new', gender: '', minor: false, noInsta: false, noPortfolio: false }, normLang(r.qlang)) || {}).title || '', todayDone: done.includes(day), idle: r.qstatus === 'on' ? Math.floor((NOW() - (r.last_done || r.qcreated || NOW())) / 86400) : 0, ...progressOf(done, day) } : null,
    };
    mine.push(item); if (r.code) byCode.set(r.code, item);
  }
  const roster = rosterOf(env);
  let items = [];
  for (const sh of await sheetList(env)) {
    const m = byCode.get(sh.code);
    if (m) { m.sheetStatus = sh.status; if (sh.name) m.name = sh.name; items.push(m); byCode.delete(sh.code); }
    else items.push({ code: sh.code, name: sh.name, phone: '', appStatus: '', sheetStatus: sh.status, uid: 0, inCabinet: false, tg: false, lastSeen: 0, joined: 0, photos: 0, unread: 0, lastMsg: 0, profilePct: 0, quest: null });
  }
  for (const m of mine) if (!items.includes(m)) items.push(m);   // people who exist only on the site
  items.forEach(i => { i.catalog = roster.has(String(i.code).toUpperCase()); });
  const all = items, cat = items.filter(i => i.catalog);
  items = cat;   // numbers and charts are about the catalog models only
  const now = NOW(), t0 = dayStartTs();
  const inQuest = items.filter(i => i.quest);
  const doneToday = await env.DB.prepare('SELECT COUNT(*) c, COUNT(DISTINCT user_id) u FROM quest_log WHERE done_at>=?').bind(t0).first();
  const newToday = await env.DB.prepare('SELECT COUNT(*) c FROM apps WHERE created_at>=?').bind(t0).first();
  const bySheet = {};
  items.forEach(i => { const k = i.sheetStatus || '—'; bySheet[k] = (bySheet[k] || 0) + 1; });
  const uq = [...new Map(inQuest.map(i => [i.uid, i.quest])).values()];
  const tot = uq.reduce((a, q) => a + q.day, 0), dn = uq.reduce((a, q) => a + q.doneCount, 0);
  return json({ ok: true, today: todayYmd(), others: all.length - cat.length, kpi: {
    models: items.length, inCabinet: new Set(items.filter(i => i.uid).map(i => i.uid)).size, active7d: new Set(items.filter(i => i.lastSeen > now - 7 * 86400).map(i => i.uid)).size,
    questActive: new Set(inQuest.filter(i => i.quest.status === 'on').map(i => i.uid)).size, questDone: new Set(inQuest.filter(i => i.quest.status === 'done').map(i => i.uid)).size,
    tasksToday: doneToday ? doneToday.c : 0, peopleToday: doneToday ? doneToday.u : 0, avgProgress: tot ? Math.round(dn / tot * 100) : 0,
    risk: new Set(inQuest.filter(i => i.quest.idle >= 7).map(i => i.uid)).size,
    unread: [...new Map(items.filter(i => i.uid).map(i => [i.uid, i.unread])).values()].reduce((a, n) => a + n, 0), newToday: newToday ? newToday.c : 0, bySheet,
  }, items: all });
}
async function ownerUser(env, id) {
  const u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(id).first();
  if (!u) return fail(404, 'not found');
  const apps = (await env.DB.prepare('SELECT id,kind,code,status,created_at,payload FROM apps WHERE phone=? ORDER BY id DESC').bind(u.phone).all()).results || [];
  const q = await env.DB.prepare('SELECT * FROM quest WHERE user_id=?').bind(id).first();
  const log = (await env.DB.prepare('SELECT day,done_at,note FROM quest_log WHERE user_id=? ORDER BY day').bind(id).all()).results || [];
  const msgs2 = ((await env.DB.prepare('SELECT from_role,body,created_at FROM messages WHERE thread=? ORDER BY id DESC LIMIT 30').bind(id).all()).results || []).reverse();
  const sent = (await env.DB.prepare('SELECT day,kind,body,sent_at,ok FROM quest_msgs WHERE user_id=? ORDER BY id DESC LIMIT 40').bind(id).all()).results || [];
  const photos = ((await env.DB.prepare('SELECT id FROM photos WHERE user_id=? ORDER BY id DESC LIMIT 12').bind(id).all()).results || []).map(r => r.id);
  const day = q ? Math.min(Math.max(dayNumber(q.start), 1), TOTAL) : 0;
  const pf = q ? await questSubject(env, u) : null, ql = q ? normLang(q.lang) : 'ru', byDay = Object.fromEntries(log.map(l => [l.day, l]));
  const tasks = pf ? Array.from({ length: day }, (_, i) => ({ ...taskFor(i + 1, pf, ql), done: !!byDay[i + 1], doneAt: byDay[i + 1] ? byDay[i + 1].done_at : null, note: byDay[i + 1] ? byDay[i + 1].note || '' : '' })) : [];
  const titles = tasks.map(t => t.title);
  return json({ ok: true,
    user: { id: u.id, name: u.name || '', phone: u.phone, role: u.role, lastSeen: u.last_seen || 0, joined: u.created_at, tg: !!u.tg_chat },
    profile: safeJson(u.profile),
    apps: apps.map(a => ({ id: a.id, kind: a.kind, code: a.code || '', status: a.status, created: a.created_at, payload: safeJson(a.payload) })),
    quest: q ? { status: q.status, start: q.start, day, lang: normLang(q.lang), log, titles, tasks, ...progressOf(log.map(l => l.day), day) } : null,
    messages: msgs2, photos, sent });
}
async function ownerFeed(env) {
  const ev = [];
  const add = (k, rows) => (rows.results || []).forEach(r => ev.push({ k, t: r.t, uid: r.uid || 0, name: r.name || '', d: r.d || 0, note: r.note || '' }));
  add('done', await env.DB.prepare('SELECT l.done_at t,u.name,u.id uid,l.day d,l.note FROM quest_log l JOIN users u ON u.id=l.user_id ORDER BY l.done_at DESC LIMIT 40').all());
  add('msg', await env.DB.prepare("SELECT m.created_at t,u.name,u.id uid,substr(m.body,1,140) note FROM messages m JOIN users u ON u.id=m.thread WHERE m.from_role='user' ORDER BY m.id DESC LIMIT 40").all());
  add('app', await env.DB.prepare('SELECT a.created_at t,a.name,u.id uid,a.kind note FROM apps a LEFT JOIN users u ON u.phone=a.phone ORDER BY a.id DESC LIMIT 30').all());
  add('sent', await env.DB.prepare('SELECT m.sent_at t,u.name,u.id uid,m.day d,m.kind note FROM quest_msgs m JOIN users u ON u.id=m.user_id ORDER BY m.id DESC LIMIT 40').all());
  add('seen', await env.DB.prepare("SELECT u.last_seen t,u.name,u.id uid FROM users u WHERE u.last_seen IS NOT NULL AND u.role='user' ORDER BY u.last_seen DESC LIMIT 25").all());
  ev.sort((a, b) => b.t - a.t);
  return json({ ok: true, events: ev.slice(0, 70) });
}

/* ---------- user data ---------- */
async function myData(env, user) {
  const apps = await env.DB.prepare('SELECT id,kind,status,name,lang,payload,created_at,updated_at,code FROM apps WHERE phone=? ORDER BY id DESC').bind(user.phone).all();
  const photos = await env.DB.prepare('SELECT id,created_at FROM photos WHERE user_id=? ORDER BY id').bind(user.id).all();
  const unread = await env.DB.prepare("SELECT COUNT(*) c FROM messages WHERE thread=? AND from_role='manager' AND seen=0").bind(user.id).first();
  return json({
    ok: true, user: pubUser(user),
    apps: (apps.results || []).map(a => ({ ...a, payload: safeJson(a.payload), statuses: STATUS[a.kind === 'apply' ? 'apply' : 'brief'] })),
    orders: (await myOrders(env, user.phone)).map(o => ({ ...o, title: PRODUCTS[o.product] ? PRODUCTS[o.product].name : [o.product, o.product, o.product], statusText: ORDER_STATUS[o.status] })),
    photos: photos.results || [], unread: unread ? unread.c : 0, quest: !isStaff(user) && await questEligible(env, user),
  });
}

const PROFILE_KEYS = ['city', 'instagram', 'telegram', 'height', 'weight', 'bust', 'waist', 'hips', 'shoes', 'hair', 'eyes', 'company', 'position', 'email', 'about'];
async function saveProfile(req, env, user) {
  const d = await body(req, 8000);
  const prof = safeJson(user.profile);
  for (const k of PROFILE_KEYS) if (k in d) prof[k] = clip(d[k], k === 'about' ? 1500 : 200);
  const name = d.name != null ? clip(d.name, 120) : user.name;
  if (d.name != null && name && name !== user.name) prof.name_set = '1';
  await env.DB.prepare('UPDATE users SET name=?, profile=? WHERE id=?').bind(name, JSON.stringify(prof), user.id).run();
  return json({ ok: true, user: pubUser({ ...user, name, profile: JSON.stringify(prof) }) });
}

/* ---------- photos (private, in R2) ---------- */
function sniff(b) {
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return ['image/jpeg', 'jpg'];
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return ['image/png', 'png'];
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return ['image/webp', 'webp'];
  return null;
}
const D1_PHOTO_MAX = 1.4 * 1024 * 1024;   // without R2 the photo is stored in D1 (the browser shrinks photos to ~0.5 MB first)
const toB64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = b => Uint8Array.from(atob(b), c => c.charCodeAt(0));
async function uploadPhoto(req, env, user) {
  if (!(await hit(env, 'ph:' + user.id, 30, 3600))) return fail(429, 'too many requests');
  const cnt = await env.DB.prepare('SELECT COUNT(*) c FROM photos WHERE user_id=?').bind(user.id).first();
  if (cnt.c >= 10) return fail(400, 'photo limit');
  const fd = await req.formData();
  const f = fd.get('photo');
  if (!f || typeof f === 'string') return fail(400, 'no file');
  if (f.size > 6 * 1024 * 1024 || (!env.BUCKET && f.size > D1_PHOTO_MAX)) return fail(413, 'file too large');
  const buf = new Uint8Array(await f.arrayBuffer());
  const t = sniff(buf);
  if (!t) return fail(400, 'unsupported file');
  if (env.BUCKET) {
    const key = `u${user.id}/${rnd(12)}.${t[1]}`;
    await env.BUCKET.put(key, buf, { httpMetadata: { contentType: t[0] } });
    const r = await env.DB.prepare('INSERT INTO photos(user_id,key,mime,size,created_at) VALUES(?,?,?,?,?)').bind(user.id, key, t[0], buf.length, NOW()).run();
    return json({ ok: true, id: r.meta.last_row_id });
  }
  const r = await env.DB.prepare('INSERT INTO photos(user_id,key,mime,size,created_at) VALUES(?,?,?,?,?)').bind(user.id, 'd1', t[0], buf.length, NOW()).run();
  await env.DB.prepare('INSERT INTO photo_data(photo_id,b64) VALUES(?,?)').bind(r.meta.last_row_id, toB64(buf)).run();
  return json({ ok: true, id: r.meta.last_row_id });
}
async function getPhoto(env, user, id) {
  const p = await env.DB.prepare('SELECT * FROM photos WHERE id=?').bind(id).first();
  if (!p || (p.user_id !== user.id && !isStaff(user))) return fail(404, 'not found');
  const hd = { 'content-type': p.mime, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', 'content-disposition': 'inline' };
  if (p.key === 'd1') {
    const d = await env.DB.prepare('SELECT b64 FROM photo_data WHERE photo_id=?').bind(id).first();
    return d ? new Response(fromB64(d.b64), { headers: hd }) : fail(404, 'not found');
  }
  const o = env.BUCKET && await env.BUCKET.get(p.key);
  return o ? new Response(o.body, { headers: hd }) : fail(404, 'not found');
}
async function delPhoto(env, user, id) {
  const p = await env.DB.prepare('SELECT * FROM photos WHERE id=? AND user_id=?').bind(id, user.id).first();
  if (!p) return fail(404, 'not found');
  if (p.key === 'd1') await env.DB.prepare('DELETE FROM photo_data WHERE photo_id=?').bind(id).run();
  else if (env.BUCKET) await env.BUCKET.delete(p.key);
  await env.DB.prepare('DELETE FROM photos WHERE id=?').bind(id).run();
  return json({ ok: true });
}

/* ---------- chat ---------- */
async function listMessages(env, thread, as) {
  if (!thread) return fail(400, 'bad thread');
  const rows = await env.DB.prepare('SELECT id,from_role,body,created_at FROM messages WHERE thread=? ORDER BY id DESC LIMIT 200').bind(thread).all();
  // opening the chat marks the other side's messages as seen
  await env.DB.prepare('UPDATE messages SET seen=1 WHERE thread=? AND from_role=? AND seen=0').bind(thread, as === 'user' ? 'manager' : 'user').run();
  return json({ ok: true, messages: (rows.results || []).reverse() });
}
async function sendUserMessage(req, env, user, ctx) {
  const d = await body(req, 5000);
  const text = clip(d.body, 2000);
  if (!text) return fail(400, 'empty');
  if (!(await hit(env, 'msg:' + user.id, 40, 3600))) return fail(429, 'too many requests');
  const r = await env.DB.prepare("INSERT INTO messages(thread,from_role,from_id,body,created_at) VALUES(?,?,?,?,?)").bind(user.id, 'user', user.id, text, NOW()).run();
  ctx.waitUntil(notifyManagers(env, `💬 ${user.name || '+' + user.phone} (кабинет на сайте): ${text.slice(0, 1000)}` + `\n↩️ Ответьте на это сообщение, чтобы написать человеку. #u${user.id}`));
  return json({ ok: true, id: r.meta.last_row_id });
}
async function sendManagerMessage(req, env, manager, ctx) {
  const d = await body(req, 5000);
  const text = clip(d.body, 2000), to = +d.user;
  if (!text || !to) return fail(400, 'bad request');
  const target = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(to).first();
  if (!target) return fail(404, 'not found');
  const r = await env.DB.prepare("INSERT INTO messages(thread,from_role,from_id,body,created_at) VALUES(?,?,?,?,?)").bind(to, 'manager', manager.id, text, NOW()).run();
  if (target.tg_chat) ctx.waitUntil(botLang(env, target).then(l => say(env, target.tg_chat, bt(l).managerMsg(text))));
  return json({ ok: true, id: r.meta.last_row_id });
}

/* ---------- manager panel ---------- */
async function adminApps(env, url) {
  const kind = url.searchParams.get('kind'), status = url.searchParams.get('status'), q = clip(url.searchParams.get('q'), 60);
  const w = [], b = [];
  if (kind === 'apply' || kind === 'brief') { w.push('a.kind=?'); b.push(kind); }
  if (status && /^[a-z]+$/.test(status)) { w.push('a.status=?'); b.push(status); }
  if (q) { w.push('(a.name LIKE ? OR a.phone LIKE ?)'); b.push(`%${q}%`, `%${q.replace(/\D/g, '')}%`); }
  const rows = await env.DB.prepare(`SELECT a.id,a.kind,a.status,a.name,a.phone,a.created_at,a.updated_at,(SELECT id FROM users WHERE phone=a.phone) AS user_id FROM apps a ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY a.id DESC LIMIT 200`).bind(...b).all();
  return json({ ok: true, apps: rows.results || [] });
}
async function adminApp(env, id) {
  const a = await env.DB.prepare('SELECT * FROM apps WHERE id=?').bind(id).first();
  if (!a) return fail(404, 'not found');
  const u = await env.DB.prepare('SELECT id,phone,name,profile FROM users WHERE phone=?').bind(a.phone).first();
  const photos = u ? (await env.DB.prepare('SELECT id FROM photos WHERE user_id=? ORDER BY id').bind(u.id).all()).results : [];
  return json({ ok: true, app: { ...a, payload: safeJson(a.payload), statuses: STATUS[a.kind === 'apply' ? 'apply' : 'brief'] }, user: u ? { id: u.id, phone: u.phone, name: u.name, profile: safeJson(u.profile) } : null, photos });
}
async function adminStatus(req, env, id, ctx) {
  const d = await body(req, 1000);
  const a = await env.DB.prepare('SELECT * FROM apps WHERE id=?').bind(id).first();
  if (!a) return fail(404, 'not found');
  const list = STATUS[a.kind === 'apply' ? 'apply' : 'brief'];
  if (!list.includes(d.status)) return fail(400, 'bad status');
  await env.DB.prepare('UPDATE apps SET status=?, updated_at=? WHERE id=?').bind(d.status, NOW(), id).run();
  const u = await env.DB.prepare('SELECT tg_chat FROM users WHERE phone=?').bind(a.phone).first();
  if (u && u.tg_chat && d.status !== a.status) ctx.waitUntil(say(env, u.tg_chat, `ZAYA: статус вашей заявки — «${STATUS_TEXT[d.status][L(a.lang)]}». Подробности в кабинете на zaya.uz.`));
  return json({ ok: true });
}
async function adminThreads(env) {
  const rows = await env.DB.prepare(`SELECT u.id,u.name,u.phone,u.role,
    (SELECT body FROM messages WHERE thread=u.id ORDER BY id DESC LIMIT 1) AS last_body,
    (SELECT created_at FROM messages WHERE thread=u.id ORDER BY id DESC LIMIT 1) AS last_at,
    (SELECT COUNT(*) FROM messages WHERE thread=u.id AND from_role='user' AND seen=0) AS unread
    FROM users u WHERE EXISTS(SELECT 1 FROM messages WHERE thread=u.id) ORDER BY last_at DESC LIMIT 200`).all();
  return json({ ok: true, threads: rows.results || [] });
}
