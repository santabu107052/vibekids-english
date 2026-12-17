// Dịch Việt→Anh & chấm điểm speaking qua Groq (Whisper + Llama) hoặc Gemini Audio REST, có tự động dự phòng lẫn nhau.
const KEY_STORE = 'vibekids_gemini_api_key';
const GROQ_KEY_STORE = 'vibekids_groq_api_key';
const PROVIDER_STORE = 'vibekids_ai_provider';
const LIVE_MODEL_STORE = 'vibekids_gemini_audio_model';
export const DEFAULT_TEXT_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_LIVE_MODEL = ''; // rỗng = dùng DEFAULT_TEXT_MODEL (gemini-3.5-flash-lite)
export const GROQ_WHISPER_MODEL = 'whisper-large-v3-turbo';
export const GROQ_CHAT_MODEL = 'llama-3.3-70b-versatile';

export type Tone = 'polite' | 'casual' | 'formal';
export type AiProvider = 'groq' | 'gemini';

let groqModelsCache: { key: string; chat: string[]; whisper: string } | null = null;

export const getStoredKey = (): string => localStorage.getItem(KEY_STORE) || '';
export const getGeminiKey = (): string => getStoredKey();
export const setGeminiKey = (k: string) => { const v = k.trim(); if (!v) localStorage.removeItem(KEY_STORE); else localStorage.setItem(KEY_STORE, v); };
export const getGroqKey = (): string => localStorage.getItem(GROQ_KEY_STORE) || '';
export const setGroqKey = (k: string) => {
  groqModelsCache = null;
  const v = k.trim();
  if (!v) localStorage.removeItem(GROQ_KEY_STORE);
  else localStorage.setItem(GROQ_KEY_STORE, v);
};
export const getAiProvider = (): AiProvider => {
  const saved = localStorage.getItem(PROVIDER_STORE);
  if (saved === 'groq' || saved === 'gemini') return saved;
  return getGroqKey() ? 'groq' : 'gemini';
};
export const setAiProvider = (p: AiProvider) => localStorage.setItem(PROVIDER_STORE, p);
export const hasAiKey = (): boolean => Boolean(getGeminiKey() || getGroqKey());
export const getLiveModel = (): string => localStorage.getItem(LIVE_MODEL_STORE) || '';
export const setLiveModel = (m: string) => localStorage.setItem(LIVE_MODEL_STORE, m.trim());

const TONE_DESC: Record<Tone, string> = {
  polite: 'lịch sự, tự nhiên (polite everyday English)',
  casual: 'thân mật, đời thường (casual, friendly)',
  formal: 'trang trọng (formal)',
};

export interface TranslateResult {
  english: string;
  phonetic: string;
  noteVi: string;
  provider?: AiProvider;
}

async function translateWithGemini(vi: string, tone: Tone, key: string): Promise<TranslateResult> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_TEXT_MODEL}:generateContent?key=${encodeURIComponent(key)}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `Dịch câu tiếng Việt sau sang tiếng Anh tự nhiên như người bản xứ. Sắc thái: ${TONE_DESC[tone]}.\nCâu: "${vi}"\nTrả JSON: english (câu dịch), phonetic (phiên âm IPA ngắn gọn cả câu), noteVi (1 câu tiếng Việt lưu ý cách dùng/phát âm).` }] }],
        generationConfig: {
          temperature: 0.3,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: { english: { type: 'STRING' }, phonetic: { type: 'STRING' }, noteVi: { type: 'STRING' } },
            required: ['english', 'phonetic', 'noteVi'],
          },
        },
      }),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      throw new Error(e?.error?.message || `Lỗi Gemini (${res.status})`);
    }
    const data = await res.json();
    const parsed = JSON.parse(data.candidates[0].content.parts[0].text) as TranslateResult;
    return { ...parsed, provider: 'gemini' };
  } finally {
    clearTimeout(t);
  }
}

