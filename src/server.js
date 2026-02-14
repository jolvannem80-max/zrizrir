require('dotenv').config();

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { nanoid } = require('nanoid');
const { OAuth2Client } = require('google-auth-library');

const {
  events,
  loadDb,
  listSites,
  addSite,
  deleteSite,
  getGlobalRules,
  setGlobalRules,
  getGlobalTraining,
  setGlobalTraining,
  ensureSite,
  upsertCustomer,
  getCustomer,
  listCustomers,
  upsertProfile,
  getProfile,
  listProfiles,
  ensureConversation,
  makeConversationId,
  getConversationById,
  listThreads,
  addMessage,
  getMessages,
  schedulePendingReply,
  popDuePendingReplies,
  setConversationMemory,
  adjustCredits,
  upsertSumupCheckout,
  getSumupCheckout,
  markSumupPaid,
  noteList,
  addNote,
  setCustomerPromo,
  setCustomerSuspended,
  incMinorStrike,
  listInternalMessages,
  addInternalMessage,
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
  getAiControl,
  setAiControl,
  addAiLog,
  listAiLogs,
  getAiLastKey,
  setAiLastKey,
  addPurchase,
  addCreditLedger,
  touchSession,
  listRiskUsers,
  getCeoSummary,
  listPurchases,
  listCreditLedger,
  listOnline
} = require('./lib/store');

const {
  moderateInputs,
  generateProfileReply,
  extractMemoryFacts,
  summarizeIfNeeded
} = require('./lib/ai');

const nodemailer = require('nodemailer');


const app = express();

// --- Staff auth (ADMIN/SUPERVISOR) ---
function signStaffToken(payload){
  const header = { alg:'HS256', typ:'JWT' };
  const secret = authSecret();
  const encodedHeader = b64urlEncode(JSON.stringify(header));
  const encodedPayload = b64urlEncode(JSON.stringify(payload));
  const body = `${encodedHeader}.${encodedPayload}`;
  const sig = b64urlEncode(hmacSha256(body, secret));
  return `${body}.${sig}`;
}

function verifyStaffToken(token){
  try{
    const parts = String(token||'').split('.');
    if(parts.length !== 3) return null;
    const [h,p,sig] = parts;
    const body = `${h}.${p}`;
    const secret = authSecret();
    const expected = b64urlEncode(hmacSha256(body, secret));
    if(!constantTimeEq(expected, sig)) return null;
    const payload = JSON.parse(b64urlDecode(p));
    const exp = Number(payload && payload.exp);
    if(exp && (Date.now()/1000) > exp) return null;
    return payload;
  }catch(_e){
    return null;
  }
}

function authFromReq(req){
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(.+)$/i);
  const token = m ? m[1] : (req.query.token ? String(req.query.token) : '');
  if(!token) return null;
  return verifyStaffToken(token);
}
function requireRole(roles){
  return (req, res, next) => {
    const s = authFromReq(req);
    if(!s || !roles.includes(s.role)) return res.status(401).json({ ok:false, error:'unauthorized' });
    req.mod = s;
    req.user = s; // compat
    next();
  };
}

const requireAdmin = requireRole(['admin']);
const requireSupervisor = requireRole(['admin','supervisor']);




const BUILD_ID = 'render-fix-2026-02-09-10-15';
console.log('[BOOT] Starting backend build:', BUILD_ID);


// --- Anecta (Aenix AI assistant) ---
const _anectaLog = [];
const _anectaChats = new Map(); // key: user email -> [{role,content}]

// Persistent Anecta memory (admin-only, isolated per staff email)
const ANECTA_MEM_FILE = process.env.ANECTA_MEM_FILE || path.join(__dirname, '..', 'lib', 'anecta_memory.jsonl');

function appendAnectaMemory(key, role, content){
  try{
    const line = JSON.stringify({ ts: now(), key, role, content: String(content||'') }) + "\n";
    fs.mkdirSync(path.dirname(ANECTA_MEM_FILE), { recursive:true });
    fs.appendFileSync(ANECTA_MEM_FILE, line, 'utf8');
  }catch(e){ /* ignore */ }
}

function loadAnectaMemory(key, limit=80){
  try{
    if(!fs.existsSync(ANECTA_MEM_FILE)) return [];
    const lines = fs.readFileSync(ANECTA_MEM_FILE, 'utf8').trim().split(/\n+/).slice(-5000);
    const out=[];
    for(const ln of lines){
      try{
        const o = JSON.parse(ln);
        if(o && o.key===key && o.role && typeof o.content==='string'){
          out.push({ role:o.role, content:o.content });
        }
      }catch(_e){}
    }
    return out.slice(-limit);
  }catch(e){ return []; }
}

function anectaLog(entry){
  _anectaLog.push({ ts: now(), ...entry });
  if(_anectaLog.length > 250) _anectaLog.splice(0, _anectaLog.length-250);
}
function anectaKey(req){
  const u = authFromReq(req);
  return (u && u.email) ? String(u.email).toLowerCase() : 'unknown';
}

const PORT = process.env.PORT || 3000;
const MESSAGE_COST = Number(process.env.MESSAGE_COST || 10);
const AI_REPLY_DELAY_MS = Number(process.env.AI_REPLY_DELAY_MS || 60_000);

// Per-site AI reply delay helper.
// Supports a few possible settings shapes, falls back to env.
function aiDelayMsForSite(siteKey){
  try{
    const st = getSiteSettings(siteKey) || {};
    // Common fields
    const direct = st.aiDelayMs ?? st.aiReplyDelayMs ?? (st.ai && (st.ai.delayMs ?? st.ai.replyDelayMs));
    if(Number.isFinite(Number(direct))) return Number(direct);
    const sec = st.aiDelaySeconds ?? st.aiReplyDelaySeconds ?? (st.ai && (st.ai.delaySeconds ?? st.ai.replyDelaySeconds));
    if(Number.isFinite(Number(sec))) return Number(sec) * 1000;
    const min = st.aiDelayMinutes ?? (st.ai && (st.ai.delayMinutes));
    if(Number.isFinite(Number(min))) return Number(min) * 60_000;
  }catch(_e){}
  return AI_REPLY_DELAY_MS;
}


function now(){ return Date.now(); }

function totalCredits(c){
  const paid = Number(c && c.credits || 0);
  const promo = Number(c && c.promoCredits || 0);
  return paid + promo;
}

function grantPromoIfNeeded(siteKey, customerId){
  const c = getCustomer(siteKey, customerId);
  if(!c) return null;

  const already = Number(c.promoGrantedAt||0) > 0;
  if(already) return c;

  // Ne adjunk promót az admin seed accountnak
  try{
    const nickLc = String(c.nick||'').toLowerCase();
    const emailLc = String(c.email||'').toLowerCase();
    const isAdminCustomer = (nickLc && nickLc === String(process.env.ADMIN_NICK||'admin').toLowerCase())
      || (emailLc && emailLc === String(process.env.ADMIN_EMAIL||'admin@local').toLowerCase());
    if(isAdminCustomer) return c;
  }catch(_e){}

  // Ajándék: site beállítás alapján
  try{
    const st = getSiteSettings(siteKey);
    const promoC = Number(st && st.retention && st.retention.signupGiftCredits || 30);
    const promoM = Number(st && st.retention && st.retention.signupGiftMsgs || 3);
    setCustomerPromo(siteKey, customerId, { promoCredits: promoC, promoMsgsLeft: promoM, promoGrantedAt: now() });
  }catch(_e){}
  return getCustomer(siteKey, customerId) || c;
}


function spendMessageCredits(siteKey, customerId, cost){
  const c = getCustomer(siteKey, customerId);
  if(!c) throw new Error('not_found');

  const promoCredits = Number(c.promoCredits||0);
  const promoMsgsLeft = Number(c.promoMsgsLeft||0);

  // Először a promo kreditet használjuk (max 3 üzenet)
  if(promoMsgsLeft > 0 && promoCredits >= cost){
    const nextMsgs = promoMsgsLeft - 1;
    const nextPromo = Math.max(0, promoCredits - cost);
    setCustomerPromo(siteKey, customerId, {
      promoCredits: (nextMsgs <= 0) ? 0 : nextPromo,
      promoMsgsLeft: Math.max(0, nextMsgs)
    });
    return totalCredits(getCustomer(siteKey, customerId));
  }

  // Utána a vásárolt (normál) kreditet vonjuk
  adjustCredits(siteKey, customerId, -cost);
  return totalCredits(getCustomer(siteKey, customerId));
}

// --- CORS ---
const corsOrigins = (process.env.CORS_ORIGINS || '').split(',').map(s=>s.trim()).filter(Boolean);
app.use(cors({
  origin: function(origin, cb){
    // Allow same-origin/non-browser clients
    if(!origin) return cb(null, true);

    // If no allowlist configured, allow all origins (simple + easiest for multi-site setup)
    if(!corsOrigins.length) return cb(null, true);

    // Support wildcard
    if(corsOrigins.includes('*')) return cb(null, true);

    // Exact match allowlist
    if(corsOrigins.includes(origin)) return cb(null, true);

    // Helpful defaults for this project (Netlify frontends)
    try{
      const u = new URL(origin);
      if(u.hostname.endsWith('.netlify.app')) return cb(null, true);
      // Allow Hungarian custom domains (multi-site dating frontends)
      if(u.hostname.endsWith('.hu')) return cb(null, true);
    }catch(_e){}

    return cb(null, false);
  },
  credentials: true
}));

// JSON for the rest
app.use(express.json({ limit: '2mb' }));

// --- Static uploads ---
const uploadsDir = process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');
const profilesDir = process.env.PROFILES_DIR || path.join(__dirname, 'profiles');
fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', express.static(uploadsDir, { maxAge: '7d' }));

// Serve profile images if the profiles directory is present (put your profiles folder here or set PROFILES_DIR)
if(fs.existsSync(profilesDir)){
  app.use('/profiles', express.static(profilesDir, { maxAge: '7d' }));
}


// --- Upload endpoint (ForroRandi frontend uses /api/upload) ---
const upload = multer({ dest: uploadsDir, limits: { fileSize: 7 * 1024 * 1024 } });
app.post('/api/upload', upload.single('file'), (req, res) => {
  try{
    if(!req.file) return res.status(400).json({ ok:false, error:'no_file' });
    const ext = path.extname(req.file.originalname || '').slice(0, 10);
    const newName = nanoid(12) + (ext || '');
    const newPath = path.join(uploadsDir, newName);
    fs.renameSync(req.file.path, newPath);

    const base = process.env.PUBLIC_BASE_URL
      ? String(process.env.PUBLIC_BASE_URL).replace(/\/+$/,'')
      : `${req.protocol}://${req.get('host')}`;

    return res.json({ ok:true, url: `${base}/uploads/${encodeURIComponent(newName)}` });
  }catch(e){
    return res.status(500).json({ ok:false, error:'upload_failed' });
  }
});

// --- Health ---
app.get('/', (req, res) => {
  // Render healthcheck hits / with a Go client. Always reply fast.
  res.status(200).send('OK');
});
app.get('/health', (req, res) => res.json({ ok:true, ts: now(), build: BUILD_ID }));
app.get('/version', (req, res) => res.json({ ok:true, build: BUILD_ID }));

// --- Auth endpoints expected by SzerelmesSzívek frontend ---
app.post('/v1/auth/register', (req, res) => {
  try{
    const siteKey = siteKeyFromReq(req);
    const { email, password, nickname } = req.body || {};
    const c = registerAuthUser(siteKey, email, password, nickname);
    const token = signCustomerToken({ siteKey, customerId: c.id, email: String(c.email||'').toLowerCase(), exp: now() + 1000*60*60*24*30 }); // 30 days
    return res.json({
      ok: true,
      token,
      credits: totalCredits(c),
      promoCredits: Number(c.promoCredits||0),
      promoMsgsLeft: Number(c.promoMsgsLeft||0),
      user: { id: c.id, nickname: c.nick || 'Felhasználó' }
    });
  }catch(e){
    const msg = e && e.message ? e.message : 'bad_request';
    const status = (msg === 'email_exists') ? 409 : 400;
    return res.status(status).json({ ok:false, error: msg });
  }
});

app.post('/v1/auth/login', (req, res) => {
  try{
    const siteKey = siteKeyFromReq(req);
    const { email, password } = req.body || {};
    const c = loginAuthUser(siteKey, email, password);
    const token = signCustomerToken({ siteKey, customerId: c.id, email: String(c.email||'').toLowerCase(), exp: now() + 1000*60*60*24*30 });
    return res.json({
      ok: true,
      token,
      credits: totalCredits(c),
      promoCredits: Number(c.promoCredits||0),
      promoMsgsLeft: Number(c.promoMsgsLeft||0),
      user: { id: c.id, nickname: c.nick || 'Felhasználó' }
    });
  }catch(e){
    const msg = e && e.message ? e.message : 'bad_request';
    const status = (msg === 'invalid_credentials' || msg === 'not_found') ? 401 : 400;
    return res.status(status).json({ ok:false, error: msg });
  }
});

