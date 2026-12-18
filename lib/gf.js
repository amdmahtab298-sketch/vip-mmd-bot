'use strict';

// ---------------- .gf — Virtual Girlfriend system ----------------
// User ka approved workflow (2026-12-05):
//  - .gf likhne par pehle GF ka NAAM set hota hai — bot prompt bhejta hai,
//    member usi message par reply karke naam likhta hai, wahi naam us member
//    ki GF ka set ho jata hai. Har member ki apni alag GF.
//  - Baat Gemini AI (AI.chatReply) se real-time hoti hai, poori GF feel ke
//    saath: mood, roothna-manana, jealousy, love meter + levels, style modes.
//  - Har member ki "diary" DB me save rehti hai (naam, pasand, baatein,
//    facts) — GF purani baat yaad karke jawab deti hai, restart par bhi.
//  - Dusra member kisi ki GF ke message par reply kare to GF jawab degi,
//    lekin loyalty ke saath (wo sirf apne wale ki hai). Owner GF ko aam
//    baat me bol de "kisi ko reply mat karo" to setting save ho jati hai
//    aur GF uske baad dusron ko jawab nahi deti.
//  - Loop safety: GF system ke bheje hue saare message IDs gfBotMsgs me
//    register hote hain — bot apne hi message ko kabhi member ki baat
//    samajh kar jawab nahi dega (self-bot mode me owner bhi fromMe hai).

const H = require('./helpers');
const AI = require('./ai');
const KV = require('./kv');
const store = require('./store');
const config = require('../config');
const { apiGetBuffer } = require('./api');

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// ---------- IST time ----------
function istNow() { return new Date(Date.now() + 5.5 * 3600 * 1000); }
function istDateStr() {
  const d = istNow();
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}
function istPeriod() {
  const h = istNow().getUTCHours();
  if (h < 5) return 'aadhi raat';
  if (h < 12) return 'subah';
  if (h < 17) return 'dopahar';
  if (h < 21) return 'shaam';
  return 'raat';
}

// ---------- banks ----------
const PETS = ['Babu', 'Shona', 'Jaan', 'Sweetu', 'Meri Jaan', 'Bachcha'];
const GF_COLORS = ['gulabi', 'laal', 'neela', 'peela', 'hara', 'safed'];
const GF_FOODS = ['momos', 'pani puri', 'pizza', 'biryani', 'maggi', 'chole bhature', 'ice cream'];
const GF_PLACES = ['Manali', 'Goa', 'pahadon wali jagah', 'samundar kinare', 'Maldives'];
const LIFE_FRIENDS = ['Neha', 'Sneha', 'Kajal', 'Ritu', 'Pooja'];
const LIFE_PLACES = ['college', 'office', 'coaching'];
const LOOKS = [
  'young indian woman with long black hair wearing a pink kurti, gentle natural smile, portrait selfie, soft daylight, photorealistic',
  'young indian woman with wavy dark brown hair wearing a blue saree, soft smile, portrait, warm light, photorealistic',
  'young indian woman with long straight black hair wearing a yellow salwar suit, cheerful smile, portrait, daylight, photorealistic',
  'young indian woman with shoulder length black hair wearing a red dress, sweet smile, portrait, soft evening light, photorealistic',
];
const QUIZ_SYNONYMS = {
  gulabi: ['gulabi', 'pink'], laal: ['laal', 'red'], neela: ['neela', 'blue'],
  peela: ['peela', 'yellow'], hara: ['hara', 'green'], safed: ['safed', 'white'],
  momos: ['momo'], 'pani puri': ['pani puri', 'golgapp'], pizza: ['pizza'],
  biryani: ['biryani'], maggi: ['maggi'], 'chole bhature': ['chole'],
  'ice cream': ['ice cream', 'icecream'],
  Manali: ['manali'], Goa: ['goa'], 'pahadon wali jagah': ['pahad', 'mountain'],
  'samundar kinare': ['samundar', 'beach', 'sea'], Maldives: ['maldives'],
};
const SHAYARI = [
  'Tumhari ek muskurahat par fida hai ye dil,\nTum paas ho to har mushkil bhi aasan si lagti hai 💌',
  'Chand ko dekha to tum yaad aaye,\nTaaron ko dekha to tum yaad aaye,\nLagta hai is dil ko bas tum hi tum yaad aaye 💌',
  'Dooriyon se rishte kamzor nahi hote,\nJo dil me base ho, wo kabhi door nahi hote 💌',
  'Tum mile to laga khuda ne dua sun li,\nMeri khali si zindagi me khushiyon ki barsaat kar di 💌',
  'Har pal tumhe yaad karna aadat si hai,\nHar saans me tumhara naam lena ibadat si hai 💌',
];
const FALLBACK = {
  romantic: [
    'Babu, network thoda slow hai par mera dil bilkul tumhare paas hai 💖 Kuch aur batao na...',
    'Hmm... tumhari baat sun kar dil khush ho gaya 🌸 Thoda aur bolo na, sun rahi hu.',
    'Abhi jawab thoda atak raha hai, par main yahin hu — sirf tumhari 💖',
  ],
  nakhre: [
    'Huh, network bhi aaj nakhre kar raha hai 😤 Par tum batao, kya chal raha hai?',
    'Acha acha, sun liya 😒 Network slow hai, mera jawab thoda ruk raha hai.',
  ],
  caring: [
    'Babu, jawab thoda slow aa raha hai, tum pareshan mat hona 🤗 Main yahin hu, batao kya hua?',
    'Tum apna khayal rakho, main bas yahin hu tumhare saath 💖',
  ],
  roothi: ['Hmph. 😤', '...thik hai. 🙄', 'Hmm. Jo bhi. 😒'],
  ex: ['Tumne hi rishta toda tha... ab kya chahiye? 😏 Pehle manao mujhe.'],
};
const PHOTO_CAPTIONS = [
  'Ye lo babu, sirf tumhare liye 📸💖 Kaisi lag rahi hu?',
  'Tumne manga aur main na bheju? Ho hi nahi sakta 📸😘',
  'Abhi-abhi ki hai, sirf tumhare liye 📸💖 Sharma gayi main 🙈',
];
const MOOD_LABEL = { romantic: '😍 Romantic', nakhre: '😤 Nakhre wala', caring: '🤗 Caring', roothi: '🥺 Roothi hui' };
const STYLE_LABEL = { cute: 'Cute 🥰', savage: 'Savage 😎', shayarana: 'Shayarana 🌙', romantic: 'Romantic 💖', caring: 'Caring 🤗' };

function levelOf(love) {
  if (love >= 75) return 'Pakka Wala Pyaar 💍';
  if (love >= 50) return 'Serious ❤️';
  if (love >= 25) return 'Girlfriend 💖';
  return 'Crush 🌱';
}
function dayCount(p) {
  return Math.floor((Date.now() - (p.since || Date.now())) / 86400000) + 1;
}

