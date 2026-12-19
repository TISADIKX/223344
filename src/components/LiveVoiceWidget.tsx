import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { GenerationSettings, Message } from '../types';
import { selectBrowserSpeechVoice } from '../lib/voicePresets';

interface LiveVoiceWidgetProps {
  isActive: boolean;
  onToggle: () => void;
  genSettings: GenerationSettings;
  historyMessages: Message[];
  onAppendTurn?: (userText: string, assistantText: string, tokensUsed?: number) => void;
}

interface WordSpan {
  startFrac: number;
  endFrac: number;
}

function buildWordTimeline(words: string[]): WordSpan[] {
  if (words.length === 0) return [];
  const weights = words.map((w) => {
    const cleanLen = w.replace(/[^\p{L}\p{N}]/gu, '').length;
    let weight = 2.0 + cleanLen * 0.85;
    if (/[,;:]$/.test(w)) weight += 2.2;
    else if (/[.!?।]$/.test(w)) weight += 4.0;
    return weight;
  });
  const total = weights.reduce((acc, w) => acc + w, 0) || 1;
  let acc = 0;
  return weights.map((w) => {
    const startFrac = acc / total;
    acc += w;
    const endFrac = acc / total;
    return { startFrac, endFrac };
  });
}

function findWordIndexAtFraction(timeline: WordSpan[], fraction: number): number {
  if (timeline.length === 0) return -1;
  if (fraction <= 0) return 0;
  if (fraction >= 1) return timeline.length - 1;
  for (let i = 0; i < timeline.length; i++) {
    if (fraction < timeline[i].endFrac) return i;
  }
  return timeline.length - 1;
}

function downsampleTo16kPcmBase64(input: Float32Array, sourceRate: number): string {
  let samples = input;
  if (sourceRate !== 16000 && sourceRate > 0) {
    const ratio = sourceRate / 16000;
    const newLen = Math.max(1, Math.floor(input.length / ratio));
    const resampled = new Float32Array(newLen);
    for (let i = 0; i < newLen; i++) {
      const srcIdx = i * ratio;
      const idx0 = Math.floor(srcIdx);
      const idx1 = Math.min(input.length - 1, idx0 + 1);
      const frac = srcIdx - idx0;
      resampled[i] = input[idx0] * (1 - frac) + input[idx1] * frac;
    }
    samples = resampled;
  }
  const pcm16 = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(pcm16.buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToFloat32Pcm(base64: string): Float32Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const int16 = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 32768;
  }
  return float32;
}

