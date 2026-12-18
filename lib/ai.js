// ---------------- AI features (Google Gemini, free tier) ----------------
// GEMINI_API_KEY Render ke env me hoti hai — na ho to saari AI cheezein null
// deti hain aur bot apne purane tareeke (static quiz bank) par chalta rehta hai.
const axios = require('axios');

// Ek hi Gemini key saare models ke liye chalti hai — model code me chuna jata hai.
// Google samay-samay par purane model naye users ke liye band karta rehta hai
// (2.5-flash ke saath yahi hua), isliye bot models ko ek-ek karke try karta hai
// aur jo chal jaye use yaad rakh leta hai — AI apne aap chalta rehta hai.
const MODEL_CHAIN = () => [...new Set([process.env.GEMINI_MODEL, 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'].filter(Boolean))];
let goodModel = '';
const enabled = () => !!process.env.GEMINI_API_KEY;

async function gemini(prompt, jsonMode = false, temperature = 0.9, timeoutMs = 20000) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  const models = goodModel ? [goodModel, ...MODEL_CHAIN().filter((m) => m !== goodModel)] : MODEL_CHAIN();
  for (const model of models) {
    try {
      const { data } = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature,
            ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
          },
        },
        { headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, timeout: timeoutMs }
      );
      const txt = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      if (txt.trim()) {
        if (goodModel !== model) { goodModel = model; console.log('🤖 Gemini model chal raha hai:', model); }
        return txt.trim();
      }
    } catch (e) {
      console.log(`🤖 Gemini model ${model} fail:`, e.response?.data?.error?.message || e.message);
    }
  }
  return null;
}

// YouTube par ek bilkul naya quiz sawal — { q, options[4] } ya null.
// recent = pehle aa chuke sawal (repeat rokne ke liye AI ko diye jate hain).
async function genQuiz(recent = []) {
  const avoid = (recent || []).slice(0, 20).map((q, i) => `${i + 1}. ${q}`).join('\n');
  const prompt =
    'Tum ek mazedaar quiz master ho. YouTube ke baare me EK bilkul naya quiz sawal banao, asaan Hindi-Hinglish mix me.\n' +
    'Topic in me se koi ek chuno (har baar alag): YouTube ki history, YouTube Shorts, monetization (paisa kamana), famous creators (MrBeast, T-Series jaise), YouTube ke records, Play Button awards, YouTube ke features, sabse zyada dekhi gayi videos.\n' +
    'Sirf pakke, mashhoor facts par sawal banao jin ka ek hi saaf sahi jawab ho. Sawal chhota aur saaf ho, 4 options do — ek sahi, baaki teen aise galat jo sochne par majboor karein. Options chhote rakho.\n' +
    (avoid ? `Ye sawal pehle aa chuke hain — inhe ya inke bilkul jaise sawal repeat mat karo:\n${avoid}\n` : '') +
    'Jawab SIRF is JSON roop me do: {"q": "sawal", "options": ["opt1", "opt2", "opt3", "opt4"]}';
  const raw = await gemini(prompt, true, 0.95);
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw.replace(/```json|```/g, '').trim());
    const q = String(obj.q || '').trim();
    const opts = [...new Set((obj.options || []).map((o) => String(o || '').trim()).filter(Boolean))].slice(0, 4);
    if (q.length < 8 || opts.length !== 4) return null;
    return { q: q.slice(0, 240), options: opts.map((o) => o.slice(0, 90)) };
  } catch {
    return null;
  }
}