async function translateWithGroq(vi: string, tone: Tone, key: string): Promise<TranslateResult> {
  const parsed = await groqChatJson<TranslateResult>(
    'Bạn là giáo viên tiếng Anh cho người Việt. Luôn trả về đúng 1 đối tượng JSON thuần hợp lệ.',
    `Dịch câu tiếng Việt sau sang tiếng Anh tự nhiên như người bản xứ. Sắc thái: ${TONE_DESC[tone]}.\nCâu: "${vi}"\nTrả về JSON gồm đúng 3 trường: english (câu dịch), phonetic (phiên âm IPA ngắn gọn cả câu), noteVi (1 câu tiếng Việt lưu ý cách dùng/phát âm).`,
    key,
    0.3,
  );
  return {
    english: String(parsed.english ?? ''),
    phonetic: String(parsed.phonetic ?? ''),
    noteVi: String(parsed.noteVi ?? ''),
    provider: 'groq',
  };
}

export async function translateViToEn(vi: string, tone: Tone): Promise<TranslateResult> {
  const groqKey = getGroqKey();
  const geminiKey = getGeminiKey();
  return runWithFallback({
    groq: groqKey ? () => translateWithGroq(vi, tone, groqKey) : undefined,
    gemini: geminiKey ? () => translateWithGemini(vi, tone, geminiKey) : undefined,
  });
}

export interface SpeakingScore {
  heardText: string;
  score: number;
  highlights: string;
  mistakes: string;
  feedbackVi: string;
  tipVi: string;
  provider?: AiProvider;
}

export interface PcmResult {
  base64: string;
  wavBlob: Blob;
  speechDetected: boolean;
  peakRms: number;
}

export interface RecorderOptions {
  /** Tự dừng khi nhận diện người nói đã nói xong (rảnh tay). */
  autoStop?: boolean;
  onAutoStop?: () => void;
  silenceMs?: number; // im lặng bao lâu sau khi nói thì dừng
  noSpeechMs?: number; // không ai nói thì dừng sau
  maxMs?: number;
}

