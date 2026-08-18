const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

/**
 * Generates a short, fun icebreaker caption from both people's raw
 * thoughts. Falls back to a plain static line if the API call fails
 * or times out — a match should never be blocked by this being slow.
 */
export async function generateIcebreaker(textA, textB) {
  if (!GROQ_API_KEY) return `You're both thinking about something similar`;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000); // never block a match for more than 3s

    const res = await fetch(GROQ_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${GROQ_API_KEY}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: "llama-3.1-8b-instant",
        messages: [
          {
            role: "system",
            content:
              "You write a single short, warm, fun caption (under 12 words) that highlights what two strangers' thoughts have in common, for a chat app. No quotes, no emojis, just plain text.",
          },
          {
            role: "user",
            content: `Person A thought: "${textA}"\nPerson B thought: "${textB}"`,
          },
        ],
        max_tokens: 30,
        temperature: 0.8,
      }),
    });
    clearTimeout(timeout);

    const data = await res.json();
    const caption = data.choices?.[0]?.message?.content?.trim();
    return caption || `You're both thinking about something similar`;
  } catch (err) {
    console.error("Groq icebreaker generation failed, using fallback:", err.message);
    return `You're both thinking about something similar`;
  }
}