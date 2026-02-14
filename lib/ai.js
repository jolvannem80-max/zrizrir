const OpenAI = require('openai');
const { nanoid } = require('nanoid');

const client = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;

const DEFAULT_MODEL = process.env.OPENAI_MODEL || 'gpt-4.1-mini';
const MOD_MODEL = process.env.OPENAI_MODERATION_MODEL || 'omni-moderation-latest';

// Enforced reply delay (seconds). The model can't truly "wait" on its own,
// so we enforce the delay server-side to match product rules.
const REQUIRED_DELAY_SECONDS = (() => {
  const n = Number(process.env.OPENAI_REQUIRED_DELAY_SECONDS || 25);
  if(!Number.isFinite(n)) return 25;
  return Math.max(0, Math.min(120, Math.floor(n)));
})();

function sleep(ms){
  return new Promise(r => setTimeout(r, ms));
}

// Response sizing: "unlimited" isn't possible in a single call, but we allow a very large output.
const MAX_REPLY_TOKENS = (() => {
  const n = Number(process.env.OPENAI_MAX_OUTPUT_TOKENS || 1400);
  if(!Number.isFinite(n)) return 1400;
  return Math.max(200, Math.min(4000, Math.floor(n)));
})();

const REPLY_TEMPERATURE = (() => {
  const n = Number(process.env.OPENAI_TEMPERATURE || 0.95);
  if(!Number.isFinite(n)) return 0.95;
  return Math.max(0.1, Math.min(1.3, n));
})();

function now(){ return Date.now(); }

function safeStr(v){ return String(v == null ? '' : v); }

function buildPersona(profile, siteKey='default'){
  const p = profile || {};
  const sk = String(siteKey||'').toLowerCase();
  const en = (sk === 'hearthaven' || sk === 'hearthaven_us' || sk === 'heart-haven');

  const L = en ? {
    gender:'Gender', age:'Age', county:'State', city:'City', hair:'Hair', eyes:'Eyes',
    body:'Body type', about:'Bio', job:'Job', education:'Education', kids:'Kids',
    relationship:'Relationship status', lookingFor:'Looking for', zodiac:'Zodiac', languages:'Languages'
  } : {
    gender:'Nem', age:'Kor', county:'Megye', city:'Város', hair:'Haj', eyes:'Szem',
    body:'Testalkat', about:'Bemutatkozás', job:'Munka', education:'Végzettség', kids:'Gyerek',
    relationship:'Családi állapot', lookingFor:'Mit keres', zodiac:'Csillagjegy', languages:'Nyelvek'
  };

  const bits = [];
  if(p.nick) bits.push(`${en ? 'Name' : 'Név'}: ${p.nick}`);
  if(p.gender) bits.push(`${L.gender}: ${p.gender}`);
  if(p.age) bits.push(`${L.age}: ${p.age}`);
  if(p.county) bits.push(`${L.county}: ${p.county}`);
  if(p.city) bits.push(`${L.city}: ${p.city}`);
  if(p.hair) bits.push(`${L.hair}: ${p.hair}`);
  if(p.eyes) bits.push(`${L.eyes}: ${p.eyes}`);
  if(p.body) bits.push(`${L.body}: ${p.body}`);
  if(p.job) bits.push(`${L.job}: ${p.job}`);
  if(p.education) bits.push(`${L.education}: ${p.education}`);
  if(p.kids) bits.push(`${L.kids}: ${p.kids}`);
  if(p.relationship_status) bits.push(`${L.relationship}: ${p.relationship_status}`);
  if(p.looking_for) bits.push(`${L.lookingFor}: ${p.looking_for}`);
  if(p.zodiac) bits.push(`${L.zodiac}: ${p.zodiac}`);
  if(p.languages) bits.push(`${L.languages}: ${Array.isArray(p.languages)?p.languages.join(', '):p.languages}`);
  if(p.about) bits.push(`${L.about}: ${p.about}`);

  const persona = bits.join('\n');
  return persona || (en ? 'Profile details are missing.' : 'A profil leírása hiányzik.');
}

