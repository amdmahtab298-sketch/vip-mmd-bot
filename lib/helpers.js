// Baileys helper functions — media send/download, admin checks, mentions.
const { downloadMediaMessage, jidNormalizedUser } = require('@whiskeysockets/baileys');
const pino = require('pino');
const crypto = require('crypto');

const log = pino({ level: 'silent' });
const norm = (jid = '') => {
  try { return jidNormalizedUser(jid); } catch { return String(jid); }
};
const num = (jid = '') => norm(jid).split('@')[0].replace(/\D/g, '');

const MB60 = 60 * 1024 * 1024;

// ---------- sending ----------
async function sendText(sock, chatId, text, msg) {
  const body = { text: String(text).slice(0, 60000) };
  if (!msg) return sock.sendMessage(chatId, body);
  // Quoted reply fail ho jaye (LID/append message par kabhi hota hai) to
  // bina quote ke bhej do — jawab rukna nahi chahiye (2026-11-27 fix).
  try { return await sock.sendMessage(chatId, body, { quoted: msg }); }
  catch (e) { return sock.sendMessage(chatId, body); }
}

// >60MB -> document, else video message
async function sendVideo(sock, chatId, buffer, caption = '', msg, filename = 'video.mp4') {
  const opts = msg ? { quoted: msg } : {};
  if (buffer.length > MB60) {
    return sock.sendMessage(chatId, { document: buffer, fileName: filename, mimetype: 'video/mp4', caption }, opts);
  }
  return sock.sendMessage(chatId, { video: buffer, caption, fileName: filename }, opts);
}
async function sendImage(sock, chatId, buffer, caption = '', msg) {
  return sock.sendMessage(chatId, { image: buffer, caption }, msg ? { quoted: msg } : {});
}
async function sendAudio(sock, chatId, buffer, msg, ptt = false) {
  return sock.sendMessage(chatId, { audio: buffer, mimetype: 'audio/mpeg', ptt }, msg ? { quoted: msg } : {});
}
async function sendPtt(sock, chatId, buffer, msg) {
  return sendAudio(sock, chatId, buffer, msg, true);
}
async function sendDoc(sock, chatId, buffer, filename, mimetype = 'application/octet-stream', msg, caption = '') {
  return sock.sendMessage(chatId, { document: buffer, fileName: filename, mimetype, caption }, msg ? { quoted: msg } : {});
}
async function sendSticker(sock, chatId, buffer, msg) {
  return sock.sendMessage(chatId, { sticker: buffer }, msg ? { quoted: msg } : {});
}
async function react(sock, chatId, msg, emoji) {
  try { await sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }); }
  catch {
    try { await new Promise((r) => setTimeout(r, 600)); await sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }); } catch { /* ignore */ }
  }
}

// ---------- message inspection ----------
// Ek message-content ko saare wrappers se kholo — ephemeral, view-once
// (V1 / V2 / V2Extension — WhatsApp ne 2025-26 me view-once ko
// viewOnceMessageV2Extension me bhejna shuru kiya, purana code use
// pehchan hi nahi pata tha), aur document-with-caption. Nesting ke liye
// 4 baar tak loop.
function unwrapContent(m) {
  let cur = m;
  for (let i = 0; i < 4 && cur && typeof cur === 'object'; i++) {
    const nxt = cur.ephemeralMessage?.message || cur.viewOnceMessage?.message ||
      cur.viewOnceMessageV2?.message || cur.viewOnceMessageV2Extension?.message ||
      cur.documentMessageWithCaptionMessage?.message ||
      cur.audioStickerMessage?.message || cur.lottieStickerMessage?.message;
    if (!nxt) break;
    cur = nxt;
  }
  return cur || null;
}

function unwrap(msg) {
  if (!msg || !msg.message) return null;
  return unwrapContent(msg.message);
}

function mediaType(m) {
  if (!m) return null;
  if (m.imageMessage) return 'image';
  if (m.videoMessage) return 'video';
  if (m.stickerMessage) return 'sticker';
  if (m.audioMessage) return 'audio';
  if (m.documentMessage) return 'document';
  return null;
}