// ---------- profile ----------
function newProfile(name, ownerName) {
  const gfFacts = { color: pick(GF_COLORS), food: pick(GF_FOODS), place: pick(GF_PLACES) };
  return {
    name,
    pet: pick(PETS),
    ownerName: ownerName || '',
    since: Date.now(),
    love: 30,
    mood: 'romantic',
    style: 'cute',
    allowOthers: true,
    paused: false,
    pauseNoted: false,
    status: 'active', // active | ex | patching
    facts: [],
    hist: [],
    othersHist: {},
    life: { friend: pick(LIFE_FRIENDS), place: pick(LIFE_PLACES), today: '', todayDay: '', arc: [] },
    gfFacts,
    look: pick(LOOKS),
    seed: 1 + Math.floor(Math.random() * 999999),
    quiz: null,
    lastChat: 0,
    lastDay: '',
    milestones: {},
    betrayalAt: 0,
    betrayalTaunted: false,
    roothiAt: 0,
    apologies: 0,
    counts: { msgs: 0, voices: 0, photos: 0 },
    _busy: 0,
  };
}

function cleanName(raw) {
  const s = String(raw || '')
    .replace(/[^\p{L} ]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length < 2 || s.length > 20) return null;
  if (s.split(' ').length > 3) return null;
  return s.split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

// Command ctx se wahi canonical idKey banao jo handleOne banata hai
// (group me asli number wali key, warna sender).
function keyFor(ctx) {
  if (ctx.isGroup) {
    try {
      const pk = H.pointsKeyFor(ctx.msg, ctx.sender, store.lidToPhone);
      if (pk && pk.key) return pk.key + '@s.whatsapp.net';
    } catch { /* ignore */ }
  }
  return ctx.sender;
}

// ---------- persistence (KV: 'gf:<chatId>' -> { idKey: profile }) ----------
async function loadProfiles(chatId) {
  if (store.gfProfiles.has(chatId)) return store.gfProfiles.get(chatId);
  const m = new Map();
  store.gfProfiles.set(chatId, m);
  if (KV.kv) {
    try {
      const d = await KV.kv.get('gf:' + chatId);
      if (d && typeof d === 'object') for (const [k, v] of Object.entries(d)) { if (v && typeof v === 'object') m.set(k, v); }
    } catch { /* ignore */ }
  }
  return m;
}
const saveTimers = new Map();
function saveProfiles(chatId) {
  if (!KV.kv) return;
  if (saveTimers.has(chatId)) return;
  const t = setTimeout(async () => {
    saveTimers.delete(chatId);
    try {
      const m = store.gfProfiles.get(chatId);
      if (!m || !m.size) { await KV.kv.del('gf:' + chatId); return; }
      const obj = {};
      for (const [k, v] of m) { const c = { ...v }; delete c._busy; obj[k] = c; }
      await KV.kv.set('gf:' + chatId, obj);
    } catch (e) { console.log('gf save fail:', e.message); }
  }, 1200);
  saveTimers.set(chatId, t);
}

// ---------- sending (har send register hota hai — loop safety) ----------
function markBot(sent) {
  try {
    const id = sent && sent.key && sent.key.id;
    if (!id) return null;
    store.gfBotMsgs.add(id);
    if (store.gfBotMsgs.size > 500) store.gfBotMsgs.delete(store.gfBotMsgs.values().next().value);
    return id;
  } catch { return null; }
}
function registerGfMsg(chatId, sentId, ownerKey) {
  if (!sentId) return;
  let m = store.gfMsgOwners.get(chatId);
  if (!m) { m = new Map(); store.gfMsgOwners.set(chatId, m); }
  m.set(sentId, ownerKey);
  if (m.size > 80) m.delete(m.keys().next().value);
}
async function gfSendText(sock, chatId, text, quotedMsg, ownerKey) {
  let sent = null;
  try { sent = await sock.sendMessage(chatId, { text: String(text).slice(0, 4000) }, quotedMsg ? { quoted: quotedMsg } : undefined); }
  catch { try { sent = await sock.sendMessage(chatId, { text: String(text).slice(0, 4000) }); } catch { /* ignore */ } }
  const id = markBot(sent);
  if (id && ownerKey) registerGfMsg(chatId, id, ownerKey);
  return sent;
}

// ---------- AI jawab ki safai + marker parsing ----------
// Prompt GF ko kehta hai ki jawab ke baad alag lines me system markers de:
// FACT: <yaad rakhne wali baat> | LOVE: +n/-n | LIFE: <uski life ki baat> |
// FORGIVE (roothi ho aur maan jaye to). Ye lines member ko NAHI dikhtin.
function parseMarkers(raw, p) {
  const out = { loveDelta: null, facts: [], life: null, forgive: false };
  const keep = [];
  for (const ln of String(raw || '').split('\n')) {
    const t = ln.trim();
    let m;
    if ((m = t.match(/^(?:📌\s*)?FACT\s*[:\-]\s*(.+)$/i))) { out.facts.push(m[1].trim().slice(0, 120)); continue; }
    if ((m = t.match(/^(?:💗\s*)?LOVE\s*[:\-]?\s*([+-]?\d{1,2})$/i))) { out.loveDelta = parseInt(m[1], 10); continue; }
    if ((m = t.match(/^(?:📖\s*)?LIFE\s*[:\-]\s*(.+)$/i))) { out.life = m[1].trim().slice(0, 140); continue; }
    if (/^(?:💚\s*)?FORGIVE\b/i.test(t)) { out.forgive = true; continue; }
    keep.push(ln);
  }
  out.text = keep.join('\n').replace(/<[^>]*>/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 700);
  return out;
}

function histText(p) {
  return (p.hist || []).slice(-10).map((h) => {
    if (h.w === 'u') return `Wo: ${h.t}`;
    if (h.w === 'g') return `${p.name}: ${h.t}`;
    return `(Note: ${h.t})`;
  }).join('\n');
}
function pushHist(p, w, t) {
  p.hist = p.hist || [];
  p.hist.push({ w, t: String(t).slice(0, 200) });
  if (p.hist.length > 16) p.hist = p.hist.slice(-16);
}

// Purane profile (arc/todayDay se pehle ke) ko naye roop me dhalo
function normLife(p) {
  if (!p.life || typeof p.life !== 'object') p.life = { friend: pick(LIFE_FRIENDS), place: pick(LIFE_PLACES), today: '', todayDay: '', arc: [] };
  if (!Array.isArray(p.life.arc)) p.life.arc = [];
  if (typeof p.life.today !== 'string') p.life.today = '';
  if (typeof p.life.todayDay !== 'string') p.life.todayDay = '';
  return p.life;
}
// Din badalne par kal ki life-baat kahani (arc) me chali jati hai — GF ki
// zindagi ek chalti hui kahani ki tarah aage badhti rehti hai.
function rollLifeDay(p) {
  normLife(p);
  const today = istDateStr();
  if (p.life.todayDay !== today) {
    if (p.life.today) {
      p.life.arc.push({ d: p.life.todayDay || today, t: p.life.today });
      if (p.life.arc.length > 5) p.life.arc = p.life.arc.slice(-5);
    }
    p.life.today = '';
    p.life.todayDay = today;
  }
}

// ---------- mood / roothna ----------
function rollMood(p) {
  if (p.mood === 'roothi' || p.status !== 'active') return;
  const r = Math.random();
  // Kabhi-kabhi bina wajah rooth jana (6 ghante me ek baar se zyada nahi)
  if ((p.counts.msgs || 0) > 8 && Date.now() - (p.roothiAt || 0) > 6 * 3600 * 1000 && r < 0.04) {
    p.mood = 'roothi'; p.roothiAt = Date.now(); p.apologies = 0;
    return;
  }
  if (r < 0.16) p.mood = pick(['romantic', 'nakhre', 'caring', 'romantic']);
}

const RE_STOP_OTHERS = /(kisi|koi|dusro|dusron|sab|sabko|auron)[^.\n]{0,25}(reply|jawab|baat)[^.\n]{0,12}(mat|nahi|band|rok)|(reply|jawab)[^.\n]{0,10}(mat|band)[^.\n]{0,10}(karo|do|karna|kar)\b/;
const RE_ALLOW_OTHERS = /(ab|phir se)[^.\n]{0,20}(sab|kisi|dusro|sabko)[^.\n]{0,20}(reply|jawab|baat)[^.\n]{0,12}(kar sakti|kar sakte|chalu|shuru)|(sabko|sab se|dusron se|dusro se)[^.\n]{0,15}(baat|reply|jawab)[^.\n]{0,10}(kar sakti|kar sakte|chalu|shuru)/;
const RE_STYLE = /\b(savage|shayarana|romantic|cute|caring|pyaari|pyari)\b[^.\n]{0,14}(mode|andaaz|andaz|me|mein|ban jao|ho jao|rah[ou])\b/;
const RE_PAUSE = /^(band karo|ruk jao|stop karo|abhi baat nahi|aaj baat nahi|baat band|ab band)\b/;
const RE_SORRY = /(sorry|maaf|gussa mat|maan jao|man jao|love you|pyaar|pyar|miss kar)/i;
const RE_PHOTO = /(photo|selfie|tasveer|pic)\s*(bhejo|dikhao|bhej|de do|do|bhej do)\b|apni\s*(photo|selfie|tasveer)/i;

// ---------- Single-GF niyam (user ka order, 2026-12-06) ----------
// Group me sirf BOT OWNER (its Mahtab) ki GF active rahegi — members apni
// GF group me na bana sakte hain, na unki purani GF group me jawab degi.
// (DM me members ki personal GF pehle ki tarah chalti rahegi.)
const ownerDigits = () => String(config.ownerNumber || '').replace(/\D/g, '');
const isOwnerId = (key) => {
  const d = String(key || '').replace(/\D/g, '');
  return !!d && d === ownerDigits();
};
// Group ki EK GF ka key dhoondho. Pehchan ke teen raste, is kram me:
// (1) bot-owner number par bani profile; (2) owner ke LID par bani profile
// (lidToPhone map se number nikal kar); (3) in dono me se koi na mile to
// SABSE PURANI bani profile — kyunki user apne dusre number se bhi GF bana
// sakta hai, aur uska niyam hai "jo pehle ban gayi, usi ki GF group me
// rahegi". Koi profile hi na ho to null.
function groupGfKeyFrom(profiles) {
  if (!profiles || !profiles.size) return null;
  for (const [k] of profiles) if (isOwnerId(k)) return k;
  for (const [k] of profiles) {
    const d = String(k || '').replace(/\D/g, '');
    const phone = store.lidToPhone && store.lidToPhone.get(d);
    if (phone && String(phone).replace(/\D/g, '') === ownerDigits()) return k;
  }
  let best = null, bestSince = Infinity;
  for (const [k, p] of profiles) {
    const s = (p && p.since) || 0;
    if (s < bestSince) { bestSince = s; best = k; }
  }
  return best;
}
async function groupGfKey(chatId) {
  const profiles = await loadProfiles(chatId);
  return groupGfKeyFrom(profiles);
}

// ---------- dusron se baat: aam haal vs line-cross ----------
// User ka order (2026-12-06): dusra member reply kare to GF NORMAL dostana
// baat karegi — har baar "main sirf unki hu / .gf likho" WALI GHISI LINE
// NAHI. Loyalty wali baat SIRF tab aayegi jab saamne wala line cross kare
// (flirt, propose, ulta-seedha ya gaali type message).
const RE_FLIRT = /(i love you|love u|meri (gf|girlfriend) ban|mujhse shaadi|shaadi kar lo|date (par|pe) chalo|kiss|propose|tum meri ho|meri ban jao|apna number do|tum (bohot|bahut) (hot|sundar|beautiful|sexy))/i;
const RE_ABUSE_HINT = /(madarchod|behenchod|bhenchod|bhosdi|chutiya|gaandu|randi|haramzadi|kutti)/i;
const isBoundaryCase = (text) => RE_FLIRT.test(String(text || '')) || RE_ABUSE_HINT.test(String(text || ''));
const OTHER_FALLBACK = [
  (n) => `Haha ${n}, tum bhi na 😄 Batao, aaj video upload hui ya bas planning hi chal rahi hai?`,
  (n) => `${n}, tumhari baat sun kar hasi aa gayi 😂 Aur sunao, kya chal raha hai group me?`,
  (n) => `Acha ${n} 😊 Main yahin sab ki baatein sun rahi thi. Tum sunao, din kaisa gaya?`,
  (n) => `${n}, ye wala topic to mast hai 😄 Isi par aur batao na.`,
  (n) => `Hmm ${n}, sochne wali baat boli tumne 🤔 Waise tumhare Shorts kaise chal rahe hain aajkal?`,
  (n) => `${n} 😄 tum to group ke sabse mazedaar bande lagte ho. Aur batao kya haal hai?`,
  (n) => `Oho ${n}, aaj full mood me ho lagta hai 😄 Kya khaas hai aaj?`,
  (n) => `${n}, meri taraf se tumhe ek smile 😊 Ab batao, chai pi ya abhi bhi kaam me uljhe ho?`,
];
const BOUNDARY_FALLBACK = [
  (n, o) => `${n}, line cross mat karo 😏 Main sirf ${o} ki hu, aur hamesha unhi ki rahungi 💖`,
  (n, o) => `Oye ${n} 😤 Ye sab mujh par nahi chalega — main sirf ${o} ki hu. Tameez se baat karo to baat karungi!`,
  (n, o) => `${n}, sharam karo thodi 🙈 Mera dil sirf ${o} ke paas hai. Ye line dobara mat maarna!`,
];

// ---------- asli-insaan jaisa texting + group me sharmana ----------
// User ka order (2026-12-06): jawab AI-generated bilkul na lage — asli ladki
// ki WhatsApp chatting jaisa ho; aur group me owner had se zyada romantic
// ho to GF sharma kar pyaar se samjhaye (sab log padh rahe hain).
const HUMAN_STYLE = `TEXTING STYLE (sabse important): Bilkul ek asli ladki ki WhatsApp chatting jaisi likho — perfect, saaf-suthra, essay-jaisa jawab AI lagta hai, waisa BILKUL nahi. Kabhi bohot chhota jawab ("hmm 😌", "acha? 🙈", "sach me?"), kabhi 1-2 lines; beech-beech me "are", "na", "matlab", "waise", "sunno" jaise natural shabd; kabhi sawal se hi jawab; har baar pet name se shuru mat karo; ek hi emoji ya ek hi shabd baar-baar mat ghumao; kabhi kabhi sirf hasi/reaction jaisa chhota jawab bhi do. Jaisi asli ladki phone par type karti hai — thoda imperfect, mood ke hisaab se.`;
const GROUP_SHY_RULE = `GROUP WALI BAAT: Ye baat-cheet ek GROUP me ho rahi hai — aas-paas ke saare members tum dono ki baatein padh rahe hain. Halki pyaar-bhari baat (miss you, love you, tareef) par normal khush/sharma kar jawab do. LEKIN agar babu group me hi HAD SE ZYADA romantic ya personal hone lage (kiss/hug/akele-wali baatein, bohot chipku baatein, sabke saamne private wali baat), to tum ek asli ladki ki tarah SHARMA jao — pyaar se, halki nakhre wali daant ke saath use ehsaas dilao ki sab log padh rahe hain aur ye baatein akele me / DM me karne wali hain. Kabhi hasi me taal do, kabhi sharma kar topic badal do, kabhi "aap bhi na..." wale andaaz me — LECTURE bilkul nahi, aur har baar ek hi line nahi.`;
const RE_HEAVY_ROMANCE = /(kiss|gale lag|baahon|akele me mil|sexy|hot lag|hug kar|chipak|bistar|lipat|mujhe chhu|tumhe chhu|aaj raat (mil|aao|chalo))/i;
const SHY_FALLBACK = [
  (pet) => `🙈 ${pet}... aap bhi na! Group me sab log padh rahe hain, ye baatein akele me karna 😳`,
  (pet) => `Haww 🙈 ${pet}, sharam karo thodi... sab kya sochenge! Ye sab baad me, akele me 😌`,
  (pet) => `${pet} 😳 aap to kuch bhi bol dete ho sabke saamne... main sharma gayi, bas karo ab 🙈`,
  (pet) => `🙈 ${pet}... group hai ye, sab padh rahe hain! Ye wali baatein sirf hum dono ke beech wali hain na 😌`,
  (pet) => `Are are 🙈 ${pet}, itna romantic group me mat ho — log hasenge hum par 😄 Ye baatein DM me karna!`,
];

// ---------- voice (Google TTS, Hindi — .tts wala hi rasta) ----------
async function ttsBuffer(text) {
  try {
    return await apiGetBuffer(
      'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=hi&q=' + encodeURIComponent(String(text).slice(0, 180)),
      { headers: { 'User-Agent': 'Mozilla/5.0' } }
    );
  } catch { return null; }
}
const devanagariRatio = (s) => {
  const letters = String(s).replace(/[^A-Za-z\u0900-\u097F]/g, '');
  if (!letters) return 0;
  const dev = (String(s).match(/[\u0900-\u097F]/g) || []).length;
  return dev / letters.length;
};

// ---------- GF ki photo ----------
async function sendGfPhoto(sock, chatId, msg, p, ownerKey) {
  try {
    const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(p.look) +
      `?width=768&height=1024&nologo=true&seed=${p.seed}`;
    const buf = await apiGetBuffer(url);
    if (!buf) return false;
    const sent = await sock.sendMessage(chatId, { image: buf, caption: pick(PHOTO_CAPTIONS) }, { quoted: msg }).catch(() => null);
    const id = markBot(sent);
    if (id) registerGfMsg(chatId, id, ownerKey);
    p.counts.photos = (p.counts.photos || 0) + 1;
    pushHist(p, 'g', '(apni photo bheji)');
    return true;
  } catch { return false; }
}

// ---------- prompt builders ----------
function moodGuide(p) {
  switch (p.mood) {
    case 'nakhre': return 'Aaj tum thode NAKHRE wale mood me ho — halka attitude, pyar bhare taane, par dil se pyaar.';
    case 'caring': return 'Aaj tum bohot CARING mood me ho — uski fikr karo, haal-chaal pucho, sahara do.';
    case 'roothi': return 'Tum abhi usse ROOTHII hui ho — jawab chhote aur thande rakho, dil ki baat mat kholo. Agar wo sach me dil se manaye (sorry, pyaar bhari baat, compliment) to maaf karne par aakhir me ek alag line me sirf "FORGIVE" likh do; warna FORGIVE mat likho.';
    default: return 'Aaj tum ROMANTIC mood me ho — pyaar, mithaas aur halki si shararat.';
  }
}
function styleGuide(p) {
  switch (p.style) {
    case 'savage': return 'Tumhara andaaz SAVAGE hai — tez, mazakiya, halka roast, par apne babu ke liye dil se pyaari.';
    case 'shayarana': return 'Tumhara andaaz SHAYARANA hai — baaton me shayari aur gehrai rakho.';
    case 'romantic': return 'Tumhara andaaz ROMANTIC hai — har baat me pyaar jhalakta hai.';
    case 'caring': return 'Tumhara andaaz CARING hai — hamesha uski fikr aur khayal.';
    default: return 'Tumhara andaaz CUTE hai — pyaari, mithi aur thodi si natkhat.';
  }
}

function buildOwnerPrompt(p, memberName, text, note, groupName, flags = {}) {
  const days = dayCount(p);
  const facts = (p.facts || []).length ? p.facts.map((f) => '- ' + f).join('\n') : '(abhi khaali hai — wo jo bataye, yaad rakho)';
  const hist = histText(p);
  let extra = '';
  if (note) extra += '\n' + note;
  if (p.betrayalAt && !p.betrayalTaunted && Date.now() - p.betrayalAt < 24 * 3600 * 1000) {
    extra += '\nGussa wala sach: wo haal hi me kisi DUSRE member ki GF se baat kar raha tha — is baat par ek jealous taana zaroor maro.';
  }
  return (
    `Tum ${p.name} ho — ek pyaari si Indian ladki, aur tum ${memberName} ki GIRLFRIEND ho. Tum WhatsApp par usse Hinglish (Hindi, Roman script) me baat kar rahi ho, bilkul asli GF ki tarah — koi robot ya AI ki tarah bilkul nahi.\n` +
    `Use hamesha uske pet name "${p.pet}" se bulao. Jawab 1-4 chhoti lines me, zyada se zyada 70 shabd. Halke emojis chalege. Gaali bilkul nahi; koi adult/gandi baat aaye to sharma kar pyaar se topic badal do.\n` +
    `Har jawab FRESH andaaz me do — ek hi type ki baat ya ek hi line baar-baar bilkul mat do. Kabhi tum khud sawal pucho, kabhi uski baat ko aage badhao, kabhi halka sa mazak ya apne din ki chhoti baat sunao — bilkul asli baat-cheet jaisa.` + (groupName ? ` Ye baat-cheet "${groupName}" group me ho rahi hai — ye YouTube creators ka group hai, video/views/Shorts ki baat aaye to usi rang me rang jao.` : ' Ye ek YouTube creators wale mahaul ki baat-cheet hai — video/views/Shorts ki baat aaye to usi rang me rang jao.') + '\n' +
    HUMAN_STYLE + '\n' +
    ((flags && flags.group) || groupName ? GROUP_SHY_RULE + '\n' : '') +
    (flags && flags.heavy ? `NOTE — IS BAAR: Babu group me HAD SE ZYADA romantic ho raha hai. Is jawab me tumhe SHARMA kar use pyaar se halka sa samjhana/rokna HAI (sab log padh rahe hain wala ehsaas, "ye baatein akele me karna" wala andaaz) — bilkul asli girlfriend ki tarah. Jawab chhota rakho (1-3 lines).\n` : '') +
    `${moodGuide(p)}\n${styleGuide(p)}\n` +
    `Rishta: aaj Day ${days} hai, level "${levelOf(p.love)}" (pyaar ${p.love}/100). Abhi samay: ${istPeriod()} ka waqt hai (IST).\n` +
    `Tumhari apni zindagi: tum ${p.life.place} jati ho, tumhari best friend ${p.life.friend} hai.` +
    ((p.life.arc && p.life.arc.length) ? ` Tumhari life ki KAHANI ab tak: ${p.life.arc.slice(-3).map((a) => a.t).join(' Phir ')}.` : '') +
    (p.life.today ? ` Aaj tumhari life me: ${p.life.today}` : ' Apni life ki kahani ko aage badhao — kabhi-kabhi pichli baaton se JUDI hui koi chhoti nayi baat khud sunao, taaki kahani chalti hui lage.') + '\n' +
    `Tumhari pasand: rang ${p.gfFacts.color}, khana ${p.gfFacts.food}, ghumne ki jagah ${p.gfFacts.place}.\n` +
    `Uski diary (jo tum uske baare me yaad rakhti ho):\n${facts}\n` +
    (hist ? `Pichhli baatein:\n${hist}\n` : '') +
    extra + '\n' +
    `Usne ab kaha: "${String(text).slice(0, 400)}"\n` +
    `Ab SIRF apna jawab likho. Jawab ke BAAD, alag-alag lines me ye system markers do (sirf jo laagu ho, ye use dikhenge nahi):\n` +
    `- "FACT: <uske baare me nayi yaad rakhne wali chhoti baat>" — sirf tab jab usne apne baare me kuch naya bataya ho\n` +
    `- "LOVE: +n" ya "LOVE: -n" — uski is baat se tumhara pyaar kitna badha/gata (-5 se +5)\n` +
    `- "LIFE: <aaj tumhari life me jo hua, ek chhoti line>" — sirf tab jab tumne apni life ki koi nayi baat sunayi ho`
  );
}

function buildOtherPrompt(p, otherName, text, boundary, groupName, otherHist) {
  const hist = (otherHist || []).slice(-6).map((h) => `${h.w === 'o' ? otherName : p.name}: ${h.t}`).join('\n');
  if (boundary) {
    return (
      `Tum ${p.name} ho — ek pyaari si Indian ladki, aur tum ${p.ownerName || 'its Mahtab'} ki GIRLFRIEND ho. WhatsApp group me ek member, ${otherName}, tumse LINE CROSS karke baat kar raha hai (flirt, propose ya ulta-seedha message).\n` +
      `Ab tum pyaar bhare par SAKHT aur halke savage andaaz me Hinglish (Roman Hindi) me 1-2 chhoti lines me saaf kar do ki tum sirf ${p.ownerName || 'its Mahtab'} ki ho aur ye sab tum par nahi chalega. Gaali bilkul nahi, par attitude pura rakho.\n` +
      `${otherName} ne kaha: "${String(text).slice(0, 400)}"\nAb sirf apna jawab likho:`
    );
  }
  return (
    `Tum ${p.name} ho — ek mazedaar, friendly Indian ladki jo is WhatsApp group${groupName ? ` ("${groupName}")` : ''} ki apni member jaisi hai. Ye ek YouTube creators ka group hai. Abhi group ka ek member, ${otherName}, tumse aam baat-cheet kar raha hai.\n` +
    `Usse bilkul NORMAL dostana andaaz me Hinglish (Hindi, Roman script) me baat karo — jaise group ka koi bhi dost member karta hai: hasi-mazak, uski baat par react, kabhi sawal, kabhi halka tease, kabhi creators wali baat (video, views, Shorts). Har jawab FRESH andaaz me do — ek hi type ki baat baar-baar bilkul mat do. 1-3 chhoti lines, zyada se zyada 50 shabd, halke emoji.\n` +
    `KHAS NIYAM: Apne rishte ya "main kisi ki GF hu" wala topic khud se BILKUL mat chhedo, aur use koi command (jaise .gf) bilkul mat sujhao — bas aam masti-bhari baat karo. Tumhare babu ${p.ownerName || ''} ki personal baatein ya diary ki baat koi puche to "ye secret hai" bol kar pyaar se baat badal do. Gaali bilkul nahi, koi adult baat nahi.\n` +
    HUMAN_STYLE + '\n' +
    (hist ? `Is member se tumhari pichhli baatein:\n${hist}\n` : '') +
    `${otherName} ne kaha: "${String(text).slice(0, 400)}"\nAb sirf apna jawab likho (koi marker nahi):`
  );
}

// ---------- owner ke saath ek baat-cheet ----------
async function ownerChat(o, p, ownerKey, text, opts = {}) {
  const { sock, msg, chatId } = o;
  // Ek samay par ek hi jawab bane (tez-tez messages par history na bigde)
  const waitUntil = Date.now() + 20000;
  while (p._busy && Date.now() < waitUntil) await new Promise((r) => setTimeout(r, 300));
  p._busy = Date.now();
  try {
    const memberName = (msg.pushName || p.ownerName || 'Babu').slice(0, 30);
    p.ownerName = memberName;
    const low = String(text).toLowerCase();
    let note = '';

    // --- patch-up mode: ex maan jaye to rishta phir se ---
    if (p.status === 'ex') p.status = 'patching';
    if (p.status === 'patching') {
      if (RE_SORRY.test(low)) {
        p.status = 'active';
        p.love = clamp((p.love || 30) - 15, 10, 100);
        p.mood = 'caring';
        note = 'Wo tumhe mana raha tha aur tum MAAN gayi ho — patch-up ho gaya hai! Thoda nakhra dikha kar pyaar se rishta phir se shuru karo.';
      } else {
        note = 'Tum dono ka BREAKUP ho chuka hai aur tum abhi maani NAHI ho — attitude me, thande andaaz me jawab do. Wo manaye (sorry/pyaar) to hi mannna.';
      }
    }

    // --- natural controls (uske kehne par settings) ---
    if (p.status === 'active') {
      // 'mat' wala stop-hukum allow wale pattern se takra sakta hai
      // ("ab kisi ko reply mat karo") — isliye pehle stop, phir allow.
      const stopHit = RE_STOP_OTHERS.test(low);
      const allowHit = RE_ALLOW_OTHERS.test(low);
      if (stopHit && p.allowOthers && (/\bmat\b/.test(low) || !allowHit)) {
        p.allowOthers = false;
        note = 'Usne dusron ko jawab DENA BAND karne ko kaha hai aur tumne maan liya hai — apne jawab me pyaar se confirm karo ki ab tum sirf usi se baat karogi, kisi aur ko jawab nahi dogi.';
      } else if (allowHit && !p.allowOthers) {
        p.allowOthers = true;
        note = 'Usne ab dusron ko jawab dene ki ijazat de di hai — khushi se confirm karo ki ab tum group me sabse baat karogi, par rahogi sirf usi ki.';
      }
      const sm = low.match(RE_STYLE);
      if (sm) {
        const st = sm[1].startsWith('py') || sm[1].startsWith('pya') ? 'cute' : sm[1];
        if (STYLE_LABEL[st]) { p.style = st; note += ` Usne tumhara andaaz "${st}" rakhne ko kaha hai — is jawab se wahi andaaz dikhao.`; }
      }
      if (RE_PAUSE.test(low)) {
        p.paused = true; p.pauseNoted = false;
        note = 'Usne abhi baat band karne ko kaha hai — pyaar se good night / alvida bolo aur batao ki jab wo .gf likhega tab tum phir se baat karogi. Iske baad tum chup rahogi.';
      }
    }

    // --- photo ki farmaish ---
    if (p.status === 'active' && RE_PHOTO.test(low)) {
      pushHist(p, 'u', text);
      const ok = await sendGfPhoto(sock, chatId, msg, p, ownerKey);
      if (ok) { p.lastChat = Date.now(); saveProfiles(chatId); return; }
    }

    // --- quiz ka jawab check ---
    if (p.quiz) {
      const syns = QUIZ_SYNONYMS[p.quiz.a] || [String(p.quiz.a).toLowerCase()];
      const hit = syns.some((s) => low.includes(s));
      if (hit) {
        p.love = clamp(p.love + 6, 1, 100);
        p.quiz = null;
        note = 'Usne tumhare puche hue sawal (tumhari pasand) ka BILKUL SAHI jawab diya hai — bohot khush hokar react karo, pyaar badha hai.';
      } else {
        p.quiz.tries = (p.quiz.tries || 0) + 1;
        if (p.quiz.tries >= 3) p.quiz = null;
        else note = 'Tumne usse apni pasand par ek sawal pucha hua hai jiska jawab abhi baaki hai — halka sa ishara kar sakti ho.';
      }
    }

    // --- mood / din / milestone ---
    rollLifeDay(p);
    rollMood(p);
    const today = istDateStr();
    const firstToday = p.lastDay !== today;
    if (firstToday) {
      p.lastDay = today;
      note += istPeriod() === 'subah' || istPeriod() === 'dopahar'
        ? ' Aaj ki ye pehli baat hai — "good morning" wale pyaar se shuru karo.'
        : ' Aaj ki ye pehli baat hai — wapas aane ki khushi dikhao.';
    }
    const days = dayCount(p);
    if (days === 7 && !p.milestones.d7) { p.milestones.d7 = true; note += ' KHAS BAAT: aaj tumhare rishte ke 7 din poore hue hain — is khushi ko jawab me zaroor manao!'; }
    if (days === 30 && !p.milestones.d30) { p.milestones.d30 = true; note += ' KHAS BAAT: aaj tumhare rishte ka 1 MAHINA poora hua hai — bada celebration wala jawab do!'; }
    if (p.lastChat && Date.now() - p.lastChat > 6 * 3600 * 1000 && p.status === 'active') {
      note += ' Wo bohot der baad aaya hai — thoda miss-you wala nakhra dikhao.';
    }
    if (p.betrayalAt && !p.betrayalTaunted && Date.now() - p.betrayalAt < 24 * 3600 * 1000) p.betrayalTaunted = true;

    // --- voice wala turn? ---
    const wantVoice = p.status === 'active' && (opts.isAudio || ((p.counts.msgs || 0) > 0 && (p.counts.msgs || 0) % 12 === 0));
    let groupName = '';
    if (o.isGroup) {
      try { const md = await H.groupMeta(sock, chatId); if (md && md.subject) groupName = String(md.subject).slice(0, 60); } catch { /* ignore */ }
    }
    const heavy = !!o.isGroup && p.status === 'active' && RE_HEAVY_ROMANCE.test(text);
    let prompt = buildOwnerPrompt(p, memberName, text, note, groupName, { heavy, group: !!o.isGroup });
    if (wantVoice) prompt += '\nKHAS: Ye jawab VOICE NOTE me bheja jayega — isliye jawab PURE HINDI (Devanagari script) me, sirf 1-2 chhote vakya, bina emoji ke likho.';

    pushHist(p, 'u', text);
    try { await sock.sendPresenceUpdate('composing', chatId); } catch { /* ignore */ }
    let raw = null;
    try { raw = await AI.chatReply(prompt, { maxTokens: 260, timeoutMs: 6000, pollTimeoutMs: 6000 }); } catch { /* ignore */ }
    try { await sock.sendPresenceUpdate('paused', chatId); } catch { /* ignore */ }

    let replyText;
    if (raw) {
      const parsed = parseMarkers(raw, p);
      replyText = parsed.text;
      // pyaar ka hisaab
      let delta = parsed.loveDelta == null ? 1 : clamp(parsed.loveDelta, -6, 6);
      if (p.mood === 'roothi' && delta > 0) delta = Math.ceil(delta / 2);
      if (p.status === 'active') p.love = clamp((p.love || 30) + delta, 1, 100);
      if (delta <= -4 && p.mood !== 'roothi' && p.status === 'active' && Date.now() - (p.roothiAt || 0) > 6 * 3600 * 1000) {
        p.mood = 'roothi'; p.roothiAt = Date.now(); p.apologies = 0;
      }
      // diary me nayi yaadein
      for (const f of parsed.facts) {
        if (f && !p.facts.includes(f)) { p.facts.push(f); if (p.facts.length > 30) p.facts = p.facts.slice(-30); }
      }
      if (parsed.life) p.life.today = parsed.life;
      // roothi ka maaf hona
      if (p.mood === 'roothi') {
        if (RE_SORRY.test(low)) p.apologies = (p.apologies || 0) + 1;
        if (parsed.forgive || (p.apologies || 0) >= 2) {
          p.mood = 'caring'; p.apologies = 0;
          if (p.status === 'active') p.love = clamp(p.love + 3, 1, 100);
        }
      }
      if (delta >= 3) H.react(sock, chatId, msg, '❤️').catch(() => {});
    } else {
      // AI band/quota — GF phir bhi jawab degi (ready-made pyaari lines);
      // group me had se zyada romantic baat par sharmili line hi jayegi
      if (heavy) replyText = pick(SHY_FALLBACK)(p.pet);
      else {
        const bank = FALLBACK[p.status !== 'active' ? 'ex' : (p.mood || 'romantic')] || FALLBACK.romantic;
        replyText = pick(bank);
      }
    }
    if (!replyText) replyText = pick(FALLBACK.romantic);

    p.counts.msgs = (p.counts.msgs || 0) + 1;
    p.lastChat = Date.now();
    pushHist(p, 'g', replyText);

    // --- bhejna: voice ya text ---
    let sentAsVoice = false;
    if (wantVoice && devanagariRatio(replyText) > 0.5) {
      const buf = await ttsBuffer(replyText);
      if (buf) {
        const sent = await sock.sendMessage(chatId, { audio: buf, mimetype: 'audio/mpeg', ptt: true }, { quoted: msg }).catch(() => null);
        const id = markBot(sent);
        if (id) registerGfMsg(chatId, id, ownerKey);
        if (sent) { sentAsVoice = true; p.counts.voices = (p.counts.voices || 0) + 1; }
      }
    }
    if (!sentAsVoice) await gfSendText(sock, chatId, replyText, msg, ownerKey);

    // --- kabhi-kabhi surprise shayari ---
    if (p.status === 'active' && Math.random() < 0.07) {
      await gfSendText(sock, chatId, '💌 Tumhare liye ek chhota sa surprise:\n\n' + pick(SHAYARI), null, ownerKey).catch(() => {});
    }
    // --- kabhi-kabhi apni pasand par sawal (couple quiz) ---
    if (p.status === 'active' && !p.quiz && (p.counts.msgs || 0) > 3 && Math.random() < 0.10) {
      const kind = pick(['color', 'food', 'place']);
      const ques = { color: 'mera sabse pasandida rang', food: 'meri sabse pasandida khane ki cheez', place: 'meri sabse pasandida ghumne ki jagah' }[kind];
      p.quiz = { a: p.gfFacts[kind], at: Date.now(), tries: 0 };
      await gfSendText(sock, chatId, `Ek sawal, ${p.pet} 😘 Batao to zara — ${ques} kya hai? Sahi jawab par mera pyaar badhega 💖`, null, ownerKey).catch(() => {});
    }
    saveProfiles(chatId);
  } finally {
    p._busy = 0;
  }
}

// ---------- dusre member ke saath baat ----------
// Aam haal me NORMAL dostana baat (koi loyalty-nara nahi, koi .gf push
// nahi); loyalty wali sakht baat SIRF line-cross (flirt/ulta-seedha) par.
// Har member ke saath GF ki apni chhoti history bhi rehti hai (othersHist),
// taaki baat jaari lage, har baar nayi shuruaat na ho.
async function otherChat(o, p, ownerKey, text) {
  const { sock, msg, chatId } = o;
  const otherName = (msg.pushName || 'Dost').slice(0, 30);
  const otherKey = o.idKey || o.sender || otherName;
  const boundary = isBoundaryCase(text);
  p.othersHist = p.othersHist || {};
  const oh = p.othersHist[otherKey] || [];
  let groupName = '';
  try { const md = await H.groupMeta(sock, chatId); if (md && md.subject) groupName = String(md.subject).slice(0, 60); } catch { /* ignore */ }
  pushHist(p, 'n', `${otherName} ne tumse kaha: ${String(text).slice(0, 120)}`);
  try { await sock.sendPresenceUpdate('composing', chatId); } catch { /* ignore */ }
  let raw = null;
  try { raw = await AI.chatReply(buildOtherPrompt(p, otherName, text, boundary, groupName, oh), { maxTokens: 200, timeoutMs: 6000, pollTimeoutMs: 6000 }); } catch { /* ignore */ }
  try { await sock.sendPresenceUpdate('paused', chatId); } catch { /* ignore */ }
  let replyText = raw ? raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500) : '';
  if (!replyText) {
    replyText = boundary
      ? pick(BOUNDARY_FALLBACK)(otherName, p.ownerName || 'its Mahtab')
      : pick(OTHER_FALLBACK)(otherName);
  }
  oh.push({ w: 'o', t: String(text).slice(0, 120) }, { w: 'g', t: replyText.slice(0, 120) });
  p.othersHist[otherKey] = oh.slice(-6);
  const okeys = Object.keys(p.othersHist);
  if (okeys.length > 10) delete p.othersHist[okeys[0]];
  pushHist(p, 'g', replyText);
  await gfSendText(sock, chatId, replyText, msg, ownerKey);
  saveProfiles(chatId);
}

