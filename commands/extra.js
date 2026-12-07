// Extras — crowd-pleaser features: autosticker, view-once saver, auto-react, status saver.
const { apiGetBuffer } = require('../lib/api');
const H = require('../lib/helpers');
const config = require('../config');

// View-once reveal — EK hi rasta .vv aur .viewonce dono ke liye.
// (1) Download hamesha ASLI quoted message ki key se hota hai — purana code
//     .vv command wali key bhejta tha, isiliye download fail ho jata tha.
// (2) Media SIRF owner ke apne number ke DM me jata hai — group me publicly
//     bhejne wala system khatam (user ka order 2026-12-03). Group me sirf
//     ek chhota sa confirmation text jata hai.
async function revealViewOnce(ctx) {
  try {
    const inner = H.unwrap(ctx.msg);
    const c = inner?.extendedTextMessage?.contextInfo || inner?.imageMessage?.contextInfo || inner?.videoMessage?.contextInfo;
    const stanzaId = c?.stanzaId || null;
    let buf = null, mtype = null, senderPart = c?.participant || null;
    // (1) PEHLA RASTA — asal message, jo bot ne aate hi pakad liya tha
    //     (store.voCaptures). Quoted copy me WhatsApp aksar download wali
    //     jaankari (url/mediaKey) hata deta hai, isliye wahi sabse
    //     bharosemand hai.
    const capEntry = stanzaId && ctx.store && ctx.store.voCaptures ? ctx.store.voCaptures.get(stanzaId) : null;
    if (capEntry && capEntry.msg) {
      const cInner = H.unwrap(capEntry.msg);
      const ct = H.mediaType(cInner);
      if (ct === 'image' || ct === 'video') {
        mtype = ct;
        buf = await H.downloadRaw(ctx.sock, capEntry.msg);
        // Pehla prayas wrapper ke saath fail ho to khuli hui (unwrapped)
        // content ke saath ek aur prayas — Baileys kabhi-kabhi naye
        // view-once wrapper ko seedha download nahi kar pata.
        if (!buf && cInner) buf = await H.downloadRaw(ctx.sock, { key: capEntry.msg.key, message: cInner });
        if (buf) senderPart = capEntry.msg.key.participant || senderPart;
        else { mtype = null; console.log('vv: capture mila par download fail — stanzaId', stanzaId); }
      }
    }
    // (2) DOOSRA RASTA — quoted copy (purana tareeka, backup ke liye)
    if (!buf) {
      const qm = H.getQuotedMessage(ctx.msg);
      if (!qm) return ctx.reply('👁️ Kisi view-once photo/video pe reply karke .vv likho.');
      mtype = H.mediaType(qm);
      if (mtype !== 'image' && mtype !== 'video') return ctx.reply('👁️ Ye view-once photo/video nahi lagta.');
      const qkey = stanzaId
        ? { remoteJid: ctx.chatId, id: stanzaId, participant: c.participant, fromMe: false }
        : ctx.msg.key;
      buf = await H.downloadRaw(ctx.sock, { key: qkey, message: qm });
    }
    if (!buf) return ctx.reply('❌ Download fail ho gaya. Dobara try karo.');
    const ownerJid = config.ownerNumber + '@s.whatsapp.net';
    let cap = '👁️ View-once revealed!';
    if (ctx.chatId.endsWith('@g.us') && senderPart) {
      let num = String(senderPart).replace(/\D/g, '');
      if (String(senderPart).endsWith('@lid')) num = (ctx.store.lidToPhone.get(num) || '');
      if (num) cap += `\n📤 Bhejne wala: +${num}`;
    }
    if (mtype === 'image') await H.sendImage(ctx.sock, ownerJid, buf, cap);
    else await H.sendVideo(ctx.sock, ownerJid, buf, cap);
    if (ctx.chatId !== ownerJid) {
      await ctx.reply('📩 Ho gaya — media owner ke DM me bhej diya hai. (Group me publicly nahi bheja jata.)');
    }
  } catch { ctx.reply('❌ Kuch gadbad ho gayi.'); }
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
      if (game && Date.now() - game.lastAt > 3 * 60 * 1000) { store.kahaniGames.delete(chatId); game = null; }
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