// YouTube ke official update ka chhota Hinglish saar (group me bhejne ke liye).
// AI ke jawab ko { sar, matlab } me todo — SAR/MATLAB nishaan hon to alag,
// na hon to poora text hi saar maan lo (MATLAB wala hissa alag nikaal kar).
function parseSummary(raw) {
  if (!raw) return null;
  let body = String(raw).trim();
  let matlab = '';
  const matM = body.match(/\n?\s*MATLAB:\s*([\s\S]*)$/i);
  if (matM) { matlab = matM[1].trim(); body = body.slice(0, matM.index).trim(); }
  matlab = matlab.replace(/\n?\s*KARNA KYA HAI:\s*/i, '\n👉 *Karna kya hai:* ');
  body = body.replace(/^\s*SAR:\s*/i, '').trim();
  if (body.length < 30) return null;
  return { sar: body.slice(0, 900), matlab: matlab.slice(0, 450) };
}

// Gemini fail (quota aadi) ho to bhi alert bina samjhaye NAHI jayega
// (user ka order, 2026-12-05): article ki apni jankari (feed ka description,
// wo chhota ho to page ka og:description) hi saar banegi.
async function articleExcerpt(item) {
  let desc = cleanText(item.desc || '');
  if (desc.length < 140 && item.link) {
    try {
      const { data } = await axios.get(item.link, {
        timeout: 12000,
        headers: { 'User-Agent': 'Mozilla/5.0 (its Mahtab Bot)' },
        responseType: 'text',
      });
      const html = String(data || '');
      const og = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i);
      if (og) desc = cleanText(og[1]);
    } catch { /* page na khule to feed wala desc hi chalega */ }
  }
  if (!desc) return null;
  let out = desc.slice(0, 480);
  if (desc.length > 480) {
    const cut = Math.max(out.lastIndexOf('. '), out.lastIndexOf('! '), out.lastIndexOf('? '));
    if (cut > 200) out = out.slice(0, cut + 1);
  }
  return out;
}

// YouTube update ka pura explanation: { sar, matlab, ai } ya null.
// sar = update me kya hai/kya likha hai; matlab = creators ke liye iska
// matlab/use. AI fail ho to article excerpt fallback (matlab khaali rahega).
async function summarizeUpdate(item) {
  // User ka pakka order (2026-12-16): explanation SIRF Roman Hindi me,
  // bilkul bachche ko samjhane jaise asaan shabdon me. English sentence
  // bilkul nahi chalegi (sirf feature/app ke naam English reh sakte hain).
  const prompt =
    'Neeche YouTube ka ek official update hai (English me likha hai). Tumhe ise WhatsApp group ke creators ko samjhana hai.\n' +
    'SABSE ZAROORI NIYAM:\n' +
    '1. Jawab SIRF Roman Hindi me do (Hindi bhasha, English aksharon me — jaise "Dosto, ek naya feature aaya hai").\n' +
    '2. Bilkul bachche ko samjhane jaise asaan shabdon me samjhao — chhoti-chhoti lines, roz wali bhasha, koi mushkil ya technical shabd nahi. Jo shabd mushkil ho, use bhi asaan karke batao.\n' +
    '3. English ke poore sentence bilkul mat likho. Sirf feature ya app ka naam (jaise YouTube Create, Shorts, captions) English me reh sakta hai.\n' +
    '4. Jo baat update me hai hi nahi, wo apni taraf se mat banao.\n' +
    'Apna jawab SIRF is format me do, iske alawa kuch mat likho:\n' +
    'SAR: <4-6 chhoti lines me — ye update kya hai, kya naya aaya hai, aur ye kaam kaise karega, bilkul asaan shabdon me>\n' +
    'MATLAB: <2-3 lines me — creators ke liye iska kya fayda hai ya un par kya asar padega>\n' +
    'KARNA KYA HAI: <agar creators ko kuch karna hai to step-by-step 1. 2. 3. karke asaan shabdon me batao; kuch nahi karna hai to likho: Kuch karne ki zaroorat nahi hai, ye apne aap ho jayega.>\n\n' +
    `Title: ${item.title}\nSource: ${item.source || ''}\nDetails: ${String(item.desc || '').slice(0, 1500)}`;
  const parsed = parseSummary(await gemini(prompt, false, 0.5));
  if (parsed) return { ...parsed, ai: true };
  // Gemini quota khatam ho to bhi English excerpt NAHI jayega (2026-12-16
  // wala case: group me English explanation gaya tha) — pehle backup AI
  // (Pollinations) se wahi Roman Hindi wala jawab lo.
  for (let i = 0; i < 2; i++) {
    const parsed2 = parseSummary(await chatReply(prompt, { timeoutMs: 20000, pollTimeoutMs: 30000 }));
    if (parsed2) return { ...parsed2, ai: true };
    if (i === 0) await new Promise((r) => setTimeout(r, 12000)); // backup AI ki limit — thoda ruk kar dobara
  }
  const ex = await articleExcerpt(item);
  if (ex) return { sar: ex, matlab: '', ai: false };
  return null;
}

