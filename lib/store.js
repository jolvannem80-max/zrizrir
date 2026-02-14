const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

// Simple process-wide event bus for near real-time UIs (Aenix audit, internal chat, etc.)
// NOTE: This is in-memory. It works for a single Render instance.
// If you ever scale to multiple instances, consider Redis/pubsub.
const events = new EventEmitter();

const DEFAULT_DB_PATH = (fs.existsSync('/var/data') ? path.join('/var/data','db.json') : path.join(__dirname, '..', 'data', 'db.json'));
const DB_PATH = process.env.DB_PATH || DEFAULT_DB_PATH;

const ADMIN_NICK = (process.env.ADMIN_NICK || 'Admin').toLowerCase();
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || 'admin@forrorandi.hu').toLowerCase();
const ADMIN_START_CREDITS = Number(process.env.ADMIN_START_CREDITS || 2000);


function ensureDirForFile(filePath){
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function now(){ return Date.now(); }

function normalizeSiteKey(siteKey){
  const k = String(siteKey||'').trim();
  if(!k) return 'default';
  if(k === 'undefined' || k === 'null') return 'default';
  return k;
}

let db = null;
let saveTimer = null;

function emptyDb(){
  return {
    _meta: { createdAt: now(), updatedAt: now(), rules: { text: '', updatedAt: 0, updatedBy: '' } },
    sites: {}
  };
}

// -------- Global training (központi tanítás) --------
function getGlobalTraining(){
  const d = getDb();
  d._meta = d._meta || { createdAt: now(), updatedAt: now() };
  d._meta.training = d._meta.training || { text: '', updatedAt: 0, updatedBy: '' };
  return d._meta.training;
}

function setGlobalTraining(text, updatedBy){
  const d = getDb();
  d._meta = d._meta || { createdAt: now(), updatedAt: now() };
  d._meta.training = d._meta.training || { text: '', updatedAt: 0, updatedBy: '' };
  d._meta.training.text = String(text || '');
  d._meta.training.updatedAt = now();
  d._meta.training.updatedBy = String(updatedBy || '');
  scheduleSave();
  return d._meta.training;
}

// -------- Sites listing / manual add --------
function listSites(){
  const d = getDb();
  d.sites = d.sites || {};
  return Object.keys(d.sites)
    .filter(k=>{ const s = String(k||'').trim(); return !!s && s !== 'undefined' && s !== 'null'; })
    .sort((a,b)=>a.localeCompare(b));
}

function addSite(siteKey){
  const k = normalizeSiteKey(siteKey);
  if(!k || k === 'default') throw new Error('siteKey_required');
  ensureSite(k);
  scheduleSave();
  return k;
}

function deleteSite(siteKey){
  const d = getDb();
  const k = normalizeSiteKey(siteKey);
  if(!k || k === 'default') throw new Error('siteKey_required');
  if(!d.sites || !d.sites[k]) return false;
  delete d.sites[k];
  scheduleSave();
  try{ events.emit('internal', { type:'site_deleted', siteKey:k, ts: now() }); }catch(_e){}
  return true;
}

async function loadDb(){
  ensureDirForFile(DB_PATH);
  try{
    const raw = await fsp.readFile(DB_PATH, 'utf8');
    db = JSON.parse(raw);
    if(!db || typeof db !== 'object') db = emptyDb();
    if(!db.sites) db.sites = {};
  } catch(e){
    db = emptyDb();
    await saveDb();
  }
  return db;
}

function getDb(){
  if(!db) throw new Error('db_not_loaded');
  return db;
}

function ensureSite(siteKey){
  const d = getDb();
  const k = normalizeSiteKey(siteKey);
  d.sites[k] = d.sites[k] || {
    // Core entities
    customers: {},
    profiles: {},
    conversations: {},
    messages: {},
    notes: {},
    pendingReplies: {},
    sumup: { checkouts: {} },
    bankTransfers: { orders: {} },

    // Auth + marketing
    authUsers: {},
    marketingEmails: [],

    // CEO / multi-site configuration (data, not code)
    config: {
      siteKey: k,
      brandName: k,
      currency: 'huf',
      timezone: 'Europe/Budapest',
      openaiEnabled: true,
      aiTone: 'romantic',           // romantic | playful | discreet
      aiCtaStrength: 'medium',      // soft | medium | strong
      locale: 'hu',
      formality: 'tegez',           // tegez | magaz
      emojiLevel: 1,                // 0..3
      packages: []                  // [{credits, price, currency}]
    },

    // Analytics / logs
    creditLedger: [],              // chronological ledger (purchase/bonus/spend/admin)
    ipLog: [],                     // [{ts, customerId, ip, ua, event}]
    riskFlags: [],                 // [{ts, customerId, kind, score, detail}]
    sessions: {}                   // customerId -> { lastSeenAt, ip, ua }
  };
  // Back-compat if older db.json doesn't have this field
  d.sites[k].pendingReplies = d.sites[k].pendingReplies || {};
  d.sites[k].authUsers = d.sites[k].authUsers || {};
  return d.sites[k];
}


// -------- Marketing emails (kampány címzettek) --------
function addMarketingEmails(siteKey, emails){
  const site = ensureSite(siteKey);
  site.marketingEmails = Array.isArray(site.marketingEmails) ? site.marketingEmails : [];
  const add = (Array.isArray(emails)?emails:[])
    .map(e=>String(e||'').trim().toLowerCase())
    .filter(Boolean);
  const set = new Set(site.marketingEmails);
  for(const e of add) set.add(e);
  site.marketingEmails = Array.from(set).sort();
  scheduleSave();
  return site.marketingEmails;
}

function listAllEmails(siteKey){
  const site = ensureSite(siteKey);
  const fromCustomers = Object.values(site.customers||{}).map(c=>String(c.email||'').trim().toLowerCase()).filter(Boolean);
  const fromMarketing = Array.isArray(site.marketingEmails) ? site.marketingEmails : [];
  return Array.from(new Set([...fromCustomers, ...fromMarketing])).filter(Boolean).sort();
}

// -------- Pending AI reply scheduling (delayed replies) --------
function schedulePendingReply(siteKey, conversationId, runAtMs, meta={}){
  const site = ensureSite(siteKey);
  const id = String(conversationId||'').trim();
  if(!id) throw new Error('conversationId_required');
  const runAt = Number(runAtMs || 0);
  if(!Number.isFinite(runAt) || runAt <= 0) throw new Error('runAt_required');
  site.pendingReplies = site.pendingReplies || {};
  site.pendingReplies[id] = {
    conversationId: id,
    runAt,
    updatedAt: now(),
    ...meta
  };
  scheduleSave();
  return site.pendingReplies[id];
}

function popDuePendingReplies(nowMs, limit=25){
  const d = getDb();
  const due = [];
  const t = Number(nowMs || now());
  for(const [siteKey, site] of Object.entries(d.sites || {})){
    const pr = (site && site.pendingReplies) ? site.pendingReplies : null;
    if(!pr) continue;
    for(const [cid, item] of Object.entries(pr)){
      const runAt = Number(item && item.runAt || 0);
      if(runAt && runAt <= t){
        due.push({ siteKey, conversationId: String(cid), runAt });
      }
    }
  }
  due.sort((a,b)=> (a.runAt||0) - (b.runAt||0));
  const out = due.slice(0, Math.max(1, Math.min(limit, 200)));
  // Remove from queue
  for(const it of out){
    try{
      const site = ensureSite(it.siteKey);
      if(site.pendingReplies) delete site.pendingReplies[it.conversationId];
    }catch(_e){}
  }
  if(out.length) scheduleSave();
  return out;
}

async function saveDb(){
  if(!db) return;
  db._meta.updatedAt = now();
  ensureDirForFile(DB_PATH);
  const tmp = DB_PATH + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(db, null, 2), 'utf8');
  await fsp.rename(tmp, DB_PATH);
}