function getQuotedMessage(msg) {
  const inner = unwrap(msg);
  if (!inner) return null;
  const ctx = inner.extendedTextMessage?.contextInfo || inner.imageMessage?.contextInfo || inner.videoMessage?.contextInfo;
  const q = ctx?.quotedMessage;
  if (!q) return null;
  return unwrapContent(q);
}

function getQuotedSender(msg) {
  const inner = unwrap(msg);
  const ctx = inner?.extendedTextMessage?.contextInfo || inner?.imageMessage?.contextInfo || inner?.videoMessage?.contextInfo;
  return ctx?.participant || null;
}

function getMentioned(msg) {
  const inner = unwrap(msg);
  const ctx = inner?.extendedTextMessage?.contextInfo || inner?.imageMessage?.contextInfo || inner?.videoMessage?.contextInfo;
  return ctx?.mentionedJid || [];
}

async function downloadRaw(sock, msgLike) {
  try {
    return await downloadMediaMessage(msgLike, 'buffer', {}, { logger: log, reuploadRequest: sock.updateMediaMessage });
  } catch (e) {
    console.log('downloadRaw fail:', (e && e.message) || e);
    return null;
  }
}

// Quoted message ka media download karo
async function getQuotedBuffer(sock, msg) {
  try {
    const qm = getQuotedMessage(msg);
    if (!qm) return null;
    const mtype = mediaType(qm);
    if (!mtype) return null;
    const buffer = await downloadRaw(sock, { key: msg.key, message: qm });
    return buffer ? { buffer, mtype } : null;
  } catch {
    return null;
  }
}

// Message ke apne media (image/video with caption) ko download karo
async function getMediaBuffer(sock, msg) {
  try {
    const inner = unwrap(msg);
    const mtype = mediaType(inner);
    if (!mtype) return null;
    const buffer = await downloadRaw(sock, msg);
    return buffer ? { buffer, mtype } : null;
  } catch {
    return null;
  }
}

// Quoted message delete karo (bot admin hona chahiye)
async function deleteQuoted(sock, msg) {
  try {
    const inner = unwrap(msg);
    const ctx = inner?.extendedTextMessage?.contextInfo || inner?.imageMessage?.contextInfo || inner?.videoMessage?.contextInfo;
    const stanzaId = ctx?.stanzaId;
    const participant = ctx?.participant;
    if (!stanzaId) return false;
    await sock.sendMessage(msg.key.remoteJid, {
      delete: { remoteJid: msg.key.remoteJid, fromMe: false, id: stanzaId, participant },
    });
    return true;
  } catch {
    return false;
  }
}

// ---------- sticker helpers ----------
// Sticker ki pehchan = uski file ka SHA-256. WhatsApp har sticker message me
// fileSha256 deta hai — wahi sticker dobara aaye to hash bhi wahi hoga.
// fileSha256 har jagah ek roop me nahi aata: live message me bytes,
// quoted/JSON roop me base64 string ya {data:[...]} ho sakta hai. Pehle
// string ko utf8 samajh kar hex ban jata tha — hash kabhi match hi nahi
// hota tha (2026-12-20 fix). Ab har roop ek hi hex me badalta hai.
function sha256Hex(v) {
  try {
    if (!v) return null;
    if (typeof v === 'string') {
      const b = Buffer.from(v, 'base64');
      return b.length === 32 ? b.toString('hex') : null;
    }
    if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
    if (Array.isArray(v)) return Buffer.from(v).toString('hex');
    if (Array.isArray(v.data)) return Buffer.from(v.data).toString('hex');
  } catch { /* ignore */ }
  return null;
}
function stickerHashFromContent(content) {
  try {
    const st = content?.stickerMessage;
    if (st?.fileSha256) return sha256Hex(st.fileSha256);
  } catch { /* ignore */ }
  return null;
}

async function stickerHash(sock, msg) {
  const fromMeta = stickerHashFromContent(unwrap(msg));
  if (fromMeta) return fromMeta;
  try {
    const buf = await downloadRaw(sock, msg);
    return buf ? crypto.createHash('sha256').update(buf).digest('hex') : null;
  } catch { return null; }
}

