// Shared, server-side-only blocklist used by both chat moderation
// (moderation.js) and thought-submission safety (groq.js's classifyThought
// `flagged` field, gated server-side in server.js's /api/submit).
//
// This is a living document, not a finished/exhaustive list — regex word
// matching alone can never fully catch abuse (misspellings, spacing,
// transliteration, new slang), which is exactly why it's paired with an
// LLM contextual judgment as a second tier everywhere it's used. Treat
// this as the fast, zero-cost first line of defense, not the whole
// defense. Review and expand it as real abuse patterns show up — a false
// negative here just falls through to the LLM tier; it isn't a total miss.
//
// Never import this into anything that ships to the frontend bundle.

// English profanity / explicit / anatomical terms.
export const EXPLICIT_TERMS_EN = [
  /\bf+u+c+k+\b/i,
  /\bshit+\b/i,
  /\bbitch(es)?\b/i,
  /\bslut(s|ty)?\b/i,
  /\bwhore(s)?\b/i,
  /\bhorny\b/i,
  /\bsexting\b/i,
  /\b(cam|video)\s*sex\b/i,
  /\b(boobs?|tits?|dick|penis|vagina|pussy|blowjob|handjob)\b/i,
  /\bass\b/i, // word-boundary so this doesn't false-positive on "assignment"/"class"/etc.
  /\b(sex|nude|nudes)\s*(pic|pics|photo|video|call)?\b/i,
];

// Common Hindi/Hinglish slang and abuse terms (transliterated). This app's
// stated audience is Indian college students — an English-only list misses
// most of the actual abusive language this audience would use or receive.
// Starter set only; needs review from someone fluent in the relevant
// regional slang, ideally several, since this varies a lot by region.
export const EXPLICIT_TERMS_HINGLISH = [
  /\bchutiya\b/i,
  /\bmadarchod\b/i,
  /\bbehenchod\b/i,
  /\bbhosdi\w*\b/i,
  /\bgaand\w*\b/i,
  /\blund\w*\b/i,
  /\brandi\b/i,
  /\bharami\b/i,
  /\bchod\w*\b/i,
];

// Phrasing that indicates solicitation — pushing off-platform contact,
// money-for-attention framing, or requests for images — rather than a
// single bad word. These are the patterns predators actually use to route
// around a naive word filter, per the product owner's own description.
export const SOLICITATION_PATTERNS = [
  /\b(send|share)\s+(me\s+)?(a\s+)?(pic|pics|photo|selfie)/i,
  /\b(insta|instagram|whatsapp|snap(chat)?)\s*(id|number|handle)?\b.{0,15}\b(dm|message|add|follow)/i,
  /\bsugar\s*(daddy|baby|mommy)\b/i,
  /\b(pay|pe|paytm|gpay|upi)\b.{0,20}\b(you|u)\b/i,
  /\bcam\s*(show|chat)\b/i,
];

export const ALL_EXPLICIT_PATTERNS = [
  ...EXPLICIT_TERMS_EN,
  ...EXPLICIT_TERMS_HINGLISH,
  ...SOLICITATION_PATTERNS,
];