// Alert ka pura format — lage ki koi proper update bulletin de raha hai:
// pehle explanation (kya hai + matlab), phir aakhir me link.
function formatYtAlert(item, s) {
  let t = `🚨 *YouTube Update!* 📺\n━━━━━━━━━━━━━━━\n📰 *${item.source || 'YouTube'}*\n\n📌 *${item.title}*`;
  if (s && s.sar) t += `\n\n📝 *Kya hai is update me?*\n${s.sar}`;
  if (s && s.matlab) t += `\n\n🎯 *Creators ke liye matlab:*\n${s.matlab}`;
  t += `\n\n🔗 *Poora update yahan padho:*\n${item.link}`;
  return t;
}

// ---------------- YouTube update sources (RSS/Atom) ----------------
// User ka order (2026-12-16): updates har official jagah se aayein —
// YouTube ke articles/blog aur official channels. (X/Twitter ke
// @TeamYouTube aur Support Community ka koi muft bharosemand feed nahi
// hai — nitter wale raaste band mile, 2026-12-16 ko test kiya tha.)
const FEEDS = [
  { name: 'YouTube Official Blog', url: 'https://blog.youtube/rss/' },
  { name: 'Creator Insider', url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCGg-UqjRgzhYDPJMr-9HXCg' },
  { name: 'YouTube Creators', url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCkRfArvrzheW2E7b6SVT7vQ' },
];

function cleanText(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}
function tagOf(block, tag) {
  const m = block.match(new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '>'));
  return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1') : '';
}

// Feed padh ke naye items ki list (newest pehle) — galti par khaali list.
async function fetchFeedItems(url, limit = 5) {
  try {
    const { data } = await axios.get(url, {
      timeout: 15000,
      headers: { 'User-Agent': 'Mozilla/5.0 (its Mahtab Bot)' },
      responseType: 'text',
    });
    const xml = String(data || '');
    const out = [];
    const pushItem = (id, title, link, desc, published) => {
      if (id && title) out.push({ id, title: cleanText(title), link: link || '', desc: cleanText(desc).slice(0, 900), published: published || '' });
    };
    if (xml.includes('<item')) {
      for (const b of xml.split(/<item[\s>]/).slice(1)) {
        const link = tagOf(b, 'link');
        pushItem(tagOf(b, 'guid') || link, tagOf(b, 'title'), link, tagOf(b, 'description'), tagOf(b, 'pubDate'));
        if (out.length >= limit) break;
      }
    } else if (xml.includes('<entry')) {
      for (const b of xml.split(/<entry[\s>]/).slice(1)) {
        const lm = b.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/) || b.match(/<link[^>]*href="([^"]+)"/);
        pushItem(tagOf(b, 'id'), tagOf(b, 'title'), lm ? lm[1] : '', tagOf(b, 'media:description') || tagOf(b, 'summary'), tagOf(b, 'published'));
        if (out.length >= limit) break;
      }
    }
    return out;
  } catch (e) {
    console.log('📺 feed fail:', url.slice(0, 40), e.message);
    return [];
  }
}

