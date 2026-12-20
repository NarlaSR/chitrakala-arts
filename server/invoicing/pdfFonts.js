'use strict';
// ARCH-INV-11: which font prints which character on the invoice PDF, and the embedding of the Unicode fonts.
//
//   builtin     Western European (Windows-1252): the PDF's own Helvetica, nothing embedded
//   latin       further Latin, Greek and Cyrillic letters, and currency signs such as the rupee: Noto Sans
//   devanagari  Hindi and other Devanagari text: Noto Sans Devanagari, shaped (conjuncts, vowel-sign order)
//   telugu      Telugu text, on sales receipts only (withTelugu): Noto Sans Telugu, shaped
//
// Every other character (other scripts, emoji, control and direction characters) is unsupported and is never replaced.
const fs = require('node:fs');
const path = require('node:path');
const fontkit = require('fontkit');

const FILES = {
  latin: ['NotoSans-Regular.ttf', 'NotoSans-Bold.ttf'],
  devanagari: ['NotoSansDevanagari-Regular.ttf', 'NotoSansDevanagari-Bold.ttf'],
  telugu: ['NotoSansTelugu-Regular.ttf', 'NotoSansTelugu-Bold.ttf'],
};
// fontkit 2.0.4 fails on a mark whose position a font leaves empty, which the OpenType format allows (Noto Sans Telugu
// does). As other shapers do, treat it as "this rule does not apply". Text that shaped before is shaped the same.
const NO_ANCHOR = Symbol('no anchor');
function allowEmptyAnchors(font) {
  const processor = font._layoutEngine?.engine?.GPOSProcessor;
  const proto = processor && Object.getPrototypeOf(processor);
  if (!proto || Object.prototype.hasOwnProperty.call(proto, 'allowsEmptyAnchors')) return;
  const { applyAnchor, applyLookup } = proto;
  proto.applyAnchor = function anchor(markRecord, baseAnchor, baseGlyphIndex) {
    if (!baseAnchor || !markRecord.markAnchor) throw NO_ANCHOR;
    return applyAnchor.call(this, markRecord, baseAnchor, baseGlyphIndex);
  };
  proto.applyLookup = function lookup(...args) {
    try {
      return applyLookup.apply(this, args);
    } catch (error) {
      if (error === NO_ANCHOR) return false;
      throw error;
    }
  };
  proto.allowsEmptyAnchors = true;
}
const loaded = new Map();
function fontFile(script, bold) {
  const name = FILES[script][bold ? 1 : 0];
  if (!loaded.has(name)) {
    const font = fontkit.create(fs.readFileSync(path.join(__dirname, 'fonts', name)));
    allowEmptyAnchors(font);
    loaded.set(name, font);
  }
  return loaded.get(name);
}
const covers = (script, code) => [false, true].every((bold) => fontFile(script, bold).hasGlyphForCodePoint(code));

// Unicode -> Windows-1252 byte for the 0x80-0x9F range (Latin-1 0xA0-0xFF maps to itself).
const CP1252 = new Map([
  [0x20AC, 0x80], [0x201A, 0x82], [0x0192, 0x83], [0x201E, 0x84], [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87],
  [0x02C6, 0x88], [0x2030, 0x89], [0x0160, 0x8A], [0x2039, 0x8B], [0x0152, 0x8C], [0x017D, 0x8E], [0x2018, 0x91],
  [0x2019, 0x92], [0x201C, 0x93], [0x201D, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97], [0x02DC, 0x98],
  [0x2122, 0x99], [0x0161, 0x9A], [0x203A, 0x9B], [0x0153, 0x9C], [0x017E, 0x9E], [0x0178, 0x9F],
]);

const byteOf = (code) => {
  if (code >= 0x20 && code <= 0x7E) return code;
  if (code >= 0xA0 && code <= 0xFF) return code;
  return CP1252.get(code) ?? null;
};

// Devanagari blocks, with the joiners that control its conjuncts.
const DEVANAGARI = /[ऀ-ॿ꣠-ꣿ‌‍]/;
// Left-to-right alphabets and signs that need no reordering. Direction overrides and other invisible controls are outside.
const LATIN = /[Ā-ͯͰ-ϿЀ-ԯḀ-῿‐-‧‰-⁞⁰-₟₠-⃀℀-⅏]/;

let telugu = false;
// For the length of one synchronous piece of work (a receipt), Telugu can be printed too.
function withTelugu(work) {
  const before = telugu;
  telugu = true;
  try { return work(); } finally { telugu = before; }
}

const forReceipt = () => telugu;

// 'builtin' | 'latin' | 'devanagari' | 'telugu' | null (cannot be printed)
function scriptOf(ch) {
  const code = ch.codePointAt(0);
  if (byteOf(code) !== null) return 'builtin';
  if (telugu && /[\u0C00-\u0C7F]/.test(ch)) return covers('telugu', code) ? 'telugu' : null;
  if (DEVANAGARI.test(ch)) return covers('devanagari', code) ? 'devanagari' : null;
  if (LATIN.test(ch)) return covers('latin', code) ? 'latin' : null;
  return null;
}

/**
 * Splits printable text (every character supported) into [{ script, text }]. A word holding a Noto Sans letter is set
 * in Noto Sans as a whole, so one word never mixes two typefaces.
 */
