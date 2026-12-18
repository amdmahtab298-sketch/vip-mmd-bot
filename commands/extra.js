// Extras — crowd-pleaser features: autosticker, view-once saver, auto-react, status saver.
const { apiGetBuffer } = require('../lib/api');
const H = require('../lib/helpers');
const config = require('../config');

// View-once reveal — EK hi rasta .vv aur .viewonce dono ke liye.
// Chaaron type reveal hote hain: photo, video, voice, text (user ka order
// 2026-12-11). Reveal GROUP me hi hota hai — purana system wapas (user ka
// order 2026-12-11; 2026-12-03 wala DM-only system khatam).
// Pehla rasta hamesha capture hai (store.voCaptures): bot view-once ko
// aate hi pakad kar media buffer/text rakh leta hai, kyunki quoted copy
// me WhatsApp download wali jaankari hata deta hai aur khulne ke baad
// server se media bhi hat sakta hai. Capture adhoora ho to asal message /
// quoted copy se download ki koshish backup hai.
async function revealViewOnce(ctx) {
  try {
    const inner = H.unwrap(ctx.msg);
    const c = inner?.extendedTextMessage?.contextInfo || inner?.imageMessage?.contextInfo || inner?.videoMessage?.contextInfo || inner?.audioMessage?.contextInfo;
    const stanzaId = c?.stanzaId || null;
    let senderPart = c?.participant || null;
    let capEntry = stanzaId && ctx.store && ctx.store.voCaptures ? ctx.store.voCaptures.get(stanzaId) : null;
    if (!capEntry) {
      console.log('vv: capture MISS — stanzaId', stanzaId);
      // Backup pehchan: stanzaId na mile (kabhi-kabhi ID ka roop badal jata
      // hai) to usi bhejne wale ka sabse taaza capture (30 min ke andar)
      // utha lo — .vv usi ke view-once par hua hoga.
      if (senderPart && ctx.store && ctx.store.voCaptures) {
        const wantDigits = String(senderPart).replace(/\D/g, '');
        const wantPhone = String(senderPart).endsWith('@lid') ? (ctx.store.lidToPhone.get(wantDigits) || '') : wantDigits;
        let best = null;
        for (const e of ctx.store.voCaptures.values()) {
          if (!e || !e.msg || !e.msg.key) continue;
          if (e.msg.key.remoteJid !== ctx.chatId) continue;
          if (Date.now() - e.at > 2 * 60 * 60 * 1000) continue; // 2 ghante tak ka capture chalega (2026-12-18)
          const p = String(e.msg.key.participant || '');
          const pDigits = p.replace(/\D/g, '');
          const pPhone = p.endsWith('@lid') ? (ctx.store.lidToPhone.get(pDigits) || '') : pDigits;
          const same = (wantDigits && pDigits === wantDigits) || (wantPhone && pPhone && pPhone === wantPhone);
          if (same && (!best || e.at > best.at)) best = e;
        }
        if (best) { capEntry = best; console.log('vv: sender-fallback capture mila — stanzaId', stanzaId); }
      }
    }
    let mtype = capEntry?.mtype || null;
    let buf = capEntry?.buf || null;
    let vtext = capEntry?.vtext || null;
    const mime = capEntry?.mime || null;
    if (capEntry?.msg?.key?.participant) senderPart = capEntry.msg.key.participant;
    // Capture adhoora hai (type/buffer/text nahi) to backup rasta
    if (!mtype || (mtype === 'text' && !vtext) || (mtype !== 'text' && !buf)) {
      const srcMsg = capEntry?.msg || null;
      const srcInner = srcMsg ? (H.unwrap(srcMsg) || {}) : (H.getQuotedMessage(ctx.msg) || {});
      if (!mtype) mtype = H.mediaType(srcInner) || ((srcInner.conversation || srcInner.extendedTextMessage?.text) ? 'text' : null);
      if (mtype === 'text' && !vtext) vtext = srcInner.conversation || srcInner.extendedTextMessage?.text || null;
      if (mtype && mtype !== 'text' && !buf) {
        if (srcMsg) {
          buf = await H.downloadRaw(ctx.sock, srcMsg);
          if (!buf) buf = await H.downloadRaw(ctx.sock, { key: srcMsg.key, message: srcInner });
        } else if (stanzaId) {
          const qkey = { remoteJid: ctx.chatId, id: stanzaId, participant: c.participant, fromMe: false };
          buf = await H.downloadRaw(ctx.sock, { key: qkey, message: srcInner });
        }
        if (!buf) console.log('vv: download fail — stanzaId', stanzaId, 'type', mtype);
      }
    }
    if (!mtype) return ctx.reply('👁️ Kisi view-once photo/video/voice/text pe reply karke .vv likho.');
    let senderLine = '';
    if (ctx.chatId.endsWith('@g.us') && senderPart) {
      let num = String(senderPart).replace(/\D/g, '');
      if (String(senderPart).endsWith('@lid')) num = (ctx.store.lidToPhone.get(num) || '');
      if (num) senderLine = `\n📤 Bhejne wala: +${num}`;
    }
    // Reveal yahin, isi chat/group me (purana system)
    if (mtype === 'text') {
      if (!vtext) return ctx.reply('❌ View-once text nahi mil paya.');
      return ctx.reply(`👁️ *View-once text reveal!*${senderLine}\n\n${vtext}`);
    }
    if (!buf) return ctx.reply('❌ Ye view-once bot ke pakad me nahi aaya — shayad bot ke online hone se pehle bheja gaya tha, isliye ab ye khul nahi payega. Ek NAYA view-once bhej kar us par .vv try karo, wo pakka reveal hoga.');
    const cap = `👁️ View-once revealed!${senderLine}`;
    if (mtype === 'image') await H.sendImage(ctx.sock, ctx.chatId, buf, cap, ctx.msg);
    else if (mtype === 'video') await H.sendVideo(ctx.sock, ctx.chatId, buf, cap, ctx.msg);
    else if (mtype === 'audio') {
      await ctx.sock.sendMessage(ctx.chatId, { audio: buf, mimetype: mime || 'audio/ogg; codecs=opus', ptt: true }, { quoted: ctx.msg });
      await ctx.reply(`👁️ View-once voice reveal!${senderLine}`);
    }
  } catch (e) { console.log('vv err:', e.message); ctx.reply('❌ Kuch gadbad ho gayi.'); }
}

