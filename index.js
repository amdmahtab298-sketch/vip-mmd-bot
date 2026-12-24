// its Mahtab Bot — main entry point (Baileys v6, CommonJS)
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  jidNormalizedUser,
} = require('@whiskeysockets/baileys');
// Audio sticker (field 134) Baileys rc14 decode me gira deta tha — codec
// sabse pehle lagao, socket banne se pehle (2026-12-20 fix).
require('./lib/audioSticker').installAudioStickerCodec();
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const QRCode = require('qrcode'); // QR string -> PNG data URL (web UI QR tab ke liye)
const express = require('express');
const fs = require('fs');
const path = require('path');

const config = require('./config');
const store = require('./lib/store');
const H = require('./lib/helpers');
const { toStickerBuffer } = require('./lib/sticker');
const KV = require('./lib/kv'); // MMD bot ka apna online storage (alag Supabase project)
const { useSupabaseAuthState } = require('./lib/supaAuth');
const { welcomeCard } = require('./lib/card');
const AI = require('./lib/ai'); // Gemini AI: YouTube quiz + update alerts (key na ho to OFF)
const GF = require('./lib/gf'); // .gf Virtual Girlfriend system (naam-set, diary, mood, loyalty)
let supaAuth = null; // DB-backed auth state (logout par clear karne ke liye)

const log = pino({ level: 'silent' });

// Process ko chhoti-moti galtiyon par marne mat do — log karo aur zinda raho.
// (Render "Application exited early" bhejta hai jab process exit hota hai.)
process.on('unhandledRejection', (e) => console.log('⚠️ unhandledRejection:', e?.message || e));
process.on('uncaughtException', (e) => console.log('⚠️ uncaughtException:', e?.message || e));

// ---------------- web UI state ----------------
let isConnected = false;   // WhatsApp socket connected?
let currentSock = null;    // live Baileys socket (pairing API isi ko use karega)
let latestQR = null;       // Baileys se aaya latest QR string (web UI QR tab ke liye)
let latestQRAt = 0;        // QR kab aaya (ms timestamp)
let welcomed = false;      // 'open' par owner ko welcome msg sirf ek baar
let reconnectDelay = 3000; // reconnect backoff (har fail par double, max 60s)
let lastActivityAt = Date.now(); // aakhri baar WhatsApp se kuch aaya (zombie-connection pakadne ke liye)
let disconnectedSince = Date.now(); // kab se disconnected hai (atka reconnect pakadne ke liye)
let sockGen = 0;          // har naye socket ki pehchan — purana socket kuch nahi karega (440 loop rok)
let reconnectTimer = null; // ek samay par sirf EK reconnect pending rahega
const seenMsgIds = new Set(); // loop/duplicate protection (har message ID ek baar)
const bootTime = Date.now();

const maskNum = (n = '') => {
  const d = String(n).replace(/\D/g, '');
  if (d.length < 7) return '****';
  return d.slice(0, 3) + 'X'.repeat(d.length - 6) + d.slice(-3);
};
const fmtUptime = () => {
  const s = Math.floor((Date.now() - bootTime) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
};

// ---------------- command registry ----------------
const registry = new Map(); // lowercased name-or-alias -> command object
const allCommands = [];
(function loadCommands() {
  const dir = path.join(__dirname, 'commands');
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.js')) continue;
    let arr;
    try {
      arr = require(path.join(dir, f));
    } catch (e) {
      console.log(`❌ ${f} load nahi hua: ${e.message}`);
      continue;
    }
    for (const c of arr) {
      if (!c || !c.name || typeof c.run !== 'function') continue;
      const key = String(c.name).toLowerCase();
      if (registry.has(key)) {
        console.log(`⚠️ Duplicate command name skipped: ${c.name} (${f})`);
        continue;
      }
      registry.set(key, c);
      for (const a of c.aliases || []) {
        const ak = String(a).toLowerCase();
        if (!registry.has(ak)) registry.set(ak, c);
      }
      allCommands.push(c);
    }
  }
  console.log(`✅ ${allCommands.length} commands loaded (${registry.size} names+aliases)`);
})();

// ---------------- message text ----------------
function getText(msg) {
  const m = msg.message;
  if (!m) return '';
  const inner = H.unwrapContent(m) || m;
  return (
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    inner.documentMessage?.caption ||
    ''
  );
}

function isViewOnce(msg) {
  const m = msg && msg.message;
  if (!m) return false;
  // Saare wrapper roop: seedha, ya ephemeral ke andar band
  const layers = [m, m.ephemeralMessage && m.ephemeralMessage.message];
  if (layers.some((l) => !!(l && (l.viewOnceMessage || l.viewOnceMessageV2 || l.viewOnceMessageV2Extension)))) return true;
  // Kuch phones wrapper bhejte hi nahi — media ke andar hi viewOnce flag
  // laga dete hain (imageMessage.viewOnce / videoMessage.viewOnce /
  // audioMessage.viewOnce). 2026-12-11 18:21 wala case yahi tha: capture
  // miss ho gaya, phir quoted copy me URL tha hi nahi, .vv fail hua.
  const inner = H.unwrapContent(m) || m;
  return !!(inner.imageMessage?.viewOnce || inner.videoMessage?.viewOnce || inner.audioMessage?.viewOnce);
}

// View-once ko pakdo + media ABHI download karke buffer me rakho.
// .vv baad me download karne ki koshish karta tha, par do dikkat thi:
// (1) WhatsApp quoted copy me download wali jaankari (url/key) hata deta
// hai; (2) view-once khul jaane ke baad server se media bhi hat sakta
// hai — phir asal message se bhi download fail hota hai. Isliye
// photo/video/voice aate hi download karke buffer rakh lete hain, text
// ho to text rakh lete hain; .vv wahi bhej dega. Memory ki hifazat: kul
// buffer ~120MB se zyada ho to sabse purane buffer saaf; 30 min se
// purani entry saaf. handleOne ke alawa 'append' kist se bhi bulaya jata
// hai (der se aaya view-once bhi pakad me aa jaye).
function captureViewOnce(sock, msg) {
  if (!msg || !msg.key || !msg.key.id) return;
  if (store.voCaptures.has(msg.key.id)) return;
  const entry = { msg, at: Date.now(), buf: null, mtype: null, vtext: null, mime: null };
  store.voCaptures.set(msg.key.id, entry);
  if (store.voCaptures.size > 60) {
    const cut = Date.now() - 2 * 60 * 60 * 1000; // .vv capture 2 ghante tak (2026-12-18)
    for (const [k, v] of store.voCaptures) if (!v || v.at < cut) store.voCaptures.delete(k);
    while (store.voCaptures.size > 60) store.voCaptures.delete(store.voCaptures.keys().next().value);
  }
  (async () => {
    try {
      const inner = H.unwrap(msg) || {};
      const ct = H.mediaType(inner);
      if (ct === 'image' || ct === 'video' || ct === 'audio') {
        entry.mtype = ct;
        entry.mime = inner.audioMessage?.mimetype || null;
        let buf = await H.downloadRaw(sock, msg);
        if (!buf) buf = await H.downloadRaw(sock, { key: msg.key, message: inner });
        if (buf && buf.length <= 32 * 1024 * 1024) entry.buf = buf;
        console.log('vv-capture:', msg.key.id, ct, entry.buf ? `buffer ${entry.buf.length} bytes` : 'download FAIL');
        // Kul buffer budget: zyada ho to sabse purane buffer chhodo
        let total = 0;
        for (const v of store.voCaptures.values()) if (v && v.buf) total += v.buf.length;
        for (const v of store.voCaptures.values()) {
          if (total <= 120 * 1024 * 1024) break;
          if (v && v.buf && v !== entry) { total -= v.buf.length; v.buf = null; }
        }
      } else {
        const t = inner.conversation || inner.extendedTextMessage?.text || '';
        if (t) { entry.mtype = 'text'; entry.vtext = t; }
        console.log('vv-capture:', msg.key.id, entry.mtype || 'unknown');
      }
    } catch (e) { console.log('vv-capture err:', e.message); }
  })();
}

// ---------------- anti-abuse filter (gaali-galoj auto-delete) — ADVANCED ----------------
// Teen layer ki trick-proof matching:
//  1) Compact: spaces/symbols hata kar — "g a a l i", "g**li", "gaali!" pakda jayega
//  2) Leet-normalize: m4darchod -> madarchod, chut1ya -> chutiya, @->a, $->s
//  3) Collapse: dohre/lambe akshar sikod kar — madarchoooood -> madarchod
const ABUSE_WORDS = [
  // --- Maa/behen wale (sabse common) ---
  'madarchod', 'madharchod', 'madarchhod', 'maderchod', 'madarchud', 'madrchod', 'madchod', 'motherchod',
  'behenchod', 'bhenchod', 'behnchod', 'behenchud', 'bhenchud', 'bharchod', 'bhenchhod', 'behenchhod', 'benchod',
  'teri maa ki', 'teri behen ki', 'maa ki aankh',
  'behen ke laude', 'behen ke lode', 'maa ke laude', 'maa ke lode', 'behen ka lauda', 'maa ka lauda',
  // --- Bhosdi / chutiya / gaand family ---
  'bhosdi', 'bhosda', 'bhosdo', 'bhosdika', 'bhosdike', 'bhosdiwala', 'bhosad',
  'bhosd', 'bosdi', 'bosda', 'bhosadi', 'bhosde', 'bsdke', 'bhsdi', 'bhonsdi', 'bhosdiwale',
  'chutiya', 'chutya', 'chutiye', 'chutia', 'chodu', 'chootiya', 'chutad',
  'gaandu', 'gandu', 'gandoo', 'gandmara', 'gaandmara', 'jhantu', 'jhaantu', 'jhaant', 'jhatu', 'jhaatu',
  'jhaat', 'jhaath', 'jhath', 'jhaathuchand', 'jhathuchand', 'jhatuchand',
  // --- Lund / lauda family ---
  'lauda', 'laude', 'loda', 'lode', 'lodu', 'lund', 'lnd', 'lundfakir', 'tatte', 'tatta',
  'lavda', 'lavde', 'lavdu', 'lavdaa', 'laudaa',
  // --- Character par gaaliyan ---
  'randi', 'raand', 'gashti', 'bhadwa', 'bhadwe', 'bhadkhau', 'chhinal', 'chinal', 'chhinar', 'lanja', 'lanjakodaka',
  'harami', 'haraami', 'haramkhor', 'haramzada', 'haramzadi',
  // --- Aam gaaliyan / taane ---
  'kamina', 'kamine', 'nalayak', 'bewakoof', 'bevkoof', 'bsdk',
  'kutte ki aulad', 'suar ki aulad',
  // --- Punjabi ---
  'fuddu', 'fuddi', 'fudda', 'phuddu', 'phuddi', 'kanjar', 'kanjari', 'teri maa di', 'teri pen di', 'maa da fudda', 'pudda',
  // --- Bengali ---
  'khanki', 'bokachoda', 'bokachod', 'shuorer bachcha',
  // --- Bhojpuri (bokichodi family — stem rakha hai, isse bokichodi/bokichoda/bokichodwa sab pakde jayenge) ---
  'bokichod', 'bokichhod', 'bokichud',
  // --- Bakchodi family (owner ke kehne par — aam mazak wala 'bakchodi mat kar' bhi pakda jayega) ---
  'bakchod', 'backchod', 'bakchhod', 'bakchud',
  // --- Marathi ---
  'zavnya', 'zhavnya', 'aaichi gaand',
  // --- South ---
  'punda', 'mayiru', 'dengu',
  // --- English (Gen Z samet) ---
  'fuck', 'fucking', 'fucker', 'fuckers', 'fucked', 'fuckface', 'fuckboy', 'clusterfuck', 'dumbfuck',
  'motherfucker', 'motherfucking', 'fck', 'phuck',
  'shit', 'bullshit', 'shithead', 'shithole', 'dipshit', 'shitty',
  'bitch', 'bitches', 'bitchass', 'bitchy', 'biatch',
  'cunt', 'whore', 'whores', 'slut', 'sluts', 'slutty',
  'bastard', 'asshole', 'dickhead', 'douchebag', 'douche',
  'wanker', 'tosser', 'twat', 'bollocks', 'bugger', 'retard', 'retarded',
  'teri maa ki chut', 'maa ki chut', 'son of a bitch',
  // --- Hindi (Devanagari) ---
  'मादरचोद', 'बहनचोद', 'भोसड़ी', 'भोसड़ा', 'चूतिया', 'गांडू', 'रंडी', 'हरामी', 'लौड़ा',
  'कमीना', 'नालायक', 'बेवकूफ', 'भड़वा', 'कंजर', 'बोकिचोद', 'बोकिचोदी', 'बोकिचोड़ा', 'बकचोद', 'बकचोदी',
];
const ABUSE_SHORT = ['bc', 'mc', 'kys', 'stfu', 'gtfo']; // abbreviations — sirf whole-word match
// Ye shabd sirf POORE word ke roop me aaye tabhi delete honge (substring par bekasoor shabd udte):
const ABUSE_WHOLE = ['chut', 'gaand', 'gand', 'land', 'landa', 'lulla', 'lulli', 'gadha', 'suar', 'dick', 'cock', 'pussy', 'hoe', 'thot', 'prick', 'ass', 'bur', 'jhat'];
// Dusri bhashaon ke dikhne-me-ek-jaise akshar (Cyrillic/Greek) — 'lаuda' wali chaal ke liye.
const ABUSE_HOMO = { 'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x', 'у': 'y', 'к': 'k', 'м': 'm', 'н': 'h', 'т': 't', 'в': 'b', 'ё': 'e', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'α': 'a', 'ο': 'o', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x' };
function normalizeAbuseText(s) {
  // NFKC: full-width akshar (ｌａｕｄａ) seedhe ASCII ban jate hain; zero-width
  // chhupe nishaan neeche wale strip me ud jate hain (akshar/ank nahi hain wo).
  let t = String(s).normalize('NFKC').toLowerCase().replace(/@/g, 'a').replace(/\$/g, 's');
  t = t.replace(/[а-яёα-ωіјѕ]/g, (ch) => ABUSE_HOMO[ch] || ch);
  t = t.replace(/[^\p{L}\p{N}]/gu, '');
  return t.replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't');
}
const collapseAbuse = (s) => s.replace(/(.)\1+/g, '$1');
const ABUSE_COMPACT = ABUSE_WORDS.map(normalizeAbuseText).filter((w) => w.length >= 3);
// Collapsed roop tabhi rakho jab wo lamba ho, ya khud ek asli listed gaali ho —
// warna raand->'rand' ('random'), tatta->'tata' (Tata/bye-bye), jhaant->'jhat' ('jhatka') jaise bekasoor shabd fas jate.
const ABUSE_COLLAPSED = ABUSE_COMPACT.map(collapseAbuse).filter((w) => w.length >= 5 || ABUSE_COMPACT.includes(w));
function hasAbuse(text) {
  if (!text) return false;
  const n = normalizeAbuseText(text);
  for (const w of ABUSE_COMPACT) if (n.includes(w)) return true;
  const c = collapseAbuse(n);
  for (const w of ABUSE_COLLAPSED) if (c.includes(w)) return true;
  const spaced = ' ' + String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ';
  for (const w of ABUSE_SHORT) if (spaced.includes(' ' + w + ' ')) return true;
  for (const w of ABUSE_WHOLE) if (spaced.includes(' ' + w + ' ')) return true;
  return false;
}

// ---- Savage names: Mia Khalifa / Johnny Sins ----
// Sirf 'khalifa' ya 'sins' akele NAHI chalega (Burj Khalifa, Wiz Khalifa, 'sins' aam
// English shabd hai) — poora naam kisi bhi version me (space/dot/leet/double akshar)
// aaye tabhi hit hoga.
const SAVAGE_NAMES = [
  { tag: 'mia', forms: ['miakhalifa', 'miyakhalifa', 'miakalifa', 'miyakalifa'] },
  { tag: 'johnny', forms: ['johnnysins', 'johnysins', 'johnnysin', 'johnysin', 'jhonnysins', 'jhonysins', 'jhonnysin', 'jhonysin', 'jonysins', 'jonysin'] },
];
const SAVAGE_REPLIES = {
  mia: [
    '😂 @U Mia Khalifa ka naam group me? Pehle apni browser history saaf kar le — sabko samajh aa gaya raat bhar phone me kya chalta hai tere! 🌚',
    '😂 @U Khalifa ke sapne baad me dekhna — pehle ye bata, incognito mode ka itna experience kyu hai tujhe? 🌚',
    '😂 @U Mia ka naam liya tune? Tere phone ki gallery khud sharma jayegi ye sunke!',
    '😂 @U Waah, Mia Khalifa yaad aa gayi? Matlab kal raat ki neend phir kharab hui teri! 🌚',
    '😂 @U Mia Khalifa pe itna focus hai tera — padhai me itna hota to IIT nikal jata tera! 📚',
    '😏 @U Naam lete hi chehra chamak gaya tera — lagta hai purani "dost" hai teri ye!',
    '😂 @U Mia ka naam group me lene se pehle soch leta — ab poora group jaan gaya teri raat wali hobby! 🌚',
    '😂 @U Khalifa sunte hi haath kaanp gaye tere? Itna gehra rishta hai kya usse?',
    '🦉 @U Mia Khalifa yaad aayi matlab aaj phir raat 2 baje tak jaagna pakka hai tera!',
    '😏 @U Tere search suggestions me sabse upar yahi naam hoga, hai na? Sach bata!',
    '🌚 @U Mia ka naam liya aur khud hi has diya — saaf dikh raha hai kitna "shareef" hai tu!',
    '📓 @U Ye naam group me nahi, apni incognito wali diary me likha kar!',
    '🔐 @U Mia Khalifa? Ghar walo ko pata chala to phone pe password nahi, seedha tala lag jayega!',
    '⌨️ @U Itni jaldi type kiya tune ye naam — ungliyon ko full practice hai lagta hai! 😂',
    '🌚 @U Naam sunte hi sab samajh gaye — tu "good morning" wala banda nahi, "good night" wala hai!',
    '📱 @U Mia ka naam lene wale, pehle apna screen-time report dikha — saara sach bahar aa jayega!',
    '🔬 @U Khalifa ka naam liya tune aur sharam bhi nahi aayi — full confidence "research" wala hai!',
    '😴 @U Bhai ye naam to tu sapno me bhi badbadada hoga — neend me bolne wala scene hai tera!',
    '👁️ @U Mia Khalifa yaad karna band kar — teri aankhein khud bol rahi hain kitni raatein jaaga hai tu! 🌚',
    '📝 @U Naam lene ki himmat to bohot hai teri — bas itni hi himmat exam hall me bhi dikha diya kar! 😂',
    '💀 @U Group me izzat bachi thi thodi si — Mia ka naam leke wo bhi gava di tune!',
  ],
  johnny: [
    '😂 @U Johnny Sins ko yaad kar raha hai? Wo doctor, plumber, teacher sab ban gaya — tu pehle ek syllabus hi khatm kar le! 📚',
    '😂 @U Johnny Sins ke 100 role dekh liye tune — ab khud ka ek role fix kar le: student wala! 🎓',
    '💼 @U Johnny Sins? Bhai wo har profession me ghus gaya — tu ek me to settle ho ja pehle!',
    '😂 @U Sins ko yaad kar liya tune — kal ko bolega "career guidance" bhi wahi se mili thi!',
    '🚀 @U Wo banda doctor bhi hai, astronaut bhi — aur tu abhi tak "kal se padhunga" wale phase me hai!',
    '🎬 @U Johnny ka naam liya matlab teri "educational videos" wali list phir khul gayi! 😏',
    '🍿 @U Uske role ginne me hi teri zindagi nikal jayegi — plumber, police, professor... aur tu? Sirf audience!',
    '😂 @U Sins jaisa confidence chahiye life me — bina degree har jagah ghus jata hai! Tu to form bharne me darta hai!',
    '🌚 @U Johnny Sins yaad aaya? Matlab aaj phir "motivational video" dekhne ka mood hai tera!',
    '🦲 @U Wo takla hoke bhi har role me fit hai — tu full style maar ke bhi ek achi selfie nahi le pata! 😂',
    '😏 @U Johnny ka naam lete hi smile aa gayi — lagta hai "prerna" wahi se milti hai tujhe!',
    '🛠️ @U Sins ne jitne kaam ek video me kiye hain, utne tu pure saal me nahi karta!',
    '🏥 @U Bhai wo patient bhi bana, doctor bhi — tu bas hamesha audience banke reh gaya!',
    '😂 @U Johnny Sins ko guru maan liya kya? Har problem ka ek hi "ilaaj" pata hai tujhe lagta hai!',
    '👶 @U Uska naam group me mat le — bachcho ko kya jawab dega ki ye "uncle" kaun hai jo saare kaam kar leta hai! 😂',
    '📜 @U Sins wali videos dekh ke khud ko "experienced" samajhne laga hai kya? Certificate dikha experience ka! 😂',
    '🚀 @U Wo role karne space tak chala gaya — tu apne mohalle tak paidal nahi jata!',
    '📚 @U Johnny ka pura biodata yaad hai tujhe — apna syllabus yaad hai? Nahi na! Wahi to problem hai!',
    '🌚 @U Naam sunte hi group chup ho gaya — sab jaante hain ye naam aata kahan se hai!',
    '🎓 @U Bhai tu Sins ko itna jaanta hai — aadhi jaankari padhai me hoti to aaj kahin aur hota tu!',
    '🪪 @U Johnny Sins — ek banda, sau pehchan. Tu pehle apni ek pehchan bana le, phir naam lena! 😂',
  ],
};
// Top-100 adult actress naam filter (user ka order 2026-12-20) — Johnny
// Sins wala hi system: naam aaya to delete + savage reply. Poora naam hi
// chalega, akela pehla naam nahi.
const { ADULT_NAMES, ADULT_NAME_VARIANTS, ADULT_REPLIES } = require('./lib/adultNames');
const ADULT_FORMS = [];
for (const name of ADULT_NAMES) {
  const base = normalizeAbuseText(name);
  ADULT_FORMS.push({ name, forms: [base, ...((ADULT_NAME_VARIANTS[name] || []).map(normalizeAbuseText))] });
}
function savageHit(text) {
  if (!text) return null;
  const n = normalizeAbuseText(text);
  const c = collapseAbuse(n);
  for (const p of SAVAGE_NAMES) {
    for (const f of p.forms) {
      if (n.includes(f) || c.includes(collapseAbuse(f))) return { tag: p.tag, name: p.tag === 'mia' ? 'Mia Khalifa' : 'Johnny Sins' };
    }
  }
  for (const p of ADULT_FORMS) {
    for (const f of p.forms) {
      if (f.length >= 6 && (n.includes(f) || c.includes(collapseAbuse(f)))) return { tag: 'adult', name: p.name };
    }
  }
  return null;
}

