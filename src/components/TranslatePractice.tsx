import React, { useRef, useState } from 'react';
import { Languages, Mic, Square, Volume2, Settings, X, Loader2, RotateCcw } from 'lucide-react';
import {
  Tone, AiProvider, TranslateResult, SpeakingScore, PcmRecorder,
  translateViToEn, scoreSpeakingLive, speakVi,
  getStoredKey, setGeminiKey, getGroqKey, setGroqKey,
  getAiProvider, setAiProvider, hasAiKey, getLiveModel, setLiveModel,
} from '../services/geminiLive';

interface Props { isOpen: boolean; onClose: () => void; }

const TONES: { id: Tone; label: string }[] = [
  { id: 'polite', label: 'Lịch sự' },
  { id: 'casual', label: 'Thân mật' },
  { id: 'formal', label: 'Trang trọng' },
];

function speak(text: string, rate: number) {
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-US';
  u.rate = rate;
  window.speechSynthesis.speak(u);
}

export const TranslatePractice: React.FC<Props> = ({ isOpen, onClose }) => {
  const [vi, setVi] = useState('');
  const [tone, setTone] = useState<Tone>('polite');
  const [result, setResult] = useState<TranslateResult | null>(null);
  const [score, setScore] = useState<SpeakingScore | null>(null);
  const [busy, setBusy] = useState<'translate' | 'score' | null>(null);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState('');
  const [showSettings, setShowSettings] = useState(!hasAiKey());
  const [groqKeyInput, setGroqKeyInput] = useState(getGroqKey());
  const [keyInput, setKeyInput] = useState(getStoredKey());
  const [modelInput, setModelInput] = useState(getLiveModel());
  const [providerInput, setProviderInput] = useState<AiProvider>(getAiProvider());
  const recRef = useRef<PcmRecorder | null>(null);
  const lastAudio = useRef<string | null>(null);

  if (!isOpen) return null;

  const doTranslate = async () => {
    if (!vi.trim()) return;
    setError(''); setScore(null); setBusy('translate');
    try {
      const r = await translateViToEn(vi.trim(), tone);
      setResult(r);
      speak(r.english, 1);
    } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };

  const grade = async (audio: string) => {
    if (!result) return;
    setError(''); setBusy('score');
    try {
      const sc = await scoreSpeakingLive(audio, result.english);
      setScore(sc);
      speakVi(`${sc.score} điểm. ${sc.feedbackVi} ${sc.tipVi}`);
    }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(null); }
  };

  const finishRec = async () => {
    if (!recRef.current) return;
    const r = recRef.current;
    recRef.current = null;
    setRecording(false);
    const res = await r.stop();
    if (!res.speechDetected) { setError(`Chưa nghe thấy giọng bạn, bấm micro và nói lại nhé. (mức mic: ${res.peakRms.toFixed(3)})`); return; }
    lastAudio.current = res.base64;
    await grade(res.base64);
  };

  const toggleRec = async () => {
    if (recording) { await finishRec(); return; }
    try {
      setScore(null); setError(''); window.speechSynthesis.cancel();
      recRef.current = new PcmRecorder({ autoStop: true, onAutoStop: () => { void finishRec(); } });
      await recRef.current.start();
      setRecording(true);
    } catch { setError('Không truy cập được micro. Hãy cho phép quyền micro.'); }
  };

  const saveSettings = () => {
    const hadGroq = Boolean(getGroqKey());
    setGroqKey(groqKeyInput);
    setGeminiKey(keyInput);
    setLiveModel(modelInput);
    // Nếu mới nhập Groq key lần đầu thì tự ưu tiên Groq luôn
    const nextProvider = !hadGroq && groqKeyInput.trim() ? 'groq' : providerInput;
    setProviderInput(nextProvider);
    setAiProvider(nextProvider);
    setShowSettings(false);
  };

  const color = score ? (score.score >= 85 ? 'text-emerald-600' : score.score >= 65 ? 'text-amber-600' : 'text-rose-600') : '';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60">
      <div className="bg-white rounded-3xl max-w-lg w-full max-h-[92vh] overflow-y-auto p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-black text-slate-900 flex items-center gap-2"><Languages className="w-5 h-5 text-indigo-600" /> Dịch & Luyện đọc tiếng Anh</h2>
          <div className="flex gap-1">
            <button onClick={() => setShowSettings(s => !s)} className="p-2 rounded-xl hover:bg-slate-100" aria-label="Cài đặt"><Settings className="w-5 h-5" /></button>
            <button onClick={onClose} className="p-2 rounded-xl hover:bg-slate-100" aria-label="Đóng"><X className="w-5 h-5" /></button>
          </div>
        </div>

        {showSettings && (
          <div className="space-y-2.5 p-3 rounded-2xl bg-slate-50 border border-slate-200">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-bold text-slate-700">Groq API Key (Miễn phí, ổn định giờ cao điểm)</label>
              <a href="https://console.groq.com/keys" target="_blank" rel="noreferrer" className="text-[11px] font-bold text-indigo-600 hover:underline">Lấy key miễn phí →</a>
            </div>
            <input type="password" value={groqKeyInput} onChange={e => setGroqKeyInput(e.target.value)} placeholder="gsk_... (dán Groq key, lưu trên máy này)" className="w-full px-3 py-2 rounded-xl border border-slate-200 text-sm" />

            <label className="block text-xs font-bold text-slate-700">Gemini API Key (tuỳ chọn / dự phòng)</label>
            <input type="password" value={keyInput} onChange={e => setKeyInput(e.target.value)} placeholder="Dán key Gemini (lưu trên máy này)" className="w-full px-3 py-2 rounded-xl border border-slate-200 text-sm" />

            <label className="block text-xs font-bold text-slate-700">Model Gemini Audio (để trống = gemini-3.5-flash-lite)</label>
            <input value={modelInput} onChange={e => setModelInput(e.target.value)} placeholder="gemini-3.5-flash-lite" className="w-full px-3 py-2 rounded-xl border border-slate-200 text-sm font-mono" />

            <div className="space-y-1">
              <span className="block text-xs font-bold text-slate-700">Ưu tiên AI (tự đổi sang nguồn còn lại nếu lỗi)</span>
              <div className="flex gap-2">
                <button type="button" onClick={() => setProviderInput('groq')} className={`flex-1 px-3 py-1.5 rounded-xl text-xs font-bold ${providerInput === 'groq' ? 'bg-indigo-600 text-white' : 'bg-white border border-slate-200 text-slate-600'}`}>⚡ Groq trước (ổn định)</button>
                <button type="button" onClick={() => setProviderInput('gemini')} className={`flex-1 px-3 py-1.5 rounded-xl text-xs font-bold ${providerInput === 'gemini' ? 'bg-indigo-600 text-white' : 'bg-white border border-slate-200 text-slate-600'}`}>✨ Gemini trước</button>
              </div>
            </div>

            <button onClick={saveSettings} className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-bold">Lưu</button>
          </div>
        )}

        <textarea value={vi} onChange={e => setVi(e.target.value)} rows={2} placeholder="Nhập câu tiếng Việt, ví dụ: Hôm nay trời đẹp, mình đi uống cà phê nhé..." className="w-full px-4 py-3 rounded-2xl bg-slate-50 border border-slate-200 text-sm resize-none" />
        <div className="flex flex-wrap items-center gap-2">
          {TONES.map(t => (
            <button key={t.id} onClick={() => setTone(t.id)} className={`px-3 py-1.5 rounded-xl text-xs font-bold ${tone === t.id ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600'}`}>{t.label}</button>
          ))}
          <button onClick={doTranslate} disabled={busy !== null || !vi.trim()} className="ml-auto px-4 py-2 rounded-2xl bg-gradient-to-r from-indigo-600 to-purple-600 text-white text-sm font-bold disabled:opacity-50 flex items-center gap-1.5">
            {busy === 'translate' && <Loader2 className="w-4 h-4 animate-spin" />} Dịch & Tạo thẻ
          </button>
        </div>

        {result && (
          <div className="p-4 rounded-2xl bg-indigo-50 border border-indigo-100 space-y-2">
            <div className="flex items-start justify-between gap-2">
              <p className="text-xl font-black text-slate-900">{result.english}</p>
              {result.provider && (
                <span className="shrink-0 px-2 py-0.5 rounded-lg bg-white/80 text-[10px] font-bold text-slate-600 border border-indigo-100">
                  {result.provider === 'groq' ? '⚡ Groq' : '✨ Gemini'}
                </span>
              )}
            </div>
            <p className="text-sm text-indigo-700 font-mono">{result.phonetic}</p>
            <p className="text-xs text-slate-600">{result.noteVi}</p>
            <div className="flex gap-2 pt-1">
              <button onClick={() => speak(result.english, 1)} className="px-3 py-2 rounded-xl bg-white text-indigo-700 text-xs font-bold flex items-center gap-1"><Volume2 className="w-4 h-4" /> Nghe</button>
              <button onClick={() => speak(result.english, 0.7)} className="px-3 py-2 rounded-xl bg-white text-slate-700 text-xs font-bold flex items-center gap-1"><Volume2 className="w-4 h-4" /> Chậm</button>
            </div>
            <div className="flex flex-col items-center pt-2 gap-2">
              <button onClick={toggleRec} disabled={busy === 'score'} className={`w-20 h-20 rounded-full text-white flex items-center justify-center shadow-lg ${recording ? 'bg-rose-600 animate-pulse' : 'bg-gradient-to-br from-indigo-600 to-violet-600'} disabled:opacity-50`}>
                {busy === 'score' ? <Loader2 className="w-8 h-8 animate-spin" /> : recording ? <Square className="w-8 h-8" /> : <Mic className="w-8 h-8" />}
              </button>
              <p className="text-xs font-bold text-slate-600">{recording ? '🔴 Đang nghe... cứ nói, nói xong app tự chấm' : busy === 'score' ? 'AI đang chấm điểm...' : 'Bấm micro đọc câu trên'}</p>
            </div>
          </div>
        )}

        {score && (
          <div className="p-4 rounded-2xl border border-slate-200 space-y-2">
            <div className="flex items-center justify-between">
              <div className={`text-4xl font-black ${color}`}>{score.score}<span className="text-base text-slate-400">/100</span></div>
              {score.provider && (
                <span className="px-2 py-0.5 rounded-lg bg-slate-100 text-[10px] font-bold text-slate-600">
                  {score.provider === 'groq' ? '⚡ Groq' : '✨ Gemini'}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500">Nghe được: <span className="font-mono text-slate-800">{score.heardText}</span></p>
            <p className="text-sm"><b className="text-emerald-700">Tốt:</b> {score.highlights}</p>
            <p className="text-sm"><b className="text-rose-700">Lỗi:</b> {score.mistakes}</p>
            <p className="text-sm text-slate-800">{score.feedbackVi}</p>
            <p className="text-sm text-indigo-700">💡 {score.tipVi}</p>
            <button onClick={() => speakVi(`${score.score} điểm. ${score.feedbackVi} ${score.tipVi}`)} className="px-3 py-2 rounded-xl bg-indigo-50 text-indigo-700 text-xs font-bold flex items-center gap-1"><Volume2 className="w-4 h-4" /> Nghe nhận xét</button>
          </div>
        )}

        {error && (
          <div className="p-3 rounded-xl bg-rose-50 text-rose-700 text-sm flex items-center justify-between gap-2">
            <span>{error}</span>
            {lastAudio.current && result && (
              <button onClick={() => grade(lastAudio.current!)} className="shrink-0 flex items-center gap-1 font-bold"><RotateCcw className="w-4 h-4" /> Thử lại</button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