app.post('/v1/auth/google', async (req, res) => {
  try{
    const siteKey = siteKeyFromReq(req);
    const { credential, nick, dob, gender, photoData } = req.body || {};
    const tokenStr = String(credential||'').trim();
    if(!tokenStr) return res.status(400).json({ ok:false, error:'missing_credential' });

    const client = getGoogleClient();
    const ticket = await client.verifyIdToken({ idToken: tokenStr, audience: String(process.env.GOOGLE_CLIENT_ID||'').trim() });
    const payload = ticket.getPayload() || {};
    const email = String(payload.email||'').trim().toLowerCase();
    if(!email) return res.status(400).json({ ok:false, error:'missing_email' });

    const existing = findCustomerByEmail(siteKey, email);
    if(!existing){
      if(!nick || !dob || !gender){
        return res.json({ ok:true, needs_profile:true, email });
      }
      const randomPass = 'g_' + nanoid(24);
      const c = registerAuthUser(siteKey, email, randomPass, String(nick||'').trim() || email.split('@')[0]);
      try{
        const site = ensureSite(siteKey);
        const cc = site.customers[c.id];
        if(cc){
          cc.dob = String(dob||'');
          cc.gender = String(gender||'');
          if(photoData) cc.photoData = String(photoData);
          cc.googleLinkedAt = now();
          scheduleSave();
        }
      }catch(_e){}
      const token = signCustomerToken({ siteKey, customerId: c.id, email: String(c.email||'').toLowerCase(), exp: now() + 1000*60*60*24*30 });
      return res.json({
        ok:true,
        token,
        email,
        created: true,
        credits: totalCredits(c),
        promoCredits: Number(c.promoCredits||0),
        promoMsgsLeft: Number(c.promoMsgsLeft||0),
        user: { id: c.id, nickname: c.nick || 'Felhasználó' }
      });
    }

    // már létezik: csak akkor frissítünk, ha eddig üres volt
    try{
      const site = ensureSite(siteKey);
      const c = site.customers[existing.id];
      if(c){
        if(nick && !c.nick) c.nick = String(nick);
        if(dob && !c.dob) c.dob = String(dob);
        if(gender && !c.gender) c.gender = String(gender);
        if(photoData && !c.photoData) c.photoData = String(photoData);
        c.googleLinkedAt = c.googleLinkedAt || now();
        scheduleSave();
      }
    }catch(_e){}

    const token = signCustomerToken({ siteKey, customerId: existing.id, email: String(existing.email||'').toLowerCase(), exp: now() + 1000*60*60*24*30 });
    return res.json({
      ok:true,
      token,
      email,
      created: false,
      credits: totalCredits(existing),
      promoCredits: Number(existing.promoCredits||0),
      promoMsgsLeft: Number(existing.promoMsgsLeft||0),
      user: { id: existing.id, nickname: existing.nick || 'Felhasználó' }
    });
  }catch(e){
    const msg = (e && e.message) ? e.message : 'google_auth_failed';
    return res.status(400).json({ ok:false, error: msg });
  }
});

app.get('/v1/me', requireCustomer, (req, res) => {
  try{
    const siteKey = req.customer.siteKey;
    const c = getCustomer(siteKey, req.customer.customerId);
    if(!c) return res.status(404).json({ ok:false, error:'not_found' });
    return res.json({
      ok: true,
      id: c.id,
      email: c.email || '',
      nickname: c.nick || '',
      credits: totalCredits(c),
      promoCredits: Number(c.promoCredits||0),
      promoMsgsLeft: Number(c.promoMsgsLeft||0)
    });
  }catch(e){
    return res.status(400).json({ ok:false, error:'bad_request' });
  }
});



// --- Customer ---
app.post('/v1/customer/upsert', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const c0 = upsertCustomer(siteKey, req.body.customer || {});
    const c = grantPromoIfNeeded(siteKey, c0.id) || c0;

    return res.json({ ok:true, customer: {
      id: c.id,
      credits: totalCredits(c),
      paidCredits: Number(c.credits||0),
      promoCredits: Number(c.promoCredits||0),
      promoMsgsLeft: Number(c.promoMsgsLeft||0),
      suspended: !!c.suspended,
      isMinor: !!c.isMinor
    }});
  }catch(e){
    return res.status(400).json({ ok:false, error: e.message || 'bad_request' });
  }
});

app.get('/v1/customer/me', async (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const customerId = String(req.query.customerId || '');
    const c0 = getCustomer(siteKey, customerId);
    if(!c0) return res.status(404).json({ ok:false, error:'not_found' });

    const c = grantPromoIfNeeded(siteKey, customerId) || c0;

    return res.json({ ok:true, customer: {
      id: c.id,
      email: c.email || '',
      nick: c.nick || '',
      credits: totalCredits(c),
      paidCredits: Number(c.credits||0),
      promoCredits: Number(c.promoCredits||0),
      promoMsgsLeft: Number(c.promoMsgsLeft||0),
      suspended: !!c.suspended,
      isMinor: !!c.isMinor
    }});
  }catch(e){
    return res.status(400).json({ ok:false, error:'bad_request' });
  }
});


app.post('/v1/customer/delete', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const customerId = String(req.body.customerId || '').trim();
    if(!customerId) return res.status(400).json({ ok:false, error:'customerId_required' });

    const c = getCustomer(siteKey, customerId);
    if(!c) return res.status(404).json({ ok:false, error:'not_found' });

    // Remove support tickets (by email) for this site
    try{
      const em = String(c.email||'').trim().toLowerCase();
      if(em) deleteSupportTicketsByEmail(siteKey, em);
    }catch(_e){}

    const r = deleteCustomer(siteKey, customerId);
    return res.json({ ok:true, ...r });
  }catch(e){
    return res.status(400).json({ ok:false, error: e.message || 'bad_request' });
  }
});

app.post('/v1/customer/start', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const customer = upsertCustomer(siteKey, req.body.customer || {});
    const profile = upsertProfile(siteKey, req.body.profile || {});
    const conv = ensureConversation(siteKey, customer.id, profile.id);
    return res.json({ ok:true, conversationId: conv.id });
  }catch(e){
    return res.status(400).json({ ok:false, error: e.message || 'bad_request' });
  }
});

app.get('/v1/customer/messages', async (req, res) => {
  try{
    const conversationId = String(req.query.conversationId || '').trim();
    if(!conversationId) return res.status(400).json({ ok:false, error:'conversationId_required' });
    const siteKey = conversationId.split('__')[0] || 'default';
    const msgs = getMessages(siteKey, conversationId);
    return res.json({ ok:true, messages: msgs });
  }catch(e){
    return res.status(400).json({ ok:false, error:'bad_request' });
  }
});

// --- Send message + auto reply ---

// --- Send message + auto reply ---
// Customer -> Profile (credits + AI reply). Aliases kept for backwards compatibility.
async function customerSendHandler(req, res){
  try{
    const siteKey = String(req.body.siteKey || 'forrorandi.hu').trim() || 'forrorandi.hu';
    const customerId = String(req.body.customerId || '').trim();
    const profileId  = String(req.body.profileId  || '').trim();
    const clientMsgId = String(req.body.clientMsgId || '').trim();
    const img = (req.body.img == null) ? '' : String(req.body.img);
    const sticker = (req.body.sticker == null) ? '' : String(req.body.sticker);
    const type = (sticker ? 'sticker' : ((req.body.type === 'image' || !!img) ? 'image' : 'text'));
    const text = (req.body.text == null) ? '' : String(req.body.text);

    if(!customerId || !profileId) return res.status(400).json({ ok:false, error:'missing_customer_or_profile' });

    const customer = getCustomer(siteKey, customerId) || upsertCustomer(siteKey, { id: customerId, nick: customerId });
    const profile  = getProfile(siteKey, profileId)  || upsertProfile(siteKey, { id: profileId, nick: profileId });

    if(customer.suspended){
      return res.status(403).json({ ok:false, error:'suspended', reason: customer.suspendReason || '' });
    }

    const conv = ensureConversation(siteKey, customerId, profileId);

    // Idempotency: if the same clientMsgId already exists, return it (no double charge)
    if(clientMsgId){
      const msgs = getMessages(siteKey, conv.id);
      const existing = msgs.find(m => m && m.id === clientMsgId);
      if(existing){
        return res.json({ ok:true, messageId: existing.id, ts: existing.ts, idempotent:true, credits: Number(customer.credits||0) });
      }
    }

    // Minor flow: no charge, always warning reply, and suspend after 2 strikes
    if(!!customer.isMinor){
      const strikes = incMinorStrike(siteKey, customerId);
      if(strikes >= 2){
        setCustomerSuspended(siteKey, customerId, true, 'minor');
        return res.status(403).json({ ok:false, error:'suspended_minor' });
      }

      addMessage(siteKey, conv.id, {
        id: clientMsgId || nanoid(14),
        conversationId: conv.id,
        ts: now(),
        from_kind: 'user',
        type,
        text,
        img,
        sticker,
        meta: { minor:true }
      });

      const warnText = await generateProfileReply({ siteKey, profile,
        customer,
        memoryFacts: (getConversationById(siteKey, conv.id)?.memoryFacts || []),
        summary: (getConversationById(siteKey, conv.id)?.summary || ''),
        recentMessages: getMessages(siteKey, conv.id),
        userText: t(siteKey,'minorDetected') || 'The user appears to be under 18.',
        userImageUrl: img || null,
        customRulesText: (getGlobalRules() && getGlobalRules().text) ? getGlobalRules().text : '',
        isMinorFlow: true
      });

      addMessage(siteKey, conv.id, {
        id: nanoid(14),
        conversationId: conv.id,
        ts: now(),
        from_kind: 'profile',
        type: 'text',
        text: warnText,
        img: '',
        meta: { kind:'minor_warning' }
      });

      return res.json({ ok:true, minor:true, messageId: clientMsgId || null, ts: now(), credits: totalCredits(getCustomer(siteKey, customerId)) });
    }

    // Credits check + deduct (promo + vásárolt)
    const creditsNow = totalCredits(customer);
    if(creditsNow < MESSAGE_COST){
      return res.status(402).json({ ok:false, error:'not_enough_credits', credits: creditsNow, cost: MESSAGE_COST });
    }
    spendMessageCredits(siteKey, customerId, MESSAGE_COST);

    // Moderate user input (text + image)
    const mod = await moderateInputs({ text, imageUrl: (img || sticker) });
    if(mod && mod.flagged){
      addMessage(siteKey, conv.id, {
        id: clientMsgId || nanoid(14),
        conversationId: conv.id,
        ts: now(),
        from_kind: 'user',
        type,
        text,
        img,
        sticker,
        meta: { flagged:true, categories: mod.categories || null }
      });
      const replyText = t(siteKey, 'moderationRefusal') || 'Sorry.';
      addMessage(siteKey, conv.id, { id: nanoid(14), conversationId: conv.id, ts: now(), from_kind:'profile', type:'text', text: replyText, img:'', meta:{kind:'refusal'} });
      return res.json({ ok:true, flagged:true, messageId: clientMsgId || null, ts: now(), credits: totalCredits(getCustomer(siteKey, customerId)), promoCredits: Number(getCustomer(siteKey, customerId)?.promoCredits||0), promoMsgsLeft: Number(getCustomer(siteKey, customerId)?.promoMsgsLeft||0) });
    }

    // Store user message
    const userMsgId = clientMsgId || nanoid(14);
    addMessage(siteKey, conv.id, {
      id: userMsgId,
      conversationId: conv.id,
      ts: now(),
      from_kind: 'user',
      type,
      text,
      img,
        sticker,
      meta: {}
    });

    // Schedule delayed AI reply (debounced per conversation)
    // If AI is disabled for this site, don't queue auto-reply
    const st = (()=>{ try{ return getSiteSettings(siteKey); }catch(_e){ return { aiEnabled:true }; } })();
    const aiEnabled = (st && st.aiEnabled !== false);

    if(!aiEnabled){
      // Add a lightweight placeholder reply to keep the conversation warm
      try{
        addMessage(siteKey, conv.id, { id: nanoid(14), conversationId: conv.id, ts: now(), from_kind:'profile', type:'text', text:'Szia! Egy pillanat, az ügyfélszolgálat ellenőrzi a beszélgetést, és mindjárt jövök. 😊', img:'', meta:{ manualHold:true } });
      }catch(_e){}
      const cNow = getCustomer(siteKey, customerId);
      return res.json({ ok:true, queued:false, aiEnabled:false, messageId: userMsgId, ts: now(), credits: totalCredits(cNow), promoCredits: Number((cNow&&cNow.promoCredits)||0) });
    }

    // Queue AI reply (debounced per conversation)
    const baseDelay = aiDelayMsForSite(siteKey);
    const delay = (Number.isFinite(baseDelay) && baseDelay >= 0) ? baseDelay : 60_000;
    const runAt = now() + delay;
    schedulePendingReply(siteKey, conv.id, runAt, { customerId, profileId, lastUserMsgId: userMsgId });
    const cNow = getCustomer(siteKey, customerId);
    return res.json({ ok:true, queued:true, runAt, delayMs: delay, messageId: userMsgId, ts: now(), credits: totalCredits(cNow), promoCredits: Number(cNow?.promoCredits||0), promoMsgsLeft: Number(cNow?.promoMsgsLeft||0), cost: MESSAGE_COST });
  }catch(e){
    console.error('send error', e);
    return res.status(500).json({ ok:false, error:'server_error' });
  }
}
app.post(['/v1/customer/send','/v1/customer/sendMessage','/v1/customer/message'], customerSendHandler);

// SzerelmesSzívek compatibility: /v1/chat/send (uses customer Bearer token)
app.post('/v1/chat/send', requireCustomer, async (req, res) => {
  try{
    const siteKey = req.customer.siteKey;
    const profileId = String((req.body && (req.body.profileId || (req.body.profile && req.body.profile.id))) || '').trim();
    const bodyText = (req.body && (req.body.body ?? req.body.text)) ?? '';
    req.body = Object.assign({}, req.body || {}, {
      siteKey,
      customerId: req.customer.customerId,
      profileId,
      text: String(bodyText || '')
    });
    return customerSendHandler(req, res);
  }catch(e){
    return res.status(400).json({ ok:false, error:'bad_request' });
  }
});



