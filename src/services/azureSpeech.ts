import type { SpeakingScore } from './geminiLive';

const AZURE_KEY_STORE = 'vibekids_azure_speech_key';
const AZURE_REGION_STORE = 'vibekids_azure_speech_region';
export const DEFAULT_AZURE_REGION = 'southeastasia';

export const getAzureKey = (): string => localStorage.getItem(AZURE_KEY_STORE) || '';
export const setAzureKey = (k: string) => {
  const v = k.trim();
  if (!v) localStorage.removeItem(AZURE_KEY_STORE);
  else localStorage.setItem(AZURE_KEY_STORE, v);
};

export const getAzureRegion = (): string => localStorage.getItem(AZURE_REGION_STORE) || DEFAULT_AZURE_REGION;
export const setAzureRegion = (r: string) => {
  const v = r.trim();
  if (!v) localStorage.removeItem(AZURE_REGION_STORE);
  else localStorage.setItem(AZURE_REGION_STORE, v);
};

interface AzurePhoneme {
  Phoneme?: string;
  PronunciationAssessment?: { AccuracyScore?: number };
}

interface AzureWord {
  Word?: string;
  PronunciationAssessment?: {
    AccuracyScore?: number;
    ErrorType?: string;
  };
  Phonemes?: AzurePhoneme[];
}