/** Ghi âm PCM 16kHz mono (Int16) bằng Web Audio, có VAD tự dừng khi nói xong. */
export class PcmRecorder {
  private ctx?: AudioContext;
  private stream?: MediaStream;
  private proc?: ScriptProcessorNode;
  private src?: MediaStreamAudioSourceNode; // giữ tham chiếu, tránh bị GC làm mất tiếng
  private chunks: Float32Array[] = [];
  private speechDetected = false;
  private peakRms = 0;
  private fired = false;
  constructor(private opts: RecorderOptions = {}) {}

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: true } });
    this.ctx = new AudioContext();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.src = src;
    this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
    const silenceMs = this.opts.silenceMs ?? 900;
    const noSpeechMs = this.opts.noSpeechMs ?? 8000;
    const maxMs = this.opts.maxMs ?? 20000;
    const t0 = performance.now();
    let lastVoice = 0;
    let voiceMs = 0;
    let floor = 0;
    let calib = 0;
    this.proc.onaudioprocess = (e) => {
      const data = new Float32Array(e.inputBuffer.getChannelData(0));
      this.chunks.push(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      if (rms > this.peakRms) this.peakRms = rms;
      if (!this.opts.autoStop || this.fired) return;
      const now = performance.now();
      if (calib < 4) { floor += rms / 4; calib++; return; } // ~0.35s đầu: đo tiếng ồn nền
      const threshold = Math.max(0.0025, floor * 3);
      const dur = (data.length / (this.ctx?.sampleRate ?? 48000)) * 1000;
      if (rms > threshold) { voiceMs += dur; lastVoice = now; if (voiceMs > 120) this.speechDetected = true; }
      const elapsed = now - t0;
      const done = this.speechDetected ? now - lastVoice > silenceMs : elapsed > noSpeechMs;
      if (done || elapsed > maxMs) { this.fired = true; this.opts.onAutoStop?.(); }
    };
    src.connect(this.proc);
    this.proc.connect(this.ctx.destination);
  }

  async stop(): Promise<PcmResult> {
    const rate = this.ctx?.sampleRate ?? 48000;
    this.src?.disconnect();
    this.proc?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    await this.ctx?.close();
    const total = this.chunks.reduce((n, c) => n + c.length, 0);
    const all = new Float32Array(total);
    let o = 0;
    for (const c of this.chunks) { all.set(c, o); o += c.length; }
    this.chunks = [];
    const ratio = rate / 16000;
    const outLen = Math.floor(all.length / ratio);
    const pcm = new Int16Array(outLen);
    let peak = 0;
    for (let i = 0; i < all.length; i++) { const a = Math.abs(all[i]); if (a > peak) peak = a; }
    const gain = peak > 0.001 && peak < 0.5 ? Math.min(40, 0.8 / peak) : 1; // mic nhỏ → khuếch đại cho Gemini nghe rõ
    for (let i = 0; i < outLen; i++) {
      const v = Math.max(-1, Math.min(1, all[Math.floor(i * ratio)] * gain));
      pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    const bytes = new Uint8Array(pcm.buffer);
    // WAV (44-byte header + PCM16 16kHz mono) dùng cho cả generateContent (audio/wav) và phát lại
    const wav = new ArrayBuffer(44 + bytes.length);
    const dv = new DataView(wav);
    const w = (off: number, str: string) => { for (let i = 0; i < str.length; i++) dv.setUint8(off + i, str.charCodeAt(i)); };
    w(0, 'RIFF'); dv.setUint32(4, 36 + bytes.length, true); w(8, 'WAVE'); w(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, 16000, true); dv.setUint32(28, 32000, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    w(36, 'data'); dv.setUint32(40, bytes.length, true);
    new Uint8Array(wav, 44).set(bytes);
    const wavBytes = new Uint8Array(wav);
    let bin = '';
    for (let i = 0; i < wavBytes.length; i += 0x8000) bin += String.fromCharCode(...wavBytes.subarray(i, i + 0x8000));
    return { base64: btoa(bin), wavBlob: new Blob([wav], { type: 'audio/wav' }), speechDetected: this.speechDetected || this.peakRms > 0.003, peakRms: this.peakRms };
  }
}

/** Đọc to nhận xét bằng giọng tiếng Việt. */
export function speakVi(text: string) {
  if (!('speechSynthesis' in window) || !text) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'vi-VN';
  u.rate = 1;
  window.speechSynthesis.speak(u);
}

function normalizeEn(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = i - 1;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

function computeTextMatch(heard: string, target: string): number {
  const h = normalizeEn(heard);
  const t = normalizeEn(target);
  if (!h) return 0;
  if (h === t) return 100;
  if (!t) return 0;

  const charScore = Math.round((1 - levenshtein(h, t) / Math.max(h.length, t.length)) * 100);
  const tWords = t.split(' ');
  const hWordsRaw = h.split(' ');

  if (tWords.length === 1) {
    const hWords = hWordsRaw.filter((w, i) => !(i === 0 && (w === 'a' || w === 'an' || w === 'the') && hWordsRaw.length > 1));
    const targetWord = tWords[0];
    let best = 0;
    for (const w of hWords) {
      const s = Math.round((1 - levenshtein(w, targetWord) / Math.max(w.length, targetWord.length)) * 100);
      if (s > best) best = s;
    }
    const extraPenalty = Math.max(0, hWords.length - 1) * 15;
    return Math.max(0, Math.min(100, best - extraPenalty));
  }

  const used = new Set<number>();
  let matched = 0;
  for (const tw of tWords) {
    const idx = hWordsRaw.findIndex((hw, i) => {
      if (used.has(i)) return false;
      if (hw === tw) return true;
      return tw.length >= 4 && levenshtein(hw, tw) <= 1;
    });
    if (idx >= 0) {
      used.add(idx);
      matched++;
    }
  }
  const precision = matched / hWordsRaw.length;
  const recall = matched / tWords.length;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const wordScore = Math.round(f1 * 100);
  return Math.max(0, Math.min(100, Math.round(0.6 * wordScore + 0.4 * charScore)));
}

async function callGeminiJson<T>(
  url: string,
  parts: unknown[],
  schema: Record<string, unknown>,
  temperature: number,
  timeoutMs = 15000,
): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          temperature,
          responseMimeType: 'application/json',
          responseSchema: schema,
        },
      }),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      throw new Error(e?.error?.message || `Lỗi API (${res.status})`);
    }
    const data = await res.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!raw) throw new Error('Không nhận được kết quả chấm điểm từ Gemini, thử lại nhé.');
    return JSON.parse(raw) as T;
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      throw new Error('Kết nối quá lâu (15 giây), bấm Thử lại nhé.');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function base64ToWavBlob(b64: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: 'audio/wav' });
}

