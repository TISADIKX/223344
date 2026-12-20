/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { motion, AnimatePresence, MotionConfig } from 'motion/react';
import {
  Menu,
  Plus,
  Mic,
  MicOff,
  AudioLines,
  ArrowUp,
  ArrowDown,
  Square,
  Download,
  Image as ImageIcon,
  Video as VideoIcon,
  VideoOff,
  AlertCircle,
  Paperclip,
  ImagePlus,
  X,
} from 'lucide-react';
import { HistorySidebar } from './components/HistorySidebar';
import { AuthModal } from './components/AuthModal';
import { ProfileModal, ProfileSubView } from './components/ProfileModal';
import { LiveVoiceWidget } from './components/LiveVoiceWidget';
import { VoiceAudioPlayer } from './components/VoiceAudioPlayer';
import { AssistantMessageContent } from './components/AssistantMessageContent';
import { ClaudeThinkingBlock, buildThinkingPlan } from './components/ClaudeThinkingBlock';
import { extractFileArtifactsFromText } from './lib/fileGenerator';
import { VOICE_ACTORS } from './lib/voicePresets';
import {
  applyCanvasPhotoFilterPlan,
  conformVideoToSettingsInBrowser,
  editPhotoDirectlyInBrowser,
  generateMultiKeyframeMotionVideoInBrowser,
  generatePhotoDirectlyInBrowser,
} from './lib/mediaFallback';
import {
  auth,
  onAuthStateChanged,
  logOutFromFirebase,
  initAnalytics,
  saveSessionToFirestore,
  deleteSessionFromFirestore,
  subscribeToUserSessions,
} from './firebase';
import {
  ChatMode,
  AttachedMedia,
  RecordedVoice,
  MessageAttachment,
  AspectRatio,
  PhotoAspectRatio,
  PhotoQuality,
  VideoAspectRatio,
  VideoDuration,
  VideoQuality,
  GenerationSettings,
  VoiceActorId,
  GeneratedPhoto,
  GeneratedVideo,
  Message,
  UserAccount,
  UserTokenAllowance,
  ChatSession,
} from './types';

const DEFAULT_GENERATION_SETTINGS: GenerationSettings = {
  photoQuality: 'hd',
  photoAspectRatio: '1:1',
  videoDuration: 5,
  videoAspectRatio: '16:9',
  videoQuality: '720p',
  voiceActor: 'am_adam',
  voiceVolume: 0.9,
  voiceRate: 1.0,
  voicePitch: 1.0,
  voiceAutoListen: true,
  colabGpuUrl: '',
};

const VALID_VOICE_ACTOR_IDS = new Set<string>(VOICE_ACTORS.map((v) => v.id));

const makeRequestSignal = (parentController: AbortController, timeoutMs: number): AbortSignal => {
  const scoped = new AbortController();
  const onParentAbort = () => scoped.abort();
  if (parentController.signal.aborted) {
    scoped.abort();
    return scoped.signal;
  }
  parentController.signal.addEventListener('abort', onParentAbort, { once: true });
  setTimeout(() => {
    parentController.signal.removeEventListener('abort', onParentAbort);
    scoped.abort();
  }, timeoutMs);
  return scoped.signal;
};

const loadSavedGenerationSettings = (): GenerationSettings => {
  try {
    const raw = localStorage.getItem('gutiai_generation_settings');
    if (raw) {
      const parsed = JSON.parse(raw);
      const rawVolume = Number(parsed?.voiceVolume);
      const rawRate = Number(parsed?.voiceRate);
      const rawPitch = Number(parsed?.voicePitch);
      return {
        photoQuality:
          parsed?.photoQuality === 'standard' || parsed?.photoQuality === 'hd' || parsed?.photoQuality === 'ultra'
            ? parsed.photoQuality
            : DEFAULT_GENERATION_SETTINGS.photoQuality,
        photoAspectRatio:
          parsed?.photoAspectRatio === '1:1' ||
          parsed?.photoAspectRatio === '16:9' ||
          parsed?.photoAspectRatio === '9:16' ||
          parsed?.photoAspectRatio === '4:3' ||
          parsed?.photoAspectRatio === '3:4'
            ? parsed.photoAspectRatio
            : DEFAULT_GENERATION_SETTINGS.photoAspectRatio,
        videoDuration:
          Number(parsed?.videoDuration) === 3 ? 3 : 5,
        videoAspectRatio:
          parsed?.videoAspectRatio === '16:9' ||
          parsed?.videoAspectRatio === '9:16' ||
          parsed?.videoAspectRatio === '1:1'
            ? parsed.videoAspectRatio
            : DEFAULT_GENERATION_SETTINGS.videoAspectRatio,
        videoQuality:
          parsed?.videoQuality === '480p' ||
          parsed?.videoQuality === '720p' ||
          parsed?.videoQuality === '1080p'
            ? parsed.videoQuality
            : DEFAULT_GENERATION_SETTINGS.videoQuality,
        voiceActor: VALID_VOICE_ACTOR_IDS.has(parsed?.voiceActor)
          ? (parsed.voiceActor as VoiceActorId)
          : DEFAULT_GENERATION_SETTINGS.voiceActor,
        voiceVolume: Number.isFinite(rawVolume)
          ? Math.max(0, Math.min(1, rawVolume))
          : DEFAULT_GENERATION_SETTINGS.voiceVolume,
        voiceRate: Number.isFinite(rawRate)
          ? Math.max(0.75, Math.min(1.45, rawRate))
          : DEFAULT_GENERATION_SETTINGS.voiceRate,
        voicePitch: Number.isFinite(rawPitch)
          ? Math.max(0.8, Math.min(1.2, rawPitch))
          : DEFAULT_GENERATION_SETTINGS.voicePitch,
        voiceAutoListen:
          typeof parsed?.voiceAutoListen === 'boolean'
            ? parsed.voiceAutoListen
            : DEFAULT_GENERATION_SETTINGS.voiceAutoListen,
        colabGpuUrl:
          typeof parsed?.colabGpuUrl === 'string'
            ? parsed.colabGpuUrl.trim()
            : DEFAULT_GENERATION_SETTINGS.colabGpuUrl,
      };
    }
  } catch (_e) {}
  return DEFAULT_GENERATION_SETTINGS;
};

const MAX_VOICE_SECONDS = 300; // 5 minutes max voice recording duration
const DAILY_TOKEN_LIMIT = 100_000; // 100k daily token allowance per logged-in user
const TOKEN_RESET_INTERVAL_MS = 24 * 60 * 60 * 1000; // Resets every 24 hours
const PHOTO_TOKEN_COST = 500; // 500 tokens per photo generation or edit
const VIDEO_TOKEN_COST = 1_000; // 1k tokens per video generation
const LIVE_VOICE_BASE_COST = 200; // base tokens per live voice turn
const VOICE_TRANSCRIBE_TOKEN_COST = 100; // base tokens per voice note transcription

const getTokenStorageKey = (email: string) =>
  `gutiai_token_allowance_${email.trim().toLowerCase()}`;

const loadOrCreateUserAllowance = (email: string): UserTokenAllowance => {
  const key = getTokenStorageKey(email);
  const now = Date.now();
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw);
      const resetAt = Number(parsed?.resetAt) || 0;
      const usedTokens = Number(parsed?.usedTokens) || 0;
      if (resetAt > now) {
        return {
          usedTokens: Math.max(0, Math.min(DAILY_TOKEN_LIMIT, usedTokens)),
          limitTokens: DAILY_TOKEN_LIMIT,
          resetAt,
        };
      }
    }
  } catch (_e) {}

  const fresh: UserTokenAllowance = {
    usedTokens: 0,
    limitTokens: DAILY_TOKEN_LIMIT,
    resetAt: now + TOKEN_RESET_INTERVAL_MS,
  };
  try {
    localStorage.setItem(key, JSON.stringify(fresh));
  } catch (_e) {}
  return fresh;
};

const formatTokenUsageValue = (tokens: number): string => {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= DAILY_TOKEN_LIMIT) return '100k';
  if (tokens < 1000) return `${Math.round(tokens)}`;
  return `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k`;
};

const formatResetCountdown = (resetAt: number, nowMs: number): string => {
  const diffMs = Math.max(0, resetAt - nowMs);
  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
};

// Strict per-user storage isolation helpers (no shared global chat history key)
const getUserScopeKey = (user: UserAccount | null): string | null => {
  if (!user) return null;
  if (user.uid && user.uid.trim()) return `uid_${user.uid.trim()}`;
  if (user.email && user.email.trim()) return `email_${user.email.trim().toLowerCase()}`;
  return null;
};

const getUserHistoryStorageKey = (scope: string) => `bloopx_chat_history_${scope}`;
const getUserActiveSessionStorageKey = (scope: string) => `bloopx_active_session_${scope}`;

const loadUserSessionsFromStorage = (scope: string): ChatSession[] => {
  try {
    const raw = localStorage.getItem(getUserHistoryStorageKey(scope));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((s: any) => s && typeof s.id === 'string' && (!s.userId || s.userId === scope))
      .map((s: any) => ({
        ...s,
        userId: scope,
      }));
  } catch (_e) {
    return [];
  }
};

const compactSessionForLocalStorage = (s: ChatSession): ChatSession => ({
  ...s,
  messages: (s.messages || []).map((m) => ({
    ...m,
    attachments: m.attachments?.map((att) =>
      att.previewUrl && att.previewUrl.length > 45000
        ? { ...att, previewUrl: '' }
        : att
    ),
    generatedPhoto:
      m.generatedPhoto && m.generatedPhoto.url.length > 150000
        ? { ...m.generatedPhoto, url: '' }
        : m.generatedPhoto,
  })),
});

const saveUserSessionsToStorage = (scope: string, list: ChatSession[]) => {
  const storageKey = getUserHistoryStorageKey(scope);
  const scoped = list
    .filter((s) => !s.userId || s.userId === scope)
    .map((s) => ({ ...s, userId: scope }));
  try {
    localStorage.setItem(storageKey, JSON.stringify(scoped));
  } catch (_quotaErr) {
    try {
      // Keep latest 3 sessions intact and compact older inline base64 previews so history never silently drops
      const compacted = scoped.map((s, idx) =>
        idx < 3 ? s : compactSessionForLocalStorage(s)
      );
      localStorage.setItem(storageKey, JSON.stringify(compacted));
    } catch (_secondErr) {
      try {
        const allCompacted = scoped.slice(0, 15).map(compactSessionForLocalStorage);
        localStorage.setItem(storageKey, JSON.stringify(allCompacted));
      } catch (_e) {}
    }
  }
};

const loadUserActiveSessionIdFromStorage = (scope: string): string | null => {
  try {
    return localStorage.getItem(getUserActiveSessionStorageKey(scope)) || null;
  } catch (_e) {
    return null;
  }
};

const saveUserActiveSessionIdToStorage = (scope: string, sessionId: string | null) => {
  try {
    if (sessionId) {
      localStorage.setItem(getUserActiveSessionStorageKey(scope), sessionId);
    } else {
      localStorage.removeItem(getUserActiveSessionStorageKey(scope));
    }
  } catch (_e) {}
};