function base64WavToPcmBuffer(wavBase64: string): ArrayBuffer {
  const bin = atob(wavBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  // Bắt buộc bỏ 44-byte WAV header khi đẩy vào PushAudioInputStream PCM 16kHz 16-bit mono
  return bytes.length > 44 ? bytes.slice(44).buffer : bytes.buffer;
}

/** Chấm phát âm trực tiếp qua Azure Speech Pronunciation Assessment (WebSocket SDK, 0.5-1s). */
export async function scoreSpeakingAzure(wavBase64: string, target: string, kid = false): Promise<SpeakingScore> {
  const key = getAzureKey();
  const region = getAzureRegion();
  if (!key) throw new Error('Chưa có Azure Speech Key (bấm ⚙️ để nhập).');

  const SpeechSDK = await import('microsoft-cognitiveservices-speech-sdk');
  const speechConfig = SpeechSDK.SpeechConfig.fromSubscription(key, region);
  speechConfig.speechRecognitionLanguage = 'en-US';
  speechConfig.outputFormat = SpeechSDK.OutputFormat.Detailed;

  const pronConfig = new SpeechSDK.PronunciationAssessmentConfig(
    target,
    SpeechSDK.PronunciationAssessmentGradingSystem.HundredMark,
    SpeechSDK.PronunciationAssessmentGranularity.Phoneme,
    true,
  );
  pronConfig.phonemeAlphabet = 'IPA';

  const format = SpeechSDK.AudioStreamFormat.getWaveFormatPCM(16000, 16, 1);
  const pushStream = SpeechSDK.AudioInputStream.createPushStream(format);
  const audioConfig = SpeechSDK.AudioConfig.fromStreamInput(pushStream);
  const recognizer = new SpeechSDK.SpeechRecognizer(speechConfig, audioConfig);
  pronConfig.applyTo(recognizer);

  const pcmBuffer = base64WavToPcmBuffer(wavBase64);

  return new Promise<SpeakingScore>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      try { recognizer.close(); } catch { /* noop */ }
      try { pushStream.close(); } catch { /* noop */ }
    };
    const finishResolve = (val: SpeakingScore) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(val);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      finishReject(new Error('Azure Speech phản hồi quá lâu (15 giây), thử lại nhé.'));
    }, 15000);

    recognizer.recognizeOnceAsync(
      (result) => {
        if (result.reason === SpeechSDK.ResultReason.NoMatch) {
          finishResolve({
            heardText: '(không nghe rõ)',
            score: 0,
            highlights: 'Chưa có',
            mistakes: 'Không nghe thấy lời nói rõ ràng trong đoạn ghi âm.',
            feedbackVi: 'Máy chưa nghe rõ bạn đọc từ nào. Hãy nói to, rõ và sát micro hơn nhé.',
            tipVi: `Nghe mẫu rồi đọc chậm lại "${target}".`,
            provider: 'azure',
          });
          return;
        }

        if (result.reason === SpeechSDK.ResultReason.Canceled) {
          const details = SpeechSDK.CancellationDetails.fromResult(result);
          const msg = details.errorDetails || `Azure Speech bị hủy (${details.reason})`;
          finishReject(new Error(`Lỗi Azure Speech: ${msg} (kiểm tra lại Key & Region "${region}").`));
          return;
        }

        if (result.reason !== SpeechSDK.ResultReason.RecognizedSpeech) {
          finishReject(new Error(`Azure Speech không nhận diện được (${SpeechSDK.ResultReason[result.reason]}).`));
          return;
        }

        const pa = SpeechSDK.PronunciationAssessmentResult.fromResult(result);
        const pronScore = Math.max(0, Math.min(100, Math.round(pa.pronunciationScore || 0)));
        const acc = Math.round(pa.accuracyScore || 0);
        const flu = Math.round(pa.fluencyScore || 0);
        const comp = Math.round(pa.completenessScore || 0);

        let words: AzureWord[] = [];
        let recognizedText = result.text || '';
        try {
          const rawJson = result.properties.getProperty(SpeechSDK.PropertyId.SpeechServiceResponse_JsonResult);
          const parsed = JSON.parse(rawJson || '{}');
          const best = parsed?.NBest?.[0];
          if (best?.Display) recognizedText = best.Display;
          if (Array.isArray(best?.Words)) words = best.Words;
        } catch {
          /* fallback to result.text */
        }

        const goodWords: string[] = [];
        const badWords: string[] = [];
        let weakestWord = '';
        let weakestScore = 101;
        let weakestPhoneme = '';

        for (const w of words) {
          const wordText = w.Word || '';
          const wAcc = Math.round(w.PronunciationAssessment?.AccuracyScore ?? 0);
          const errType = w.PronunciationAssessment?.ErrorType || 'None';

          if (errType === 'Omission') {
            badWords.push(`"${wordText}" (bị đọc thiếu)`);
          } else if (errType === 'Insertion') {
            badWords.push(`"${wordText}" (đọc dư từ)`);
          } else if (errType === 'Mispronunciation' || wAcc < 75) {
            const weakPh = (w.Phonemes || [])
              .filter((p) => (p.PronunciationAssessment?.AccuracyScore ?? 100) < 70 && p.Phoneme)
              .map((p) => `/${p.Phoneme}/`);
            const detail = weakPh.length > 0 ? ` — yếu âm ${weakPh.slice(0, 2).join(', ')}` : ` (${wAcc}đ)`;
            badWords.push(`"${wordText}"${detail}`);
            if (wAcc < weakestScore) {
              weakestScore = wAcc;
              weakestWord = wordText;
              weakestPhoneme = weakPh[0] || '';
            }
          } else if (wAcc >= 80 && wordText) {
            goodWords.push(`"${wordText}" (${wAcc}đ)`);
          }
        }

        const highlights = goodWords.length > 0
          ? `${goodWords.slice(0, 4).join(', ')} — Chính xác ${acc}%, Trôi chảy ${flu}%, Đầy đủ ${comp}%.`
          : `Chính xác ${acc}%, Trôi chảy ${flu}%, Đầy đủ ${comp}%.`;

        const mistakes = badWords.length > 0
          ? badWords.slice(0, 4).join('; ')
          : pronScore >= 90
            ? 'Không có lỗi phát âm đáng kể.'
            : 'Một vài âm còn hơi nhẹ, cần bật rõ hơn.';

        let feedbackVi = '';
        if (kid) {
          if (pronScore >= 90) {
            feedbackVi = `Tuyệt vời! Bé đọc "${target}" rất chuẩn và tự nhiên (${pronScore} điểm).`;
          } else if (pronScore >= 75) {
            feedbackVi = `Bé đọc tốt rồi (${pronScore} điểm)!${weakestWord ? ` Chỉ cần chú ý phát âm rõ hơn từ "${weakestWord}".` : ''}`;
          } else {
            feedbackVi = `Bé cố lên nhé (${pronScore} điểm)!${weakestWord ? ` Từ "${weakestWord}" chưa chuẩn lắm, bé nghe lại mẫu rồi đọc chậm theo nhé.` : ' Bé nghe lại mẫu và đọc to, rõ hơn nhé.'}`;
          }
        } else {
          if (pronScore >= 88) {
            feedbackVi = `Phát âm chuẩn xác (${pronScore}/100): độ chính xác ${acc}%, trôi chảy ${flu}%, đầy đủ ${comp}%.`;
          } else if (pronScore >= 70) {
            feedbackVi = `Đọc khá rõ (${pronScore}/100, chính xác ${acc}%).${badWords.length > 0 ? ` Cần chỉnh lại ${badWords.slice(0, 2).join(', ')}.` : ''}`;
          } else {
            feedbackVi = `Cần luyện thêm (${pronScore}/100, chính xác ${acc}%).${badWords.length > 0 ? ` Các chỗ sai chính: ${badWords.slice(0, 2).join(', ')}.` : ' Chú ý đọc đúng từ và đủ âm cuối.'}`;
          }
        }

        const tipVi = weakestWord
          ? `Luyện chậm từ "${weakestWord}"${weakestPhoneme ? ` (bật rõ âm ${weakestPhoneme})` : ''} rồi ghép lại cả câu.`
          : `Giữ nhịp đều và bật rõ âm cuối khi đọc "${target}".`;

        finishResolve({
          heardText: recognizedText.trim() || '(không nghe rõ)',
          score: pronScore,
          highlights,
          mistakes,
          feedbackVi,
          tipVi,
          provider: 'azure',
        });
      },
      (err) => {
        finishReject(new Error(`Lỗi kết nối Azure Speech: ${err}`));
      },
    );

    pushStream.write(pcmBuffer);
    pushStream.close();
  });
}