const normJid = (jid = '') => {
  try { return jidNormalizedUser(jid); } catch { return String(jid); }
};
const ownerNum = () => config.ownerNumber.replace(/\D/g, '');
const digOnly = (s) => String(s || '').split('@')[0].split(':')[0].replace(/\D/g, '');
// Display ke liye hamesha ASLI number: sender agar LID pehchan par hai aur uski
// mapping seekhi hui hai to asli number do, warna jo digits hain wahi.
const senderNum = (sender) => {
  const raw = normJid(sender);
  const d = raw.split('@')[0].replace(/\D/g, '');
  if (raw.endsWith('@lid')) return store.lidToPhone.get(d) || d;
  return d;
};
// Naye member ka ASLI number khojo (welcome card / goodbye ke liye).
// Participant kabhi sirf LID string/object me aata hai — pehle usi object ka
// phoneNumber, phir group metadata me LID se khoj, phir WhatsApp ki LID
// mapping, aakhir me seekhi hui apni mapping. Mil jaye to mapping seekh bhi lo.
async function resolveJoinerNumber(sock, p, md) {
  const dig = (s) => String(s || '').replace(/\D/g, '');
  let phone = '';
  let lidDigits = '';
  if (typeof p === 'string') {
    if (p.includes('@lid')) lidDigits = dig(p); else phone = dig(p);
  } else if (p) {
    phone = dig(p.phoneNumber);
    lidDigits = dig(p.lid) || (String(p.id || '').includes('@lid') ? dig(p.id) : '');
    if (!phone && String(p.id || '').includes('@s.whatsapp.net')) phone = dig(p.id);
  }
  if (md && Array.isArray(md.participants)) {
    // Metadata ke HAR member ki LID->number mapping seekh lo — aage sabke kaam aayegi
    for (const x of md.participants) {
      const lD = dig(x.lid) || (String(x.id || '').includes('@lid') ? dig(x.id) : '');
      const pD = dig(x.phoneNumber) || dig(x.jid) || (String(x.id || '').includes('@s.whatsapp.net') ? dig(x.id) : '');
      if (lD && pD && store.lidToPhone.get(lD) !== pD) { store.lidToPhone.set(lD, pD); store.lidMapDirty = true; }
    }
    if (lidDigits && !phone) {
      const hit = md.participants.find((x) => dig(x.lid) === lidDigits || dig(x.id) === lidDigits);
      if (hit) phone = dig(hit.phoneNumber) || dig(hit.jid) || (String(hit.id || '').includes('@s.whatsapp.net') ? dig(hit.id) : '');
    }
  }
  if (lidDigits && !phone && sock) {
    try {
      const pn = await sock.signalRepository?.lidMapping?.getPNForLID(lidDigits + '@lid');
      if (pn) phone = dig(pn);
    } catch { /* mapping API na chale to aage badho */ }
  }
  if (lidDigits && !phone) phone = store.lidToPhone.get(lidDigits) || '';
  if (lidDigits && phone && store.lidToPhone.get(lidDigits) !== phone) {
    store.lidToPhone.set(lidDigits, phone);
    store.lidMapDirty = true;
  }
  return phone;
}
// Owner pehchan ke 3 tareeke: (1) number match, (2) fromMe — self-bot mode me bot
// wala number hi owner ka hai, uske bheje message hamesha owner ke hain,
// (3) bot ki apni LID — WhatsApp kabhi number ki jagah chhupi ID (LID) bhejta hai;
// sirf number match karne par asal owner ko bhi bot rok deta tha (2026-10-31 bug).
const isOwnerMsg = (sock, msg, sender) => {
  try {
    if (msg?.key?.fromMe) return true;
    if (senderNum(sender) === ownerNum()) return true;
    const lid = sock?.user?.lid;
    if (lid && normJid(sender) === normJid(lid)) return true;
  } catch { /* ignore */ }
  return false;
};

// ---------------- sticker ban enforcement (spam-proof) ----------------
// Purani dikkat: har sticker par metadata fetch + delete + warning — sab kuch
// ek line me ruk-ruk ke hota tha. Koi sticker tez-tez bheje to pipeline peeche
// pad jati aur kuch stickers bina delete hue nikal jate the.
// Ab: pehchan turant (sync hash), delete ka kaam background me PARALLEL
// (ek saath max 6, lambay retry ke saath), warning 60s me 1 baar (spam-rok).
const stickerWarnAt = new Map(); // `${chatId}:${sender}` -> aakhri remove-ghosna ka time (burst me ghosna 60s me 1 hi baar)
const stickerStrikes = new Map(); // `${chatId}:${sender}` -> { n, firstAt } (24h window; 3 warning, 4th bhejne par REMOVE + 24h baad auto re-add — user ka FINAL niyam 2026-11-27)
const stickerReadd = []; // [{ chatId, jid, num, at }] — banned-sticker par remove hue members; 24h baad bot khud wapas add karega (KV 'stickerReadd' me persist, restart par bhi yaad rahe)
let stickerReaddLoaded = false;
async function loadStickerReadd() {
  if (stickerReaddLoaded) return;
  stickerReaddLoaded = true;
  try {
    if (KV.kv) {
      const arr = await KV.kv.get('stickerReadd');
      if (Array.isArray(arr)) for (const e of arr) { if (e && e.chatId && e.jid && e.at) stickerReadd.push(e); }
      if (stickerReadd.length) console.log(`🧩 sticker auto re-add pending: ${stickerReadd.length}`);
    }
  } catch { /* list na mile to khaali se shuru */ }
}
async function saveStickerReadd() {
  try { if (KV.kv) await KV.kv.set('stickerReadd', stickerReadd); } catch { /* persist fail par in-memory list chalti rahegi */ }
}
async function processStickerReadds(sock) {
  return; // AUTO RE-ADD BAND (user ka order 2026-12-18): remove hua member ab khud wapas nahi aayega — sirf owner khud add kare tabhi aayega (penalty guard neeche chalta rahega)
  if (!sock || !stickerReadd.length) return;
  const now = Date.now();
  for (const e of [...stickerReadd]) {
    if (now - e.at < 24 * 60 * 60 * 1000) continue;
    try {
      const res = await sock.groupParticipantsUpdate(e.chatId, [e.jid], 'add');
      const status = String((res && res[0] && res[0].status) || '200');
      stickerReadd.splice(stickerReadd.indexOf(e), 1);
      await saveStickerReadd();
      if (status === '200') {
        console.log(`🧩 sticker auto re-add ho gaya: ${e.num}`);
        await sock.sendMessage(e.chatId, { text: `✅ @${e.num} ke 24 ghante pure ho gaye — banned sticker wali removal khatm, unhe group me wapas add kar diya gaya hai.`, mentions: [e.jid] }).catch(() => {});
      } else if (status === '409') {
        console.log(`🧩 sticker re-add: ${e.num} pehle se group me hai`);
      } else {
        // Privacy setting ki wajah se seedha add nahi hua — invite link DM karo
        console.log(`🧩 sticker re-add direct fail (status ${status}): ${e.num} — invite link DM try`);
        try {
          const code = await sock.groupInviteCode(e.chatId);
          await sock.sendMessage(e.jid, { text: `Namaste! Banned sticker ki wajah se tumhe group se 24 ghante ke liye remove kiya gaya tha — samay pura ho gaya hai. Is link se group me wapas aa jao: https://chat.whatsapp.com/${code}` });
        } catch (e2) { console.log('sticker re-add invite DM fail:', e2.message); }
      }
    } catch (err) { console.log('sticker re-add fail (agle check me phir try):', err.message); }
  }
}
let stickerJobs = 0;
const MAX_STICKER_JOBS = 6;

async function enforceStickerBan(sock, msg, chatId, sender, banned, knownHash, idKey) {
  while (stickerJobs >= MAX_STICKER_JOBS) await new Promise((r) => setTimeout(r, 120));
  stickerJobs++;
  try {
    let hash = knownHash || null;
    if (!hash) hash = await H.stickerHash(sock, msg); // fileSha256 na mile tab download karke pehchan
    if (!hash || !banned.has(hash)) return;
    const admin = await H.isGroupAdmin(sock, chatId, sender);
    if (admin || isOwnerMsg(sock, msg, sender)) return;
    // Bot khud admin na ho to delete hoga hi nahi — pehle admins ko khabar
    // do (60s me ek baar), jhooti warning ginati mat badhao (2026-12-20 fix)
    if (!(await H.isBotAdmin(sock, chatId))) {
      const nk = chatId + ':botadmin';
      if (Date.now() - (stickerWarnAt.get(nk) || 0) > 60000) {
        stickerWarnAt.set(nk, Date.now());
        await sock.sendMessage(chatId, { text: '⚠️ Banned sticker aaya hai, lekin bot is group me admin nahi hai — isliye delete nahi kar paya. Koi admin bot ko admin bana de, tabhi banned sticker auto-delete hoga.' }).catch(() => {});
      }
      console.log('🧩 banned sticker delete NAHI hua — bot group admin nahi hai');
      return;
    }
    const deleted = await H.deleteMessageForEveryone(sock, msg);
    if (deleted) {
      console.log(`🧩 banned sticker deleted: ${senderNum(sender)} in group`);
      // Strike ladder (user ka FINAL niyam, 2026-11-27): har bheja gaya banned
      // sticker = 1 strike, ginati 24 ghante ke window me chalti hai. Pehle 3
      // sticker par sirf warning (3rd = aakhri warning); 3 ke BAAD wala sticker
      // (4th) bhejte hi group se REMOVE. Remove hue member ka number system
      // yaad rakhta hai aur 24 ghante baad bot use khud group me wapas ADD kar
      // deta hai. Remove wali ghosna/attempt burst me 60s me ek hi baar hoti
      // hai, lekin ginati har sticker par badhti rehti hai.
      const wk = chatId + ':' + (idKey || sender); // canonical pehchan — .resetwarn se match kare
      const now = Date.now();
      const st = warnRec(stickerStrikes, wk, 'n', warnAltKeys(chatId, msg, sender, idKey));
      st.n += 1;
      saveWarnCounters();
      console.log(`🧩 sticker strike ${st.n}: ${senderNum(sender)}`);
      if (st.n >= 3) { // VERY STRICT (2026-12-24): 2 warning, 3rd banned sticker = REMOVE + 24h ban
        if (now - (stickerWarnAt.get(wk) || 0) > 60000) {
          stickerWarnAt.set(wk, now);
          await sock.sendMessage(chatId, {
            text: `⛔ @${senderNum(sender)} tumne *baar-baar* banned sticker bheja hai — group ke rules ke hisaab se tumhe group se *REMOVE* kiya ja raha hai.\n🚫 Tum *24 ghante* ke liye BAN ho — is beech koi add karega to bot turant phir remove kar dega.`,
            mentions: [sender],
          }).catch(() => {});
          const removed = await removeMember(sock, chatId, senderForms(msg, sender, idKey));
          if (removed) {
            console.log(`⛔ sticker REMOVE: ${senderNum(sender)} — 24h BAN`);
            await addBan24(chatId, sender, 'Banned sticker baar-baar bhejna');
          } else {
            await addBan24(chatId, sender, 'Banned sticker baar-baar bhejna');
        const fk2 = chatId + ':' + senderNum(sender);
        if (Date.now() - (removeAttemptAt.get(fk2) || 0) > 60000) {
          removeAttemptAt.set(fk2, Date.now());
          await sock.sendMessage(chatId, {
            text: `⚠️ @${senderNum(sender)} ko remove karna tha, lekin is baar remove nahi ho paya. Ye number *24 ghante* ke liye BAN list me daal diya gaya hai — koi admin inhe group se hata de, wapas add hua to bot turant phir remove kar dega.`,
            mentions: [sender],
          }).catch(() => {});
        }
            console.log(`⛔ sticker remove FAIL (bot admin nahi): ${senderNum(sender)}`);
          }
        }
      } else {
        await sock.sendMessage(chatId, {
          text: `🚫 @${senderNum(sender)} ye sticker is group me banned hai! (Warning ${st.n}/2 — ye warning aaj raat 12 baje tak rahegi)${st.n === 2 ? '\n⚠️ Ye *AAKHRI warning* hai — ek aur baar banned sticker bheja to group se *REMOVE* + *24 ghante BAN* ho jaoge.' : ''}`,
          mentions: [sender],
        }).catch(() => {});
      }
    }
  } catch { /* ignore */ } finally {
    stickerJobs--;
  }
}

// ---------------- Group Guard 2.0 + Points + Scheduler state ----------------
const floodHits = new Map();    // `${chatId}:${sender}` -> [message timestamps] (10s khidki)
const floodStrikes = new Map(); // `${chatId}:${sender}` -> { n, firstAt } (warning 24 ghante tak rehti hai, pehle expire nahi hoti; 3rd strike = REMOVE — user ka niyam 2026-11-27, purana shadow-mute hata diya)
store.floodStrikes = floodStrikes; // .resetwarn saare counter saaf kar sake
store.stickerStrikes = stickerStrikes;
const afNoteAt = new Map();     // 'af:'+chatId -> anti-forward notice ka aakhri time
let activeSock = null;          // scheduler (night mode/engage) ke liye taaza socket

// IST (Asia/Kolkata) wall-clock: UTC getters is shifted date par IST dikhate hain.
function istNow() { return new Date(Date.now() + 5.5 * 3600 * 1000); }
function istDateStr() {
  const d = istNow();
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}
// ---- Warning ginati: points ki tarah DIN-BHAR rehti hai, raat 12 baje
// (IST) expire hoti hai — user ka order 2026-12-19. Pehle 24h rolling window
// thi aur counter sirf memory me tha, to restart/redeploy par warning 1 se
// shuru ho jati thi. Ab har record par din ki mohar (day) lagti hai aur
// ginati KV me save hoti hai, to restart par bhi warning nahi bhoolti.
let warnSaveTimer = null;
function saveWarnCounters() {
  if (!KV.kv) return;
  clearTimeout(warnSaveTimer);
  warnSaveTimer = setTimeout(async () => {
    try {
      const today = istDateStr();
      const dump = (m) => [...m.entries()].filter(([, v]) => v && v.day === today);
      await KV.kv.set('warnCounters', {
        abuse: dump(store.abuseWarns), bihar: dump(store.biharWarns),
        admin: dump(store.adminWarns), flood: dump(floodStrikes),
        sticker: dump(stickerStrikes),
      });
    } catch { /* save fail par memory wali ginati chalti rahegi */ }
  }, 200); // turant save — redeploy par warning na bhoole
}
store.saveWarnCounters = saveWarnCounters; // .resetwarn ke baad bhi save ho
async function loadWarnCounters() {
  try {
    if (!KV.kv) return;
    const w = await KV.kv.get('warnCounters');
    if (!w || typeof w !== 'object') return;
    const today = istDateStr();
    const fill = (arr, m) => { if (Array.isArray(arr)) for (const [k, v] of arr) if (v && v.day === today) m.set(k, v); };
    fill(w.abuse, store.abuseWarns); fill(w.bihar, store.biharWarns);
    fill(w.admin, store.adminWarns); fill(w.flood, floodStrikes);
    fill(w.sticker, stickerStrikes);
    console.log('⚠️ Warning counters loaded (aaj ke din ke)');
  } catch { /* na mile to khaali se shuru */ }
}
// Ek warning record lao — din badal gaya ho (raat 12 baj gaye) to nayi ginati.
function warnRec(map, key, field, altKeys) {
  const today = istDateStr();
  let rec = map.get(key);
  // Pehchan kabhi LID roop me, kabhi number roop me aati hai — dusri pehchan
  // par purani warning mili to use yahin mila do, warna ginati 1 se shuru
  // ho jati thi (user ki shikayat 2026-12-24: dedh ghante baad phir Warning 1)
  if ((!rec || rec.day !== today) && altKeys) {
    for (const ak of altKeys) {
      if (!ak || ak === key) continue;
      const alt = map.get(ak);
      if (alt && alt.day === today) { rec = alt; map.delete(ak); map.set(key, rec); break; }
    }
  }
  if (!rec || rec.day !== today) { rec = { [field]: 0, firstAt: Date.now(), day: today }; map.set(key, rec); }
  return rec;
}
// Ek member ki saari pehchan-key (canonical + LID/number roop)
function warnAltKeys(chatId, msg, sender, idKey) {
  const keys = new Set();
  const add = (j) => { if (j) keys.add(chatId + ':' + j); };
  add(idKey); add(sender);
  if (msg && msg.key) { add(msg.key.participant); add(msg.key.participantAlt); }
  const num = senderNum(sender);
  if (num) { keys.add(chatId + ':' + num); keys.add(chatId + ':' + num + '@s.whatsapp.net'); }
  return [...keys];
}
// ---- 24-ghante BAN list (user ka order 2026-12-24): bot jisey bhi remove
// kare, wo 24 ghante tak wapas nahi aa sakta. Pehle add ho gaya to bot
// turant phir remove karega + wajah batayega. Owner khud add kare to ban khatm.
const ban24 = []; // [{ chatId, num, jid, at, reason }]
let ban24Loaded = false;
async function loadBan24() {
  if (ban24Loaded) return; ban24Loaded = true;
  try {
    if (KV.kv) {
      const arr = await KV.kv.get('ban24');
      if (Array.isArray(arr)) for (const e of arr) if (e && e.chatId && e.num && e.at && Date.now() - e.at < 24 * 3600 * 1000) ban24.push(e);
      // Purani sticker-penalty list bhi isi me mila do
      await loadStickerReadd();
      for (const e of stickerReadd) if (Date.now() - e.at < 24 * 3600 * 1000 && !ban24.some((x) => x.chatId === e.chatId && x.num === e.num)) ban24.push({ chatId: e.chatId, num: e.num, jid: e.jid, at: e.at, reason: e.reason || 'Banned sticker baar-baar bhejna' });
      if (ban24.length) console.log(`🚫 24h-ban list loaded: ${ban24.length}`);
    }
  } catch { /* na mile to khaali */ }
}
async function saveBan24() { try { if (KV.kv) await KV.kv.set('ban24', ban24.filter((e) => Date.now() - e.at < 24 * 3600 * 1000)); } catch {} }
store.ban24 = ban24; store.saveBan24 = saveBan24; store.loadBan24 = loadBan24; // .unban/.resetwarn ke liye
async function addBan24(chatId, sender, reason) {
  await loadBan24();
  const num = senderNum(sender);
  const i = ban24.findIndex((x) => x.chatId === chatId && x.num === num);
  if (i >= 0) ban24.splice(i, 1);
  ban24.push({ chatId, num, jid: sender, at: Date.now(), reason });
  await saveBan24();
  console.log(`🚫 24h BAN: ${num} (${reason})`);
}
// Member ko SACH me remove karo: saari pehchan-roop try karo aur server ka
// status 200 mile tabhi removed maano. Pehle ek hi roop try hota tha aur
// promise resolve hote hi removed maan lete the — message jaata tha, banda
// group me reh jata tha (user ki shikayat 2026-12-24).
const removeAttemptAt = new Map(); // ek hi member par 60s me dobara removal-message nahi
async function removeMember(sock, chatId, forms) {
  let list = [...new Set((forms || []).filter(Boolean))];
  // Group ki taaza list se member ki EXACT server-pehchan (id/lid/phoneNumber)
  // nikaalo — message se aayi pehchan kabhi-kabhi server wali se match nahi
  // karti, tab remove fail hota tha aur bot jhooth bolta tha "main admin nahi
  // hoon" jabki wo admin tha (user ki screenshot shikayat 2026-12-24)
  try {
    const md = await sock.groupMetadata(chatId);
    const nums = new Set(list.map((j) => senderNum(j)));
    const meNum = (sock.user?.id || '').split('@')[0].split(':')[0];
    const meLid = (sock.user?.lid || '').split('@')[0].split(':')[0];
    const me = (md.participants || []).find((p) => [p.id, p.lid, p.phoneNumber].some((j) => j && (senderNum(j) === meNum || senderNum(j) === meLid)));
    console.log(`⛔ remove check: bot admin=${me ? (me.admin || 'nahi') : 'member-list me nahi mila'}`);
    const target = (md.participants || []).find((p) => [p.id, p.lid, p.phoneNumber].some((j) => j && (list.includes(j) || nums.has(senderNum(j)))));
    if (target) list = [...new Set([target.id, target.lid, target.phoneNumber, ...list].filter(Boolean))];
    else console.log('⛔ remove check: member group list me nahi mila (shayad pehle hi nikal gaya)');
  } catch (e) { console.log('⛔ remove metadata fail:', e.message); }
  for (const jid of list) {
    try {
      const res = await sock.groupParticipantsUpdate(chatId, [jid], 'remove');
      const status = String((res && res[0] && res[0].status) || '');
      if (status === '200') return true;
      console.log(`⛔ remove try ${jid}: status ${status || '?'}`);
    } catch (e) { console.log('⛔ remove try fail:', jid, e.message); }
  }
  return false;
}
function senderForms(msg, sender, idKey) {
  const f = [sender, idKey];
  if (msg && msg.key) { f.push(msg.key.participant, msg.key.participantAlt); }
  const num = senderNum(sender);
  if (num) f.push(num + '@s.whatsapp.net');
  return f;
}

