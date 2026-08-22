const STOPWORDS = new Set([
  "i", "am", "is", "are", "a", "an", "the", "to", "for", "about", "or",
  "someone", "something", "want", "talk", "looking", "my", "me", "we",
  "you", "and", "in", "on", "of", "it", "this", "that", "with", "just",
]);

export function extractKeywords(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w && w.length > 1 && !STOPWORDS.has(w))
    .slice(0, 6);
}