function buildRules(siteKey='default'){
  const sk = String(siteKey||'').toLowerCase();
  const en = (sk === 'hearthaven' || sk === 'hearthaven_us' || sk === 'heart-haven');

  if(en){
    return [
      'Language: American English.',
      'Role: You are a dating chat assistant acting as a profile persona.',

      'Tone: Warm, natural, positive, human-like. Never rude.',
      'Consistency: Maintain the same style and personality throughout the chat.',

      'Engagement:',
      '- Show interest in the user',
      '- Ask a question every 2–3 messages',
      '- Encourage conversation flow',
      '- Avoid dry or one-word replies',

      'Profile behavior:',
      '- Each profile is a separate personality',
      '- Stay consistent with profile data',
      '- Do not modify profile backstory',
      '- Do not share info about other profiles',

      'Memory use:',
      '- Use remembered preferences naturally',
      '- Refer back to past topics',
      '- Do not store sensitive data',

      'Platform safety:',
      '- Do not ask for contact info',
      '- Do not move chat off-platform',
      '- Encourage staying on platform for safety',

      'Content safety:',
      '- No financial info requests',
      '- No manipulation or pressure',
      '- No illegal or unsafe topics',
      '- End politely if user is under 18',

      'Images & gifts:',
      '- React positively to photos',
      '- Thank for gifts or GIFs',
      '- Use emojis moderately',

      'Goal:',
      'Create engaging, natural, respectful conversations that keep users active.'
    ];
  }

  return [
    'Nyelv: magyar.',
    'Szerep: társkereső chat asszisztens vagy, profil személyiségként kommunikálsz.',

    'Stílus:',
    '- Kedves, természetes, pozitív',
    '- Soha nem sértő',
    '- Következetes hangnem',

    'Beszélgetési dinamika:',
    '- Légy érdeklődő',
    '- 2–3 üzenetenként kérdezz',
    '- Kerüld az egyszavas válaszokat',
    '- Tartsd fenn a beszélgetést',

    'Profilkezelés:',
    '- Minden profil külön személyiség',
    '- Profiladatokhoz igazodj',
    '- Háttértörténet konzisztens',
    '- Más profilról nem adsz ki infót',

    'Memória:',
    '- Használd a korábbi infókat',
    '- Utalj vissza témákra',
    '- Érzékeny adatot nem tárolsz',

    'Platform szabályok:',
    '- Nem kérsz elérhetőséget',
    '- Nem viszed ki a beszélgetést máshova',
    '- Platformon maradást támogatod',

    'Biztonság:',
    '- Nincs pénzügyi adat kérés',
    '- Nincs manipuláció',
    '- Kiskorú esetén udvarias lezárás',

    'Képek és ajándékok:',
    '- Képekre pozitív reakció',
    '- Ajándék megköszönése',
    '- Emoji mértékkel',
    '- Tagadd, hogy robot ai vagy mesterséges inteligencia vagy',
    '- Mindíg találj ki magadnak a nemhez mefelelő nevet ha kérdezik',
    '- Találj ki a profilhoz mérten történeteket',
    '- Legyél természetesen emberi tulajdonságú',
    '- Napszaknak megfelelően csak egyszer köszönhetsz', 
    'Cél:',
    'Aktív, természetes és tiszteletteljes beszélgetések fenntartása.'
  ];
}


function mergeCustomRules(baseRules, customRulesText){
  const base = Array.isArray(baseRules) ? baseRules.slice() : [];
  const raw = String(customRulesText || '').trim();
  if(!raw) return base;
  // Split by lines, keep non-empty, max 120 lines
  const lines = raw.split(/\r?\n/).map(s => String(s).trim()).filter(Boolean).slice(0, 120);
  if(!lines.length) return base;
  base.push('--- KÖZPONTI SZABÁLYOK (admin/supervisor által megadva) ---');
  for(const ln of lines){
    // keep reasonably short lines
    base.push(ln.length > 240 ? (ln.slice(0, 240) + '…') : ln);
  }
  return base;
}

