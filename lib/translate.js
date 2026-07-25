import Anthropic from '@anthropic-ai/sdk';

const SYSTEM = `You translate short-form video (TikTok) subtitles from English to natural, conversational Simplified Chinese.
Rules:
- Match the casual, energetic tone of the speaker. Use natural spoken Chinese, not stiff textbook translations.
- Keep internet slang and vibes appropriate for Chinese social media (抖音/小红书 style) where it fits.
- Keep each line short enough to read as a subtitle. Do not merge or split lines.
- Keep proper nouns, app names, and brand names in their original form when Chinese users would recognize them.
- Return exactly one translation per input line, in the same order.`;

async function translateWithClaude(texts) {
  const client = new Anthropic();
  const schema = {
    type: 'object',
    properties: {
      lines: { type: 'array', items: { type: 'string' } },
    },
    required: ['lines'],
    additionalProperties: false,
  };
  const response = await client.messages.create({
    model: 'claude-haiku-4-5',
    max_tokens: 8000,
    system: SYSTEM,
    output_config: { format: { type: 'json_schema', schema } },
    messages: [
      {
        role: 'user',
        content:
          `Translate these ${texts.length} subtitle lines to Simplified Chinese. ` +
          `Return JSON with a "lines" array of exactly ${texts.length} strings.\n\n` +
          texts.map((t, i) => `${i + 1}. ${t}`).join('\n'),
      },
    ],
  });
  const text = response.content.find((b) => b.type === 'text')?.text ?? '';
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed.lines) || parsed.lines.length !== texts.length) {
    throw new Error(`Claude returned ${parsed.lines?.length} lines for ${texts.length} inputs`);
  }
  return parsed.lines;
}

async function translateLineFree(text) {
  const url =
    'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=' +
    encodeURIComponent(text);
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`translate endpoint HTTP ${res.status}`);
  const data = await res.json();
  return (data[0] || []).map((part) => part[0]).join('');
}

async function translateWithFreeEndpoint(texts, onProgress) {
  const out = [];
  for (let i = 0; i < texts.length; i++) {
    out.push(await translateLineFree(texts[i]));
    onProgress?.(`translating ${i + 1}/${texts.length}`);
  }
  return out;
}

// Translate a single piece of on-screen text (title/hook). Returns { engine, zh }
export async function translateText(text) {
  const { engine, translations } = await translateSegments([text]);
  return { engine, zh: translations[0] || '' };
}

// Returns { engine: 'claude' | 'free', translations: string[] }
export async function translateSegments(texts, { onProgress } = {}) {
  if (texts.length === 0) return { engine: 'none', translations: [] };
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      onProgress?.('translating with Claude');
      return { engine: 'claude', translations: await translateWithClaude(texts) };
    } catch (err) {
      console.error('Claude translation failed, falling back:', err.message);
    }
  }
  return { engine: 'free', translations: await translateWithFreeEndpoint(texts, onProgress) };
}
