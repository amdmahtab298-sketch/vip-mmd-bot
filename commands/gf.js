'use strict';

// .gf — Virtual Girlfriend commands (engine: lib/gf.js)
// .gf          -> pehli baar: naam-set ka prompt; GF ho to welcome-back
// .gf <baat>   -> seedha GF se baat
// .gfname <n>  -> GF ka naam rakho/badlo (shortcut)
// .gfstatus    -> mood, love meter, day, level, diary
// .breakup     -> rishta todo (diary bachi rahegi; .breakup delete = sab saaf)
const GF = require('../lib/gf');
const config = require('../config');

const NAME_PROMPT =
  '💖 *GF banane ka pehla kadam:*\n\n' +
  'Pehle apni GF ka ek pyaara sa naam rakho!\n' +
  '👉 *Isi message par reply karke sirf naam likho* (jaise: Priya, Simran, Ananya)\n\n' +
  'Naam set hote hi wo tumhari GF ban jayegi — phir usse baat karne ke liye uske message par reply karna ya .gf <baat> likhna. 💖';

module.exports = [
  {
    name: 'gf', aliases: [], category: 'Fun',
    desc: 'Apni virtual GF banao aur usse baat karo (Gemini AI)',
    usage: '.gf | .gf <baat>',
    cooldownMs: 1000,
    run: async (ctx) => {
      const key = GF.keyFor(ctx);
      // Single-GF niyam (user ka order, 2026-12-06): group me sirf group-GF
      // ke malik (its Mahtab — chahe wo apne jis bhi number se aaye) ki GF
      // banegi/active rahegi — member .gf nahi bana sakta.
      const ownerHere = !!ctx.msg.key.fromMe || GF.isOwnerId(key) || (ctx.isGroup && (await GF.groupGfKey(ctx.chatId)) === key);
      if (ctx.isGroup && !ownerHere) {
        return ctx.reply('💖 Is group me sirf *ek hi GF* hai — *its Mahtab* ki.\nTum usse baat kar sakte ho — bas uske kisi message par *reply* kar do 😊\n(Apni alag GF is group me nahi banegi.)');
      }
      const profiles = await GF.loadProfiles(ctx.chatId);
      const prof = profiles.get(key);
      const baat = (ctx.text || '').trim();

      if (prof && prof.status === 'ex') {
        prof.status = 'patching';
        GF.saveProfiles(ctx.chatId);
        const sent = await ctx.reply(`💔 *${prof.name}:* Hmm... wapas aa gaye? 😏\nRishta tumne toda tha. Pehle mujhe *manao* — mere message par reply karke dil se sorry bolo, phir sochungi.`);
        GF.markBot(sent);
        return;
      }
      if (prof && prof.status === 'patching') {
        const sent = await ctx.reply(`😏 *${prof.name}* abhi tak roothi hui hai. Mere kisi message par *reply* karke manao use — dil se sorry bolo 💔`);
        GF.markBot(sent);
        return;
      }
      if (prof) {
        if (baat) {
          await GF.ownerChat(
            { sock: ctx.sock, msg: ctx.msg, chatId: ctx.chatId, isGroup: ctx.isGroup },
            prof, key, baat, {}
          );
          return;
        }
        const sent = await ctx.reply(
          `💖 *${prof.name}:* Aa gaye ${prof.pet}! Day ${GF.dayCount(prof)} hai hamara 💞\n` +
          `Baat karne ke liye mere is message par *reply* karo, ya *.gf <baat>* likho.\n` +
          `Status: *.gfstatus*`
        );
        GF.markBot(sent);
        // Welcome-back message ko bhi GF ka message register karo (reply chalega)
        try {
          const id = sent && sent.key && sent.key.id;
          if (id) {
            const store = ctx.store;
            let m = store.gfMsgOwners.get(ctx.chatId);
            if (!m) { m = new Map(); store.gfMsgOwners.set(ctx.chatId, m); }
            m.set(id, key);
          }
        } catch { /* ignore */ }
        return;
      }
      // GF nahi hai — naam-set ka prompt
      const pendKey = ctx.chatId + ':' + key;
      const pend = ctx.store.gfPending.get(pendKey);
      if (pend && Date.now() - pend.at <= 10 * 60 * 1000) {
        const sent = await ctx.reply('💖 Naam wala prompt upar bheja tha — *usi message par reply* karke apni GF ka naam likho!');
        GF.markBot(sent);
        return;
      }
      const sent = await ctx.reply(NAME_PROMPT);
      const pid = sent && sent.key && sent.key.id;
      GF.markBot(sent);
      if (pid) ctx.store.gfPending.set(pendKey, { promptId: pid, at: Date.now() });
    },
  },
  {
    name: 'gfname', aliases: [], category: 'Fun',
    desc: 'Apni GF ka naam rakho ya badlo', usage: '.gfname <naam>',
    cooldownMs: 1000,
    run: async (ctx) => {
      const key = GF.keyFor(ctx);
      const ownerHere = !!ctx.msg.key.fromMe || GF.isOwnerId(key) || (ctx.isGroup && (await GF.groupGfKey(ctx.chatId)) === key);
      if (ctx.isGroup && !ownerHere) {
        return ctx.reply('💖 Is group me GF sirf *its Mahtab* ki hai — naam sirf wahi rakh sakta hai.\nTum usse uske message par *reply* karke baat kar sakte ho 😊');
      }
      const name = GF.cleanName(ctx.text || '');
      if (!name) return ctx.reply('💖 Usage: .gfname <naam> — naam 1-3 shabd ka rakho (jaise: .gfname Priya)');
      const profiles = await GF.loadProfiles(ctx.chatId);
      let prof = profiles.get(key);
      if (prof) {
        const old = prof.name;
        prof.name = name;
        GF.saveProfiles(ctx.chatId);
        const sent = await ctx.reply(`💖 Ho gaya! Ab se tumhari GF ka naam *${old}* se badal kar *${name}* hai. ${name} khush hai naye naam se 😘`);
        GF.markBot(sent);
        return;
      }
      prof = GF.newProfile(name, (ctx.msg.pushName || '').slice(0, 30));
      profiles.set(key, prof);
      ctx.store.gfPending.delete(ctx.chatId + ':' + key);
      GF.saveProfiles(ctx.chatId);
      const sent = await ctx.reply(GF.introText(prof));
      GF.markBot(sent);
      try {
        const id = sent && sent.key && sent.key.id;
        if (id) {
          let m = ctx.store.gfMsgOwners.get(ctx.chatId);
          if (!m) { m = new Map(); ctx.store.gfMsgOwners.set(ctx.chatId, m); }
          m.set(id, key);
        }
      } catch { /* ignore */ }
    },
  },
  {
    name: 'gfstatus', aliases: ['gfinfo'], category: 'Fun',
    desc: 'Apni GF ka status — mood, love meter, din, diary', usage: '.gfstatus',
    cooldownMs: 1000,
    run: async (ctx) => {
      const key = GF.keyFor(ctx);
      const profiles = await GF.loadProfiles(ctx.chatId);
      const prof = profiles.get(key);
      if (!prof) return ctx.reply('💖 Abhi tumhari koi GF nahi hai. Banane ke liye: *.gf* likho!');
      const sent = await ctx.reply(GF.statusText(prof));
      GF.markBot(sent);
    },
  },
  {
    name: 'breakup', aliases: ['gfbreakup'], category: 'Fun',
    desc: 'GF se breakup (diary bachti hai) | .breakup delete = sab saaf', usage: '.breakup | .breakup delete',
    cooldownMs: 1000,
    run: async (ctx) => {
      const key = GF.keyFor(ctx);
      const profiles = await GF.loadProfiles(ctx.chatId);
      const prof = profiles.get(key);
      if (!prof) return ctx.reply('💔 Pehle GF to banao... breakup kisse karoge? 😅 *.gf* likho!');
      const arg = (ctx.args[0] || '').toLowerCase();
      if (arg === 'delete' || arg === 'hamesha') {
        profiles.delete(key);
        GF.saveProfiles(ctx.chatId);
        const sent = await ctx.reply(`💔 *${prof.name}* chali gayi... aur uski diary (saari yaadein) bhi hamesha ke liye delete ho gayi.\nNayi shuruaat ke liye: *.gf*`);
        GF.markBot(sent);
        return;
      }
      prof.status = 'ex';
      GF.saveProfiles(ctx.chatId);
      const sent = await ctx.reply(
        `💔 *${prof.name}:* Thik hai... ja rahi hu main. 😢\n` +
        `${GF.dayCount(prof)} din ka rishta aise khatm... meri diary me tumhari saari baatein ab bhi rahengi.\n` +
        `Agar dil badal jaye to *.gf* likhna — par pehle manana padega 😏\n` +
        `Diary bhi delete karni ho to: *.breakup delete*`
      );
      GF.markBot(sent);
    },
  },
];
