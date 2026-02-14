const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

// Simple process-wide event bus for near real-time UIs (Aenix audit, internal chat, etc.)
// NOTE: This is in-memory. It works for a single Render instance.
// If you ever scale to multiple instances, consider Redis/pubsub.
const events = new EventEmitter();

const DEFAULT_DB_PATH = (fs.existsSync('/var/data') ? path.join('/var/data','db.json') : path.join(__dirname, '..', '..', 'data', 'db.json'));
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


// -------- AI Control (Aenix automation) --------
function getAiControl(){
  const d = getDb();
  d._meta = d._meta || { createdAt: now(), updatedAt: now() };
  d._meta.aiControl = d._meta.aiControl || {
    enabled: false,
    supportAuto: false,
    emailAuto: false,
    campaignAuto: false,
    reportAuto: false,
    reportEmail: '',
    updatedAt: 0,
    updatedBy: '',
    logs: [],
    lastKeys: {} // de-dupe keys for scheduled actions
  };
  // Keep logs bounded
  d._meta.aiControl.logs = Array.isArray(d._meta.aiControl.logs) ? d._meta.aiControl.logs : [];
  if(d._meta.aiControl.logs.length > 400) d._meta.aiControl.logs = d._meta.aiControl.logs.slice(-400);
  d._meta.aiControl.lastKeys = d._meta.aiControl.lastKeys && typeof d._meta.aiControl.lastKeys === 'object' ? d._meta.aiControl.lastKeys : {};
  return d._meta.aiControl;
}

function setAiControl(patch, updatedBy){
  const ctl = getAiControl();
  const p = patch && typeof patch === 'object' ? patch : {};
  if('enabled' in p) ctl.enabled = !!p.enabled;
  if('supportAuto' in p) ctl.supportAuto = !!p.supportAuto;
  if('emailAuto' in p) ctl.emailAuto = !!p.emailAuto;
  if('campaignAuto' in p) ctl.campaignAuto = !!p.campaignAuto;
  if('reportAuto' in p) ctl.reportAuto = !!p.reportAuto;
  if('reportEmail' in p) ctl.reportEmail = String(p.reportEmail || '').trim().toLowerCase();
  ctl.updatedAt = now();
  ctl.updatedBy = String(updatedBy || '');
  scheduleSave();
  try{ events.emit('internal', { type:'ai_control', ts: now(), by: ctl.updatedBy, patch: { enabled: ctl.enabled, supportAuto: ctl.supportAuto, emailAuto: ctl.emailAuto, campaignAuto: ctl.campaignAuto } }); }catch(_e){}
  return ctl;
}

function addAiLog(entry){
  const ctl = getAiControl();
  const e = entry && typeof entry === 'object' ? entry : { message: String(entry||'') };
  const row = {
    ts: now(),
    type: String(e.type || 'info'),
    siteKey: String(e.siteKey || ''),
    message: String(e.message || ''),
    data: e.data ?? null
  };
  ctl.logs.push(row);
  if(ctl.logs.length > 400) ctl.logs = ctl.logs.slice(-400);
  scheduleSave();
  try{ events.emit('internal', { type:'ai_log', ts: row.ts, row }); }catch(_e){}
  return row;
}

function listAiLogs(limit=100){
  const ctl = getAiControl();
  const n = Math.max(1, Math.min(400, Number(limit)||100));
  return ctl.logs.slice(-n).reverse();
}

