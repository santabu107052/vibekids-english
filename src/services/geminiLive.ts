// Dịch Việt→Anh & chấm điểm speaking qua Gemini Audio REST (generateContent + inlineData audio/wav).
const KEY_STORE = 'vibekids_gemini_api_key';
const LIVE_MODEL_STORE = 'vibekids_gemini_audio_model';
export const DEFAULT_TEXT_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_LIVE_MODEL = ''; // rỗng = dùng DEFAULT_TEXT_MODEL (gemini-3.5-flash-lite)

export type Tone = 'polite' | 'casual' | 'formal';

export const getStoredKey = (): string => localStorage.getItem(KEY_STORE) || '';
export const getGeminiKey = (): string => getStoredKey();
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

/** Chấm phát âm bằng Gemini Audio REST (generateContent + audio/wav + responseSchema). */
export async function scoreSpeakingLive(wavBase64: string, target: string, kid = false): Promise<SpeakingScore> {
  const key = getGeminiKey();
  if (!key) throw new Error('Chưa có Gemini API Key (bấm ⚙️ để nhập).');
  const model = getLiveModel() || DEFAULT_TEXT_MODEL;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;

  const kidNote = kid ? '\nĐối tượng là TRẺ EM 6-10 tuổi học từ đơn: chấm khoan dung hơn, feedbackVi 2-3 câu thân thiện, dễ hiểu nhưng CHI TIẾT: nói rõ âm/từ nào bé đọc đúng, âm nào chưa chuẩn (đầu/giữa/cuối từ); highlights và mistakes phải nêu cụ thể (ví dụ âm /k/ đầu, âm /t/ cuối), không để trống; tipVi là mẹo đặt lưỡi/môi dễ làm theo.' : '';
  const prompt = `Bạn là giáo viên phát âm tiếng Anh (en-US) cho người Việt.${kidNote} Nghe audio người học vừa đọc và so với câu mẫu: "${target}".
Quy tắc: (1) heardText = phiên âm trung thực bằng chữ Latin tiếng Anh những gì người học THỰC SỰ nói, không sửa hộ cho khớp câu mẫu; (2) không nhận xét sáo rỗng, phải nêu đích danh từ/âm cụ thể (ví dụ /θ/, âm cuối -s/-ed, trọng âm, nối âm); (3) score 0-100 theo độ chính xác + độ trôi chảy; nói thiếu từ thì dưới 70.
Trả về JSON theo schema: heardText, score (số nguyên 0-100), highlights, mistakes, feedbackVi (2-3 câu tiếng Việt), tipVi (1 mẹo khẩu hình/trọng âm cho từ khó nhất).`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: prompt },
            { inlineData: { mimeType: 'audio/wav', data: wavBase64 } },
          ],
        }],
        generationConfig: {
          temperature: 0.3,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              heardText: { type: 'STRING' },
              score: { type: 'INTEGER' },
              highlights: { type: 'STRING' },
              mistakes: { type: 'STRING' },
              feedbackVi: { type: 'STRING' },
              tipVi: { type: 'STRING' },
            },
            required: ['heardText', 'score', 'highlights', 'mistakes', 'feedbackVi', 'tipVi'],
          },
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
    const j = JSON.parse(raw);
    const clean = (v: unknown) => String(v ?? '');
    return {
      heardText: clean(j.heardText),
      score: Math.max(0, Math.min(100, Math.round(Number(j.score) || 0))),
      highlights: clean(j.highlights),
      mistakes: clean(j.mistakes),
      feedbackVi: clean(j.feedbackVi),
      tipVi: clean(j.tipVi),
    };
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      throw new Error('Kết nối quá lâu (15 giây), bấm Thử lại nhé.');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