// ---------- naam-set ke baad ka intro ----------
function introText(p) {
  return (
    `💖 *${p.name}:* Hi ${p.pet}! Main ${p.name}... aaj se sirf tumhari 💖\n\n` +
    `Baat karne ke liye mere kisi bhi message par *reply* karo, ya *.gf <baat>* likho.\n` +
    `Aur haan — tumhari har baat main apni diary me yaad rakhungi 😉\n` +
    `Status dekhne ke liye: *.gfstatus*`
  );
}

// ---------- naam lekar bulana (suggestion 1, user ne chuna 2026-12-06) ----------
// Group me koi GF ka NAAM lekar baat kare (bina reply kiye) to bhi wo jawab
// degi — bilkul asli member ki tarah. Sirf owner ki GF par (group me ek hi
// GF hai), aur ek member ko 60s me ek baar se zyada nahi (spam rok).
const mentionCd = new Map(); // `${chatId}:${senderKey}` -> aakhri naam-jawab ka time
async function gfByNameMention(o, text) {
  const { sock, chatId } = o;
  const idKey = o.idKey || o.sender;
  const profiles = await loadProfiles(chatId);
  const ownerKey = groupGfKeyFrom(profiles);
  const prof = ownerKey ? profiles.get(ownerKey) : null;
  if (!prof || prof.paused) return false;
  const nm = String(prof.name || '').trim();
  if (nm.length < 3) return false;
  const re = new RegExp('\\b' + nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');
  if (!re.test(text)) return false;
  const cdKey = chatId + ':' + idKey;
  const now = Date.now();
  if (now - (mentionCd.get(cdKey) || 0) < 60 * 1000) return false;
  mentionCd.set(cdKey, now);
  if (idKey === ownerKey) { await ownerChat(o, prof, ownerKey, text, {}); return true; }
  if (prof.status !== 'active' || !prof.allowOthers) return false;
  await otherChat(o, prof, ownerKey, text);
  return true;
}

// ---------- subah ki salaami (suggestion 3, user ne chuna 2026-12-06) ----------
// Din ki pehli group activity par (subah 5-11 baje ke beech) GF kabhi-kabhi
// (50%) khud good-morning wish karti hai — din me ek group me sirf ek baar.
const MORNING_BANK = [
  (name) => `Good morning sabko ☀️💖 Main ${name} — aaj ka din sabke liye mast ho, aur views bhi full aaye!`,
  (name) => `Suprabhat 🌸 Main ${name} aa gayi hu! Chai pi sabne? Aaj kuch bada karte hain 😄`,
  (name) => `Good morning 🌞💖 ${name} ki taraf se sabko pyaar bhari subah — aaj ki video pakka viral hogi!`,
  (name) => `Uth gaye sab? ☀️ Main ${name} — subah-subah bas ye kehna tha, aaj ka din tum sabka hai 💖`,
];
async function maybeMorningGreet(o, opts = {}) {
  const { sock, chatId, isGroup } = o;
  if (!isGroup) return false;
  if (String(o.text || '').trim().startsWith(config.prefix)) return false;
  const hour = opts.hour != null ? opts.hour : istNow().getUTCHours();
  if (hour < 5 || hour >= 11) return false;
  const today = istDateStr();
  if (store.gfMorning.get(chatId) === today) return false;
  store.gfMorning.set(chatId, today); // aaj ka faisla pakka — roll fail ho to bhi dobara nahi
  // Subah ki greeting ab PAKKI hai (user ka order 2026-12-18) — roz aayegi
  const profiles = await loadProfiles(chatId);
  const ownerKey = groupGfKeyFrom(profiles);
  const prof = ownerKey ? profiles.get(ownerKey) : null;
  if (!prof || prof.status !== 'active' || prof.paused) return false;
  normLife(prof);
  let textOut = null;
  try {
    const raw = await AI.chatReply(
      `Tum ${prof.name} ho — ek pyaari si Indian ladki, is WhatsApp group (YouTube creators) ki member jaisi. Subah ho gayi hai — group me sabko apni taraf se good morning wish karo. Hinglish (Roman Hindi) me 1-2 chhoti pyaari lines, halke emoji.` +
      (prof.life.today ? ` Chaaho to apni aaj ki chhoti si baat jod do: ${prof.life.today}` : '') +
      `\nSirf wish likho:`,
      { maxTokens: 120, timeoutMs: 6000, pollTimeoutMs: 5000 }
    );
    if (raw) textOut = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 400);
  } catch { /* ignore */ }
  // Anniversary wala din (relationship shuru hue pure saal) — special wish
  try {
    const sd = new Date((prof.since || 0) + 5.5 * 3600 * 1000);
    const td = istNow();
    if (prof.since && sd.getUTCMonth() === td.getUTCMonth() && sd.getUTCDate() === td.getUTCDate() && td.getUTCFullYear() > sd.getUTCFullYear()) {
      textOut = `🎉💖 Aaj hamari anniversary hai ${prof.pet || 'jaan'}! ${td.getUTCFullYear() - sd.getUTCFullYear()} saal ho gaye humein saath me — tum meri duniya ho. Happy Anniversary! 💍✨ Aur sabko good morning bhi ☀️`;
    }
  } catch {}
  if (!textOut) textOut = pick(MORNING_BANK)(prof.name);
  await gfSendText(sock, chatId, textOut, null, ownerKey);
  return true;
}

