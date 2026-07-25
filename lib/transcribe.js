import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';

export function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ['-hide_banner', '-y', ...args]);
    let stderr = '';
    proc.stderr.on('data', (d) => (stderr += d));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(`ffmpeg exited ${code}:\n${stderr.slice(-2000)}`));
    });
  });
}

// Parse "1080x1920" from ffmpeg's stream info (ffmpeg-static ships no ffprobe)
export async function getVideoInfo(videoPath) {
  let stderr = '';
  try {
    await runFfmpeg(['-i', videoPath, '-f', 'null', '-frames:v', '1', '-an', '-sn', path.join(path.dirname(videoPath), 'null.out')]);
  } catch (e) {
    stderr = e.message;
  }
  const probe = await new Promise((resolve) => {
    const proc = spawn(ffmpegPath, ['-hide_banner', '-i', videoPath]);
    let out = '';
    proc.stderr.on('data', (d) => (out += d));
    proc.on('close', () => resolve(out));
  });
  const m = probe.match(/Video:.* (\d{2,5})x(\d{2,5})/);
  const dur = probe.match(/Duration: (\d+):(\d+):([\d.]+)/);
  return {
    width: m ? parseInt(m[1], 10) : 1080,
    height: m ? parseInt(m[2], 10) : 1920,
    duration: dur ? (+dur[1] * 3600 + +dur[2] * 60 + +dur[3]) : 0,
    hasAudio: /Audio:/.test(probe),
  };
}

export async function extractAudio(videoPath, pcmPath) {
  await runFfmpeg(['-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', '-acodec', 'pcm_f32le', pcmPath]);
}

// Transcript phrase timestamps are too coarse to reliably expose pauses inside
// a sentence. Detect them from the audio waveform so preview and export use the
// same real silence boundaries.
export async function detectSilences(videoPath, { threshold = 0.65, noise = '-35dB' } = {}) {
  const log = await runFfmpeg([
    '-i', videoPath,
    '-vn', '-af', `silencedetect=noise=${noise}:d=${threshold}`,
    '-f', 'null', '-',
  ]);
  const starts = [...log.matchAll(/silence_start:\s*([\d.]+)/g)].map((match) => Number(match[1]));
  const ends = [...log.matchAll(/silence_end:\s*([\d.]+)/g)].map((match) => Number(match[1]));
  return starts.map((start, index) => ({ start, end: ends[index] }))
    .filter((range) => Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start);
}

// Whisper timestamps cover a whole phrase. Divide long phrases into short,
// evenly timed caption cards so no more than maxWords appear at once.
export function splitSegmentsByWords(segments, maxWords = 6) {
  return segments.flatMap((segment) => {
    const words = segment.text.trim().split(/\s+/).filter(Boolean);
    if (words.length <= maxWords) return [{ ...segment }];

    const duration = Math.max(0.01, segment.end - segment.start);
    const chunks = [];
    for (let offset = 0; offset < words.length; offset += maxWords) {
      const chunkWords = words.slice(offset, offset + maxWords);
      const start = segment.start + duration * (offset / words.length);
      const end = segment.start + duration * ((offset + chunkWords.length) / words.length);
      chunks.push({ ...segment, start, end, text: chunkWords.join(' '), words: undefined });
    }
    return chunks;
  });
}

export function groupTimestampedWords(chunks, maxWords = 6) {
  const words = (chunks || []).map((chunk) => ({
    text: `${chunk?.text || ''}`.trim(),
    start: Number(chunk?.timestamp?.[0]),
    end: Number(chunk?.timestamp?.[1]),
  })).filter((word) => word.text && Number.isFinite(word.start) && Number.isFinite(word.end) && word.end > word.start);
  const segments = [];
  for (let offset = 0; offset < words.length; offset += maxWords) {
    const group = words.slice(offset, offset + maxWords);
    segments.push({
      start: group[0].start,
      end: group[group.length - 1].end,
      text: group.map((word) => word.text).join(' ').replace(/\s+([,.;:!?])/g, '$1'),
      words: group,
    });
  }
  return segments;
}

let asrPipeline = null;
let asrModelName = null;
let wordTimestampsSupported = null;

async function getPipeline(model, onProgress) {
  const modelId = `onnx-community/whisper-${model}`;
  if (asrPipeline && asrModelName === modelId) return asrPipeline;
  const { pipeline } = await import('@huggingface/transformers');
  asrPipeline = await pipeline('automatic-speech-recognition', modelId, {
    dtype: 'q8',
    progress_callback: (p) => {
      if (p.status === 'progress' && onProgress) {
        onProgress(`downloading model: ${p.file} ${Math.round(p.progress || 0)}%`);
      }
    },
  });
  asrModelName = modelId;
  return asrPipeline;
}

export async function transcribe(videoPath, workDir, { model = 'base', onProgress } = {}) {
  onProgress?.('extracting audio');
  const pcmPath = path.join(workDir, 'audio.pcm');
  await extractAudio(videoPath, pcmPath);

  const buf = await readFile(pcmPath);
  const audio = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);

  onProgress?.('loading speech model (first run downloads ~80MB)');
  const asr = await getPipeline(model, onProgress);

  onProgress?.('transcribing');
  const transcriptionOptions = {
    chunk_length_s: 30,
    stride_length_s: 5,
    language: 'english',
    task: 'transcribe',
  };
  let result;
  let usedWordTimestamps = false;
  if (wordTimestampsSupported !== false) {
    try {
      result = await asr(audio, { ...transcriptionOptions, return_timestamps: 'word' });
      wordTimestampsSupported = true;
      usedWordTimestamps = true;
    } catch (error) {
      if (!/cross attentions|output_attentions/i.test(error.message || '')) throw error;
      wordTimestampsSupported = false;
      onProgress?.('aligning subtitle timing');
    }
  }
  if (!result) result = await asr(audio, { ...transcriptionOptions, return_timestamps: true });

  const totalDur = audio.length / 16000;
  let segments = usedWordTimestamps ? groupTimestampedWords(result.chunks, 6) : [];
  if (!segments.length) {
    segments = (result.chunks || [])
      .map((c) => ({
        start: Math.max(0, c.timestamp?.[0] ?? 0),
        end: c.timestamp?.[1] ?? Math.min((c.timestamp?.[0] ?? 0) + 4, totalDur),
        text: c.text.trim(),
      }))
      .filter((s) => s.text.length > 0);
  }

  // guard against zero/negative durations
  for (const s of segments) {
    if (s.end <= s.start) s.end = s.start + 1.5;
  }
  return segments;
}