// Hafte ki pehchan (Monday se shuru) — Hafta Champion ke liye
function weekKeyStr() {
  const d = istNow();
  const day = (d.getUTCDay() + 6) % 7; // Monday=0
  const mon = new Date(d.getTime() - day * 86400000);
  return mon.getUTCFullYear() + '-' + String(mon.getUTCMonth() + 1).padStart(2, '0') + '-' + String(mon.getUTCDate()).padStart(2, '0');
}

// ---------------- per-message handler ----------------
// Gaali pakde jaane par karwai — local list aur AI layer dono ke liye EK hi
// rasta: delete + warning ginati (24h window); 3rd gaali = group se REMOVE.
// Delete fail ho (bot admin nahi / message pehle hi delete) to warning nahi badhti.
async function applyAbuseHit(sock, msg, chatId, sender, idKey) {
  const deleted = await H.deleteMessageForEveryone(sock, msg);
  if (deleted) {
    const key = chatId + ':' + idKey;
    const now = Date.now();
    const rec = warnRec(store.abuseWarns, key, 'count', warnAltKeys(chatId, msg, sender, idKey));
    rec.count++;
    saveWarnCounters();
    console.log(`🚫 abuse deleted: ${senderNum(sender)} in group (warning ${rec.count})`);
    // ---- RULE (user, 2026-11-27 FINAL): 3rd gaali = seedha REMOVE ----
    // Koi spam/seedhi nahi (purana .abusepunish system hata diya gaya).
    // Gaali 1-2 = delete + warning; 3rd gaali par group me wajah bata kar
    // REMOVE. Ginati 24h window ki hai. Admins/owner exempt (upar check
    // ho chuka). Remove ke liye bot ka group admin hona zaroori hai —
    // na ho to admins ko khabar jati hai.
    if (rec.count >= 2) { // VERY STRICT (2026-12-24): 1 warning, 2nd gaali = REMOVE + 24h ban
      await sock.sendMessage(chatId, {
        text: `⛔ @${senderNum(sender)} aakhri warning ke baad bhi tumne gaali di hai — group ke rules ke hisaab se tumhe group se *REMOVE* kiya ja raha hai.\n🚫 Tum *24 ghante* ke liye BAN ho — is beech koi add karega to bot turant phir remove kar dega.`,
        mentions: [sender],
      }).catch(() => {});
      const removed = await removeMember(sock, chatId, senderForms(msg, sender, idKey));
      if (removed) {
        store.abuseWarns.delete(key);
        await addBan24(chatId, sender, 'Gaali-galoj (aakhri warning ke baad bhi)');
        console.log(`⛔ abuse REMOVE + 24h BAN: ${senderNum(sender)}`);
      } else {
        // Bot group admin nahi hai — remove nahi ho paya; admins ko khabar
        await addBan24(chatId, sender, 'Gaali-galoj (aakhri warning ke baad bhi)');
        const fk2 = chatId + ':' + senderNum(sender);
        if (Date.now() - (removeAttemptAt.get(fk2) || 0) > 60000) {
          removeAttemptAt.set(fk2, Date.now());
          await sock.sendMessage(chatId, {
            text: `⚠️ @${senderNum(sender)} ko remove karna tha, lekin is baar remove nahi ho paya. Ye number *24 ghante* ke liye BAN list me daal diya gaya hai — koi admin inhe group se hata de, wapas add hua to bot turant phir remove kar dega.`,
            mentions: [sender],
          }).catch(() => {});
        }
        console.log(`⛔ abuse remove FAIL (bot admin nahi): ${senderNum(sender)}`);
      }
    } else {
      await sock.sendMessage(chatId, {
        text: `🚫 @${senderNum(sender)} gaali-galoj allowed nahi hai! Message delete kar diya gaya.\n⚠️ Ye *AAKHRI warning* hai (Warning ${rec.count}/1 — aaj raat 12 baje tak rahegi) — ek aur gaali par seedha group se *REMOVE* + *24 ghante BAN* ho jaoge.`,
        mentions: [sender],
      }).catch(() => {});
    }
  }
  return deleted;
}

// ---------------- anti-abuse AI layer: suspicion filter ----------------
// Har message Gemini ke paas nahi jata (quota + speed bachane ke liye).
// Pehle ye halka filter dekhta hai ki message me koi aisi cheez hai jo gaali
// HO SAKTI hai — list se bahar ke sexual slang, ya community ko nishaana +
// taana. Nishaan mile tabhi AI final faisla lega (AI.classifyAbuse).
const AI_SUSPECT_STRONG = ['condom', 'mutth', 'lole', 'chus', 'porn', 'boob', 'nipple', 'havas', 'tharak', 'tharki', 'nanga', 'nangi', 'hijda', 'chhakka', 'suck', 'blowjob', 'handjob', 'jerkoff', 'कंडोम', 'मुट्ठ', 'नंगा', 'नंगी', 'हवस', 'ठरक'];
const AI_SUSPECT_TARGET = ['bihari', 'बिहारी', 'bihar', 'bhaiya'];
const AI_SUSPECT_INSULT = ['fate', 'fata', 'nateeja', 'nateeze', 'nateeje', 'galti', 'gande', 'ganda', 'ghatiya', 'ghatia', 'neech', 'faltu', 'bekar', 'bekaar', 'wahiyat', 'aukaat', 'chor'];
function aiSuspect(text) {
  try {
    const norm = normalizeAbuseText(text);
    const collapsed = collapseAbuse(norm);
    for (const w of AI_SUSPECT_STRONG) {
      const nw = normalizeAbuseText(w);
      if (nw && (norm.includes(nw) || collapsed.includes(collapseAbuse(nw)))) return true;
    }
    const low = ' ' + String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ';
    const hasTarget = AI_SUSPECT_TARGET.some((w) => low.includes(w));
    if (!hasTarget) return false;
    return AI_SUSPECT_INSULT.some((w) => low.includes(w));
  } catch { return false; }
}

// ---------------- Bihar-guard: suspicion filter + karwai ----------------
// Message me Bihar ka zikr ho tabhi Gemini se poochho (classifyBiharHate) —
// AI hi faisla lega ki zikr galat/mazak ke lehje me hai ya normal baat hai.
function biharSuspect(text) {
  try {
    const low = ' ' + String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ';
    return low.includes(' bihar') || String(text).includes('बिहार');
  } catch { return false; }
}

// Bihar-guard karwai (user ka niyam, 2026-11-27): Gemini Bihar ke baare me
// galat/mazak/hate pakde to delete + warning (24h window). Warning 1-3;
// 3 warning ke BAAD wala (4th) message = group se REMOVE — aur isme sticker
// wala 24h auto re-add NAHI hai (permanent removal; wapas lena ho to admin
// ya owner khud add karega).
async function applyBiharHit(sock, msg, chatId, sender, idKey) {
  const deleted = await H.deleteMessageForEveryone(sock, msg);
  if (deleted) {
    const key = chatId + ':' + idKey;
    const now = Date.now();
    const rec = warnRec(store.biharWarns, key, 'count', warnAltKeys(chatId, msg, sender, idKey));
    rec.count++;
    saveWarnCounters();
    console.log(`🚫 bihar-guard deleted: ${senderNum(sender)} in group (warning ${rec.count})`);
    if (rec.count >= 2) {
      await sock.sendMessage(chatId, {
        text: `⛔ @${senderNum(sender)} tumne *aakhri warning ke baad bhi* Bihar ke baare me galat bolna band nahi kiya — group ke rules ke hisaab se tumhe group se *REMOVE* kiya ja raha hai.\n🚫 Tum *24 ghante* ke liye BAN ho — is beech koi add karega to bot turant phir remove kar dega.`,
        mentions: [sender],
      }).catch(() => {});
      const removed = await removeMember(sock, chatId, senderForms(msg, sender, idKey));
      if (removed) {
        store.biharWarns.delete(key);
        await addBan24(chatId, sender, 'Bihar ke baare me galat/mazak wali baat');
        console.log(`⛔ bihar-guard REMOVE + 24h BAN: ${senderNum(sender)}`);
      } else {
        await addBan24(chatId, sender, 'Bihar ke baare me galat/mazak wali baat');
        const fk2 = chatId + ':' + senderNum(sender);
        if (Date.now() - (removeAttemptAt.get(fk2) || 0) > 60000) {
          removeAttemptAt.set(fk2, Date.now());
          await sock.sendMessage(chatId, {
            text: `⚠️ @${senderNum(sender)} ko remove karna tha, lekin is baar remove nahi ho paya. Ye number *24 ghante* ke liye BAN list me daal diya gaya hai — koi admin inhe group se hata de, wapas add hua to bot turant phir remove kar dega.`,
            mentions: [sender],
          }).catch(() => {});
        }
        console.log(`⛔ bihar-guard remove FAIL (bot admin nahi): ${senderNum(sender)}`);
      }
    } else {
      await sock.sendMessage(chatId, {
        text: `⚠️ @${senderNum(sender)} Bihar aur Bihariyon ke baare me galat/mazak wali baat is group me allowed nahi hai! Message delete kar diya gaya.\n⚠️ Ye *AAKHRI warning* hai — ek aur baar aisi baat ki to seedha group se *REMOVE* kar diye jaoge.`,
        mentions: [sender],
      }).then((sent) => { if (sent?.key) sock.sendMessage(chatId, { pin: { type: 1, key: sent.key } }).catch(() => {}); }).catch(() => {});
    }
  }
  return deleted;
}

// ---------------- Admin-guard: suspicion filter + karwai ----------------
// (user ka order, 2026-11-27 — Rakesh ne admins ko 'Gulam'/'Chamche' kaha tha)
// Har message Gemini ke paas nahi jata. Pehle ye halka filter dekhta hai ki
// message admin/owner ko nishaana bana SAKTA hai: admin/owner/malik ka zikr,
// ya taane wale shabd (gulam/chamche type). Reply/mention kisi admin ko ho to
// bhi jaanch hogi (adminTargeted). Final faisla hamesha Gemini ka
// (classifyAdminInsult) — neutral/positive zikr par koi action nahi.
// AUTO-ON: jis group me bot ON hai (.boton state) wahan ye guard default ON
// hai — manually on nahi karna padta. Band karne ke liye: .adminguard off
const ADMIN_SUSPECT_WORDS = ['admin', 'admim', 'edmin', 'एडमिन', 'ऐडमिन', 'malik', 'मालिक', 'owner', 'ओनर', 'gulam', 'ghulam', 'गुलाम', 'ग़ुलाम', 'chamcha', 'chamche', 'chamcha', 'चमचा', 'चमचे', 'naukar', 'नौकर', 'group admin'];
function adminSuspect(text) {
  try {
    const low = String(text).toLowerCase();
    return ADMIN_SUSPECT_WORDS.some((w) => low.includes(w));
  } catch { return false; }
}

// Message kisi admin ko reply/mention kar raha hai kya? (metadata cache se —
// aam taur par network call nahi lagti.) Haan ho to text me 'admin' shabd
// na hone par bhi AI jaanch banti hai.
async function adminTargeted(sock, msg, chatId) {
  try {
    const quoted = H.getQuotedSender(msg);
    if (quoted && (await H.isGroupAdmin(sock, chatId, quoted))) return true;
    for (const jid of H.getMentioned(msg)) {
      if (await H.isGroupAdmin(sock, chatId, jid)) return true;
    }
  } catch { /* ignore */ }
  return false;
}

// Admin-guard karwai (user ka FINAL niyam, 2026-11-27): Gemini admin ke
// baare me bura/mazak/taana pakde to delete + warning (24h window).
// Warning 1-2 (2nd = aakhri warning); 3rd galti par group me wajah bata kar
// REMOVE — isme koi auto re-add nahi hai (wapas lena ho to admin/owner khud
// add karega). Admins/owner khud exempt hain (upar check ho chuka).
async function applyAdminHit(sock, msg, chatId, sender, idKey) {
  const deleted = await H.deleteMessageForEveryone(sock, msg);
  if (deleted) {
    const key = chatId + ':' + idKey;
    const now = Date.now();
    const rec = warnRec(store.adminWarns, key, 'count', warnAltKeys(chatId, msg, sender, idKey));
    rec.count++;
    saveWarnCounters();
    console.log(`🚫 admin-guard deleted: ${senderNum(sender)} in group (warning ${rec.count})`);
    if (rec.count >= 2) {
      await sock.sendMessage(chatId, {
        text: `⛔ @${senderNum(sender)} tumne *aakhri warning ke baad bhi* admin ke baare me bura bolna band nahi kiya. Group ke rules ke hisaab se tumhe group se *REMOVE* kiya ja raha hai.\n🚫 Tum *24 ghante* ke liye BAN ho — is beech koi add karega to bot turant phir remove kar dega.`,
        mentions: [sender],
      }).catch(() => {});
      const removed = await removeMember(sock, chatId, senderForms(msg, sender, idKey));
      if (removed) {
        store.adminWarns.delete(key);
        await addBan24(chatId, sender, 'Admin ke baare me bura/mazak wali baat');
        console.log(`⛔ admin-guard REMOVE + 24h BAN: ${senderNum(sender)}`);
      } else {
        await addBan24(chatId, sender, 'Admin ke baare me bura/mazak wali baat');
        const fk2 = chatId + ':' + senderNum(sender);
        if (Date.now() - (removeAttemptAt.get(fk2) || 0) > 60000) {
          removeAttemptAt.set(fk2, Date.now());
          await sock.sendMessage(chatId, {
            text: `⚠️ @${senderNum(sender)} ko remove karna tha, lekin is baar remove nahi ho paya. Ye number *24 ghante* ke liye BAN list me daal diya gaya hai — koi admin inhe group se hata de, wapas add hua to bot turant phir remove kar dega.`,
            mentions: [sender],
          }).catch(() => {});
        }
        console.log(`⛔ admin-guard remove FAIL (bot admin nahi): ${senderNum(sender)}`);
      }
    } else {
      await sock.sendMessage(chatId, {
        text: `⚠️ @${senderNum(sender)} group ke *admin ke baare me bura ya mazak/taana* wali baat is group me allowed nahi hai! Message delete kar diya gaya.\n⚠️ Ye *AAKHRI warning* hai — ek aur baar admin ke baare me aisi baat ki to seedha group se *REMOVE* kar diye jaoge.`,
        mentions: [sender],
      }).then((sent) => { if (sent?.key) sock.sendMessage(chatId, { pin: { type: 1, key: sent.key } }).catch(() => {}); }).catch(() => {});
    }
  }
  return deleted;
}

// AI gaali-jaanch background me — ek saath zyada se zyada 3 (bheed ho to
// chhod do; list wali gaali waise bhi turant pakdi jaati hai). AI haan kahe
// to admin/owner exemption phir check karke wahi karwai (applyAbuseHit).
let aiAbuseJobs = 0;
const MAX_AI_ABUSE_JOBS = 3;
async function queueAiAbuseCheck(sock, msg, chatId, sender, idKey, text, flags) {
  if (aiAbuseJobs >= MAX_AI_ABUSE_JOBS) return;
  aiAbuseJobs++;
  try {
    // Bihar-guard pehle (user ki priority): AI haan kahe to usi ki karwai —
    // ek message par ek hi action, phir gaali-check nahi hoga.
    if (flags && flags.bihar) {
      const bv = await AI.classifyBiharHate(text);
      if (bv === true) {
        const bAdmin = await H.isGroupAdmin(sock, chatId, sender);
        if (bAdmin || isOwnerMsg(sock, msg, sender)) return;
        const bDone = await applyBiharHit(sock, msg, chatId, sender, idKey);
        if (bDone) console.log(`AI bihar-guard hit: ${senderNum(sender)} in group - "${String(text).slice(0, 60)}"`);
        return;
      }
    }
    // Admin-guard: message admin ko nishaana bana raha ho (text me nishaan,
    // ya kisi admin ko reply/mention) tabhi Gemini se poochho. AI haan kahe
    // to usi ki karwai — ek message par ek hi action, phir aage nahi.
    if (flags && flags.admin) {
      const targeted = flags.adminText || (await adminTargeted(sock, msg, chatId));
      if (targeted) {
        const av = await AI.classifyAdminInsult(text);
        if (av === true) {
          const aAdmin = await H.isGroupAdmin(sock, chatId, sender);
          if (aAdmin || isOwnerMsg(sock, msg, sender)) return;
          const aDone = await applyAdminHit(sock, msg, chatId, sender, idKey);
          if (aDone) console.log(`AI admin-guard hit: ${senderNum(sender)} in group - "${String(text).slice(0, 60)}"`);
          return;
        }
      }
    }
    if (flags && !flags.abuse) return;
    const verdict = await AI.classifyAbuse(text);
    if (verdict !== true) return;
    const admin = await H.isGroupAdmin(sock, chatId, sender);
    if (admin || isOwnerMsg(sock, msg, sender)) return;
    const done = await applyAbuseHit(sock, msg, chatId, sender, idKey);
    if (done) console.log(`AI abuse hit: ${senderNum(sender)} in group - "${String(text).slice(0, 60)}"`);
  } catch (e) {
    console.log('AI abuse check fail:', e.message);
  } finally {
    aiAbuseJobs--;
  }
}