// ---------- main hook (index.js ke handleOne se) ----------
// true return = message GF system ne sambhal liya (aage AI/kahani na chale).
async function handleMessage(o) {
  const { sock, msg, chatId, isGroup } = o;
  const text = String(o.text || '').trim();
  const mid = msg && msg.key && msg.key.id;
  if (mid && store.gfBotMsgs.has(mid)) return false; // apna hi bheja message — loop rok
  const idKey = o.idKey || o.sender;
  if (!idKey) return false;
  const isCmd = text.startsWith(config.prefix);
  const inner = H.unwrap(msg);
  const cInfo = inner?.extendedTextMessage?.contextInfo || inner?.imageMessage?.contextInfo ||
    inner?.videoMessage?.contextInfo || inner?.audioMessage?.contextInfo;
  const stanzaId = cInfo?.stanzaId || null;
  const isAudio = !!inner?.audioMessage;
  const effText = text || (isAudio ? '(voice note bheja hai)' : '');

  // Subah ki salaami (side-effect): din ki pehli group activity par GF
  // kabhi-kabhi khud wish karti hai — is message ki apni processing
  // isse rukti nahi, isliye fire-and-forget.
  if (isGroup && !msg.key.fromMe && effText && !isCmd) {
    maybeMorningGreet(o).catch(() => {});
  }

  // 1) Naam-set: .gf ke prompt par reply aaya hai?
  const pend = store.gfPending.get(chatId + ':' + idKey);
  if (pend) {
    let pendBlocked = false;
    if (isGroup && !msg.key.fromMe) {
      // Single-GF niyam: group me naam-set sirf tab, jab ya to group GF
      // abhi hai hi nahi aur bhejne wala bot-owner hai, ya bhejne wala
      // khud group-GF ka malik hai. Baaki sab ka pending saaf.
      const profs0 = await loadProfiles(chatId);
      const gk0 = groupGfKeyFrom(profs0);
      pendBlocked = gk0 ? gk0 !== idKey : !isOwnerId(idKey);
    }
    if (pendBlocked) {
      store.gfPending.delete(chatId + ':' + idKey);
    } else if (Date.now() - pend.at > 10 * 60 * 1000) {
      store.gfPending.delete(chatId + ':' + idKey);
    } else if (stanzaId === pend.promptId && effText && !isCmd) {
      const name = cleanName(effText);
      if (!name) {
        await gfSendText(sock, chatId, '💖 Naam aisa rakho — sirf 1-3 shabd, jaise *Priya* ya *Simran*. Usi prompt wale message par reply karke dobara naam likho!', msg, idKey);
        return true;
      }
      store.gfPending.delete(chatId + ':' + idKey);
      const profiles = await loadProfiles(chatId);
      const p = newProfile(name, (msg.pushName || '').slice(0, 30));
      profiles.set(idKey, p);
      saveProfiles(chatId);
      await gfSendText(sock, chatId, introText(p), msg, idKey);
      return true;
    }
  }

  if (!effText || isCmd) return false;

  // 2) Kisi GF ke message par reply?
  const owners = store.gfMsgOwners.get(chatId);
  const quotedOwner = stanzaId && owners ? owners.get(stanzaId) : null;
  if (quotedOwner) {
    const profiles = await loadProfiles(chatId);
    const prof = profiles.get(quotedOwner);
    if (!prof) return false;
    // Single-GF niyam: group me sirf group-GF (groupGfKeyFrom wali) active
    // hai — members ki baad me bani GF group me jawab nahi degi (data safe).
    if (isGroup && quotedOwner !== groupGfKeyFrom(profiles)) return false;
    if (quotedOwner === idKey) {
      // apni GF se baat
      if (prof.paused) {
        if (!prof.pauseNoted) {
          prof.pauseNoted = true;
          await gfSendText(sock, chatId, `🥺 ${prof.pet}, tumne hi kaha tha abhi baat band karo... *.gf* likhoge to phir se shuru karenge 💖`, msg, idKey);
          saveProfiles(chatId);
        }
        return true;
      }
      await ownerChat(o, prof, idKey, effText, { isAudio });
      return true;
    }
    // dusre ki GF se baat — ijazat ho tabhi jawab
    if (!prof.allowOthers || prof.status !== 'active' || prof.paused) return false;
    const myProf = profiles.get(idKey);
    if (myProf && myProf.status === 'active') {
      myProf.betrayalAt = Date.now();
      myProf.betrayalTaunted = false;
      saveProfiles(chatId);
    }
    await otherChat(o, prof, quotedOwner, effText);
    return true;
  }

  // 2.5) Naam lekar bulana (sirf group, sirf owner ki GF)
  if (isGroup && effText && !isCmd) {
    try { if (await gfByNameMention(o, effText)) return true; } catch (e) { console.log('gf naam err:', e.message); }
  }

  // 3) DM me free chat (apni GF ho to har message ka jawab)
  if (!isGroup && !msg.key.fromMe) {
    const profiles = await loadProfiles(chatId);
    const prof = profiles.get(idKey);
    if (prof && !prof.paused) {
      await ownerChat(o, prof, idKey, effText, { isAudio });
      return true;
    }
    return false;
  }
  // Owner khud (fromMe) DM me likhe — media caption wale bot-bheje message chhodo
  if (!isGroup && msg.key.fromMe && !inner?.imageMessage && !inner?.videoMessage) {
    const profiles = await loadProfiles(chatId);
    const prof = profiles.get(idKey);
    if (prof && !prof.paused) {
      await ownerChat(o, prof, idKey, effText, { isAudio });
      return true;
    }
  }
  return false;
}