const onOff = (set, chatId, arg) => {
  if (arg === 'on') { set.add(chatId); return 'ON'; }
  if (arg === 'off') { set.delete(chatId); return 'OFF'; }
  return null;
};

// ---- Kahani game ke banks (shuruaati lines + titles) ----
const KAHANI_OPENINGS = [
  'Ek tha Raja... jo roz Shorts banata tha, lekin views hi nahi aate the.',
  'Ek chhote se gaon me ek ladka rehta tha — uske paas sirf ek phone tha aur ek bohot bada sapna.',
  'Aadhi raat ko Bunty ke phone par ek ajeeb sa notification aaya, aur phir jo hua...',
  'Ek baar ek billi ne socha — bohot ho gaya, ab main hi is ghar ki malik hoon.',
  'Sharma ji ke bete ne subah uth kar aaina dekha aur zor se chillaya...',
  'Ek auto wala tha, jo har savari ko ek raaz ki baat batata tha.',
  'Chand par rehne wale ek chuhe ne dharti par aane ka faisla kiya.',
  'Ek din group ke sabse chup rehne wale member ne achanak ek message bheja...',
  'Purani haweli ke band darwaze ke peeche se roz raat ko hasne ki awaaz aati thi.',
  'Ek machhli ne talab se bahar jhank kar dekha aur boli — ye duniya to bohot badi hai!',
];
const KAHANI_TITLES = [
  'Maha Pagal Kahani', 'Kahani Kuch Pagalon Ki', 'Adhoori Kahani, Poori Masti',
  'Wah! Kya Kahani Hai', 'Kahani Me Twist Hi Twist', 'Group Ki Maha Rachna',
  'Ek Thi Pagalpanti', 'Sau Chuhe Kha Kar Billi Chali Haj Ko',
];