// Group chat ke liye AI jawab. Pehle GEMINI (sahi jawab deta hai) — sirf
// sabse bharosa-mand model par, 8 second ki sakht seema ke saath, taaki group
// intezaar na kare. Gemini fail/limit ho tab muft Pollinations backup.
// (Pollinations akela galat facts de deta hai — 'Delhi ki jagah Mumbai capital'
// wali galti test me pakdi gayi thi, isliye wo sirf backup hai.)
async function chatReply(prompt, opts = {}) {
  const key = process.env.GEMINI_API_KEY;
  if (key) {
    const model = goodModel || process.env.GEMINI_MODEL || 'gemini-3.5-flash';
    try {
      const gen = { temperature: 0.9 };
      // maxTokens dene se jawab jaldi pura hota hai (GF chat ke liye tez)
      if (opts.maxTokens) gen.maxOutputTokens = opts.maxTokens;
      const { data } = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        { contents: [{ parts: [{ text: prompt }] }], generationConfig: gen },
        { headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, timeout: opts.timeoutMs || 8000 }
      );
      const t = (data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '').trim();
      if (t) { goodModel = model; return t; }
    } catch (e) { /* neeche Pollinations backup */ }
  }
  try {
    const { data } = await axios.get('https://text.pollinations.ai/' + encodeURIComponent(prompt), {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: opts.pollTimeoutMs || 12000,
      responseType: 'text',
      transformResponse: [(d) => d],
    });
    const t = String(data || '').trim();
    if (t) return t;
  } catch (e) { /* dono fail */ }
  return null;
}

// ---------------- gaali pehchan (anti-abuse AI layer) ----------------
// Local list me na mile, tab AI faisla leta hai ki message sach me gaali/slur
// hai ya nahi. Sirf saaf-taur-par abusive par hi YES — taaki bekasoor ka
// message kabhi delete na ho. Fail/timeout par null (koi action nahi).
// Ek hi message baar-baar aaye to verdict cache se milega (quota bachta hai).
const ABUSE_VERDICTS = new Map(); // normalized text -> bool
async function classifyAbuse(text) {
  if (!enabled()) return null;
  const raw = String(text || '').trim();
  if (!raw) return null;
  const cacheKey = raw.toLowerCase().replace(/\s+/g, ' ').slice(0, 200);
  if (ABUSE_VERDICTS.has(cacheKey)) return ABUSE_VERDICTS.get(cacheKey);
  const prompt = `You are a strict abuse moderator for an Indian WhatsApp group. Judge ONLY the message below.

Reply YES if it is clearly abusive: profanity or sexual insults in Hindi, Hinglish (Roman Hindi) or English with any spelling, maa-behen/family sexual gaali, sexual slang aimed at a person (for example mutth, lole, condom-type insults), or degrading slurs targeting a community, region, caste or religion (for example calling Biharis the result of a torn condom).
Reply NO for everything else: friendly teasing or banter without profanity or slurs, mild casual words like saala, kutta or harami used among friends, opinions, jokes, and any community name (like Bihari) mentioned in a normal way.

Answer with exactly one word: YES or NO.

Message: """${raw.slice(0, 500)}"""`;
  const out = await gemini(prompt, false, 0, 9000);
  if (!out) return null;
  const verdict = /^\s*YES\b/i.test(out);
  if (ABUSE_VERDICTS.size > 300) ABUSE_VERDICTS.delete(ABUSE_VERDICTS.keys().next().value);
  ABUSE_VERDICTS.set(cacheKey, verdict);
  return verdict;
}