function scheduleSave(){
  if(saveTimer) return;
  saveTimer = setTimeout(async ()=>{
    saveTimer = null;
    try{ await saveDb(); }catch(e){ console.error('DB save error', e); }
  }, 250);
}

function upsertCustomer(siteKey, customer){
  const site = ensureSite(siteKey);
  const id = String(customer && customer.id || '').trim();
  if(!id) throw new Error('customer_id_required');

  const prev = site.customers[id] || { id, createdAt: now(), credits: 0, suspended: false, minorStrike: 0 };
  const next = {
    ...prev,
    id,
    nick: String(customer.nick || prev.nick || ''),
    email: String(customer.email || prev.email || ''),
    avatar: String(customer.avatar || prev.avatar || ''),
    county: String(customer.county || prev.county || ''),
    city: String(customer.city || prev.city || ''),
    about: String(customer.about || prev.about || ''),
    dob: String(customer.dob || prev.dob || ''),
    gender: String(customer.gender || prev.gender || ''),
    age: (customer.age == null ? prev.age : Number(customer.age)),
    // Promo / ajándék kreditek (külön kezelve, hogy 3 üzenet után lenullázható legyen)
    promoCredits: (customer.promoCredits == null ? (prev.promoCredits || 0) : Number(customer.promoCredits)),
    promoMsgsLeft: (customer.promoMsgsLeft == null ? (prev.promoMsgsLeft || 0) : Number(customer.promoMsgsLeft)),
    promoGrantedAt: (customer.promoGrantedAt == null ? (prev.promoGrantedAt || 0) : Number(customer.promoGrantedAt)),
    updatedAt: now()
  };

  // Auto-seed credits for the admin customer account (to avoid 0-credit lockout)
  try{
    const nickLc = String(next.nick||'').toLowerCase();
    const emailLc = String(next.email||'').toLowerCase();
    const isAdminCustomer = (nickLc && nickLc === ADMIN_NICK) || (emailLc && emailLc === ADMIN_EMAIL);
    if(isAdminCustomer && Number.isFinite(ADMIN_START_CREDITS) && ADMIN_START_CREDITS > 0){
      const prevCredits = Number(next.credits||0);
      if(prevCredits < ADMIN_START_CREDITS) next.credits = ADMIN_START_CREDITS;
    }
  }catch(_e){}


  // Flag minors by declared age
  if(Number.isFinite(next.age) && next.age < 18){
    next.isMinor = true;
  } else if(Number.isFinite(next.age) && next.age >= 18){
    next.isMinor = false;
  }

  site.customers[id] = next;
  scheduleSave();
  return next;
}

