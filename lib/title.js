import Anthropic from '@anthropic-ai/sdk';

const TITLE_SYSTEM_PROMPT = `You are an expert social media video editor (TikTok, YouTube Shorts, Instagram Reels).
Your job is to generate a short, punchy, high-converting hook title for a video based on its transcript.

Rules:
- Keep the title short, punchy, and attention-grabbing (3 to 7 words max).
- Write it in the main language of the video transcript (if the video speech is in English, write a punchy English title; if Chinese, write a natural Chinese hook).
- Pick ONE key word from the title to be highlighted in accent color (usually the last word or the single most dramatic word).
- Do not wrap the title in quotes or add extra markdown formatting.
- Return JSON strictly matching the schema: { "title": "...", "accent": "..." }`;

async function generateTitleWithClaude(transcriptText) {
  const client = new Anthropic();
  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      accent: { type: 'string' },
    },
    required: ['title', 'accent'],
    additionalProperties: false,
  };

  const response = await client.messages.create({
    model: 'claude-haiku-4-5',
    max_tokens: 1000,
    system: TITLE_SYSTEM_PROMPT,
    output_config: { format: { type: 'json_schema', schema } },
    messages: [
      {
        role: 'user',
        content: `Here is the transcript of a video:\n\n"${transcriptText.slice(0, 3500)}"\n\nGenerate a compelling video title hook and single accent word to highlight.`,
      },
    ],
  });

  const text = response.content.find((b) => b.type === 'text')?.text ?? '';
  const parsed = JSON.parse(text);
  const title = (parsed.title || '').trim();
  const accent = (parsed.accent || '').trim();

  if (!title) throw new Error('Empty title from Claude');
  return { title, accent };
}

function generateTitleFallback(segments) {
  const texts = (Array.isArray(segments) ? segments : [])
    .map((s) => (typeof s === 'string' ? s : s?.sourceText || s?.text || s?.zh || ''))
    .filter(Boolean);

  const fullText = texts.join(' ').replace(/\s+/g, ' ').trim();
  if (!fullText) {
    return { title: 'Watch This Video', accent: 'Video' };
  }

  const sentences = fullText.split(/(?<=[.!?])\s+/).filter(Boolean);
  let candidate = sentences[0] || fullText;
  candidate = candidate.replace(/^[“"'\s]+|[”"'\s]+$/g, '').trim();

  const words = candidate.split(/\s+/).map((w) => w.replace(/^[^\w\u4e00-\u9fa5]+|[^\w\u4e00-\u9fa5]+$/g, '')).filter(Boolean);

  let titleWords;
  if (words.length >= 3 && words.length <= 7) {
    titleWords = words;
  } else if (words.length > 7) {
    titleWords = words.slice(0, 6);
  } else {
    titleWords = words;
  }

  let rawTitle = titleWords.join(' ');
  if (!rawTitle) rawTitle = 'Featured Story';

  const title = rawTitle.charAt(0).toUpperCase() + rawTitle.slice(1);
  const lastWord = titleWords[titleWords.length - 1] || 'Story';

  return {
    title,
    accent: lastWord,
  };
}

export async function generateTitleFromTranscript(segments) {
  const texts = (Array.isArray(segments) ? segments : [])
    .map((s) => (typeof s === 'string' ? s : s?.sourceText || s?.text || s?.zh || ''))
    .filter(Boolean);
  const transcriptText = texts.join(' ').trim();

  if (process.env.ANTHROPIC_API_KEY && transcriptText.length > 10) {
    try {
      return await generateTitleWithClaude(transcriptText);
    } catch (err) {
      console.error('Claude title generation failed, falling back:', err.message);
    }
  }

  return generateTitleFallback(segments);
}