export default function App() {
  // Strictly per-user Chat Sessions History (never preloaded from a global shared key)
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);

  // Responsive sidebar open/close state (overlay drawer, closed by default for full screen)
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);

  // Chat & Input state
  const [messages, setMessages] = useState<Message[]>([]);
  const [inputText, setInputText] = useState('');
  const [attachedFiles, setAttachedFiles] = useState<AttachedMedia[]>([]);
  const [isThinking, setIsThinking] = useState(false);
  const [thinkingLabel, setThinkingLabel] = useState('Thinking...');
  const [pendingMode, setPendingMode] = useState<ChatMode | null>(null);
  const [pendingPhotoAspect, setPendingPhotoAspect] = useState<PhotoAspectRatio>('1:1');
  const [pendingVideoAspect, setPendingVideoAspect] = useState<VideoAspectRatio>('16:9');
  const [videoProgress, setVideoProgress] = useState<number>(0);
  const [videoBlobUrls, setVideoBlobUrls] = useState<Record<string, string>>({});
  const [showUploadMenu, setShowUploadMenu] = useState(false);
  const [animatedMessageIdx, setAnimatedMessageIdx] = useState<number | null>(null);
  const [showScrollDownBtn, setShowScrollDownBtn] = useState(false);

  // User-configurable Photo & Video Generation Settings
  const [genSettings, setGenSettings] = useState<GenerationSettings>(loadSavedGenerationSettings);

  const updateGenSettings = <K extends keyof GenerationSettings>(
    key: K,
    value: GenerationSettings[K]
  ) => {
    setGenSettings((prev) => {
      const next = { ...prev, [key]: value };
      try {
        localStorage.setItem('gutiai_generation_settings', JSON.stringify(next));
      } catch (_e) {}
      return next;
    });
  };

  // Active clicked photo state (for showing download icon on under right side)
  const [activePhotoIdx, setActivePhotoIdx] = useState<number | null>(null);

  // User, Login Modal, Settings Menu & 100k Daily Token Allowance state
  const [currentUser, setCurrentUser] = useState<UserAccount | null>(null);
  const [tokenAllowance, setTokenAllowance] = useState<UserTokenAllowance | null>(null);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [showLoginModal, setShowLoginModal] = useState(false);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [profileInitialSubView, setProfileInitialSubView] = useState<ProfileSubView>('account');
  const [isPromptFocused, setIsPromptFocused] = useState(false);
  const [isLiveVoiceActive, setIsLiveVoiceActive] = useState(false);

  // Voice recording state (max 5 minutes)
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [recordedVoice, setRecordedVoice] = useState<RecordedVoice | null>(null);
  const [micError, setMicError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Refs
  const chatCanvasRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mediaFileInputRef = useRef<HTMLInputElement>(null);
  const docFileInputRef = useRef<HTMLInputElement>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const discardRecordingRef = useRef<boolean>(false);
  const speechRecognitionRef = useRef<any>(null);
  const speechTranscriptRef = useRef<string>('');
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const recordingSecondsRef = useRef<number>(0);
  const videoProgressFloorRef = useRef<number>(0);
  const videoTickCountRef = useRef<number>(0);
  const thinkingStartedAtRef = useRef<number>(0);
  const videoBlobUrlsRef = useRef<Record<string, string>>({});
  const activeRequestAbortRef = useRef<AbortController | null>(null);
  const activeGenRunIdRef = useRef<number>(0);
  const sessionsRef = useRef<ChatSession[]>([]);
  const activeSessionIdRef = useRef<string | null>(null);
  const activeScopeRef = useRef<string | null>(null);
  const currentUserRef = useRef<UserAccount | null>(null);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  const currentScope = getUserScopeKey(currentUser);

  // Subscribe to Firebase Auth on mount & clear legacy shared un-scoped history keys
  useEffect(() => {
    initAnalytics().catch(() => {});

    // Purge legacy un-scoped global history keys so old sessions never leak across accounts
    try {
      localStorage.removeItem('gutiai_chat_history');
      localStorage.removeItem('gutiai_active_session_id');
    } catch (_e) {}

    let isMounted = true;
    let authSettled = false;

    const savedUserRaw = localStorage.getItem('gutiai_user_session');
    if (savedUserRaw) {
      try {
        const parsed = JSON.parse(savedUserRaw);
        if (parsed && (parsed.uid || parsed.email)) {
          setCurrentUser(parsed);
        }
      } catch (_e) {
        localStorage.removeItem('gutiai_user_session');
      }
    }

    if (typeof (auth as any).authStateReady === 'function') {
      (auth as any).authStateReady().then(() => {
        authSettled = true;
        if (isMounted && !auth.currentUser) {
          localStorage.removeItem('gutiai_user_session');
          setCurrentUser(null);
        }
      }).catch(() => {});
    }

    // Subscribe to real-time Firebase Auth state changes
    const unsubscribeAuth = onAuthStateChanged(auth, (fbUser) => {
      if (!isMounted) return;
      if (fbUser) {
        const user: UserAccount = {
          uid: fbUser.uid,
          name: fbUser.displayName || (fbUser.email ? fbUser.email.split('@')[0] : 'User'),
          email: fbUser.email || '',
          avatarUrl: fbUser.photoURL || undefined,
        };
        setCurrentUser(user);
        try {
          localStorage.setItem('gutiai_user_session', JSON.stringify(user));
        } catch (_e) {}
      } else if (authSettled) {
        localStorage.removeItem('gutiai_user_session');
        setCurrentUser(null);
      }
    });

    return () => {
      isMounted = false;
      unsubscribeAuth();
    };
  }, []);

  // Strict per-account history isolation & real-time Firestore synchronization
  useEffect(() => {
    const prevScope = activeScopeRef.current;
    activeScopeRef.current = currentScope;

    if (prevScope !== currentScope) {
      // Clear previous account's transient workspace immediately on sign-out or account switch
      setMessages([]);
      setActiveSessionId(null);
      setInputText('');
      setAttachedFiles([]);
      setRecordedVoice(null);
      setActivePhotoIdx(null);
      setIsThinking(false);
      setPendingMode(null);
      setVideoProgress(0);
      setIsSidebarOpen(false);
      setShowProfileModal(false);
    }

    if (!currentScope) {
      sessionsRef.current = [];
      setSessions([]);
      return;
    }

    // Load only this specific user's scoped local cache while Firestore syncs
    const scopedSessions = loadUserSessionsFromStorage(currentScope);
    sessionsRef.current = scopedSessions;
    setSessions(scopedSessions);

    const savedActiveId = loadUserActiveSessionIdFromStorage(currentScope);
    const matchingActive = savedActiveId
      ? scopedSessions.find((s) => s.id === savedActiveId)
      : undefined;

    if (matchingActive) {
      setActiveSessionId(matchingActive.id);
      setMessages(matchingActive.messages || []);
      setAnimatedMessageIdx(null);
    } else {
      setActiveSessionId(null);
      setMessages([]);
      setAnimatedMessageIdx(null);
    }

    const effectiveUid = currentUser?.uid || auth.currentUser?.uid;
    if (!effectiveUid || auth.currentUser?.uid !== effectiveUid) {
      return;
    }

    const expectedScope = currentScope;
    const unsubscribeSessions = subscribeToUserSessions(
      effectiveUid,
      (cloudSessions) => {
        // Ignore stale snapshot if user already switched accounts
        if (activeScopeRef.current !== expectedScope) return;

        // Always treat this user's Firestore snapshot as authoritative (even when empty!)
        // Preserve only brand-new local optimistic sessions created for THIS user in the last 10s
        const now = Date.now();
        const cloudIds = new Set(cloudSessions.map((s) => s.id));
        const recentLocalOnly = sessionsRef.current.filter(
          (s) =>
            s.userId === expectedScope &&
            !cloudIds.has(s.id) &&
            now - (s.updatedAt || s.createdAt || 0) < 10000
        );

        const merged = [...recentLocalOnly, ...cloudSessions]
          .map((s) => ({ ...s, userId: expectedScope }))
          .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));

        sessionsRef.current = merged;
        setSessions(merged);
        saveUserSessionsToStorage(expectedScope, merged);

        const currentActiveId = activeSessionIdRef.current;
        if (currentActiveId) {
          const foundActive = merged.find((s) => s.id === currentActiveId);
          if (!foundActive) {
            setActiveSessionId(null);
            setMessages([]);
          }
        }
      },
      (err) => {
        console.warn('Firestore session listener warning:', err);
      }
    );

    return () => {
      unsubscribeSessions();
    };
  }, [currentScope, currentUser?.uid]);

  // Automatically provision / sync 100k 24-hour token allowance whenever a user logs in
  useEffect(() => {
    if (!currentUser?.email) {
      setTokenAllowance(null);
      return;
    }

    const syncAllowance = () => {
      setNowTick(Date.now());
      const latest = loadOrCreateUserAllowance(currentUser.email);
      setTokenAllowance(latest);
    };

    syncAllowance();
    const interval = setInterval(syncAllowance, 15000);
    return () => clearInterval(interval);
  }, [currentUser]);

  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);

  const recordTokenUsage = (deltaTokens: number) => {
    const activeEmail = currentUserRef.current?.email || currentUser?.email;
    if (!activeEmail || deltaTokens <= 0) return;
    const base = loadOrCreateUserAllowance(activeEmail);
    const updated: UserTokenAllowance = {
      ...base,
      usedTokens: Math.min(DAILY_TOKEN_LIMIT, base.usedTokens + Math.max(1, Math.round(deltaTokens))),
    };
    try {
      localStorage.setItem(getTokenStorageKey(activeEmail), JSON.stringify(updated));
    } catch (_e) {}
    setTokenAllowance(updated);
    setNowTick(Date.now());
  };

  // Persist sessions strictly under the active user's scope
  useEffect(() => {
    if (!currentScope) return;
    saveUserSessionsToStorage(currentScope, sessions);
  }, [sessions, currentScope]);

  // Persist activeSessionId strictly under the active user's scope
  useEffect(() => {
    if (!currentScope) return;
    saveUserActiveSessionIdToStorage(currentScope, activeSessionId);
  }, [activeSessionId, currentScope]);

  // Auto-scroll chat canvas
  useEffect(() => {
    if (chatCanvasRef.current) {
      chatCanvasRef.current.scrollTop = chatCanvasRef.current.scrollHeight;
      setShowScrollDownBtn(false);
    }
  }, [messages, isThinking, pendingMode]);

  // Continuous adaptive monotonic percentage ticker during video generation (never freezes mid-stream)
  useEffect(() => {
    if (!isThinking || pendingMode !== 'video') return;
    videoTickCountRef.current = 0;
    const interval = setInterval(() => {
      videoTickCountRef.current += 1;
      const tick = videoTickCountRef.current;
      setVideoProgress((prev) => {
        if (prev >= 100) return 100;
        const floor = videoProgressFloorRef.current;
        if (floor >= 100) return 100;
        if (prev < floor) {
          return Math.min(floor, prev + 3);
        }
        // Smooth adaptive cadence when waiting on GPU queue or synthesis; final steps advance 97->100 only on completion
        const stride = prev < 50 ? 2 : prev < 75 ? 3 : prev < 88 ? 5 : 10;
        if (prev < 96 && tick % stride === 0) {
          return prev + 1;
        }
        return prev;
      });
    }, 320);
    return () => clearInterval(interval);
  }, [isThinking, pendingMode]);

  // Cleanup active voice recording resources and cached video blobs on unmount
  useEffect(() => {
    return () => {
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
      }
      if (speechRecognitionRef.current) {
        try {
          speechRecognitionRef.current.stop();
        } catch (_e) {}
      }
      if (audioStreamRef.current) {
        audioStreamRef.current.getTracks().forEach((track) => track.stop());
      }
      Object.values(videoBlobUrlsRef.current).forEach((blobUrl) => {
        URL.revokeObjectURL(blobUrl);
      });
    };
  }, []);

  // Adjust textarea height safely so it never collapses to 0
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      const scHeight = textareaRef.current.scrollHeight;
      const targetHeight = Math.max(36, Math.min(scHeight || 36, 140));
      textareaRef.current.style.height = `${targetHeight}px`;
    }
  }, [inputText]);

  // Lock outer document scroll at (0, 0), pin #root strictly to visualViewport, and prevent page-level touch dragging outside scrollable regions
  useLayoutEffect(() => {
    let touchStartY = 0;

    const syncViewportLock = () => {
      if (window.scrollX !== 0 || window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
      if (document.documentElement.scrollTop !== 0) {
        document.documentElement.scrollTop = 0;
      }
      if (document.body.scrollTop !== 0) {
        document.body.scrollTop = 0;
      }
      const vv = window.visualViewport;
      const targetHeight = Math.max(240, Math.round(vv ? vv.height : window.innerHeight));
      const targetTop = Math.max(0, Math.round(vv ? vv.offsetTop : 0));
      document.documentElement.style.setProperty('--app-height', `${targetHeight}px`);
      document.documentElement.style.setProperty('--app-top', `${targetTop}px`);
    };

    const handleFocusChange = () => {
      syncViewportLock();
      setTimeout(syncViewportLock, 80);
      setTimeout(syncViewportLock, 260);
    };

    const handleTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 1) {
        touchStartY = e.touches[0].clientY;
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (e.touches.length > 1) return;
      const deltaY = e.touches[0].clientY - touchStartY;
      let el = e.target as HTMLElement | null;

      while (el && el !== document.body && el !== document.documentElement) {
        const tag = el.tagName;
        if (tag === 'INPUT' && (el as HTMLInputElement).type === 'range') {
          return;
        }
        const style = window.getComputedStyle(el);
        const canScrollY =
          (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
          el.scrollHeight > el.clientHeight + 2;
        const canScrollX =
          (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
          el.scrollWidth > el.clientWidth + 2;

        if (canScrollY) {
          const atTop = el.scrollTop <= 0;
          const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
          if ((atTop && deltaY > 0) || (atBottom && deltaY < 0)) {
            if (e.cancelable) e.preventDefault();
          }
          return;
        }
        if (canScrollX) {
          return;
        }
        el = el.parentElement;
      }

      if (e.cancelable) {
        e.preventDefault();
      }
    };

    syncViewportLock();
    const rafId = requestAnimationFrame(syncViewportLock);
    window.addEventListener('scroll', syncViewportLock, { passive: true });
    window.addEventListener('resize', syncViewportLock, { passive: true });
    window.addEventListener('orientationchange', handleFocusChange, { passive: true });
    window.addEventListener('focusin', handleFocusChange, { passive: true });
    window.addEventListener('focusout', handleFocusChange, { passive: true });
    document.addEventListener('touchstart', handleTouchStart, { passive: true });
    document.addEventListener('touchmove', handleTouchMove, { passive: false });
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener('scroll', syncViewportLock, { passive: true });
      vv.addEventListener('resize', syncViewportLock, { passive: true });
    }
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', syncViewportLock);
      window.removeEventListener('resize', syncViewportLock);
      window.removeEventListener('orientationchange', handleFocusChange);
      window.removeEventListener('focusin', handleFocusChange);
      window.removeEventListener('focusout', handleFocusChange);
      document.removeEventListener('touchstart', handleTouchStart);
      document.removeEventListener('touchmove', handleTouchMove);
      if (vv) {
        vv.removeEventListener('scroll', syncViewportLock);
        vv.removeEventListener('resize', syncViewportLock);
      }
    };
  }, []);

  // Close menus on outside click
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target || !document.body.contains(target)) return;
      if (!target.closest('#upload-menu') && !target.closest('#add-file-btn')) {
        setShowUploadMenu(false);
      }

      if (!target.closest('#history-sidebar') && !target.closest('#toggle-sidebar-btn')) {
        setIsSidebarOpen(false);
      }
    };

    document.addEventListener('click', handleOutsideClick);
    return () => document.removeEventListener('click', handleOutsideClick);
  }, []);

  // Format recording seconds to m:ss
  const formatTime = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  // Automatic intent classifier: routes photo, video, and chat/file creation prompts without manual mode switching
  const detectPromptIntent = (
    rawPrompt: string,
    hasAttachedImages: boolean,
    hasAttachedVideos: boolean,
    hasPreviousPhotoInChat: boolean
  ): ChatMode => {
    const p = (rawPrompt || '').trim();
    if (!p) return 'chat';

    const asksForCodeOrFile =
      /\b(?:code|script|program|python|javascript|typescript|html|css|json|csv|sql|pdf|zip|docx?|yaml|xml|markdown|server|bot|app|website|function|class|component)\b/i.test(
        p
      ) && /\b(?:write|build|make|create|generate|give|code|export|download|file|files)\b/i.test(p);

    const isVideoAnalysisOnly =
      /\b(?:explain|analyze|analyse|describe|summarize|transcribe|what\s+is\s+in|what's\s+in|review|inspect|check)\b[\s\S]{0,30}\b(?:video|clip|recording)\b/i.test(
        p
      );

    const explicitVideoGen =
      /\b(?:generate|create|make|render|animate|produce|shoot|craft|turn|convert)\b[\s\S]{0,40}\b(?:a\s+|an\s+|the\s+|some\s+|short\s+|cinematic\s+|realistic\s+|\d+s\s+|\d+\s*second\s+)?(?:video|clip|animation|animated\s+video|movie|reel|timelapse|footage)\b/i.test(
        p
      ) ||
      /^\s*(?:video|clip|animation)\s+(?:of|about|showing|with|featuring)\b/i.test(p) ||
      /\banimate\s+(?:this|the|my|that|a)\b/i.test(p);

    if (explicitVideoGen && !isVideoAnalysisOnly && !hasAttachedVideos && !asksForCodeOrFile) {
      return 'video';
    }

    const isPhotoAnalysisOnly =
      /\b(?:explain|analyze|analyse|describe|read|ocr|extract|translate|solve|what\s+is\s+(?:in|this|on)|what's\s+(?:in|this|on)|identify|inspect|check|count|summarize)\b/i.test(
        p
      );

    const explicitPhotoGen =
      /\b(?:generate|create|make|draw|paint|sketch|render|design|illustrate|imagine|produce|craft)\b[\s\S]{0,40}\b(?:a\s+|an\s+|the\s+|some\s+|realistic\s+|hd\s+|ultra\s+|4k\s+|profile\s+)?(?:photo|photograph|image|picture|pic|wallpaper|portrait|avatar|logo|poster|illustration|artwork|drawing|painting|selfie|thumbnail|icon|shot)\b/i.test(
        p
      ) ||
      /^\s*(?:photo|photograph|image|picture|wallpaper|portrait|logo|illustration)\s+(?:of|showing|with|in|at)\b/i.test(
        p
      );

    const hasEditVerb =
      /\b(?:edit|change|modify|replace|remove|delete|erase|add|put|give|wear|apply|turn|make|convert|recolor|darken|brighten|crop|rotate|flip|blur|sharpen|enhance|upscale|retouch|restore|filter|style|swap|fix|adjust)\b/i.test(
        p
      ) ||
      /\b(?:black\s*(?:&|and)?\s*white|b&w|grayscale|greyscale|sepia|vintage|remove\s+background|blur\s+(?:the\s+)?background|anime|cartoon|watercolor|oil\s+painting|cyberpunk|sunset|warm|cooler|brighter|darker)\b/i.test(
        p
      );

    const explicitPhotoEdit =
      (hasAttachedImages || hasPreviousPhotoInChat) &&
      !asksForCodeOrFile &&
      hasEditVerb &&
      (!isPhotoAnalysisOnly || /\b(?:edit|remove|delete|erase|replace|change|add|swap|recolor)\b/i.test(p));

    if ((explicitPhotoGen && !isPhotoAnalysisOnly && !asksForCodeOrFile) || explicitPhotoEdit) {
      return 'photo';
    }

    return 'chat';
  };

  // Convert File to Base64
  const fileToBase64 = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        const base64 = result.split(',')[1] || '';
        resolve(base64);
      };
      reader.onerror = (error) => reject(error);
      reader.readAsDataURL(file);
    });
  };

  const detectClosestPhotoAspect = (w: number, h: number): PhotoAspectRatio => {
    if (!w || !h) return '1:1';
    const r = w / h;
    const opts: Array<{ aspect: PhotoAspectRatio; val: number }> = [
      { aspect: '1:1', val: 1 },
      { aspect: '16:9', val: 16 / 9 },
      { aspect: '9:16', val: 9 / 16 },
      { aspect: '4:3', val: 4 / 3 },
      { aspect: '3:4', val: 3 / 4 },
    ];
    return opts.reduce((best, cur) =>
      Math.abs(r - cur.val) < Math.abs(r - best.val) ? cur : best
    ).aspect;
  };

  // Optimize & encode uploaded image cleanly to persistent Data URL + aspect ratio
  const prepareImageAttachment = (
    file: File
  ): Promise<{ previewUrl: string; base64Data: string; mimeType: string; aspectRatio: PhotoAspectRatio }> => {
    return new Promise((resolve, reject) => {
      const tempBlob = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const naturalW = img.naturalWidth || 512;
          const naturalH = img.naturalHeight || 512;
          const aspectRatio = detectClosestPhotoAspect(naturalW, naturalH);
          const maxDim = 1024;
          const scale = Math.max(naturalW, naturalH) > maxDim ? maxDim / Math.max(naturalW, naturalH) : 1;
          const targetW = Math.max(1, Math.round(naturalW * scale));
          const targetH = Math.max(1, Math.round(naturalH * scale));

          const canvas = document.createElement('canvas');
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('Canvas unavailable');

          ctx.drawImage(img, 0, 0, targetW, targetH);
          const outMime = 'image/jpeg';
          let dataUrl = canvas.toDataURL(outMime, 0.84);
          if (dataUrl.length > 1_200_000) {
            dataUrl = canvas.toDataURL(outMime, 0.7);
          }
          const base64Data = dataUrl.split(',')[1] || '';
          URL.revokeObjectURL(tempBlob);
          if (!base64Data) throw new Error('Empty canvas output');
          resolve({ previewUrl: dataUrl, base64Data, mimeType: outMime, aspectRatio });
        } catch (err) {
          URL.revokeObjectURL(tempBlob);
          fileToBase64(file)
            .then((b64) => {
              const mime = file.type || 'image/jpeg';
              resolve({
                previewUrl: `data:${mime};base64,${b64}`,
                base64Data: b64,
                mimeType: mime,
                aspectRatio: '1:1',
              });
            })
            .catch(reject);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(tempBlob);
        fileToBase64(file)
          .then((b64) => {
            const mime = file.type || 'image/jpeg';
            resolve({
              previewUrl: `data:${mime};base64,${b64}`,
              base64Data: b64,
              mimeType: mime,
              aspectRatio: '1:1',
            });
          })
          .catch(reject);
      };
      img.src = tempBlob;
    });
  };

  // Extract chronological JPEG keyframes from uploaded videos so Vision & multimodal AI models can explain any video cleanly
  const prepareVideoAttachment = (
    file: File,
    previewUrl: string
  ): Promise<{ frames: Array<{ data: string; mimeType: string; timeSec: number }>; durationSec: number }> => {
    return new Promise((resolve) => {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';

      let settled = false;
      const frames: Array<{ data: string; mimeType: string; timeSec: number }> = [];
      let durationSec = 0;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        video.removeAttribute('src');
        video.load();
        resolve({ frames, durationSec });
      };

      const overallTimer = setTimeout(finish, 7500);

      const captureCurrentFrame = (timeSec: number) => {
        const vw = video.videoWidth || 640;
        const vh = video.videoHeight || 360;
        if (!vw || !vh) return;
        const maxDim = 576;
        const scale = Math.max(vw, vh) > maxDim ? maxDim / Math.max(vw, vh) : 1;
        const cw = Math.max(1, Math.round(vw * scale));
        const ch = Math.max(1, Math.round(vh * scale));
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(video, 0, 0, cw, ch);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
        const b64 = dataUrl.split(',')[1] || '';
        if (b64) {
          frames.push({ data: b64, mimeType: 'image/jpeg', timeSec });
        }
      };

      video.onloadeddata = async () => {
        try {
          durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
          const ratios = durationSec >= 1.2 ? [0.08, 0.35, 0.65, 0.9] : [0.1];
          const targets = ratios.map((r) =>
            durationSec > 0 ? Math.min(Math.max(0.05, durationSec * r), Math.max(0.05, durationSec - 0.1)) : 0
          );

          for (const targetSec of targets) {
            if (settled) break;
            if (durationSec > 0.2) {
              await new Promise<void>((seekResolve) => {
                let seekDone = false;
                const doneSeek = () => {
                  if (!seekDone) {
                    seekDone = true;
                    seekResolve();
                  }
                };
                const t = setTimeout(doneSeek, 1400);
                video.onseeked = () => {
                  clearTimeout(t);
                  doneSeek();
                };
                try {
                  video.currentTime = targetSec;
                } catch {
                  clearTimeout(t);
                  doneSeek();
                }
              });
            }
            captureCurrentFrame(targetSec);
          }
        } catch {
          // Return whatever keyframes were captured
        }
        finish();
      };

      video.onerror = () => finish();
      video.src = previewUrl;
    });
  };

  // Preload & GPU-decode image in memory so it reveals seamlessly inside the creation card
  const preloadImage = (url: string, timeoutMs: number = 8000): Promise<boolean> => {
    return new Promise((resolve) => {
      const img = new Image();
      let done = false;
      const finish = (ok: boolean) => {
        if (!done) {
          done = true;
          resolve(ok);
        }
      };
      img.onload = () => {
        if (typeof img.decode === 'function') {
          img
            .decode()
            .then(() => finish(true))
            .catch(() => finish(true));
        } else {
          finish(true);
        }
      };
      img.onerror = () => finish(false);
      img.src = url;
      setTimeout(() => finish(false), timeoutMs);
    });
  };

  // Preload mastered MP4 into RAM Blob URL so playback is 100% lag-free with zero network buffering
  const preloadVideoInMemory = async (url: string): Promise<void> => {
    if (!url || url.startsWith('blob:') || url.startsWith('data:') || videoBlobUrlsRef.current[url]) {
      return;
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) return;
      const blob = await res.blob();
      if (blob.size < 4000) return;
      const blobUrl = URL.createObjectURL(blob);
      videoBlobUrlsRef.current[url] = blobUrl;
      setVideoBlobUrls((prev) => ({ ...prev, [url]: blobUrl }));
    } catch {
      // Fallback to direct HTTP Range URL if Blob preload fails
    }
  };

  // Download full-resolution HD image without cropping or blur resampling
  const downloadImage = async (url: string, filename: string) => {
    try {
      let blob: Blob;
      if (url.startsWith('data:')) {
        const arr = url.split(',');
        const mimeMatch = arr[0].match(/:(.*?);/);
        const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
        const bstr = atob(arr[1]);
        let n = bstr.length;
        const u8arr = new Uint8Array(n);
        while (n--) {
          u8arr[n] = bstr.charCodeAt(n);
        }
        blob = new Blob([u8arr], { type: mime });
      } else {
        const res = await fetch(url);
        blob = await res.blob();
      }

      // Safety check: Never download non-image files (e.g. JSON error response)
      if (!blob.type.startsWith('image/')) {
        console.error("Refusing to download non-image file as photo:", blob.type);
        return;
      }

      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
    } catch (e) {
      console.error("Failed to download image", e);
    }
  };

  // Download full 5s / 10s video cleanly via Blob URL
  const downloadVideo = async (url: string, filename: string) => {
    try {
      const sourceUrl = videoBlobUrlsRef.current[url] || videoBlobUrls[url] || url;
      const res = await fetch(sourceUrl);
      if (!res.ok) return;
      const blob = await res.blob();
      const targetName =
        blob.type.includes('webm') && filename.toLowerCase().endsWith('.mp4')
          ? filename.replace(/\.mp4$/i, '.webm')
          : filename;
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = targetName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
    } catch (e) {
      console.error("Failed to download video", e);
    }
  };


  const probeAudioDuration = (url: string): Promise<number> =>
    new Promise((resolve) => {
      try {
        const audioEl = document.createElement('audio');
        audioEl.preload = 'metadata';
        const timer = setTimeout(() => resolve(0), 2500);
        audioEl.onloadedmetadata = () => {
          clearTimeout(timer);
          const d = Number(audioEl.duration);
          resolve(Number.isFinite(d) && d > 0 ? Math.round(d) : 0);
        };
        audioEl.onerror = () => {
          clearTimeout(timer);
          resolve(0);
        };
        audioEl.src = url;
      } catch {
        resolve(0);
      }
    });

  // Files selection
  const handleFilesSelect = async (files: FileList | File[]) => {
    const filesArray = Array.from(files);
    if (filesArray.length === 0) return;

    setUploadError(null);
    const currentPhotos = attachedFiles.filter(f => f.type === 'image');
    const currentVideos = attachedFiles.filter(f => f.type === 'video');
    const currentAudios = attachedFiles.filter(f => f.type === 'audio');

    const isImageFile = (f: File) =>
      f.type.startsWith('image/') || /\.(?:png|jpe?g|webp|gif|bmp|heic|heif|avif)$/i.test(f.name);
    const isVideoFile = (f: File) =>
      f.type.startsWith('video/') || /\.(?:mp4|mov|webm|m4v|mkv|avi|3gp)$/i.test(f.name);
    const isAudioFile = (f: File) =>
      f.type.startsWith('audio/') || /\.(?:mp3|wav|ogg|m4a|aac|flac|opus|weba|amr)$/i.test(f.name);

    const inferAudioMime = (f: File) => {
      if (f.type && f.type.startsWith('audio/')) return f.type.split(';')[0].trim();
      const ext = f.name.split('.').pop()?.toLowerCase() || '';
      if (ext === 'mp3') return 'audio/mpeg';
      if (ext === 'wav') return 'audio/wav';
      if (ext === 'ogg' || ext === 'opus') return 'audio/ogg';
      if (ext === 'm4a' || ext === 'aac') return 'audio/mp4';
      if (ext === 'flac') return 'audio/flac';
      return 'audio/webm';
    };

    const newPhotos = filesArray.filter(isImageFile);
    const newVideos = filesArray.filter(f => !isImageFile(f) && isVideoFile(f));
    const newAudios = filesArray.filter(f => !isImageFile(f) && !isVideoFile(f) && isAudioFile(f));
    const unsupportedFiles = filesArray.filter(
      f => !isImageFile(f) && !isVideoFile(f) && !isAudioFile(f)
    );

    if (unsupportedFiles.length > 0 && newPhotos.length === 0 && newVideos.length === 0 && newAudios.length === 0) {
      setUploadError('Please select an image, video, or audio file (PNG, JPG, MP4, MP3, WAV, M4A).');
      return;
    }
    if (unsupportedFiles.length > 0) {
      setUploadError('Skipped unsupported file(s). Only image, video, and audio files can be attached.');
    }

    const filesToAdd: File[] = [];

    const photoSlots = Math.max(0, 10 - currentPhotos.length);
    if (newPhotos.length > 0 && photoSlots > 0) {
      filesToAdd.push(...newPhotos.slice(0, photoSlots));
    }

    const videoSlots = Math.max(0, 1 - currentVideos.length);
    if (newVideos.length > 0 && videoSlots > 0) {
      filesToAdd.push(newVideos[0]);
    }

    const audioSlots = Math.max(0, 3 - currentAudios.length);
    if (newAudios.length > 0 && audioSlots > 0) {
      filesToAdd.push(...newAudios.slice(0, audioSlots));
    }

    const processedMedia: AttachedMedia[] = [];
    for (const file of filesToAdd) {
      const isVideo = isVideoFile(file) && !isImageFile(file);
      const isAudio = isAudioFile(file) && !isImageFile(file) && !isVideo;
      if (isVideo) {
        if (file.size > 25 * 1024 * 1024) {
          setUploadError(`Video "${file.name}" is larger than 25MB. Please pick a smaller video.`);
          continue;
        }
        const previewUrl = URL.createObjectURL(file);
        const extracted = await prepareVideoAttachment(file, previewUrl);
        const base64Data = file.size <= 3_500_000 ? await fileToBase64(file) : '';
        processedMedia.push({
          id: `${file.name}-${Date.now()}-${Math.random()}`,
          file,
          name: file.name,
          mimeType: file.type || 'video/mp4',
          type: 'video',
          previewUrl,
          base64Data,
          frames: extracted.frames,
          durationSec: extracted.durationSec,
        });
      } else if (isAudio) {
        if (file.size > 12 * 1024 * 1024) {
          setUploadError(`Audio "${file.name}" is larger than 12MB. Please pick a smaller audio file.`);
          continue;
        }
        try {
          const safeAudioMime = inferAudioMime(file);
          const base64Data = await fileToBase64(file);
          const blobUrl = URL.createObjectURL(file);
          const durationSec = await probeAudioDuration(blobUrl);
          const previewUrl =
            file.size <= 1_500_000
              ? `data:${safeAudioMime};base64,${base64Data}`
              : blobUrl;
          if (previewUrl !== blobUrl) {
            URL.revokeObjectURL(blobUrl);
          }
          processedMedia.push({
            id: `${file.name}-${Date.now()}-${Math.random()}`,
            file,
            name: file.name,
            mimeType: safeAudioMime,
            type: 'audio',
            previewUrl,
            base64Data,
            durationSec,
          });
        } catch {
          setUploadError(`Could not read audio "${file.name}". Please try another sound file.`);
        }
      } else {
        try {
          const prepared = await prepareImageAttachment(file);
          processedMedia.push({
            id: `${file.name}-${Date.now()}-${Math.random()}`,
            file,
            name: file.name,
            mimeType: prepared.mimeType,
            type: 'image',
            previewUrl: prepared.previewUrl,
            base64Data: prepared.base64Data,
            aspectRatio: prepared.aspectRatio,
          });
        } catch (_imgErr) {
          setUploadError(`Could not read "${file.name}". Please try another photo.`);
        }
      }
    }

    if (processedMedia.length > 0) {
      setAttachedFiles(prev => [...prev, ...processedMedia]);
    }
  };

  const removeAttachedFile = (id: string) => {
    setAttachedFiles(prev => {
      const target = prev.find(item => item.id === id);
      if (target?.previewUrl && target.previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(target.previewUrl);
      }
      return prev.filter(item => item.id !== id);
    });
  };

  const discardRecordedVoice = () => {
    setRecordedVoice((prev) => {
      if (prev?.blobUrl) {
        URL.revokeObjectURL(prev.blobUrl);
      }
      return null;
    });
  };

  // Voice recording (max 5 minutes = 300 seconds)
  const stopRecording = (discard: boolean = false) => {
    discardRecordingRef.current = discard;
    setIsRecording(false);

    if (timerIntervalRef.current) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }

    if (speechRecognitionRef.current) {
      try {
        speechRecognitionRef.current.stop();
      } catch (_e) {}
      speechRecognitionRef.current = null;
    }

    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch (_e) {}
    }

    if (audioStreamRef.current) {
      audioStreamRef.current.getTracks().forEach((track) => track.stop());
      audioStreamRef.current = null;
    }
  };

  const startRecording = async () => {
    if (!currentUser) {
      setShowLoginModal(true);
      return;
    }
    setMicError(null);
    discardRecordedVoice();
    discardRecordingRef.current = false;
    speechTranscriptRef.current = '';
    audioChunksRef.current = [];
    recordingSecondsRef.current = 0;
    setRecordingSeconds(0);

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      setMicError('Voice recording is not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      audioStreamRef.current = stream;

      // Capture live browser speech recognition transcript alongside audio blob as an automatic backup
      try {
        const SpeechRecCtor =
          (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
        if (typeof SpeechRecCtor === 'function') {
          const rec = new SpeechRecCtor();
          rec.continuous = true;
          rec.interimResults = true;
          rec.lang = navigator.language || 'en-US';
          let finalizedText = '';
          rec.onresult = (event: any) => {
            let interim = '';
            for (let i = event.resultIndex; i < event.results.length; i++) {
              const transcriptPiece = event.results[i]?.[0]?.transcript || '';
              if (event.results[i].isFinal) {
                finalizedText = `${finalizedText} ${transcriptPiece}`.trim();
              } else {
                interim = `${interim} ${transcriptPiece}`.trim();
              }
            }
            const combined = `${finalizedText} ${interim}`.trim();
            if (combined) {
              speechTranscriptRef.current = combined;
            }
          };
          rec.onerror = () => {};
          rec.start();
          speechRecognitionRef.current = rec;
        }
      } catch {
        // Browser speech recognition optional backup
      }

      const candidateMimes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus',
      ];
      const preferredMime = candidateMimes.find((m) => MediaRecorder.isTypeSupported(m)) || '';

      let mediaRecorder: MediaRecorder;
      try {
        mediaRecorder = preferredMime
          ? new MediaRecorder(stream, { mimeType: preferredMime, audioBitsPerSecond: 48000 })
          : new MediaRecorder(stream, { audioBitsPerSecond: 48000 });
      } catch (_optErr) {
        mediaRecorder = new MediaRecorder(stream);
      }

      mediaRecorderRef.current = mediaRecorder;

      mediaRecorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.onstop = () => {
        if (discardRecordingRef.current || audioChunksRef.current.length === 0) {
          audioChunksRef.current = [];
          return;
        }

        const rawMime = mediaRecorder.mimeType || preferredMime || 'audio/webm';
        const cleanMime = rawMime.split(';')[0] || 'audio/webm';
        const audioBlob = new Blob(audioChunksRef.current, { type: rawMime });
        audioChunksRef.current = [];

        if (audioBlob.size === 0) return;

        const capturedDuration = Math.min(
          MAX_VOICE_SECONDS,
          Math.max(1, recordingSecondsRef.current)
        );
        const blobUrl = URL.createObjectURL(audioBlob);
        const capturedHint = speechTranscriptRef.current.trim();

        const reader = new FileReader();
        reader.onloadend = () => {
          const dataUri = typeof reader.result === 'string' ? reader.result : '';
          const base64Data = dataUri.split(',')[1] || '';
          setRecordedVoice({
            id: `voice_${Date.now()}`,
            blobUrl,
            dataUri,
            base64Data,
            mimeType: cleanMime,
            durationSeconds: capturedDuration,
            speechTranscript: capturedHint || undefined,
          });
        };
        reader.readAsDataURL(audioBlob);
      };

      mediaRecorder.start(250);
      setIsRecording(true);

      timerIntervalRef.current = setInterval(() => {
        recordingSecondsRef.current += 1;
        setRecordingSeconds(recordingSecondsRef.current);

        if (recordingSecondsRef.current >= MAX_VOICE_SECONDS) {
          stopRecording(false);
        }
      }, 1000);
    } catch (err: any) {
      console.warn('getUserMedia error:', err);
      setMicError(
        'Microphone permission is blocked. Please allow microphone access in your browser address bar to record voice.'
      );
    }
  };

  const toggleMic = () => {
    if (isRecording) {
      stopRecording(false);
    } else {
      startRecording();
    }
  };

  const handleLogout = async () => {
    if (isRecording) stopRecording(true);
    discardRecordedVoice();
    try {
      await logOutFromFirebase();
    } catch (_e) {}
    localStorage.removeItem('gutiai_user_session');
    activeScopeRef.current = null;
    sessionsRef.current = [];
    setCurrentUser(null);
    setTokenAllowance(null);
    setSessions([]);
    setMessages([]);
    setActiveSessionId(null);
    setInputText('');
    setAttachedFiles([]);
    setActivePhotoIdx(null);
    setIsThinking(false);
    setPendingMode(null);
    setVideoProgress(0);
    setIsSidebarOpen(false);
    setShowProfileModal(false);
  };

  // Helper to sync or create a session strictly scoped to the active user and persist to Firestore
  const syncSession = (sessId: string, updatedMsgs: Message[], fallbackTitle?: string) => {
    const scope = activeScopeRef.current || getUserScopeKey(currentUser);
    if (!scope) return;

    const existingList = sessionsRef.current;
    const idx = existingList.findIndex((s) => s.id === sessId);
    let sessionToSave: ChatSession;
    let nextList: ChatSession[];

    if (idx !== -1) {
      sessionToSave = {
        ...existingList[idx],
        userId: scope,
        messages: updatedMsgs,
        updatedAt: Date.now(),
      };
      nextList = [...existingList];
      nextList[idx] = sessionToSave;
    } else {
      const title = (fallbackTitle || 'New chat').trim().slice(0, 100) || 'New chat';
      sessionToSave = {
        id: sessId,
        userId: scope,
        title,
        messages: updatedMsgs,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        chatMode: 'chat',
      };
      nextList = [sessionToSave, ...existingList];
    }

    sessionsRef.current = nextList;
    setSessions(nextList);
    saveUserSessionsToStorage(scope, nextList);

    // Save permanently to cloud Firestore database for this authenticated user only
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid;
    if (effectiveUid && auth.currentUser?.uid === effectiveUid) {
      saveSessionToFirestore(effectiveUid, sessionToSave).catch((err) => {
        console.warn('Could not save session to cloud database:', err);
      });
    }
  };

  const handleNewChat = () => {
    handleStopGeneration();
    if (isRecording) stopRecording(true);
    discardRecordedVoice();
    setActiveSessionId(null);
    setMessages([]);
    setAnimatedMessageIdx(null);
    setInputText('');
    setAttachedFiles([]);
    setActivePhotoIdx(null);
  };

  const handleSelectSession = (session: ChatSession) => {
    const scope = activeScopeRef.current || getUserScopeKey(currentUser);
    if (session.userId && scope && session.userId !== scope) {
      return;
    }
    if (isRecording) stopRecording(true);
    discardRecordedVoice();
    setActiveSessionId(session.id);
    setMessages(session.messages || []);
    setAnimatedMessageIdx(null);
    setInputText('');
    setAttachedFiles([]);
    setActivePhotoIdx(null);
    setIsThinking(false);
    setPendingMode(null);
    setVideoProgress(0);
  };

  const handleRenameSession = (sessionId: string, newTitle: string) => {
    const scope = activeScopeRef.current || getUserScopeKey(currentUser);
    if (!scope) return;

    const cleanTitle = newTitle.trim().slice(0, 100);
    if (!cleanTitle) return;

    let sessionToSave: ChatSession | null = null;
    const nextList = sessionsRef.current.map((s) => {
      if (s.id === sessionId) {
        const updated: ChatSession = {
          ...s,
          userId: scope,
          title: cleanTitle,
          updatedAt: Date.now(),
        };
        sessionToSave = updated;
        return updated;
      }
      return s;
    });

    sessionsRef.current = nextList;
    setSessions(nextList);
    saveUserSessionsToStorage(scope, nextList);

    const effectiveUid = currentUser?.uid || auth.currentUser?.uid;
    if (effectiveUid && auth.currentUser?.uid === effectiveUid && sessionToSave) {
      saveSessionToFirestore(effectiveUid, sessionToSave).catch(() => {});
    }
  };

  const handleDeleteSession = (sessionId: string) => {
    const scope = activeScopeRef.current || getUserScopeKey(currentUser);
    const nextList = sessionsRef.current.filter((s) => s.id !== sessionId);
    sessionsRef.current = nextList;
    setSessions(nextList);
    if (scope) {
      saveUserSessionsToStorage(scope, nextList);
    }
    if (activeSessionId === sessionId) {
      handleNewChat();
    }

    const effectiveUid = currentUser?.uid || auth.currentUser?.uid;
    if (effectiveUid && auth.currentUser?.uid === effectiveUid) {
      deleteSessionFromFirestore(effectiveUid, sessionId).catch(() => {});
    }
  };

  const handleClearAllSessions = () => {
    const scope = activeScopeRef.current || getUserScopeKey(currentUser);
    const toDelete = [...sessionsRef.current];
    sessionsRef.current = [];
    setSessions([]);
    if (scope) {
      saveUserSessionsToStorage(scope, []);
    }
    handleNewChat();

    const effectiveUid = currentUser?.uid || auth.currentUser?.uid;
    if (effectiveUid && auth.currentUser?.uid === effectiveUid) {
      toDelete.forEach((s) => {
        deleteSessionFromFirestore(effectiveUid, s.id).catch(() => {});
      });
    }
  };

  const handleStopGeneration = () => {
    activeGenRunIdRef.current += 1;
    if (activeRequestAbortRef.current) {
      activeRequestAbortRef.current.abort();
      activeRequestAbortRef.current = null;
    }
    setIsThinking(false);
    setPendingMode(null);
    setVideoProgress(0);
    videoProgressFloorRef.current = 0;
    videoTickCountRef.current = 0;
    setThinkingLabel('Thinking...');
  };

  const handleAppendLiveVoiceTurn = (userText: string, assistantText: string, tokensUsed?: number) => {
    const cleanUser = userText.trim();
    const cleanAssistant = assistantText.trim();
    if (!cleanUser && !cleanAssistant) return;

    const voiceTokens =
      typeof tokensUsed === 'number' && tokensUsed > 0
        ? tokensUsed
        : Math.max(
            LIVE_VOICE_BASE_COST,
            Math.ceil((cleanUser.length + cleanAssistant.length) / 4) + 160
          );
    recordTokenUsage(voiceTokens);

    const added: Message[] = [];
    if (cleanUser) added.push({ role: 'user', content: cleanUser });
    if (cleanAssistant) added.push({ role: 'assistant', content: cleanAssistant });

    setMessages((prev) => {
      const next = [...prev, ...added];
      if (currentUserRef.current || currentUser) {
        let sessId = activeSessionIdRef.current;
        if (!sessId) {
          sessId = 'chat_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
          setActiveSessionId(sessId);
          syncSession(sessId, next, (cleanUser || 'Live voice chat').slice(0, 36));
        } else {
          syncSession(sessId, next);
        }
      }
      return next;
    });
  };

  // Submit Prompt / Voice to AI with automatic Photo / Video / File / Chat intent routing
  const handleSend = async (overrideText?: string, baseMessagesOverride?: Message[]) => {
    if (!currentUser) {
      setShowLoginModal(true);
      return;
    }
    if (isRecording) return;
    const isManualRegenerate = typeof overrideText === 'string';
    const text = (isManualRegenerate ? overrideText : inputText).trim();
    const baseMessages = baseMessagesOverride || messages;
    const currentAttachments = isManualRegenerate ? [] : [...attachedFiles];
    const currentVoice = isManualRegenerate ? null : recordedVoice;

    if (!text && currentAttachments.length === 0 && !currentVoice) return;

    activeGenRunIdRef.current += 1;
    const runId = activeGenRunIdRef.current;
    if (activeRequestAbortRef.current) {
      activeRequestAbortRef.current.abort();
    }
    const reqController = new AbortController();
    activeRequestAbortRef.current = reqController;
    const isCancelled = () =>
      reqController.signal.aborted || activeGenRunIdRef.current !== runId;

    const messageAttachments: MessageAttachment[] = currentAttachments.map((a) => ({
      name: a.name,
      type: a.type,
      previewUrl: a.previewUrl,
      ...(a.type === 'audio' && typeof a.durationSec === 'number' ? { durationSeconds: a.durationSec } : {}),
    }));

    if (currentVoice) {
      messageAttachments.push({
        name: 'Voice message',
        type: 'audio',
        previewUrl:
          currentVoice.dataUri && currentVoice.dataUri.length < 2_400_000
            ? currentVoice.dataUri
            : currentVoice.blobUrl,
        durationSeconds: currentVoice.durationSeconds,
      });
    }

    const attachedImagesForPhotoEdit = currentAttachments.filter(
      (a) => a.type === 'image' && Boolean(a.base64Data)
    );
    const hasAttachedVideos = currentAttachments.some((a) => a.type === 'video');

    // Check latest photo in conversation if user asks to edit a previous image
    let referencedPreviousPhoto: { data: string; mimeType: string; aspectRatio?: PhotoAspectRatio } | null = null;
    if (
      attachedImagesForPhotoEdit.length === 0 &&
      /\b(?:this|the|that|previous|last|above)\s+(?:photo|image|picture|one)\b|\b(?:edit|change|modify|replace|remove|delete|erase|add|put|turn|make|crop|rotate|flip|filter|enhance|fix|recolor|darken|brighten|swap)\b|\b(?:black\s*(?:&|and)?\s*white|grayscale|greyscale|sepia|vintage|blur\s+(?:the\s+)?background)\b/i.test(
        text
      )
    ) {
      for (let mIdx = baseMessages.length - 1; mIdx >= 0; mIdx--) {
        const prevMsg = baseMessages[mIdx];
        if (prevMsg.generatedPhoto?.url?.startsWith('data:image/')) {
          const parts = prevMsg.generatedPhoto.url.split(',');
          const mimeMatch = parts[0].match(/:(.*?);/);
          if (parts[1]) {
            referencedPreviousPhoto = {
              data: parts[1],
              mimeType: mimeMatch?.[1] || 'image/jpeg',
              aspectRatio: prevMsg.generatedPhoto.aspectRatio,
            };
            break;
          }
        }
        const prevImgAtt = prevMsg.attachments?.find(
          (att) => att.type === 'image' && att.previewUrl?.startsWith('data:image/')
        );
        if (prevImgAtt) {
          const parts = prevImgAtt.previewUrl.split(',');
          const mimeMatch = parts[0].match(/:(.*?);/);
          if (parts[1]) {
            referencedPreviousPhoto = {
              data: parts[1],
              mimeType: mimeMatch?.[1] || 'image/jpeg',
            };
            break;
          }
        }
      }
    }

    let userPrompt = text;
    if (!userPrompt && !currentVoice && currentAttachments.length > 0) {
      userPrompt = currentAttachments.some((a) => a.type === 'video')
        ? 'Please analyze this video and explain its key content.'
        : currentAttachments.some((a) => a.type === 'audio') && !currentAttachments.some((a) => a.type === 'image')
        ? 'Please listen to and analyze this audio clip in detail (describe speech, sounds, music, mood, and any key details).'
        : 'Please examine and describe these photos in detail.';
    }

    const displayContent = currentVoice ? text : userPrompt;

    const newHistory: Message[] = isManualRegenerate
      ? [...baseMessages]
      : [
          ...baseMessages,
          {
            role: 'user',
            content: displayContent,
            attachments: messageAttachments.length > 0 ? messageAttachments : undefined,
          },
        ];

    setMessages(newHistory);
    setAnimatedMessageIdx(null);
    if (!isManualRegenerate) {
      setInputText('');
      setAttachedFiles([]);
      setRecordedVoice(null);
      setUploadError(null);
    }

    // Track or create session ID
    const wasNewSession = !activeSessionId;
    let currentSessionId = activeSessionId;
    if (!currentSessionId) {
      currentSessionId = 'chat_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
      setActiveSessionId(currentSessionId);
      const title = (text || (currentVoice ? 'Voice message' : userPrompt)).trim().slice(0, 36) || 'New chat';
      syncSession(currentSessionId, newHistory, title);
    } else {
      syncSession(currentSessionId, newHistory);
    }

    // Show immediate active feedback right away
    thinkingStartedAtRef.current = Date.now();
    setIsThinking(true);

    // If user sent spoken audio without typed text, transcribe first so spoken requests auto-route to photo/video/file/chat
    let resolvedVoiceText = '';
    if (!userPrompt && currentVoice) {
      setThinkingLabel('Listening...');
      setPendingMode('chat');
      try {
        const res = await fetch('/api/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            audioData: currentVoice.base64Data,
            mimeType: currentVoice.mimeType,
            transcriptHint: currentVoice.speechTranscript,
          }),
          signal: makeRequestSignal(reqController, 15000),
        });
        if (isCancelled()) return;
        if (res.ok) {
          const data = await res.json();
          const spoken =
            typeof data?.text === 'string' && data.text.trim()
              ? data.text.trim()
              : currentVoice.speechTranscript?.trim() || '';
          if (spoken) {
            resolvedVoiceText = spoken;
            if (wasNewSession && currentSessionId) {
              handleRenameSession(currentSessionId, spoken.slice(0, 36));
            }
          }
          const transcribeTokens =
            typeof data?.tokensUsed === 'number' && data.tokensUsed > 0
              ? data.tokensUsed
              : Math.max(
                  VOICE_TRANSCRIBE_TOKEN_COST,
                  Math.ceil(spoken.length / 4) + Math.round((currentVoice.durationSeconds || 3) * 15)
                );
          recordTokenUsage(transcribeTokens);
        }
      } catch {
        if (isCancelled()) return;
      }
      if (isCancelled()) return;
      if (!resolvedVoiceText) {
        resolvedVoiceText = currentVoice.speechTranscript?.trim() || '';
      }
      if (resolvedVoiceText) {
        userPrompt = resolvedVoiceText;
      }
    }

    const detectedMode: ChatMode = detectPromptIntent(
      userPrompt,
      attachedImagesForPhotoEdit.length > 0,
      hasAttachedVideos,
      referencedPreviousPhoto !== null
    );

    const isPhotoEditRequest =
      detectedMode === 'photo' &&
      (attachedImagesForPhotoEdit.length > 0 || referencedPreviousPhoto !== null);

    setPendingMode(detectedMode);
    if (detectedMode === 'photo') {
      const initialAspect =
        attachedImagesForPhotoEdit[0]?.aspectRatio ||
        referencedPreviousPhoto?.aspectRatio ||
        genSettings.photoAspectRatio;
      setPendingPhotoAspect(initialAspect);
      setThinkingLabel(isPhotoEditRequest ? 'Editing your image' : 'Creating your image');
    } else if (detectedMode === 'video') {
      setPendingVideoAspect(genSettings.videoAspectRatio);
      setThinkingLabel('Generating video...');
      videoProgressFloorRef.current = 1;
      videoTickCountRef.current = 0;
      setVideoProgress(1);
    } else {
      const plan = buildThinkingPlan(userPrompt, {
        mode: 'chat',
        hasMedia: currentAttachments.some((a) => a.type !== 'audio'),
        hasVoice: Boolean(currentVoice),
      });
      setThinkingLabel(plan.activeLabel);
    }

    // Enforce 100k token limit on Photo & Video generation while keeping AI Chat & File creation unlimited
    if ((detectedMode === 'photo' || detectedMode === 'video') && currentUser?.email) {
      const freshAllowance = loadOrCreateUserAllowance(currentUser.email);
      setTokenAllowance(freshAllowance);
      if (freshAllowance.usedTokens >= DAILY_TOKEN_LIMIT) {
        const waitText = formatResetCountdown(freshAllowance.resetAt, Date.now());
        const limitHistory: Message[] = [
          ...newHistory,
          {
            role: 'assistant',
            content: `You've reached your **100k/100k** daily token limit (resets in ${waitText}). Photo and video generation are paused until reset, while **Chat & File creation** remain available.`,
          },
        ];
        setMessages(limitHistory);
        syncSession(currentSessionId, limitHistory);
        setIsThinking(false);
        setPendingMode(null);
        setVideoProgress(0);
        setThinkingLabel('Thinking...');
        return;
      }
    }

    // Helper for Photo / Video modes when prompt was spoken via voice recording
    const resolveSpokenPromptIfNeeded = async (): Promise<string> => {
      return resolvedVoiceText || userPrompt || currentVoice?.speechTranscript?.trim() || '';
    };

    // Photo Generation / Editing (auto-routed from prompt)
    if (detectedMode === 'photo') {
      setThinkingLabel(isPhotoEditRequest ? 'Editing your image' : 'Creating your image');
      try {
        const resolvedPrompt = await resolveSpokenPromptIfNeeded();
        const cleanPrompt =
          resolvedPrompt.trim() ||
          (isPhotoEditRequest
            ? 'Enhance this photo realistically with natural lighting and crisp detail'
            : 'natural candid street scene in warm afternoon sunlight');
        const selectedPhotoAspect =
          attachedImagesForPhotoEdit[0]?.aspectRatio ||
          referencedPreviousPhoto?.aspectRatio ||
          genSettings.photoAspectRatio;
        const selectedPhotoQuality = genSettings.photoQuality;

        const sourceImagePayload =
          attachedImagesForPhotoEdit.length > 0
            ? {
                data: attachedImagesForPhotoEdit[0].base64Data,
                mimeType: attachedImagesForPhotoEdit[0].mimeType,
              }
            : referencedPreviousPhoto
            ? {
                data: referencedPreviousPhoto.data,
                mimeType: referencedPreviousPhoto.mimeType,
              }
            : undefined;

        const additionalImagesPayload =
          attachedImagesForPhotoEdit.length > 1
            ? attachedImagesForPhotoEdit.slice(1, 4).map((img) => ({
                data: img.base64Data,
                mimeType: img.mimeType,
              }))
            : undefined;

        let generatedUrl: string | null = null;
        let resolvedAspect: PhotoAspectRatio = selectedPhotoAspect;
        let serverCompiledPrompt: string | undefined;
        let serverEditedPrompt: string | undefined;
        let serverEditStrength = 0.58;

        try {
          const response = await fetch('/api/generate-image', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prompt: cleanPrompt,
              aspectRatio: selectedPhotoAspect,
              quality: selectedPhotoQuality,
              ...(genSettings.colabGpuUrl?.trim() ? { colabGpuUrl: genSettings.colabGpuUrl.trim() } : {}),
              ...(sourceImagePayload ? { sourceImage: sourceImagePayload } : {}),
              ...(additionalImagesPayload ? { additionalImages: additionalImagesPayload } : {}),
            }),
            signal: makeRequestSignal(reqController, isPhotoEditRequest ? 75000 : 45000),
          });
          if (isCancelled()) return;

          if (response.ok) {
            const data = await response.json();
            if (isCancelled()) return;
            if (
              data?.aspectRatio === '1:1' ||
              data?.aspectRatio === '16:9' ||
              data?.aspectRatio === '9:16' ||
              data?.aspectRatio === '4:3' ||
              data?.aspectRatio === '3:4'
            ) {
              resolvedAspect = data.aspectRatio;
            }
            if (typeof data?.compiledPrompt === 'string' && data.compiledPrompt) {
              serverCompiledPrompt = data.compiledPrompt;
            }
            if (typeof data?.editedPrompt === 'string' && data.editedPrompt) {
              serverEditedPrompt = data.editedPrompt;
            }
            if (typeof data?.strength === 'number') {
              serverEditStrength = data.strength;
            }

            const imageUrl = data?.imageUrl;
            if (imageUrl && imageUrl.startsWith('data:image/')) {
              await preloadImage(imageUrl, 5000);
              generatedUrl = imageUrl;
            } else if (imageUrl && imageUrl.startsWith('http')) {
              const isLoaded = await preloadImage(imageUrl);
              if (isLoaded) {
                generatedUrl = imageUrl;
              }
            } else if (data?.filterPlan && sourceImagePayload) {
              const filteredUrl = await applyCanvasPhotoFilterPlan(
                sourceImagePayload.data,
                sourceImagePayload.mimeType,
                data.filterPlan,
                resolvedAspect,
                selectedPhotoQuality
              );
              if (filteredUrl) {
                await preloadImage(filteredUrl, 4000);
                generatedUrl = filteredUrl;
              }
            }
          }
        } catch {
          if (isCancelled()) return;
          // Server endpoint timed out or errored on Vercel; seamlessly hand off to browser direct failover below
        }

        if (isCancelled()) return;

        // Browser-side async failover (bypasses shared server IP ZeroGPU limits using ONLY Hugging Face Spaces,
        // with Vision-guided Pollinations FLUX final safety net when all ZeroGPU Spaces are saturated)
        if (!generatedUrl) {
          if (isPhotoEditRequest && sourceImagePayload) {
            generatedUrl = await editPhotoDirectlyInBrowser(
              sourceImagePayload.data,
              cleanPrompt,
              resolvedAspect,
              serverEditedPrompt,
              serverEditStrength,
              sourceImagePayload.mimeType
            );
            if (!generatedUrl && !isCancelled()) {
              generatedUrl = await generatePhotoDirectlyInBrowser(
                cleanPrompt,
                resolvedAspect,
                selectedPhotoQuality,
                serverEditedPrompt || cleanPrompt
              );
            }
          } else {
            generatedUrl = await generatePhotoDirectlyInBrowser(
              cleanPrompt,
              resolvedAspect,
              selectedPhotoQuality,
              serverCompiledPrompt
            );
          }
          if (isCancelled()) return;
          if (generatedUrl) {
            await preloadImage(generatedUrl, 6000);
          }
        }

        if (isCancelled()) return;

        if (generatedUrl) {
          recordTokenUsage(PHOTO_TOKEN_COST);
          const finalHistory: Message[] = [
            ...newHistory,
            {
              role: 'assistant',
              content: '',
              generatedPhoto: {
                url: generatedUrl,
                prompt: cleanPrompt,
                aspectRatio: resolvedAspect,
                quality: selectedPhotoQuality,
              },
            },
          ];
          setMessages(finalHistory);
          syncSession(currentSessionId, finalHistory);
          return;
        }

        const fallbackHistory: Message[] = [
          ...newHistory,
          {
            role: 'assistant',
            content: isPhotoEditRequest
              ? 'Photo editing took longer than expected. Please try again in a few moments.'
              : 'Image generation took longer than expected. Please try again in a few moments.',
          },
        ];
        setMessages(fallbackHistory);
        syncSession(currentSessionId, fallbackHistory);
      } catch (_err: any) {
        if (isCancelled()) return;
        const errHistory: Message[] = [
          ...newHistory,
          {
            role: 'assistant',
            content: isPhotoEditRequest
              ? 'Photo editing took longer than expected. Please try again in a few moments.'
              : 'Image generation took longer than expected. Please try again in a few moments.',
          },
        ];
        setMessages(errHistory);
        syncSession(currentSessionId, errHistory);
      } finally {
        if (activeGenRunIdRef.current === runId) {
          setIsThinking(false);
          setPendingMode(null);
          setThinkingLabel('Thinking...');
        }
      }
      return;
    }

    // Video Generation (auto-routed from prompt): Smooth, forward-only realistic up to 5s Text-to-Video
    if (detectedMode === 'video') {
      const promptLowerForDur = (userPrompt || '').toLowerCase();
      let selectedDuration: VideoDuration = genSettings.videoDuration === 3 ? 3 : 5;
      if (/\b(5|five)\s*(?:-|\s)?(?:seconds?|secs?|s)\b/.test(promptLowerForDur)) {
        selectedDuration = 5;
      } else if (/\b(3|three)\s*(?:-|\s)?(?:seconds?|secs?|s)\b/.test(promptLowerForDur)) {
        selectedDuration = 3;
      } else {
        const durMatch = promptLowerForDur.match(/\b(\d+)\s*(?:-|\s)?(?:seconds?|secs?|s)\b/);
        if (durMatch) {
          const parsedSec = parseInt(durMatch[1], 10);
          if (Number.isFinite(parsedSec) && parsedSec > 0) {
            selectedDuration = parsedSec <= 3 ? 3 : 5;
          }
        }
      }
      const selectedAspect = genSettings.videoAspectRatio;
      const selectedQuality = genSettings.videoQuality;
      setThinkingLabel('Generating video...');
      const advanceVideoFloor = (floor: number) => {
        const clampedFloor = Math.max(1, Math.min(99, Math.round(floor)));
        if (clampedFloor > videoProgressFloorRef.current) {
          videoProgressFloorRef.current = clampedFloor;
        }
      };

      try {
        advanceVideoFloor(2);
        const resolvedPrompt = await resolveSpokenPromptIfNeeded();
        let cleanPrompt = resolvedPrompt
          .replace(
            /^(please\s+)?(generate|create|make|render)\s+(a\s+|an\s+)?(\d+\s*(?:-|\s)?(?:second|seconds|sec|s)\s+)?(video|clip|animation)\s*(?:of|about|showing|with)?\s*/i,
            ''
          )
          .trim();
        if (!cleanPrompt) {
          cleanPrompt =
            'ocean waves rolling onto a golden sandy coastline at sunset with seabirds gliding across the sky';
        }

        const framingText =
          selectedAspect === '9:16'
            ? `Cinematic real-world ${selectedDuration}-second vertical 9:16 live-action video of`
            : selectedAspect === '1:1'
            ? `Cinematic real-world ${selectedDuration}-second 1:1 live-action video of`
            : `Cinematic real-world ${selectedDuration}-second 16:9 widescreen live-action video of`;
        const qualityCue =
          selectedQuality === '1080p'
            ? 'ultra-crisp 1080p full HD cinema clarity'
            : selectedQuality === '480p'
            ? 'clean 480p cinema clarity'
            : 'crisp 720p HD cinema clarity';
        const wanPrompt = `${framingText} ${cleanPrompt}, fluid natural 3D motion across the full ${selectedDuration}-second sequence, continuous smooth movement, realistic physics, authentic 35mm cinema lighting, ${qualityCue}, sharp optical focus.`;
        const wanNeg =
          'static, blurred details, subtitles, paintings, still picture, worst quality, low quality, ugly, deformed, camera zoom, ken burns effect, watermark, text, signature';

        let finalVideoUrl: string | null = null;
        let serverMastered = false;
        let browserRecordedConformed = false;

        // Fetch raw clip URL from a Gradio Space via SSE (safe to race in parallel; mastering happens only on winner)
        const fetchRawSpaceVideo = async (
          spaceBase: string,
          endpoint: string,
          payloadData: unknown[],
          sseStartPct: number,
          sseEndPct: number,
          hardTimeoutMs: number = 36000
        ): Promise<{ rawUrl: string | null; quotaExceeded: boolean }> => {
          try {
            const postRes = await fetch(`${spaceBase}/gradio_api/call${endpoint}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ data: payloadData }),
              signal: AbortSignal.timeout(12000),
            });
            if (!postRes.ok) {
              const errBody = await postRes.text().catch(() => '');
              return {
                rawUrl: null,
                quotaExceeded:
                  postRes.status === 429 ||
                  /ZeroGPU quota|exceeded your.*quota|quota|limit/i.test(errBody),
              };
            }
            const postJson = await postRes.json();
            const eventId = postJson?.event_id;
            if (!eventId) return { rawUrl: null, quotaExceeded: false };

            const sseCtrl = new AbortController();
            const sseHardTimeout = setTimeout(() => sseCtrl.abort(), hardTimeoutMs);
            let sawActiveProgress = false;
            const initialActivityTimeout = setTimeout(() => {
              if (!sawActiveProgress) sseCtrl.abort();
            }, 13000);

            const sseRes = await fetch(`${spaceBase}/gradio_api/call${endpoint}/${eventId}`, {
              signal: sseCtrl.signal,
            });
            if (!sseRes.ok || !sseRes.body) {
              clearTimeout(sseHardTimeout);
              clearTimeout(initialActivityTimeout);
              return {
                rawUrl: null,
                quotaExceeded: sseRes.status === 429,
              };
            }

            const reader = sseRes.body.getReader();
            const decoder = new TextDecoder();
            let sseText = '';
            let stepRatio = 0.06;

            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = decoder.decode(value, { stream: true });
                sseText += chunk;
                if (
                  chunk.includes('"index"') ||
                  chunk.includes('generating') ||
                  chunk.includes('heartbeat') ||
                  chunk.includes('process_starts') ||
                  chunk.includes('estimation') ||
                  chunk.includes('data:') ||
                  chunk.includes('event: complete')
                ) {
                  sawActiveProgress = true;
                }

                const idxMatch = chunk.match(/"index":\s*(\d+)\s*,\s*"length":\s*(\d+)/);
                if (idxMatch) {
                  const stepIdx = Number(idxMatch[1]);
                  const stepLen = Math.max(1, Number(idxMatch[2]));
                  stepRatio = Math.max(stepRatio, Math.min(0.97, (stepIdx + 1) / stepLen));
                  const mapped = Math.round(sseStartPct + stepRatio * (sseEndPct - sseStartPct));
                  advanceVideoFloor(mapped);
                } else if (
                  chunk.includes('heartbeat') ||
                  chunk.includes('generating') ||
                  chunk.includes('process_starts')
                ) {
                  stepRatio = Math.min(0.92, stepRatio + 0.08);
                  const mapped = Math.round(sseStartPct + stepRatio * (sseEndPct - sseStartPct));
                  advanceVideoFloor(mapped);
                }

                if (sseText.includes('event: error')) {
                  try {
                    await reader.cancel();
                  } catch {}
                  return {
                    rawUrl: null,
                    quotaExceeded: /ZeroGPU quota|exceeded your.*quota|runs limit|quota/i.test(sseText),
                  };
                }
              }
            } finally {
              clearTimeout(sseHardTimeout);
              clearTimeout(initialActivityTimeout);
            }

            const urlMatch = sseText.match(/"url":\s*"([^"]+\.(?:mp4|webm|mov)[^"]*)"/i);
            const pathMatch = sseText.match(/"path":\s*"([^"]+\.(?:mp4|webm|mov))"/i);
            const rawVideoUrl = urlMatch?.[1]
              ? urlMatch[1].startsWith('http')
                ? urlMatch[1]
                : `${spaceBase}/gradio_api/file=${urlMatch[1]}`
              : pathMatch?.[1]
              ? `${spaceBase}/gradio_api/file=${pathMatch[1]}`
              : null;

            return {
              rawUrl: rawVideoUrl,
              quotaExceeded:
                !rawVideoUrl && /ZeroGPU quota|exceeded your.*quota|quota/i.test(sseText),
            };
          } catch {
            return { rawUrl: null, quotaExceeded: false };
          }
        };

        const masterWinningRawVideo = async (
          rawVideoUrl: string
        ): Promise<{ url: string; mastered: boolean }> => {
          try {
            advanceVideoFloor(82);
            const masterRes = await fetch('/api/master-wan-video', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                rawVideoUrl,
                duration: selectedDuration,
                aspectRatio: selectedAspect,
                quality: selectedQuality,
              }),
              signal: AbortSignal.timeout(12000),
            });
            if (!masterRes.ok) return { url: rawVideoUrl, mastered: false };
            const masterJson = await masterRes.json();
            if (masterJson?.videoUrl) {
              return {
                url: masterJson.videoUrl,
                mastered: Boolean(masterJson?.mastered),
              };
            }

            let masterJobId = masterJson?.jobId;
            if (!masterJobId) return { url: rawVideoUrl, mastered: false };

            for (let mPoll = 0; mPoll < 60; mPoll++) {
              await new Promise((r) => setTimeout(r, 850));
              try {
                const mStatusRes = await fetch(`/api/generate-video/status/${masterJobId}`, {
                  signal: AbortSignal.timeout(12000),
                });
                if (!mStatusRes.ok) continue;
                const mStatusJson = await mStatusRes.json();
                if (typeof mStatusJson?.nextJobId === 'string' && mStatusJson.nextJobId) {
                  masterJobId = mStatusJson.nextJobId;
                }
                if (typeof mStatusJson?.progress === 'number') {
                  advanceVideoFloor(mStatusJson.progress);
                }
                if (mStatusJson?.status === 'completed' && mStatusJson?.videoUrl) {
                  return {
                    url: mStatusJson.videoUrl,
                    mastered: Boolean(mStatusJson?.mastered),
                  };
                }
                if (mStatusJson?.status === 'failed') break;
              } catch {
                // Continue polling on transient network hiccup
              }
            }
          } catch {}
          return { url: rawVideoUrl, mastered: false };
        };

        const [w1W, w1H] =
          selectedAspect === '9:16'
            ? [480, 832]
            : selectedAspect === '1:1'
            ? [640, 640]
            : [832, 480];
        const [ltxH, ltxW] =
          selectedAspect === '9:16'
            ? [768, 512]
            : selectedAspect === '1:1'
            ? [512, 512]
            : [512, 768];
        const [ltxDistH, ltxDistW] =
          selectedAspect === '9:16'
            ? [704, 512]
            : selectedAspect === '1:1'
            ? [512, 512]
            : [512, 704];

        // 1. Server-authenticated Text-to-Video first (HF Inference Providers / Gemini Veo / fast server edge)
        try {
          const startRes = await fetch('/api/generate-video', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prompt: cleanPrompt,
              duration: selectedDuration,
              aspectRatio: selectedAspect,
              quality: selectedQuality,
              ...(genSettings.colabGpuUrl?.trim() ? { colabGpuUrl: genSettings.colabGpuUrl.trim() } : {}),
            }),
            signal: makeRequestSignal(reqController, 30000),
          });
          if (isCancelled()) return;

          if (startRes.ok) {
            const startData = await startRes.json();
            if (isCancelled()) return;
            if (startData?.videoUrl) {
              finalVideoUrl = startData.videoUrl;
              serverMastered = Boolean(startData?.mastered);
            } else {
              let activeJobId = startData?.jobId;
              let consecutiveServerErrors = 0;
              const maxPolls = startData?.colabActive ? 185 : 55;
              for (let pollIdx = 0; activeJobId && !finalVideoUrl && pollIdx < maxPolls; pollIdx++) {
                if (isCancelled()) return;
                await new Promise((r) => setTimeout(r, 900));
                if (isCancelled()) return;
                try {
                  const pollRes = await fetch(`/api/generate-video/status/${activeJobId}`, {
                    signal: makeRequestSignal(reqController, 26000),
                  });
                  if (isCancelled()) return;
                  if (!pollRes.ok) {
                    if (pollRes.status === 404 || pollRes.status === 504) break;
                    consecutiveServerErrors += 1;
                    if (consecutiveServerErrors >= 2) break;
                    continue;
                  }
                  consecutiveServerErrors = 0;
                  const pollData = await pollRes.json();
                  if (typeof pollData?.nextJobId === 'string' && pollData.nextJobId) {
                    activeJobId = pollData.nextJobId;
                  }
                  if (typeof pollData?.progress === 'number') {
                    advanceVideoFloor(pollData.progress);
                  }
                  if (pollData?.status === 'completed' && pollData?.videoUrl) {
                    finalVideoUrl = pollData.videoUrl;
                    serverMastered = Boolean(pollData?.mastered);
                    break;
                  }
                  if (pollData?.quotaLimited || pollData?.status === 'failed') {
                    break;
                  }
                } catch {
                  if (isCancelled()) return;
                  consecutiveServerErrors += 1;
                  if (consecutiveServerErrors >= 2) break;
                }
              }
            }
          }
        } catch {
          if (isCancelled()) return;
          // Fall back cleanly to browser-edge parallel races below
        }

        if (isCancelled()) return;

        // 2. Parallel browser-edge Wave 1 & Wave 2 races across verified Text-to-Video Spaces
        if (!finalVideoUrl) {
          const upsamplerAspect =
            selectedAspect === '9:16'
              ? '9:16 (480x832)'
              : selectedAspect === '1:1'
              ? '1:1 (640x640)'
              : '16:9 (832x480)';
          const [wan5bH, wan5bW] =
            selectedAspect === '9:16'
              ? [896, 512]
              : selectedAspect === '1:1'
              ? [768, 768]
              : [512, 896];

          const hfDur = selectedDuration <= 3 ? 3 : 5;
          const ltx25H = selectedAspect === '9:16' ? 832 : 512;
          const ltx25W = selectedAspect === '9:16' ? 512 : selectedAspect === '1:1' ? 512 : 832;

          const orderedTiers: Array<{
            baseUrl: string;
            endpoint: string;
            payload: unknown[];
            startPct: number;
            timeoutMs: number;
            isCpu?: boolean;
          }> = [
            {
              baseUrl: 'https://upsampler-ltx-2-5.hf.space',
              endpoint: '/generate_video',
              payload: [
                wanPrompt,
                null,
                ltx25H,
                ltx25W,
                hfDur,
                Math.floor(Math.random() * 2147483647),
                'conv',
                false,
                true,
                true,
              ],
              startPct: 14,
              timeoutMs: 45000,
            },
            {
              baseUrl: 'https://upsampler-ltx-video.hf.space',
              endpoint: '/generate_video',
              payload: [
                null,
                wanPrompt,
                hfDur,
                false,
                Math.floor(Math.random() * 2147483647),
                true,
                ltxH,
                ltxW,
              ],
              startPct: 18,
              timeoutMs: 45000,
            },
            {
              baseUrl: 'https://mediasynthesismuseum-modelscope-text-to-video.hf.space',
              endpoint: '/generate',
              payload: [wanPrompt, -1, selectedDuration <= 3 ? 20 : 24, 20],
              startPct: 22,
              timeoutMs: 38000,
            },
            {
              baseUrl: 'https://werecooking-ltx-2-3-cpu.hf.space',
              endpoint: '/generate',
              payload: [
                wanPrompt,
                null,
                [],
                0.6,
                false,
                selectedDuration <= 3 ? 2 : 3,
                6,
                -1,
              ],
              startPct: 25,
              timeoutMs: 32000,
              isCpu: true,
            },
            {
              baseUrl: 'https://lightricks-ltx-2-5.hf.space',
              endpoint: '/run',
              payload: [
                wanPrompt,
                null,
                ltx25H,
                ltx25W,
                hfDur,
                Math.floor(Math.random() * 2147483647),
                'conv',
                false,
                true,
                true,
              ],
              startPct: 28,
              timeoutMs: 45000,
            },
            {
              baseUrl: 'https://upsampler-wan-2-2-14b-text-to-video.hf.space',
              endpoint: '/generate_video',
              payload: [
                wanPrompt,
                upsamplerAspect,
                4,
                wanNeg,
                hfDur,
                1,
                1,
                Math.floor(Math.random() * 2147483647),
                true,
              ],
              startPct: 30,
              timeoutMs: 45000,
            },
            {
              baseUrl: 'https://upsampler-wan-2-2-5b-video.hf.space',
              endpoint: '/generate_video',
              payload: [
                null,
                wanPrompt,
                wan5bH,
                wan5bW,
                wanNeg,
                hfDur,
                0.0,
                4,
                Math.floor(Math.random() * 2147483647),
                true,
              ],
              startPct: 32,
              timeoutMs: 45000,
            },
            {
              baseUrl: 'https://deeprat-ltx-video-zerogpu-optimized.hf.space',
              endpoint: '/text_to_video',
              payload: [
                wanPrompt,
                wanNeg,
                null,
                null,
                ltxDistH,
                ltxDistW,
                'text-to-video',
                hfDur,
                9,
                Math.floor(Math.random() * 2147483647),
                true,
                1.0,
                true,
                false,
              ],
              startPct: 34,
              timeoutMs: 42000,
            },
            {
              baseUrl: 'https://alexnasa-ltx-2-turbo.hf.space',
              endpoint: '/generate_video',
              payload: [
                null,
                null,
                wanPrompt,
                null,
                'Text-to-Video',
                false,
                Math.floor(Math.random() * 2147483647),
                true,
                ltxH,
                ltxW,
                'No LoRA',
                null,
              ],
              startPct: 36,
              timeoutMs: 42000,
            },
            {
              baseUrl: 'https://numanajmal0-wan-video-api.hf.space',
              endpoint: '/generate',
              payload: ['wan-base', wanPrompt, wanNeg, w1W, w1H, 49, 18, 5, -1, 1, null],
              startPct: 38,
              timeoutMs: 42000,
            },
          ];

          // Run sequentially (1 Space at a time) so we never trip ZeroGPU runs limit on the user's IP
          let winningRawUrl: string | null = null;
          let zeroGpuQuotaHits = 0;
          for (const tier of orderedTiers) {
            if (isCancelled()) return;
            if (zeroGpuQuotaHits >= 2 && !tier.isCpu) continue;
            const res = await fetchRawSpaceVideo(
              tier.baseUrl,
              tier.endpoint,
              tier.payload,
              tier.startPct,
              81,
              tier.timeoutMs
            );
            if (res.rawUrl) {
              winningRawUrl = res.rawUrl;
              break;
            }
            if (res.quotaExceeded && !tier.isCpu) {
              zeroGpuQuotaHits += 1;
            }
          }

          if (winningRawUrl) {
            const mastered = await masterWinningRawVideo(winningRawUrl);
            finalVideoUrl = mastered.url;
            serverMastered = mastered.mastered;
          }
        }

        // 3. Always-available non-ZeroGPU AI Multi-Keyframe Motion fallback if all remote GPU Spaces are quota-exhausted
        if (!finalVideoUrl) {
          const fallbackVideoUrl = await generateMultiKeyframeMotionVideoInBrowser(
            cleanPrompt,
            selectedDuration,
            selectedAspect,
            selectedQuality,
            advanceVideoFloor
          );
          if (fallbackVideoUrl) {
            finalVideoUrl = fallbackVideoUrl;
            serverMastered = true;
            browserRecordedConformed = true;
          }
        }

        if (isCancelled()) return;

        if (finalVideoUrl) {
          advanceVideoFloor(86);
          if (browserRecordedConformed) {
            videoBlobUrlsRef.current[finalVideoUrl] = finalVideoUrl;
            setVideoBlobUrls((prev) => ({ ...prev, [finalVideoUrl!]: finalVideoUrl! }));
          } else {
            const conformedBlobUrl = await Promise.race([
              conformVideoToSettingsInBrowser(
                finalVideoUrl,
                selectedDuration,
                selectedAspect,
                selectedQuality,
                serverMastered,
                (pct) => advanceVideoFloor(pct)
              ).catch(() => null),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 18000)),
            ]);
            if (isCancelled()) return;
            if (conformedBlobUrl) {
              videoBlobUrlsRef.current[finalVideoUrl] = conformedBlobUrl;
              setVideoBlobUrls((prev) => ({ ...prev, [finalVideoUrl!]: conformedBlobUrl }));
            } else {
              await Promise.race([
                preloadVideoInMemory(finalVideoUrl),
                new Promise<void>((resolve) => setTimeout(resolve, 6000)),
              ]);
            }
          }

          if (isCancelled()) return;
          advanceVideoFloor(99);
          setVideoProgress((prev) => Math.max(prev, 99));
          videoProgressFloorRef.current = 100;
          setVideoProgress(100);
          await new Promise((r) => setTimeout(r, 180));
          if (isCancelled()) return;

          recordTokenUsage(VIDEO_TOKEN_COST);
          const finalHistory: Message[] = [
            ...newHistory,
            {
              role: 'assistant',
              content: '',
              generatedVideo: {
                url: finalVideoUrl,
                prompt: cleanPrompt,
                duration: selectedDuration,
                aspectRatio: selectedAspect,
                quality: selectedQuality,
              },
            },
          ];
          setMessages(finalHistory);
          syncSession(currentSessionId, finalHistory);
          return;
        }

        const busyHistory: Message[] = [
          ...newHistory,
          {
            role: 'assistant',
            content: 'Video generation servers are currently busy. Please try again in a moment.',
          },
        ];
        setMessages(busyHistory);
        syncSession(currentSessionId, busyHistory);
      } catch (_vErr) {
        if (isCancelled()) return;
        const busyHistory: Message[] = [
          ...newHistory,
          {
            role: 'assistant',
            content: 'Video generation servers are currently busy. Please try again in a moment.',
          },
        ];
        setMessages(busyHistory);
        syncSession(currentSessionId, busyHistory);
      } finally {
        if (activeGenRunIdRef.current === runId) {
          setIsThinking(false);
          setPendingMode(null);
          setVideoProgress(0);
          videoProgressFloorRef.current = 0;
          videoTickCountRef.current = 0;
          setThinkingLabel('Thinking...');
        }
      }
      return;
    }

    // Chat & Multi-Format File Generation (unlimited)
    const chatPlan = buildThinkingPlan(userPrompt || resolvedVoiceText, {
      mode: 'chat',
      hasMedia: currentAttachments.some((a) => a.type !== 'audio'),
      hasVoice: Boolean(currentVoice),
    });
    setThinkingLabel(chatPlan.activeLabel);
    try {
      const payloadAttachments: Array<{
        name: string;
        mimeType: string;
        data: string;
        kind?: string;
        transcriptHint?: string;
      }> = [];

      for (const a of currentAttachments) {
        if (a.type === 'video') {
          if (a.frames && a.frames.length > 0) {
            for (const frame of a.frames) {
              payloadAttachments.push({
                name: `${a.name} (${frame.timeSec.toFixed(1)}s)`,
                kind: 'video-frame',
                mimeType: frame.mimeType,
                data: frame.data,
              });
            }
          }
          if (a.base64Data && a.base64Data.length < 3_600_000) {
            payloadAttachments.push({
              name: a.name,
              mimeType: a.mimeType,
              data: a.base64Data,
            });
          }
        } else if (a.base64Data) {
          payloadAttachments.push({
            name: a.name,
            mimeType: a.mimeType,
            data: a.base64Data,
          });
        }
      }

      const voiceHintText = resolvedVoiceText || currentVoice?.speechTranscript || '';
      if (currentVoice && currentVoice.base64Data) {
        payloadAttachments.push({
          name: 'voice-message.webm',
          mimeType: currentVoice.mimeType,
          data: currentVoice.base64Data,
          ...(voiceHintText ? { transcriptHint: voiceHintText } : {}),
        });
      }

      const messagesPayload = newHistory
        .map((m, idx) => ({
          role: m.role,
          content: (
            m.content ||
            m.voiceTranscript ||
            (idx === newHistory.length - 1 ? resolvedVoiceText : '') ||
            ''
          ).trim(),
        }))
        .filter((m, idx, arr) => m.content.length > 0 || idx === arr.length - 1)
        .slice(-8);

      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messages: messagesPayload,
          attachments: payloadAttachments,
        }),
        signal: makeRequestSignal(reqController, 75000),
      });
      if (isCancelled()) return;

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || `Server returned ${response.status}`);
      }
      const data: any = await response.json();
      if (isCancelled()) return;
      const chatTokens =
        typeof data.tokensUsed === 'number' && data.tokensUsed > 0
          ? data.tokensUsed
          : Math.max(
              80,
              Math.ceil(
                ((userPrompt?.length || 40) + String(data.content || '').length) / 4
              )
            );
      recordTokenUsage(chatTokens);

      const updatedUserHistory = [...newHistory];
      if (data.voiceTranscript && updatedUserHistory.length > 0) {
        const lastIdx = updatedUserHistory.length - 1;
        updatedUserHistory[lastIdx] = {
          ...updatedUserHistory[lastIdx],
          voiceTranscript: data.voiceTranscript,
        };
        if (wasNewSession && !text && currentSessionId) {
          handleRenameSession(currentSessionId, String(data.voiceTranscript).trim().slice(0, 36));
        }
      }

      const parsed = extractFileArtifactsFromText(String(data.content || ''), userPrompt || resolvedVoiceText);
      const realThought =
        (typeof data.thought === 'string' ? data.thought.trim() : '') ||
        parsed.thought ||
        '';
      const finalPlan = buildThinkingPlan(userPrompt || resolvedVoiceText, {
        mode: 'chat',
        hasMedia: currentAttachments.some((a) => a.type !== 'audio'),
        hasVoice: Boolean(currentVoice),
        hasFiles: parsed.files.length > 0,
      });
      const mergedSteps = Array.from(
        new Set([...finalPlan.steps, ...parsed.steps.filter((s) => s.trim().length > 0)])
      );
      const assistantMessage: Message = {
        role: 'assistant',
        content: parsed.cleanText || String(data.content || ''),
        ...(parsed.files.length > 0 ? { generatedFiles: parsed.files } : {}),
        ...(realThought ? { thought: realThought } : {}),
        steps: mergedSteps,
        stepSummary: parsed.files.length > 0 && parsed.stepSummary ? parsed.stepSummary : finalPlan.summaryLabel,
      };

      const finalHistory: Message[] = [...updatedUserHistory, assistantMessage];
      setAnimatedMessageIdx(updatedUserHistory.length);
      setMessages(finalHistory);
      syncSession(currentSessionId, finalHistory);
    } catch (err: any) {
      if (err?.name === 'AbortError' || isCancelled()) {
        return;
      }
      console.error('AI Error:', err);
      const errorMessage = `**Request failed:** ${err.message || 'Unable to connect to AI service. Please check your network connection.'}`;
      const errHistory: Message[] = [...newHistory, { role: 'assistant', content: errorMessage }];
      setMessages(errHistory);
      syncSession(currentSessionId, errHistory);
    } finally {
      if (activeGenRunIdRef.current === runId) {
        setIsThinking(false);
        setPendingMode(null);
      }
    }
  };

  const handleMessageFeedback = (msgIdx: number, val: 'up' | 'down') => {
    setMessages((prev) => {
      const next = prev.map((m, i) =>
        i === msgIdx ? { ...m, feedback: m.feedback === val ? null : val } : m
      );
      if (activeSessionId) {
        syncSession(activeSessionId, next);
      }
      return next;
    });
  };

  const handleRegenerateMessage = (assistantIdx: number) => {
    if (isThinking) return;
    let promptText = '';
    for (let i = assistantIdx - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        promptText = (messages[i].content || messages[i].voiceTranscript || '').trim();
        break;
      }
    }
    if (!promptText) return;
    const trimmedHistory = messages.slice(0, assistantIdx);
    handleSend(promptText, trimmedHistory);
  };

  const hasContent =
    !isRecording &&
    (inputText.trim().length > 0 || attachedFiles.length > 0 || Boolean(recordedVoice));

  const effectiveAllowance: UserTokenAllowance | null = currentUser?.email
    ? tokenAllowance || loadOrCreateUserAllowance(currentUser.email)
    : null;
  const isTokenLimitReached = Boolean(
    effectiveAllowance &&
      effectiveAllowance.resetAt > nowTick &&
      effectiveAllowance.usedTokens >= DAILY_TOKEN_LIMIT
  );
  const usageRatio = effectiveAllowance
    ? Math.min(1, Math.max(0, effectiveAllowance.usedTokens / DAILY_TOKEN_LIMIT))
    : 0;
  const usagePercentSvg = Number((usageRatio * 100).toFixed(2));
  const usagePercentDisplay = Math.round(usageRatio * 100);

  // Clean unified placeholder text (mode selector removed)
  const getPlaceholderText = () => {
    if (isRecording) return 'Recording voice...';
    if (recordedVoice) return 'Add an optional message or tap the arrow to send voice...';
    return 'Ask anything, or request photos, videos, or files...';
  };

  return (
    <MotionConfig reducedMotion="user">
    <div className="relative h-full min-h-full max-h-full w-full text-[#e3e3e3] flex flex-col overflow-x-hidden overflow-y-hidden bg-[#191919] overscroll-none">
      {/* Main Content — full browser width */}
      <div className="w-full flex-1 flex flex-col justify-between min-h-0 overflow-hidden relative">
          
          {/* Top Header */}
          <motion.header
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="w-full flex items-center justify-between px-4 sm:px-6 lg:px-8 pt-3.5 pb-2.5 border-b border-white/[0.06] z-30 shrink-0 relative bg-[#191919] touch-none"
          >
            <div className="relative flex items-center gap-2.5 sm:gap-3.5 min-w-0">
              <motion.button 
                id="toggle-sidebar-btn"
                whileTap={{ scale: 0.92 }}
                onClick={() => {
                  setShowUploadMenu(false);
                  setIsSidebarOpen((prev) => !prev);
                }}
                className="w-8 h-8 flex items-center justify-center rounded-full neutral-btn shadow-sm cursor-pointer hover:bg-white/10 transition shrink-0"
                title={isSidebarOpen ? "Close menu" : "Open menu"}
                aria-label={isSidebarOpen ? "Close menu" : "Open menu"}
              >
                <Menu className="w-[18px] h-[18px]" strokeWidth={1.85} />
              </motion.button>

              {/* Full-Height Slide-Over Drawer */}
              <HistorySidebar
                isOpen={isSidebarOpen}
                onToggle={() => setIsSidebarOpen((prev) => !prev)}
                onClose={() => setIsSidebarOpen(false)}
                sessions={sessions}
                activeSessionId={activeSessionId}
                onSelectSession={handleSelectSession}
                onNewChat={handleNewChat}
                onRenameSession={handleRenameSession}
                onDeleteSession={handleDeleteSession}
                onOpenSettings={() => {
                  if (currentUser?.email) {
                    setNowTick(Date.now());
                    setTokenAllowance(loadOrCreateUserAllowance(currentUser.email));
                  }
                  setProfileInitialSubView('settings');
                  setShowProfileModal(true);
                }}
                currentUser={currentUser}
              />

              <AnimatePresence mode="wait">
                {activeSessionId && (
                  <motion.span
                    key={activeSessionId}
                    initial={{ opacity: 0, x: -6 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: -6 }}
                    transition={{ duration: 0.18 }}
                    className="text-[13px] text-gray-400 truncate max-w-[130px] sm:max-w-[260px] hidden md:inline"
                  >
                    {sessions.find((s) => s.id === activeSessionId)?.title || ''}
                  </motion.span>
                )}
              </AnimatePresence>
            </div>

          {/* User Profile (when logged in) or Login Action */}
          <div className="relative flex items-center gap-2">
            {!currentUser ? (
              <motion.button
                id="open-login-btn"
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.95 }}
                onClick={() => setShowLoginModal(true)}
                className="h-8 px-3.5 neutral-btn text-[12px] font-medium rounded-full flex items-center shadow-sm cursor-pointer hover:bg-[#3e3e3e] transition"
              >
                <span>Log in</span>
              </motion.button>
            ) : (
              <motion.button
                id="user-profile-btn"
                type="button"
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.96 }}
                onClick={() => {
                  setShowUploadMenu(false);
                  setIsSidebarOpen(false);
                  if (currentUser?.email) {
                    setNowTick(Date.now());
                    setTokenAllowance(loadOrCreateUserAllowance(currentUser.email));
                  }
                  setProfileInitialSubView('account');
                  setShowProfileModal(true);
                }}
                className="h-8 pl-1 pr-2 rounded-full bg-[#323232] hover:bg-[#3e3e3e] border border-white/10 hover:border-white/20 flex items-center gap-1.5 shadow-sm cursor-pointer transition select-none"
                title={`${currentUser.name} - View profile`}
                aria-label="View profile"
              >
                {currentUser.avatarUrl?.trim() ? (
                  <img
                    src={currentUser.avatarUrl.trim()}
                    alt={currentUser.name}
                    referrerPolicy="no-referrer"
                    className="w-6 h-6 rounded-full object-cover border border-white/20"
                  />
                ) : (
                  <div className="w-6 h-6 rounded-full bg-gradient-to-tr from-[#464646] to-[#323232] border border-white/20 flex items-center justify-center text-[11px] font-semibold text-white">
                    {(currentUser.name || currentUser.email || 'U').trim().charAt(0).toUpperCase()}
                  </div>
                )}
                <span className="text-[12px] font-medium text-gray-200 truncate max-w-[80px] sm:max-w-[120px] hidden sm:inline">
                  {currentUser.name}
                </span>
              </motion.button>
            )}
          </div>
        </motion.header>

        {/* Chat Canvas */}
        <div
          id="chat-canvas"
          ref={chatCanvasRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
            setShowScrollDownBtn(distanceFromBottom > 120);
          }}
          className={`flex-1 min-h-0 w-full px-4 sm:px-6 lg:px-10 py-4 flex flex-col z-10 relative ${
            isLiveVoiceActive || (messages.length === 0 && !isThinking)
              ? 'overflow-hidden touch-none'
              : 'overflow-y-auto overflow-x-hidden overscroll-y-contain touch-pan-y'
          }`}
        >
          {isLiveVoiceActive ? null : messages.length === 0 && !isThinking ? (
              <motion.div
                key={currentScope || 'guest'}
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.36, ease: [0.16, 1, 0.3, 1] }}
                className="flex-1 min-h-0 flex flex-col items-center justify-center text-center px-4 select-none my-auto relative w-full max-w-5xl mx-auto touch-none"
                id="empty-state"
              >
                <div className="relative mb-5 flex items-center justify-center">
                  <div
                    className="absolute w-24 h-24 rounded-full bg-gradient-to-tr from-sky-500/20 via-emerald-400/15 to-fuchsia-500/20 blur-xl ambient-aura pointer-events-none"
                    aria-hidden="true"
                  />
                  <img
                    src="/logo-icon.svg"
                    alt="BloopX Emblem"
                    className="w-12 h-12 sm:w-14 sm:h-14 object-contain relative z-10 ambient-float drop-shadow-lg"
                  />
                </div>
                <motion.h1
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: 0.08, duration: 0.38, ease: [0.16, 1, 0.3, 1] }}
                  className="hero-greeting text-[26px] sm:text-3xl md:text-[40px] text-[#e8eaed] leading-[1.2] max-w-3xl break-words"
                >
                  {(() => {
                    if (!currentUser) return 'Ready to build?';
                    const rawName = (
                      currentUser.name ||
                      currentUser.email?.split('@')[0] ||
                      ''
                    ).trim();
                    const firstWord = rawName.split(/\s+/)[0] || '';
                    if (!firstWord) return 'Ready to build?';
                    const firstName = firstWord.charAt(0).toUpperCase() + firstWord.slice(1);
                    return `Hey ${firstName}, ready to build?`;
                  })()}
                </motion.h1>
              </motion.div>
          ) : (
            <div className="space-y-6 w-full max-w-4xl mx-auto flex-1 pb-2">
              <AnimatePresence initial={false}>
              {messages.map((msg, idx) => (
                <motion.div
                  key={`${activeSessionId || 'active'}-${idx}`}
                  initial={{
                    opacity: 0,
                    y: 12,
                    scale: msg.role === 'user' ? 0.97 : 0.99,
                  }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
                  className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'} w-full`}
                >
                  {msg.role === 'user' ? (
                    <div className="max-w-[85%] sm:max-w-[75%] flex flex-col items-end gap-1.5">
                      {msg.attachments && msg.attachments.length > 0 && (
                        <div className="flex flex-wrap justify-end gap-1.5">
                          {msg.attachments.map((att, aIdx) =>
                            att.type === 'audio' ? (
                              <VoiceAudioPlayer
                                key={aIdx}
                                src={att.previewUrl}
                                durationSeconds={att.durationSeconds}
                              />
                            ) : (
                              <div
                                key={aIdx}
                                className="flex items-center gap-2 rounded-xl bg-[#222327] border border-white/[0.1] p-1 pr-2.5 max-w-[230px] shadow-sm"
                              >
                                {att.type === 'image' && att.previewUrl?.trim() ? (
                                  <img
                                    src={att.previewUrl.trim()}
                                    alt={att.name}
                                    className="w-8 h-8 rounded-lg object-cover bg-black/40 shrink-0"
                                  />
                                ) : att.type === 'image' ? (
                                  <div className="w-8 h-8 rounded-lg bg-sky-500/15 text-sky-300 flex items-center justify-center shrink-0">
                                    <ImageIcon className="w-4 h-4" strokeWidth={1.75} />
                                  </div>
                                ) : (
                                  <div className="w-8 h-8 rounded-lg bg-emerald-500/15 text-emerald-400 flex items-center justify-center shrink-0">
                                    <VideoIcon className="w-4 h-4" strokeWidth={1.75} />
                                  </div>
                                )}
                                <div className="min-w-0">
                                  <p className="text-[12px] font-medium text-[#e8eaed] truncate leading-tight">
                                    {att.name}
                                  </p>
                                  <p className="text-[10px] text-[#8e9299] leading-tight capitalize">
                                    {att.type}
                                  </p>
                                </div>
                              </div>
                            )
                          )}
                        </div>
                      )}
                      {msg.content && (
                        <div className="w-fit max-w-full chat-message-font bg-[#1b365d] text-[#f3f6fc] px-3.5 py-2 rounded-[18px] text-[14.5px] leading-snug break-words border border-[#2c4d7c]/45 shadow-sm whitespace-pre-wrap">
                          {msg.content}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="max-w-full w-full ai-output text-[#eceeef] px-1 py-0.5 text-[15.5px]">
                      {msg.generatedVideo ? (
                        <motion.div
                          initial={{ opacity: 0, scale: 0.97 }}
                          animate={{ opacity: 1, scale: 1 }}
                          transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
                          className={`w-full ${
                            msg.generatedVideo.aspectRatio === '9:16'
                              ? 'max-w-[300px]'
                              : msg.generatedVideo.aspectRatio === '1:1'
                              ? 'max-w-lg'
                              : 'max-w-2xl'
                          }`}
                        >
                          <div className="rounded-[24px] overflow-hidden border border-white/[0.08] bg-[#252525] shadow-2xl group">
                            <div
                              className={`relative overflow-hidden bg-black flex items-center justify-center ${
                                msg.generatedVideo.aspectRatio === '9:16'
                                  ? 'aspect-[9/16]'
                                  : msg.generatedVideo.aspectRatio === '1:1'
                                  ? 'aspect-square'
                                  : 'aspect-video'
                              }`}
                            >
                              {(() => {
                                const resolvedVideoSrc = (
                                  videoBlobUrls[msg.generatedVideo!.url] ||
                                  msg.generatedVideo!.url ||
                                  ''
                                ).trim();
                                return resolvedVideoSrc ? (
                                  <video
                                    src={resolvedVideoSrc}
                                    controls
                                    muted
                                    playsInline
                                    autoPlay
                                    preload="auto"
                                    onLoadedMetadata={(e) => {
                                      const v = e.currentTarget;
                                      if (v.duration === Infinity || !Number.isFinite(v.duration)) {
                                        const onFix = () => {
                                          v.removeEventListener('timeupdate', onFix);
                                          try {
                                            v.currentTime = 0;
                                          } catch {}
                                        };
                                        v.addEventListener('timeupdate', onFix);
                                        try {
                                          v.currentTime = 1e101;
                                        } catch {}
                                      }
                                    }}
                                    className="w-full h-full object-cover bg-black"
                                  />
                                ) : (
                                  <div className="flex flex-col items-center justify-center gap-2 text-gray-400 p-6 text-center">
                                    <VideoOff className="w-7 h-7 text-gray-500" strokeWidth={1.75} />
                                    <span className="text-xs">Video preview unavailable from this saved session</span>
                                  </div>
                                );
                              })()}

                              {/* Download Icon on Top-Right / Hover */}
                              {Boolean((videoBlobUrls[msg.generatedVideo.url] || msg.generatedVideo.url || '').trim()) && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    downloadVideo(msg.generatedVideo!.url, `video-${idx + 1}.mp4`);
                                  }}
                                  className="absolute top-3 right-3 w-9 h-9 rounded-full bg-black/85 hover:bg-black text-white flex items-center justify-center shadow-lg transition-all duration-200 cursor-pointer z-20 outline-none opacity-0 group-hover:opacity-100 scale-95 group-hover:scale-100"
                                  title="Download video"
                                >
                                  <Download className="w-[18px] h-[18px]" strokeWidth={1.85} />
                                </button>
                              )}
                            </div>
                          </div>
                        </motion.div>
                      ) : msg.generatedPhoto ? (
                        <motion.div
                          initial={{ opacity: 0, scale: 0.97 }}
                          animate={{ opacity: 1, scale: 1 }}
                          transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
                          className={`w-full ${
                            msg.generatedPhoto.aspectRatio === '9:16'
                              ? 'max-w-[300px]'
                              : msg.generatedPhoto.aspectRatio === '3:4'
                              ? 'max-w-[360px]'
                              : msg.generatedPhoto.aspectRatio === '16:9'
                              ? 'max-w-2xl'
                              : 'max-w-lg'
                          }`}
                        >
                          <div className="rounded-[24px] overflow-hidden border border-white/[0.08] bg-[#252525] shadow-xl">
                            <div
                              className={`relative overflow-hidden bg-[#1e1e1e] flex items-center justify-center cursor-pointer group select-none ${
                                msg.generatedPhoto.aspectRatio === '9:16'
                                  ? 'aspect-[9/16]'
                                  : msg.generatedPhoto.aspectRatio === '3:4'
                                  ? 'aspect-[3/4]'
                                  : msg.generatedPhoto.aspectRatio === '4:3'
                                  ? 'aspect-[4/3]'
                                  : msg.generatedPhoto.aspectRatio === '16:9'
                                  ? 'aspect-video'
                                  : 'aspect-square'
                              }`}
                              onClick={() => {
                                setActivePhotoIdx((prev) => (prev === idx ? null : idx));
                              }}
                            >
                              {msg.generatedPhoto.url?.trim() ? (
                                <>
                                  <img
                                    src={msg.generatedPhoto.url.trim()}
                                    alt={msg.generatedPhoto.prompt || 'Photo'}
                                    className="w-full h-full object-cover select-none pointer-events-none transition-transform duration-300 group-hover:scale-[1.015]"
                                    loading="eager"
                                    decoding="sync"
                                  />

                                  {/* Download Icon on Under-Right Side */}
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      downloadImage(msg.generatedPhoto!.url, `photo-${idx + 1}.jpg`);
                                    }}
                                    className={`absolute bottom-3 right-3 w-9 h-9 rounded-full bg-black/85 hover:bg-black text-white flex items-center justify-center shadow-lg transition-all duration-200 cursor-pointer z-20 outline-none ${
                                      activePhotoIdx === idx
                                        ? 'opacity-100 scale-100'
                                        : 'opacity-0 group-hover:opacity-100 scale-95 group-hover:scale-100'
                                    }`}
                                    title="Download image"
                                  >
                                    <Download className="w-[18px] h-[18px]" strokeWidth={1.85} />
                                  </button>
                                </>
                              ) : (
                                <div className="flex flex-col items-center justify-center gap-2 text-gray-400 p-6 text-center">
                                  <ImageIcon className="w-7 h-7 text-gray-500" strokeWidth={1.75} />
                                  <span className="text-xs">Photo preview unavailable from this saved session</span>
                                </div>
                              )}
                            </div>
                          </div>
                        </motion.div>
                      ) : (
                        <AssistantMessageContent
                          content={msg.content}
                          generatedFiles={msg.generatedFiles}
                          thought={msg.thought}
                          steps={msg.steps}
                          stepSummary={msg.stepSummary}
                          feedback={msg.feedback}
                          animateReveal={animatedMessageIdx === idx}
                          onFeedback={(val) => handleMessageFeedback(idx, val)}
                          onRegenerate={() => handleRegenerateMessage(idx)}
                        />
                      )}
                    </div>
                  )}
                </motion.div>
              ))}
              </AnimatePresence>

              <AnimatePresence>
              {isThinking && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                  className="flex justify-start w-full px-2 py-1"
                >
                  {pendingMode === 'photo' ? (
                    <div
                      id="photo-creation-placeholder"
                      className={`w-full select-none ${
                        pendingPhotoAspect === '9:16'
                          ? 'max-w-[300px]'
                          : pendingPhotoAspect === '3:4'
                          ? 'max-w-[360px]'
                          : pendingPhotoAspect === '16:9'
                          ? 'max-w-2xl'
                          : 'max-w-lg'
                      }`}
                    >
                      <div className="mb-3">
                        <ClaudeThinkingBlock
                          promptPreview={messages[messages.length - 1]?.content || ''}
                          mode="photo"
                          thinkingLabel={thinkingLabel || 'Creating your image'}
                          hasMedia={Boolean(messages[messages.length - 1]?.attachments?.some((a) => a.type !== 'audio'))}
                          hasVoice={Boolean(messages[messages.length - 1]?.attachments?.some((a) => a.type === 'audio'))}
                        />
                      </div>

                      <div
                        className={`w-full rounded-[24px] media-creation-surface border border-white/[0.06] shadow-2xl ${
                          pendingPhotoAspect === '9:16'
                            ? 'aspect-[9/16]'
                            : pendingPhotoAspect === '3:4'
                            ? 'aspect-[3/4]'
                            : pendingPhotoAspect === '4:3'
                            ? 'aspect-[4/3]'
                            : pendingPhotoAspect === '16:9'
                            ? 'aspect-video'
                            : 'aspect-square'
                        }`}
                      />
                    </div>
                  ) : pendingMode === 'video' ? (
                    <div
                      id="video-creation-placeholder"
                      className={`w-full select-none ${
                        pendingVideoAspect === '9:16'
                          ? 'max-w-[300px]'
                          : pendingVideoAspect === '1:1'
                          ? 'max-w-lg'
                          : 'max-w-2xl'
                      }`}
                    >
                      <div className="mb-3">
                        <ClaudeThinkingBlock
                          promptPreview={messages[messages.length - 1]?.content || ''}
                          mode="video"
                          thinkingLabel={thinkingLabel}
                          hasMedia={Boolean(messages[messages.length - 1]?.attachments?.some((a) => a.type !== 'audio'))}
                          hasVoice={Boolean(messages[messages.length - 1]?.attachments?.some((a) => a.type === 'audio'))}
                          rightAccessory={
                            <span className="text-[13px] font-medium text-[#e3e3e3] tabular-nums shrink-0">
                              {videoProgress}%
                            </span>
                          }
                        />
                      </div>

                      <div
                        className={`w-full rounded-[24px] media-creation-surface border border-white/[0.06] shadow-2xl relative overflow-hidden flex flex-col items-center justify-center ${
                          pendingVideoAspect === '9:16'
                            ? 'aspect-[9/16]'
                            : pendingVideoAspect === '1:1'
                            ? 'aspect-square'
                            : 'aspect-video'
                        }`}
                      >
                        <div className="relative w-16 h-16 flex items-center justify-center">
                          <svg
                            viewBox="0 0 64 64"
                            className="w-full h-full -rotate-90"
                            aria-hidden="true"
                          >
                            <circle
                              cx="32"
                              cy="32"
                              r="27"
                              fill="none"
                              stroke="rgba(255,255,255,0.09)"
                              strokeWidth="3.2"
                            />
                            <circle
                              cx="32"
                              cy="32"
                              r="27"
                              fill="none"
                              stroke="#e3e3e3"
                              strokeWidth="3.2"
                              strokeLinecap="round"
                              strokeDasharray={169.65}
                              strokeDashoffset={Number(
                                (169.65 * (1 - Math.min(100, Math.max(0, videoProgress)) / 100)).toFixed(2)
                              )}
                              className="transition-all duration-300 ease-out"
                            />
                          </svg>
                          <span className="absolute text-[13.5px] font-semibold text-white tabular-nums tracking-tight">
                            {videoProgress}%
                          </span>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <ClaudeThinkingBlock
                      promptPreview={messages[messages.length - 1]?.content || ''}
                      mode={pendingMode || 'chat'}
                      thinkingLabel={thinkingLabel}
                      hasMedia={Boolean(messages[messages.length - 1]?.attachments?.some((a) => a.type !== 'audio'))}
                      hasVoice={Boolean(messages[messages.length - 1]?.attachments?.some((a) => a.type === 'audio'))}
                    />
                  )}
                </motion.div>
              )}
              </AnimatePresence>
            </div>
          )}

          {/* Floating Scroll-to-Bottom Button matching Screenshot 2 */}
          <AnimatePresence>
            {showScrollDownBtn && messages.length > 0 && (
              <motion.button
                type="button"
                initial={{ opacity: 0, scale: 0.85, y: 8 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.85, y: 8 }}
                transition={{ duration: 0.16 }}
                onClick={() => {
                  chatCanvasRef.current?.scrollTo({
                    top: chatCanvasRef.current.scrollHeight,
                    behavior: 'smooth',
                  });
                }}
                className="sticky bottom-2 mx-auto w-9 h-9 rounded-full bg-[#242529]/95 border border-white/15 text-[#e3e3e3] hover:text-white shadow-xl flex items-center justify-center cursor-pointer z-30 backdrop-blur-md"
                aria-label="Scroll to latest message"
              >
                <ArrowDown className="w-[18px] h-[18px]" strokeWidth={1.85} />
              </motion.button>
            )}
          </AnimatePresence>
        </div>

        {/* Hidden Native File Inputs */}
        <input 
          type="file" 
          id="media-file-input" 
          ref={mediaFileInputRef}
          accept="image/*,video/*,audio/*" 
          multiple 
          className="hidden" 
          onChange={(e) => {
            if (e.target.files) handleFilesSelect(e.target.files);
            e.target.value = '';
          }}
        />
        <input 
          type="file" 
          id="doc-file-input" 
          ref={docFileInputRef}
          accept="image/*,video/*,audio/*" 
          multiple 
          className="hidden" 
          onChange={(e) => {
            if (e.target.files) handleFilesSelect(e.target.files);
            e.target.value = '';
          }}
        />

        {/* Prompt Input Container */}
        <div className="relative shrink-0 w-full px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 sm:px-6 sm:pb-5 lg:px-10 z-20 bg-[#191919] overscroll-none">
          <div className="w-full max-w-6xl mx-auto relative">

          {/* Upload Validation Alert */}
          {uploadError && (
            <div className="mb-2.5 px-3 py-2 bg-red-500/10 border border-red-500/30 text-red-200 text-[12px] rounded-xl flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0" strokeWidth={1.75} />
                <span>{uploadError}</span>
              </div>
              <button 
                onClick={() => setUploadError(null)}
                className="text-red-300 hover:text-white text-[11px] underline cursor-pointer shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Microphone Permission Alert */}
          {micError && (
            <div className="mb-2.5 px-3 py-2 bg-amber-500/10 border border-amber-500/30 text-amber-200 text-[12px] rounded-xl flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <MicOff className="w-4 h-4 text-amber-400 shrink-0" strokeWidth={1.75} />
                <span>{micError}</span>
              </div>
              <button 
                onClick={() => setMicError(null)}
                className="text-amber-300 hover:text-white text-[11px] underline cursor-pointer shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}
          
          {/* Upload Menu */}
          <AnimatePresence>
          {showUploadMenu && (
            <motion.div 
              id="upload-menu" 
              initial={{ opacity: 0, y: 6, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 4, scale: 0.97 }}
              transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
              className="absolute left-0 bottom-14 sm:bottom-16 bg-[#1e1f22] rounded-2xl p-1.5 shadow-[0_14px_38px_rgba(0,0,0,0.62)] z-30 w-[238px] border border-white/[0.1] origin-bottom-left space-y-0.5"
            >
              <button 
                id="upload-file-btn" 
                type="button"
                onClick={() => {
                  docFileInputRef.current?.click();
                  setShowUploadMenu(false);
                }}
                className="w-full flex items-center gap-3 px-2.5 py-2.5 hover:bg-white/[0.07] active:bg-white/[0.1] rounded-xl transition-colors text-left cursor-pointer group"
              >
                <span className="w-8 h-8 rounded-lg bg-white/[0.06] group-hover:bg-white/[0.1] text-[#e8eaed] flex items-center justify-center shrink-0 transition-colors">
                  <Paperclip className="w-[16px] h-[16px]" strokeWidth={1.8} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[13.5px] font-medium text-[#f1f3f4] leading-tight">Upload file</p>
                  <p className="text-[11px] text-[#8e9299] leading-tight mt-0.5">Choose from your device</p>
                </div>
              </button>
              <button 
                id="upload-media-btn" 
                type="button"
                onClick={() => {
                  mediaFileInputRef.current?.click();
                  setShowUploadMenu(false);
                }}
                className="w-full flex items-center gap-3 px-2.5 py-2.5 hover:bg-white/[0.07] active:bg-white/[0.1] rounded-xl transition-colors text-left cursor-pointer group"
              >
                <span className="w-8 h-8 rounded-lg bg-sky-500/15 group-hover:bg-sky-500/20 text-sky-300 flex items-center justify-center shrink-0 transition-colors">
                  <ImagePlus className="w-[16px] h-[16px]" strokeWidth={1.8} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[13.5px] font-medium text-[#f1f3f4] leading-tight">Photo & video</p>
                  <p className="text-[11px] text-[#8e9299] leading-tight mt-0.5">Pick images or video clips</p>
                </div>
              </button>
            </motion.div>
          )}
          </AnimatePresence>

          {/* Narrow Rotating Glowing Border Prompt Box */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
            className="rotating-border-wrapper"
          >
            <div className="rotating-conic-glow"></div>
            <div className="rotating-conic-sharp"></div>

            <div 
              className="relative bg-[#212124] rounded-[24px] p-3 sm:p-4 z-20 w-full cursor-text"
              onClick={(e) => {
                const target = e.target as HTMLElement;
                if (!target.closest('button') && !target.closest('#upload-menu')) {
                  textareaRef.current?.focus({ preventScroll: true });
                }
              }}
            >
              
              {/* Live Voice Recording Animation Bar (Max 5:00) */}
              <AnimatePresence>
              {isRecording && (
                <motion.div
                  id="voice-recording-bar"
                  initial={{ opacity: 0, y: 6, scale: 0.98 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 4, scale: 0.98 }}
                  transition={{ duration: 0.18 }}
                  className="mb-3 flex items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-2xl bg-red-500/10 border border-red-500/25 select-none"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="relative flex h-2.5 w-2.5 shrink-0">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75"></span>
                      <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-red-500"></span>
                    </span>
                    <span className="text-[12px] font-medium text-red-200 shrink-0">Recording</span>

                    {/* Animated Waveform Equalizer */}
                    <div className="flex items-center gap-[3px] h-5 px-1.5" aria-hidden="true">
                      <span className="voice-wave-bar w-[3px] h-3 rounded-full bg-red-400 [animation-delay:0ms]"></span>
                      <span className="voice-wave-bar w-[3px] h-5 rounded-full bg-red-400 [animation-delay:110ms]"></span>
                      <span className="voice-wave-bar w-[3px] h-3.5 rounded-full bg-red-300 [animation-delay:220ms]"></span>
                      <span className="voice-wave-bar w-[3px] h-5 rounded-full bg-red-400 [animation-delay:330ms]"></span>
                      <span className="voice-wave-bar w-[3px] h-2.5 rounded-full bg-red-300 [animation-delay:160ms]"></span>
                      <span className="voice-wave-bar w-[3px] h-4 rounded-full bg-red-400 [animation-delay:280ms]"></span>
                      <span className="voice-wave-bar w-[3px] h-5 rounded-full bg-red-300 [animation-delay:70ms]"></span>
                      <span className="voice-wave-bar w-[3px] h-3 rounded-full bg-red-400 [animation-delay:390ms]"></span>
                      <span className="voice-wave-bar w-[3px] h-4 rounded-full bg-red-400 [animation-delay:190ms]"></span>
                      <span className="voice-wave-bar w-[3px] h-5 rounded-full bg-red-300 [animation-delay:310ms]"></span>
                      <span className="voice-wave-bar w-[3px] h-3 rounded-full bg-red-400 [animation-delay:130ms]"></span>
                      <span className="voice-wave-bar w-[3px] h-4 rounded-full bg-red-400 [animation-delay:250ms]"></span>
                    </div>
                  </div>

                  <span
                    id="recording-timer"
                    className="text-[12px] font-mono tabular-nums text-white font-semibold shrink-0"
                  >
                    {formatTime(recordingSeconds)}
                  </span>
                </motion.div>
              )}
              </AnimatePresence>

              {/* Ready-to-Send Recorded Voice Preview */}
              <AnimatePresence>
              {!isRecording && recordedVoice && (
                <motion.div
                  id="recorded-voice-preview"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 4 }}
                  transition={{ duration: 0.18 }}
                  className="mb-3 flex items-center"
                >
                  <VoiceAudioPlayer
                    src={recordedVoice.blobUrl}
                    durationSeconds={recordedVoice.durationSeconds}
                    onRemove={discardRecordedVoice}
                    compact
                  />
                </motion.div>
              )}
              </AnimatePresence>

              {/* Media File Previews */}
              {attachedFiles.length > 0 && (
                <div id="file-previews" className="flex flex-wrap items-center gap-2 mb-3 max-h-40 overflow-y-auto touch-pan-y pt-1 pb-1">
                  <AnimatePresence initial={false}>
                  {attachedFiles.map((item) => (
                    <motion.div 
                      key={item.id} 
                      initial={{ opacity: 0, scale: 0.9 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.88 }}
                      transition={{ duration: 0.16 }}
                      className="group relative flex items-center gap-2 bg-[#323232] border border-white/10 pl-1.5 pr-2.5 py-1.5 rounded-xl text-[12px] text-white shadow-sm"
                    >
                      {item.type === 'image' && item.previewUrl?.trim() ? (
                        <img 
                          src={item.previewUrl.trim()} 
                          alt={item.name} 
                          className="w-7 h-7 object-cover rounded-lg border border-white/10 shrink-0" 
                        />
                      ) : item.type === 'image' ? (
                        <div className="w-7 h-7 bg-sky-500/20 text-sky-300 rounded-lg flex items-center justify-center shrink-0">
                          <ImageIcon className="w-4 h-4" strokeWidth={1.75} />
                        </div>
                      ) : item.type === 'audio' ? (
                        <div className="w-7 h-7 bg-violet-500/20 text-violet-300 rounded-lg flex items-center justify-center shrink-0">
                          <AudioLines className="w-4 h-4" strokeWidth={1.75} />
                        </div>
                      ) : (
                        <div className="w-7 h-7 bg-emerald-500/20 text-emerald-400 rounded-lg flex items-center justify-center shrink-0">
                          <VideoIcon className="w-4 h-4" strokeWidth={1.75} />
                        </div>
                      )}
                      
                      <span className="truncate max-w-[130px] font-medium">{item.name}</span>

                      <button 
                        type="button" 
                        className="ml-1 w-5 h-5 rounded-full flex items-center justify-center text-gray-400 hover:text-white hover:bg-white/10 cursor-pointer transition"
                        onClick={() => removeAttachedFile(item.id)}
                        title="Remove file"
                      >
                        <X className="w-3.5 h-3.5" strokeWidth={2} />
                      </button>
                    </motion.div>
                  ))}
                  </AnimatePresence>
                </div>
              )}

              <textarea 
                id="prompt-input"
                ref={textareaRef}
                rows={1}
                value={inputText}
                onChange={(e) => {
                  setInputText(e.target.value);
                  if (isLiveVoiceActive && e.target.value.trim().length > 0) {
                    setIsLiveVoiceActive(false);
                  }
                }}
                onFocus={() => setIsPromptFocused(true)}
                onBlur={() => setIsPromptFocused(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    if (!currentUser) {
                      setShowLoginModal(true);
                      return;
                    }
                    if (hasContent && !isThinking) handleSend();
                  }
                }}
                placeholder={getPlaceholderText()}
                className="w-full chat-message-font bg-transparent text-white placeholder-[#7e7e7e] text-[15px] sm:text-[16px] outline-none mb-3 resize-none max-h-32 min-h-[36px] caret-white relative z-30 touch-pan-y"
              ></textarea>

              <div className="flex items-center justify-between pt-1">
                <div className="flex items-center gap-2">
                  <motion.button 
                    id="add-file-btn" 
                    type="button" 
                    whileTap={{ scale: 0.9 }}
                    title="Add files" 
                    onClick={() => {
                      if (!currentUser) {
                        setShowLoginModal(true);
                        return;
                      }
                      setShowUploadMenu((prev) => !prev);
                    }}
                    className="w-9 h-9 rounded-full flex items-center justify-center neutral-btn shadow-sm cursor-pointer hover:bg-white/10 transition relative"
                  >
                    <Plus className="w-[18px] h-[18px]" strokeWidth={2} />
                  </motion.button>
                </div>

                <div className="flex items-center gap-2">
                  {/* Mic / Red Stop Button */}
                  <motion.button 
                    id="mic-btn" 
                    type="button" 
                    whileTap={{ scale: 0.9 }}
                    title={isRecording ? "Stop recording" : "Record voice"}
                    onClick={toggleMic}
                    className={`w-9 h-9 rounded-full flex items-center justify-center shadow-sm relative cursor-pointer transition ${
                      isRecording
                        ? 'bg-red-500 hover:bg-red-600 text-white shadow-md'
                        : 'neutral-btn hover:bg-white/10'
                    }`}
                  >
                    <span id="mic-icon" className="flex items-center justify-center">
                      {isRecording ? (
                        <Square className="w-[14px] h-[14px] fill-current" strokeWidth={2} />
                      ) : (
                        <Mic className="w-[17px] h-[17px]" strokeWidth={1.85} />
                      )}
                    </span>
                  </motion.button>
                  
                  {/* Dynamic Right Action Button: Stop (when AI thinking) -> Arrow Send (when prompt focused or has content) -> Live Voice Chat (when prompt unfocused & empty) */}
                  {isThinking ? (
                    <motion.button
                      id="stop-btn"
                      type="button"
                      whileTap={{ scale: 0.92 }}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={handleStopGeneration}
                      className="w-9 h-9 rounded-full bg-white text-black hover:bg-gray-200 transition-all duration-150 flex items-center justify-center shadow-sm cursor-pointer shrink-0"
                      title="Stop generating"
                      aria-label="Stop generating"
                    >
                      <Square className="w-[14px] h-[14px] fill-current" strokeWidth={2} />
                    </motion.button>
                  ) : hasContent ? (
                    <motion.button
                      id="send-arrow-btn"
                      type="button"
                      whileTap={hasContent ? { scale: 0.92 } : undefined}
                      onMouseDown={(e) => e.preventDefault()}
                      disabled={!hasContent}
                      onClick={() => handleSend()}
                      className={
                        hasContent
                          ? "w-9 h-9 rounded-full bg-white text-black hover:bg-gray-200 transition-all duration-150 flex items-center justify-center shadow-sm cursor-pointer shrink-0"
                          : "w-9 h-9 rounded-full bg-[#343438] border border-white/10 text-[#7c7c82] transition-all duration-150 flex items-center justify-center cursor-not-allowed shrink-0"
                      }
                      title="Send message"
                      aria-label="Send message"
                    >
                      <ArrowUp className="w-[18px] h-[18px]" strokeWidth={2.2} />
                    </motion.button>
                  ) : (
                    <motion.button
                      id="live-voice-btn"
                      type="button"
                      whileTap={{ scale: 0.92 }}
                      onClick={() => {
                        if (!currentUser) {
                          setShowLoginModal(true);
                          return;
                        }
                        setShowUploadMenu(false);
                        setIsLiveVoiceActive((prev) => !prev);
                      }}
                      className={
                        isLiveVoiceActive
                          ? "w-9 h-9 rounded-full bg-blue-600 text-white hover:bg-blue-700 transition-all duration-150 flex items-center justify-center shadow-md cursor-pointer shrink-0"
                          : "w-9 h-9 rounded-full bg-white text-black hover:bg-gray-200 transition-all duration-150 flex items-center justify-center shadow-sm cursor-pointer shrink-0"
                      }
                      title={isLiveVoiceActive ? "Stop live voice" : "Speak live with AI"}
                      aria-label={isLiveVoiceActive ? "Stop live voice" : "Speak live with AI"}
                    >
                      {isLiveVoiceActive ? (
                        <span className="flex items-center gap-[2px] h-4">
                          <span className="w-[2px] h-3 bg-white rounded-full animate-bounce [animation-delay:0ms]" />
                          <span className="w-[2px] h-5 bg-white rounded-full animate-bounce [animation-delay:150ms]" />
                          <span className="w-[2px] h-3.5 bg-white rounded-full animate-bounce [animation-delay:75ms]" />
                        </span>
                      ) : (
                        <AudioLines className="w-[18px] h-[18px]" strokeWidth={2} />
                      )}
                    </motion.button>
                  )}
                </div>
              </div>
            </div>
          </motion.div>
          </div>
        </div>

        {/* Auth Modal: Google Sign-in (only shown when not already logged in) */}
        {!currentUser && (
          <AuthModal
            isOpen={showLoginModal}
            onClose={() => setShowLoginModal(false)}
            onLoginSuccess={(user) => {
              setCurrentUser(user);
              setShowLoginModal(false);
            }}
          />
        )}

        {/* Inline Live Voice Widget with dancing equalizer and live subtitles */}
        <LiveVoiceWidget
          isActive={isLiveVoiceActive}
          onToggle={() => setIsLiveVoiceActive(false)}
          genSettings={genSettings}
          historyMessages={messages}
          onAppendTurn={handleAppendLiveVoiceTurn}
        />

        {/* Profile & Settings Modal */}
        <ProfileModal
          isOpen={showProfileModal}
          onClose={() => setShowProfileModal(false)}
          currentUser={currentUser}
          tokenAllowance={effectiveAllowance}
          nowTick={nowTick}
          genSettings={genSettings}
          onUpdateGenSettings={updateGenSettings}
          onLogout={handleLogout}
          onOpenLogin={() => setShowLoginModal(true)}
          initialSubView={profileInitialSubView}
          formatTokenUsageValue={formatTokenUsageValue}
          formatResetCountdown={formatResetCountdown}
          dailyTokenLimit={DAILY_TOKEN_LIMIT}
        />

      </div>
    </div>
    </MotionConfig>
  );
}