function setCustomerPromo(siteKey, customerId, patch){
  const site = ensureSite(siteKey);
  const id = String(customerId||'').trim();
  if(!id) throw new Error('customer_id_required');
  const c = site.customers[id];
  if(!c) throw new Error('not_found');

  if(patch && Object.prototype.hasOwnProperty.call(patch, 'promoCredits')) c.promoCredits = Number(patch.promoCredits||0);
  if(patch && Object.prototype.hasOwnProperty.call(patch, 'promoMsgsLeft')) c.promoMsgsLeft = Number(patch.promoMsgsLeft||0);
  if(patch && Object.prototype.hasOwnProperty.call(patch, 'promoGrantedAt')) c.promoGrantedAt = Number(patch.promoGrantedAt||0);
  c.updatedAt = now();
  scheduleSave();
  return c;
}


function _hashPass(salt, password){
  return crypto.createHash('sha256').update(String(salt||'') + String(password||'')).digest('hex');
}

function registerAuthUser(siteKey, email, password, nickname){
  const site = ensureSite(siteKey);
  const e = String(email||'').trim().toLowerCase();
  const p = String(password||'').trim();
  if(!e || !p) throw new Error('email_password_required');
  if(site.authUsers[e]) throw new Error('email_exists');

  const salt = crypto.randomBytes(8).toString('hex');
  const passHash = _hashPass(salt, p);

  // Stable customerId derived from email (so duplicates across restarts won't create new ids)
  const customerId = 'u_' + crypto.createHash('sha1').update(e).digest('hex').slice(0, 16);

  const isNewCustomer = !site.customers[customerId];

  site.authUsers[e] = { email: e, salt, passHash, customerId, createdAt: now() };
  scheduleSave();

  // Ensure customer exists (also auto-seeds admin credits if email matches ADMIN_EMAIL)
  const c = upsertCustomer(siteKey, { id: customerId, email: e, nick: String(nickname||'') || e.split('@')[0] });

  // Ajándék kreditek: 30 kredit, 3 üzenet erejéig (10 kredit/üzenet)
  // Akkor is megadjuk, ha a customer rekord már létezett korábban (pl. vendég módból),
  // de még nem kapta meg (promoGrantedAt == 0).
  const existing = getCustomer(siteKey, customerId);
  const alreadyGranted = existing && Number(existing.promoGrantedAt || 0) > 0;
  if(!alreadyGranted){
    try{
      setCustomerPromo(siteKey, customerId, { promoCredits: 30, promoMsgsLeft: 3, promoGrantedAt: now() });
    }catch(_e){}
  }

  return getCustomer(siteKey, customerId) || c;
}

function loginAuthUser(siteKey, email, password){
  const site = ensureSite(siteKey);
  const e = String(email||'').trim().toLowerCase();
  const p = String(password||'').trim();
  if(!e || !p) throw new Error('email_password_required');

  // Convenience: auto-create admin account on first login attempt if it doesn't exist yet.
  if(!site.authUsers[e] && e === ADMIN_EMAIL){
    const c = registerAuthUser(siteKey, e, p, 'Admin');
    return c;
  }

  const rec = site.authUsers[e];
  if(!rec) throw new Error('not_found');
  const passHash = _hashPass(rec.salt, p);
  if(passHash !== rec.passHash) throw new Error('invalid_credentials');

  const c = getCustomer(siteKey, rec.customerId);
  if(!c) return upsertCustomer(siteKey, { id: rec.customerId, email: e, nick: e.split('@')[0] });
  return c;
}


function getCustomer(siteKey, customerId){
  const site = ensureSite(siteKey);
  const id = String(customerId || '').trim();
  return site.customers[id] || null;
}

function upsertProfile(siteKey, profile){
  const site = ensureSite(siteKey);
  const id = String(profile && profile.id || '').trim();
  if(!id) throw new Error('profile_id_required');
  const prev = site.profiles[id] || { id, createdAt: now() };
  const next = {
    ...prev,
    id,
    nick: String(profile.nick || prev.nick || ''),
    age: profile.age ?? prev.age ?? '',
    county: String(profile.county || prev.county || ''),
    city: String(profile.city || prev.city || ''),
    about: String(profile.about || prev.about || ''),
    photos: Array.isArray(profile.photos) ? profile.photos : (prev.photos || []),
    hair: String(profile.hair || prev.hair || ''),
    eyes: String(profile.eyes || prev.eyes || ''),
    body: String(profile.body || prev.body || ''),
    // Optional per-profile system prompt used by the AI (editable from Aenix audit/training).
    systemPrompt: String(profile.systemPrompt || prev.systemPrompt || ''),
    updatedAt: now()
  };
  site.profiles[id] = next;
  scheduleSave();
  return next;
}

