import {
  getAzureKey, setAzureKey, getAzureRegion, setAzureRegion, scoreSpeakingAzure,
} from './azureSpeech';
export { getAzureKey, setAzureKey, getAzureRegion, setAzureRegion };

// Dịch Việt→Anh (Gemini REST) & chấm điểm speaking (ưu tiên Azure Speech Pronunciation Assessment, dự phòng Gemini Audio).
const KEY_STORE = 'vibekids_gemini_api_key';
const LIVE_MODEL_STORE = 'vibekids_gemini_audio_model';
export const DEFAULT_TEXT_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_LIVE_MODEL = ''; // rỗng = dùng DEFAULT_TEXT_MODEL (gemini-3.5-flash-lite)

export type Tone = 'polite' | 'casual' | 'formal';

export const getStoredKey = (): string => localStorage.getItem(KEY_STORE) || '';
export const getGeminiKey = (): string => getStoredKey();
export const hasSpeakingKey = (): boolean => Boolean(getAzureKey() || getGeminiKey());
export const setGeminiKey = (k: string) => { const v = k.trim(); if (!v) localStorage.removeItem(KEY_STORE); else localStorage.setItem(KEY_STORE, v); };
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
}

export async function translateViToEn(vi: string, tone: Tone): Promise<TranslateResult> {
  const key = getGeminiKey();
  if (!key) throw new Error('Chưa có Gemini API Key (bấm ⚙️ để nhập).');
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
      throw new Error(e?.error?.message || `Lỗi API (${res.status})`);
    }
    const data = await res.json();
    return JSON.parse(data.candidates[0].content.parts[0].text);
  } finally {
    clearTimeout(t);
  }
}

export interface SpeakingScore {
  heardText: string;
  score: number;
  highlights: string;
  mistakes: string;
  feedbackVi: string;
  tipVi: string;
  provider?: 'azure' | 'gemini';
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

/** Chấm phát âm qua Gemini Audio REST (2 bước Blind ASR + Strict Grader). */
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

  // Khóa trần điểm xác định trong code theo textMatch
  let finalScore = Math.max(0, Math.min(100, Math.round(Number(j.score) || 0)));
  if (textMatch < 35) {
    finalScore = Math.min(finalScore, Math.max(5, Math.round(textMatch * 0.85)));
  } else if (textMatch < 65) {
    finalScore = Math.min(finalScore, Math.round(textMatch + 8));
  } else if (textMatch < 85) {
    finalScore = Math.min(finalScore, Math.round(textMatch + 5));
  }

  const clean = (v: unknown) => String(v ?? '');
  return {
    heardText,
    score: finalScore,
    highlights: clean(j.highlights),
    mistakes: clean(j.mistakes),
    feedbackVi: clean(j.feedbackVi),
    tipVi: clean(j.tipVi),
    provider: 'gemini',
  };
}

/** Chấm phát âm: ưu tiên Azure Speech Pronunciation Assessment (nếu có key), tự dự phòng Gemini Audio. */
export async function scoreSpeakingLive(wavBase64: string, target: string, kid = false): Promise<SpeakingScore> {
  const azureKey = getAzureKey();
  const geminiKey = getGeminiKey();

  if (azureKey) {
    try {
      return await scoreSpeakingAzure(wavBase64, target, kid);
    } catch (azureErr) {
      if (geminiKey) {
        try {
          return await scoreWithGemini(wavBase64, target, kid, geminiKey);
        } catch (geminiErr) {
          throw new Error(`Azure: ${(azureErr as Error).message} | Gemini: ${(geminiErr as Error).message}`);
        }
      }
      throw azureErr;
    }
  }

  if (!geminiKey) {
    throw new Error('Chưa có Azure Speech Key hoặc Gemini API Key (bấm ⚙️ để nhập).');
  }
  return scoreWithGemini(wavBase64, target, kid, geminiKey);
}
