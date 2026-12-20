// WhatsApp ke naye AUDIO STICKER (sound sticker) ki pehchan — 2026-12-20 fix.
//
// Audio sticker aam stickerMessage nahi hota: wo `audioStickerMessage`
// (protobuf field 134, FutureProof wrapper) ke andar band aata hai, jiske
// andar asli stickerMessage hota hai (uske andar embedded audioMessage).
// Baileys 7.0.0-rc14 ka proto field 134 ko jaanta hi nahi, isliye decode
// karte samay wo poora message chup-chaap GIRAA deta tha — bot ko khaali
// message milta tha. Isi liye banned audio sticker kabhi delete nahi hota
// tha, flood me bhi nahi gina jata tha, rose reaction bhi nahi lagta tha.
//
// Fix: proto.Message.decode ko lapet (wrap) kar raw bytes me field 134
// dhoondho, andar ka asli Message decode karke result par
// `audioStickerMessage: { message: <andar wala> }` jod do. Baaki saara
// decode purana wala hi karta hai — koi aur message nahi badalta.
// Quoted message bhi isi decode se guzarta hai, to reply karke
// .blocksticker karne par bhi audio sticker pehchana jayega.

function readVarint(buf, pos) {
  let val = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    val += (b & 0x7f) * Math.pow(2, shift);
    if (!(b & 0x80)) return [val, pos];
    shift += 7;
    if (shift > 63) break;
  }
  return [val, pos];
}

// Ek protobuf message ke top-level fields ghumo; wire-type 2 (length-delimited)
// wale fields ke payload callback ko do. Baaki wire type surakshit skip.
function scanFields(buf, cb) {
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    if (!tag) break;
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      const [, p2] = readVarint(buf, pos);
      pos = p2;
    } else if (wire === 2) {
      const [len, p2] = readVarint(buf, pos);
      pos = p2;
      if (len < 0 || pos + len > buf.length) break;
      cb(field, buf.subarray(pos, pos + len));
      pos += len;
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      break; // anjaana wire type — aage bharosa nahi
    }
  }
}

let installed = false;
function installAudioStickerCodec() {
  if (installed) return;
  installed = true;
  try {
    const { proto } = require('@whiskeysockets/baileys');
    const Message = proto && proto.Message;
    if (!Message || typeof Message.decode !== 'function') return;
    const origDecode = Message.decode;
    Message.decode = function patchedDecode(r, l, e) {
      // Raw bytes pehle pakdo (decode ke baad reader aage badh jata hai)
      let raw = null;
      try {
        if (r instanceof Uint8Array) raw = r;
        else if (r && r.buf instanceof Uint8Array) {
          const start = r.pos || 0;
          const len = typeof l === 'number' ? l : (r.len || r.buf.length) - start;
          raw = r.buf.subarray(start, start + len);
        }
      } catch { raw = null; }
      const result = origDecode.call(this, r, l, e);
      try {
        if (raw && result && !result.audioStickerMessage) {
          scanFields(raw, (field, payload) => {
            if (field !== 134 || result.audioStickerMessage) return;
            // FutureProof wrapper: field 1 = andar ka asli Message
            scanFields(payload, (f2, inner) => {
              if (f2 !== 1 || result.audioStickerMessage) return;
              const innerObj = Message.decode(inner);
              if (innerObj && (innerObj.stickerMessage || Object.keys(innerObj).length)) {
                result.audioStickerMessage = { message: innerObj };
              }
            });
          });
        }
      } catch { /* pehchan fail ho to purana result hi chalega */ }
      return result;
    };
    console.log('🔊 Audio-sticker codec ON (field 134 pehchana jayega)');
  } catch (err) {
    console.log('audio-sticker codec install fail:', err && err.message);
  }
}

module.exports = { installAudioStickerCodec, scanFields };
