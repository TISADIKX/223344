import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Menu, MoreHorizontal, Mic, Square } from 'lucide-react';
import { GenerationSettings, Message } from '../types';

type LiveVoicePhase = 'idle' | 'listening' | 'thinking' | 'speaking' | 'muted' | 'error';

interface LiveVoiceTurn {
  role: 'user' | 'assistant';
  text: string;
}

interface LiveVoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  genSettings: GenerationSettings;
  historyMessages: Message[];
  onAppendVoiceTurn?: (userText: string, assistantText: string, tokensUsed?: number) => void;
}

export const LiveVoiceModal: React.FC<LiveVoiceModalProps> = ({
  isOpen,
  onClose,
  genSettings,
  historyMessages,
  onAppendVoiceTurn,
}) => {
  const [phase, setPhase] = useState<LiveVoicePhase>('idle');
  const [interimText, setInterimText] = useState('');
  const [turns, setTurns] = useState<LiveVoiceTurn[]>([]);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [activeWordIdx, setActiveWordIdx] = useState<number>(-1);

  const isOpenRef = useRef(isOpen);
  const phaseRef = useRef<LiveVoicePhase>(phase);
  const settingsRef = useRef(genSettings);
  const turnsRef = useRef<LiveVoiceTurn[]>([]);
  const historyRef = useRef<Message[]>(historyMessages);

  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const speechRecRef = useRef<any>(null);
  const transcriptRef = useRef<string>('');
  const audioContextRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activePlaybackRef = useRef<HTMLAudioElement | null>(null);
  const requestAbortRef = useRef<AbortController | null>(null);
  const hasDetectedSpeechRef = useRef(false);
  const submittingRef = useRef(false);
  const wordIntervalRef = useRef<any>(null);

  useEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    settingsRef.current = genSettings;
  }, [genSettings]);

  useEffect(() => {
    turnsRef.current = turns;
  }, [turns]);

  useEffect(() => {
    historyRef.current = historyMessages;
  }, [historyMessages]);

  const stopPlayback = () => {
    if (wordIntervalRef.current) {
      clearInterval(wordIntervalRef.current);
      wordIntervalRef.current = null;
    }
    setActiveWordIdx(-1);
    if (activePlaybackRef.current) {
      activePlaybackRef.current.pause();
      activePlaybackRef.current.onended = null;
      activePlaybackRef.current.onerror = null;
      activePlaybackRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  };

  const stopCaptureOnly = () => {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (speechRecRef.current) {
      try {
        speechRecRef.current.onresult = null;
        speechRecRef.current.onend = null;
        speechRecRef.current.onerror = null;
        speechRecRef.current.stop();
      } catch {}
      speechRecRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.onstop = null;
        mediaRecorderRef.current.stop();
      } catch {}
    }
    mediaRecorderRef.current = null;
    if (audioContextRef.current) {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
  };

  const cleanupAll = () => {
    if (requestAbortRef.current) {
      requestAbortRef.current.abort();
      requestAbortRef.current = null;
    }
    stopCaptureOnly();
    stopPlayback();
    submittingRef.current = false;
  };

  const blobToBase64 = (blob: Blob): Promise<string> =>
    new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = typeof reader.result === 'string' ? reader.result : '';
        resolve(res.split(',')[1] || '');
      };
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    });

  const startWordHighlighting = (text: string) => {
    if (wordIntervalRef.current) clearInterval(wordIntervalRef.current);
    const words = text.split(/\s+/);
    if (words.length === 0) return;
    let idx = 0;
    setActiveWordIdx(0);
    const intervalTime = Math.max(140, Math.min(350, 3000 / words.length));
    wordIntervalRef.current = setInterval(() => {
      idx++;
      if (idx < words.length) {
        setActiveWordIdx(idx);
      } else {
        if (wordIntervalRef.current) {
          clearInterval(wordIntervalRef.current);
          wordIntervalRef.current = null;
        }
      }
    }, intervalTime);
  };

  const playAssistantReply = async (replyText: string, audioDataUrl?: string | null) => {
    if (!isOpenRef.current) return;
    stopPlayback();
    setPhase('speaking');
    startWordHighlighting(replyText);

    const currentSettings = settingsRef.current;
    const targetVolume = Math.max(0, Math.min(1, currentSettings.voiceVolume));

    const finishSpeaking = () => {
      if (wordIntervalRef.current) {
        clearInterval(wordIntervalRef.current);
        wordIntervalRef.current = null;
      }
      setActiveWordIdx(-1);
      if (!isOpenRef.current) return;
      void startListeningCycle();
    };

    if (audioDataUrl && audioDataUrl.startsWith('data:audio/')) {
      try {
        const audio = new Audio(audioDataUrl);
        audio.volume = targetVolume;
        activePlaybackRef.current = audio;
        audio.onended = () => {
          if (activePlaybackRef.current === audio) {
            activePlaybackRef.current = null;
          }
          finishSpeaking();
        };
        audio.onerror = () => {
          if (activePlaybackRef.current === audio) {
            activePlaybackRef.current = null;
          }
          speakWithBrowserFallback(replyText, finishSpeaking);
        };
        await audio.play();
        return;
      } catch {
        // Fallback
      }
    }

    speakWithBrowserFallback(replyText, finishSpeaking);
  };

  const speakWithBrowserFallback = (text: string, onDone: () => void) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window) || !text.trim()) {
      onDone();
      return;
    }
    const currentSettings = settingsRef.current;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    const voices = window.speechSynthesis.getVoices();
    const chosen = voices.find((v) => /andrew|adam|david|male/i.test(v.name) && /^en/i.test(v.lang)) || voices[0];
    if (chosen) utter.voice = chosen;
    utter.volume = Math.max(0, Math.min(1, currentSettings.voiceVolume));
    utter.rate = 1.0;
    utter.pitch = 0.82; // Deep male pitch
    utter.onend = onDone;
    utter.onerror = onDone;
    window.speechSynthesis.speak(utter);
  };

  const submitVoiceTurn = async (params: {
    transcriptHint?: string;
    audioBlob?: Blob | null;
    mimeType?: string;
  }) => {
    if (!isOpenRef.current || submittingRef.current) return;
    submittingRef.current = true;
    stopCaptureOnly();
    setPhase('thinking');
    setErrorText(null);

    try {
      let audioBase64 = '';
      if (params.audioBlob && params.audioBlob.size > 400) {
        audioBase64 = await blobToBase64(params.audioBlob);
      }
      const cleanHint = (params.transcriptHint || '').trim();
      if (!cleanHint && !audioBase64) {
        submittingRef.current = false;
        void startListeningCycle();
        return;
      }

      const conversationHistory = [
        ...historyRef.current
          .filter((m) => (m.content || m.voiceTranscript || '').trim().length > 0)
          .slice(-6)
          .map((m) => ({
            role: m.role,
            content: (m.content || m.voiceTranscript || '').trim(),
          })),
        ...turnsRef.current.slice(-6).map((t) => ({ role: t.role, content: t.text })),
      ].slice(-10);

      const ctrl = new AbortController();
      requestAbortRef.current = ctrl;

      const res = await fetch('/api/live-voice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: conversationHistory,
          ...(audioBase64 ? { audioData: audioBase64, mimeType: params.mimeType || 'audio/webm' } : {}),
          ...(cleanHint ? { transcriptHint: cleanHint } : {}),
          voiceActor: 'am_adam',
          rate: genSettings.voiceRate,
          pitch: 0.82,
        }),
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData?.error || 'Live voice service is busy.');
      }

      const data = await res.json();
      if (!isOpenRef.current) return;

      const userLine = (data?.transcript || cleanHint || 'Voice message').trim();
      const assistantLine = (data?.reply || '').trim();

      if (assistantLine) {
        setTurns((prev) => [
          ...prev.slice(-8),
          { role: 'user', text: userLine },
          { role: 'assistant', text: assistantLine },
        ]);
        setInterimText('');
        submittingRef.current = false;
        const turnTokens =
          typeof data?.tokensUsed === 'number' && data.tokensUsed > 0
            ? data.tokensUsed
            : Math.max(200, Math.ceil((userLine.length + assistantLine.length) / 4) + 120);
        onAppendVoiceTurn?.(userLine, assistantLine, turnTokens);
        await playAssistantReply(assistantLine, data?.audioDataUrl);
      } else {
        submittingRef.current = false;
        setPhase('idle');
      }
    } catch (err: any) {
      submittingRef.current = false;
      if (err?.name === 'AbortError' || !isOpenRef.current) return;
      setErrorText(err?.message || 'Unable to process speech. Try again.');
      setPhase('error');
    }
  };

  const commitCapturedSpeech = () => {
    if (submittingRef.current) return;
    const hint = transcriptRef.current.trim();
    const rec = mediaRecorderRef.current;

    if (rec && rec.state !== 'inactive') {
      const mime = rec.mimeType || 'audio/webm';
      rec.onstop = () => {
        const chunks = audioChunksRef.current;
        audioChunksRef.current = [];
        const blob = chunks.length > 0 ? new Blob(chunks, { type: mime }) : null;
        void submitVoiceTurn({ transcriptHint: hint, audioBlob: blob, mimeType: mime });
      };
      try {
        rec.stop();
        return;
      } catch {}
    }

    void submitVoiceTurn({ transcriptHint: hint });
  };

  const startListeningCycle = async () => {
    if (!isOpenRef.current || submittingRef.current) return;
    stopPlayback();
    stopCaptureOnly();

    setErrorText(null);
    setInterimText('');
    transcriptRef.current = '';
    audioChunksRef.current = [];
    hasDetectedSpeechRef.current = false;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setErrorText('Microphone unavailable.');
      setPhase('error');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (!isOpenRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      mediaStreamRef.current = stream;
      setPhase('listening');

      try {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          audioContextRef.current = ctx;
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 512;
          source.connect(analyser);
          const dataArray = new Uint8Array(analyser.fftSize);
          let silenceStart = 0;

          const monitor = () => {
            if (!isOpenRef.current || phaseRef.current !== 'listening') return;
            analyser.getByteTimeDomainData(dataArray);
            let sum = 0;
            for (let i = 0; i < dataArray.length; i++) {
              const v = (dataArray[i] - 128) / 128;
              sum += v * v;
            }
            const rms = Math.sqrt(sum / dataArray.length);

            const now = performance.now();
            if (rms > 0.03) {
              hasDetectedSpeechRef.current = true;
              silenceStart = 0;
            } else if (hasDetectedSpeechRef.current) {
              if (!silenceStart) {
                silenceStart = now;
              } else if (now - silenceStart > 2800 && !submittingRef.current) {
                commitCapturedSpeech();
                return;
              }
            }
            rafRef.current = requestAnimationFrame(monitor);
          };
          rafRef.current = requestAnimationFrame(monitor);
        }
      } catch {}

      try {
        const SpeechRecCtor = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
        if (typeof SpeechRecCtor === 'function') {
          const sr = new SpeechRecCtor();
          sr.continuous = true;
          sr.interimResults = true;
          sr.lang = navigator.language || 'en-US';
          let finalized = '';

          sr.onresult = (event: any) => {
            let interim = '';
            for (let i = event.resultIndex; i < event.results.length; i++) {
              const piece = event.results[i]?.[0]?.transcript || '';
              if (event.results[i].isFinal) {
                finalized = `${finalized} ${piece}`.trim();
              } else {
                interim = `${interim} ${piece}`.trim();
              }
            }
            const combined = `${finalized} ${interim}`.trim();
            if (combined) {
              transcriptRef.current = combined;
              setInterimText(combined);
              hasDetectedSpeechRef.current = true;

              if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
              silenceTimerRef.current = setTimeout(() => {
                if (isOpenRef.current && phaseRef.current === 'listening' && transcriptRef.current.trim()) {
                  commitCapturedSpeech();
                }
              }, 2800);
            }
          };
          sr.onerror = () => {};
          sr.start();
          speechRecRef.current = sr;
        }
      } catch {}

      if (typeof MediaRecorder !== 'undefined') {
        const mimes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
        const chosenMime = mimes.find((m) => MediaRecorder.isTypeSupported(m)) || '';
        const rec = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
        rec.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) audioChunksRef.current.push(ev.data);
        };
        rec.start(250);
        mediaRecorderRef.current = rec;
      }
    } catch {
      setErrorText('Microphone permission required.');
      setPhase('error');
    }
  };

  useEffect(() => {
    if (isOpen) {
      setTurns([]);
      setErrorText(null);
      setInterimText('');
      void startListeningCycle();
    } else {
      cleanupAll();
      setPhase('idle');
    }
    return () => {
      cleanupAll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const lastUserTurn = [...turns].reverse().find((t) => t.role === 'user');
  const lastAssistantTurn = [...turns].reverse().find((t) => t.role === 'assistant');

  // Dynamic topic detection from user or assistant speech
  const detectTopicKeyword = (text: string): string | null => {
    const t = text.toLowerCase();
    if (t.includes('bts') || t.includes('k-pop') || t.includes('bangtan') || t.includes('কে-পপ')) return 'BTS';
    if (t.includes('python') || t.includes('code') || t.includes('programming')) return 'Coding';
    if (t.includes('weather') || t.includes('temperature')) return 'Weather';
    if (t.includes('bangla') || t.includes('বাংলাদেশ')) return 'Bangladesh';
    if (t.length > 0 && t.length < 24) {
      // Return capitalized first 2-3 words if short
      const words = t.split(/\s+/).slice(0, 2).join(' ');
      return words.charAt(0).toUpperCase() + words.slice(1);
    }
    return null;
  };

  const currentTopic = detectTopicKeyword(lastUserTurn?.text || '') || detectTopicKeyword(lastAssistantTurn?.text || '') || (turns.length > 0 ? 'Live Chat' : null);

  const displaySpeechText = lastAssistantTurn?.text || 'Hello! I am BloopX AI. Speak freely, I am listening...';
  const wordsArray = displaySpeechText.split(/\s+/);

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          id="gemini-live-clean-page"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className="fixed inset-0 z-50 bg-black text-white flex flex-col justify-between select-none font-sans overflow-hidden"
        >
          {/* Top Bar: Menu and Options only (No Bengali Activity dropdown) */}
          <div className="w-full px-5 pt-[max(1.2rem,env(safe-area-inset-top))] pb-3 flex items-center justify-between text-gray-300">
            <button
              type="button"
              onClick={() => {
                cleanupAll();
                onClose();
              }}
              className="w-10 h-10 rounded-full hover:bg-white/10 flex items-center justify-center transition cursor-pointer"
              title="Menu"
              aria-label="Menu"
            >
              <Menu className="w-[22px] h-[22px]" strokeWidth={1.75} />
            </button>

            <div />

            <button
              type="button"
              className="w-10 h-10 rounded-full hover:bg-white/10 flex items-center justify-center transition cursor-pointer"
              title="More options"
              aria-label="More options"
            >
              <MoreHorizontal className="w-[22px] h-[22px]" strokeWidth={1.75} />
            </button>
          </div>

          {/* Center Subtitles and Dynamic Topic Pill */}
          <div className="flex-1 overflow-y-auto px-6 py-6 max-w-xl mx-auto w-full flex flex-col items-center justify-center space-y-6 text-center my-auto">
            {/* Dynamic topic pill based on what user is talking about */}
            {currentTopic && (
              <motion.div
                initial={{ opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                className="px-4 py-1.5 rounded-full bg-[#24262d] border border-white/10 text-[13.5px] font-medium text-gray-200 shadow-lg"
              >
                {currentTopic}
              </motion.div>
            )}

            {/* Word-by-word streaming subtitles */}
            <div className="min-h-[140px] flex flex-col items-center justify-center space-y-3">
              {errorText ? (
                <p className="text-[15px] text-rose-300">{errorText}</p>
              ) : interimText ? (
                <p className="text-[18px] text-white font-medium leading-relaxed">
                  “{interimText}”
                </p>
              ) : (
                <div className="text-[20px] sm:text-[22px] font-normal leading-relaxed text-center flex flex-wrap justify-center gap-x-2 gap-y-1.5 max-w-lg">
                  {wordsArray.map((word, idx) => {
                    const isHighlighted = idx <= activeWordIdx;
                    return (
                      <span
                        key={idx}
                        className={`transition-colors duration-150 ${
                          isHighlighted ? 'text-white font-semibold' : 'text-[#7e828a]'
                        }`}
                      >
                        {word}
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Bottom Floating Pill Bar with White Stop Button */}
          <div className="w-full px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 flex flex-col items-center relative">
            {/* Ambient blue glowing wave background aura */}
            <div className="absolute bottom-2 w-full max-w-md h-28 bg-gradient-to-t from-blue-600/40 via-sky-500/15 to-transparent blur-2xl pointer-events-none -z-10" />

            <div className="w-full max-w-md bg-[#18191e]/95 backdrop-blur-md border border-white/15 rounded-full px-4 py-2.5 flex items-center gap-3 shadow-2xl">
              {/* Clean input placeholder */}
              <div className="flex-1 text-left px-3">
                <span className="text-[15px] text-gray-400 font-normal">Gemini-...</span>
              </div>

              {/* Microphone icon */}
              <button
                type="button"
                className="w-10 h-10 rounded-full text-white flex items-center justify-center cursor-pointer shrink-0"
                title="Microphone active"
                aria-label="Microphone active"
              >
                <Mic className="w-[20px] h-[20px]" strokeWidth={1.75} />
              </button>

              {/* White Stop Button */}
              <button
                type="button"
                onClick={() => {
                  cleanupAll();
                  onClose();
                }}
                className="w-10 h-10 rounded-full bg-white hover:bg-gray-200 text-black flex items-center justify-center shadow-lg transition cursor-pointer shrink-0"
                title="Stop voice chat"
                aria-label="Stop voice chat"
              >
                <Square className="w-[16px] h-[16px] fill-current" strokeWidth={2} />
              </button>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