function getAiLastKey(key){
  const ctl = getAiControl();
  return ctl.lastKeys[String(key||'')] || 0;
}
function setAiLastKey(key, ts){
  const ctl = getAiControl();
  ctl.lastKeys[String(key||'')] = Number(ts||now());
  scheduleSave();
  return ctl.lastKeys[String(key||'')];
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
    settings: {
      aiEnabled: true,
      currency: 'huf',
      packages: [
        { credits: 100, price: 500 },
        { credits: 200, price: 900 },
        { credits: 500, price: 2000 },
        { credits: 1500, price: 4700 }
      ],
      tone: 'playful',
      locale: 'hu',
      retention: {
        weeklyGiftEnabled: true,
        weeklyGiftCredits: 100,
        signupGiftCredits: 30,
        signupGiftMsgs: 3
      }
    },
    customers: {},
    profiles: {},
    conversations: {},
    messages: {},
    notes: {},
    pendingReplies: {},
    sumup: { checkouts: {} },
    bank: { orders: {} },
    purchases: { items: [] },      // unified purchase log (sumup + bank + manual)
    creditLedger: { items: [] },   // credit events (earn/spend/adjust)
    sessions: { items: [] },       // online sessions (rolling)
    ip: { logs: {}, index: {} },   // per customer ip logs + ip->customer index
    authUsers: {},
    marketingEmails: [],
    emailTriggers: { items: [] },
    profileTeasers: {}
  };
  // Back-compat if older db.json doesn't have this field
  d.sites[k].pendingReplies = d.sites[k].pendingReplies || {};
  d.sites[k].authUsers = d.sites[k].authUsers || {};
  d.sites[k].emailTriggers = d.sites[k].emailTriggers || { items: [] };
  d.sites[k].profileTeasers = d.sites[k].profileTeasers || {};
  // New fields (CEO features)
  d.sites[k].settings = d.sites[k].settings || { aiEnabled:true, currency:'huf', packages:[], tone:'playful', locale:'hu', retention:{} };
  d.sites[k].bank = d.sites[k].bank || { orders: {} };
  d.sites[k].purchases = d.sites[k].purchases || { items: [] };
  d.sites[k].creditLedger = d.sites[k].creditLedger || { items: [] };
  d.sites[k].sessions = d.sites[k].sessions || { items: [] };
  d.sites[k].ip = d.sites[k].ip || { logs: {}, index: {} };
  d.sites[k].ip.logs = d.sites[k].ip.logs || {};
  d.sites[k].ip.index = d.sites[k].ip.index || {};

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



// -------- Email triggers (félautomatizált időzítés) --------
function getEmailTriggers(siteKey){
  const site = ensureSite(siteKey);
  site.emailTriggers = site.emailTriggers || { items: [] };
  site.emailTriggers.items = Array.isArray(site.emailTriggers.items) ? site.emailTriggers.items : [];
  return site.emailTriggers;
}

function setEmailTriggers(siteKey, triggers){
  const site = ensureSite(siteKey);
  site.emailTriggers = site.emailTriggers || { items: [] };
  site.emailTriggers.items = Array.isArray(triggers && triggers.items) ? triggers.items : (Array.isArray(triggers) ? triggers : []);
  scheduleSave();
  return site.emailTriggers;
}

function getProfileTeaser(siteKey, profileId){
  const site = ensureSite(siteKey);
  site.profileTeasers = site.profileTeasers || {};
  return String(site.profileTeasers[String(profileId||'')] || '');
}

function setProfileTeaser(siteKey, profileId, teaser){
  const site = ensureSite(siteKey);
  site.profileTeasers = site.profileTeasers || {};
  const id = String(profileId||'').trim();
  if(!id) throw new Error('profileId_required');
  site.profileTeasers[id] = String(teaser || '');
  scheduleSave();
  return site.profileTeasers[id];
}