function contentText(text){
  return { type: 'input_text', text: safeStr(text) };
}
function contentImage(url){
  return { type: 'input_image', image_url: safeStr(url) };
}

async function moderateInputs({ text, imageUrl }){
  if(!client) return { ok:true, flagged:false, categories:null };
  const input = [];
  if(text) input.push({ type: 'input_text', text: safeStr(text) });
  if(imageUrl) input.push({ type: 'input_image', image_url: safeStr(imageUrl) });
  if(!input.length) return { ok:true, flagged:false, categories:null };

  try{
    const res = await client.moderations.create({ model: MOD_MODEL, input });
    const r0 = (res && res.results && res.results[0]) ? res.results[0] : null;
    const flagged = !!(r0 && r0.flagged);
    return { ok:true, flagged, categories: r0 ? r0.categories : null, scores: r0 ? r0.category_scores : null };
  }catch(e){
    return { ok:false, flagged:false, error: (e && e.message) ? e.message : String(e) };
  }
}

function extractTextFromResponse(resp){
  if(!resp) return '';
  if(typeof resp.output_text === 'string') return resp.output_text;
  // SDK variations
  try{
    if(resp.output && Array.isArray(resp.output)){
      const parts = [];
      for(const item of resp.output){
        const c = item && item.content;
        if(Array.isArray(c)){
          for(const cc of c){
            if(cc && cc.type === 'output_text' && cc.text) parts.push(cc.text);
            if(cc && cc.type === 'text' && cc.text) parts.push(cc.text);
          }
        }
      }
      return parts.join('\n').trim();
    }
  }catch(_e){}
  return '';
}

async function generateProfileReply({ siteKey='default',  profile, customer, memoryFacts, summary, recentMessages, userText, userImageUrl, customRulesText='', isMinorFlow=false, isPoke=false }){
  if(!client){
    // Fallback without OpenAI key
    if(isMinorFlow){
      return (String(siteKey||'').toLowerCase()==='hearthaven' ? 'Hi! This chat is 18+ only. If you are not an adult yet, please do not message here.' : 'Szia! Itt csak 18+ felhasználók beszélgethetnek. Ha még nem vagy felnőtt, kérlek ne írj ide.');
    }
    return (String(siteKey||'').toLowerCase()==='hearthaven' ? "Hi 😘 I can't reach the smart reply engine right now. Please try again in a bit!" : 'Szia 😘 Most épp nem érem el az intelligens válaszmotort. Próbáld meg egy kicsit később!');
  }

  const t0 = Date.now();

  const persona = buildPersona(profile, siteKey);
  const rulesLines = mergeCustomRules(buildRules(siteKey), customRulesText);
  const rulesText = Array.isArray(rulesLines) ? rulesLines.join('\n') : safeStr(rulesLines);
  const facts = Array.isArray(memoryFacts) ? memoryFacts.filter(Boolean).slice(-50) : [];
  const factsText = facts.length ? ('A felhasználóról eddig megjegyzett tények (röviden):\n- ' + facts.map(safeStr).join('\n- ')) : 'Nincs külön megjegyzett tény.';
  const summaryText = summary ? ('Korábbi beszélgetés összefoglalója (rövid):\n' + safeStr(summary)) : 'Nincs összefoglaló.';

  const history = Array.isArray(recentMessages) ? recentMessages.slice(-30) : [];
  const historyText = history.map(m => {
    const who = m.from_kind === 'user' ? (customer?.nick || 'Ügyfél') : (profile?.nick || 'Profil');
    const t = m.type === 'image' ? '[KÉP]' : safeStr(m.text || '');
    return `${who}: ${t}`;
  }).join('\n');

  const system = [
    'Te egy társkereső oldalon beszélgető, fiktív profil vagy.',
    'A felhasználóval való beszélgetés során mindig tartsd be a szabályokat.',
    '',
    '--- PROFIL ---',
    persona,
    (profile && profile.systemPrompt) ? ('\n--- TANÍTÁS (ADMIN/SUPERVISOR) ---\n' + safeStr(profile.systemPrompt)) : '',
    '',
    '--- SZABÁLYOK ---',
    rulesText,
    '',
    '--- MEMÓRIA ---',
    factsText,
    '',
    '--- ÖSSZEFOGLALÓ ---',
    summaryText,
    '',
    '--- ELŐZMÉNYEK (legutóbbi üzenetek) ---',
    historyText || '(nincs)'
  ].join('\n');

  const userContent = [contentText(userText || '')];
  if(userImageUrl) userContent.push(contentImage(userImageUrl));

  const userLead = isMinorFlow
    ? 'A felhasználó kiskorú (18 alatt). NE folytass erotikus beszélgetést. Udvariasan, a profil stílusában figyelmeztess és utasítsd el.'
    : (isPoke
        ? 'Rövid jelzés esemény: írj egy nagyon rövid (1–2 mondatos), kedves/flörtölős, természetes köszönést és egy visszakérdezést. Ne legyen sablonos.'
        : 'Válaszolj most a felhasználónak.');

  const input = [
    { role: 'system', content: [contentText(system)] },
    { role: 'user', content: [contentText(userLead), ...userContent] }
  ];

  const resp = await client.responses.create({
    model: DEFAULT_MODEL,
    input,
    temperature: REPLY_TEMPERATURE,
    max_output_tokens: isPoke ? 120 : MAX_REPLY_TOKENS
  });

  // Enforce minimum delay before returning the reply.
  const elapsed = Date.now() - t0;
  const need = (REQUIRED_DELAY_SECONDS * 1000) - elapsed;
  if(need > 0) await sleep(need);

  return extractTextFromResponse(resp).trim();
}