export const LiveVoiceWidget: React.FC<LiveVoiceWidgetProps> = ({
  isActive,
  genSettings,
  historyMessages,
  onAppendTurn,
}) => {
  const [phase, setPhase] = useState<'listening' | 'replying' | 'speaking' | 'idle'>('idle');
  const [interimText, setInterimText] = useState('');
  const [assistantText, setAssistantText] = useState('');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [activeWordIdx, setActiveWordIdx] = useState<number>(-1);

  const isActiveRef = useRef(isActive);
  const phaseRef = useRef<'listening' | 'replying' | 'speaking' | 'idle'>('idle');
  const settingsRef = useRef(genSettings);
  const historyRef = useRef(historyMessages);

  // Real-time Gemini Live WebSocket refs
  const wsRef = useRef<WebSocket | null>(null);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputGainRef = useRef<GainNode | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const wsReadyRef = useRef(false);
  const wsInputTranscriptRef = useRef('');
  const wsPendingUserTranscriptRef = useRef('');
  const wsOutputTranscriptRef = useRef('');
  const wsWordRevealRafRef = useRef<number | null>(null);
  const wsTurnCompleteRef = useRef(false);
  const wsLastWordRevealTimeRef = useRef(0);
  const usingFallbackHttpRef = useRef(false);
  const onAppendTurnRef = useRef(onAppendTurn);

  // Shared / HTTP fallback refs
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const speechRecRef = useRef<any>(null);
  const srSupportedRef = useRef(false);
  const transcriptRef = useRef<string>('');
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activePlaybackRef = useRef<HTMLAudioElement | null>(null);
  const requestAbortRef = useRef<AbortController | null>(null);
  const hasDetectedSpeechRef = useRef(false);
  const lastVocalRmsTimeRef = useRef(0);
  const submittingRef = useRef(false);
  const wordTimerRafRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const monitorRafRef = useRef<number | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const srMinResultIndexRef = useRef<number>(0);
  const srLatestLengthRef = useRef<number>(0);
  const srCarriedPrefixRef = useRef<string>('');
  const listeningStartedAtRef = useRef<number>(0);
  const starterGraceUsedRef = useRef<boolean>(false);
  const hfRouterAvailableRef = useRef<boolean>(false);
  const playbackCtxRef = useRef<AudioContext | null>(null);
  const voicesRef = useRef<SpeechSynthesisVoice[]>([]);
  const subtitleScrollRef = useRef<HTMLDivElement | null>(null);

  const setPhaseSync = (next: 'listening' | 'replying' | 'speaking' | 'idle') => {
    phaseRef.current = next;
    setPhase(next);
  };

  useEffect(() => {
    isActiveRef.current = isActive;
  }, [isActive]);

  useEffect(() => {
    settingsRef.current = genSettings;
    if (outputGainRef.current) {
      outputGainRef.current.gain.value = Math.max(0, Math.min(1.2, genSettings.voiceVolume));
    }
  }, [genSettings]);

  useEffect(() => {
    historyRef.current = historyMessages;
  }, [historyMessages]);

  useEffect(() => {
    onAppendTurnRef.current = onAppendTurn;
  }, [onAppendTurn]);

  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const syncVoices = () => {
      const list = window.speechSynthesis.getVoices();
      if (list && list.length > 0) {
        voicesRef.current = list;
      }
    };
    syncVoices();
    window.speechSynthesis.addEventListener?.('voiceschanged', syncVoices);
    return () => {
      window.speechSynthesis.removeEventListener?.('voiceschanged', syncVoices);
    };
  }, []);

  const clearScheduledWsAudio = () => {
    if (wsWordRevealRafRef.current !== null) {
      cancelAnimationFrame(wsWordRevealRafRef.current);
      wsWordRevealRafRef.current = null;
    }
    for (const src of activeSourcesRef.current) {
      try {
        src.onended = null;
        src.stop();
      } catch {}
    }
    activeSourcesRef.current.clear();
    nextStartTimeRef.current = 0;
  };

  const stopPlayback = () => {
    clearScheduledWsAudio();
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (wordTimerRafRef.current !== null) {
      cancelAnimationFrame(wordTimerRafRef.current);
      wordTimerRafRef.current = null;
    }
    setActiveWordIdx(-1);
    if (activePlaybackRef.current) {
      activePlaybackRef.current.pause();
      activePlaybackRef.current.onplay = null;
      activePlaybackRef.current.onended = null;
      activePlaybackRef.current.onerror = null;
      activePlaybackRef.current = null;
    }
    if (playbackCtxRef.current) {
      playbackCtxRef.current.close().catch(() => {});
      playbackCtxRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  };

  const pauseTurnCapture = () => {
    if (monitorRafRef.current !== null) {
      cancelAnimationFrame(monitorRafRef.current);
      monitorRafRef.current = null;
    }
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.onstop = null;
        mediaRecorderRef.current.stop();
      } catch {}
    }
    mediaRecorderRef.current = null;
    srMinResultIndexRef.current = srLatestLengthRef.current;
    srCarriedPrefixRef.current = '';
  };

  const stopCaptureOnly = () => {
    pauseTurnCapture();
    if (scriptProcessorRef.current) {
      try {
        scriptProcessorRef.current.onaudioprocess = null;
        scriptProcessorRef.current.disconnect();
      } catch {}
      scriptProcessorRef.current = null;
    }
    if (inputAudioCtxRef.current) {
      inputAudioCtxRef.current.close().catch(() => {});
      inputAudioCtxRef.current = null;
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
    srMinResultIndexRef.current = 0;
    srLatestLengthRef.current = 0;
    srCarriedPrefixRef.current = '';
    analyserRef.current = null;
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
    if (wsRef.current) {
      try {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onerror = null;
        wsRef.current.onclose = null;
        wsRef.current.close();
      } catch {}
      wsRef.current = null;
    }
    wsReadyRef.current = false;
    usingFallbackHttpRef.current = false;
    stopCaptureOnly();
    stopPlayback();
    if (outputAudioCtxRef.current) {
      outputAudioCtxRef.current.close().catch(() => {});
      outputAudioCtxRef.current = null;
      outputGainRef.current = null;
    }
    submittingRef.current = false;
  };

  // ============================================================================
  // Primary Mode: Real-Time Gemini Live WebSocket (/live -> gemini-4-live + Charon)
  // ============================================================================
  const syncWsSubtitlesLoop = () => {
    if (!isActiveRef.current || usingFallbackHttpRef.current) {
      wsWordRevealRafRef.current = null;
      return;
    }

    const totalWords = wsOutputTranscriptRef.current.trim().split(/\s+/).filter(Boolean).length;
    const outCtx = outputAudioCtxRef.current;

    if (totalWords > 0 && outCtx) {
      const nowMs = performance.now();
      const remainingAudioSec = Math.max(0, nextStartTimeRef.current - outCtx.currentTime);

      setActiveWordIdx((prev) => {
        if (prev < 0) {
          wsLastWordRevealTimeRef.current = nowMs;
          return 0;
        }
        const targetLastIdx = totalWords - 1;
        if (prev >= targetLastIdx) return prev;

        const remainingWords = targetLastIdx - prev;
        // Pace newly streamed words naturally across remaining buffered audio time
        const stepIntervalMs =
          remainingAudioSec > 0.05
            ? Math.max(70, Math.min(240, (remainingAudioSec * 1000) / remainingWords))
            : 75;

        if (nowMs - wsLastWordRevealTimeRef.current >= stepIntervalMs) {
          wsLastWordRevealTimeRef.current = nowMs;
          return prev + 1;
        }
        return prev;
      });
    }

    const audioDone = !outCtx || outCtx.currentTime >= nextStartTimeRef.current - 0.03;
    if (wsTurnCompleteRef.current && audioDone) {
      const finalUser = (wsPendingUserTranscriptRef.current || wsInputTranscriptRef.current).trim();
      const finalAi = wsOutputTranscriptRef.current.trim();
      if (finalAi) {
        setActiveWordIdx(totalWords - 1);
        const wsTokens = Math.max(
          220,
          Math.ceil((finalUser.length + finalAi.length) / 4) + 160
        );
        onAppendTurnRef.current?.(finalUser, finalAi, wsTokens);
      }
      wsPendingUserTranscriptRef.current = '';
      wsOutputTranscriptRef.current = '';
      wsTurnCompleteRef.current = false;
      setPhaseSync('listening');
      wsWordRevealRafRef.current = null;
      return;
    }

    wsWordRevealRafRef.current = requestAnimationFrame(syncWsSubtitlesLoop);
  };

  const ensureWsRevealRunning = () => {
    if (wsWordRevealRafRef.current === null) {
      wsWordRevealRafRef.current = requestAnimationFrame(syncWsSubtitlesLoop);
    }
  };

  const playWsAudioChunk = (base64Pcm: string) => {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;

      if (!outputAudioCtxRef.current) {
        const outCtx = new AudioCtx({ sampleRate: 24000 });
        const gain = outCtx.createGain();
        gain.gain.value = Math.max(0, Math.min(1.2, settingsRef.current.voiceVolume));
        // Subtle low-shelf warmth (+2.5dB @ 160Hz) preserving exact natural Charon tone & speed
        const warmEq = outCtx.createBiquadFilter();
        warmEq.type = 'lowshelf';
        warmEq.frequency.value = 160;
        warmEq.gain.value = 2.5;
        warmEq.connect(gain);
        gain.connect(outCtx.destination);

        outputAudioCtxRef.current = outCtx;
        outputGainRef.current = gain;
        (outCtx as any)._warmInputNode = warmEq;
      }

      const outCtx = outputAudioCtxRef.current;
      if (outCtx.state === 'suspended') {
        void outCtx.resume().catch(() => {});
      }

      const pcmFloat = base64ToFloat32Pcm(base64Pcm);
      if (pcmFloat.length === 0) return;

      const audioBuffer = outCtx.createBuffer(1, pcmFloat.length, 24000);
      audioBuffer.copyToChannel(pcmFloat as Float32Array<ArrayBuffer>, 0);

      const source = outCtx.createBufferSource();
      source.buffer = audioBuffer;
      const targetNode = (outCtx as any)._warmInputNode || outputGainRef.current || outCtx.destination;
      source.connect(targetNode);

      const now = outCtx.currentTime;
      const startTime = Math.max(now + 0.015, nextStartTimeRef.current);
      source.start(startTime);
      nextStartTimeRef.current = startTime + audioBuffer.duration;

      activeSourcesRef.current.add(source);
      source.onended = () => {
        activeSourcesRef.current.delete(source);
      };

      if (phaseRef.current !== 'speaking') {
        setPhaseSync('speaking');
      }
      ensureWsRevealRunning();
    } catch {}
  };

  const startRealtimeGeminiLive = async (): Promise<boolean> => {
    if (!isActiveRef.current) return false;
    setErrorText(null);
    setInterimText('');
    setAssistantText('');
    setActiveWordIdx(-1);
    wsInputTranscriptRef.current = '';
    wsOutputTranscriptRef.current = '';
    wsTurnCompleteRef.current = false;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setErrorText('Microphone unavailable.');
      return false;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      setErrorText('Microphone permission required.');
      return false;
    }

    if (!isActiveRef.current) {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }

    mediaStreamRef.current = stream;

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/live`;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      const connectTimeout = setTimeout(() => {
        if (!wsReadyRef.current) {
          try {
            ws.close();
          } catch {}
          settle(false);
        }
      }, 3500);

      ws.onmessage = (event) => {
        if (!isActiveRef.current) return;
        let msg: any = null;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg?.type === 'ready') {
          clearTimeout(connectTimeout);
          wsReadyRef.current = true;
          setPhaseSync('listening');

          // Forward concise recent history context without delaying connection
          const recentCtx = historyRef.current
            .filter((m) => (m.content || m.voiceTranscript || '').trim().length > 0)
            .slice(-4)
            .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${(m.content || m.voiceTranscript || '').trim()}`)
            .join('\n');
          if (recentCtx && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'context', historyText: recentCtx }));
          }

          // Start 16kHz PCM microphone streaming to Gemini Live
          try {
            const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
            const inCtx = new AudioCtx({ sampleRate: 16000 });
            if (inCtx.state === 'suspended') {
              void inCtx.resume().catch(() => {});
            }
            inputAudioCtxRef.current = inCtx;

            const src = inCtx.createMediaStreamSource(stream);
            const proc = inCtx.createScriptProcessor(2048, 1, 1);
            scriptProcessorRef.current = proc;

            proc.onaudioprocess = (e) => {
              if (!isActiveRef.current || ws.readyState !== WebSocket.OPEN || !wsReadyRef.current) return;
              const channel = e.inputBuffer.getChannelData(0);
              const b64 = downsampleTo16kPcmBase64(channel, inCtx.sampleRate);
              ws.send(JSON.stringify({ type: 'audio', data: b64 }));
            };

            src.connect(proc);
            // Connect processor through a silent GainNode (0 gain) so Chrome pumps onaudioprocess with zero mic feedback
            const silentSink = inCtx.createGain();
            silentSink.gain.value = 0;
            proc.connect(silentSink);
            silentSink.connect(inCtx.destination);
          } catch {}

          settle(true);
          return;
        }

        if (msg?.type === 'input_transcript' && typeof msg.text === 'string') {
          // User started a fresh utterance: reset previous AI turn transcript cleanly
          if (phaseRef.current !== 'listening' || wsTurnCompleteRef.current || wsOutputTranscriptRef.current) {
            wsOutputTranscriptRef.current = '';
            wsTurnCompleteRef.current = false;
            setAssistantText('');
            setActiveWordIdx(-1);
            setPhaseSync('listening');
          }
          wsInputTranscriptRef.current = `${wsInputTranscriptRef.current}${msg.text}`;
          setInterimText(wsInputTranscriptRef.current.trim());
          return;
        }

        if (msg?.type === 'output_transcript' && typeof msg.text === 'string') {
          wsOutputTranscriptRef.current = `${wsOutputTranscriptRef.current}${msg.text}`;
          setAssistantText(wsOutputTranscriptRef.current.trim());
          setPhaseSync('speaking');
          ensureWsRevealRunning();
          return;
        }

        if (msg?.type === 'audio' && typeof msg.data === 'string') {
          wsTurnCompleteRef.current = false;
          playWsAudioChunk(msg.data);
          return;
        }

        if (msg?.type === 'interrupted') {
          clearScheduledWsAudio();
          wsOutputTranscriptRef.current = '';
          wsTurnCompleteRef.current = false;
          setAssistantText('');
          setActiveWordIdx(-1);
          setPhaseSync('listening');
          return;
        }

        if (msg?.type === 'turn_complete') {
          wsTurnCompleteRef.current = true;
          // Preserve this turn's user transcript for saving/token deduction before clearing buffer for next question
          if (wsInputTranscriptRef.current.trim()) {
            wsPendingUserTranscriptRef.current = wsInputTranscriptRef.current.trim();
          }
          wsInputTranscriptRef.current = '';
          ensureWsRevealRunning();
          return;
        }

        if (msg?.type === 'error') {
          clearTimeout(connectTimeout);
          if (!wsReadyRef.current) {
            settle(false);
          }
        }
      };

      ws.onerror = () => {
        clearTimeout(connectTimeout);
        if (!wsReadyRef.current) settle(false);
      };

      ws.onclose = () => {
        clearTimeout(connectTimeout);
        if (!wsReadyRef.current) settle(false);
      };
    });
  };

  // ============================================================================
  // Fallback HTTP Pipeline (used only if WebSocket /live is unavailable)
  // ============================================================================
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

  const startWeightedTimerSync = (words: string[], estimatedMs: number) => {
    if (wordTimerRafRef.current !== null) {
      cancelAnimationFrame(wordTimerRafRef.current);
    }
    const timeline = buildWordTimeline(words);
    if (timeline.length === 0) return;
    const startTs = performance.now();
    setActiveWordIdx(0);

    const tick = () => {
      if (!isActiveRef.current || phaseRef.current !== 'speaking') {
        wordTimerRafRef.current = null;
        return;
      }
      const elapsed = performance.now() - startTs;
      const frac = Math.min(1, Math.max(0, elapsed / Math.max(300, estimatedMs)));
      setActiveWordIdx(findWordIndexAtFraction(timeline, frac));
      if (frac < 1) {
        wordTimerRafRef.current = requestAnimationFrame(tick);
      } else {
        wordTimerRafRef.current = null;
      }
    };
    wordTimerRafRef.current = requestAnimationFrame(tick);
  };

  const speakWithBrowserFallback = (text: string, onDone: () => void) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window) || !text.trim()) {
      onDone();
      return;
    }
    const currentSettings = settingsRef.current;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);

    const liveVoices = window.speechSynthesis.getVoices();
    const voices = liveVoices.length > 0 ? liveVoices : voicesRef.current;
    const isBengali = /[\u0980-\u09FF]/.test(text);

    const chosenVoice = selectBrowserSpeechVoice(voices, 'am_adam', isBengali);
    if (chosenVoice) {
      utter.voice = chosenVoice;
      utter.lang = chosenVoice.lang || (isBengali ? 'bn-BD' : 'en-US');
    } else {
      utter.lang = isBengali ? 'bn-BD' : 'en-US';
    }

    const rate = Math.max(0.9, Math.min(1.12, currentSettings.voiceRate || 1.0));
    utter.volume = Math.max(0, Math.min(1, currentSettings.voiceVolume));
    utter.rate = rate;
    utter.pitch = isBengali ? 0.78 : 0.65;

    const words = text.split(/\s+/).filter(Boolean);
    const approxMs = Math.max(900, (text.length / (15.5 * rate)) * 1000);
    let boundaryActive = false;

    utter.onstart = () => {
      if (!isActiveRef.current) return;
      setAssistantText(text);
      setPhaseSync('speaking');
      if (!boundaryActive) {
        startWeightedTimerSync(words, approxMs);
      }
    };

    utter.onboundary = (e: any) => {
      if (e.name === 'word') {
        boundaryActive = true;
        if (wordTimerRafRef.current !== null) {
          cancelAnimationFrame(wordTimerRafRef.current);
          wordTimerRafRef.current = null;
        }
        const charIdx = Math.max(0, e.charIndex || 0);
        const textBefore = text.slice(0, charIdx);
        const wordsBefore = textBefore.trim() ? textBefore.trim().split(/\s+/).length : 0;
        setActiveWordIdx(Math.min(words.length - 1, wordsBefore));
      }
    };

    let finished = false;
    const safeDone = () => {
      if (finished) return;
      finished = true;
      onDone();
    };

    utter.onend = safeDone;
    utter.onerror = safeDone;
    window.speechSynthesis.speak(utter);
  };

  const playAssistantAudio = async (
    replyText: string,
    audioPromise: Promise<{ audioDataUrl?: string | null } | null>
  ) => {
    if (!isActiveRef.current) return;

    const words = replyText.split(/\s+/).filter(Boolean);
    const timeline = buildWordTimeline(words);
    const currentSettings = settingsRef.current;
    const targetVolume = Math.max(0, Math.min(1, currentSettings.voiceVolume));

    const finishSpeaking = () => {
      stopPlayback();
      if (!isActiveRef.current) return;
      void startHttpListeningCycle();
    };

    let audioDataUrl: string | null = null;
    try {
      const ttsRes = await audioPromise;
      audioDataUrl = ttsRes?.audioDataUrl || null;
    } catch {
      audioDataUrl = null;
    }

    if (!isActiveRef.current) return;

    if (audioDataUrl && audioDataUrl.startsWith('data:audio/')) {
      try {
        stopPlayback();
        const audio = new Audio(audioDataUrl);
        audio.volume = targetVolume;
        // Natural crisp Charon speed (1.0x) with gentle low-shelf warmth (+2.5dB)
        try {
          const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
          if (AudioCtx) {
            const pCtx = new AudioCtx();
            if (pCtx.state === 'suspended') {
              void pCtx.resume().catch(() => {});
            }
            const src = pCtx.createMediaElementSource(audio);
            const bassShelf = pCtx.createBiquadFilter();
            bassShelf.type = 'lowshelf';
            bassShelf.frequency.value = 160;
            bassShelf.gain.value = 2.5;
            src.connect(bassShelf);
            bassShelf.connect(pCtx.destination);
            playbackCtxRef.current = pCtx;
          }
        } catch {}

        activePlaybackRef.current = audio;

        audio.onplay = () => {
          if (!isActiveRef.current) return;
          setAssistantText(replyText);
          setPhaseSync('speaking');
          setActiveWordIdx(0);

          const syncRaf = () => {
            if (!audio || audio.paused || audio.ended || !isActiveRef.current) return;
            const dur = audio.duration;
            if (dur && Number.isFinite(dur) && dur > 0) {
              const leadIn = Math.min(0.06, dur * 0.035);
              const effectiveDur = Math.max(0.15, dur - leadIn - Math.min(0.12, dur * 0.07));
              const fraction = Math.min(1, Math.max(0, (audio.currentTime - leadIn) / effectiveDur));
              setActiveWordIdx(findWordIndexAtFraction(timeline, fraction));
            }
            rafRef.current = requestAnimationFrame(syncRaf);
          };
          rafRef.current = requestAnimationFrame(syncRaf);
        };

        audio.onended = () => {
          if (activePlaybackRef.current === audio) activePlaybackRef.current = null;
          finishSpeaking();
        };

        audio.onerror = () => {
          if (activePlaybackRef.current === audio) activePlaybackRef.current = null;
          speakWithBrowserFallback(replyText, finishSpeaking);
        };

        await audio.play();
        return;
      } catch {
        if (activePlaybackRef.current) activePlaybackRef.current = null;
      }
    }

    speakWithBrowserFallback(replyText, finishSpeaking);
  };

  const submitVoiceTurn = async (params: { transcriptHint?: string; audioBlob?: Blob | null; mimeType?: string }) => {
    if (!isActiveRef.current || submittingRef.current) return;
    submittingRef.current = true;
    pauseTurnCapture();
    setPhaseSync('replying');
    setErrorText(null);

    try {
      const cleanHint = (params.transcriptHint || '').trim();
      let audioBase64 = '';
      if (!cleanHint && params.audioBlob && params.audioBlob.size > 500) {
        audioBase64 = await blobToBase64(params.audioBlob);
      }
      if (!cleanHint && !audioBase64) {
        submittingRef.current = false;
        void startHttpListeningCycle();
        return;
      }

      const conversationHistory = historyRef.current
        .filter((m) => (m.content || m.voiceTranscript || '').trim().length > 0)
        .slice(-6)
        .map((m) => ({
          role: m.role,
          content: (m.content || m.voiceTranscript || '').trim(),
        }));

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
          pitch: 0.78,
          skipTts: false,
          skipHfChat: !hfRouterAvailableRef.current,
        }),
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData?.error || 'Live voice service is busy.');
      }

      const data = await res.json();
      if (!isActiveRef.current) return;

      if (data?.noSpeech || !(data?.reply || '').trim()) {
        submittingRef.current = false;
        void startHttpListeningCycle();
        return;
      }

      const userLine = (data?.transcript || cleanHint || 'Voice message').trim();
      const assistantLine = (data?.reply || '').trim();

      setInterimText(userLine);
      setAssistantText('');
      setActiveWordIdx(-1);
      submittingRef.current = false;
      const httpTokens =
        typeof data?.tokensUsed === 'number' && data.tokensUsed > 0
          ? data.tokensUsed
          : Math.max(200, Math.ceil((userLine.length + assistantLine.length) / 4) + 120);
      onAppendTurnRef.current?.(userLine, assistantLine, httpTokens);

      await playAssistantAudio(
        assistantLine,
        Promise.resolve({ audioDataUrl: data?.audioDataUrl || null })
      );
    } catch (err: any) {
      submittingRef.current = false;
      if (err?.name === 'AbortError' || !isActiveRef.current) return;
      setErrorText(err?.message || 'Unable to process speech.');
      void startHttpListeningCycle();
    }
  };

  const commitCapturedSpeech = () => {
    if (submittingRef.current) return;
    const hint = transcriptRef.current.trim();

    if (hint) {
      void submitVoiceTurn({ transcriptHint: hint });
      return;
    }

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

  const scheduleCommitWithVocalGuard = (delayMs: number) => {
    if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
    silenceTimerRef.current = setTimeout(() => {
      if (!isActiveRef.current || phaseRef.current !== 'listening' || submittingRef.current) return;
      const now = performance.now();
      if (now - lastVocalRmsTimeRef.current < 550) {
        scheduleCommitWithVocalGuard(550);
        return;
      }
      const wordsCaptured = transcriptRef.current.trim().split(/\s+/).filter(Boolean).length;
      if (
        !starterGraceUsedRef.current &&
        wordsCaptured <= 2 &&
        now - listeningStartedAtRef.current < 3200
      ) {
        starterGraceUsedRef.current = true;
        scheduleCommitWithVocalGuard(500);
        return;
      }
      if (transcriptRef.current.trim() || hasDetectedSpeechRef.current) {
        commitCapturedSpeech();
      }
    }, delayMs);
  };

  const startHttpListeningCycle = async () => {
    if (!isActiveRef.current || submittingRef.current) return;
    stopPlayback();
    pauseTurnCapture();

    setErrorText(null);
    setInterimText('');
    setAssistantText('');
    setActiveWordIdx(-1);
    transcriptRef.current = '';
    audioChunksRef.current = [];
    hasDetectedSpeechRef.current = false;
    starterGraceUsedRef.current = false;
    lastVocalRmsTimeRef.current = 0;
    listeningStartedAtRef.current = performance.now();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setErrorText('Microphone unavailable.');
      return;
    }

    try {
      // Acquire microphone stream ONCE and keep tracks live until the user closes Live Voice
      let stream = mediaStreamRef.current;
      const hasLiveTrack = Boolean(
        stream && stream.getAudioTracks().some((t) => t.readyState === 'live')
      );
      if (!hasLiveTrack) {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        if (!isActiveRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        mediaStreamRef.current = stream;
      }

      const activeStream = stream!;
      activeStream.getAudioTracks().forEach((t) => {
        t.enabled = true;
      });
      setPhaseSync('listening');

      try {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (AudioCtx) {
          let ctx = audioContextRef.current;
          let analyser = analyserRef.current;
          if (!ctx || ctx.state === 'closed' || !analyser) {
            ctx = new AudioCtx();
            audioContextRef.current = ctx;
            const source = ctx.createMediaStreamSource(activeStream);
            analyser = ctx.createAnalyser();
            analyser.fftSize = 512;
            source.connect(analyser);
            analyserRef.current = analyser;
          }
          if (ctx.state === 'suspended') {
            void ctx.resume().catch(() => {});
          }

          const activeAnalyser = analyser;
          const dataArray = new Uint8Array(activeAnalyser.fftSize);

          let noiseFloor = 0.012;
          let speechFramesTotal = 0;
          let silenceStart = 0;

          const monitor = () => {
            if (!isActiveRef.current || phaseRef.current !== 'listening' || submittingRef.current) {
              monitorRafRef.current = null;
              return;
            }
            const now = performance.now();
            if (now - listeningStartedAtRef.current < 220) {
              monitorRafRef.current = requestAnimationFrame(monitor);
              return;
            }
            activeAnalyser.getByteTimeDomainData(dataArray);
            let sum = 0;
            for (let i = 0; i < dataArray.length; i++) {
              const v = (dataArray[i] - 128) / 128;
              sum += v * v;
            }
            const rms = Math.sqrt(sum / dataArray.length);

            if (rms < 0.03) {
              noiseFloor = noiseFloor * 0.92 + rms * 0.08;
            }
            const speechThreshold = Math.max(0.018, Math.min(0.038, noiseFloor * 1.9));

            if (rms > speechThreshold) {
              speechFramesTotal++;
              lastVocalRmsTimeRef.current = now;
              silenceStart = 0;
              if (speechFramesTotal >= 5) {
                hasDetectedSpeechRef.current = true;
              }
            } else if (hasDetectedSpeechRef.current) {
              if (!silenceStart) {
                silenceStart = now;
              } else if (!transcriptRef.current.trim()) {
                const neededFrames = srSupportedRef.current ? 12 : 6;
                if (speechFramesTotal >= neededFrames && now - silenceStart > 1450) {
                  commitCapturedSpeech();
                  return;
                }
              }
            }
            monitorRafRef.current = requestAnimationFrame(monitor);
          };
          monitorRafRef.current = requestAnimationFrame(monitor);
        }
      } catch {}

      try {
        const SpeechRecCtor = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
        if (typeof SpeechRecCtor === 'function') {
          srSupportedRef.current = true;
          srMinResultIndexRef.current = srLatestLengthRef.current;
          srCarriedPrefixRef.current = '';

          // Only launch SpeechRecognition if not already running continuously
          if (!speechRecRef.current) {
            let fatalErrorCount = 0;

            const launchRecognition = () => {
              if (!isActiveRef.current) return;
              const sr = new SpeechRecCtor();
              sr.continuous = true;
              sr.interimResults = true;
              sr.maxAlternatives = 1;
              const recentText = historyRef.current
                .slice(-3)
                .map((m) => m.content || m.voiceTranscript || '')
                .join(' ');
              const hasBengaliHistory = /[\u0980-\u09FF]/.test(recentText);
              sr.lang = hasBengaliHistory ? 'bn-BD' : navigator.language || 'en-US';
              srMinResultIndexRef.current = 0;
              srLatestLengthRef.current = 0;

              sr.onresult = (event: any) => {
                fatalErrorCount = 0;
                srLatestLengthRef.current = event.results.length;

                // Keep recognizer alive during AI reply/speaking, simply skip echo results
                if (!isActiveRef.current || phaseRef.current !== 'listening' || submittingRef.current) {
                  srMinResultIndexRef.current = event.results.length;
                  srCarriedPrefixRef.current = '';
                  return;
                }
                if (performance.now() - listeningStartedAtRef.current < 200) {
                  srMinResultIndexRef.current = event.results.length;
                  return;
                }

                let finalizedInTurn = '';
                let interim = '';
                const startIdx = Math.max(0, srMinResultIndexRef.current);
                for (let i = startIdx; i < event.results.length; i++) {
                  const piece = event.results[i]?.[0]?.transcript || '';
                  if (event.results[i].isFinal) {
                    finalizedInTurn = `${finalizedInTurn} ${piece}`.trim();
                  } else {
                    interim = `${interim} ${piece}`.trim();
                  }
                }
                const combined = [srCarriedPrefixRef.current, finalizedInTurn, interim]
                  .filter(Boolean)
                  .join(' ')
                  .trim();
                if (combined) {
                  transcriptRef.current = combined;
                  setInterimText(combined);
                  hasDetectedSpeechRef.current = true;
                  lastVocalRmsTimeRef.current = performance.now();
                  // Give extra breathing room while interim words are still forming vs finalized clauses
                  scheduleCommitWithVocalGuard(interim.length > 0 ? 1750 : 1150);
                }
              };

              sr.onend = () => {
                if (speechRecRef.current === sr) {
                  speechRecRef.current = null;
                }
                if (!isActiveRef.current || !srSupportedRef.current) return;
                if (phaseRef.current === 'listening' && !submittingRef.current) {
                  srCarriedPrefixRef.current = transcriptRef.current.trim();
                } else {
                  srCarriedPrefixRef.current = '';
                }
                setTimeout(() => {
                  if (isActiveRef.current && srSupportedRef.current && !speechRecRef.current) {
                    try {
                      launchRecognition();
                    } catch {}
                  }
                }, 120);
              };

              sr.onerror = (ev: any) => {
                if (ev?.error === 'not-allowed' || ev?.error === 'service-not-allowed' || ev?.error === 'network') {
                  fatalErrorCount++;
                  if (fatalErrorCount >= 2 || ev?.error !== 'network') {
                    srSupportedRef.current = false;
                  }
                }
              };

              sr.start();
              speechRecRef.current = sr;
            };

            launchRecognition();
          }
        } else {
          srSupportedRef.current = false;
        }
      } catch {
        srSupportedRef.current = false;
      }

      if (typeof MediaRecorder !== 'undefined') {
        const mimes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
        const chosenMime = mimes.find((m) => MediaRecorder.isTypeSupported(m)) || '';
        const rec = chosenMime
          ? new MediaRecorder(activeStream, { mimeType: chosenMime })
          : new MediaRecorder(activeStream);
        rec.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) audioChunksRef.current.push(ev.data);
        };
        rec.start(200);
        mediaRecorderRef.current = rec;
      }
    } catch {
      setErrorText('Microphone permission required.');
    }
  };

  const startLiveSession = async () => {
    usingFallbackHttpRef.current = false;

    // Prefer Hugging Face's flagship :fastest models whenever HF Router is active,
    // and skip WebSocket /live on serverless hosts (e.g. Vercel) where WS upgrades are unavailable
    let useHfPrimary = false;
    let wsAvailable = true;
    hfRouterAvailableRef.current = false;
    try {
      const statusRes = await fetch('/api/live-voice-status', {
        signal: AbortSignal.timeout(1800),
      });
      if (statusRes.ok) {
        const contentType = statusRes.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const statusData = await statusRes.json();
          useHfPrimary = Boolean(statusData?.hfRouterAvailable);
          hfRouterAvailableRef.current = useHfPrimary;
          if (typeof statusData?.geminiLiveWsAvailable === 'boolean') {
            wsAvailable = statusData.geminiLiveWsAvailable;
          }
        } else {
          wsAvailable = false;
        }
      }
    } catch {}

    if (!isActiveRef.current) return;

    if (useHfPrimary || !wsAvailable) {
      usingFallbackHttpRef.current = true;
      void startHttpListeningCycle();
      return;
    }

    const wsOk = await startRealtimeGeminiLive();
    if (!wsOk && isActiveRef.current) {
      usingFallbackHttpRef.current = true;
      stopCaptureOnly();
      void startHttpListeningCycle();
    }
  };

  useEffect(() => {
    if (isActive) {
      setAssistantText('');
      setInterimText('');
      void startLiveSession();
    } else {
      cleanupAll();
      setPhaseSync('idle');
    }
    return () => {
      cleanupAll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive]);

  const userWords = interimText.trim().split(/\s+/).filter(Boolean);
  const aiWords = assistantText.trim().split(/\s+/).filter(Boolean);
  const visibleAiWords = activeWordIdx >= 0 ? aiWords.slice(0, activeWordIdx + 1) : [];

  useEffect(() => {
    const el = subtitleScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [visibleAiWords.length]);

  if (!isActive) return null;

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0, y: -12, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: -12, scale: 0.98 }}
        transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
        className="fixed top-16 sm:top-20 bottom-[168px] sm:bottom-[184px] left-4 right-4 z-10 max-w-2xl mx-auto pointer-events-none flex flex-col items-center overflow-hidden"
      >
        {/* Top Compact Listening / Status Pill */}
        <div className="shrink-0 pointer-events-auto flex flex-col items-center space-y-2.5">
          {phase === 'listening' ? (
            <div className="flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#16171d]/90 backdrop-blur-xl border border-sky-400/25 shadow-lg">
              <span className="flex items-center gap-1 h-3.5">
                <span className="w-1 h-2 bg-sky-400 rounded-full animate-bounce [animation-delay:0ms]" />
                <span className="w-1 h-3.5 bg-sky-400 rounded-full animate-bounce [animation-delay:150ms]" />
                <span className="w-1 h-2 bg-sky-400 rounded-full animate-bounce [animation-delay:75ms]" />
              </span>
              <span className="text-xs font-semibold text-sky-400 uppercase tracking-widest">
                Listening
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#16171d]/90 backdrop-blur-xl border border-emerald-400/25 shadow-lg">
              <span className="flex items-center gap-1 h-3.5">
                <span className="w-1 h-2 bg-emerald-400 rounded-full animate-pulse" />
                <span className="w-1 h-3.5 bg-emerald-400 rounded-full animate-pulse" />
                <span className="w-1 h-2 bg-emerald-400 rounded-full animate-pulse" />
              </span>
              <span className="text-xs font-semibold text-emerald-400 uppercase tracking-widest">
                BloopX AI
              </span>
            </div>
          )}

          {errorText ? (
            <p className="text-sm text-rose-300 font-medium drop-shadow">{errorText}</p>
          ) : userWords.length > 0 ? (
            <p className="text-sm sm:text-base italic text-white/65 font-normal px-4 text-center max-w-xl drop-shadow-[0_1px_6px_rgba(0,0,0,0.8)] line-clamp-2">
              {userWords.join(' ')}
            </p>
          ) : visibleAiWords.length === 0 && phase === 'listening' ? (
            <p className="text-sm sm:text-base text-white/55 font-normal drop-shadow">
              Speak now...
            </p>
          ) : null}
        </div>

        {/* AI Live Subtitles strictly bounded above prompt box (transparent background, no underline, auto-scrolls word-by-word) */}
        {visibleAiWords.length > 0 && (
          <div
            ref={subtitleScrollRef}
            className="mt-4 flex-1 min-h-0 w-full max-w-xl overflow-y-auto no-scrollbar pointer-events-auto px-2 sm:px-4 text-left overscroll-contain"
          >
            <p className="pb-4 text-lg sm:text-[22px] font-normal leading-relaxed tracking-normal text-white flex flex-wrap gap-x-[0.3em] gap-y-0.5">
              {visibleAiWords.map((word, idx) => (
                <span key={`${idx}-${word}`} className="text-white">
                  {word}
                </span>
              ))}
            </p>
          </div>
        )}
      </motion.div>
    </AnimatePresence>
  );
};