// ---------- group helpers ----------
// Group metadata CACHE (60s): pehle har message par network se fresh metadata
// aata tha — sticker/gaali flood me yahi sabse badi deri aur slip ki jad thi.
// Ab ek fetch 60s tak sab ke kaam aayegi; saath wali calls ek hi fetch sajha karti hain.
const _metaCache = new Map(); // chatId -> { at, data, promise }
async function groupMeta(sock, chatId) {
  const now = Date.now();
  const hit = _metaCache.get(chatId);
  if (hit && hit.data && now - hit.at < 60000) return hit.data;
  if (hit && hit.promise) return hit.promise;
  const promise = (async () => {
    try {
      // HARD TIMEOUT 20s: Baileys v7 me groupMetadata query kabhi latak jati
      // hai (na jawab, na error) — bina timeout ke cached promise hamesha ke
      // liye latka rehta tha aur group ke saare admin/guard check mar jate
      // the (2026-11-27 ki group-khamoshi ki jad). Timeout par purana data ya
      // null milega aur cache saaf hoga, taaki agli call fresh try kare.
      const md = await Promise.race([
        sock.groupMetadata(chatId),
        new Promise((_, rej) => setTimeout(() => rej(new Error('groupMetadata timeout')), 20000)),
      ]);
      _metaCache.set(chatId, { at: Date.now(), data: md });
      return md;
    } catch {
      const stale = _metaCache.get(chatId);
      if (!stale || !stale.data) _metaCache.delete(chatId);
      return stale && stale.data ? stale.data : null;
    }
  })();
  _metaCache.set(chatId, { at: now, data: hit && hit.data, promise });
  return promise;
}

async function isGroupAdmin(sock, chatId, jid) {
  const md = await groupMeta(sock, chatId);
  if (!md) return false;
  // LID zamana: ek hi bande ki entry metadata me id (LID ya number), phoneNumber
  // aur lid — teeno roop me mil sakti hai. Jo roop mile, usi se match karo.
  // 'admin' (aam admin) aur 'superadmin' (group banane wala) DONO valid hain.
  const wantNorm = norm(jid);
  const wantNum = num(jid);
  return md.participants.some((p) => {
    if (!(p.admin === 'admin' || p.admin === 'superadmin')) return false;
    return [p.id, p.phoneNumber, p.jid, p.lid].filter(Boolean)
      .some((c) => norm(c) === wantNorm || (wantNum && num(c) === wantNum));
  });
}

async function isBotAdmin(sock, chatId) {
  try {
    if (await isGroupAdmin(sock, chatId, sock.user.id)) return true;
    if (sock.user && sock.user.lid) return await isGroupAdmin(sock, chatId, sock.user.lid);
    return false;
  } catch { return false; }
}

// Kisi AUR ke message ko delete-for-everyone karo (bot ka group admin hona zaroori).
// Bande ki DONO pehchan-roop (participant aur participantAlt) ek-ek karke try hote
// hain — kaun sa asli number hai ye maan ke nahi chalte, jo server maan le wahi sahi.
async function deleteMessageForEveryone(sock, msg) {
  const chatId = msg.key.remoteJid;
  const forms = [];
  if (msg.key.participantAlt) forms.push(msg.key.participantAlt);
  if (msg.key.participant && msg.key.participant !== msg.key.participantAlt) forms.push(msg.key.participant);
  if (!forms.length) forms.push(null);
  let lastErr = null;
  // Teen chakkar, badhte hue gap ke saath (0.7s -> 1.8s): bulk delete ke time
  // WhatsApp aarzi rate-limit lagata hai — chhota retry use paar nahi kar pata
  // tha, isiliye kuch message bach jate the. Ye lamba retry wahi rok paar karta hai.
  const gaps = [700, 1800];
  for (let attempt = 1; attempt <= 3; attempt++) {
    for (const participant of forms) {
      try {
        const key = { remoteJid: chatId, fromMe: false, id: msg.key.id };
        if (participant) key.participant = participant;
        await sock.sendMessage(chatId, { delete: key });
        return true;
      } catch (e) { lastErr = e; }
    }
    if (attempt <= gaps.length) await new Promise((r) => setTimeout(r, gaps[attempt - 1]));
  }
  if (lastErr) console.log('🗑️ delete fail:', (lastErr && lastErr.message) || lastErr);
  return false;
}