async function discoverGroqModels(key: string): Promise<{ chat: string[]; whisper: string }> {
  if (groqModelsCache && groqModelsCache.key === key) return groqModelsCache;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      method: 'GET',
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      throw new Error(e?.error?.message || `Không lấy được danh sách model Groq (${res.status})`);
    }
    const data = await res.json();
    const ids: string[] = ((data?.data as Array<{ id?: string; active?: boolean }>) || [])
      .filter((m) => m.active !== false && typeof m.id === 'string')
      .map((m) => m.id as string);

    const whisper =
      ids.find((id) => id === 'whisper-large-v3-turbo') ||
      ids.find((id) => id === 'whisper-large-v3') ||
      ids.find((id) => /whisper/i.test(id)) ||
      GROQ_WHISPER_MODEL;

    const chatCandidates = ids.filter((id) => !/whisper|tts|guard|safeguard|embed|orpheus|playai|allam|compound/i.test(id));
    const priorityScore = (id: string): number => {
      if (id === 'llama-3.3-70b-versatile') return 1;
      if (/llama-4/i.test(id)) return 2;
      if (id === 'llama-3.1-8b-instant') return 3;
      if (/qwen/i.test(id)) return 4;
      if (id === 'openai/gpt-oss-20b' || id === 'openai/gpt-oss-120b') return 5;
      return 6;
    };
    const chat = [...chatCandidates].sort((a, b) => priorityScore(a) - priorityScore(b));
    if (chat.length === 0) {
      throw new Error('Tài khoản Groq này chưa có model chat nào khả dụng.');
    }
    groqModelsCache = { key, chat, whisper };
    return groqModelsCache;
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      throw new Error('Groq phản hồi quá lâu khi lấy danh sách model.');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function groqTranscribe(wavBase64: string, key: string): Promise<string> {
  const { whisper } = await discoverGroqModels(key);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const form = new FormData();
    form.append('file', base64ToWavBlob(wavBase64), 'recording.wav');
    form.append('model', whisper);
    form.append('response_format', 'json');
    form.append('temperature', '0');

    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${key}` },
      body: form,
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      throw new Error(e?.error?.message || `Lỗi Groq Whisper (${res.status})`);
    }
    const data = await res.json();
    return String(data?.text ?? '').trim();
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      throw new Error('Groq phản hồi quá lâu (15 giây).');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function groqChatJson<T>(system: string, user: string, key: string, temperature: number, timeoutMs = 15000): Promise<T> {
  const discovered = await discoverGroqModels(key);
  const candidates = discovered.chat.slice(0, 3);
  let lastErr: Error = new Error('Không gọi được Groq chat.');

  for (const model of candidates) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          temperature,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        const msg = e?.error?.message || `Lỗi Groq (${res.status})`;
        lastErr = new Error(msg);
        if ([400, 404, 429, 500, 503].includes(res.status)) continue;
        throw lastErr;
      }
      const data = await res.json();
      const raw = String(data?.choices?.[0]?.message?.content ?? '');
      if (!raw) {
        lastErr = new Error('Không nhận được kết quả từ Groq.');
        continue;
      }
      const jsonText = raw.match(/\{[\s\S]*\}/)?.[0] ?? raw;
      const parsed = JSON.parse(jsonText) as T;
      if (groqModelsCache && groqModelsCache.key === key) {
        groqModelsCache.chat = [model, ...groqModelsCache.chat.filter((m) => m !== model)];
      }
      return parsed;
    } catch (e) {
      if ((e as Error).name === 'AbortError') {
        lastErr = new Error('Groq phản hồi quá lâu (15 giây).');
      } else {
        lastErr = e as Error;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

function capScoreByMatch(rawScore: number, textMatch: number): number {
  let finalScore = Math.max(0, Math.min(100, Math.round(Number(rawScore) || 0)));
  if (textMatch < 35) {
    finalScore = Math.min(finalScore, Math.max(5, Math.round(textMatch * 0.85)));
  } else if (textMatch < 65) {
    finalScore = Math.min(finalScore, Math.round(textMatch + 8));
  } else if (textMatch < 85) {
    finalScore = Math.min(finalScore, Math.round(textMatch + 5));
  }
  return finalScore;
}

async function runWithFallback<T>(fns: { groq?: () => Promise<T>; gemini?: () => Promise<T> }): Promise<T> {
  const pref = getAiProvider();
  const order: Array<{ name: string; fn: () => Promise<T> }> = [];
  if (pref === 'groq') {
    if (fns.groq) order.push({ name: 'Groq', fn: fns.groq });
    if (fns.gemini) order.push({ name: 'Gemini', fn: fns.gemini });
  } else {
    if (fns.gemini) order.push({ name: 'Gemini', fn: fns.gemini });
    if (fns.groq) order.push({ name: 'Groq', fn: fns.groq });
  }
  if (order.length === 0) {
    throw new Error('Chưa có API Key (bấm ⚙️ để nhập Groq hoặc Gemini key).');
  }
  let firstErr: Error | null = null;
  for (const item of order) {
    try {
      return await item.fn();
    } catch (e) {
      if (!firstErr) firstErr = e as Error;
      else throw new Error(`${order[0].name}: ${firstErr.message} | ${item.name}: ${(e as Error).message}`);
    }
  }
  throw firstErr!;
}

async function scoreWithGemini(wavBase64: string, target: string, kid: boolean, key: string): Promise<SpeakingScore> {
  const model = getLiveModel() || DEFAULT_TEXT_MODEL;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const audioPart = { inlineData: { mimeType: 'audio/wav', data: wavBase64 } };

  // Bước 1: Blind ASR (tuyệt đối không nhắc tới target để tránh AI tự sửa hộ)
  const asr = await callGeminiJson<{ heardText?: string }>(
    url,
    [
      audioPart,
      { text: 'Listen carefully to this audio and transcribe verbatim what the speaker actually said (in English, or Vietnamese/other sounds if spoken). Do NOT guess or auto-correct. If silent or unintelligible noise only, return an empty string.' },
    ],
    {
      type: 'OBJECT',
      properties: { heardText: { type: 'STRING' } },
      required: ['heardText'],
    },
    0,
  );

  const heardText = String(asr.heardText ?? '').trim();
  if (!heardText) {
    return {
      heardText: '(không nghe rõ)',
      score: 0,
      highlights: 'Chưa có',
      mistakes: 'Không nghe thấy lời nói rõ ràng trong đoạn ghi âm.',
      feedbackVi: 'Máy chưa nghe rõ bạn đọc từ nào. Hãy nói to, rõ và sát micro hơn nhé.',
      tipVi: `Nghe mẫu rồi đọc chậm lại "${target}".`,
      provider: 'gemini',
    };
  }

  const textMatch = computeTextMatch(heardText, target);

  // Bước 2: Chấm phát âm nghiêm khắc dựa trên audio + bản chép độc lập
  const kidNote = kid
    ? '\nĐối tượng là TRẺ EM 6-10 tuổi học từ đơn: giữ lời nhận xét thân thiện, dễ hiểu, khích lệ nhưng TUYỆT ĐỐI không nâng điểm ảo — đọc sai vẫn chấm điểm thấp đúng thực tế và chỉ rõ 1 âm cần sửa.'
    : '';
  const evalPrompt = `Bạn là giáo viên phát âm tiếng Anh (en-US) nghiêm khắc và trung thực cho người Việt.${kidNote}
Nghe lại audio ở trên và chấm phát âm dựa trên các dữ kiện thực tế sau:
- Câu/từ mẫu cần đọc: "${target}"
- Bản chép độc lập nghe được từ audio: "${heardText}"
- Độ khớp từ ước lượng: ${textMatch}/100

Thang điểm nghiêm khắc BẮT BUỘC (cấm chấm nới tay, cấm cho 90-95 khi có lỗi):
- 0-30: Đọc sai từ hoàn toàn, nói ngôn ngữ khác, hoặc không khớp câu mẫu.
- 31-59: Đọc thiếu nhiều từ, sai từ chính, hoặc phát âm sai nặng khó nhận ra.
- 60-74: Đọc gần đúng từ nhưng nuốt âm cuối (/t/, /d/, /s/, /k/, /p/), sai nguyên âm, sai trọng âm rõ rệt, hoặc thiếu 1-2 từ.
- 75-86: Đọc đúng từ, hiểu được nhưng còn lỗi phát âm nhẹ (âm cuối mờ, ngữ điệu cứng, vài âm chưa chuẩn).
- 87-100: CHỈ chấm khi nghe audio thấy phát âm thực sự rõ cả phụ âm đầu, nguyên âm, âm cuối, trọng âm và không thiếu từ.

Trả về JSON gồm: score (số nguyên 0-100), highlights (điểm tốt cụ thể, nếu đọc sai hết thì ghi "Chưa có"), mistakes (lỗi sai cụ thể, không bỏ trống nếu < 95), feedbackVi (2-3 câu tiếng Việt ngắn gọn, đúng thực tế), tipVi (1 mẹo khẩu hình/trọng âm cho từ khó nhất).`;

  const j = await callGeminiJson<{
    score?: number;
    highlights?: string;
    mistakes?: string;
    feedbackVi?: string;
    tipVi?: string;
  }>(
    url,
    [audioPart, { text: evalPrompt }],
    {
      type: 'OBJECT',
      properties: {
        score: { type: 'INTEGER' },
        highlights: { type: 'STRING' },
        mistakes: { type: 'STRING' },
        feedbackVi: { type: 'STRING' },
        tipVi: { type: 'STRING' },
      },
      required: ['score', 'highlights', 'mistakes', 'feedbackVi', 'tipVi'],
    },
    0.1,
  );

  const clean = (v: unknown) => String(v ?? '');
  return {
    heardText,
    score: capScoreByMatch(Number(j.score) || 0, textMatch),
    highlights: clean(j.highlights),
    mistakes: clean(j.mistakes),
    feedbackVi: clean(j.feedbackVi),
    tipVi: clean(j.tipVi),
    provider: 'gemini',
  };
}

async function scoreWithGroq(wavBase64: string, target: string, kid: boolean, key: string): Promise<SpeakingScore> {
  const heardText = await groqTranscribe(wavBase64, key);
  if (!heardText) {
    return {
      heardText: '(không nghe rõ)',
      score: 0,
      highlights: 'Chưa có',
      mistakes: 'Không nghe thấy lời nói rõ ràng trong đoạn ghi âm.',
      feedbackVi: 'Máy chưa nghe rõ bạn đọc từ nào. Hãy nói to, rõ và sát micro hơn nhé.',
      tipVi: `Nghe mẫu rồi đọc chậm lại "${target}".`,
      provider: 'groq',
    };
  }

  const textMatch = computeTextMatch(heardText, target);
  const kidNote = kid
    ? '\nĐối tượng là TRẺ EM 6-10 tuổi học từ đơn: giữ lời nhận xét thân thiện, dễ hiểu, khích lệ nhưng TUYỆT ĐỐI không nâng điểm ảo — đọc sai vẫn chấm điểm thấp đúng thực tế và chỉ rõ 1 âm cần sửa.'
    : '';

  const userPrompt = `Chấm phát âm tiếng Anh (en-US) cho người Việt.${kidNote}
Dữ kiện thực tế từ hệ thống nhận diện Whisper độc lập:
- Câu/từ mẫu cần đọc: "${target}"
- Bản chép thực tế nghe được: "${heardText}"
- Độ khớp từ ước lượng: ${textMatch}/100

Thang điểm nghiêm khắc BẮT BUỘC (cấm chấm nới tay, cấm cho 90-95 khi có lỗi):
- 0-30: Đọc sai từ hoàn toàn, nói ngôn ngữ khác, hoặc không khớp câu mẫu.
- 31-59: Đọc thiếu nhiều từ, sai từ chính, hoặc phát âm bị biến âm nặng khiến Whisper nghe nhầm sang từ khác.
- 60-74: Đọc gần đúng từ nhưng nghe nhầm phụ âm cuối (/t/, /d/, /s/, /k/, /p/), sai nguyên âm, sai trọng âm, hoặc thiếu 1-2 từ.
- 75-86: Đọc khớp từ, hiểu được nhưng còn lỗi nhẹ hoặc thiếu tự nhiên.
- 87-100: Khớp chuẩn xác hoàn toàn với mẫu, rõ từ và âm cuối.

Trả về đúng 1 đối tượng JSON gồm các trường: score (số nguyên 0-100), highlights (điểm tốt cụ thể, nếu đọc sai hết thì ghi "Chưa có"), mistakes (lỗi sai cụ thể dựa vào sự khác biệt giữa "${heardText}" và "${target}"), feedbackVi (2-3 câu tiếng Việt ngắn gọn, đúng thực tế), tipVi (1 mẹo khẩu hình/trọng âm cho từ khó nhất).`;

  const j = await groqChatJson<{
    score?: number;
    highlights?: string;
    mistakes?: string;
    feedbackVi?: string;
    tipVi?: string;
  }>(
    'Bạn là giáo viên phát âm tiếng Anh (en-US) nghiêm khắc và trung thực cho người Việt. Luôn trả về đúng 1 đối tượng JSON hợp lệ.',
    userPrompt,
    key,
    0.1,
  );

  const clean = (v: unknown) => String(v ?? '');
  return {
    heardText,
    score: capScoreByMatch(Number(j.score) || 0, textMatch),
    highlights: clean(j.highlights),
    mistakes: clean(j.mistakes),
    feedbackVi: clean(j.feedbackVi),
    tipVi: clean(j.tipVi),
    provider: 'groq',
  };
}

/** Chấm phát âm 2 bước: tự động dùng Groq hoặc Gemini theo ưu tiên và dự phòng lẫn nhau. */
export async function scoreSpeakingLive(wavBase64: string, target: string, kid = false): Promise<SpeakingScore> {
  const groqKey = getGroqKey();
  const geminiKey = getGeminiKey();
  return runWithFallback({
    groq: groqKey ? () => scoreWithGroq(wavBase64, target, kid, groqKey) : undefined,
    gemini: geminiKey ? () => scoreWithGemini(wavBase64, target, kid, geminiKey) : undefined,
  });
}