module.exports = [
  {
    name: 'autosticker', aliases: [], category: 'Extras',
    desc: 'Is chat me har photo auto-sticker ban jayegi (on/off)',
    usage: '.autosticker on',
    run: async (ctx) => {
      const r = onOff(ctx.store.autostickerChats, ctx.chatId, (ctx.args[0] || '').toLowerCase());
      if (!r) return ctx.reply('💡 Usage: .autosticker on / off');
      ctx.reply(r === 'ON' ? '✨ Auto-sticker ON! Ab har photo sticker ban jayegi.' : '✨ Auto-sticker OFF.');
    },
  },
  {
    name: 'ason', aliases: [], category: 'Extras',
    desc: 'Auto-sticker ON (shortcut)', usage: '.ason',
    run: async (ctx) => { ctx.store.autostickerChats.add(ctx.chatId); ctx.reply('✨ Auto-sticker ON!'); },
  },
  {
    name: 'asoff', aliases: [], category: 'Extras',
    desc: 'Auto-sticker OFF (shortcut)', usage: '.asoff',
    run: async (ctx) => { ctx.store.autostickerChats.delete(ctx.chatId); ctx.reply('✨ Auto-sticker OFF.'); },
  },
  {
    name: 'vv', aliases: [], category: 'Extras',
    desc: 'View-once photo/video khol ke owner ke DM me bhejo (group me nahi jata)',
    usage: '.vv (view-once pe reply karke)',
    run: async (ctx) => { await revealViewOnce(ctx); },
  },
  {
    name: 'viewonce', aliases: [], category: 'Extras',
    desc: 'View-once reveal (vv jaisa) — media owner ke DM me jata hai', usage: '.viewonce (view-once pe reply karke)',
    run: async (ctx) => { await revealViewOnce(ctx); },
  },
  {
    name: 'kahani', aliases: ['story'], category: 'Extras',
    desc: 'Group kahani game — sab mil kar ek pagal kahani banao', usage: '.kahani (shuru) | .kahani end (khatm)',
    groupOnly: true,
    run: async (ctx) => {
      const { chatId, store, sender, reply } = ctx;
      const arg = (ctx.args[0] || '').toLowerCase();
      let game = store.kahaniGames.get(chatId);
      if (game && Date.now() - game.lastAt > 15 * 60 * 1000) { store.kahaniGames.delete(chatId); game = null; }
      if (arg === 'end' || arg === 'stop' || arg === 'band') {
        if (!game) return reply('📖 Abhi koi kahani chal hi nahi rahi. Shuru karne ke liye: .kahani');
        if (game.lines.length < 3) return reply('📖 Kahani abhi bohot chhoti hai — kam se kam 2 member-lines to hone do, phir end karna!');
        const mine = sender === game.startedBy;
        const owner = String(sender).replace(/\D/g, '') === config.ownerNumber;
        const admin = mine || owner ? false : await H.isGroupAdmin(ctx.sock, chatId, sender).catch(() => false);
        if (!mine && !owner && !admin) return reply('📖 Kahani wahi khatm kar sakta hai jisne shuru ki thi, ya koi admin. Tum apni line jodte raho! ✍️');
        store.kahaniGames.delete(chatId);
        return reply(H.formatKahani(game));
      }
      if (game) {
        return reply(`📖 Kahani pehle se chal rahi hai! Abhi tak *${game.lines.length - 1}* lines jud chuki hain — 15 par poori hogi.\n✍️ Line jodne ke liye bas *aam message* likho (command nahi).\n⏹️ Khatm karne ke liye: .kahani end`);
      }
      const opening = KAHANI_OPENINGS[Math.floor(Math.random() * KAHANI_OPENINGS.length)];
      const title = KAHANI_TITLES[Math.floor(Math.random() * KAHANI_TITLES.length)];
      store.kahaniGames.set(chatId, { title, lines: [{ name: '🤖 Bot', text: opening }], startedBy: sender, lastAt: Date.now() });
      return reply(`📖 *KAHANI GAME SHURU!* 🎉\n\nPehli line:\n_"${opening}"_\n\nAb tum sab ki baari — *har koi ek-ek line jodega*, kahani aage badhti jayegi!\n✍️ Line jodne ke liye bas *aam message* likho (koi command nahi)\n🏁 *15 lines* ke baad main poori kahani ek saath sunaoonga\n⏹️ Beech me rokna ho to: .kahani end\n\nTo ho jaye shuru — dusri line koun jodega? 😄`);
    },
  },
  {
    name: 'save', aliases: [], category: 'Extras',
    desc: 'Quoted photo/video ko document (file) bana ke save karo — status saver jaisa',
    usage: '.save (photo/video pe reply karke)',
    run: async (ctx) => {
      try {
        const qm = (await H.getQuotedBuffer(ctx.sock, ctx.msg)) || (await H.getMediaBuffer(ctx.sock, ctx.msg));
        if (!qm || (qm.mtype !== 'image' && qm.mtype !== 'video'))
          return ctx.reply('💾 Kisi photo/video pe reply karke .save likho.');
        const ext = qm.mtype === 'video' ? 'mp4' : 'jpg';
        await H.sendDoc(ctx.sock, ctx.chatId, qm.buffer, `saved-media.${ext}`, qm.mtype === 'video' ? 'video/mp4' : 'image/jpeg', ctx.msg, '💾 Save ho gaya!');
      } catch { ctx.reply('❌ Save nahi ho paya.'); }
    },
  },
  {
    name: 'savestatus', aliases: [], category: 'Extras',
    desc: 'Status saver — quoted media file bana ke bhejo', usage: '.savestatus (media pe reply karke)',
    run: async (ctx) => {
      try {
        const qm = (await H.getQuotedBuffer(ctx.sock, ctx.msg)) || (await H.getMediaBuffer(ctx.sock, ctx.msg));
        if (!qm || (qm.mtype !== 'image' && qm.mtype !== 'video'))
          return ctx.reply('💾 Kisi photo/video pe reply karke .savestatus likho.');
        const ext = qm.mtype === 'video' ? 'mp4' : 'jpg';
        await H.sendDoc(ctx.sock, ctx.chatId, qm.buffer, `status.${ext}`, qm.mtype === 'video' ? 'video/mp4' : 'image/jpeg', ctx.msg, '💾 Status save ho gaya!');
      } catch { ctx.reply('❌ Save nahi ho paya.'); }
    },
  },
  {
    name: 'autoreact', aliases: [], category: 'Extras',
    desc: 'Har command par auto emoji react (on/off)', usage: '.autoreact on',
    run: async (ctx) => {
      const r = onOff(ctx.store.autoreactChats, ctx.chatId, (ctx.args[0] || '').toLowerCase());
      if (!r) return ctx.reply('💡 Usage: .autoreact on / off');
      ctx.reply(r === 'ON' ? '⚡ Auto-react ON! Ab har command par react aayega.' : '⚡ Auto-react OFF.');
    },
  },
  {
    name: 'aron', aliases: [], category: 'Extras',
    desc: 'Auto-react ON (shortcut)', usage: '.aron',
    run: async (ctx) => { ctx.store.autoreactChats.add(ctx.chatId); ctx.reply('⚡ Auto-react ON!'); },
  },
  {
    name: 'aroff', aliases: [], category: 'Extras',
    desc: 'Auto-react OFF (shortcut)', usage: '.aroff',
    run: async (ctx) => { ctx.store.autoreactChats.delete(ctx.chatId); ctx.reply('⚡ Auto-react OFF.'); },
  },
  {
    name: 'react', aliases: [], category: 'Extras',
    desc: 'Kisi message pe emoji react karo', usage: '.react ❤️ (message pe reply karke)',
    run: async (ctx) => {
      try {
        const emoji = ctx.args[0] || '❤️';
        const inner = H.unwrap(ctx.msg);
        const c = inner?.extendedTextMessage?.contextInfo || inner?.imageMessage?.contextInfo || inner?.videoMessage?.contextInfo;
        let key = ctx.msg.key;
        if (c?.stanzaId) {
          key = { remoteJid: ctx.chatId, id: c.stanzaId, participant: c.participant, fromMe: false };
        }
        await ctx.sock.sendMessage(ctx.chatId, { react: { text: emoji, key } });
      } catch { ctx.reply('❌ React nahi ho paya.'); }
    },
  },
  {
    name: 'getpp', aliases: [], category: 'Extras',
    desc: 'Kisi ki profile photo nikalo', usage: '.getpp (reply/tag ya khud)',
    run: async (ctx) => {
      try {
        const target = H.getMentioned(ctx.msg)[0] || H.getQuotedSender(ctx.msg) || ctx.sender;
        const url = await ctx.sock.profilePictureUrl(target, 'image').catch(() => null);
        if (!url) return ctx.reply('🖼️ DP nahi mili (private hai ya set nahi hai).');
        const buf = await apiGetBuffer(url);
        if (!buf) return ctx.reply('🖼️ DP download nahi ho payi.');
        await H.sendImage(ctx.sock, ctx.chatId, buf, '🖼️ Profile photo', ctx.msg);
      } catch { ctx.reply('❌ Kuch gadbad ho gayi.'); }
    },
  },
];