// Owner apne PHONE se GF ko message karta hai (uske message par reply, ya
// naam lekar bulana) — ye taaza fromMe message aksar 'append' kist me aate
// hain, aur aam pipeline unhe jaan-boojh kar chhod deti hai (2026-11-27 fix:
// bot ke khud bheje messages par points/guards/AI na chale). Lekin GF se
// baat owner ke phone se hi hoti hai — isliye aise group messages SIRF GF
// system ko diye jate hain. Bot ke khud bheje GF-message gfBotMsgs se andar
// hi ruk jate hain; baaki pipeline pehle ki tarah in par nahi chalti.
async function gfLightTouch(sock, msg) {
  try {
    if (!msg.message) return;
    const mid = msg.key && msg.key.id;
    if (!mid || seenMsgIds.has(mid)) return;
    seenMsgIds.add(mid);
    if (seenMsgIds.size > 2000) seenMsgIds.delete(seenMsgIds.values().next().value);
    const chatId = msg.key.remoteJid;
    if (!chatId || !chatId.endsWith('@g.us')) return; // sirf group
    if (store.botOffChats.has(chatId)) return;
    const sender = msg.key.participant ? normJid(msg.key.participant) : normJid(chatId);
    let idKey = sender;
    const pk0 = H.pointsKeyFor(msg, sender, store.lidToPhone);
    if (pk0 && pk0.key) idKey = pk0.key + '@s.whatsapp.net';
    const text = getText(msg).trim();
    if (!text || text.startsWith(config.prefix)) return; // command handleOne me jata hai
    await GF.handleMessage({ sock, msg, chatId, sender, idKey, text, isGroup: true });
  } catch (e) { console.log('gfLightTouch err:', e.message); }
}

async function handleOne(sock, msg) {
  try {
    if (!msg.message) return;
    // NOTE: fromMe messages BHI process hote hain — bot owner ke APNE number par chalta hai
    // (self-bot mode), to owner apne phone se hi commands bhejta hai. Loop se bachne ke liye:
    // (a) sirf prefix "." wale messages dispatch hote hain, (b) har message ID ek baar (seenMsgIds).
    const mid = msg.key.id;
    if (mid) {
      if (seenMsgIds.has(mid)) return;
      seenMsgIds.add(mid);
      if (seenMsgIds.size > 2000) seenMsgIds.delete(seenMsgIds.values().next().value);
    }
    const chatId = msg.key.remoteJid;
    if (!chatId || chatId === 'status@broadcast') return;
    // DEBUG: har message ka fromMe/chat/text log karo
    try { console.log(`📩 msg fromMe=${!!msg.key.fromMe} chat=${chatId} text=${JSON.stringify(getText(msg)).slice(0, 80)}`); } catch {}

    const sender = msg.key.participant ? normJid(msg.key.participant) : normJid(chatId);
    const isGroup = chatId.endsWith('@g.us');
    // Canonical pehchan: resolver se asli number mile to saari ginati/saza usi
    // par chalegi — ek hi bande ki do alag history (LID wali + number wali) nahi banegi.
    let idKey = sender;
    if (isGroup) {
      const pk0 = H.pointsKeyFor(msg, sender, store.lidToPhone);
      if (pk0.key) idKey = pk0.key + '@s.whatsapp.net';
    }

    store.seenUsers.add(sender);
    store.seenChats.add(chatId);
    store.msgCount++;

    if (store.banned.has(sender)) return;

    const text = getText(msg).trim();

    // ---- BOT OFF gate: jis group me .botoff chala hai, wahan bot bilkul
    // chup rahega (na command, na delete, na points) — sirf .boton/.botoff
    // (admin/owner wale command) is bandi ko khol sakte hain ----
    if (isGroup && store.botOffChats.has(chatId)) {
      const c = text.startsWith(config.prefix) ? (text.slice(config.prefix.length).trim().split(/\s+/)[0] || '').toLowerCase() : '';
      if (c !== 'boton' && c !== 'botoff' && c !== 'botchalu' && c !== 'botband') return;
    }

    // ---- Auto blue-heart: bot ON wale har group me har asli member message
    // par 💙 reaction (user ka order, 2026-12-04). Ye hook jaan-boojh kar
    // SABSE UPAR hai (BOT OFF gate ke turant baad, points/guards se pehle):
    // pehle ye dispatch se just pehle tha, to points ka DB load aur guard
    // checks ki deri se heart late lagta tha, aur kuch raaston par (jaise
    // sticker-filter ka early return) heart lag hi nahi pata tha. Ab koi
    // check use rok ya slow nahi kar sakta — message aate hi heart jayega.
    // Bot OFF group me nahi; bot/owner ke apne (fromMe) message par nahi;
    // reaction/protocol/system type ke nakli "message" par nahi. Await
    // NAHI — reaction background me jayega taaki pipeline slow na ho.
    // KHAS: user ka order (2026-12-08) — ab se heart ki jagah ROSE 🌹
    // lagega, hamesha ke liye (neela heart wala system khatam; beech me
    // 2026-12-06 ko ek din BLACK aur 2026-12-07 ko ek din RED laga tha).
    // Hook pipeline me SABSE UPAR hi rehta hai taaki reaction INSTANT
    // (1 second se kam) me lage — koi check ise slow nahi karta. ----
    if (isGroup && !msg.key.fromMe && !store.botOffChats.has(chatId) && H.isContentMessage(msg, text)) {
      H.react(sock, chatId, msg, '🌹').catch(() => {});
    }

    // ---- view-once CAPTURE: asal message aate hi pakad lo (upar wala
    // captureViewOnce media buffer/text rakh leta hai) ----
    if (isViewOnce(msg)) captureViewOnce(sock, msg);

    // ---- hook: view-once saver (DM me bot ko bheja gaya view-once wapas
    // bhejo — photo, video, voice, text chaaron) ----
    if (isViewOnce(msg) && !isGroup && !text.startsWith(config.prefix)) {
      try {
        const inner = H.unwrap(msg) || {};
        const ct = H.mediaType(inner);
        if (ct === 'image' || ct === 'video' || ct === 'audio') {
          let buf = await H.downloadRaw(sock, msg);
          if (!buf) buf = await H.downloadRaw(sock, { key: msg.key, message: inner });
          if (buf) {
            if (ct === 'image') await H.sendImage(sock, chatId, buf, '👁️ View-once save ho gaya!', msg);
            else if (ct === 'video') await H.sendVideo(sock, chatId, buf, '👁️ View-once save ho gaya!', msg);
            else await sock.sendMessage(chatId, { audio: buf, mimetype: inner.audioMessage?.mimetype || 'audio/ogg; codecs=opus', ptt: true }, { quoted: msg });
          }
        } else {
          const t = inner.conversation || inner.extendedTextMessage?.text || '';
          if (t) await H.sendText(sock, chatId, `👁️ View-once text save ho gaya!\n\n${t}`, msg);
        }
      } catch { /* ignore */ }
      return;
    }

    // ================= GROUP GUARD 2.0 + POINTS =================
    if (isGroup && !msg.key.fromMe) {
      const gKey = chatId + ':' + idKey;

      // ---- flood control STRICT (2026-12-18, fix 2026-12-20): ye block
      // points se PEHLE chalta hai — pehle points ka DB load har message ko
      // der se yahan lata tha, tez flood ki ginati bikhhar jati thi aur
      // strike lagta hi nahi tha. Ab ginati message aate hi turant hoti hai.
      // 10 second me 5+ message,
      // ya 4+ sticker = strike (default ON) ----
      const innerG = H.unwrap(msg);
      const isStickerMsg = !!innerG?.stickerMessage;
      const floodable = text.length > 0 || isStickerMsg || !!(innerG && (innerG.imageMessage || innerG.videoMessage || innerG.audioMessage || innerG.documentMessage || innerG.contactMessage || innerG.locationMessage || innerG.pollCreationMessage));
      if (floodable && !store.floodOff.has(chatId)) {
        const nowF = Date.now();
        // VERY STRICT flood (2026-12-24): pehchan LID/number dono roop me
        // gini jayegi (pehle pehchan badalte hi ginati bikhhar jati thi aur
        // tez spam pakda hi nahi jata tha). 10s me 4+ message ya 3+ sticker,
        // ya ek hi text 3 baar 60s me = strike. Strike 1 = aakhri warning,
        // strike 2 = REMOVE + 24 ghante BAN.
        const fKeys = [...new Set([gKey, chatId + ':' + sender])];
        let arr = [];
        for (const k of fKeys) {
          const a = (floodHits.get(k) || []).filter((e) => nowF - e.t < 60000);
          if (a.length > arr.length) arr = a;
        }
        const normTxt = text ? normalizeAbuseText(text) : '';
        arr.push({ t: nowF, st: isStickerMsg, x: normTxt });
        for (const k of fKeys) floodHits.set(k, arr);
        const in10 = arr.filter((e) => nowF - e.t < 10000);
        const stickerCount = in10.filter((e) => e.st).length;
        const repeatCount = normTxt ? arr.filter((e) => e.x && e.x === normTxt).length : 0;
        if (in10.length >= 4 || stickerCount >= 3 || repeatCount >= 3) {
          for (const k of fKeys) floodHits.delete(k);
          const admin = await H.isGroupAdmin(sock, chatId, sender);
          if (!admin && !isOwnerMsg(sock, msg, sender)) {
            H.deleteMessageForEveryone(sock, msg).catch(() => {});
            const st = warnRec(floodStrikes, gKey, 'n', warnAltKeys(chatId, msg, sender, idKey));
            st.n += 1;
            saveWarnCounters();
            if (st.n >= 2) {
              await sock.sendMessage(chatId, {
                text: `⛔ @${senderNum(sender)} aakhri warning ke baad bhi tumne spam/flood kiya hai — group ke rules ke hisaab se tumhe group se *REMOVE* kiya ja raha hai.\n🚫 Tum *24 ghante* ke liye BAN ho — is beech koi add karega to bot turant phir remove kar dega.`,
                mentions: [sender],
              }).catch(() => {});
              const removed = await removeMember(sock, chatId, senderForms(msg, sender, idKey));
              if (removed) {
                await addBan24(chatId, sender, 'Spam/flood (aakhri warning ke baad bhi)');
                console.log(`⛔ flood REMOVE + 24h BAN: ${senderNum(sender)}`);
              } else {
                await addBan24(chatId, sender, 'Spam/flood (aakhri warning ke baad bhi)');
                const fk = chatId + ':' + senderNum(sender);
                if (Date.now() - (removeAttemptAt.get(fk) || 0) > 60000) {
                  removeAttemptAt.set(fk, Date.now());
                  await sock.sendMessage(chatId, {
                    text: `⚠️ @${senderNum(sender)} ko spam par remove karna tha, lekin is baar remove nahi ho paya. Ye number *24 ghante* ke liye BAN list me daal diya gaya hai — koi admin inhe group se hata de, wapas add hua to bot turant phir remove kar dega.`,
                    mentions: [sender],
                  }).catch(() => {});
                }
                console.log(`⛔ flood remove FAIL: ${senderNum(sender)} (24h ban list me daal diya)`);
              }
            } else {
              await sock.sendMessage(chatId, {
                text: `⚠️ @${senderNum(sender)} itne tez-tez message mat bhejo (spam/flood)!\n⚠️ Ye *AAKHRI warning* hai (Warning ${st.n}/1 — aaj raat 12 baje tak rahegi) — ek aur baar spam kiya to seedha group se *REMOVE* + *24 ghante BAN* ho jaoge.`,
                mentions: [sender],
              }).catch(() => {});
            }
            return;
          }
        }
      }

      // ---- points: har group message par +1 (5s me ek se zyada nahi — farming rok) ----
      // Key hamesha ASLI phone number hogi — LID ki nakli ID kabhi nahi (usi se .top
      // me galat country code dikhta tha). participantAlt mile to LID->number mapping
      // seekho aur purani LID-key wali points entry asli number me mila do.
      try {
        const pk = H.pointsKeyFor(msg, sender, store.lidToPhone);
        if (pk.key) {
          const pMap = await KV.loadPoints(chatId);
          if (pk.phone && pk.lidDigits && pk.lidDigits !== pk.key) {
            if (store.lidToPhone.get(pk.lidDigits) !== pk.phone) {
              store.lidToPhone.set(pk.lidDigits, pk.phone);
              store.lidMapDirty = true;
            }
            const oldRec = pMap.get(pk.lidDigits);
            if (oldRec) {
              const into = pMap.get(pk.key) || { p: 0, name: '', day: '', dayP: 0, last: 0 };
              into.p = (into.p || 0) + (oldRec.p || 0);
              if (oldRec.day === istDateStr()) { into.day = oldRec.day; into.dayP = (into.dayP || 0) + (oldRec.dayP || 0); into.peak = Math.max(into.peak || 0, oldRec.peak || 0); }
              // Hafte ke points bhi merge karo — pehle weekP gayab ho jata tha,
              // Hafta Champion ki ginati galat ho sakti thi (2026-12-20 fix)
              if (oldRec.week && oldRec.week === weekKeyStr()) { into.week = oldRec.week; into.weekP = (into.weekP || 0) + (oldRec.weekP || 0); }
              if (oldRec.prevWeek && oldRec.prevWeek === into.prevWeek) { into.prevWeekP = (into.prevWeekP || 0) + (oldRec.prevWeekP || 0); }
              else if (oldRec.prevWeek && !into.prevWeek) { into.prevWeek = oldRec.prevWeek; into.prevWeekP = oldRec.prevWeekP || 0; }
              into.last = Math.max(into.last || 0, oldRec.last || 0);
              if (!into.name && oldRec.name) into.name = oldRec.name;
              pMap.set(pk.key, into);
              pMap.delete(pk.lidDigits);
              store.pointsDirty.add(chatId);
              console.log(`🏆 points merge: LID wali entry asli number ${pk.key} me milayi gayi`);
            }
          }
          const nowP = Date.now();
          let rec = pMap.get(pk.key);
          if (!rec) { rec = { p: 0, name: '', day: '', dayP: 0, last: 0 }; pMap.set(pk.key, rec); }
          if (msg.pushName) rec.name = msg.pushName;
          const todayStr = istDateStr();
          if (rec.day !== todayStr) { rec.day = todayStr; rec.dayP = 0; rec.peak = 0; rec.decSteps = 0; }
          // Points HARD MODE (user ka order 2026-12-14: "algorithm hack kar
          // do, log bahut-bahut points leke baith ja rahe hain"): gap ab
          // score ke saath badhta hai — pehle 10 points par 90 second,
          // 10-19 par 3 minute, 20-29 par 5 minute, 30 ke baad 10 minute.
          // Din bhar me zyada se zyada 40 points hi kama sakte hain (cap).
          // 40 tak pahunchne me hi ~3 ghante se zyada ki lagataar sahi-
          // samay wali chatting lagegi. Koi notice/message nahi jata.
          // peak = aaj ka sabse zyada score (decay ke floor ke liye).
          const earnGap = rec.dayP >= 30 ? 600000
            : rec.dayP >= 20 ? 300000
            : rec.dayP >= 10 ? 180000
            : 90000;
          if (rec.dayP < 40 && nowP - (rec.last || 0) >= earnGap) {
            rec.last = nowP;
            rec.p += 1;
            rec.dayP += 1;
            const wkNow = weekKeyStr();
            if (rec.week !== wkNow) {
              // Pichhle hafte ke points archive karo, seedha mitao mat — warna
              // Monday ko member ka pehla point hi Sunday ke champion-race
              // points uda deta tha aur miss hua elaan phir ho hi nahi sakta
              // tha (2026-12-21 fix, .champion Monday ko yahi archive padhta hai)
              if (rec.week) { rec.prevWeek = rec.week; rec.prevWeekP = rec.weekP || 0; }
              rec.week = wkNow; rec.weekP = 0;
            }
            rec.weekP = (rec.weekP || 0) + 1;
            if (rec.dayP > (rec.peak || 0)) rec.peak = rec.dayP;
            rec.decSteps = 0;
            store.pointsDirty.add(chatId);
          }
        }
      } catch { /* points fail ho to message nahi rukna chahiye */ }

      // ---- lastSeen (.inactive ke liye): kaun kab aakhri baar bola ----
      try {
        if (!store.lastSeen.has(chatId)) store.lastSeen.set(chatId, new Map());
        store.lastSeen.get(chatId).set(idKey, { name: msg.pushName || '', at: Date.now() });
        store.lastSeenDirty = true;
      } catch {}

      // ---- anti-forward: 'baar-baar forward' wala message delete (sirf ON wale groups) ----
      if (store.antiforwardOn.has(chatId)) {
        const cInfo = innerG && Object.values(innerG).map((v) => v && v.contextInfo).find(Boolean);
        if (cInfo && cInfo.isForwarded && (cInfo.forwardingScore || 0) >= 5) {
          const admin = await H.isGroupAdmin(sock, chatId, sender);
          if (!admin && !isOwnerMsg(sock, msg, sender)) {
            const ok = await H.deleteMessageForEveryone(sock, msg);
            if (ok) {
              console.log(`↪️ anti-forward delete: ${senderNum(sender)} in group`);
              const nk = 'af:' + chatId;
              const nowN = Date.now();
              if (nowN - (afNoteAt.get(nk) || 0) > 60000) {
                afNoteAt.set(nk, nowN);
                await sock.sendMessage(chatId, { text: '🚫 Is group me baar-baar forward hue (Forwarded many times) message allowed nahi hain — delete kar diya gaya.' }).catch(() => {});
              }
              return;
            }
          }
        }
      }
    }

    // ---- hook: autosticker (chat me har image -> sticker) ----
    if (store.autostickerChats.has(chatId)) {
      const inner = H.unwrap(msg);
      if (inner?.imageMessage && !text.startsWith(config.prefix)) {
        try {
          const buf = await H.downloadRaw(sock, msg);
          if (buf) await H.sendSticker(sock, chatId, await toStickerBuffer(buf), msg);
        } catch { /* ignore */ }
      }
    }

    // ---- hook: invite-link guard (2026-12-18, user ka order) ----
    // SIRF dusre WhatsApp group ka invite link (chat.whatsapp.com) band hai —
    // baaki SAARE link allowed hain, naye member ke liye bhi.
    // .antilink on wale group me invite link = seedha REMOVE.
    if (isGroup && store.antilinkChats.has(chatId) && /chat\.whatsapp\.com/i.test(text)) {
      const admin = await H.isGroupAdmin(sock, chatId, sender);
      if (!admin && !isOwnerMsg(sock, msg, sender)) {
        const ok = await H.deleteMessageForEveryone(sock, msg);
        if (ok) {
          await sock.sendMessage(chatId, { text: `⛔ @${senderNum(sender)} dusre group ka invite link bhejna is group me band hai — tumhe group se *REMOVE* kiya ja raha hai.\n🚫 Tum *24 ghante* ke liye BAN ho — is beech koi add karega to bot turant phir remove kar dega.`, mentions: [sender] }).catch(() => {});
          if (await removeMember(sock, chatId, senderForms(msg, sender, idKey))) await addBan24(chatId, sender, 'Dusre group ka invite link bhejna');
          console.log(`⛔ invite-link REMOVE + 24h BAN: ${senderNum(sender)}`);
        }
        return;
      }
    }

    // ---- hook: anti-abuse ADVANCED (gaali -> delete + warning; 3rd gaali = REMOVE) ----
    // Per-group system hai: default ON har group me, .antiabuse off wale group
    // me kuch nahi hota. Har gaali par: message delete + warning count (24h me
    // reset). RULE (user, 2026-11-27 FINAL): gaali 1-2 = warning, 3rd gaali =
    // seedha group se REMOVE. Purana 10-gaali spam-seedhi (.abusepunish) system
    // usi ke order par pura hata diya gaya hai — koi spam nahi, seedha remove.
    // Admins aur owner exempt hain. Delete tabhi hoga jab bot group admin ho (WhatsApp rule).
    // DOT-BYPASS BAND (2026-11-01): pehle '.' se shuru message is jaanch se bilkul
    // bahar tha — members ne '.Lauda' '.bsdk' likh ke wahi chhed pakad liya. Ab
    // sirf ASLI registered command bahar hai; nakli 'command' wali gaali bhi kategi.
    const dotCmd = text.startsWith(config.prefix) ? (text.slice(config.prefix.length).trim().split(/\s+/)[0] || '').toLowerCase() : '';
    if (isGroup && !store.antiabuseOff.has(chatId) && !(dotCmd && registry.has(dotCmd)) && hasAbuse(text)) {
      const admin = await H.isGroupAdmin(sock, chatId, sender);
      if (!admin && !isOwnerMsg(sock, msg, sender)) {
        await applyAbuseHit(sock, msg, chatId, sender, idKey);
        return;
      }
    }

    // ---- hook: anti-abuse AI layer (Gemini) — list se aage ki pehchan ----
    // Local list me na mile, lekin message me gaali ke nishaan hon (aiSuspect),
    // to Gemini se poochho — AI haan kahe tabhi wahi karwai (delete + warning,
    // 3rd = remove) jo list wali gaali par hoti hai. Background me chalta hai
    // (await nahi) taaki chat ki speed na ruke; AI fail/timeout = koi action
    // nahi. Per-group band karne ke liye: .antiabuse ai off
    // Saath me Bihar-guard bhi yahi se chalta hai: message me Bihar ka zikr
    // (biharSuspect) ho to Gemini pehle ye jaanchega ki baat galat/mazak ke
    // lehje me hai ya nahi — haan to delete + warning, 3 warning ke baad
    // REMOVE (koi auto re-add nahi). Band karne ke liye: .biharguard off
    // Aur Admin-guard bhi yahi se: admin/owner ka zikr ya taana (adminSuspect)
    // ho, ya message kisi admin ko reply/mention ho, to Gemini jaanchega ki
    // baat admin ke baare me bura/mazak/taana hai ya nahi — haan to delete +
    // warning, 3rd galti par REMOVE. Ye guard AUTO-ON hai har group me jahan
    // bot ON hai; band karne ke liye: .adminguard off
    const abuseAiOk = !store.antiabuseOff.has(chatId) && !store.aiAbuseOff.has(chatId) && aiSuspect(text);
    const biharAiOk = !store.biharOff.has(chatId) && biharSuspect(text);
    const adminTextOk = adminSuspect(text);
    const adminAiOk = !store.adminGuardOff.has(chatId) && (adminTextOk || H.getMentioned(msg).length > 0 || !!H.getQuotedSender(msg));
    if (isGroup && text && !(dotCmd && registry.has(dotCmd)) && !isOwnerMsg(sock, msg, sender) && AI.enabled() && (abuseAiOk || biharAiOk || adminAiOk)) {
      queueAiAbuseCheck(sock, msg, chatId, sender, idKey, text, { abuse: abuseAiOk, bihar: biharAiOk, admin: adminAiOk, adminText: adminTextOk }); // await NAHI — pipeline tez rahe
    }

    // ---- hook: savage names (Mia Khalifa / Johnny Sins -> delete + savage reply) ----
    // Admin/owner exempt. Delete bot admin hone par hi hoga (WhatsApp rule).
    if (isGroup && !text.startsWith(config.prefix)) {
      const hit = savageHit(text);
      if (hit) {
        const admin = await H.isGroupAdmin(sock, chatId, sender);
        if (!admin && !isOwnerMsg(sock, msg, sender)) {
          await H.deleteMessageForEveryone(sock, msg);
          const lines = hit.tag === 'adult' ? ADULT_REPLIES : SAVAGE_REPLIES[hit.tag];
          const line = lines[Math.floor(Math.random() * lines.length)]
            .replace('@U', '@' + senderNum(sender)).replace('@N', hit.name);
          console.log(`😂 savage reply (${hit.name}): ${senderNum(sender)} in group`);
          await sock.sendMessage(chatId, { text: line, mentions: [sender] }).catch(() => {});
          return;
        }
      }
    }

    // ---- hook: sticker filter (banned sticker -> delete + warning) ----
    // Admin/owner exempt. Delete tabhi hoga jab bot group admin ho (WhatsApp rule).
    // Spam-proof: hash check turant/sync, delete background me parallel (upar dekho).
    if (isGroup && !text.startsWith(config.prefix)) {
      const innerS = H.unwrap(msg);
      if (innerS?.stickerMessage) {
        const banned = store.blockedStickers.get(chatId);
        if (banned && banned.size) {
          const hash = H.stickerHashFromContent(innerS);
          if (hash && banned.has(hash)) {
            enforceStickerBan(sock, msg, chatId, sender, banned, hash, idKey); // await NAHI — pipeline tez rahe
            return;
          }
          if (!hash) {
            // Pehchan content me nahi mili — download karke check background me hoga
            enforceStickerBan(sock, msg, chatId, sender, banned, null, idKey); // await NAHI
            return;
          }
        }
      }
    }

    // ---- .gf Virtual Girlfriend hook: naam-set ke prompt ka reply, kisi
    // GF ke message par reply wali baat-cheet, aur DM ki free chat. Ye hook
    // its Mahtab AI aur kahani se PEHLE chalta hai taaki GF ko bheja gaya
    // message un dono me na fas jaye. GF-handled message par aage ke dono
    // hook skip hote hain (gfHandled). ----
    let gfHandled = false;
    try {
      gfHandled = await GF.handleMessage({ sock, msg, chatId, sender, idKey, text, isGroup });
    } catch (e) { console.log('gf hook err:', e.message); }

    // ---- Mention-reply (user ka order 2026-12-11): group me koi bot ke
    // number ko mention karke kuch kahe/poochhe to bot wahi real-time
    // jawab deta hai — Gemini se, SIRF usi message se related, usi andaaz
    // me, high-level communication ke saath (koi faltu idhar-udhar ki baat
    // nahi). Ye .itsmahtab on/off se alag hai: bulane par hamesha bolega.
    // (.botoff wale group me nahi — wo gate upar hi rok deta hai.) ----
    let mentionHandled = false;
    if (!gfHandled && isGroup && !msg.key.fromMe && text && !text.startsWith(config.prefix) && !hasAbuse(text) && isBotMentioned(sock, msg)) {
      mentionHandled = true;
      sendMentionReply(sock, msg, chatId, text).catch(() => {});
    }

    // ---- its Mahtab AI: ON wale group me har aam message ka AI jawab ----
    // (command wale message dispatch sambhalta hai; gaali wale ko jawab nahi —
    // wo upar delete ho chuka hota hai; apne/fromMe message par jawab nahi,
    // warna bot apne hi jawabon se loop me fas jayega; mention wala message
    // upar wala hook sambhal chuka hai, isliye yahan dobara jawab nahi)
    if (!gfHandled && !mentionHandled && isGroup && store.aiMahtabOn.has(chatId) && !msg.key.fromMe) {
      if (text && !text.startsWith(config.prefix) && !hasAbuse(text)) {
        queueAiReply(sock, msg, chatId, text).catch(() => {});
      } else if (!text && (msg.message?.stickerMessage || msg.message?.imageMessage || msg.message?.videoMessage)) {
        H.react(sock, chatId, msg, '😄').catch(() => {});
      }
    }

    // ---- Kahani game: game chal raha ho to aam (non-command) message hi
    // kahani ki agli line hai. 15 member-lines par kahani khud poori hokar
    // ek saath post ho jati hai; 3 minute khamoshi = game expire. ----
    if (!gfHandled && !mentionHandled && isGroup && !msg.key.fromMe && text && !text.startsWith(config.prefix)) {
      try {
        const kg = store.kahaniGames.get(chatId);
        if (kg) {
          if (Date.now() - kg.lastAt > 15 * 60 * 1000) { // kahani expiry 15 min (2026-12-18)
            store.kahaniGames.delete(chatId); // adhoori kahani expire
          } else if (text.trim().length >= 2) {
            kg.lines.push({ name: msg.pushName || 'Member', text: text.trim().slice(0, 300) });
            kg.lastAt = Date.now();
            await H.react(sock, chatId, msg, '✍️');
            if (kg.lines.length >= 16) { // 1 bot opening + 15 member lines
              store.kahaniGames.delete(chatId);
              await H.sendText(sock, chatId, H.formatKahani(kg));
            }
          }
        }
      } catch {}
    }

    // ---- command dispatch ----
    if (!text.startsWith(config.prefix)) return;
    const parts = text.slice(config.prefix.length).trim().split(/\s+/);
    const cmdName = (parts[0] || '').toLowerCase();
    const cmd = registry.get(cmdName);
    if (!cmd) return;

    const args = parts.slice(1);
    const cmdText = text.slice(config.prefix.length + parts[0].length).trim();

    // gates
    if (cmd.ownerOnly && !isOwnerMsg(sock, msg, sender)) {
      await H.sendText(sock, chatId, 'Naa kare janab ye command sirf *its Mahtab* ke liye bana hua hai', msg);
      return;
    }
    if (cmd.groupOnly && !isGroup) {
      await H.sendText(sock, chatId, '👥 Ye command sirf group me chalegi.', msg);
      return;
    }
    // Admin commands: group admin/owner (superadmin) ke alawa BOT OWNER bhi chala
    // sakta hai — chahe wo us group me admin ho ya na ho (user ka order, 2026-10-31).
    if (cmd.adminOnly && !isOwnerMsg(sock, msg, sender) && !(await H.isGroupAdmin(sock, chatId, sender))) {
      // Kuch commands ka apna inkaar-message hota hai (cmd.adminDenyText) —
      // jaise .top/.points par user ka rakha hua 'Naa kare janab...' wala.
      await H.sendText(sock, chatId, cmd.adminDenyText || '👮 Ye command sirf group admin chala sakte hain.', msg);
      return;
    }

    // cooldown (per user per command)
    const cd = cmd.cooldownMs || config.cooldownMs;
    const cdKey = `${sender}:${cmd.name}`;
    const last = store.cooldowns.get(cdKey) || 0;
    const wait = cd - (Date.now() - last);
    if (wait > 0) {
      await H.sendText(sock, chatId, `⏳ Thoda slow! ${Math.ceil(wait / 1000)}s ruk ke dobara try karo.`, msg);
      return;
    }
    store.cooldowns.set(cdKey, Date.now());

    // auto-react on commands
    if (store.autoreactChats.has(chatId)) await H.react(sock, chatId, msg, '⚡');

    const ctx = {
      sock, msg, args, text: cmdText, sender, chatId, isGroup,
      command: cmd.name, registry: allCommands, store,
      reply: (t) => H.sendText(sock, chatId, t, msg),
    };
    try {
      await cmd.run(ctx);
    } catch (e) {
      console.log(`cmd err [${cmd.name}]:`, e.message);
      await H.sendText(sock, chatId, '⚠️ Kuch gadbad ho gayi, dobara try karo.', msg).catch(() => {});
    }
  } catch (e) {
    console.log('handle err:', e.message);
  }
}