// --- Delayed AI reply worker ---
const _aiInProgress = new Set();

async function generateAndStoreReply(siteKey, conversationId){
  const conv = getConversationById(siteKey, conversationId);
  if(!conv) return;

  const customer = getCustomer(siteKey, conv.customerId) || { id: conv.customerId, nick: conv.customerId };
  const profile  = getProfile(siteKey, conv.profileId)  || { id: conv.profileId, nick: conv.profileId };

  const allMsgs = getMessages(siteKey, conv.id);
  const lastUser = [...allMsgs].reverse().find(m => m && m.from_kind === 'user');
  const userText = lastUser ? String(lastUser.text || '') : '';
  const userImageUrl = lastUser ? String(lastUser.img || '') : '';
  const userStickerUrl = lastUser ? String(lastUser.sticker || '') : '';

  const rulesText = (getGlobalRules() && getGlobalRules().text) ? String(getGlobalRules().text) : '';
  const trainText = (getGlobalTraining() && getGlobalTraining().text) ? String(getGlobalTraining().text) : '';
  const customRulesText = (rulesText || trainText)
    ? `${rulesText || ''}\n\n---\nKÖZPONTI TANÍTÁS:\n${trainText || ''}`.trim()
    : '';

  const memFacts = (conv && conv.memory && Array.isArray(conv.memory.facts)) ? conv.memory.facts : [];
  const memSummary = (conv && conv.memory && conv.memory.summary) ? String(conv.memory.summary) : '';

  let replyText = '';
  let aiError = null;
  try{
    replyText = await generateProfileReply({ siteKey, profile,
      customer,
      memoryFacts: memFacts,
      summary: memSummary,
      recentMessages: allMsgs,
      userText: userText || (userStickerUrl ? 'A felhasználó matricát küldött.' : (userImageUrl ? 'A felhasználó képet küldött.' : '')),
      userImageUrl: userImageUrl || null,
      userStickerUrl: userStickerUrl || null,
      customRulesText,
      isMinorFlow: false
    });
  }catch(e){
    aiError = e;
    console.error('[AI] generateProfileReply failed', e);
    replyText = 'Szia! Most épp kicsit lassabb vagyok, de itt vagyok 🙂 Írsz még egy mondatot?';
  }

  addMessage(siteKey, conv.id, {
    id: nanoid(14),
    conversationId: conv.id,
    ts: now(),
    from_kind: 'profile',
    type: 'text',
    text: String(replyText || '').trim(),
    img: '',
    meta: (aiError ? { delayed: true, aiError: true } : { delayed: true })
  });

  // OpenAI jegyzet (facts + summary) frissítése a válasz ismeretében
  try{
    const existingFacts = (conv && conv.memory && Array.isArray(conv.memory.facts)) ? conv.memory.facts : [];
    const existingSummary = (conv && conv.memory && conv.memory.summary) ? String(conv.memory.summary) : '';

    const facts = await extractMemoryFacts({
      profile,
      customer,
      existingFacts,
      userText,
      userImageUrl: userImageUrl || null,
      assistantText: String(replyText || '')
    });
    if(Array.isArray(facts) && facts.length){
      setConversationMemory(siteKey, conv.id, { facts: facts.slice(-80) });
    }

    const summary = await summarizeIfNeeded({ profile, customer, messages: getMessages(siteKey, conv.id), existingSummary });
    if(summary && summary !== existingSummary){
      setConversationMemory(siteKey, conv.id, { summary });
    }
  }catch(_e){}
}

async function processDueReplies(){
  const due = popDuePendingReplies(now(), 15);
  for(const it of due){
    const key = `${it.siteKey}::${it.conversationId}`;
    if(_aiInProgress.has(key)) continue;
    _aiInProgress.add(key);
    try{
      await generateAndStoreReply(it.siteKey, it.conversationId);
    }catch(e){
      console.error('delayed reply error', e);
    }finally{
      _aiInProgress.delete(key);
    }
  }
}

// Start background worker to send delayed AI replies (OpenAI)
setInterval(()=>{ processDueReplies().catch(()=>{}); }, 1200);
// Kick once on boot
processDueReplies().catch(()=>{});




// --- Poke (logged only) ---

// Send message from customer to profile, deduct credits, generate AI reply, idempotent via clientMsgId


app.post('/v1/customer/poke', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'forrorandi.hu');
    const customerId = String(req.body.customerId || '').trim();
    const profileId = String(req.body.profileId || '').trim();
    const reason = String(req.body.reason || '').trim();
    const clientMsgId = String(req.body.clientMsgId || '').trim();

    if(!customerId || !profileId) return res.status(400).json({ ok:false, error:'missing' });

    const customer = getCustomer(siteKey, customerId);
    const profile = getProfile(siteKey, profileId) || (req.body.profileSnapshot || null);

    const conv = ensureConversation(siteKey, customerId, profileId);

    // Idempotency: if already stored, return it
    if(clientMsgId){
      const msgs = getMessages(siteKey, conv.id);
      const existing = msgs.find(m => m && String(m.id||'') === String(clientMsgId));
      if(existing){
        return res.json({ ok:true, messageId: existing.id, ts: existing.ts, text: existing.text || '👋', idempotent:true });
      }
    }

    const rulesText = (getGlobalRules() && getGlobalRules().text) ? getGlobalRules().text : '';

    // Generate a short poke text (AI) - fallback to 👋
    let pokeText = '👋';
    try{
      pokeText = await generateProfileReply({ siteKey, profile,
        customer: customer || { id: customerId, nick: '' },
        memoryFacts: conv.memoryFacts || [],
        summary: conv.summary || '',
        recentMessages: getMessages(siteKey, conv.id),
        userText: reason ? ('POKE: ' + reason) : 'POKE',
        userImageUrl: '',
        customRulesText: rulesText,
        isMinorFlow: false,
        isPoke: true
      });
      pokeText = String(pokeText || '').trim() || '👋';
    }catch(_e){}

    const msgId = clientMsgId || nanoid(14);
    const ts = now();
    addMessage(siteKey, conv.id, {
      id: msgId,
      conversationId: conv.id,
      ts,
      from_kind: 'profile',
      type: 'text',
      text: pokeText,
      img: '',
      meta: { kind: 'poke', reason: reason || '' }
    });

    return res.json({ ok:true, messageId: msgId, ts, text: pokeText });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// --- Stripe packages + checkout ---




// --- SumUp Hosted Checkout (Stripe-alternative) ---
// Docs: create checkout via https://api.sumup.com/v0.1/checkouts with hosted_checkout.enabled=true
// Webhooks: SumUp sends CHECKOUT_STATUS_CHANGED to the `return_url`, but you must verify by calling SumUp API.
async function sumupApi(pathname, opts={}){
  const base = 'https://api.sumup.com';
  const token = String(process.env.SUMUP_API_KEY || '').trim();
  if(!token) throw new Error('sumup_not_configured');

  const url = base + pathname;
  const headers = { ...(opts.headers||{}), Authorization: `Bearer ${token}` };
  if(opts.json && !headers['Content-Type']) headers['Content-Type'] = 'application/json';

  const r = await fetch(url, {
    method: opts.method || 'GET',
    headers,
    body: opts.json ? JSON.stringify(opts.json) : opts.body
  });

  const text = await r.text();
  let data = null;
  try{ data = text ? JSON.parse(text) : null; }catch(_e){ data = { raw: text }; }

  if(!r.ok){
    const msg = (data && (data.message || data.error || data.error_description)) ? (data.message || data.error || data.error_description) : `sumup_http_${r.status}`;
    const e = new Error(msg);
    e.status = r.status;
    e.data = data;
    throw e;
  }
  return data;
}

function publicBase(req){
  const base = process.env.PUBLIC_BASE_URL
    ? String(process.env.PUBLIC_BASE_URL).replace(/\/+$/,'')
    : `${req.protocol}://${req.get('host')}`;
  return base;
}

app.post('/v1/sumup/create-hosted-checkout', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const customerId = String(req.body.customerId || '').trim();
    const credits = Number(req.body.credits || 0);
    const amount = Number(req.body.amount || 0);
    const currency = String(req.body.currency || 'HUF').toUpperCase();

    if(!customerId || !credits || !amount) return res.status(400).json({ ok:false, error:'bad_request' });

    const merchantCode = String(process.env.SUMUP_MERCHANT_CODE || '').trim();
    if(!merchantCode) return res.status(400).json({ ok:false, error:'sumup_missing_merchant_code' });

    // Ensure customer exists (so credit grant can't fail)
    try{ upsertCustomer(siteKey, { id: customerId, nick: customerId }); }catch(_e){}

    const checkout_reference = `ds_${siteKey}_${customerId}_${credits}_${nanoid(8)}`;

    const webhookUrl = `${publicBase(req)}/v1/sumup/webhook`;
    const redirectUrl = String(req.body.redirectUrl || '').trim();

    const payload = {
      merchant_code: merchantCode,
      amount: amount,
      currency: currency,
      checkout_reference,
      description: `Kredit vásárlás (${credits} kredit)`,
      hosted_checkout: { enabled: true },
      // Webhook for status changes (SumUp calls this when status changes)
      return_url: webhookUrl
    };

    // Optional: show a "Back to merchant website" button on success page
    if(redirectUrl) payload.redirect_url = redirectUrl;

    const created = await sumupApi('/v0.1/checkouts', { method:'POST', json: payload });

    const checkoutId = String(created && created.id || '').trim();
    const hostedUrl = created && created.hosted_checkout_url;

    if(!checkoutId || !hostedUrl) return res.status(500).json({ ok:false, error:'sumup_bad_response' });

    // Track it locally for idempotency + credit mapping
    upsertSumupCheckout(siteKey, {
      id: checkoutId,
      provider: 'sumup',
      customerId,
      credits,
      amount,
      currency,
      status: String(created.status || 'PENDING').toUpperCase(),
      checkout_reference,
      createdAt: now()
    });

    return res.json({ ok:true, checkoutId, url: hostedUrl });
  }catch(e){
    const status = e.status || 500;
    return res.status(status).json({ ok:false, error: e.message || 'sumup_error' });
  }
});

// SumUp webhook endpoint (configured via return_url)
// Expected payload: { event_type: "CHECKOUT_STATUS_CHANGED", id: "<checkout_id>" }
app.post('/v1/sumup/webhook', async (req, res) => {
  try{
    const id = String(req.body && req.body.id || '').trim();
    if(!id) return res.status(204).send('');

    // Verify real status with SumUp API (required by SumUp docs)
    const checkout = await sumupApi(`/v0.1/checkouts/${encodeURIComponent(id)}`, { method:'GET' });
    const status = String(checkout && checkout.status || '').toUpperCase();

    // Find which site/customer this checkout belongs to
    // NOTE: webhooks don't include siteKey, so we search across sites.
    let found = null;
    try{
      const sites = listSites();
      for(const sk of sites){
        const rec = getSumupCheckout(sk, id);
        if(rec){ found = { siteKey: sk, rec }; break; }
      }
      // Backstop: default site
      if(!found){
        const rec = getSumupCheckout('default', id);
        if(rec) found = { siteKey: 'default', rec };
      }
    }catch(_e){}

    if(found && status === 'PAID'){
      const { siteKey, rec } = found;
      // Idempotent: only grant once
      if(String(rec.status||'').toUpperCase() !== 'PAID'){
        const credits = Number(rec.credits||0);
        const amount = Number(rec.amount||0);
        const currency = String(rec.currency||'').toUpperCase() || 'HUF';
        adjustCredits(siteKey, rec.customerId, credits, { kind:'purchase', amount, reason:'sumup', actor:'system' });
        addPurchase(siteKey, { provider:'sumup', checkoutId: id, customerId: rec.customerId, credits, amount, currency, status:'PAID', ts: now() });
        markSumupPaid(siteKey, id, now());
      }
    }
  }catch(e){
    // Always reply fast with 2xx so SumUp doesn't retry forever
  }
  return res.status(204).send('');
});


// -------- Manual bank transfer (sima utalás) --------
app.get('/v1/bank/info', (req, res) => {
  const info = {
    beneficiary: String(process.env.BANK_BENEFICIARY || 'Dating Service'),
    iban: String(process.env.BANK_IBAN || ''),
    account: String(process.env.BANK_ACCOUNT || ''),
    bankName: String(process.env.BANK_NAME || ''),
    currency: String(process.env.BANK_CURRENCY || 'HUF'),
    supportEmail: String(process.env.SUPPORT_EMAIL || process.env.ADMIN_EMAIL || 'support@forrorandi.hu'),
    note: String(process.env.BANK_NOTE || 'Közleménybe írd be az azonosítót (Reference).')
  };
  return res.json({ ok:true, info });
});