function listProfiles(siteKey, limit=5000){
  const site = ensureSite(siteKey);
  const arr = Object.values(site.profiles || {});
  arr.sort((a,b)=> (b.updatedAt||0) - (a.updatedAt||0));
  return arr.slice(0, Math.max(1, Math.min(limit, 5000)));
}

function getProfile(siteKey, profileId){
  const site = ensureSite(siteKey);
  return site.profiles[String(profileId||'').trim()] || null;
}

function makeConversationId(siteKey, customerId, profileId){
  return `${String(siteKey||'default')}__${String(customerId)}__${String(profileId)}`;
}

function ensureConversation(siteKey, customerId, profileId){
  const site = ensureSite(siteKey);
  const id = makeConversationId(siteKey, customerId, profileId);
  const prev = site.conversations[id] || {
    id,
    siteKey: String(siteKey||'default'),
    customerId: String(customerId),
    profileId: String(profileId),
    createdAt: now(),
    updatedAt: now(),
    messageIds: [],
    clientMsgMap: {},
    memory: { facts: [], summary: '', updatedAt: 0 }
  };
  prev.updatedAt = now();
  site.conversations[id] = prev;
  scheduleSave();
  return prev;
}

function getConversationById(siteKey, conversationId){
  const site = ensureSite(siteKey);
  return site.conversations[String(conversationId||'').trim()] || null;
}

function listThreads(siteKey, limit=2000){
  const site = ensureSite(siteKey);
  const convs = Object.values(site.conversations || {});
  convs.sort((a,b)=> (b.updatedAt||0) - (a.updatedAt||0));
  return convs.slice(0, limit);
}

function addMessage(siteKey, conversationId, msg){
  const site = ensureSite(siteKey);
  const conv = site.conversations[conversationId];
  if(!conv) throw new Error('conversation_not_found');
  const id = String(msg.id || '').trim();
  if(!id) throw new Error('message_id_required');
  site.messages[id] = { ...msg };
  conv.messageIds.push(id);
  conv.updatedAt = now();
  scheduleSave();

  // Emit real-time event for UIs (audit/operator/internal dashboards)
  try{
    events.emit('message', {
      type: 'message',
      siteKey: normalizeSiteKey(siteKey),
      conversationId: String(conversationId||''),
      customerId: conv.customerId,
      profileId: conv.profileId,
      updatedAt: conv.updatedAt,
      message: site.messages[id]
    });
  }catch(_e){}
  return site.messages[id];
}

function getMessages(siteKey, conversationId){
  const site = ensureSite(siteKey);
  const conv = site.conversations[conversationId];
  if(!conv) return [];
  return (conv.messageIds || []).map(id => site.messages[id]).filter(Boolean).sort((a,b)=> (a.ts||0)-(b.ts||0));
}

function noteList(siteKey, threadId){
  const site = ensureSite(siteKey);
  const tid = String(threadId||'').trim();
  return Array.isArray(site.notes[tid]) ? site.notes[tid] : [];
}

function addNote(siteKey, threadId, note){
  const site = ensureSite(siteKey);
  const tid = String(threadId||'').trim();
  site.notes[tid] = Array.isArray(site.notes[tid]) ? site.notes[tid] : [];
  site.notes[tid].push(note);
  scheduleSave();
  return note;
}

function setConversationMemory(siteKey, conversationId, memory){
  const site = ensureSite(siteKey);
  const conv = site.conversations[conversationId];
  if(!conv) throw new Error('conversation_not_found');
  conv.memory = { ...conv.memory, ...memory, updatedAt: now() };
  scheduleSave();
  return conv.memory;
}

function adjustCredits(siteKey, customerId, delta){
  const c = getCustomer(siteKey, customerId);
  if(!c) throw new Error('customer_not_found');
  c.credits = Math.max(0, Number(c.credits||0) + Number(delta||0));
  c.updatedAt = now();
  scheduleSave();
  try{
    events.emit('credits', { type:'credits', siteKey: normalizeSiteKey(siteKey), customerId: String(customerId||''), credits: c.credits, delta: Number(delta||0), updatedAt: c.updatedAt });
  }catch(_e){}
  return c.credits;
}

function setCustomerSuspended(siteKey, customerId, suspended, reason=''){
  const c = getCustomer(siteKey, customerId);
  if(!c) throw new Error('customer_not_found');
  c.suspended = !!suspended;
  c.suspendReason = String(reason||'');
  c.updatedAt = now();
  scheduleSave();
  return c;
}

function incMinorStrike(siteKey, customerId){
  const c = getCustomer(siteKey, customerId);
  if(!c) throw new Error('customer_not_found');
  c.minorStrike = Number(c.minorStrike||0) + 1;
  c.updatedAt = now();
  scheduleSave();
  return c.minorStrike;
}


function getGlobalRules(){
  const d = getDb();
  d._meta = d._meta || { createdAt: now(), updatedAt: now() };
  d._meta.rules = d._meta.rules || { text: '', updatedAt: 0, updatedBy: '' };
  return d._meta.rules;
}