// ---------------- socket ----------------
async function startSock() {
  const gen = ++sockGen; // ye socket sabse naya hai; purane socket ke event ignore honge
  // Session storage: pehle online DB (deploy-proof), warna purani file wali.
  // DB mode me Render deploy ke baad bhi bot khud purane login se connect hoga —
  // dobara QR/pairing NAHI karna padega.
  let state, saveCreds;
  if (KV.kv) {
    try {
      supaAuth = await useSupabaseAuthState(KV.kv);
      state = supaAuth.state;
      saveCreds = supaAuth.saveCreds;
      console.log('🗄️ Session storage: ONLINE DB (deploy ke baad bhi login bacha rahega)');
    } catch (e) {
      console.log('⚠️ DB session load fail — file session par gir raha hoon:', e.message);
      supaAuth = null;
      ({ state, saveCreds } = await useMultiFileAuthState(config.sessionDir));
    }
  } else {
    ({ state, saveCreds } = await useMultiFileAuthState(config.sessionDir));
  }
  // WhatsApp ka version gate: Baileys ki pinned version aksar peeche reh
  // jati hai aur server purane version ko 405 (Connection Failure) se rok
  // deta hai — 2026-12-01 subah bot isi loop me fansa tha (Baileys pinned
  // 2.3000.1043857760 jabki asli current 2.3000.1056643362 tha). Isliye
  // pehle ASLI current version web.whatsapp.com se lo; wo fail ho tabhi
  // Baileys wali pinned version par giro.
  let version = null;
  try {
    const wv = await fetchLatestWaWebVersion();
    if (wv && wv.version && wv.isLatest !== false) version = wv.version;
  } catch { /* neeche fallback hai */ }
  if (!version) {
    try { ({ version } = await fetchLatestBaileysVersion()); } catch { /* makeWASocket apni default legi */ }
  }
  if (version) console.log('🔢 WhatsApp version:', version.join('.'));

  const sock = makeWASocket({
    version,
    auth: state,
    logger: log,
    printQRInTerminal: false,
    browser: ['its Mahtab Bot', 'Chrome', '1.0'],
    // History sync BAND — warna connect hote hi saari purani chats sync hoti hain
    // aur free server par socket "503 Stream Errored" se mar jata hai
    // (2026-10-28 ke Render logs me connect ke 1s baad yahi hua tha).
    syncFullHistory: false,
    markOnlineOnConnect: false,
    keepAliveIntervalMs: 20000, // mara hua socket jaldi pakad me aaye
    connectTimeoutMs: 60000,
    // Group jaankari hamesha hamare timeout-armored cache se — Baileys ki apni
    // metadata query v7 me latak sakti hai (2026-11-27 group fix).
    cachedGroupMetadata: async (jid) => {
      const md = await H.groupMeta(currentSock, jid);
      if (!md) throw new Error('group metadata unavailable (timeout)');
      return md;
    },
  });
  if (gen !== sockGen) { try { sock.end(undefined); } catch {} return; } // isse naya socket ban chuka hai
  currentSock = sock; // web UI ke /api/pair ke liye

  // Bot ke khud ke bheje messages ko dobara process mat karo (self-bot loop protection):
  // har outbound message ka ID seenMsgIds me daal do, echo aane par skip ho jayega.
  const _sendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (...args) => {
    // Group bhejne par Baileys ko hamari (timeout-armored, cached) group
    // jaankari use karne do — uski apni metadata query v7 me latak sakti hai.
    try {
      if (typeof args[0] === 'string' && args[0].endsWith('@g.us')) {
        const o = args[2] || {};
        if (o.useCachedGroupMetadata === undefined) { o.useCachedGroupMetadata = true; args[2] = o; }
      }
    } catch {}
    // HARD TIMEOUT 60s: latka hua send ab chup-chaap nahi marega — error
    // bankar log hoga aur upar ke fallback chalenge (2026-11-27 fix).
    let timer = null;
    try {
      const sent = await Promise.race([
        _sendMessage(...args),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('send timeout 60s')), 60000); }),
      ]);
      try {
        if (sent?.key?.id) {
          seenMsgIds.add(sent.key.id);
          if (seenMsgIds.size > 2000) seenMsgIds.delete(seenMsgIds.values().next().value);
        }
      } catch {}
      return sent;
    } catch (e) {
      if (e && e.message === 'send timeout 60s') console.log(`⏱️ send TIMEOUT (60s): ${args[0]}`);
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  // Pairing code AUTO-generate BAND (2026-10-28): pehle har fresh start par code
  // manga jata tha, jo expire hokar 401/logout loop banata tha aur WhatsApp ko
  // irritate karta tha. Ab code sirf web UI ke "Pairing Code" tab se on-demand
  // milega (POST /api/pair); warna QR tab se scan karo — QR khud aata rahega.

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    if (gen !== sockGen) return; // purana socket — uska close/reconnect 440 loop banata tha (2026-12-12)
    const { connection, lastDisconnect } = u;
    // SIRF pakke open/close par state badlo. Baileys beech me 'connecting' ya
    // bina-connection wale update bhi bhejta hai — pehle wo isConnected=false
    // kar dete the, watchdog zinda bot ko disconnected samajh kar doosra
    // socket khol deta tha aur dono 440 conflict me ladte rehte the.
    if (connection === 'open') isConnected = true;
    if (connection === 'close') isConnected = false;
    if (connection === 'close' && activeSock === sock) activeSock = null;
    if (u.qr) { latestQR = u.qr; latestQRAt = Date.now(); } // web UI QR tab ke liye save
    if (connection === 'open') {
      reconnectDelay = 3000; // safal connect — backoff reset
      lastActivityAt = Date.now();
      disconnectedSince = Date.now(); // connect ho gaya — disconnected timer reset
      activeSock = sock; // scheduler ke liye
      console.log(`✅ Bot connected! (${sock.user?.id})`);
      // Sticker blocklist DB se uthao (sirf ek baar per process)
      if (KV.kv && !store.stickerBlockLoaded) {
        store.stickerBlockLoaded = true;
        try {
          const n = await KV.loadStickerBlocks();
          console.log(`🧩 Sticker blocklist loaded: ${n} group(s)`);
          const w = await KV.loadWelcomeOff();
          console.log(`👋 Welcome default ON (OFF wale groups: ${w})`);
          store.floodOff = new Set(await KV.loadSet('settings:floodOff'));
          store.antiforwardOn = new Set(await KV.loadSet('settings:antiforwardOn'));
          store.nightOn = new Set(await KV.loadSet('settings:nightOn'));
          store.nightLocked = new Set(await KV.loadSet('settings:nightLocked'));
          store.engageOn = new Set(await KV.loadSet('settings:engageOn'));
          store.ytUpdateOn = new Set(await KV.loadSet('settings:ytUpdateOn'));
          store.botOffChats = new Set(await KV.loadSet('settings:botOff'));
          store.aiMahtabOn = new Set(await KV.loadSet('settings:aiMahtabOn'));
          store.aiAbuseOff = new Set(await KV.loadSet('settings:aiAbuseOff'));
          store.biharOff = new Set(await KV.loadSet('settings:biharOff'));
          store.adminGuardOff = new Set(await KV.loadSet('settings:adminGuardOff'));
          store.antilinkChats = new Set(await KV.loadSet('settings:antilinkChats'));
          try { const nt = await KV.kv.get('settings:nightTimes'); if (nt && typeof nt === 'object') for (const [k, v] of Object.entries(nt)) store.nightTimes.set(k, v); } catch {}
          try { const jt = await KV.kv.get('joinTimes'); if (Array.isArray(jt)) for (const [k, v] of jt) store.joinTimes.set(k, v); } catch {}
          try { const ls = await KV.kv.get('lastSeen'); if (ls && typeof ls === 'object') for (const [k, v] of Object.entries(ls)) store.lastSeen.set(k, new Map(Object.entries(v || {}))); } catch {}
          await loadWarnCounters();
          const lm = await KV.loadLidMap();
          console.log(`🛡️ Guard settings loaded: night=${store.nightOn.size}, engage=${store.engageOn.size}, antiforward=${store.antiforwardOn.size} group(s), botoff=${store.botOffChats.size} group(s), LID mapping=${lm}`);
          console.log(AI.enabled() ? '🤖 AI features: ON (Gemini) — YouTube quiz + update alerts chalenge' : '🤖 AI features: OFF (GEMINI_API_KEY nahi hai) — quiz bank se chalega, update alerts band');
        } catch (e) { console.log('sticker blocklist load fail:', e.message); }
      }
      console.log(`📜 ${allCommands.length} commands live — prefix "${config.prefix}"`);
      // Pehli baar connect hone par owner ke number par confirmation bhejo
      if (!welcomed) {
        welcomed = true;
        const oj = ownerNum() + '@s.whatsapp.net';
        const txt =
          `🤖 *its Mahtab Bot live ho gaya!* ✅\n\n` +
          `Tumhara number ab bot se connected hai. Ab tum commands use kar sakte ho:\n\n` +
          `• \`${config.prefix}menu\` — saare ${allCommands.length} commands ki list\n` +
          `• \`${config.prefix}ping\` — bot online check\n` +
          `• \`${config.prefix}dl <link>\` — video download (TikTok / IG / X / FB / YT...)\n` +
          `• \`${config.prefix}mp3 <link>\` — sirf audio\n` +
          `• \`${config.prefix}sticker\` — photo ka sticker\n` +
          `• \`${config.prefix}tagall\` — group me sabko tag\n\n` +
          `Prefix \`${config.prefix}\` mat bhoolna!\nCreated BY its Mahtab`;
        sock.sendMessage(oj, { text: txt }).catch(() => console.log('welcome msg nahi gaya'));
      }
    }
    if (connection === 'close') {
      disconnectedSince = Date.now();
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log('🔌 connection close — code:', code, '|', lastDisconnect?.error?.message || 'no-msg');
      if (code === DisconnectReason.loggedOut) {
        // Session khatam — saaf karo aur naye socket se dobara pairing ke liye taiyaar raho.
        // process.exit NAHI karenge (Render "exited early" mail bhejta hai) — pairing page se dobara pair ho jayega.
        console.log('❌ Logged out. Session saaf kar raha hoon — pairing page kholo aur dobara pair karo.');
        try { fs.rmSync(path.join(__dirname, config.sessionDir), { recursive: true, force: true }); } catch {}
        if (supaAuth) { try { await supaAuth.clearAll(); console.log('🗄️ DB session bhi saaf kar diya.'); } catch {} supaAuth = null; }
        latestQR = null; latestQRAt = 0;
        reconnectDelay = 5000;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => { reconnectTimer = null; startSock().catch((e) => console.log('re-pair start fail:', e.message)); }, reconnectDelay);
        return;
      }
      // Backoff: har fail par wait double (3s → 6s → 12s ... max 60s), taaki
      // WhatsApp par reconnect ka bojh na pade (503 ke baad turant retry ulta padta hai).
      const waitMs = reconnectDelay;
      reconnectDelay = Math.min(reconnectDelay * 2, 60000);
      console.log(`🔄 Connection toot gaya — ${Math.round(waitMs / 1000)}s me reconnect...`);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => { reconnectTimer = null; startSock().catch((e) => console.log('reconnect fail:', e.message)); }, waitMs);
    }
  });

  sock.ev.on('messages.upsert', async (upsert) => {
    if (gen !== sockGen) return; // purana socket — duplicate process nahi hoga
    lastActivityAt = Date.now(); // zombie-watchdog ke liye: WhatsApp se kuch aaya
    // DEBUG: har upsert log karo — pata chalega message bot tak pahunch raha hai ya nahi
    try {
      const flags = (upsert.messages || []).map((m) => (m.key.fromMe ? 'fromMe' : 'other')).join(',');
      console.log(`📥 upsert type=${upsert.type} count=${upsert.messages?.length || 0} [${flags}]`);
    } catch {}
    if (upsert.type === 'notify') {
      // Saare messages PARALLEL process karo — pehle ek line me rukte the, isiliye
      // flood ke time bot peeche pad jata tha (speed fix, 2026-10-31).
      await Promise.allSettled((upsert.messages || []).map((m) => handleOne(sock, m)));
      return;
    }
    if (upsert.type === 'append') {
      // ASLI SLIP YAHI THA: bulk/burst ke time kuch asli naye message WhatsApp
      // 'append' kist me bhej deta hai — purana code use poora ignore kar deta tha,
      // isiliye kuch banned sticker bach jate the. Ab append ke sirf TAAZA
      // (120 second ke andar wale, dusro ke) message bhi check honge;
      // purani history par haath nahi lagega.
      const nowSec = Date.now() / 1000;
      const fresh = (upsert.messages || []).filter((m) => {
        if (!m.key) return false;
        const tsRaw = m.messageTimestamp;
        const ts = typeof tsRaw === 'number' ? tsRaw
          : (tsRaw && typeof tsRaw.toNumber === 'function' ? tsRaw.toNumber() : parseInt(tsRaw || '0', 10));
        // 600s tak taaza maano (2026-12-24): deploy/restart ke 1-2 minute ke
        // gap me aaya message append kist me aata hai — 120s wali seema se
        // gaali wala message bach gaya tha (user ki screenshot 10:06).
        // Duplicate seenMsgIds rokta hai, purani history par haath nahi lagega.
        if (!(ts && (nowSec - ts) < 600)) return false;
        if (!m.key.fromMe) return true;
        // Owner ke apne command kabhi-kabhi append kist me hi aate hain —
        // taaza command hon to process karo (seenMsgIds duplicate rokega);
        // owner ki aam chat append se process nahi hogi (2026-11-27 fix).
        try { return getText(m).trim().startsWith(config.prefix); } catch { return false; }
      });
      if (fresh.length) {
        console.log(`📥 append kist me ${fresh.length} taaza message — enforcement check ho raha hai`);
        await Promise.allSettled(fresh.map((m) => handleOne(sock, m)));
      }
      // View-once khaas: der se (append kist me) aaya view-once bhi pakad
      // lo, chahe 120s se purana ho — 30 min ke andar wala. Warna .vv par
      // capture miss hota hai aur quoted copy me URL hota hi nahi
      // (2026-12-11 18:47 wala fail). Bot band group me nahi.
      for (const m of upsert.messages || []) {
        try {
          if (!m.key || m.key.fromMe || !isViewOnce(m)) continue;
          if (store.botOffChats.has(m.key.remoteJid)) continue;
          const tsRaw = m.messageTimestamp;
          const ts = typeof tsRaw === 'number' ? tsRaw
            : (tsRaw && typeof tsRaw.toNumber === 'function' ? tsRaw.toNumber() : parseInt(tsRaw || '0', 10));
          if (ts && (nowSec - ts) < 2 * 60 * 60) captureViewOnce(sock, m); // 2 ghante tak ka view-once capture (2026-12-18)
        } catch { /* ignore */ }
      }
      // Owner ke phone wale taaza fromMe aam messages (command nahi) —
      // aam pipeline me nahi jate, par GF se baat unhi se hoti hai:
      // sirf GF system ko do (upar wala gfLightTouch dekho).
      const gfFresh = (upsert.messages || []).filter((m) => {
        if (!m.key || !m.key.fromMe) return false;
        const tsRaw = m.messageTimestamp;
        const ts = typeof tsRaw === 'number' ? tsRaw
          : (tsRaw && typeof tsRaw.toNumber === 'function' ? tsRaw.toNumber() : parseInt(tsRaw || '0', 10));
        return !!(ts && (nowSec - ts) < 120);
      });
      if (gfFresh.length) await Promise.allSettled(gfFresh.map((m) => gfLightTouch(sock, m)));
    }
  });

  // welcome / goodbye
  sock.ev.on('group-participants.update', async (u) => {
    if (store.botOffChats.has(u.id)) return; // bot band group me welcome/goodbye bhi nahi
    try {
      let { id, participants, action } = u;
      // ---- Banned-sticker 24h penalty ki hifazat (user ka niyam, 2026-11-27):
      // penalty wala member samay se pehle wapas add ho jaye (koi add kare ya
      // invite link se khud aa jaye) to bot use turant phir remove karega aur
      // group me wajah ke saath batayega. Welcome use nahi jayega. ----
      if (action === 'add') await loadBan24();
      if (action === 'add' && ban24.length) {
        // Add kisne kiya? (event ke author/authorPn se pata chalta hai) — agar
        // OWNER ne khud add kiya hai to penalty yahin khatm, bot nahi hatega.
        const myLidDigits = (sock.user?.lid || '').split('@')[0].split(':')[0];
        const addedByOwner = [u.author, u.authorPn].filter(Boolean).some((a) => {
          const d = String(a).split('@')[0].split(':')[0];
          return d === ownerNum() || (myLidDigits && d === myLidDigits) || senderNum(a) === ownerNum();
        });
        const kept = [];
        for (const p of participants || []) {
          const jid = typeof p === 'string' ? p : (p.phoneNumber || p.id || p.lid || '');
          let e = null;
          if (jid) {
            e = ban24.find((x) => x.chatId === id && (x.jid === jid || x.num === senderNum(jid)
              || (typeof p !== 'string' && (x.jid === p.phoneNumber || x.num === senderNum(p.lid || '') || x.num === senderNum(p.id || '')))));
          }
          if (e && Date.now() - e.at < 24 * 60 * 60 * 1000) {
            if (addedByOwner) {
              // Owner ne khud add kiya hai — penalty yahin khatm, bot nahi hatega.
              ban24.splice(ban24.indexOf(e), 1);
              await saveBan24();
              console.log(`🚫 24h-ban khatm: owner ne khud ${e.num} ko wapas add kiya`);
              kept.push(p);
              continue;
            }
            const bachaMs = e.at + 24 * 60 * 60 * 1000 - Date.now();
            const bachaH = Math.floor(bachaMs / 3600000);
            const bachaM = Math.floor((bachaMs % 3600000) / 60000);
            const bachaTxt = bachaH > 0 ? `${bachaH} ghante ${bachaM} minute` : `${bachaM} minute`;
            // Saari pehchan-roop se remove try karo — pehle ek hi roop jaata
            // tha, message aa jata tha lekin banda group me reh jata tha
            const forms = typeof p === 'string' ? [p, jid] : [p.id, p.lid, p.phoneNumber, jid, e.num + '@s.whatsapp.net'];
            const removedAgain = await removeMember(sock, id, forms);
            if (removedAgain) {
              console.log(`🚫 24h-ban: ${e.num} samay se pehle wapas aaya — phir remove kar diya`);
              await sock.sendMessage(id, {
                text: `🚫 @${e.num} ko abhi wapas nahi liya ja sakta!\n📌 Ye number *24 ghante* ke liye BAN hai.\n📝 *Reason:* ${e.reason || 'Group rules todna'}\n⏳ Ban khatm hone me abhi *${bachaTxt}* bache hain. Usse pehle sirf owner khud add kar sakta hai.`,
                mentions: [jid],
              }).catch(() => {});
            } else {
              console.log(`🚫 24h-ban: ${e.num} ko phir remove nahi kar paya (bot admin nahi?)`);
              await sock.sendMessage(id, {
                text: `⚠️ @${e.num} *24 ghante* ke liye BAN hai, lekin bot is group me admin nahi hai isliye remove nahi kar paya. Koi admin inhe group se hata de.`,
                mentions: [jid],
              }).catch(() => {});
            }
          } else {
            kept.push(p);
          }
        }
        participants = kept;
      }
      if (action === 'add') {
        // Naye member ka join time yaad rakho (1 ghante link block ke liye)
        for (const p of participants || []) {
          const jid = typeof p === 'string' ? p : (p.phoneNumber || p.id || p.lid || '');
          if (jid) store.joinTimes.set(id + ':' + senderNum(jid), Date.now());
        }
        if (KV.kv) KV.kv.set('joinTimes', [...store.joinTimes.entries()].slice(-500)).catch(() => {});
      }
      if (action === 'add' && !store.welcomeOffChats.has(id)) {
        // Welcome har group me default ON hai (.welcome off se band hota hai).
        // Participants naye Baileys me object ({id/lid/phoneNumber}) bhi ho sakte hain.
        const meNum = (sock.user?.id || '').split('@')[0].split(':')[0];
        const rawList = (participants || [])
          .map((p) => ({ p, jid: typeof p === 'string' ? p : (p.phoneNumber || p.id || p.lid || '') }))
          .filter((x) => x.jid && x.jid.split('@')[0].split(':')[0] !== meNum);
        const jids = rawList.map((x) => x.jid);
        if (jids.length) {
          const names = jids.map((j) => '@' + j.split('@')[0]).join(' ');
          const welcomeText = `👋 Welcome ${names}!\n🎉 Group me aapka swagat hai!\n\n📌 *Group Rules:*\n🚫 Gaali = delete + AAKHRI warning, dusri baar REMOVE + 24 ghante BAN\n🚫 Spam/flood = aakhri warning, dusri baar REMOVE + 24 ghante BAN\n🚫 Banned sticker = 2 warning, teesri baar REMOVE + 24 ghante BAN\n🔗 Dusre group ka invite link bhejna band hai\n\nSaare commands ke liye .help likho.`;
          // Pehle PHOTO CARD try karo (DP ke saath) — fail ho to purana text welcome.
          let cardSent = false;
          try {
            // TAAZA metadata lo — cache wala 60s purana ho sakta hai, usme naya
            // member hota hi nahi (pehla fix isiliye in members par fail hua).
            let md = null;
            try { md = await sock.groupMetadata(id); } catch { md = await H.groupMeta(sock, id); }
            // Card par ASLI number chhapega — member sirf LID pehchan par aaya ho
            // to metadata/mapping se uska sachha number khojo.
            let joinerPhone = await resolveJoinerNumber(sock, rawList[0].p, md);
            if (!joinerPhone) {
              // Ek mauka aur: 25s me aksar mapping sync ho jati hai, ya member
              // message bhej ke apna asli number (participantAlt) de deta hai.
              await new Promise((r) => setTimeout(r, 25000));
              let md2 = null;
              try { md2 = await sock.groupMetadata(id); } catch { /* ignore */ }
              joinerPhone = await resolveJoinerNumber(sock, rawList[0].p, md2 || md);
              if (md2) md = md2;
            }
            if (joinerPhone) {
              const ppUrl = await sock.profilePictureUrl(jids[0], 'image').catch(() => null);
              const card = await welcomeCard({
                ppUrl,
                displayName: '+' + joinerPhone,
                groupName: (md && md.subject) || 'Group',
                memberNo: (md && md.participants && md.participants.length) || '',
              });
              if (card) {
                await sock.sendMessage(id, { image: card, caption: welcomeText, mentions: jids });
                cardSent = true;
              }
            } else {
              // Asli number kahin nahi mila — nakli LID number card par MAT chhaapo.
              // Text welcome jayega, usme tag member ke sahi naam ke saath dikhta hai.
              console.log('👋 welcome card skip (asli number nahi mila):', JSON.stringify(rawList[0].p));
            }
          } catch { /* card fail — text welcome neeche jayega */ }
          if (!cardSent) await sock.sendMessage(id, { text: welcomeText, mentions: jids });
          console.log(`👋 welcome bheja (${cardSent ? 'photo card' : 'text'}): ${jids.length} naye member, group ${id}`);
        }
      } else if (action === 'remove' && store.goodbyeChats.has(id)) {
        const shown = [];
        for (const p of participants || []) {
          const jid = typeof p === 'string' ? p : (p.phoneNumber || p.id || p.lid || '');
          if (!jid) continue;
          const phone = await resolveJoinerNumber(sock, p, null);
          shown.push('@' + (phone || jid.split('@')[0]));
        }
        if (shown.length) await sock.sendMessage(id, { text: `👋 Alvida ${shown.join(' ')}!` });
      }
    } catch { /* ignore */ }
  });

  return sock;
}