// ---------------- Bihar-guard pehchan (user ka order, 2026-11-27) ----------------
// Bihar/Bihariyon ke baare me galat, mazak ya hate wali baat Gemini pehchanta
// hai. Sirf saaf-taur-par negative/generalize karne wale message par YES;
// neutral ya positive zikr par NO. Fail/timeout par null (koi action nahi).
const BIHAR_VERDICTS = new Map(); // normalized text -> bool
async function classifyBiharHate(text) {
  if (!enabled()) return null;
  const raw = String(text || '').trim();
  if (!raw) return null;
  const cacheKey = raw.toLowerCase().replace(/\s+/g, ' ').slice(0, 200);
  if (BIHAR_VERDICTS.has(cacheKey)) return BIHAR_VERDICTS.get(cacheKey);
  const prompt = `You are a strict moderator for an Indian WhatsApp group. Judge ONLY the message below.

Reply YES if it insults, mocks, demeans, stereotypes or speaks hatefully about Bihar or Bihari people — for example claiming Biharis only know how to abuse, that Bihari women abuse openly, that Biharis are thieves, fraudsters, illiterate, dirty, uncivilized or a burden, or jokes that demean Biharis as a group. The message may be in Hindi, Hinglish (Roman Hindi) or English, with any spelling (Bihari, Biharin, Bihar, बिहारी, बिहार).
Reply NO for everything else: neutral, factual or positive mentions of Bihar/Biharis, someone saying they are from Bihar, news or questions, criticism of one specific person that is not about Biharis as a group, and ordinary friendly conversation.

Answer with exactly one word: YES or NO.

Message: """${raw.slice(0, 500)}"""`;
  const out = await gemini(prompt, false, 0, 9000);
  if (!out) return null;
  const verdict = /^\s*YES\b/i.test(out);
  if (BIHAR_VERDICTS.size > 300) BIHAR_VERDICTS.delete(BIHAR_VERDICTS.keys().next().value);
  BIHAR_VERDICTS.set(cacheKey, verdict);
  return verdict;
}

// ---------------- Admin-guard pehchan (user ka order, 2026-11-27) ----------------
// Group ke ADMIN (ya owner) ke baare me bura bolna, mazak udana ya taana
// marna (gulam/chamche type) Gemini pehchanta hai — chahe classic gaali
// wala shabd ho ya na ho. Sirf saaf-taur-par admin ko nishaana banane wale
// apmaan/taane par YES; neutral ya positive admin-zikr par NO.
// Fail/timeout par null (koi action nahi).
const ADMIN_VERDICTS = new Map(); // normalized text -> bool
async function classifyAdminInsult(text) {
  if (!enabled()) return null;
  const raw = String(text || '').trim();
  if (!raw) return null;
  const cacheKey = raw.toLowerCase().replace(/\s+/g, ' ').slice(0, 200);
  if (ADMIN_VERDICTS.has(cacheKey)) return ADMIN_VERDICTS.get(cacheKey);
  const prompt = `You are a strict moderator for an Indian WhatsApp group. Judge ONLY the message below.

Reply YES if the message insults, mocks, demeans or taunts the group's ADMINS or the group owner — for example calling admins slaves (gulam, ghulam) or sycophants (chamcha, chamche), saying admins are useless, corrupt, power-hungry, biased or beggars for power, abusing or threatening an admin, or sarcastically taunting someone for obeying or praising the admins (like "Gulam honge admin ke tum 100%" or just "Chamche" aimed at admin supporters). The message may be in Hindi, Hinglish (Roman Hindi) or English, with any spelling (admin, edmin, एडमिन, मालिक, owner).
Reply NO for everything else: neutral, factual or positive mentions of admins, politely asking an admin for help, a respectful complaint or question about a group decision, jokes not aimed at admins, abuse aimed at ordinary members (not admins), and ordinary friendly conversation or banter.

Answer with exactly one word: YES or NO.

Message: """${raw.slice(0, 500)}"""`;
  const out = await gemini(prompt, false, 0, 9000);
  if (!out) return null;
  const verdict = /^\s*YES\b/i.test(out);
  if (ADMIN_VERDICTS.size > 300) ADMIN_VERDICTS.delete(ADMIN_VERDICTS.keys().next().value);
  ADMIN_VERDICTS.set(cacheKey, verdict);
  return verdict;
}

module.exports = { enabled, genQuiz, summarizeUpdate, formatYtAlert, FEEDS, fetchFeedItems, chatReply, classifyAbuse, classifyBiharHate, classifyAdminInsult };