function setGlobalRules(text, updatedBy){
  const d = getDb();
  d._meta = d._meta || { createdAt: now(), updatedAt: now() };
  d._meta.rules = d._meta.rules || { text: '', updatedAt: 0, updatedBy: '' };
  d._meta.rules.text = String(text || '');
  d._meta.rules.updatedAt = now();
  d._meta.rules.updatedBy = String(updatedBy || '');
  scheduleSave();
  return d._meta.rules;
}



function listInternalMessages(limit=5000){
  const d = getDb();
  d._meta = d._meta || {};
  d._meta.internalChat = d._meta.internalChat || { messages: [] };
  const msgs = Array.isArray(d._meta.internalChat.messages) ? d._meta.internalChat.messages : [];
  return msgs.slice(-Math.max(1, Math.min(limit, 5000)));
}

function addInternalMessage(byRole, payload, author=''){
  const d = getDb();
  d._meta = d._meta || {};
  d._meta.internalChat = d._meta.internalChat || { messages: [] };
  d._meta.internalChat.messages = Array.isArray(d._meta.internalChat.messages) ? d._meta.internalChat.messages : [];

  const p = (payload && typeof payload === 'object') ? payload : { type:'text', text: String(payload||'') };
  const type = String(p.type || 'text').toLowerCase();
  const text = String(p.text || '');
  const img = String(p.img || '');

  const m = {
    id: String(Date.now()) + '_' + Math.random().toString(16).slice(2),
    ts: now(),
    byRole: String(byRole||'staff'),
    author: String(author||''),
    type,
    text,
    img
  };

  d._meta.internalChat.messages.push(m);
  scheduleSave();
  try{
    events.emit('internal', { type:'internal', message: m });
  }catch(_e){}
  return m;
}




// -------- Support tickets (Ügyfélszolgálat) --------
function ensureSupport(){
  const d = getDb();
  d._meta = d._meta || {};
  d._meta.support = d._meta.support || { tickets: [] };
  d._meta.support.tickets = Array.isArray(d._meta.support.tickets) ? d._meta.support.tickets : [];
  return d._meta.support;
}

function addSupportTicket(ticket){
  const s = ensureSupport();
  const t = {
    id: String(Date.now()) + '_' + Math.random().toString(16).slice(2),
    ts: now(),
    siteKey: normalizeSiteKey(ticket && ticket.siteKey),
    email: String(ticket && ticket.email || '').trim().toLowerCase(),
    customerId: String(ticket && ticket.customerId || '').trim(),
    subject: String(ticket && ticket.subject || '').trim(),
    // Legacy top-level fields kept for compatibility
    message: String(ticket && ticket.message || '').trim(),
    attachmentUrl: String(ticket && ticket.attachmentUrl || '').trim(),
    // New: chat-style message list (customer + staff)
    messages: [],
    status: String(ticket && ticket.status || 'open')
  };
  // Seed first message (customer)
  if(t.message || t.attachmentUrl){
    t.messages.push({
      id: String(Date.now()) + '_' + Math.random().toString(16).slice(2),
      ts: t.ts,
      from: 'customer',
      text: t.message || '',
      attachmentUrl: t.attachmentUrl || ''
    });
  }
  s.tickets.push(t);
  scheduleSave();
  try{ events.emit('support', { type:'support', ticket: t }); }catch(_e){}
  return t;
}

function getSupportTicket(id){
  const s = ensureSupport();
  const tid = String(id||'').trim();
  return s.tickets.find(x => x.id === tid) || null;
}

function addSupportMessage(id, msg){
  const t = getSupportTicket(id);
  if(!t) return null;
  t.messages = Array.isArray(t.messages) ? t.messages : [];
  const m = {
    id: String(Date.now()) + '_' + Math.random().toString(16).slice(2),
    ts: now(),
    from: String(msg && msg.from || 'staff'),
    by: String(msg && msg.by || ''),
    byRole: String(msg && msg.byRole || ''),
    text: String(msg && msg.text || '').trim(),
    attachmentUrl: String(msg && msg.attachmentUrl || '').trim()
  };
  if(!m.text && !m.attachmentUrl) return t;
  t.messages.push(m);
  t.updatedAt = m.ts;
  scheduleSave();
  try{ events.emit('support', { type:'support_message', ticketId: t.id, message: m }); }catch(_e){}
  return { ticket: t, message: m };
}

function listSupportTickets(limit=2000){
  const s = ensureSupport();
  return s.tickets.slice(-Math.max(1, Math.min(limit, 5000)));
}

function setSupportTicketStatus(id, status){
  const s = ensureSupport();
  const tid = String(id||'').trim();
  const st = String(status||'open').trim();
  const t = s.tickets.find(x => x.id === tid);
  if(!t) return null;
  t.status = st;
  t.updatedAt = now();
  scheduleSave();
  return t;
}

// -------- Manual bank transfer orders --------
function ensureBankTransfers(siteKey){
  const site = ensureSite(siteKey);
  site.bankTransfers = site.bankTransfers || { orders: {} };
  site.bankTransfers.orders = site.bankTransfers.orders || {};
  return site.bankTransfers;
}