console.log('🤖 its Mahtab Bot start ho raha hai...');
function boot() {
  startSock().catch((e) => {
    // Pehli baar start fail ho to exit mat karo — retry karo (Render mail nahi bhejega)
    console.log('❌ Start fail:', e.message, '— 10s me retry...');
    setTimeout(boot, 10000);
  });
}
boot();

// ---------------- Scheduler: Night Mode + Auto-Engage + Points save ----------------
// Har 30 second me IST ghadi dekh ke kaam karta hai. activeSock na ho to chup.
const engageDone = new Set(); // `${date}:${slot}:${chatId}` — ek slot ek din me ek baar
const ENGAGE_QUIZ = [
  { q: 'Bharat ka rashtriya phal kaun sa hai?', o: ['Aam', 'Kela', 'Seb', 'Angoor'] },
  { q: 'Duniya ka sabse bada mahasagar kaun sa hai?', o: ['Prashant Mahasagar', 'Atalantik Mahasagar', 'Hind Mahasagar', 'Arktik Mahasagar'] },
  { q: 'Taj Mahal kis shahar me hai?', o: ['Agra', 'Delhi', 'Jaipur', 'Lucknow'] },
  { q: 'Cricket ke ek over me kitni ball hoti hain?', o: ['6', '4', '8', '10'] },
  { q: 'Sabse tez daudne wala janwar kaun sa hai?', o: ['Cheetah', 'Ghoda', 'Hiran', 'Sher'] },
  { q: 'Paani ka chemical formula kya hai?', o: ['H2O', 'CO2', 'O2', 'NaCl'] },
  { q: 'Duniya ki sabse lambi nadi kaun si hai?', o: ['Neel Nadi', 'Amazon Nadi', 'Ganga Nadi', 'Mississippi Nadi'] },
  { q: 'Sabse bada grah (planet) kaun sa hai?', o: ['Brihaspati (Jupiter)', 'Shani (Saturn)', 'Prithvi', 'Mangal'] },
  { q: 'Ramayana ke lekhak kaun hain?', o: ['Valmiki', 'Tulsidas', 'Ved Vyas', 'Kalidas'] },
  { q: 'Ek saal me kitne hafte hote hain?', o: ['52', '50', '48', '54'] },
  { q: 'Suraj kis disha se ugta hai?', o: ['Purab', 'Paschim', 'Uttar', 'Dakshin'] },
  { q: 'Duniya ka sabse uncha parvat kaun sa hai?', o: ['Mount Everest', 'K2', 'Kanchenjunga', 'Makalu'] },
  { q: 'Bharat ke pehle Pradhan Mantri kaun the?', o: ['Jawaharlal Nehru', 'Indira Gandhi', 'Rajiv Gandhi', 'Sardar Patel'] },
  { q: 'Gol gappe, tikki ya dahi bhalla — sabse best chaat?', o: ['Gol Gappe', 'Aloo Tikki', 'Dahi Bhalla', 'Papdi Chaat'] },
];

// Din ka AI quiz — Gemini se fresh YouTube sawal; AI band/fail ho to purana bank.
// Sawal itihaas me save hota hai taaki AI agle din repeat na kare.
let quizCache = { date: '', poll: null };
async function buildDailyQuiz() {
  try {
    const hist = await KV.loadQuizHist();
    const q = await AI.genQuiz(hist);
    if (q) {
      await KV.saveQuizHist(q.q, hist);
      console.log('🧠 AI quiz bana:', q.q);
      return { name: '🧠 Aaj ka YouTube Quiz: ' + q.q, values: q.options, selectableCount: 1 };
    }
  } catch (e) { console.log('AI quiz fail, bank use hoga:', e.message); }
  const b = ENGAGE_QUIZ[Math.floor(Math.random() * ENGAGE_QUIZ.length)];
  return { name: '🧠 Aaj ka Quiz: ' + b.q, values: b.o, selectableCount: 1 };
}