app.post('/v1/bank/create-order', requireCustomer, (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const credits = Number(req.body.credits || 0);
    const amount = Number(req.body.amount || 0);
    const currency = String(req.body.currency || 'huf');
    if(!credits || !amount) return res.status(400).json({ ok:false, error:'bad_request' });

    const email = String(req.customer.email || req.body.email || '').trim().toLowerCase();
    const reference = `DS-${String(Date.now()).slice(-6)}${String(Math.random()).slice(2,6)}`; // short unique
    const order = createBankTransferOrder(siteKey, {
      customerId: String(req.customer.id),
      email,
      credits,
      amount,
      currency,
      reference
    });

    return res.json({ ok:true, order });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// -------- Ügyfélszolgálat ticket (public) --------
app.post('/api/support/ticket', upload.single('attachment'), (req, res) => {
  try{
    // siteKey: prefer explicit, but fall back to Origin/Referer host so embeds work
    const siteKey = siteKeyFromReq(req);
    const customer = null; // customerFromReq was removed; rely on body.email/customerId
    const email = String((customer && customer.email) || req.body.email || '').trim().toLowerCase();
    const subject = String(req.body.subject || '').trim();
    const message = String(req.body.message || '').trim();
    if(!email || !message) return res.status(400).json({ ok:false, error:'missing_fields' });

    let attachmentUrl = '';
    if(req.file){
      // Rename to keep extension (helps browsers) + return absolute URL so Netlify UIs can open it.
      const ext = path.extname(req.file.originalname || '').slice(0, 10);
      const newName = nanoid(12) + (ext || '');
      const newPath = path.join(uploadsDir, newName);
      try{ fs.renameSync(req.file.path, newPath); }catch(_e){}

      const base = process.env.PUBLIC_BASE_URL
        ? String(process.env.PUBLIC_BASE_URL).replace(/\/+$/,'')
        : `${req.protocol}://${req.get('host')}`;
      attachmentUrl = `${base}/uploads/${encodeURIComponent(newName)}`;
    }

    const t = addSupportTicket({
      siteKey,
      customerId: customer ? String(customer.id) : String(req.body.customerId||''),
      email,
      subject,
      message,
      attachmentUrl,
      status: 'open'
    });

    // Optional auto acknowledgement (does not block staff replies)
try{
  const autoOn = String(process.env.SUPPORT_AUTOREPLY || 'true') === 'true';
  if(autoOn){
    const msgs = Array.isArray(t.messages) ? t.messages : [];
    const hasStaff = msgs.some(m => String(m.from||'') === 'staff');
    if(!hasStaff){
      addSupportMessage(t.id, { from:'staff', by:'auto', byRole:'system', text:'Ügyfélszolgálatunk hamarosan jelentkezni fog, köszönjük a türelmét.' });
    }
  }
}catch(_e){}

    // AI support auto-reply (optional)
    try{
      const ctl = getAiControl();
      if(ctl && ctl.enabled && ctl.supportAuto){
        const textLow = message.toLowerCase();
        let reply = 'Köszönjük az üzeneted! 👋\n\n';
        if(textLow.includes('utal') || textLow.includes('bank') || textLow.includes('bizonyít') || textLow.includes('képernyőkép') || textLow.includes('screenshot')){
          reply += 'Banki utalásnál kérlek csatolj képernyőképet a tranzakcióról (dátum, összeg, közlemény), és írd meg: (1) melyik oldal neve (site), (2) a regisztrált e-mail címed, (3) mennyi kreditet kérsz.\n\n';
          reply += 'Amint megvan, gyorsan ellenőrizzük és jóváírjuk.';
        }else if(textLow.includes('kredit') || textLow.includes('credit')){
          reply += 'Segítek a kreditekkel: írd meg a regisztrált e-mail címed és melyik oldalon vagy, és mi a pontos kérésed (jóváírás / vásárlás / bónusz).';
        }else{
          reply += 'Írd meg röviden a részleteket (melyik oldal, regisztrált e-mail, mi történt), és intézzük.';
        }
        addSupportMessage(t.id, { from:'staff', by:'AI', byRole:'system', text: reply });
        addAiLog({ type:'support', siteKey, message:`AI support auto-replied to ticket ${t.id}`, data:{ email } });
      }
    }catch(_e){}
return res.json({ ok:true, ticket: getSupportTicket(t.id) });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});


// Public: get a ticket (customer) by id + email verification
app.get('/api/support/tickets/:id/public', (req, res) => {
  try{
    const t = getSupportTicket(req.params.id);
    if(!t) return res.status(404).json({ ok:false, error:'not_found' });
    const email = String(req.query.email || '').trim().toLowerCase();
    if(!email || email !== String(t.email||'').toLowerCase()){
      return res.status(403).json({ ok:false, error:'forbidden' });
    }
    return res.json({ ok:true, ticket: t });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Public: add a customer message to an existing ticket (chat)
app.post('/api/support/tickets/:id/message', upload.single('attachment'), (req, res) => {
  try{
    const t = getSupportTicket(req.params.id);
    if(!t) return res.status(404).json({ ok:false, error:'not_found' });

    const email = String(req.body.email || '').trim().toLowerCase();
    if(!email || email !== String(t.email||'').toLowerCase()){
      return res.status(403).json({ ok:false, error:'forbidden' });
    }

    const text = String(req.body.message || req.body.text || '').trim();
    let attachmentUrl = '';
    if(req.file){
      const ext = path.extname(req.file.originalname || '').slice(0, 10);
      const newName = nanoid(12) + (ext || '');
      const newPath = path.join(uploadsDir, newName);
      try{ fs.renameSync(req.file.path, newPath); }catch(_e){}
      const base = process.env.PUBLIC_BASE_URL
        ? String(process.env.PUBLIC_BASE_URL).replace(/\/+$/,'')
        : `${req.protocol}://${req.get('host')}`;
      attachmentUrl = `${base}/uploads/${encodeURIComponent(newName)}`;
    }

    const out = addSupportMessage(req.params.id, { from:'customer', by: email, byRole:'customer', text, attachmentUrl });
    if(!out) return res.status(404).json({ ok:false, error:'not_found' });

    // Auto reply once per ticket (if enabled) when staff hasn't replied yet
    const autoOn = String(process.env.SUPPORT_AUTOREPLY || 'true') === 'true';
    if(autoOn){
      const msgs = Array.isArray(out.ticket.messages) ? out.ticket.messages : [];
      const hasStaff = msgs.some(m => String(m.from||'') === 'staff');
      if(!hasStaff){
        addSupportMessage(req.params.id, { from:'staff', by:'auto', byRole:'system', text:'Ügyfélszolgálatunk hamarosan jelentkezni fog, köszönjük a türelmét.' });
      }
    }

    
    // AI support auto-reply on follow-up
    try{
      const ctl = getAiControl();
      if(ctl && ctl.enabled && ctl.supportAuto){
        const low = text.toLowerCase();
        let reply = 'Köszi a kiegészítést! 👌\n\n';
        if(attachmentUrl){
          reply += 'Látom a csatolmányt, ellenőrzöm. Ha minden stimmel, jóváírjuk a kért kreditet.';
        }else if(low.includes('utal') || low.includes('bank')){
          reply += 'Ha banki utalásról van szó, kérlek csatolj tranzakciós képernyőképet is (dátum, összeg, közlemény).';
        }else{
          reply += 'Már dolgozunk rajta. Ha kell még adat (site / e-mail / összeg), szólok azonnal.';
        }
        addSupportMessage(req.params.id, { from:'staff', by:'AI', byRole:'system', text: reply });
        addAiLog({ type:'support', siteKey: String(t.siteKey||''), message:`AI support auto-replied on ticket ${t.id}`, data:{ email } });
      }
    }catch(_e){}
return res.json({ ok:true, ticket: getSupportTicket(req.params.id) });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// -------- Support admin --------
app.get('/api/support/tickets', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const tickets = listSupportTickets(3000);
    return res.json({ ok:true, tickets });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/support/tickets/:id/status', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const t = setSupportTicketStatus(req.params.id, String(req.body.status||'open'));
    if(!t) return res.status(404).json({ ok:false, error:'not_found' });
    return res.json({ ok:true, ticket: t });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Get a single ticket with message history
app.get('/api/support/tickets/:id', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const t = getSupportTicket(req.params.id);
    if(!t) return res.status(404).json({ ok:false, error:'not_found' });
    return res.json({ ok:true, ticket: t });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Add a staff message to a support ticket (chat)
// NOTE: keep customer route at /api/support/tickets/:id/message, staff uses /staff-message
app.post('/api/support/tickets/:id/staff-message', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const text = String(req.body.text || '').trim();
    const attachmentUrl = String(req.body.attachmentUrl || '').trim();
    const by = (req.user && req.user.username) ? String(req.user.username) : (req.user && req.user.email ? String(req.user.email) : 'staff');
    const byRole = (req.user && req.user.role) ? String(req.user.role) : 'staff';
    const out = addSupportMessage(req.params.id, { from:'staff', by, byRole, text, attachmentUrl });
    if(!out) return res.status(404).json({ ok:false, error:'not_found' });
    return res.json({ ok:true, ticket: out.ticket, message: out.message });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Manual credit add by email or customerId (admin/supervisor)

// ---------------- CEO endpoints (admin-only) ----------------
app.get('/api/ceo/summary', requireRole(['admin']), (req,res)=>{
  try{
    const data = getCeoSummary();
    return res.json({ ok:true, data });
  }catch(e){
    return res.status(500).json({ ok:false, error: e.message||'ceo_error' });
  }
});


// Compatibility: older Aenix CEO build expects this endpoint
app.get('/api/admin/ceo/overview', requireRole(['admin']), (req,res)=>{
  try{
    const from = Number(req.query.from||0) || (Date.now() - 30*24*3600*1000);
    const to = Number(req.query.to||0) || Date.now();
    const summary = getCeoSummary();
    const totals = summary.totals || {};
    // Legacy totals for older Aenix UIs
    totals.sites = (summary.sites||[]).length;
    totals.customers = totals.registrations || 0;
    totals.payingCustomers = totals.paidUsers || 0;
    totals.onlineNow = totals.onlineUsers || 0;


    // Filter purchases into a flat list (last 50 per site within window)
    const flatPurch = [];
    for(const sk of listSites()){
      const items = listPurchases(sk, { limit: 5000 }).filter(p=>Number(p.ts||0) >= from && Number(p.ts||0) <= to).slice(0,50);
      for(const p of items){
        flatPurch.push(Object.assign({ siteKey: sk }, p));
      }
    }
    flatPurch.sort((a,b)=>Number(b.ts||0)-Number(a.ts||0));

    // Online global
    const online = [];
    for(const sk of listSites()){
      const items = listOnline(sk, 2*60*1000);
      for(const it of items){
        online.push(Object.assign({ siteKey: sk }, it));
      }
    }
    online.sort((a,b)=>Number(b.lastSeen||0)-Number(a.lastSeen||0));

    // Shape response similar to old UI
    return res.json({
      ok:true,
      build: BUILD_ID,
      from, to,
      totals,
      sites: summary.sites,
      purchases: flatPurch.slice(0,200),
      online: online.slice(0,300)
    });
  }catch(e){
    return res.status(500).json({ ok:false, error: e.message||'ceo_overview_error' });
  }
});

app.get('/api/ceo/online', requireRole(['admin']), (req,res)=>{
  try{
    const siteKey = String(req.query.siteKey||'').trim();
    if(siteKey){
      const items = listOnline(siteKey, 2*60*1000);
      return res.json({ ok:true, siteKey, items });
    }
    // global
    const out = [];
    for(const sk of listSites()){
      const items = listOnline(sk, 2*60*1000);
      for(const it of items){
        out.push(Object.assign({ siteKey: sk }, it));
      }
    }
    out.sort((a,b)=>Number(b.lastSeen||0)-Number(a.lastSeen||0));
    return res.json({ ok:true, items: out.slice(0,500) });
  }catch(e){
    return res.status(500).json({ ok:false, error: e.message||'online_error' });
  }
});

app.get('/api/ceo/purchases', requireRole(['admin']), (req,res)=>{
  try{
    const siteKey = String(req.query.siteKey||'').trim();
    if(!siteKey) return res.status(400).json({ ok:false, error:'siteKey_required' });
    const customerId = String(req.query.customerId||'').trim();
    const items = listPurchases(siteKey, { customerId, limit: Number(req.query.limit||200) });
    return res.json({ ok:true, items });
  }catch(e){
    return res.status(500).json({ ok:false, error: e.message||'purchase_error' });
  }
});

app.get('/api/ceo/ledger', requireRole(['admin']), (req,res)=>{
  try{
    const siteKey = String(req.query.siteKey||'').trim();
    if(!siteKey) return res.status(400).json({ ok:false, error:'siteKey_required' });
    const customerId = String(req.query.customerId||'').trim();
    const items = listCreditLedger(siteKey, { customerId, limit: Number(req.query.limit||300) });
    return res.json({ ok:true, items });
  }catch(e){
    return res.status(500).json({ ok:false, error: e.message||'ledger_error' });
  }
});

app.get('/api/ceo/risks', requireRole(['admin']), (req,res)=>{
  try{
    const siteKey = String(req.query.siteKey||'').trim();
    if(!siteKey) return res.status(400).json({ ok:false, error:'siteKey_required' });

    // Reserved for future multi-account / fraud heuristics.
    // Keep CEO UI stable by returning an empty set for now.
    return res.json({ ok:true, items: [] });

  }catch(e){
    return res.status(500).json({ ok:false, error: e.message||'risks_error' });
  }
});

// Anecta endpoints (admin only)
app.get('/api/anecta/log', requireRole(['admin']), (req,res)=>{
  res.json({ ok:true, items: _anectaLog.slice(-200) });
});

app.post('/api/anecta/chat', requireRole(['admin']), async (req,res)=>{
  try{
    const u = authFromReq(req);
    const text = (req.body && req.body.text) ? String(req.body.text) : '';
    const key = anectaKey(req);
    let hist = _anectaChats.get(key);
    if(!hist){ hist = loadAnectaMemory(key, 60); }
    hist = Array.isArray(hist) ? hist : [];
    const ctx = (()=>{ 
      // Light context: build id + basic stats
      try{
        const sites = listSites();
        return `BUILD=${BUILD_ID}\nSITES=${sites.length}\nTIME=${new Date().toISOString()}`;
      }catch(_e){ return `BUILD=${BUILD_ID}`; }
    })();
    const reply = await chatAnecta({ adminNick: (u && u.nick) || 'Admin', text, history: hist, context: ctx });
    hist.push({ role:'user', content: text });
    appendAnectaMemory(key,'user',text);
    hist.push({ role:'assistant', content: reply });
    appendAnectaMemory(key,'assistant',reply);
    _anectaChats.set(key, hist.slice(-24));
    anectaLog({ type:'chat', by: key, text: text.slice(0,240), reply: reply.slice(0,240) });
    res.json({ ok:true, reply });
  }catch(e){
    console.error('anecta chat error', e);
    res.status(500).json({ ok:false, error:'anecta_error' });
  }
});

app.get('/api/anecta/report', requireRole(['admin']), (req,res)=>{
  try{
    // reuse existing CEO summary builder endpoints data
    const sites = listSites();
    const total = sites.reduce((acc,sk)=>acc + (ensureSite(sk).customers ? Object.keys(ensureSite(sk).customers).length : 0), 0);
    const purchases = sites.reduce((acc,sk)=>acc + (ensureSite(sk).purchases ? ensureSite(sk).purchases.length : 0), 0);
    const report = [
      "Szia 🙂 Itt Anecta.",
      `• Oldalak száma: ${sites.length}`,
      `• Összes felhasználó (becslés): ${total}`,
      `• Vásárlások száma: ${purchases}`,
      "Ha kéred, lehozom külön: online most, kockázatok, és top aktív beszélgetések."
    ].join("\n");
    anectaLog({ type:'report', by: anectaKey(req) });
    res.json({ ok:true, report });
  }catch(e){
    console.error('anecta report error', e);
    res.status(500).json({ ok:false, error:'report_error' });
  }
});

// Risk users (multi-account / security) - admin only
app.get('/api/admin/risk-users', requireRole(['admin']), (req,res)=>{
  try{
    const siteKey = String(req.query.siteKey||'').trim();
    if(!siteKey) return res.status(400).json({ ok:false, error:'siteKey_required' });
    const items = listRiskUsers(siteKey);
    return res.json({ ok:true, items });
  }catch(e){
    return res.status(500).json({ ok:false, error: e.message||'risk_error' });
  }
});


// Site settings (multi-site config)
app.get('/api/admin/site-settings', requireRole(['admin']), (req,res)=>{
  try{
    const siteKey = String(req.query.siteKey||'').trim();
    if(!siteKey) return res.status(400).json({ ok:false, error:'siteKey_required' });
    const s = getSiteSettings(siteKey);
    return res.json({ ok:true, siteKey, settings: s });
  }catch(e){
    return res.status(500).json({ ok:false, error: e.message||'settings_error' });
  }
});
app.post('/api/admin/site-settings', requireRole(['admin']), (req,res)=>{
  try{
    const body = req.body||{};
    const siteKey = String(body.siteKey||'').trim();
    if(!siteKey) return res.status(400).json({ ok:false, error:'siteKey_required' });
    const patch = body.settings || {};
    const s = setSiteSettings(siteKey, patch);
    return res.json({ ok:true, siteKey, settings: s });
  }catch(e){
    return res.status(500).json({ ok:false, error: e.message||'settings_error' });
  }
});

// Manual staff reply into a conversation (for "kézzel belenyúlni")
app.post('/api/admin/manual-reply', requireRole(['admin','supervisor']), (req,res)=>{
  try{
    const body = req.body||{};
    const siteKey = String(body.siteKey||'').trim();
    const conversationId = String(body.conversationId||'').trim();
    const text = String(body.text||'').trim();
    if(!siteKey || !conversationId || !text) return res.status(400).json({ ok:false, error:'missing_fields' });
    // store as assistant message, flagged manual
    addMessage(siteKey, conversationId, { role:'assistant', content:text, manual:true, staff: String(req.mod && req.mod.username||'') });
    try{ events.emit('message', { type:'manual_reply', siteKey, conversationId, ts: now(), by: String(req.mod && req.mod.username||'' ) }); }catch(_e){}
    return res.json({ ok:true });
  }catch(e){
    return res.status(500).json({ ok:false, error: e.message||'manual_reply_error' });
  }
});

app.post('/api/admin/credits/add', requireRole(['admin','supervisor']), (req, res) => {
  try{
    let siteKey = String(req.body.siteKey || 'default');
    const credits = Number(req.body.credits || 0);
    const customerId = String(req.body.customerId || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    if(!credits) return res.status(400).json({ ok:false, error:'bad_request' });

    let cid = customerId;
    if(!cid && email){
      const c = findCustomerByEmail(siteKey, email);
      if(c) cid = String(c.id);
    }

    // If the siteKey was wrong or missing (support embeds / legacy UI), try to locate the customer across all sites.
    if(!cid || !getCustomer(siteKey, cid)){
      let found = null;
      for(const sk of listSites()){
        if(cid && getCustomer(sk, cid)){ found = { siteKey: sk, customerId: cid }; break; }
        if(!cid && email){
          const cc = findCustomerByEmail(sk, email);
          if(cc){ found = { siteKey: sk, customerId: String(cc.id) }; break; }
        }
      }
      if(found){ siteKey = found.siteKey; cid = found.customerId; }
    }
    if(!cid) return res.status(404).json({ ok:false, error:'customer_not_found' });

    const newCredits = adjustCredits(siteKey, cid, credits, { kind:'adjust', reason:'manual_support', actor: String(req.mod && req.mod.username || req.user && req.user.username || 'staff') });
    return res.json({ ok:true, siteKey, customerId: cid, credits: newCredits });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// List registered customer emails for a site (used by AENIX campaigns)
app.get('/api/admin/emails', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const emails = listAllEmails(siteKey);
    return res.json({ ok:true, siteKey, emails, count: emails.length });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// -------- Email campaigns (Aenix) --------
let __mailTransport = null;
function getMailTransport(){
  if(__mailTransport) return __mailTransport;
  const smtpHost = process.env.SMTP_HOST;
  const smtpUser = process.env.SMTP_USER;
  const smtpPass = process.env.SMTP_PASS;
  const gmailUser = process.env.GMAIL_USER;
  const gmailPass = process.env.GMAIL_APP_PASSWORD;
  try{
    if(smtpHost && smtpUser && smtpPass){
      __mailTransport = nodemailer.createTransport({
        host: String(smtpHost),
        port: Number(process.env.SMTP_PORT || 587),
        secure: String(process.env.SMTP_SECURE||'false') === 'true',
        auth: { user: String(smtpUser), pass: String(smtpPass) }
      });
      return __mailTransport;
    }
    if(gmailUser && gmailPass){
      __mailTransport = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: String(gmailUser), pass: String(gmailPass) }
      });
      return __mailTransport;
    }
  }catch(_e){
    __mailTransport = null;
  }
  return null;
}

async function sendCampaignEmail({ from, to, subject, html }){
  const tr = getMailTransport();
  if(!tr) throw new Error('mail_not_configured');
  await tr.sendMail({
    from,
    to,
    subject,
    html
  });
}



function escHtml(s){
  return String(s||'')
    .replace(/&/g,'&amp;')
    .replace(/</g,'&lt;')
    .replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;')
    .replace(/'/g,'&#39;');
}

function renderTriggerTemplate(html, vars){
  let out = String(html||'');
  const v = vars || {};
  for(const [k,val] of Object.entries(v)){
    const re = new RegExp('{{\s*'+k+'\s*}}','g');
    out = out.replace(re, String(val??''));
  }
  return out;
}
// Create a campaign: send now or schedule for later (best-effort)
const __scheduled = [];
setInterval(async ()=>{
  const nowTs = Date.now();
  const due = __scheduled.filter(x => x && x.sendAtMs && x.sendAtMs <= nowTs && !x.sent);
  for(const job of due){
    try{
      job.sent = true;
      for(const to of job.recipients){
        await sendCampaignEmail({ from: job.from, to, subject: job.subject, html: job.html });
      }
      job.ok = true;
    }catch(e){
      job.ok = false;
      job.error = String(e && e.message ? e.message : 'send_failed');
    }
  }
}, 30_000);

app.post('/api/admin/campaigns/create', requireRole(['admin','supervisor']), async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const subject = String(req.body.subject || '').trim();
    const html = String(req.body.html || '').trim();
    const recipients = Array.isArray(req.body.recipients) ? req.body.recipients.map(x=>String(x||'').trim().toLowerCase()).filter(Boolean) : [];
    const sendAt = req.body.sendAt ? String(req.body.sendAt) : '';
    if(!subject || !html || recipients.length===0) return res.status(400).json({ ok:false, error:'missing_fields' });
    if(recipients.length > 1500) return res.status(400).json({ ok:false, error:'too_many_recipients' });

    const from = String(process.env.MAIL_FROM || process.env.SMTP_FROM || process.env.GMAIL_USER || 'support@forrorandi.hu');

    // schedule
    if(sendAt){
      const sendAtMs = Date.parse(sendAt);
      if(!sendAtMs || Number.isNaN(sendAtMs)) return res.status(400).json({ ok:false, error:'bad_sendAt' });
      __scheduled.push({ id: String(Date.now())+'_'+Math.random().toString(16).slice(2), siteKey, subject, html, recipients, sendAtMs, from, sent:false });
      return res.json({ ok:true, scheduled:true, sendAt });
    }

    // send now
    for(const to of recipients){
      await sendCampaignEmail({ from, to, subject, html });
    }
    return res.json({ ok:true, sent:true, count: recipients.length });
  }catch(e){
    const msg = String(e && e.message ? e.message : 'server_error');
    const status = msg === 'mail_not_configured' ? 400 : 500;
    return res.status(status).json({ ok:false, error: msg });
  }
});

// Backwards compatible alias (older UIs)
app.post('/campaigns/create', requireRole(['admin','supervisor']), (req, res) => {
  req.url = '/api/admin/campaigns/create';
  return app._router.handle(req, res);
});



// ===== Triggers (félautomatizált: kézi időzítés + azonnali küldés) =====
app.get('/api/admin/triggers/config', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const trig = getEmailTriggers(siteKey);
    const teasers = listProfileTeasers(siteKey);
    const profiles = listProfiles(siteKey).map(p=>({ id: p.id, nick: p.nick, age: p.age, city: p.city }));
    return res.json({ ok:true, triggers: trig.items || [], teasers: teasers || {}, profiles });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/admin/triggers/config', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    // normalize
    const clean = items.map(x=>({
      id: String(x.id || nanoid(10)),
      name: String(x.name || '').trim(),
      subject: String(x.subject || '').trim(),
      html: String(x.html || '').trim(),
      profileId: x.profileId ? String(x.profileId) : '',
      updatedAt: Date.now()
    })).filter(x=>x.subject && x.html);
    setEmailTriggers(siteKey, { items: clean });
    return res.json({ ok:true, count: clean.length });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/admin/triggers/teaser', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const profileId = String(req.body.profileId || '').trim();
    const teaser = String(req.body.teaser || '');
    if(!profileId) return res.status(400).json({ ok:false, error:'profileId_required' });
    setProfileTeaser(siteKey, profileId, teaser);
    return res.json({ ok:true });
  }catch(e){
    const msg = String(e && e.message ? e.message : 'server_error');
    return res.status(400).json({ ok:false, error: msg });
  }
});

app.post('/api/admin/triggers/send', requireRole(['admin','supervisor']), async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const triggerId = String(req.body.triggerId || '').trim();
    const sendAt = req.body.sendAt ? String(req.body.sendAt) : '';
    const mode = String(req.body.mode || '').trim(); // 'now' | 'schedule' | 'test'
    const testTo = String(req.body.testTo || '').trim().toLowerCase();

    const trig = getEmailTriggers(siteKey);
    const t = (trig.items || []).find(x=>String(x.id)===triggerId);
    if(!t) return res.status(404).json({ ok:false, error:'trigger_not_found' });

    const from = String(process.env.MAIL_FROM || process.env.SMTP_FROM || process.env.GMAIL_USER || 'support@forrorandi.hu');

    // Build vars (site + optional profile)
    const profile = t.profileId ? getProfile(siteKey, t.profileId) : null;
    const teaser = (profile && t.profileId) ? getProfileTeaser(siteKey, t.profileId) : '';
    const loginUrl = (process.env.SITE_LOGIN_URLS && process.env.SITE_LOGIN_URLS.split(',').find(x=>x.startsWith(siteKey+':')))
      ? String(process.env.SITE_LOGIN_URLS.split(',').find(x=>x.startsWith(siteKey+':')).split(':').slice(1).join(':'))
      : '';
    const vars = {
      SITE_NAME: siteKey,
      LOGIN_URL: loginUrl || '',
      PROFILE_NICK: profile ? escHtml(profile.nick||'') : '',
      PROFILE_TEASER: escHtml(teaser||'')
    };
    const html = renderTriggerTemplate(t.html, vars);
    const subject = renderTriggerTemplate(t.subject, vars);

    if(mode === 'test'){
      if(!testTo) return res.status(400).json({ ok:false, error:'testTo_required' });
      await sendCampaignEmail({ from, to: testTo, subject, html });
      return res.json({ ok:true, sent:true, test:true });
    }

    const recipients = listAllEmails(siteKey);
    if(!recipients.length) return res.status(400).json({ ok:false, error:'no_recipients' });
    if(recipients.length > 1500) return res.status(400).json({ ok:false, error:'too_many_recipients' });

    if(mode === 'schedule'){
      if(!sendAt) return res.status(400).json({ ok:false, error:'sendAt_required' });
      const sendAtMs = Date.parse(sendAt);
      if(!sendAtMs || Number.isNaN(sendAtMs)) return res.status(400).json({ ok:false, error:'bad_sendAt' });
      __scheduled.push({ id: 'trg_'+String(Date.now())+'_'+Math.random().toString(16).slice(2), siteKey, subject, html, recipients, sendAtMs, from, sent:false, triggerId });
      return res.json({ ok:true, scheduled:true, sendAt, count: recipients.length });
    }

    // default: send now
    for(const to of recipients){
      await sendCampaignEmail({ from, to, subject, html });
    }
    return res.json({ ok:true, sent:true, count: recipients.length });
  }catch(e){
    const msg = String(e && e.message ? e.message : 'server_error');
    const status = msg === 'mail_not_configured' ? 400 : 500;
    return res.status(status).json({ ok:false, error: msg });
  }
});

// Quick lookup by email to help manual credit operations
app.get('/api/admin/customer/by-email', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const email = String(req.query.email || '').trim().toLowerCase();
    if(!email) return res.status(400).json({ ok:false, error:'bad_request' });
    const c = findCustomerByEmail(siteKey, email);
    if(!c) return res.status(404).json({ ok:false, error:'customer_not_found' });
    return res.json({ ok:true, customer: { id: c.id, email: c.email, nick: c.nick, credits: Number(c.credits||0), promoCredits: Number(c.promoCredits||0) } });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Quick helper: find a customer by email in a site

app.get('/api/admin/customers/find', requireAdmin, (req, res) => {
  try{
    const siteKey = String(req.query.siteKey||'default');
    const q = String(req.query.q||'').toLowerCase().trim();
    const site = ensureSite(siteKey);
    const all = Object.values(site.customers || {});
    const hits = all.filter(c=>{
      if(!q) return true;
      const email = String(c.email||'').toLowerCase();
      const nick = String(c.nick||'').toLowerCase();
      const id = String(c.id||'').toLowerCase();
      return email.includes(q) || nick.includes(q) || id.includes(q);
    }).slice(0,50).map(c=>({
      id: c.id,
      email: c.email || '',
      nickname: c.nick || '',
      credits: totalCredits(c),
      totalPaid: Number(c.totalPaid||0),
      lastActivity: Number(c.lastActivity||c.lastSeen||0),
      suspended: !!c.suspended
    }));
    return res.json({ ok:true, customers: hits });
  }catch(e){
    return res.status(400).json({ ok:false, error:'bad_request' });
  }
});

// Mark a bank transfer order as paid and grant credits (admin/supervisor)
app.post('/api/admin/bank/mark-paid', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const orderId = String(req.body.orderId || '').trim();
    if(!orderId) return res.status(400).json({ ok:false, error:'bad_request' });
    const o = getBankTransferOrder(siteKey, orderId);
    if(!o) return res.status(404).json({ ok:false, error:'not_found' });
    if(String(o.status||'').toLowerCase() !== 'paid'){
      if(o.customerId){
        const credits = Number(o.credits||0);
        const amount = Number(o.amount||0);
        const currency = String(o.currency||'').toUpperCase() || 'HUF';
        adjustCredits(siteKey, o.customerId, credits, { kind:'purchase', amount, reason:'bank_transfer', actor:String(req.mod && req.mod.username||'staff') });
        addPurchase(siteKey, { provider:'bank_transfer', orderId, customerId: o.customerId, credits, amount, currency, status:'PAID', ts: now() });
      }
      markBankTransferPaid(siteKey, orderId, req.role || 'staff');
    }
    return res.json({ ok:true });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// --- Optional asset proxy for profile images ---
// If your frontend hosts /profiles/..., set ASSET_ORIGIN=https://forrorandi.hu
// Then any accidental requests to backend /profiles/... will redirect to ASSET_ORIGIN/profiles/...
app.get('/profiles/*', (req, res) => {
  const origin = String(process.env.ASSET_ORIGIN || '').replace(/\/+$/,'');
  if(!origin) return res.status(404).send('Profile assets are not served by backend. Set ASSET_ORIGIN or serve /profiles on frontend.');
  return res.redirect(origin + req.originalUrl);
});

// --- Media passthrough (optional helper for moderation UI) ---
app.get('/v1/media', (req, res) => {
  const rel = String(req.query.path || '').replace(/^\/+/, '');
  if(!rel) return res.status(400).send('missing path');
  const base = (process.env.MEDIA_ORIGIN || '').replace(/\/+$/,'');
  if(!base) return res.status(404).send('MEDIA_ORIGIN not configured');
  const url = base + '/' + rel;
  return res.redirect(url);
});

// --- Moderation auth (admin/supervisor) ---
// IMPORTANT: Render may restart containers at any time. In-memory sessions would be lost.
// Use a stateless signed token (JWT-like HS256) so tokens survive restarts.
const crypto = require('crypto');

function b64urlEncode(input){
  const b = Buffer.isBuffer(input) ? input : Buffer.from(String(input));
  return b.toString('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
}
function b64urlDecode(str){
  const s = String(str||'').replace(/-/g,'+').replace(/_/g,'/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  return Buffer.from(s + pad, 'base64').toString('utf8');
}
function hmacSha256(data, secret){
  return crypto.createHmac('sha256', secret).update(data).digest();
}
function constantTimeEq(a,b){
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if(ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function authSecret(){
  // Use JWT_SECRET if present; fall back to ADMIN_PASSWORD (better than nothing);
  // but for production you SHOULD set JWT_SECRET.
  return String(process.env.JWT_SECRET || process.env.ADMIN_PASSWORD || process.env.ADMIN_PASS || 'CHANGE_ME').trim();
}

function signModToken(payload){
  const p = Object.assign({}, payload || {});
  // default 7 days expiry
  if(!p.exp){ p.exp = Math.floor(Date.now()/1000) + 7*24*3600; }
  return signStaffToken(p);
}

// --- Customer auth (SzerelmesSzívek / ForroRandi frontend) ---
// Uses X-Site-Key header to separate data between sites.
const CUSTOMER_TOKEN_SECRET = process.env.CUSTOMER_TOKEN_SECRET || (process.env.JWT_SECRET || 'cust-secret-change-me');

function _b64url(buf){
  return Buffer.from(buf).toString('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
}
function _b64urlJson(obj){
  return _b64url(JSON.stringify(obj));
}
function _b64urlDecode(str){
  str = String(str||'').replace(/-/g,'+').replace(/_/g,'/');
  while(str.length % 4) str += '=';
  return Buffer.from(str,'base64').toString('utf8');
}
function signCustomerToken(payload){
  const body = _b64urlJson(payload);
  const sig = require('crypto').createHmac('sha256', CUSTOMER_TOKEN_SECRET).update(body).digest('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  return 'cust.' + body + '.' + sig;
}
function verifyCustomerToken(token){
  token = String(token||'');
  if(!token.startsWith('cust.')) return null;
  const parts = token.slice(5).split('.');
  if(parts.length !== 2) return null;
  const body = parts[0];
  const sig  = parts[1];
  const expect = require('crypto').createHmac('sha256', CUSTOMER_TOKEN_SECRET).update(body).digest('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  if(expect !== sig) return null;
  let payload = null;
  try{ payload = JSON.parse(_b64urlDecode(body)); }catch(_e){ return null; }
  if(payload && payload.exp && now() > Number(payload.exp)) return null;
  return payload;
}

function customerAuthFromReq(req){
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(.+)$/i);
  const token = m ? m[1] : (req.query.token ? String(req.query.token) : '');
  if(!token) return null;
  return verifyCustomerToken(token);
}
function requireCustomer(req, res, next){
  const c = customerAuthFromReq(req);
  if(!c) return res.status(401).json({ ok:false, error:'unauthorized' });
  // Ensure siteKey always exists (frontend also sends x-site-key)
  c.siteKey = c.siteKey || siteKeyFromReq(req);
  req.customer = c;
  next();
}

function siteKeyFromReq(req){
  const raw = String(req.headers['x-site-key'] || req.headers['x-site'] || req.query.siteKey || (req.body && req.body.siteKey) || '').trim();
  if(raw) return raw;

  // Fallback: infer from Origin / Referer hostname (for older frontends)
  try{
    const o = String(req.headers.origin || req.headers.referer || '').trim();
    if(o){
      const u = new URL(o);
      const host = String(u.hostname||'').trim().toLowerCase();
      if(host && host !== 'localhost' && host !== '127.0.0.1'){
        return host;
      }
    }
  }catch(_e){}
  return 'default';
}


function modLoginHandler(req,res){
  const body = req.body || {};
  const username = String(body.username ?? body.email ?? '').trim();
  const password = String(body.password ?? '').trim();

  // Default credentials (can be overridden by ENV on Render)
  const adminUser = process.env.ADMIN_USER || 'Admin';
  const adminPass = process.env.ADMIN_PASS || 'Sasfioka98';

  const sup1User  = process.env.SUP1_USER  || 'SupervisorGyuri';
  const sup1Pass  = process.env.SUP1_PASS  || 'Dobberman';

  const sup2User  = process.env.SUP2_USER  || 'Supervisor2';
  const sup2Pass  = process.env.SUP2_PASS  || 'Judit9895';

  let role = null;
  if (username === adminUser && password === adminPass) role = 'admin';
  else if ((username === sup1User && password === sup1Pass) || (username === sup2User && password === sup2Pass)) role = 'supervisor';

  if (!role) return res.status(401).json({ ok:false, error: 'unauthorized' });

  const token = signModToken({ role, username });
  return res.json({ token, role, username });
}

// Main login endpoint (new)
app.post('/api/mod/login', modLoginHandler);

// Compatibility alias (older Aenix builds)
app.post('/api/auth/login', modLoginHandler);

// --- Server-Sent Events (SSE) for near real-time moderation UI ---
// Aenix uses EventSource with ?token=... because SSE can't send Authorization headers.
const sseClients = new Set();
function sseSend(res, eventName, payload){
  try{
    res.write(`event: ${eventName}\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }catch(_e){}
}
app.get('/api/events', requireRole(['admin','supervisor']), (req, res) => {
  const filterSiteKey = String(req.query.siteKey || '').trim();
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if(res.flushHeaders) res.flushHeaders();

  // Initial hello
  sseSend(res, 'hello', { ok:true, ts: now(), build: BUILD_ID, siteKey: filterSiteKey || null });

  const client = { res, siteKey: filterSiteKey || null, role: (req.mod && req.mod.role) || '', username: (req.mod && req.mod.username) || '' };
  sseClients.add(client);

  const heartbeat = setInterval(()=>{
    sseSend(res, 'ping', { ts: now() });
  }, 25_000);

  req.on('close', ()=>{
    clearInterval(heartbeat);
    sseClients.delete(client);
    try{ res.end(); }catch(_e){}
  });
});

// Broadcast store events to SSE clients
try{
  events.on('message', (evt)=>{
    for(const c of sseClients){
      if(c.siteKey && String(c.siteKey) !== String(evt.siteKey)) continue;
      sseSend(c.res, 'message', evt);
    }
  });
  events.on('credits', (evt)=>{
    for(const c of sseClients){
      if(c.siteKey && String(c.siteKey) !== String(evt.siteKey)) continue;
      sseSend(c.res, 'credits', evt);
    }
  });
  events.on('internal', (evt)=>{
    for(const c of sseClients){
      sseSend(c.res, 'internal', evt);
    }
  });
}catch(_e){}

// --- Sites management (Aenix top gombok) ---
app.get('/api/admin/sites', requireRole(['admin','supervisor']), (req, res) => {
  try{
    return res.json({ ok:true, sites: listSites() });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/admin/sites', requireRole(['admin']), (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || '').trim();
    if(!siteKey) return res.status(400).json({ ok:false, error:'siteKey_required' });
    addSite(siteKey);
    return res.json({ ok:true, siteKey });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Delete a site (dangerous): removes all customers/messages for that site
app.delete('/api/admin/sites/:siteKey', requireRole(['admin']), (req, res) => {
  try{
    const siteKey = String(req.params.siteKey || '').trim();
    if(!siteKey) return res.status(400).json({ ok:false, error:'siteKey_required' });
    const ok = deleteSite(siteKey);
    if(!ok) return res.status(404).json({ ok:false, error:'not_found' });
    return res.json({ ok:true, siteKey });
  }catch(e){
    const msg = (e && e.message) ? e.message : 'server_error';
    const status = (msg === 'siteKey_required') ? 400 : 500;
    return res.status(status).json({ ok:false, error: msg });
  }
});

// --- Global training (központi tanítás) ---
app.get('/api/training/global', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const t = getGlobalTraining();
    return res.json({ ok:true, training: t });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/training/global', requireRole(['admin']), (req, res) => {
  try{
    const text = String(req.body.text || '');
    const t = setGlobalTraining(text, req.mod.username || req.mod.role);
    return res.json({ ok:true, training: t });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// --- Audit endpoints ---
app.get('/api/threads', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const limit = Math.min(2000, Math.max(10, Number(req.query.limit || 400)));
    const threads = listThreads(siteKey, limit);
    const out = threads.map(t => {
      const cust = getCustomer(siteKey, t.customerId) || { id: t.customerId, nick: t.customerId };
      const prof = getProfile(siteKey, t.profileId) || { id: t.profileId, nick: t.profileId };
      const msgs = getMessages(siteKey, t.id);
      const last = msgs.length ? msgs[msgs.length-1] : null;
      return {
        threadId: t.id,
        customerId: t.customerId,
        customerNick: cust.nick || t.customerId,
        profileId: t.profileId,
        profileNick: prof.nick || t.profileId,
        updatedAt: t.updatedAt,
        lastText: last ? (last.type==='image' ? '[KÉP]' : (last.text || '')) : '',
        suspended: !!cust.suspended
      };
    });
    return res.json({ ok:true, threads: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// ------------------------------
// Aenix "AUDIT + TANÍTÁS" kompatibilis API
// (Aenix_AUDIT_TRAIN.zip ezeket hívja)
// ------------------------------

// Login alias lives earlier (/api/mod/login) and is also exposed as /api/auth/login.

// Conversations list
app.get('/api/audit/conversations', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const threads = listThreads(siteKey, 5000);
    const out = threads.map(t => {
      const cust = getCustomer(siteKey, t.customerId) || { id:t.customerId, nick:t.customerId };
      const prof = getProfile(siteKey, t.profileId) || { id:t.profileId, nick:t.profileId };
      const msgs = getMessages(siteKey, t.id);
      const last = msgs.length ? msgs[msgs.length-1] : null;
      return {
        conversationId: t.id,
        updatedAt: t.updatedAt,
        customerNick: cust.nick || t.customerId,
        profileNick: prof.nick || t.profileId,
        lastText: last ? (last.type==='image' ? '[KÉP]' : (last.text || '')) : ''
      };
    });
    return res.json({ ok:true, conversations: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Conversation thread
app.get('/api/audit/thread', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const conversationId = String(req.query.conversationId || '').trim();
    if(!conversationId) return res.status(400).json({ ok:false, error:'conversationId_required' });

    const siteKey = conversationId.split('__')[0] || 'forrorandi.hu';
    const conv = getConversationById(siteKey, conversationId);
    if(!conv) return res.status(404).json({ ok:false, error:'not_found' });

    const cust = getCustomer(siteKey, conv.customerId) || { id:conv.customerId, nick:conv.customerId };
    const prof = getProfile(siteKey, conv.profileId) || { id:conv.profileId, nick:conv.profileId };
    const messages = getMessages(siteKey, conv.id);
    const notes = noteList(siteKey, conv.id);

    // Backwards compatible payload: Aenix thread view historically expected top-level fields too.
    const payload = {
      id: conv.id,
      siteKey,
      updatedAt: conv.updatedAt || 0,
      customer: {
        id: cust.id,
        nick: cust.nick,
        email: cust.email || '',
        avatar: cust.avatar || '',
        county: cust.county,
        city: cust.city,
        age: cust.age,
        credits: Number(cust.credits||0),
        suspended: !!cust.suspended,
        suspendReason: cust.suspendReason || ''
      },
      profile: {
        id: prof.id,
        nick: prof.nick,
        county: prof.county,
        city: prof.city,
        age: prof.age,
        photos: prof.photos || [],
        systemPrompt: prof.systemPrompt || ''
      },
      memory: (conv.memory ? conv.memory : { facts:[], summary:'', updatedAt:0 }),
      notes,
      messages
    };

    return res.json({ ok:true, conversation: payload, customer: payload.customer, profile: payload.profile, notes, messages });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// --- Audit helpers: profiles -> threads (profilonkénti beszélgetések) ---
app.get('/api/audit/profiles', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const profiles = listProfiles(siteKey, 5000);
    const threads = listThreads(siteKey, 5000);
    const map = new Map();
    for(const p of profiles){
      map.set(p.id, { id: p.id, nick: p.nick || p.id, threads: 0, customers: new Set() });
    }
    for(const t of threads){
      const pid = t.profileId;
      const cid = t.customerId;
      if(!map.has(pid)) map.set(pid, { id: pid, nick: pid, threads: 0, customers: new Set() });
      const it = map.get(pid);
      it.threads += 1;
      if(cid) it.customers.add(cid);
    }
    const out = Array.from(map.values()).map(x => ({ id:x.id, nick:x.nick, threads:x.threads, customers:x.customers.size }));
    out.sort((a,b)=> (b.threads-a.threads) || (a.nick.localeCompare(b.nick)));
    return res.json({ ok:true, profiles: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/audit/profileThreads', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const profileId = String(req.query.profileId || '').trim();
    if(!profileId) return res.status(400).json({ ok:false, error:'profileId_required' });
    const threads = listThreads(siteKey, 5000).filter(t => String(t.profileId||'') === profileId);
    const out = threads.map(t => {
      const c = getCustomer(siteKey, t.customerId) || { id:t.customerId, nick:'(ismeretlen)' };
      return {
        id: t.id,
        updatedAt: t.updatedAt || 0,
        customerId: t.customerId,
        customerNick: c.nick || c.id,
        lastMessageAt: t.updatedAt || 0
      };
    });
    out.sort((a,b)=> (b.updatedAt-a.updatedAt));
    return res.json({ ok:true, threads: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Notes (GET list / POST add)
app.get('/api/audit/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const conversationId = String(req.query.conversationId || '').trim();
    if(!conversationId) return res.status(400).json({ ok:false, error:'conversationId_required' });
    const siteKey = conversationId.split('__')[0] || 'forrorandi.hu';
    return res.json({ ok:true, notes: noteList(siteKey, conversationId) });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});
app.post('/api/audit/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const conversationId = String(req.body.conversationId || '').trim();
    const text = String(req.body.text || '').trim();
    if(!conversationId || !text) return res.status(400).json({ ok:false, error:'missing' });
    const siteKey = conversationId.split('__')[0] || 'forrorandi.hu';
    addNote(siteKey, conversationId, { by: req.mod.role, text });
    return res.json({ ok:true });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Training: list profiles + set per-profile systemPrompt
app.get('/api/training/profiles', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const profiles = listProfiles(siteKey, 5000).map(p => ({
      id: p.id,
      nick: p.nick || p.id,
      county: p.county || '',
      city: p.city || '',
      age: p.age || '',
      systemPrompt: p.systemPrompt || ''
    }));
    return res.json({ ok:true, profiles });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.put('/api/training/profile/:id', requireRole(['admin']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || req.body.siteKey || 'forrorandi.hu');
    const id = String(req.params.id || '').trim();
    // Accept either {note} or {systemPrompt}; we treat it as an immutable training entry (append-only)
    const note = String(req.body.note || req.body.text || req.body.systemPrompt || '').trim();
    if(!id) return res.status(400).json({ ok:false, error:'profile_id_required' });
    if(!note) return res.status(400).json({ ok:false, error:'note_required' });

    const prev = getProfile(siteKey, id) || { id, nick: id };
    const training = Array.isArray(prev.training) ? prev.training.slice(0) : [];
    const entry = {
      id: nanoid(10),
      ts: now(),
      by: (req.user && req.user.role) ? req.user.role : 'staff',
      text: note
    };
    training.push(entry);

    // Build embedded prompt text (append-only, undeletable) for the AI persona
    const embedded = training
      .slice(-200) // keep last 200 entries in prompt to avoid runaway size
      .map(e => `• [${new Date(e.ts).toISOString().slice(0,19).replace('T',' ')} | ${e.by}] ${e.text}`)
      .join('\n');

    const systemPrompt = embedded;

    const updated = upsertProfile(siteKey, { ...prev, id, training, systemPrompt });
    return res.json({ ok:true, profile: { id: updated.id, systemPrompt: updated.systemPrompt || '', trainingCount: (updated.training||[]).length } });
  }catch(e){
    console.error('training update error', e);
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/thread', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const threadId = String(req.query.threadId || '').trim();
    if(!threadId) return res.status(400).json({ ok:false, error:'threadId_required' });
    const siteKey = threadId.split('__')[0] || 'default';
    const conv = getConversationById(siteKey, threadId);
    if(!conv) return res.status(404).json({ ok:false, error:'not_found' });

    const cust = getCustomer(siteKey, conv.customerId) || { id: conv.customerId, nick: conv.customerId };
    const prof = getProfile(siteKey, conv.profileId) || { id: conv.profileId, nick: conv.profileId };

    const messages = getMessages(siteKey, conv.id).map(m => ({
      from: (m.from_kind === 'profile') ? 'operator' : 'client',
      ts: m.ts,
      text: m.text || '',
      img: m.img || ''
    }));

    return res.json({ ok:true, thread: {
      threadId: conv.id,
      userId: cust.id,
      profileNick: prof.nick,
      userMeta: { nick: cust.nick, age: cust.age, county: cust.county, city: cust.city },
      profileMeta: { age: prof.age, county: prof.county, city: prof.city },
      operatorId: 'AI',
      messages
    }});
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const threadId = String(req.query.threadId || '').trim();
    if(!threadId) return res.status(400).json({ ok:false, error:'threadId_required' });
    const siteKey = threadId.split('__')[0] || 'default';
    return res.json({ ok:true, notes: noteList(siteKey, threadId) });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const threadId = String(req.body.threadId || '').trim();
    if(!threadId) return res.status(400).json({ ok:false, error:'threadId_required' });
    const siteKey = threadId.split('__')[0] || 'default';
    const text = String(req.body.text || '').trim();
    if(!text) return res.status(400).json({ ok:false, error:'text_required' });
    const note = {
      id: nanoid(12),
      ts: now(),
      author: (req.mod && req.mod.id) ? req.mod.id : 'mod',
      text
    };
    addNote(siteKey, threadId, note);
    return res.json({ ok:true, note });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/admin/suspend', requireRole(['admin']), (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const customerId = String(req.body.customerId || '').trim();
    const suspended = !!req.body.suspended;
    const reason = String(req.body.reason || '');
    if(!customerId) return res.status(400).json({ ok:false, error:'customerId_required' });
    const c = setCustomerSuspended(siteKey, customerId, suspended, reason);
    return res.json({ ok:true, customer: { id: c.id, suspended: !!c.suspended, reason: c.suspendReason || '' } });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Legacy audit endpoints used by older pages
app.get('/api/audit/all', (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const threads = listThreads(siteKey, 1200);
    const entries = [];
    for(const t of threads){
      const cust = getCustomer(siteKey, t.customerId) || { id: t.customerId, nick: t.customerId };
      const prof = getProfile(siteKey, t.profileId) || { id: t.profileId, nick: t.profileId };
      const msgs = getMessages(siteKey, t.id);
      for(const m of msgs){
        entries.push({
          operatorId: 'AI',
          userId: cust.nick || cust.id,
          profileNick: prof.nick || prof.id,
          threadId: t.id,
          text: m.type==='image' ? '' : (m.text || ''),
          img: m.img || '',
          ts: m.ts,
          direction: (m.from_kind === 'user') ? 'in' : 'out'
        });
      }
    }
    return res.json({ ok:true, entries: entries.slice(-5000) });
  }catch(e){
    return res.status(500).json({ ok:false });
  }
});
app.get('/api/audit/operators', (req, res) => res.json({ ok:true, operators: ['AI'] }));

// --- Central OpenAI rules (editable) ---
app.get('/api/rules', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const r = getGlobalRules();
    return res.json({ ok:true, text: String(r.text || ''), updatedAt: Number(r.updatedAt||0), updatedBy: String(r.updatedBy||'') });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});


// --- Admin: import profiles.json for a siteKey (multipart or JSON) ---
app.post('/api/admin/importProfiles', requireRole(['admin','supervisor']), upload.single('file'), async (req, res) => {
  try{
    const siteKey = String((req.body && req.body.siteKey) || (req.query && req.query.siteKey) || 'forrorandi.hu').trim() || 'forrorandi.hu';
    let payload = null;

    if(req.file){
      const raw = fs.readFileSync(req.file.path, 'utf8');
      payload = JSON.parse(raw);
    }else if(req.body && req.body.profiles){
      payload = req.body;
    }else{
      return res.status(400).json({ ok:false, error:'no_profiles_payload' });
    }

    const profiles = Array.isArray(payload) ? payload : (Array.isArray(payload.profiles) ? payload.profiles : (Array.isArray(payload.items) ? payload.items : null));
    if(!profiles) return res.status(400).json({ ok:false, error:'profiles_array_required' });

    let count = 0;
    for(const p of profiles){
      if(!p) continue;
      const id = String(p.id || p.nick || '').trim();
      if(!id) continue;
      upsertProfile(siteKey, { ...p, id });
      count++;
    }

    return res.json({ ok:true, siteKey, imported: count });
  }catch(e){
    console.error('importProfiles error', e);
    return res.status(500).json({ ok:false, error:'server_error' });
  }finally{
    try{ if(req.file && req.file.path) fs.unlinkSync(req.file.path); }catch(_e){}
  }
});

// --- Internal chat (admin/supervisor) ---
app.get('/api/internal/messages', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const messages = listInternalMessages(2000);
    return res.json({ ok:true, messages });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/internal/messages', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const role = (req.mod && req.mod.role) ? req.mod.role : 'staff';
    const author = (req.mod && req.mod.username) ? String(req.mod.username) : ((req.mod && req.mod.id) ? String(req.mod.id) : '');
    const type = String((req.body && req.body.type) || 'text').toLowerCase();
    const text = String((req.body && req.body.text) || '').trim();
    const img = String((req.body && req.body.img) || '').trim();

    if(type === 'image'){
      if(!img) return res.status(400).json({ ok:false, error:'img_required' });
      const m = addInternalMessage(role, { type:'image', img, text }, author);
      return res.json({ ok:true, message: m });
    }

    if(!text) return res.status(400).json({ ok:false, error:'text_required' });
    const m = addInternalMessage(role, { type:'text', text }, author);
    return res.json({ ok:true, message: m });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/internal/upload', requireRole(['admin','supervisor']), upload.single('file'), (req, res) => {
  try{
    if(!req.file) return res.status(400).json({ ok:false, error:'no_file' });
    const ext = path.extname(req.file.originalname || '').slice(0, 10);
    const newName = nanoid(12) + (ext || '');
    const newPath = path.join(uploadsDir, newName);
    fs.renameSync(req.file.path, newPath);

    const base = process.env.PUBLIC_BASE_URL
      ? String(process.env.PUBLIC_BASE_URL).replace(/\/+$/,'')
      : `${req.protocol}://${req.get('host')}`;

    return res.json({ ok:true, url: `${base}/uploads/${encodeURIComponent(newName)}` });
  }catch(e){
    return res.status(500).json({ ok:false, error:'upload_failed' });
  }
});

app.post('/api/rules', requireRole(['admin']), (req, res) => {
  try{
    const text = String(req.body.text || '');
    const by = (req.mod && req.mod.id) ? String(req.mod.id) : 'mod';
    const r = setGlobalRules(text, by);
    return res.json({ ok:true, text: String(r.text||''), updatedAt: Number(r.updatedAt||0), updatedBy: String(r.updatedBy||'') });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// --- AI Control (Aenix): global automation toggles + logs (admin-only) ---
app.get('/api/admin/ai/control', requireRole(['admin']), (req, res) => {
  try{
    const ctl = getAiControl();
    // Backfill a default report email if empty
    if(!ctl.reportEmail){
      const def = String(process.env.ADMIN_REPORT_EMAIL || process.env.ADMIN_EMAIL || 'aranyizola@gmail.com').trim().toLowerCase();
      if(def) setAiControl({ reportEmail: def }, (req.mod && req.mod.id) ? String(req.mod.id) : 'admin');
    }
    return res.json({ ok:true, control: getAiControl() });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/admin/ai/control', requireRole(['admin']), (req, res) => {
  try{
    const by = (req.mod && req.mod.id) ? String(req.mod.id) : ((req.mod && req.mod.username) ? String(req.mod.username) : 'admin');
    const patch = req.body && typeof req.body === 'object' ? req.body : {};
    const ctl = setAiControl(patch, by);
    addAiLog({ type:'ai_control', message:`AI control updated by ${by}`, data: { enabled: !!ctl.enabled, supportAuto: !!ctl.supportAuto, emailAuto: !!ctl.emailAuto, campaignAuto: !!ctl.campaignAuto, reportAuto: !!ctl.reportAuto, reportEmail: ctl.reportEmail||'' } });
    return res.json({ ok:true, control: ctl });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/admin/ai/logs', requireRole(['admin']), (req, res) => {
  try{
    const limit = Number(req.query.limit || 120);
    const rows = listAiLogs(limit);
    return res.json({ ok:true, rows });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/audit', (req, res) => {
  // Compatibility alias for older UIs (same as /api/audit/all)
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const threads = listThreads(siteKey, 1200);
    const entries = [];
    for(const t of threads){
      const cust = getCustomer(siteKey, t.customerId) || { id: t.customerId, nick: t.customerId };
      const prof = getProfile(siteKey, t.profileId) || { id: t.profileId, nick: t.profileId };
      const msgs = getMessages(siteKey, t.id);
      for(const mm of msgs){
        entries.push({
          operatorId: 'AI',
          userId: cust.nick || cust.id,
          profileNick: prof.nick || prof.id,
          threadId: t.id,
          text: mm.type==='image' ? '' : (mm.text || ''),
          img: mm.img || '',
          ts: mm.ts,
          direction: (mm.from_kind === 'user') ? 'in' : 'out'
        });
      }
    }
    return res.json({ ok:true, entries: entries.slice(-5000) });
  }catch(e){
    return res.status(500).json({ ok:false });
  }
});


// --- 404 fallback (helps debugging wrong endpoints) ---
app.use((req, res) => {
  res.status(404).json({ ok:false, error:'not_found', method:req.method, path:req.path, build: BUILD_ID });
});

(async () => {
  await loadDb();

  // Seed marketing email lists from bundled txt files (optional)
  try{
    const seedMap = [
      { siteKey: 'forrorandi.hu', file: path.join(__dirname, '..', 'seed', 'forroandi.txt') },
      { siteKey: 'forrorandi', file: path.join(__dirname, '..', 'seed', 'forroandi.txt') },
      { siteKey: 'szerelmesszivek.hu', file: path.join(__dirname, '..', 'seed', 'szerelmesszivek.txt') },
      { siteKey: 'szerelmesszivek', file: path.join(__dirname, '..', 'seed', 'szerelmesszivek.txt') },
    ];
    for(const it of seedMap){
      if(fs.existsSync(it.file)){
        const lines = fs.readFileSync(it.file,'utf-8').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
        if(lines.length) addMarketingEmails(it.siteKey, lines);
      }
    }
  }catch(_e){}

  // Process delayed replies in the background (debounced per conversation)
  // NOTE: If the instance restarts, pending replies are persisted in db.json and will continue.
  setInterval(() => {
    processDueReplies().catch(() => {});
  }, 2500);
  // Kick once on boot
  processDueReplies().catch(() => {});
  
// --- AI automation runner (emails, Monday gifts, support assist) ---
const AI_TIMEZONE = process.env.AI_TIMEZONE || 'Europe/Budapest';
const DAILY_EMAIL_HOURS = (process.env.AI_DAILY_EMAIL_HOURS || '8,12,16,18,20')
  .split(',').map(x=>Number(String(x).trim())).filter(n=>Number.isFinite(n) && n>=0 && n<=23);

function getTzParts(tz){
  const dtf = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour12:false, year:'numeric', month:'2-digit', day:'2-digit', weekday:'short', hour:'2-digit', minute:'2-digit' });
  const parts = dtf.formatToParts(new Date());
  const m = {};
  for(const p of parts) m[p.type]=p.value;
  return {
    year: Number(m.year), month: Number(m.month), day: Number(m.day),
    hour: Number(m.hour), minute: Number(m.minute),
    weekday: String(m.weekday||'')
  };
}
function isoWeekKey(parts){
  // Rough ISO week key computed in UTC based on date parts
  const d = new Date(Date.UTC(parts.year, parts.month-1, parts.day));
  // Thursday in current week decides the year.
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay()||7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(),0,1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1)/7);
  const y = d.getUTCFullYear();
  return `${y}-W${String(weekNo).padStart(2,'0')}`;
}

async function runAiAutomationsTick(){
  try{
    const ctl = getAiControl();
    if(!ctl || !ctl.enabled) return;

    const parts = getTzParts(AI_TIMEZONE);

    // Monday gifts: once per ISO week
    if(parts.weekday.toLowerCase().startsWith('mon')){
      const wk = isoWeekKey(parts);
      const key = `weeklyGift:${wk}`;
      if(!getAiLastKey(key)){
        // Gift 100 credits to existing users (per site)
        for(const siteKey of listSites()){
          const customers = listCustomers(siteKey);
          for(const c of customers){
            const email = String(c.email||'').toLowerCase();
            const adminEmail = String(process.env.ADMIN_EMAIL || 'admin@forrorandi.hu').toLowerCase();
            if(email && email === adminEmail) continue; // admin unlimited, no need to gift
            try{
              adjustCredits(siteKey, c.id, 100);
              addCreditLedger({ siteKey, customerId: c.id, email: c.email||'', nick: c.nick||'', delta: 100, reason:'monday_gift', ts: Date.now() });
            }catch(_e){}
          }
          addAiLog({ type:'credits', siteKey, message:`Monday gift: +100 credits to ${customers.length} users`, data:{ count: customers.length, week: wk }});
        }
        setAiLastKey(key, Date.now());
      }
    }

    // Daily scheduled reminder emails (8,12,16,18,20 by default)
    if(parts.minute === 0 && DAILY_EMAIL_HOURS.includes(parts.hour)){
      const key = `dailyEmail:${parts.year}-${parts.month}-${parts.day}:${parts.hour}`;
      if(!getAiLastKey(key) && (ctl.emailAuto || ctl.campaignAuto)){
        for(const siteKey of listSites()){
          const emails = listAllEmails(siteKey);
          if(!emails.length) continue;
          // pick a random profile as sender persona
          const profs = listProfiles(siteKey);
          const senderProfile = profs && profs.length ? profs[Math.floor(Math.random()*profs.length)] : { nick:'Egy kedves tag' };
          const tod = (parts.hour<=9) ? 'morning' : (parts.hour<=13) ? 'noon' : (parts.hour<=17) ? 'afternoon' : 'evening';
          let sent = 0;
          for(const email of emails){
            const cust = findCustomerByEmail(siteKey, email) || { email, nick: email.split('@')[0] };
            const { subject, html } = await generateMarketingEmail({ siteKey, profile: senderProfile, customer: cust, timeOfDay: tod, kind:'campaign', customRulesText: (getGlobalRules().text||'') });
            try{
              const from = process.env.MAIL_FROM || `${String(siteKey||'site')} <${String(process.env.MAIL_FROM_EMAIL||process.env.GMAIL_USER||'no-reply@forrorandi.hu')}>`;
              await sendCampaignEmail({ from, to: email, subject, html });
              sent++;
            }catch(e){
              addAiLog({ type:'email_error', siteKey, message:`Email send failed to ${email}: ${String(e&&e.message||e)}` });
            }
          }
          addAiLog({ type:'email', siteKey, message:`Scheduled email ${parts.hour}:00 sent to ${sent}/${emails.length}` });
        }
        setAiLastKey(key, Date.now());
      }
    }

    // Admin report email from "Anecta" (friendly, human-like) - admin only
    if(parts.minute === 0 && DAILY_EMAIL_HOURS.includes(parts.hour)){
      const key = `adminReport:${parts.year}-${parts.month}-${parts.day}:${parts.hour}`;
      if(!getAiLastKey(key) && !!ctl.reportAuto){
        const to = String(ctl.reportEmail || process.env.ADMIN_REPORT_EMAIL || process.env.ADMIN_EMAIL || 'aranyizola@gmail.com').trim().toLowerCase();
        if(to){
          try{
            const sites = listSites();
            let totalCustomers = 0;
            let totalPaying = 0;
            let totalOnline = 0;
            for(const sk of sites){
              try{
                const cs = listCustomers(sk);
                totalCustomers += cs.length;
                totalPaying += cs.filter(x=>Number(x && x.creditsPaidTotal || x && x.paidTotal || 0) > 0).length;
                totalOnline += (listOnline(sk) || []).length;
              }catch(_e){}
            }

            const when = `${String(parts.year).padStart(4,'0')}-${String(parts.month).padStart(2,'0')}-${String(parts.day).padStart(2,'0')} ${String(parts.hour).padStart(2,'0')}:00`;
            const subject = `Anecta jelentés • ${when}`;
            const html = `
              <div style="font-family:Arial,sans-serif;line-height:1.5">
                <p><b>Szia Spensz ✨</b></p>
                <p>Hoztam a friss helyzetképet. Nem CEO-rideg táblázat, inkább emberi összefoglaló, hogy lásd, merre fúj a szél.</p>
                <ul>
                  <li><b>Oldalak:</b> ${sites.length}</li>
                  <li><b>Regisztrált felhasználók összesen:</b> ${totalCustomers}</li>
                  <li><b>Fizetett (becslés):</b> ${totalPaying}</li>
                  <li><b>Online most:</b> ${totalOnline}</li>
                </ul>
                <p style="margin-top:12px"><b>Mit csinált az AI mostanában?</b><br/>
                ${listAiLogs(12).map(r=>`<div style="opacity:.9">• <span style="opacity:.7">${new Date(r.ts).toLocaleString('hu-HU')}</span> ${String(r.siteKey||'')?`<b>[${r.siteKey}]</b> `:''}${String(r.message||'')}</div>`).join('') || '<span style="opacity:.7">(Nincs friss bejegyzés.)</span>'}
                </p>
                <p style="margin-top:14px">Ha szeretnéd, kérsz tőlem külön fókuszt: <i>support, kampány, kreditek, vagy konverzió</i>. Csak szólj, és a következő jelentést már úgy hozom. 💬</p>
                <p style="opacity:.7;margin-top:18px">Anecta</p>
              </div>
            `;

            const from = String(process.env.MAIL_FROM || process.env.SMTP_FROM || process.env.GMAIL_USER || 'support@forrorandi.hu');
            await sendCampaignEmail({ from, to, subject, html });
            addAiLog({ type:'report', message:`Anecta report sent to ${to} (${parts.hour}:00)` });
            setAiLastKey(key, Date.now());
          }catch(e){
            addAiLog({ type:'report_error', message:`Anecta report failed: ${String(e&&e.message||e)}` });
          }
        }
      }
    }
  }catch(e){
    try{ addAiLog({ type:'error', message:`AI automation tick error: ${String(e&&e.message||e)}` }); }catch(_e){}
  }
}
// Run tick every minute (best-effort)
setInterval(runAiAutomationsTick, 60_000);
setTimeout(runAiAutomationsTick, 5_000);

app.listen(PORT, () => {
    console.log(`ForroRandi AI backend listening on :${PORT}`);
  });
})();