function createBankTransferOrder(siteKey, order){
  const bt = ensureBankTransfers(siteKey);
  const id = String(order && order.id || '').trim() || (String(Date.now()) + '_' + Math.random().toString(16).slice(2));
  bt.orders[id] = {
    id,
    createdAt: now(),
    status: 'pending', // pending|paid|rejected
    customerId: String(order && order.customerId || '').trim(),
    email: String(order && order.email || '').trim().toLowerCase(),
    credits: Number(order && order.credits || 0),
    amount: Number(order && order.amount || 0),
    currency: String(order && order.currency || 'huf').toLowerCase(),
    reference: String(order && order.reference || '').trim() || ('DS-' + id.replace(/[^a-z0-9]/ig,'').slice(-10).toUpperCase()),
    note: String(order && order.note || '').trim()
  };
  scheduleSave();
  return bt.orders[id];
}

function getBankTransferOrder(siteKey, id){
  const bt = ensureBankTransfers(siteKey);
  const oid = String(id||'').trim();
  return bt.orders[oid] || null;
}

function markBankTransferPaid(siteKey, id, byRole='staff'){
  const bt = ensureBankTransfers(siteKey);
  const oid = String(id||'').trim();
  const o = bt.orders[oid];
  if(!o) return null;
  o.status = 'paid';
  o.paidAt = now();
  o.paidByRole = String(byRole||'staff');
  scheduleSave();
  return o;
}

// Find a customer by email (case-insensitive)
function findCustomerByEmail(siteKey, email){
  const site = ensureSite(siteKey);
  const e = String(email||'').trim().toLowerCase();
  if(!e) return null;
  const ids = Object.keys(site.customers || {});
  for(const id of ids){
    const c = site.customers[id];
    if(c && String(c.email||'').trim().toLowerCase() === e) return c;
  }
  return null;
}

// -------- SumUp checkout tracking (for idempotent credit grants) --------
function ensureSumup(siteKey){
  const site = ensureSite(siteKey);
  site.sumup = site.sumup || { checkouts: {} };
  site.sumup.checkouts = site.sumup.checkouts || {};
  return site.sumup;
}

function upsertSumupCheckout(siteKey, checkout){
  const s = ensureSumup(siteKey);
  const id = String(checkout && checkout.id || checkout && checkout.checkoutId || '').trim();
  if(!id) throw new Error('checkout_id_required');
  s.checkouts[id] = { ...(s.checkouts[id]||{}), ...checkout, id };
  scheduleSave();
  return s.checkouts[id];
}

function getSumupCheckout(siteKey, checkoutId){
  const s = ensureSumup(siteKey);
  const id = String(checkoutId||'').trim();
  if(!id) return null;
  return s.checkouts[id] || null;
}

function markSumupPaid(siteKey, checkoutId, paidAt){
  const c = getSumupCheckout(siteKey, checkoutId);
  if(!c) return null;
  c.status = 'PAID';
  c.paidAt = Number(paidAt||now());
  scheduleSave();
  try{
    events.emit('payment', { type:'payment', provider:'sumup', siteKey: normalizeSiteKey(siteKey), checkoutId: String(checkoutId), status:'PAID', paidAt: c.paidAt, customerId: c.customerId||'' });
  }catch(_e){}
  return c;
}



// -------- Account deletion --------
function deleteCustomer(siteKey, customerId){
  const site = ensureSite(siteKey);
  const cid = String(customerId||'').trim();
  if(!cid) throw new Error('customerId_required');

  const c = site.customers && site.customers[cid];
  if(!c) return { ok:false, deleted:false };

  // Remove conversations + messages belonging to this customer
  const convIds = [];
  for(const [id, conv] of Object.entries(site.conversations||{})){
    if(String(conv.customerId||'') === cid){
      convIds.push(id);
      delete site.conversations[id];
    }
  }
  for(const id of convIds){
    delete (site.messages||{})[id];
    delete (site.pendingReplies||{})[id];
  }

  // Remove notes for this customer
  for(const [nid, note] of Object.entries(site.notes||{})){
    if(String(note.customerId||'') === cid) delete site.notes[nid];
  }

  // Remove auth user mapping if exists (email based)
  try{
    const email = String(c.email||'').trim().toLowerCase();
    // Remove from marketing list too
    try{
      if(Array.isArray(site.marketingEmails)) site.marketingEmails = site.marketingEmails.filter(e=>e!==email);
    }catch(_e){}

    if(email && site.authUsers){
      for(const [uid, u] of Object.entries(site.authUsers)){
        if(String(u.email||'').trim().toLowerCase() === email) delete site.authUsers[uid];
      }
    }
  }catch(_e){}

  delete site.customers[cid];
  scheduleSave();
  try{ events.emit('customer', { type:'customer_deleted', siteKey: normalizeSiteKey(siteKey), customerId: cid }); }catch(_e){}
  return { ok:true, deleted:true, customerId: cid };
}

