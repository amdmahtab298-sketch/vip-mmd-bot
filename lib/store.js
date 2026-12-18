// Shared in-memory state — index.js aur saare command files isi ko use karte hain.
// (Render free tier par restart hone par reset ho jata hai — ye expected hai.)
module.exports = {
  cooldowns: new Map(),      // `${sender}:${command}` -> timestamp
  banned: new Set(),         // banned user JIDs
  autostickerChats: new Set(),// auto-sticker ON wale chats
  autoreactChats: new Set(),  // auto-react ON wale chats
  antilinkChats: new Set(),   // anti-link ON wale groups
  antiabuseOff: new Set(),    // anti-abuse OFF wale groups (default ON hai sab groups me)
  aiAbuseOff: new Set(),      // anti-abuse ki AI (Gemini) pehchan OFF wale groups (default ON)
  botOffChats: new Set(),     // .botoff wale groups — wahan bot bilkul band (sirf .boton se chaalu)
  aiMahtabOn: new Set(),      // 'its Mahtab AI' ON wale groups — wahan har message ka AI jawab jata hai
  aiChatState: new Map(),     // chatId -> { busy, lastAt, queue[], mem[] } (AI jawab ki line + yaad)
  blockedStickers: new Map(), // chatId -> Set<sticker hash> (banned stickers; DB me bhi save hota hai)
  stickerBlockLoaded: false,  // boot par DB se blocklist load ho gayi?
  abuseWarns: new Map(),      // `${chatId}:${sender}` -> { count, firstAt } (3-strike system)
  biharWarns: new Map(),      // `${chatId}:${sender}` -> { count, firstAt } (Bihar-guard: 3 warning, 4th = REMOVE, koi auto re-add nahi)
  biharOff: new Set(),        // Bihar-guard OFF wale groups (default ON hai sab groups me; DB me save hota hai)
  adminWarns: new Map(),      // `${chatId}:${sender}` -> { count, firstAt } (Admin-guard: warning 1-2, 3rd = REMOVE, koi auto re-add nahi)
  adminGuardOff: new Set(),   // Admin-guard OFF wale groups (default ON hai sab groups me jahan bot ON hai; DB me save hota hai)
  welcomeOffChats: new Set(), // welcome OFF wale groups (default ON hai sab groups me; DB me save hota hai)
  floodOff: new Set(),        // flood guard OFF wale groups (default ON; DB me save hota hai)
  antiforwardOn: new Set(),   // anti-forward ON wale groups (default OFF; DB me save hota hai)
  nightOn: new Set(),         // night mode ON wale groups (DB me save hota hai)
  nightLocked: new Set(),     // jin groups ko BOT ne raat me lock kiya hai (DB me save hota hai)
  engageOn: new Set(),        // auto-engage (good morning/quiz/active-member) ON wale groups (DB me save)
  ytUpdateOn: new Set(),      // YouTube update alert ON wale groups (.ytupdate on se; DB me save)
  points: new Map(),          // chatId -> Map(senderKey -> { p, name, day, dayP }) (DB me save hota hai)
  pointsDirty: new Set(),     // chatId jinke points DB me save karne baaki hain
  lidToPhone: new Map(),      // LID digits -> asli phone digits (seekhi hui mapping; DB me save hoti hai)
  kahaniGames: new Map(),     // chatId -> { title, lines: [{name, text}], startedBy, lastAt } (group kahani game; sirf memory me, restart par game khatm)
  gfProfiles: new Map(),      // chatId -> Map(idKey -> GF profile) (.gf virtual girlfriend; DB me 'gf:<chatId>' par save hota hai)
  gfPending: new Map(),       // `${chatId}:${idKey}` -> { promptId, at } (naam-set wale prompt ka intezaar; sirf memory me)
  gfMsgOwners: new Map(),     // chatId -> Map(botMsgId -> ownerIdKey) (kaunsa message kis member ki GF ka hai; sirf memory me)
  gfBotMsgs: new Set(),       // GF system ke khud bheje hue message IDs (apne hi message par loop rokne ke liye; sirf memory me)
  gfMorning: new Map(),       // chatId -> IST date string (GF ki subah ki salaami us din ho gayi ya nahi; sirf memory me)
  voCaptures: new Map(),      // view-once ASAL message (msgId -> { msg, at }) — bot aate hi pakad leta hai taaki .vv quoted-copy ki kami par na atke; sirf memory me
  lidMapDirty: false,         // lidToPhone me badlav save karna baaki hai
  goodbyeChats: new Set(),   // goodbye ON wale groups
  stickerWm: new Map(),      // sender -> { pack, author }
  todos: new Map(),          // sender -> [notes]
  seenUsers: new Set(),      // stats
  seenChats: new Set(),      // broadcast target list
  pollVotes: new Map(),      // poll tracking
  linkStrikes: new Map(),    // `${chatId}:${idKey}` -> { n, firstAt } (link-guard strike, 3rd = REMOVE)
  joinTimes: new Map(),      // `${chatId}:${num}` -> join timestamp (naya member 1 ghante link nahi bhej payega; DB me save)
  lastSeen: new Map(),       // chatId -> Map(idKey -> { name, at }) (.inactive ke liye; DB me save)
  lastSeenDirty: false,
  nightTimes: new Map(),     // chatId -> { lockH, unlockH } (custom night mode time; DB me save)
  floodStrikes: null,        // index.js apna flood strike map yahan jodta hai (.resetwarn ke liye)
  stickerStrikes: null,      // index.js apna sticker strike map yahan jodta hai (.resetwarn ke liye)
  msgCount: 0,
  startTime: Date.now(),
};