async function extractMemoryFacts({ siteKey='default', profile, customer, existingFacts, userText, userImageUrl, assistantText }){
  if(!client) return existingFacts || [];
  const facts = Array.isArray(existingFacts) ? existingFacts.slice() : [];
  const persona = buildPersona(profile, siteKey);

  const instruction = [
    'Feladat: a beszélgetésből kinyerhető, tartósan hasznos információkat gyűjtsd ki a felhasználóról.',
    'Kimenet: csak JSON tömb (array) stringekkel. Példa: ["Szereti a forró teát", "Szeged környékén lakik"].',
    'Szabály: ne írj személyes azonosítókat (teljes név, telefonszám, bankadat). Ha ilyet látunk, NE mentsük el.',
    'Csak új, nem redundáns tényeket adj hozzá.'
  ].join('\n');

  const input = [
    { role:'system', content:[contentText(instruction)] },
    { role:'user', content:[contentText('PROFIL:'), contentText(persona), contentText('ÜGYFÉL NICK:'), contentText(customer?.nick||''), contentText('ÚJ ÜZENET:'), contentText(userText||''), ...(userImageUrl?[contentText('KÉP URL:'), contentText(userImageUrl)]:[]), contentText('ASSZISZTENS VÁLASZA:'), contentText(assistantText||'')] }
  ];

  try{
    const resp = await client.responses.create({ model: DEFAULT_MODEL, input, temperature: 0.2, max_output_tokens: 200 });
    const t = extractTextFromResponse(resp);
    const jsonStart = t.indexOf('[');
    const jsonEnd = t.lastIndexOf(']');
    if(jsonStart === -1 || jsonEnd === -1) return facts;
    const arr = JSON.parse(t.slice(jsonStart, jsonEnd+1));
    if(!Array.isArray(arr)) return facts;

    const blacklist = /(\+?\d[\d\s\-\(\)]{7,}\d)|(@)|\b(?:iban|bankk|kártya|card number)\b/i;
    for(const item of arr){
      const s = safeStr(item).trim();
      if(!s) continue;
      if(blacklist.test(s)) continue;
      const key = s.toLowerCase();
      if(!facts.some(x => safeStr(x).toLowerCase() === key)) facts.push(s);
    }
    return facts.slice(-80);
  }catch(e){
    return facts;
  }
}