function deleteSupportTicketsByEmail(siteKey, email){
  const s = ensureSupport();
  const sk = normalizeSiteKey(siteKey);
  const em = String(email||'').trim().toLowerCase();
  if(!em) return 0;
  const before = s.tickets.length;
  s.tickets = s.tickets.filter(t => !(String(t.siteKey||'')===sk && String(t.email||'').trim().toLowerCase()===em));
  const removed = before - s.tickets.length;
  if(removed>0) scheduleSave();
  return removed;
}


// -------- CEO / analytics helpers --------
function getSiteConfig(siteKey){
  const site = ensureSite(siteKey);
  site.config = site.config || {};
  // Ensure defaults even for older db.json
  site.config.siteKey = site.config.siteKey || normalizeSiteKey(siteKey);
  site.config.brandName = site.config.brandName || site.config.siteKey;
  if(site.config.openaiEnabled == null) site.config.openaiEnabled = true;
  site.config.currency = site.config.currency || 'huf';
  site.config.timezone = site.config.timezone || 'Europe/Budapest';
  site.config.locale = site.config.locale || 'hu';
  site.config.formality = site.config.formality || 'tegez';
  site.config.aiTone = site.config.aiTone || 'romantic';
  site.config.aiCtaStrength = site.config.aiCtaStrength || 'medium';
  if(site.config.emojiLevel == null) site.config.emojiLevel = 1;
  site.config.packages = Array.isArray(site.config.packages) ? site.config.packages : [];
  return site.config;
}

function setSiteConfig(siteKey, patch){
  const site = ensureSite(siteKey);
  const cur = getSiteConfig(siteKey);
  const next = { ...cur, ...(patch||{}) };
  // Normalize
  if(next.openaiEnabled == null) next.openaiEnabled = true;
  next.currency = String(next.currency || 'huf').toLowerCase();
  next.locale = String(next.locale || 'hu').toLowerCase();
  next.formality = (String(next.formality||'tegez').toLowerCase()==='magaz') ? 'magaz' : 'tegez';
  next.aiTone = String(next.aiTone||'romantic').toLowerCase();
  next.aiCtaStrength = String(next.aiCtaStrength||'medium').toLowerCase();
  next.emojiLevel = Math.max(0, Math.min(3, Number(next.emojiLevel||0)));
  next.packages = Array.isArray(next.packages) ? next.packages : [];
  site.config = next;
  scheduleSave();
  try{ events.emit('internal', { type:'site_config', siteKey: normalizeSiteKey(siteKey), ts: now(), config: { ...next } }); }catch(_e){}
  return next;
}

function addCreditLedgerEntry(siteKey, entry){
  const site = ensureSite(siteKey);
  site.creditLedger = Array.isArray(site.creditLedger) ? site.creditLedger : [];
  const e = {
    id: String(entry && entry.id || crypto.randomUUID ? crypto.randomUUID() : (String(Date.now())+'_'+Math.random().toString(16).slice(2))),
    ts: Number(entry && entry.ts || now()),
    siteKey: normalizeSiteKey(siteKey),
    customerId: String(entry && entry.customerId || ''),
    type: String(entry && entry.type || 'unknown'),
    credits: Number(entry && entry.credits || 0),
    money: (entry && entry.money != null) ? Number(entry.money) : null,
    currency: (entry && entry.currency) ? String(entry.currency).toLowerCase() : null,
    provider: (entry && entry.provider) ? String(entry.provider) : null,
    meta: entry && entry.meta ? entry.meta : null
  };
  site.creditLedger.push(e);
  // Keep last ~50k entries per site (sane upper bound)
  if(site.creditLedger.length > 50000) site.creditLedger = site.creditLedger.slice(-50000);
  scheduleSave();
  try{ events.emit('credits', e); }catch(_e){}
  return e;
}

function listCustomerLedger(siteKey, customerId, limit=200){
  const site = ensureSite(siteKey);
  const cid = String(customerId||'').trim();
  if(!cid) return [];
  const led = Array.isArray(site.creditLedger) ? site.creditLedger : [];
  const out = led.filter(x => String(x.customerId||'') === cid);
  out.sort((a,b)=> (b.ts||0)-(a.ts||0));
  return out.slice(0, Math.max(1, Math.min(1000, Number(limit||200))));
}

function addIpEvent(siteKey, customerId, ip, ua, event){
  const site = ensureSite(siteKey);
  site.ipLog = Array.isArray(site.ipLog) ? site.ipLog : [];
  const e = { ts: now(), siteKey: normalizeSiteKey(siteKey), customerId: String(customerId||''), ip: String(ip||''), ua: String(ua||''), event: String(event||'') };
  site.ipLog.push(e);
  if(site.ipLog.length > 50000) site.ipLog = site.ipLog.slice(-50000);
  scheduleSave();
  return e;
}

function addRiskFlag(siteKey, customerId, kind, score=1, detail=''){
  const site = ensureSite(siteKey);
  site.riskFlags = Array.isArray(site.riskFlags) ? site.riskFlags : [];
  const e = { ts: now(), siteKey: normalizeSiteKey(siteKey), customerId: String(customerId||''), kind: String(kind||'risk'), score: Number(score||1), detail: String(detail||'') };
  site.riskFlags.push(e);
  if(site.riskFlags.length > 20000) site.riskFlags = site.riskFlags.slice(-20000);
  scheduleSave();
  return e;
}