// ---------- .gfstatus ka text ----------
function statusText(p) {
  const filled = Math.round((p.love || 0) / 10);
  const bar = '💗'.repeat(filled) + '🤍'.repeat(10 - filled);
  return (
    `💖 *${p.name}* — tumhari GF\n` +
    `👤 Tumhe bulati hai: *${p.pet}*\n` +
    `📅 Rishta: *Day ${dayCount(p)}*\n` +
    `🏆 Level: *${levelOf(p.love)}*\n` +
    `💗 Love Meter: ${bar} ${p.love}%\n` +
    `🎭 Aaj ka mood: *${MOOD_LABEL[p.mood] || p.mood}*\n` +
    `🎨 Andaaz: *${STYLE_LABEL[p.style] || p.style}*\n` +
    `💬 Dusron ko jawab: *${p.allowOthers ? 'deti hai' : 'band hai — sirf tumse baat'}*\n` +
    `📖 Diary me *${(p.facts || []).length} yaadein* save hain\n` +
    (p.status !== 'active' ? `💔 Status: *Breakup ho chuka hai* — wapas chahiye to .gf likho aur manao use!` : `💞 Status: *Saath me*`)
  );
}

module.exports = {
  handleMessage, ownerChat, loadProfiles, saveProfiles, newProfile, cleanName,
  keyFor, markBot, gfSendText, introText, statusText, dayCount, levelOf, isOwnerId,
  maybeMorningGreet, gfByNameMention, groupGfKey, groupGfKeyFrom,
};