// YouTube update watcher — official blog + Creator Insider check karke nayi
// khabar ko AI-Hinglish saar ke saath .ytupdate wale groups me bhejta hai.
// Pehli baar sirf baseline banta hai (purani khabrein flood nahi hongi).
let lastYtCheck = 0;
async function checkYtUpdates(sock) {
  const seen = await KV.loadYtSeen();
  const seenSet = new Set(seen.ids || []);
  const fresh = [];
  for (const feed of AI.FEEDS) {
    const items = await AI.fetchFeedItems(feed.url, 5);
    for (const it of items) {
      if (!seenSet.has(it.id)) { fresh.push({ ...it, source: feed.name }); seenSet.add(it.id); }
    }
  }
  if (!seen.seeded) {
    await KV.saveYtSeen({ seeded: true, ids: [...seenSet].slice(-60) });
    console.log(`📺 YouTube watcher baseline set (${seenSet.size} purani khabrein) — ab se sirf NAYI updates jayengi`);
    return;
  }
  await KV.saveYtSeen({ seeded: true, ids: [...seenSet].slice(-60) });
  // Sirf taaza khabar (pichle 3 din) hi alert banegi — naya source judne
  // par uski purani khabrein group me flood nahi karengi.
  const freshNew = fresh.filter((it) => {
    const t = Date.parse(it.published || '');
    return !t || Date.now() - t < 3 * 24 * 60 * 60 * 1000;
  });
  if (!freshNew.length || !store.ytUpdateOn.size) return;
  freshNew.sort((a, b) => String(a.published).localeCompare(String(b.published)));
  const toSend = freshNew.slice(-2); // ek check me zyada se zyada 2 alert (spam rok)
  for (const item of toSend) {
    const summary = await AI.summarizeUpdate(item);
    if (!summary) console.log('📺 YouTube update bina explanation ke ja raha hai (AI + excerpt dono fail):', item.title);
    const text = AI.formatYtAlert(item, summary);
    for (const chatId of store.ytUpdateOn) {
      if (store.botOffChats.has(chatId)) continue; // bot band group me koi sandesh nahi
      await sock.sendMessage(chatId, { text }).catch(() => {});
    }
    console.log('📺 YouTube update bheja:', item.title);
  }
}

// ---- Mention-reply (2026-12-11): bot ke number ka mention pakdo ----
// WhatsApp mention me kabhi asli number (9779714313486@s.whatsapp.net)
// aata hai, kabhi chhupi hui LID — dono pehchante hain: sock ki apni LID,
// jaani-pehchani bot LID, aur seekhi hui LID->number mapping se.
function isBotMentioned(sock, msg) {
  const list = H.getMentioned(msg) || [];
  const myLid = String(sock?.user?.lid || '').replace(/\D/g, '');
  for (const jid of list) {
    const d = String(jid).replace(/\D/g, '');
    if (!d) continue;
    if (d === config.ownerNumber) return true;
    if (String(jid).includes('@lid')) {
      if (myLid && d === myLid) return true;
      if (d === '76300798697498') return true; // bot account ki jaani-pehchani LID
      if (store.lidToPhone.get(d) === config.ownerNumber) return true;
    }
  }
  return false;
}

// Mention par real-time jawab: Gemini (AI.chatReply — Gemini pehle,
// Pollinations backup). Jawab SIRF usi message se related, usi andaaz me,
// high-level communication ke saath — user ki pakki shart hai, isliye
// prompt me ye niyam saaf-saaf bandhe hain. Group ki pichhli baatein
// (aiChatState.mem) context ke liye jaati hain taaki baat-cheet aage
// badh sake. Ek bande ke lagataar mention par 6s ka faasla (spam rok).
const mentionCooldowns = new Map(); // sender jid -> aakhri mention-jawab ka time
async function sendMentionReply(sock, msg, chatId, text) {
  const senderKey = msg.key.participant || msg.key.remoteJid || '';
  const now = Date.now();
  if (now - (mentionCooldowns.get(senderKey) || 0) < 6000) return;
  mentionCooldowns.set(senderKey, now);
  if (mentionCooldowns.size > 500) mentionCooldowns.clear();
  // Mention wala @number hata kar asli baat nikalo
  const q = text.replace(/@\d{7,}/g, '').replace(/\s+/g, ' ').trim();
  let st = store.aiChatState.get(chatId);
  if (!st) { st = { busy: false, lastAt: 0, queue: [], mem: [] }; store.aiChatState.set(chatId, st); }
  const name = (msg.pushName || 'Dost').slice(0, 30);
  const hist = st.mem.slice(-10).map((m) => `${m.who}: ${m.text}`).join('\n');
  const prompt =
    'Tum "its Mahtab" ho — ek smart, dostana AI jo ek WhatsApp group me Hinglish (Hindi, Roman script) me baat karta hai. ' +
    'Tumhari communication high-level ki hai: saaf, samajhdari bhari, sahi jaankari wali aur bilkul natural — jaise group ka sabse samajhdar dost bol raha ho.\n' +
    'Group ke ek member ne tumhe mention karke kuch kaha/poochha hai. Niyam pakke hain:\n' +
    '1) Jawab SIRF usi message se related ho — jo poochha ya kaha gaya hai, bas usi ka jawab do. Idhar-udhar ki faltu baat ya bina matlab ki bakwaas bilkul nahi.\n' +
    '2) Usi andaaz me jawab do jis type ka message hai — sawal hai to seedha, sahi aur kaam ka jawab; mazak/masti hai to usi masti me smart jawab; serious baat hai to serious aur izzat se; salah mangi hai to achhi, sochi-samjhi salah.\n' +
    '3) Jawab ki lambai baat ke hisaab se rakho — chhoti baat ka chhota saaf jawab (1-2 lines), bade sawal ka proper jawab (zyada se zyada 6-7 lines). Bina wajah lamba mat kheecho.\n' +
    '4) Gaali bilkul nahi, tameez hamesha. Khud ko baar-baar AI mat kaho. Kisi ki personal jaankari (number, pata) na mango, na do. Jis fact ka pakka yakeen na ho, use ghuma kar galat bilkul mat bolo — seedha bol do ki ye pakka nahi pata.\n' +
    (hist ? `Group ki pichhli baatein (sirf context samajhne ke liye):\n${hist}\n` : '') +
    (q ? `${name} ne tumhe mention karke kaha: ${q.slice(0, 500)}\n` : `${name} ne tumhe mention karke bulaya hai, kuch khaas kaha nahi.\n`) +
    'Tumhara jawab (sirf jawab likho, apna naam ya intro nahi):';
  try { await sock.sendPresenceUpdate('composing', chatId); } catch { /* ignore */ }
  const ans = await AI.chatReply(prompt);
  try { await sock.sendPresenceUpdate('paused', chatId); } catch { /* ignore */ }
  if (!ans) {
    // Bulaya gaya hai, isliye khamoshi nahi — imaandaar chhota jawab
    const fallbacks = [
      'Haan bhai, sun raha hu 😄 Bas abhi mera jawab wala dimaag thoda slow chal raha hai — ek minute me phir poochhna, pakka jawab dunga!',
      'Bhai, bulaya tumne, suna maine 🙌 Abhi system thoda atka hai, thodi der me dobara try karo!',
    ];
    await sock.sendMessage(chatId, { text: fallbacks[Math.floor(Math.random() * fallbacks.length)] }, { quoted: msg }).catch(() => {});
    return;
  }
  const clean = ans.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').replace(/^[\"“”]+|[\"“”]+$/g, '').slice(0, 900).trim();
  if (!clean) return;
  st.mem.push({ who: name, text: (q || text).slice(0, 120) }, { who: 'its Mahtab', text: clean.slice(0, 120) });
  if (st.mem.length > 24) st.mem = st.mem.slice(-24);
  await sock.sendMessage(chatId, { text: clean }, { quoted: msg }).catch(() => {});
}

// ---- its Mahtab AI auto-reply ----
// Per-group line (queue): ek samay par ek hi jawab banta hai, jawabon ke beech
// kam se kam 2.5s ka faasla; 4 se zyada pending ho to sabse purana chhod dete
// hain (purani baat ka der se jawab ajeeb lagta hai). AI band karne par line
// wahi ruk jati hai. Group ki pichhli kuch baatein yaad rakhta hai (mem),
// taaki jawab baat-cheet jaisa lage, akela nara nahi.
function queueAiReply(sock, msg, chatId, text) {
  let st = store.aiChatState.get(chatId);
  if (!st) { st = { busy: false, lastAt: 0, queue: [], mem: [] }; store.aiChatState.set(chatId, st); }
  st.queue.push({ msg, text });
  if (st.queue.length > 4) st.queue.shift();
  if (st.busy) return Promise.resolve();
  st.busy = true;
  return (async () => {
    try {
      while (st.queue.length) {
        if (!store.aiMahtabOn.has(chatId)) { st.queue.length = 0; break; }
        const item = st.queue.shift();
        const wait = 2500 - (Date.now() - st.lastAt);
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        await sendAiReply(sock, chatId, st, item).catch(() => {});
        st.lastAt = Date.now();
      }
    } finally { st.busy = false; }
  })();
}

async function sendAiReply(sock, chatId, st, item) {
  const name = (item.msg.pushName || 'Dost').slice(0, 30);
  const hist = st.mem.slice(-10).map((m) => `${m.who}: ${m.text}`).join('\n');
  const prompt =
    'Tum "its Mahtab" naam ke ek dost jaise AI ho jo ek WhatsApp group me sab se Hinglish (Hindi, Roman script) me baat karta hai. ' +
    'Tumhara style: dostana, mazedaar, halki masti — lekin tameez ke andar, bina gaali ke. Jawab CHHOTA rakho (1-3 chhoti lines, zyada se zyada 60 shabd), bilkul aise jaise group ka ek member bol raha ho. ' +
    'Sawal puche to sahi, kaam ka jawab do; aam baat par natural react karo. Khud ko baar-baar AI mat kaho. Kisi ki personal jaankari (number, pata) na mango, na do. Agar kisi fact ka pakka yakeen na ho to ghuma kar galat jawab bilkul mat do — seedha bol do ki ye pakka nahi pata.\n' +
    (hist ? `Group ki pichhli baatein:\n${hist}\n` : '') +
    `${name} ne kaha: ${item.text.slice(0, 300)}\nTumhara jawab (sirf jawab likho, apna naam ya intro nahi):`;
  try { await sock.sendPresenceUpdate('composing', chatId); } catch { /* ignore */ }
  const ans = await AI.chatReply(prompt);
  try { await sock.sendPresenceUpdate('paused', chatId); } catch { /* ignore */ }
  if (!ans) return;
  const clean = ans.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').replace(/^["“”]+|["“”]+$/g, '').slice(0, 600).trim();
  if (!clean) return;
  st.mem.push({ who: name, text: item.text.slice(0, 120) }, { who: 'its Mahtab', text: clean.slice(0, 120) });
  if (st.mem.length > 24) st.mem = st.mem.slice(-24);
  await sock.sendMessage(chatId, { text: clean }, { quoted: item.msg }).catch(() => {});
}

// Pehchan repair: kuch members ke message me asli number aata hi nahi (sirf
// LID), aur purane points LID par jama ho gaye the. Bot har ~5 min me active
// groups ki member-list padh ke har bande ki LID->number mapping seekhta hai
// (na mile to WhatsApp ki apni LID mapping se poochta hai) aur points ke LID
// wale record asli number wale record me mila deta hai — bina kisi ke message
// ka intezaar kiye. Isi se .top/elaan me asli +91 number dikhega.
let lastIdRepair = 0;
async function repairIdentities(sock) {
  const chatIds = new Set([...store.points.keys(), ...store.engageOn, ...store.ytUpdateOn]);
  for (const chatId of chatIds) {
    let md = null;
    try { md = await sock.groupMetadata(chatId); } catch { continue; }
    if (!md || !Array.isArray(md.participants)) continue;
    let learned = 0;
    for (const x of md.participants) {
      const lD = digOnly(x.lid) || (String(x.id || '').includes('@lid') ? digOnly(x.id) : '');
      const pD = digOnly(x.phoneNumber) || digOnly(x.jid) || (String(x.id || '').includes('@s.whatsapp.net') ? digOnly(x.id) : '');
      if (lD && pD && store.lidToPhone.get(lD) !== pD) { store.lidToPhone.set(lD, pD); learned++; }
    }
    const pMap = await KV.loadPoints(chatId);
    // Jin LID keys ka number member-list me bhi nahi mila, WhatsApp ki mapping se poochho
    for (const [k] of [...pMap.entries()]) {
      if (!store.lidToPhone.has(k) && k.length >= 14) {
        try {
          const pn = await sock.signalRepository?.lidMapping?.getPNForLID(k + '@lid');
          const pD = digOnly(pn);
          if (pD) { store.lidToPhone.set(k, pD); learned++; }
        } catch { /* mapping na mile to chhodo */ }
      }
    }
    if (learned) {
      store.lidMapDirty = true;
      console.log(`🧭 pehchan repair: ${learned} nayi mapping seekhi (kul ${store.lidToPhone.size})`);
    }
    // LID-key wale points record asli number me milao
    let merged = 0;
    for (const [k, rec] of [...pMap.entries()]) {
      const phone = store.lidToPhone.get(k);
      if (phone && phone !== k) {
        const into = pMap.get(phone) || { p: 0, name: '', day: '', dayP: 0, last: 0 };
        into.p = (into.p || 0) + (rec.p || 0);
        if (rec.day && rec.day === into.day) into.dayP = (into.dayP || 0) + (rec.dayP || 0);
        else if (rec.day && (!into.day || rec.day > into.day)) { into.day = rec.day; into.dayP = rec.dayP || 0; }
        if (!into.name && rec.name) into.name = rec.name;
        into.last = Math.max(into.last || 0, rec.last || 0);
        pMap.set(phone, into);
        pMap.delete(k);
        merged++;
      }
    }
    if (merged) {
      store.pointsDirty.add(chatId);
      console.log(`🧭 pehchan repair: ${merged} LID points record asli number me mile (group ${chatId})`);
    }
  }
}

// ---- Points decay (user ka order 2026-12-03): jo member regular nahi
// rehta, uske AAJ ke points dheere-dheere ghat-te hain — aakhri point ke
// baad pehle 1 ghante koi katauti nahi, uske baad har 30 minute me −1.
// Lekin din ke peak score ke 25% se neeche kabhi nahi jata — kuch points
// hamesha bache rehte hain, pura khatm kabhi nahi hota. Raat 12 baje
// daily reset to waise hi hota hai. (decSteps = is khamoshi me kitni
// katauti lag chuki, taaki restart par dohri katauti na lage.)
function pointsDecaySweep() {
  const nowMs = Date.now();
  const todayStr = istDateStr();
  // HARD MODE decay (2026-12-14): sirf 30 minute ki chhoot, phir har
  // 15 minute chup rehne par -1, floor aaj ke peak ka sirf 10%.
  const GRACE = 30 * 60 * 1000, STEP = 15 * 60 * 1000;
  for (const [chatId, pMap] of store.points) {
    let dirty = false;
    for (const rec of pMap.values()) {
      if (!rec || rec.day !== todayStr || !(rec.dayP > 0)) continue;
      if (rec.peak === undefined || rec.peak === null) rec.peak = rec.dayP;
      const elapsed = nowMs - (rec.last || nowMs);
      if (elapsed <= GRACE) continue;
      const owed = Math.floor((elapsed - GRACE) / STEP);
      const applied = rec.decSteps || 0;
      if (owed > applied) {
        const floor = Math.max(1, Math.floor(rec.peak * 0.10));
        rec.dayP = Math.max(floor, rec.dayP - (owed - applied));
        rec.decSteps = owed;
        dirty = true;
      }
    }
    if (dirty) store.pointsDirty.add(chatId);
  }
}

// ---- Zombie-connection watchdog (2026-12-12 wala case) ----
// Kabhi-kabhi socket "connected" dikhta hai par WhatsApp live message
// bhejna band kar deta hai — bot chup ho jata hai, website connected
// dikhati rehti hai, command bot tak pahunchte hi nahi. Pakad: connected
// hone ke bawjud 12 minute tak koi activity na aaye to connection ko
// zabardasti tod kar fresh reconnect karo (session DB me hai, pairing
// nahi jayegi). Disconnect state me 5 minute se zyada atka rahe to bhi
// fresh start.
let watchdogBusy = false;
setInterval(async () => {
  try {
    const now = Date.now();
    if (isConnected && activeSock && now - lastActivityAt > 12 * 60 * 1000 && !watchdogBusy) {
      watchdogBusy = true;
      console.log(`🧟 Zombie connection lag raha hai — ${Math.round((now - lastActivityAt) / 60000)} min se koi activity nahi. Fresh reconnect kar raha hoon...`);
      const old = activeSock;
      lastActivityAt = now; // dobara turant trigger na ho
      try { old.end(undefined); } catch {}
      try { old.ws?.close(); } catch {}
      setTimeout(() => {
        watchdogBusy = false;
        if (activeSock === old || !isConnected) {
          console.log('🧟 Purana socket band nahi hua — naya socket shuru kar raha hoon');
          startSock().catch((e) => console.log('watchdog reconnect fail:', e.message));
        }
      }, 20000);
    } else if (!isConnected && !activeSock && !reconnectTimer
      && now - disconnectedSince > 5 * 60 * 1000
      && now - lastActivityAt > 5 * 60 * 1000
      && now - bootTime > 5 * 60 * 1000 && !watchdogBusy) {
      // Pakka disconnected: koi live socket nahi, koi reconnect pending nahi,
      // 5 min se koi message bhi nahi aaya. Tabhi fresh start — warna zinda
      // bot par doosra socket khul kar 440 loop ban jata hai (2026-12-12).
      watchdogBusy = true;
      console.log('🧟 Bot 5 min se disconnected atka hai — fresh start kar raha hoon...');
      disconnectedSince = now;
      const old = currentSock;
      if (old) { try { old.end(undefined); } catch {} try { old.ws?.close(); } catch {} }
      setTimeout(() => {
        watchdogBusy = false;
        if (!isConnected && !reconnectTimer) {
          startSock().catch((e) => console.log('watchdog start fail:', e.message));
        }
      }, 5000);
    }
  } catch (e) { console.log('watchdog err:', e.message); watchdogBusy = false; }
}, 60 * 1000);