function pingSession(siteKey, customerId, ip, ua){
  const site = ensureSite(siteKey);
  site.sessions = site.sessions || {};
  const cid = String(customerId||'').trim();
  if(!cid) return null;
  site.sessions[cid] = { lastSeenAt: now(), ip: String(ip||''), ua: String(ua||'') };
  // Also update customer lastActivity for convenient UI
  try{
    const c = site.customers && site.customers[cid];
    if(c){
      c.lastActivityAt = now();
      c.lastIp = String(ip||'');
    }
  }catch(_e){}
  scheduleSave();
  return site.sessions[cid];
}

function listOnlineCustomers(siteKey, withinMs=2*60*1000){
  const site = ensureSite(siteKey);
  const since = now() - Number(withinMs||0);
  const sessions = site.sessions || {};
  const out = [];
  for(const [cid, s] of Object.entries(sessions)){
    if(!s) continue;
    const last = Number(s.lastSeenAt||0);
    if(last >= since) out.push({ customerId: cid, lastSeenAt: last, ip: s.ip||'', ua: s.ua||'' });
  }
  out.sort((a,b)=> (b.lastSeenAt-a.lastSeenAt));
  return out;
}

function computeSiteStats(siteKey, opts={}){
  const site = ensureSite(siteKey);
  const nowTs = now();
  const dayMs = 24*60*60*1000;

  const from = Number(opts.from || (nowTs - 30*dayMs));
  const to = Number(opts.to || nowTs);

  // Revenue from SumUp checkouts + bank transfer orders
  const sumup = ensureSumup(siteKey);
  const checkouts = Object.values(sumup.checkouts||{});
  const bt = ensureBankTransfers(siteKey);
  const orders = Object.values(bt.orders||{});

  const paidCheckouts = checkouts.filter(c => String(c.status||'').toUpperCase()==='PAID' && Number(c.paidAt||0) >= from && Number(c.paidAt||0) <= to);
  const paidOrders = orders.filter(o => String(o.status||'').toLowerCase()==='paid' && Number(o.paidAt||0) >= from && Number(o.paidAt||0) <= to);

  const revenueByCurrency = {};
  for(const c of paidCheckouts){
    const cur = String(c.currency||'').toLowerCase() || 'huf';
    revenueByCurrency[cur] = (revenueByCurrency[cur]||0) + Number(c.amount||0);
  }
  for(const o of paidOrders){
    const cur = String(o.currency||'').toLowerCase() || 'huf';
    revenueByCurrency[cur] = (revenueByCurrency[cur]||0) + Number(o.amount||0);
  }

  const customers = Object.values(site.customers||{});
  const payingCustomers = customers.filter(c => Number(c.credits||0) > 0);
  const totalCustomers = customers.length;

  const online = listOnlineCustomers(siteKey, Number(opts.onlineWithinMs|| (2*60*1000)));

  return {
    siteKey: normalizeSiteKey(siteKey),
    totals: {
      customers: totalCustomers,
      payingCustomers: payingCustomers.length,
      onlineNow: online.length
    },
    revenueByCurrency,
    recent: {
      paidSumup: paidCheckouts.slice(-50).sort((a,b)=> (b.paidAt||0)-(a.paidAt||0)).slice(0,50),
      paidBank: paidOrders.slice(-50).sort((a,b)=> (b.paidAt||0)-(a.paidAt||0)).slice(0,50)
    }
  };
}

module.exports = {
  events,
  listSites,
  addSite,
  deleteSite,
  getGlobalTraining,
  setGlobalTraining,
  listInternalMessages,
  addInternalMessage,
  getGlobalRules,
  setGlobalRules,
  DB_PATH,
  loadDb,
  getDb,
  ensureSite,
  getSiteConfig,
  setSiteConfig,
  addCreditLedgerEntry,
  listCustomerLedger,
  addIpEvent,
  addRiskFlag,
  pingSession,
  listOnlineCustomers,
  computeSiteStats,
  schedulePendingReply,
  popDuePendingReplies,
  upsertCustomer,
  setCustomerPromo,
  getCustomer,
  upsertProfile,
  getProfile,
  listProfiles,
  makeConversationId,
  ensureConversation,
  getConversationById,
  listThreads,
  addMessage,
  getMessages,
  noteList,
  addNote,
  setConversationMemory,
  adjustCredits,
  upsertSumupCheckout,
  getSumupCheckout,
  markSumupPaid,
  setCustomerSuspended,
  incMinorStrike,
  registerAuthUser,
  loginAuthUser,
  addSupportTicket,
  getSupportTicket,
  addSupportMessage,
  listSupportTickets,
  setSupportTicketStatus,
  createBankTransferOrder,
  getBankTransferOrder,
  markBankTransferPaid,
  findCustomerByEmail,
  addMarketingEmails,
  listAllEmails,
  deleteCustomer,
  deleteSupportTicketsByEmail
};