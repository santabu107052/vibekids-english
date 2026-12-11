// Dịch Việt→Anh (REST) + chấm điểm speaking qua Gemini Live (WebSocket BidiGenerateContent).
const KEY_STORE = 'vibekids_gemini_api_key';
const LIVE_MODEL_STORE = 'vibekids_gemini_live_model_v2';
export const DEFAULT_TEXT_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_LIVE_MODEL = ''; // rỗng = tự dò model hỗ trợ bidiGenerateContent theo API key

export type Tone = 'polite' | 'casual' | 'formal';

// Key dùng nội bộ gia đình (copy từ Hanspeak theo yêu cầu chủ app).
const DEFAULT_GEMINI_API_KEY = 'AQ.Ab8RN6JCJLEWNh5yhVnEXEC6PWuvAGdBnlG8DkkXPX3EuWT0KQ';
// Xoá key hỏng cũ có thể đã bị lưu vào máy khi bấm Lưu trong ⚙️.
if (localStorage.getItem(KEY_STORE) === 'AQ.Ab8RN6IcQjuXP9t7Oyi6V7Yu-McjOVQK2X8b4wAhFQl0sUe97A') localStorage.removeItem(KEY_STORE);
export const getStoredKey = (): string => localStorage.getItem(KEY_STORE) || '';
export const getGeminiKey = (): string => getStoredKey() || DEFAULT_GEMINI_API_KEY;
export const setGeminiKey = (k: string) => { const v = k.trim(); if (!v || v === DEFAULT_GEMINI_API_KEY) localStorage.removeItem(KEY_STORE); else localStorage.setItem(KEY_STORE, v); };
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

/** Ghi âm PCM 16kHz mono (Int16) bằng Web Audio. */
export class PcmRecorder {
  private ctx?: AudioContext;
  private stream?: MediaStream;
  private proc?: ScriptProcessorNode;
  private chunks: Float32Array[] = [];

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    this.ctx = new AudioContext();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
    this.proc.onaudioprocess = (e) => this.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    src.connect(this.proc);
    this.proc.connect(this.ctx.destination);
  }

  /** Dừng và trả về base64 PCM16 @16kHz. */
  async stop(): Promise<string> {
    const rate = this.ctx?.sampleRate ?? 48000;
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
    for (let i = 0; i < outLen; i++) {
      const s = Math.max(-1, Math.min(1, all[Math.floor(i * ratio)]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const bytes = new Uint8Array(pcm.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
}

/** Tự dò model Live khả dụng của API key (hỗ trợ bidiGenerateContent). */
async function discoverLiveModel(key: string): Promise<string> {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${encodeURIComponent(key)}`);
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    throw new Error(e?.error?.message || `Không liệt kê được model (${res.status})`);
  }
  const data = await res.json();
  const names: string[] = (data.models || [])
    .filter((m: { supportedGenerationMethods?: string[] }) => m.supportedGenerationMethods?.includes('bidiGenerateContent'))
    .map((m: { name: string }) => m.name.replace(/^models\//, ''));
  const pick = names.filter(n => !/translate|transcribe|robotics/i.test(n));
  const best = ['gemini-4-live', 'gemini-3.8-live'].find(n => pick.includes(n)) || pick.find(n => /native-audio/i.test(n)) || pick[0];
  if (!best) throw new Error('API key này chưa có model Live nào (bidiGenerateContent).');
  return best;
}

/** Chấm phát âm bằng Gemini Live: gửi audio + câu mẫu qua WebSocket, nhận JSON dạng text. */
export async function scoreSpeakingLive(pcmBase64: string, target: string): Promise<SpeakingScore> {
  const key = getGeminiKey();
  if (!key) throw new Error('Chưa có Gemini API Key (bấm ⚙️ để nhập).');
  const model = getLiveModel() || (await discoverLiveModel(key));
  const ws = new WebSocket(
    `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(key)}`,
  );

  const prompt = `Bạn là giáo viên phát âm tiếng Anh (en-US) cho người Việt. Nghe audio người học vừa đọc và so với câu mẫu: "${target}".
Quy tắc: (1) heardText = phiên âm trung thực bằng chữ Latin tiếng Anh những gì người học THỰC SỰ nói, không sửa hộ cho khớp câu mẫu; (2) không nhận xét sáo rỗng, phải nêu đích danh từ/âm cụ thể (ví dụ /θ/, âm cuối -s/-ed, trọng âm, nối âm); (3) score 0-100 theo độ chính xác + độ trôi chảy; nói thiếu từ thì dưới 70.
Chỉ trả về MỘT đối tượng JSON thuần (không markdown) gồm: heardText, score (số nguyên), highlights, mistakes, feedbackVi (2-3 câu tiếng Việt), tipVi (1 mẹo khẩu hình/trọng âm cho từ khó nhất).`;

  return new Promise((resolve, reject) => {
    let text = '';
    let done = false;
    const finish = (fn: () => void) => { if (!done) { done = true; clearTimeout(timer); try { ws.close(); } catch { /* noop */ } fn(); } };
    const timer = setTimeout(() => finish(() => reject(new Error('Gemini Live phản hồi quá lâu, thử lại nhé.'))), 30000);

    ws.onopen = () => {
      ws.send(JSON.stringify({
        setup: { model: `models/${model}`, generationConfig: { responseModalities: ['AUDIO'] }, outputAudioTranscription: {} },
      }));
    };
    ws.onerror = () => finish(() => reject(new Error('Không kết nối được Gemini Live (kiểm tra API key / tên model / mạng).')));
    ws.onclose = (ev) => { if (!done) finish(() => reject(new Error(`Gemini Live đóng kết nối (${ev.code}) ${ev.reason || ''}`.trim()))); };
    ws.onmessage = async (ev) => {
      const raw = typeof ev.data === 'string' ? ev.data : await (ev.data as Blob).text();
      const msg = JSON.parse(raw);
      if (msg.setupComplete) {
        ws.send(JSON.stringify({
          clientContent: {
            turns: [{ role: 'user', parts: [{ text: prompt }, { inlineData: { mimeType: 'audio/pcm;rate=16000', data: pcmBase64 } }] }],
            turnComplete: true,
          },
        }));
        return;
      }
      const parts = msg.serverContent?.modelTurn?.parts;
      if (parts) for (const p of parts) if (p.text) text += p.text;
      if (msg.serverContent?.outputTranscription?.text) text += msg.serverContent.outputTranscription.text;
      if (msg.serverContent?.turnComplete) {
        finish(() => {
          try {
            const m = text.match(/\{[\s\S]*\}/);
            const j = JSON.parse(m ? m[0] : text);
            resolve({
              heardText: String(j.heardText ?? ''),
              score: Math.max(0, Math.min(100, Math.round(Number(j.score) || 0))),
              highlights: String(j.highlights ?? ''),
              mistakes: String(j.mistakes ?? ''),
              feedbackVi: String(j.feedbackVi ?? ''),
              tipVi: String(j.tipVi ?? ''),
            });
          } catch {
            reject(new Error('Không đọc được kết quả chấm điểm, thử lại nhé.'));
          }
        });
      }
      if (msg.error) finish(() => reject(new Error(msg.error.message || 'Lỗi Gemini Live')));
    };
  });
}