async function getGroupMembers(sock, chatId) {
  const md = await groupMeta(sock, chatId);
  return md ? md.participants.map((p) => p.id) : [];
}

async function groupInviteCode(sock, chatId) {
  try { return await sock.groupInviteCode(chatId); } catch { return null; }
}

// EK HI pehchan-resolver — points, ginati, saza, display sab yahi se chalega.
// WhatsApp ek hi bande ko do roop me bhejta hai: asli number (@s.whatsapp.net)
// aur chhupi hui LID (@lid, uske digits number NAHI hote — wahi 'galat country
// code' banke dikhte the). Muhim baat: number kabhi participant me aata hai,
// kabhi participantAlt me — 'alt matlab asli number' wala purana andaz kuch
// groups me ulta pad gaya (alt me hi LID aa rahi thi). Isliye dono ko unke
// ROOP se pehchano, naam se nahi.
function pointsKeyFor(msg, sender, lidToPhone) {
  const dig = (s) => String(s || '').replace(/\D/g, '');
  const jidDig = (j) => String(j).split('@')[0].split(':')[0].replace(/\D/g, ''); // ':device' wala hissa hata ke
  const altRaw = (msg && msg.key && msg.key.participantAlt) || '';
  const sRaw = String(sender || '');
  let phone = '';
  let lidDigits = '';
  for (const j of [sRaw, altRaw]) {
    if (!j) continue;
    if (j.endsWith('@lid')) lidDigits = jidDig(j);
    else if (j.endsWith('@s.whatsapp.net') && !phone) phone = jidDig(j);
  }
  if (phone) return { key: phone, lidDigits, phone };
  if (lidDigits) {
    const mapped = lidToPhone && lidToPhone.get(lidDigits);
    return { key: mapped || '', lidDigits, phone: '' };
  }
  return { key: dig(sRaw), lidDigits: '', phone: '' };
}

// Asli user-content message hai ya nahi? (text/sticker/photo/video/voice/
// document/contact/location/poll aadi = haan; reaction/protocol/system type
// ke nakli "message" = nahi.) Auto-reaction jaise features ke liye.
function isContentMessage(msg, text) {
  if (!msg || !msg.message) return false;
  const raw = msg.message;
  const m = unwrapContent(raw) || raw;
  if (!m) return false;
  // Sirf system-type message chhodo — baaki HAR asli message par react hoga
  // (2026-12-24 fix: pehle kuch type list se bahar the, un par react nahi
  // lagta tha; user ki shikayat: saare message par react nahi de raha)
  if (m.reactionMessage || m.protocolMessage || m.senderKeyDistributionMessage ||
      m.pollUpdateMessage || m.keepInChatMessage || m.pinInChatMessage ||
      m.messageHistoryBundle || m.historySyncNotification) return false;
  return Object.keys(m).length > 0;
}

// Kahani game ki poori kahani ko ek saath post karne layak text me badlo
function formatKahani(game) {
  const lines = (game && game.lines) || [];
  let out = `📖 *${(game && game.title) || 'Maha Pagal Kahani'}* 📖\n_Group ke ${Math.max(0, lines.length - 1)} lekhakon ki maha-rachna:_\n`;
  lines.forEach((l, i) => { out += `\n${i + 1}. *${l.name}* — ${l.text}`; });
  out += `\n\n🏁 *THE END* — kaisi lagi kahani? 😂 Ek aur round ke liye: .kahani`;
  return out;
}

module.exports = {
  norm, num, pointsKeyFor,
  sendText, sendVideo, sendImage, sendAudio, sendPtt, sendDoc, sendSticker, react,
  unwrap, unwrapContent, mediaType, getQuotedMessage, getQuotedSender, getMentioned,
  downloadRaw, getQuotedBuffer, getMediaBuffer, deleteQuoted, formatKahani, isContentMessage,
  groupMeta, isGroupAdmin, isBotAdmin, getGroupMembers, groupInviteCode, deleteMessageForEveryone,
  stickerHash, stickerHashFromContent,
};