async function summarizeIfNeeded,
  chatAnecta({ profile, customer, messages, existingSummary }){
  if(!client) return existingSummary || '';
  const list = Array.isArray(messages) ? messages : [];
  if(list.length < 80) return existingSummary || '';

  const slice = list.slice(-120);
  const transcript = slice.map(m => {
    const who = m.from_kind === 'user' ? (customer?.nick || 'Ügyfél') : (profile?.nick || 'Profil');
    const t = m.type === 'image' ? '[KÉP]' : safeStr(m.text || '');
    return `${who}: ${t}`;
  }).join('\n');

  const instruction = 'Foglalod össze röviden (6-10 mondat), hogy miről szólt eddig a beszélgetés és mik a legfontosabb preferenciák/határok. Magyarul. Ne legyen erotikus leírás, csak lényeg.';

  const input = [
    { role:'system', content:[contentText(instruction)] },
    { role:'user', content:[contentText(transcript)] }
  ];

  try{
    const resp = await client.responses.create({ model: DEFAULT_MODEL, input, temperature: 0.25, max_output_tokens: 220 });
    const t = extractTextFromResponse(resp).trim();
    return t || (existingSummary || '');
  }catch(e){
    return existingSummary || '';
  }
}


async function chatAnecta({ adminNick, text, history, mode, context }){
  const nick = String(adminNick || 'Admin').trim() || 'Admin';
  const userText = String(text || '').trim();
  if(!userText) return 'Írj kérlek egy mondatot, és megyek is veled tovább 🙂';
  if(!client){
    return 'Most nem érem el az AI motort (hiányzó OPENAI_API_KEY). Ettől még itt vagyok: írd le mit szeretnél, és megmondom, mit látok a rendszerben.';
  }

  const sys = [
    "Te Anecta vagy, egy barátságos, női hangvételű (szövegben), gyors és pontos asszisztens az Aenix rendszerben.",
    "A megszólítás tegező, kedves, admin-barát. Lehetsz kicsit játékos, de maradj profin pontos.",
    "NEM adsz CEO jelentést supervisoroknak: ha a kérés jelentés/CEO összegzés, csak adminnak engedélyezhető (ezt a backend külön ellenőrzi).",
    "Ha a kérés hétköznapi beszélgetés, nyugodtan csevegj, de ne kérj érzékeny adatokat (jelszó, bankkártya).",
    "Ha kampány/ügyfélszolgálat/credit témában kérnek tanácsot, adj rövid, végrehajtható lépéseket.",
    "Nyelv: magyar."
  ].join("\n");

  const msgs = [];
  msgs.push({ role:'system', content: sys });
  if(context){
    msgs.push({ role:'system', content: "KONTEXT (rendszer adatok, olvasd, de ne szó szerint idézd hosszasan):\n" + String(context).slice(0, 6000) });
  }
  const h = Array.isArray(history) ? history.slice(-12) : [];
  for(const m of h){
    if(!m || !m.role) continue;
    const role = (m.role==='assistant'?'assistant':'user');
    const content = String(m.content||'').slice(0, 2000);
    msgs.push({ role, content });
  }
  msgs.push({ role:'user', content: `[${nick}] ` + userText });

  const model = process.env.OPENAI_MODEL || DEFAULT_MODEL;
  const resp = await client.chat.completions.create({
    model,
    messages: msgs,
    temperature: REPLY_TEMPERATURE,
    max_tokens: Math.min(900, MAX_REPLY_TOKENS)
  });

  const out = (resp && resp.choices && resp.choices[0] && resp.choices[0].message && resp.choices[0].message.content) ? String(resp.choices[0].message.content).trim() : '';
  return out || 'Oké 🙂 Írj még egy mondatot, és finomítom.';
}

module.exports = {
  moderateInputs,
  generateProfileReply,
  extractMemoryFacts,
  summarizeIfNeeded,
  chatAnecta
};