function listProfileTeasers(siteKey){
  const site = ensureSite(siteKey);
  site.profileTeasers = site.profileTeasers || {};
  return site.profileTeasers;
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
  // Optional total paid accumulation
  if(meta && meta.kind === 'purchase'){
    c.totalPaid = Number(c.totalPaid||0) + Number(meta.amount||0);
    c.lastPurchaseAt = now();
  }
  // Credit ledger
  try{
    addCreditLedger(siteKey, {
      customerId: String(customerId||''),
      delta: Number(delta||0),
      balance: Number(c.credits||0) + Number(c.promoCredits||0),
      kind: (meta && meta.kind) ? String(meta.kind) : ((Number(delta||0) < 0) ? 'spend' : 'adjust'),
      reason: String(meta && meta.reason || ''),
      actor: String(meta && meta.actor || '')
    });
  }catch(_e){}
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


function listCustomers(siteKey){
  const site = ensureSite(siteKey);
  return Object.values(site.customers||{}).map(c=>c).sort((a,b)=>String((a.nick||a.email||'')).localeCompare(String((b.nick||b.email||''))));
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

function adjustCredits(siteKey, customerId, delta, meta){
  const c = getCustomer(siteKey, customerId);
  if(!c) throw new Error('customer_not_found');
  c.credits = Math.max(0, Number(c.credits||0) + Number(delta||0));
  c.updatedAt = now();
  // Optional total paid accumulation
  if(meta && meta.kind === 'purchase'){
    c.totalPaid = Number(c.totalPaid||0) + Number(meta.amount||0);
    c.lastPurchaseAt = now();
  }
  // Credit ledger
  try{
    addCreditLedger(siteKey, {
      customerId: String(customerId||''),
      delta: Number(delta||0),
      balance: Number(c.credits||0) + Number(c.promoCredits||0),
      kind: (meta && meta.kind) ? String(meta.kind) : ((Number(delta||0) < 0) ? 'spend' : 'adjust'),
      reason: String(meta && meta.reason || ''),
      actor: String(meta && meta.actor || '')
    });
  }catch(_e){}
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
  // Optional total paid accumulation
  if(meta && meta.kind === 'purchase'){
    c.totalPaid = Number(c.totalPaid||0) + Number(meta.amount||0);
    c.lastPurchaseAt = now();
  }
  // Credit ledger
  try{
    addCreditLedger(siteKey, {
      customerId: String(customerId||''),
      delta: Number(delta||0),
      balance: Number(c.credits||0) + Number(c.promoCredits||0),
      kind: (meta && meta.kind) ? String(meta.kind) : ((Number(delta||0) < 0) ? 'spend' : 'adjust'),
      reason: String(meta && meta.reason || ''),
      actor: String(meta && meta.actor || '')
    });
  }catch(_e){}
  scheduleSave();
  return c;
}

function incMinorStrike(siteKey, customerId){
  const c = getCustomer(siteKey, customerId);
  if(!c) throw new Error('customer_not_found');
  c.minorStrike = Number(c.minorStrike||0) + 1;
  c.updatedAt = now();
  // Optional total paid accumulation
  if(meta && meta.kind === 'purchase'){
    c.totalPaid = Number(c.totalPaid||0) + Number(meta.amount||0);
    c.lastPurchaseAt = now();
  }
  // Credit ledger
  try{
    addCreditLedger(siteKey, {
      customerId: String(customerId||''),
      delta: Number(delta||0),
      balance: Number(c.credits||0) + Number(c.promoCredits||0),
      kind: (meta && meta.kind) ? String(meta.kind) : ((Number(delta||0) < 0) ? 'spend' : 'adjust'),
      reason: String(meta && meta.reason || ''),
      actor: String(meta && meta.actor || '')
    });
  }catch(_e){}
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


// ---------------- CEO / Settings / Ledger / Sessions ----------------
function getSiteSettings(siteKey){
  const site = ensureSite(siteKey);
  site.settings = site.settings || { aiEnabled:true, currency:'huf', packages:[], tone:'playful', locale:'hu', retention:{} };
  return site.settings;
}
function setSiteSettings(siteKey, patch){
  const site = ensureSite(siteKey);
  site.settings = Object.assign({}, getSiteSettings(siteKey), patch || {});
  scheduleSave();
  try{ events.emit('internal', { type:'site_settings', siteKey: normalizeSiteKey(siteKey), ts: now(), settings: site.settings }); }catch(_e){}
  return site.settings;
}

function _pushBounded(arr, item, max=5000){
  arr.push(item);
  if(arr.length > max) arr.splice(0, arr.length-max);
}

function addPurchase(siteKey, purchase){
  const site = ensureSite(siteKey);
  site.purchases = site.purchases || { items: [] };
  const p = Object.assign({
    id: crypto.randomBytes(8).toString('hex'),
    ts: now(),
    status: 'PAID'
  }, purchase || {});
  _pushBounded(site.purchases.items, p, 20000);
  scheduleSave();
  try{ events.emit('internal', { type:'purchase', siteKey: normalizeSiteKey(siteKey), ts: p.ts, purchase: p }); }catch(_e){}
  return p;
}

function addCreditLedger(siteKey, entry){
  const site = ensureSite(siteKey);
  site.creditLedger = site.creditLedger || { items: [] };
  const e = Object.assign({
    id: crypto.randomBytes(8).toString('hex'),
    ts: now()
  }, entry || {});
  _pushBounded(site.creditLedger.items, e, 50000);
  scheduleSave();
  try{ events.emit('credits', Object.assign({ type:'ledger', siteKey: normalizeSiteKey(siteKey) }, e)); }catch(_e){}
  return e;
}

// Track session / online status (rolling list)
function touchSession(siteKey, customerId, meta){
  const site = ensureSite(siteKey);
  site.sessions = site.sessions || { items: [] };
  const cid = String(customerId||'').trim();
  if(!cid) return null;
  const ip = String(meta && meta.ip || '').trim();
  const ua = String(meta && meta.ua || '').slice(0,180);
  const sid = String(meta && meta.sessionId || '') || ('s_' + crypto.createHash('sha1').update(cid + '|' + ua).digest('hex').slice(0,16));
  const nowTs = now();
  const items = site.sessions.items;

  let s = items.find(x=>x && x.sid === sid);
  if(!s){
    s = { sid, customerId: cid, ip, ua, firstSeen: nowTs, lastSeen: nowTs };
    items.push(s);
  }else{
    s.ip = ip || s.ip;
    s.ua = ua || s.ua;
    s.lastSeen = nowTs;
  }
  // Keep list tidy
  const cutoff = nowTs - 7*24*3600*1000;
  site.sessions.items = items.filter(x=>x && Number(x.lastSeen||0) >= cutoff).slice(-20000);
  scheduleSave();

  // also ip log
  if(ip) logIp(siteKey, cid, ip);
  return s;
}

function logIp(siteKey, customerId, ip){
  const site = ensureSite(siteKey);
  site.ip = site.ip || { logs:{}, index:{} };
  const cid = String(customerId||'').trim();
  const ipp = String(ip||'').trim();
  if(!cid || !ipp) return;
  site.ip.logs[cid] = site.ip.logs[cid] || [];
  const arr = site.ip.logs[cid];
  if(!arr.includes(ipp)){
    arr.push(ipp);
    if(arr.length > 50) arr.splice(0, arr.length-50);
  }
  site.ip.index[ipp] = site.ip.index[ipp] || [];
  const idxArr = site.ip.index[ipp];
  if(!idxArr.includes(cid)){
    idxArr.push(cid);
    if(idxArr.length > 200) idxArr.splice(0, idxArr.length-200);
  }
}

// Simple antifraud: multi-account per IP + burst registrations
function listRiskUsers(siteKey){
  const site = ensureSite(siteKey);
  const risks = [];
  const ipIndex = (site.ip && site.ip.index) || {};
  for(const ip of Object.keys(ipIndex)){
    const cids = ipIndex[ip] || [];
    if(cids.length >= 3){
      risks.push({ type:'multi_account_ip', ip, count: cids.length, customerIds: cids.slice(-20) });
    }
  }
  return risks.slice(0, 200);
}

function getCeoSummary(){
  const d = getDb();
  const out = {
    ts: now(),
    sites: [],
    totals: {
      registrations: 0,
      paidUsers: 0,
      onlineUsers: 0,
      revenueByCurrency: {}
    }
  };
  const siteKeys = listSites();
  for(const sk of siteKeys){
    const site = ensureSite(sk);
    const customers = Object.values(site.customers || {});
    const registrations = customers.length;
    const paidUsers = customers.filter(c=>Number(c.credits||0) > 0 || Number(c.totalPaid||0) > 0).length;

    const onlineCut = now() - 2*60*1000;
    const onlineUsers = (site.sessions && site.sessions.items ? site.sessions.items.filter(s=>Number(s.lastSeen||0) >= onlineCut) : [])
      .map(s=>s.customerId);
    const uniqOnline = Array.from(new Set(onlineUsers)).length;

    // revenue: purchases items
    const rev = {};
    const purchases = (site.purchases && site.purchases.items) ? site.purchases.items : [];
    for(const p of purchases){
      if(String(p.status||'').toUpperCase() !== 'PAID') continue;
      const cur = String(p.currency||'').toUpperCase() || 'HUF';
      const amt = Number(p.amount||0);
      if(!rev[cur]) rev[cur]=0;
      rev[cur]+=amt;
      if(!out.totals.revenueByCurrency[cur]) out.totals.revenueByCurrency[cur]=0;
      out.totals.revenueByCurrency[cur]+=amt;
    }

    out.sites.push({ siteKey: sk, registrations, paidUsers, onlineUsers: uniqOnline, revenueByCurrency: rev, aiEnabled: !!getSiteSettings(sk).aiEnabled, currency: String(getSiteSettings(sk).currency||'huf').toUpperCase() });
    out.totals.registrations += registrations;
    out.totals.paidUsers += paidUsers;
    out.totals.onlineUsers += uniqOnline;
  }
  return out;
}

function listPurchases(siteKey, opts){
  const site = ensureSite(siteKey);
  const items = (site.purchases && site.purchases.items) ? site.purchases.items.slice() : [];
  const o = opts || {};
  const customerId = o.customerId ? String(o.customerId) : '';
  const status = o.status ? String(o.status).toUpperCase() : '';
  const filtered = items.filter(p=>{
    if(customerId && String(p.customerId||'') !== customerId) return false;
    if(status && String(p.status||'').toUpperCase() !== status) return false;
    return true;
  });
  return filtered.reverse().slice(0, Number(o.limit||200));
}
function listCreditLedger(siteKey, opts){
  const site = ensureSite(siteKey);
  const items = (site.creditLedger && site.creditLedger.items) ? site.creditLedger.items.slice() : [];
  const o = opts || {};
  const customerId = o.customerId ? String(o.customerId) : '';
  const filtered = items.filter(e=>{
    if(customerId && String(e.customerId||'') !== customerId) return false;
    return true;
  });
  return filtered.reverse().slice(0, Number(o.limit||300));
}
function listOnline(siteKey, windowMs=2*60*1000){
  const site = ensureSite(siteKey);
  const cut = now() - Number(windowMs||0);
  const items = (site.sessions && site.sessions.items) ? site.sessions.items.filter(s=>Number(s.lastSeen||0) >= cut) : [];
  const byCid = {};
  for(const s of items){
    byCid[s.customerId] = byCid[s.customerId] || s;
    if(Number(s.lastSeen||0) > Number(byCid[s.customerId].lastSeen||0)) byCid[s.customerId]=s;
  }
  return Object.values(byCid).sort((a,b)=>Number(b.lastSeen||0)-Number(a.lastSeen||0)).slice(0,500);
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
  deleteSupportTicketsByEmail,
  getEmailTriggers,
  setEmailTriggers,
  getProfileTeaser,
  setProfileTeaser,
  listProfileTeasers
,
  getSiteSettings,
  setSiteSettings,
  addPurchase,
  addCreditLedger,
  touchSession,
  logIp,
  listRiskUsers,
  getCeoSummary,
  listPurchases,
  listCreditLedger,
  listOnline,
  getAiControl,
  setAiControl,
  addAiLog,
  listAiLogs,
  getAiLastKey,
  setAiLastKey,
  listCustomers
};