setInterval(async () => {
  const sock = activeSock;
  if (!sock) return;
  try {
    try { pointsDecaySweep(); } catch {}
    const now = istNow();
    const hh = now.getUTCHours();
    const mm = now.getUTCMinutes();

    // ---- Night Mode: custom time (.nightmode 11 7) warna raat 12 se subah 6
    // tak group lock (sirf admin bol sakenge); lock se 10 min pehle warning ----
    for (const chatId of store.nightOn) {
      if (store.botOffChats.has(chatId)) continue; // bot band group ko lock bhi nahi hoga
      const nt = store.nightTimes.get(chatId) || { lockH: 0, unlockH: 6 };
      const inNight = nt.lockH <= nt.unlockH ? (hh >= nt.lockH && hh < nt.unlockH) : (hh >= nt.lockH || hh < nt.unlockH);
      const shouldLock = inNight;
      const warnH = (nt.lockH + 23) % 24;
      if (hh === warnH && mm === 50 && !store.nightLocked.has(chatId)) {
        const wk = 'nightwarn:' + istDateStr() + ':' + chatId;
        if (!engageDone.has(wk)) {
          engageDone.add(wk);
          await sock.sendMessage(chatId, { text: `🌙 *Dhyaan do dosto!* 10 minute me Night Mode ON ho jayega — group lock ho jayega aur sirf admin message kar sakenge. Subah ${nt.unlockH}:00 baje group khud khul jayega.` }).catch(() => {});
        }
      }
      const locked = store.nightLocked.has(chatId);
      if (shouldLock && !locked) {
        try {
          await sock.groupSettingUpdate(chatId, 'announcement');
          store.nightLocked.add(chatId);
          await KV.persistSet('settings:nightLocked', store.nightLocked);
          await sock.sendMessage(chatId, { text: `🌙 *Night Mode ON* — ab subah ${nt.unlockH}:00 baje tak sirf admin hi message kar sakenge. Sab so jao! 😴` }).catch(() => {});
          console.log('🌙 night lock:', chatId);
        } catch (e) { console.log('night lock fail:', e.message); }
      } else if (!shouldLock && locked) {
        try {
          await sock.groupSettingUpdate(chatId, 'not_announcement');
          store.nightLocked.delete(chatId);
          await KV.persistSet('settings:nightLocked', store.nightLocked);
          await sock.sendMessage(chatId, { text: '🌅 *Night Mode OFF* — Good morning! Group khul gaya hai, ab sab message kar sakte hain. ☀️' }).catch(() => {});
          console.log('🌅 night unlock:', chatId);
        } catch (e) { console.log('night unlock fail:', e.message); }
      }
    }

    // ---- Points save (dirty chats) ----
    if (store.pointsDirty.size) {
      const dirty = [...store.pointsDirty];
      store.pointsDirty.clear();
      for (const chatId of dirty) await KV.persistPoints(chatId);
    }
    // ---- LID->number mapping save ----
    if (store.lidMapDirty) {
      store.lidMapDirty = false;
      await KV.persistLidMap();
    }

    // ---- YouTube update check (har ~30 min, sirf koi group ON ho tab) ----
    if (store.ytUpdateOn.size && Date.now() - lastYtCheck > 30 * 60 * 1000) {
      lastYtCheck = Date.now();
      await checkYtUpdates(sock).catch((e) => console.log('yt check fail:', e.message));
    }

    // ---- Pehchan repair (har ~5 min): member-list se LID->number mapping
    // seekho aur points ke purane LID wale record asli number me mila do ----
    if (Date.now() - lastIdRepair > 5 * 60 * 1000) {
      lastIdRepair = Date.now();
      await repairIdentities(sock).catch((e) => console.log('pehchan repair fail:', e.message));
    }

    // ---- Auto-Engage: 8 baje good morning, 1 baje quiz, 8 baje (raat) active member ----
    const dateKey = istDateStr();
    const slots = [
      { key: 'gm', hh: 8, mm: 0 },
      { key: 'quiz', hh: 13, mm: 0 },
      { key: 'active', hh: 20, mm: 0 },
    ];
    for (const slot of slots) {
      // Catch-up window: scheduler kisi lambe kaam me atka ho to exact minute
      // nikal jata tha aur elaan poora miss ho jata tha (2026-12-20 champion
      // miss ki ek wajah yahi ho sakti hai). Ab 10 minute ke andar bhi chalega,
      // engageDone dobara bhejne se rokega.
      if (hh !== slot.hh || mm < slot.mm || mm >= slot.mm + 10) continue;
      for (const chatId of store.engageOn) {
        if (store.botOffChats.has(chatId)) continue; // bot band group me elaan/quiz nahi
        const doneKey = `${dateKey}:${slot.key}:${chatId}`;
        if (engageDone.has(doneKey)) continue;
        engageDone.add(doneKey);
        try {
          if (slot.key === 'gm') {
            await sock.sendMessage(chatId, { text: '🌅 *Good Morning dosto!* ☀️\nAaj ka din mast jaye! Group me active raho, points kamao aur .top me apna naam banao! 🏆' });
          } else if (slot.key === 'quiz') {
            // Din bhar ke saare groups ke liye EK hi quiz (AI se fresh, warna bank)
            if (quizCache.date !== dateKey || !quizCache.poll) {
              quizCache = { date: dateKey, poll: await buildDailyQuiz() };
            }
            await sock.sendMessage(chatId, { poll: quizCache.poll });
          } else {
            const pMap = await KV.loadPoints(chatId);
            let best = null;
            for (const [k, v] of pMap) {
              if (k === ownerNum() || k === '9779714313486') continue; // owner/bot khud champion nahi
              if (v.day === dateKey && v.dayP > 0 && (!best || v.dayP > best.v.dayP || (v.dayP === best.v.dayP && (v.p || 0) > (best.v.p || 0)))) best = { k, v };
            }
            if (best) {
              const dispK = store.lidToPhone.get(best.k) || best.k; // display hamesha asli number se
              await sock.sendMessage(chatId, {
                text: `🏆 *Aaj ke sabse active member:* @${dispK}\nAaj inhone group me sabse zyada hissa liya! Badhai ho! 🎉\nKal tumhari baari ho sakti hai — active raho!`,
                mentions: [dispK + '@s.whatsapp.net'],
              });
            }
          }
          console.log(`🎯 engage ${slot.key}:`, chatId);
        } catch (e) { console.log('engage fail:', slot.key, e.message); }
      }
    }
    if (engageDone.size > 500) engageDone.clear();

    // ---- lastSeen save (.inactive ka data) ----
    if (store.lastSeenDirty && KV.kv) {
      store.lastSeenDirty = false;
      const obj = {};
      for (const [k, v] of store.lastSeen) obj[k] = Object.fromEntries([...v.entries()].slice(-300));
      KV.kv.set('lastSeen', obj).catch(() => {});
    }

    // ---- Hafta Champion: Sunday raat 9 baje hafte ke top member ka elaan ----
    if (now.getUTCDay() === 0 && hh === 21 && mm < 10) {
      if (!store.engageOn.size) console.log('👑 Hafta Champion: koi group engage-ON nahi hai — elaan kahin nahi gaya (.engage on karo)');
      for (const chatId of store.engageOn) {
        if (store.botOffChats.has(chatId)) continue;
        const ck = 'champion:' + dateKey + ':' + chatId;
        if (engageDone.has(ck)) continue;
        engageDone.add(ck);
        try {
          const pMap = await KV.loadPoints(chatId);
          const wk = weekKeyStr();
          let best = null;
          for (const [k, v] of pMap) {
            if (k === ownerNum() || k === '9779714313486') continue;
            if (v.week === wk && (v.weekP || 0) > 0 && (!best || v.weekP > best.v.weekP || (v.weekP === best.v.weekP && (v.p || 0) > (best.v.p || 0)))) best = { k, v };
          }
          if (best) {
            const dispK = store.lidToPhone.get(best.k) || best.k;
            await sock.sendMessage(chatId, {
              text: `👑 *HAFTA CHAMPION* 👑\n\nIs hafte ke sabse active member hain @${dispK} — *${best.v.weekP} points* ke saath! 🎉\nBadhai ho champion! Kal se naya hafta, nayi race — sabko mauka hai! 💪`,
              mentions: [dispK + '@s.whatsapp.net'],
            }).catch(() => {});
            console.log('👑 Hafta Champion elaan gaya:', chatId, dispK, best.v.weekP);
          } else {
            console.log('👑 Hafta Champion: is group me hafte ke points hi nahi mile — elaan nahi gaya:', chatId);
          }
        } catch (e) { console.log('champion fail:', e.message); }
      }
    }

    // ---- Banned-sticker auto re-add: BAND hai (2026-12-18), sirf penalty guard chalta hai ----
    await loadStickerReadd();
    await processStickerReadds(sock);
  } catch { /* scheduler kabhi rukna nahi chahiye */ }
}, 30000);

// ---------------- pairing web UI (Express) ----------------
// Bot init ko block nahi karta — saath me chalta hai.
const app = express();
app.use(express.json());

// Rate limit: /api/pair — 1 request per 30 sec per IP
const pairHits = new Map();
function pairRateOk(ip) {
  const last = pairHits.get(ip) || 0;
  const wait = 30000 - (Date.now() - last);
  if (wait > 0) return Math.ceil(wait / 1000);
  pairHits.set(ip, Date.now());
  return 0;
}

const PAGE_CSS = `
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0d0d10;color:#f2f2f2;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
.card{background:#16161b;border:1px solid #2a2a33;border-radius:18px;padding:28px 24px;max-width:430px;width:100%;box-shadow:0 10px 40px rgba(0,0,0,.55)}
.brand{text-align:center;margin-bottom:6px}
.brand h1{font-size:30px;background:linear-gradient(90deg,#ffd54a,#ff8f00);-webkit-background-clip:text;background-clip:text;color:transparent;letter-spacing:.5px}
.brand p{color:#9a9aa5;font-size:13px;margin-top:4px}
.status{display:inline-block;margin:14px 0 4px;padding:6px 16px;border-radius:999px;font-size:13px;font-weight:700}
.off{background:rgba(229,57,53,.15);color:#ff6b66;border:1px solid rgba(229,57,53,.4)}
.on{background:rgba(46,204,113,.15);color:#4be08a;border:1px solid rgba(46,204,113,.4)}
label{display:block;color:#b9b9c4;font-size:13px;margin:16px 0 6px}
input{width:100%;padding:13px 14px;border-radius:12px;border:1px solid #33333d;background:#0d0d10;color:#fff;font-size:17px;letter-spacing:1px}
input:focus{outline:none;border-color:#ffd54a}
button{width:100%;margin-top:14px;padding:14px;border:none;border-radius:12px;font-size:16px;font-weight:800;cursor:pointer;background:linear-gradient(90deg,#ffd54a,#ff8f00);color:#1a1a1a}
button:disabled{opacity:.45;cursor:wait}
button.ghost{background:#22222a;color:#ffd54a;border:1px solid #3a3a45;margin-top:10px}
.codebox{display:none;text-align:center;margin-top:18px;padding:20px 12px;border:1px dashed #ffd54a;border-radius:14px;background:rgba(255,213,74,.06)}
.codebox .code{font-size:38px;font-weight:900;letter-spacing:6px;color:#ffd54a;font-family:ui-monospace,Menlo,monospace}
.timer{margin-top:10px;height:8px;background:#26262e;border-radius:99px;overflow:hidden}
.timer i{display:block;height:100%;width:100%;background:linear-gradient(90deg,#4be08a,#ffd54a);transition:width 1s linear}
.tleft{color:#9a9aa5;font-size:12px;margin-top:6px}
.steps{margin-top:20px;background:#101014;border-radius:12px;padding:14px 16px;font-size:13.5px;line-height:1.9;color:#c9c9d4}
.steps b{color:#ffd54a}
.err{color:#ff6b66;font-size:13px;margin-top:10px;text-align:center;min-height:18px}
.stats{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:16px}
.stat{background:#101014;border:1px solid #26262e;border-radius:12px;padding:12px;text-align:center}
.stat .v{font-size:20px;font-weight:800;color:#ffd54a}
.stat .k{font-size:11.5px;color:#9a9aa5;margin-top:3px}
.foot{text-align:center;color:#55555f;font-size:11.5px;margin-top:18px}
.tabs{display:flex;gap:8px;margin:14px 0 4px}
.tab{flex:1;margin-top:0;padding:11px;background:#22222a;color:#b9b9c4;border:1px solid #33333d;font-size:14px;font-weight:700}
.tab.active{background:linear-gradient(90deg,#ffd54a,#ff8f00);color:#1a1a1a;border:none}
.qrbox{text-align:center;margin-top:16px;padding:18px 12px;border:1px dashed #ffd54a;border-radius:14px;background:rgba(255,213,74,.06)}
.qrbox img{width:240px;height:240px;border-radius:10px;background:#fff;padding:8px}
`;

function pairingPage() {
  const num = String(config.pairingNumber || '').replace(/\D/g, '');
  return `<!DOCTYPE html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>its Mahtab Bot — Pairing</title><style>${PAGE_CSS}</style></head><body>
<div class="card">
  <div class="brand"><h1>🤖 its Mahtab Bot</h1><p>WhatsApp se connect karo — 2 minute me live!</p></div>
  <div style="text-align:center"><span class="status off" id="connStatus">● Bot abhi connected nahi hai</span></div>
  <div class="tabs">
    <button class="tab active" id="tab-code" onclick="showTab('code')">🔑 Pairing Code</button>
    <button class="tab" id="tab-qr" onclick="showTab('qr')">📷 QR Code</button>
  </div>
  <div id="pane-code">
  <label>WhatsApp number (country code ke saath, bina +)</label>
  <input id="num" inputmode="numeric" value="${num}" placeholder="9779714313486">
  <button id="go" onclick="getCode()">🔑 Pairing Code Lao</button>
  <div class="err" id="err"></div>
  <div class="codebox" id="codebox">
    <div style="color:#9a9aa5;font-size:13px;margin-bottom:8px">Ye code WhatsApp me daalo:</div>
    <div class="code" id="code">--------</div>
    <div class="timer"><i id="bar"></i></div>
    <div class="tleft"><span id="tleft">60</span> second bache hain</div>
    <button class="ghost" id="retry" onclick="getCode()">🔄 Dobara code mangao</button>
  </div>
  </div>
  <div id="pane-qr" style="display:none">
    <div class="qrbox">
      <img id="qrimg" style="display:none" alt="WhatsApp QR code">
      <div class="tleft" id="qrmsg">QR load ho raha hai...</div>
      <button class="ghost" onclick="loadQR()">🔄 Naya QR lao</button>
    </div>
    <div class="steps" style="margin-top:14px">
      <b>📷 QR se connect karo:</b><br>
      1️⃣ WhatsApp kholo → <b>Linked devices</b><br>
      2️⃣ <b>Link a device</b> → QR scan karo ✅<br>
      <span style="color:#9a9aa5;font-size:12px">QR har ~20 second me badalta hai — jaldi scan karo!</span>
    </div>
  </div>
  <div class="steps">
    <b>📱 Code milne ke baad:</b><br>
    1️⃣ WhatsApp kholo → <b>Linked devices</b><br>
    2️⃣ <b>Link a device</b> → <b>Link with phone number</b><br>
    3️⃣ Upar wala code daalo — ho gaya! ✅
  </div>
  <div class="foot">Created BY its Mahtab</div>
</div>
<script>
var cdTimer=null;
function getCode(){
  var n=document.getElementById('num').value.replace(/\\D/g,'');
  var err=document.getElementById('err'), go=document.getElementById('go');
  err.textContent='';
  if(n.length<10){ err.textContent='⚠️ Sahi number daalo (country code ke saath)'; return; }
  go.disabled=true; go.textContent='⏳ Code mangaya ja raha hai...';
  fetch('/api/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({number:n})})
    .then(function(r){ return r.json().then(function(j){ return {s:r.status,j:j}; }); })
    .then(function(r){
      go.disabled=false; go.textContent='🔑 Pairing Code Lao';
      if(r.s!==200){ err.textContent='⚠️ '+(r.j.error||'Kuch gadbad ho gayi'); return; }
      document.getElementById('codebox').style.display='block';
      document.getElementById('code').textContent=r.j.code;
      startCountdown(60);
      document.getElementById('codebox').scrollIntoView({behavior:'smooth',block:'center'});
    })
    .catch(function(){ go.disabled=false; go.textContent='🔑 Pairing Code Lao'; err.textContent='⚠️ Server se baat nahi ho payi'; });
}
function startCountdown(sec){
  var bar=document.getElementById('bar'), tl=document.getElementById('tleft');
  if(cdTimer) clearInterval(cdTimer);
  var left=sec;
  bar.style.width='100%'; tl.textContent=left;
  cdTimer=setInterval(function(){
    left--;
    if(left<=0){ clearInterval(cdTimer); tl.textContent='0 — code expire! Dobara mangao 👆'; bar.style.width='0%'; return; }
    tl.textContent=left; bar.style.width=(left/sec*100)+'%';
  },1000);
}
function showTab(w){
  var pc=document.getElementById('pane-code'), pq=document.getElementById('pane-qr');
  var tc=document.getElementById('tab-code'), tq=document.getElementById('tab-qr');
  if(w==='qr'){ pc.style.display='none'; pq.style.display='block'; tc.classList.remove('active'); tq.classList.add('active'); loadQR(); startQRPoll(); }
  else { pq.style.display='none'; pc.style.display='block'; tq.classList.remove('active'); tc.classList.add('active'); stopQRPoll(); }
}
var qrPoll=null;
function startQRPoll(){ stopQRPoll(); qrPoll=setInterval(function(){ var pq=document.getElementById('pane-qr'); if(pq && pq.style.display!=='none') loadQR(true); },5000); }
function stopQRPoll(){ if(qrPoll){ clearInterval(qrPoll); qrPoll=null; } }
function loadQR(silent){
  var img=document.getElementById('qrimg'), msg=document.getElementById('qrmsg');
  fetch('/api/qr').then(function(r){ return r.json().then(function(j){ return {s:r.status,j:j}; }); })
  .then(function(r){
    if(r.s===200 && r.j.qr){ img.src=r.j.qr; img.style.display='inline-block'; msg.textContent='Scan karo — QR har ~20s me refresh hota hai'; }
    else if(!silent){ msg.textContent='⚠️ '+(r.j.error||'QR nahi mila'); }
  }).catch(function(){ if(!silent) msg.textContent='⚠️ Server se baat nahi ho payi'; });
}
// Connection status auto-refresh (har 8s): connect hote hi page khud dashboard me badal jayega,
// taaki "connected nahi hai" wala text stale na rahe.
setInterval(function(){
  fetch('/api/status').then(function(r){ return r.json(); })
  .then(function(j){
    if(j && j.connected){ location.reload(); }
    else { var s=document.getElementById('connStatus'); if(s){ s.className='status off'; s.textContent='● Bot abhi connected nahi hai'; } }
  }).catch(function(){});
},8000);
</script></body></html>`;
}

function dashboardPage() {
  return `<!DOCTYPE html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>its Mahtab Bot — Online</title><style>${PAGE_CSS}</style></head><body>
<div class="card">
  <div class="brand"><h1>🤖 its Mahtab Bot</h1><p>WhatsApp media downloader + 300+ commands</p></div>
  <div style="text-align:center"><span class="status on">● Bot Online ✓</span></div>
  <div class="stats">
    <div class="stat"><div class="v">${allCommands.length}</div><div class="k">Total Commands</div></div>
    <div class="stat"><div class="v">${fmtUptime()}</div><div class="k">Uptime</div></div>
    <div class="stat"><div class="v">${config.prefix}</div><div class="k">Prefix</div></div>
    <div class="stat"><div class="v" style="font-size:15px">${maskNum(config.ownerNumber)}</div><div class="k">Owner</div></div>
  </div>
  <div class="steps">💡 Kisi bhi chat me <b>${config.prefix}menu</b> likho — saare commands ki list aa jayegi.<br>📥 Media download: <b>${config.prefix}dl &lt;link&gt;</b></div>
  <div class="foot">Created BY its Mahtab</div>
</div></body></html>`;
}

app.get('/', (req, res) => {
  res.send(isConnected ? dashboardPage() : pairingPage());
});

app.get('/health', (req, res) => res.status(200).send('OK'));

// Connection status (pairing page auto-refresh ke liye)
app.get('/api/status', (req, res) => res.json({ connected: isConnected }));

// QR code as PNG data URL (pairing page ka QR tab) — har ~20s me naya QR aata hai
app.get('/api/qr', async (req, res) => {
  try {
    if (isConnected) return res.status(409).json({ error: 'Bot pehle se connected hai! 🎉' });
    if (!latestQR || Date.now() - latestQRAt > 90000)
      return res.status(404).json({ error: 'QR abhi taiyaar nahi — 5 second ruk ke retry karo.' });
    const dataUrl = await QRCode.toDataURL(latestQR, { width: 280, margin: 1 });
    return res.json({ qr: dataUrl });
  } catch (e) {
    return res.status(500).json({ error: 'QR ban nahi paya.' });
  }
});

app.post('/api/pair', async (req, res) => {
  try {
    const wait = pairRateOk(req.ip);
    if (wait > 0) return res.status(429).json({ error: `${wait}s ruk ke dobara try karo.` });
    if (isConnected) return res.status(409).json({ error: 'Bot pehle se connected hai! 🎉' });
    if (!currentSock) return res.status(503).json({ error: 'Bot abhi start ho raha hai, 10 second ruk ke retry karo.' });
    const number = String(req.body?.number || '').replace(/\D/g, '');
    if (number.length < 10) return res.status(400).json({ error: 'Sahi number daalo (country code ke saath).' });
    const code = await currentSock.requestPairingCode(number);
    console.log(`🔑 Pairing code web UI se manga gaya (${maskNum(number)}): ${code}`);
    return res.json({ code });
  } catch (e) {
    console.log('pair api err:', e.message);
    return res.status(500).json({ error: 'Pairing code nahi mil paya — 1 minute ruk ke dobara try karo.' });
  }
});

const WEB_PORT = process.env.PORT || 3000;
app.listen(WEB_PORT, () => console.log(`🌐 Pairing UI live: http://localhost:${WEB_PORT}`));