function runsOf(text) {
  const runs = [];
  const add = (script, s) => {
    const last = runs[runs.length - 1];
    if (last && last.script === script) last.text += s;
    else runs.push({ script, text: s });
  };
  // A Telugu word is its own run; otherwise the text is divided exactly as before.
  const words = telugu
    ? / +|[\u0C00-\u0C7F][\u0C00-\u0C7F\u200C\u200D]*|[^ \u0C00-\u0C7Fऀ-ॿ꣠-ꣿ‌‍]+|[ऀ-ॿ꣠-ꣿ‌‍]+/g
    : / +|[^ ऀ-ॿ꣠-ꣿ‌‍]+|[ऀ-ॿ꣠-ꣿ‌‍]+/g;
  for (const part of text.match(words) || []) {
    if (part[0] === ' ') add('builtin', part);
    else if (telugu && /[\u0C00-\u0C7F]/.test(part[0])) add('telugu', part);
    else if (DEVANAGARI.test(part[0])) add('devanagari', part);
    else {
      const chars = [...part];
      if (chars.every((ch) => scriptOf(ch) === 'builtin')) add('builtin', part);
      else if (chars.every((ch) => covers('latin', ch.codePointAt(0)))) add('latin', part);
      else chars.forEach((ch) => add(scriptOf(ch), ch));
    }
  }
  return runs;
}

const shape = (script, bold, text) => {
  const font = fontFile(script, bold);
  const { glyphs, positions } = font.layout(text);
  const unit = 1000 / font.unitsPerEm;
  return { font, glyphs, positions, unit, width: positions.reduce((a, p) => a + p.xAdvance, 0) * unit };
};

// PDF hex of UTF-16BE, for text strings and character maps.
const utf16 = (s) => Buffer.from(s, 'utf16le').swap16().toString('hex').toUpperCase();
const hex4 = (n) => n.toString(16).toUpperCase().padStart(4, '0');

// The Unicode fonts one document uses: each embeds only the glyphs it draws.
function createEmbeddedFonts() {
  const used = new Map();
  const use = (script, bold) => {
    const key = `${script}-${bold ? 'bold' : 'regular'}`;
    if (!used.has(key)) {
      const font = fontFile(script, bold);
      used.set(key, { name: `F${3 + used.size}`, tag: `CHITR${String.fromCharCode(65 + used.size)}`, font, bold, script, subset: font.createSubset(), widths: new Map(), text: new Map() });
    }
    return used.get(key);
  };
  return {
    // Returns the font's resource name and each glyph's code within the embedded subset.
    encode(script, bold, glyphs) {
      const entry = use(script, bold);
      const codes = glyphs.map((glyph) => {
        const code = entry.subset.includeGlyph(glyph);
        entry.widths.set(code, Math.round((glyph.advanceWidth * 1000) / entry.font.unitsPerEm));
        if (!entry.text.has(code) && glyph.codePoints.length) entry.text.set(code, String.fromCodePoint(...glyph.codePoints));
        return hex4(code);
      });
      return { name: entry.name, codes };
    },
    // Appends the PDF objects (object n is objects[n - 1]) and returns the /Font resource entries.
    build(objects) {
      const resources = [];
      for (const entry of used.values()) {
        const { font } = entry;
        const scale = (v) => Math.round((v * 1000) / font.unitsPerEm);
        const base = `${entry.tag}+${font.postscriptName}`;
        const file = Buffer.from(entry.subset.encode());
        const first = objects.length + 1; // Type0, CIDFont, descriptor, font file, ToUnicode
        const widths = [...entry.widths.keys()].sort((a, b) => a - b).map((code) => `${code} [${entry.widths.get(code)}]`).join(' ');
        const pairs = [...entry.text.entries()].sort((a, b) => a[0] - b[0]).map(([code, s]) => `<${hex4(code)}> <${utf16(s)}>`);
        const blocks = [];
        for (let i = 0; i < pairs.length; i += 100) blocks.push(`${Math.min(100, pairs.length - i)} beginbfchar\n${pairs.slice(i, i + 100).join('\n')}\nendbfchar`);
        const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${blocks.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`;
        objects.push(`<< /Type /Font /Subtype /Type0 /BaseFont /${base} /Encoding /Identity-H /DescendantFonts [${first + 1} 0 R] /ToUnicode ${first + 4} 0 R >>`);
        objects.push(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${base} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${first + 2} 0 R /CIDToGIDMap /Identity /W [${widths}] >>`);
        objects.push(`<< /Type /FontDescriptor /FontName /${base} /Flags 4 /FontBBox [${[font.bbox.minX, font.bbox.minY, font.bbox.maxX, font.bbox.maxY].map(scale).join(' ')}] /ItalicAngle 0 /Ascent ${scale(font.ascent)} /Descent ${scale(font.descent)} /CapHeight ${scale(font.capHeight)} /StemV ${entry.bold ? 120 : 80} /FontFile2 ${first + 3} 0 R >>`);
        objects.push(`<< /Length ${file.length} /Length1 ${file.length} >>\nstream\n${file.toString('latin1')}\nendstream`);
        objects.push(`<< /Length ${Buffer.byteLength(cmap, 'latin1')} >>\nstream\n${cmap}\nendstream`);
        resources.push(`/${entry.name} ${first} 0 R`);
      }
      return resources;
    },
  };
}

module.exports = { byteOf, scriptOf, runsOf, shape, utf16, createEmbeddedFonts, withTelugu, forReceipt };
