import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  ArrowLeft,
  ChevronRight,
  User,
  UserCircle,
  Clock,
  Bell,
  UserCog,
  Sparkles,
  Moon,
  ChevronsUpDown,
  AudioWaveform,
  Music,
  MonitorSmartphone,
  BookOpen,
  HelpCircle,
  MessageSquareWarning,
  Info,
  CalendarClock,
  LogOut,
  CheckCircle2,
  Shield,
  Cpu,
  Download,
  Copy,
  Check,
  Loader2,
} from 'lucide-react';
import {
  UserAccount,
  UserTokenAllowance,
  GenerationSettings,
  PhotoQuality,
  PhotoAspectRatio,
  VideoDuration,
  VideoAspectRatio,
  VideoQuality,
  VoiceActorId,
} from '../types';
import { VOICE_ACTORS } from '../lib/voicePresets';

export type ProfileSubView =
  | 'main'
  | 'settings'
  | 'account'
  | 'usage'
  | 'notifications'
  | 'intelligence'
  | 'tasks'
  | 'voice'
  | 'media'
  | 'device'
  | 'notebook'
  | 'help_report'
  | 'help'
  | 'report'
  | 'about'
  | 'updates';

type ThemeOption = 'system' | 'dark' | 'oled';

interface ExtraPrefs {
  theme: ThemeOption;
  notifyOnReply: boolean;
  notifySound: boolean;
  notifyLimitAlert: boolean;
  personalContext: boolean;
  conciseAnswers: boolean;
  customInstruction: string;
  autoTitleChats: boolean;
  autoScrollReplies: boolean;
  enterToSend: boolean;
  notebookText: string;
}

const PREFS_STORAGE_KEY = 'bloopx_app_preferences';
const REPORTS_STORAGE_KEY = 'bloopx_issue_reports';

const DEFAULT_EXTRA_PREFS: ExtraPrefs = {
  theme: 'system',
  notifyOnReply: true,
  notifySound: false,
  notifyLimitAlert: true,
  personalContext: true,
  conciseAnswers: false,
  customInstruction: '',
  autoTitleChats: true,
  autoScrollReplies: true,
  enterToSend: true,
  notebookText: '',
};

const loadExtraPrefs = (): ExtraPrefs => {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        ...DEFAULT_EXTRA_PREFS,
        ...parsed,
      };
    }
  } catch {}
  return DEFAULT_EXTRA_PREFS;
};

const saveExtraPrefs = (prefs: ExtraPrefs) => {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {}
};

const applyThemeSurface = (theme: ThemeOption) => {
  const bg = theme === 'oled' ? '#000000' : theme === 'dark' ? '#121214' : '#191919';
  try {
    document.documentElement.style.backgroundColor = bg;
    document.body.style.backgroundColor = bg;
    const root = document.getElementById('root');
    if (root) root.style.backgroundColor = bg;
  } catch {}
};

interface ProfileModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser: UserAccount | null;
  tokenAllowance: UserTokenAllowance | null;
  nowTick: number;
  genSettings: GenerationSettings;
  onUpdateGenSettings: <K extends keyof GenerationSettings>(
    key: K,
    value: GenerationSettings[K]
  ) => void;
  onLogout: () => void;
  onOpenLogin?: () => void;
  initialSubView?: ProfileSubView;
  formatTokenUsageValue: (tokens: number) => string;
  formatResetCountdown: (resetAt: number, now: number) => string;
  dailyTokenLimit: number;
}

const SUBVIEW_TITLES: Record<ProfileSubView, string> = {
  main: 'Profile',
  settings: 'Settings',
  account: 'Manage account',
  usage: 'Usage limits',
  notifications: 'Notifications',
  intelligence: 'Personal Intelligence',
  tasks: 'Task settings',
  voice: 'Voice',
  media: 'Media',
  device: 'Device control',
  notebook: 'Notebook',
  help_report: 'Help & report',
  help: 'Help',
  report: 'Report a problem',
  about: 'About',
  updates: 'Updates',
};

const THEME_LABELS: Record<ThemeOption, string> = {
  system: 'System',
  dark: 'Dark',
  oled: 'OLED Black',
};

interface ToggleRowProps {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}

const ToggleRow: React.FC<ToggleRowProps> = ({ label, description, checked, onChange }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    onClick={() => onChange(!checked)}
    className="w-full min-h-[60px] px-4 py-3.5 flex items-center justify-between gap-4 text-left hover:bg-white/[0.04] active:bg-white/[0.06] transition-colors cursor-pointer"
  >
    <div className="min-w-0 flex-1">
      <p className="text-[15px] font-normal text-[#f2f2f4] leading-snug">{label}</p>
      {description && (
        <p className="text-[12.5px] text-[#8e8e93] leading-snug mt-0.5">{description}</p>
      )}
    </div>
    <span
      className={`relative shrink-0 w-11 h-6 rounded-full transition-colors duration-200 ${
        checked ? 'bg-sky-500' : 'bg-[#3a3a3e]'
      }`}
    >
      <span
        className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${
          checked ? 'translate-x-5' : 'translate-x-0'
        }`}
      />
    </span>
  </button>
);

const ICON_MAP: Record<string, React.ComponentType<{ className?: string; strokeWidth?: number }>> = {
  person: User,
  schedule: Clock,
  notifications: Bell,
  manage_accounts: UserCog,
  auto_awesome: Sparkles,
  record_voice_over: AudioWaveform,
  music_note: Music,
  devices: MonitorSmartphone,
  menu_book: BookOpen,
  help: HelpCircle,
  feedback: MessageSquareWarning,
  info: Info,
  event_note: CalendarClock,
};

interface SettingsMenuRowProps {
  icon: string;
  label: string;
  onClick: () => void;
  trailingText?: string;
  compact?: boolean;
}

const SettingsMenuRow: React.FC<SettingsMenuRowProps> = ({
  icon,
  label,
  onClick,
  trailingText,
  compact = false,
}) => {
  const IconComp = ICON_MAP[icon] || Info;
  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full flex items-center text-left hover:bg-white/[0.04] active:bg-white/[0.07] transition-colors cursor-pointer ${
        compact ? 'min-h-[42px] px-3.5 py-2.5 gap-3' : 'min-h-[54px] px-4 py-3 gap-3.5'
      }`}
    >
      <IconComp
        className={`${compact ? 'w-[17px] h-[17px]' : 'w-[20px] h-[20px]'} text-[#d4d4d8] shrink-0`}
        strokeWidth={1.75}
      />
      <span
        className={`${
          compact ? 'text-[13.5px]' : 'text-[15px]'
        } font-normal text-[#f2f2f4] flex-1 min-w-0 truncate`}
      >
        {label}
      </span>
      {trailingText && (
        <span className="text-[12.5px] text-[#8e8e93] tabular-nums shrink-0 whitespace-nowrap">
          {trailingText}
        </span>
      )}
      <ChevronRight
        className={`${compact ? 'w-4 h-4' : 'w-[18px] h-[18px]'} text-[#8e8e93] shrink-0`}
        strokeWidth={1.75}
      />
    </button>
  );
};

const HELP_ITEMS = [
  {
    q: 'How do I start a live voice conversation?',
    a: 'Tap the voice waveform button inside the prompt box to speak naturally and receive spoken replies with live subtitles.',
  },
  {
    q: 'How can I upload files, photos, or videos?',
    a: 'Tap the plus (+) button inside the prompt box and choose Upload file or Photo & video.',
  },
  {
    q: 'Where can I check my daily token usage?',
    a: 'Open Settings from your profile menu or the left sidebar, then select Usage limits.',
  },
  {
    q: 'How do I adjust photo or video quality?',
    a: 'Go to Settings, open Media, and pick your preferred aspect ratio, duration, and resolution.',
  },
];

const APP_UPDATES = [
  {
    title: 'Compact Profile Drawer & Full-Page Settings',
    date: 'December 2026',
    detail: 'Redesigned profile menu as a quick slide-over drawer with a full-page English settings experience.',
  },
  {
    title: 'Faster Live Voice Replies',
    date: 'December 2026',
    detail: 'Single-roundtrip voice processing, natural pause detection, and clearer live subtitle scrolling.',
  },
  {
    title: 'Streamlined Attachment Menu',
    date: 'December 2026',
    detail: 'Simplified the plus button menu to Upload file and Photo & video.',
  },
];

export const ProfileModal: React.FC<ProfileModalProps> = ({
  isOpen,
  onClose,
  currentUser,
  tokenAllowance,
  nowTick,
  genSettings,
  onUpdateGenSettings,
  onLogout,
  onOpenLogin,
  initialSubView = 'account',
  formatTokenUsageValue,
  formatResetCountdown,
  dailyTokenLimit,
}) => {
  const [subView, setSubView] = useState<ProfileSubView>(initialSubView);
  const [viewHistory, setViewHistory] = useState<ProfileSubView[]>([]);
  const [prefs, setPrefs] = useState<ExtraPrefs>(loadExtraPrefs);
  const [micStatus, setMicStatus] = useState<string>('Checking');
  const [reportCategory, setReportCategory] = useState('Bug');
  const [reportText, setReportText] = useState('');
  const [reportSubmitted, setReportSubmitted] = useState(false);
  const [colabTestState, setColabTestState] = useState<{
    testing: boolean;
    ok?: boolean;
    message?: string;
  }>({ testing: false });
  const [copiedColabCode, setCopiedColabCode] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setSubView(
        initialSubView === 'main'
          ? currentUser
            ? 'account'
            : 'settings'
          : initialSubView
      );
      setViewHistory([]);
      setReportSubmitted(false);
    }
  }, [isOpen, initialSubView, currentUser]);

  useEffect(() => {
    applyThemeSurface(prefs.theme);
  }, [prefs.theme]);

  useEffect(() => {
    if (!isOpen || subView !== 'device') return;
    let cancelled = false;
    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
      navigator.permissions
        .query({ name: 'microphone' as PermissionName })
        .then((res) => {
          if (!cancelled) {
            setMicStatus(
              res.state === 'granted' ? 'Allowed' : res.state === 'denied' ? 'Blocked' : 'Ask'
            );
          }
        })
        .catch(() => {
          if (!cancelled) setMicStatus('Available');
        });
    } else {
      setMicStatus('Available');
    }
    return () => {
      cancelled = true;
    };
  }, [isOpen, subView]);

  const updatePref = <K extends keyof ExtraPrefs>(key: K, value: ExtraPrefs[K]) => {
    setPrefs((prev) => {
      const next = { ...prev, [key]: value };
      saveExtraPrefs(next);
      return next;
    });
  };

  const usedTokens = tokenAllowance?.usedTokens || 0;
  const isLimitReached = usedTokens >= dailyTokenLimit;
  const usagePercentDisplay = Math.min(100, Math.round((usedTokens / dailyTokenLimit) * 100));
  const usagePercentSvg = Math.max(0, Math.min(100, (usedTokens / dailyTokenLimit) * 100));
  const remainingTokens = Math.max(0, dailyTokenLimit - usedTokens);

  const resetTimeStr = tokenAllowance?.resetAt
    ? formatResetCountdown(tokenAllowance.resetAt, nowTick)
    : '24h';

  const userInitial = (currentUser?.name || currentUser?.email || 'U')
    .trim()
    .charAt(0)
    .toUpperCase();

  const navigateTo = (next: ProfileSubView) => {
    setReportSubmitted(false);
    setViewHistory((prev) => [...prev, subView]);
    setSubView(next);
  };

  const handleClose = () => {
    setViewHistory([]);
    setSubView(initialSubView);
    onClose();
  };

  const handleBack = () => {
    if (viewHistory.length > 0) {
      const prev = viewHistory[viewHistory.length - 1];
      setViewHistory((hist) => hist.slice(0, -1));
      setSubView(prev);
      return;
    }
    handleClose();
  };

  const requestMicrophonePermission = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      setMicStatus('Allowed');
    } catch {
      setMicStatus('Blocked');
    }
  };

  const handleSubmitReport = (e: React.FormEvent) => {
    e.preventDefault();
    const message = reportText.trim();
    if (!message) return;
    try {
      const raw = localStorage.getItem(REPORTS_STORAGE_KEY);
      const list = raw ? JSON.parse(raw) : [];
      const next = Array.isArray(list) ? list : [];
      next.unshift({
        id: `rep_${Date.now()}`,
        category: reportCategory,
        message,
        createdAt: Date.now(),
      });
      localStorage.setItem(REPORTS_STORAGE_KEY, JSON.stringify(next.slice(0, 20)));
    } catch {}
    setReportText('');
    setReportSubmitted(true);
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-[60] flex select-none font-sans">
          {/* Scrim overlay */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            onClick={handleClose}
            className="fixed inset-0 bg-black/60 backdrop-blur-[2px]"
            aria-hidden="true"
          />

          {/* ---------------- FULL-PAGE MANAGE ACCOUNT / SETTINGS & SUB-VIEWS ---------------- */}
          <motion.div
              id="settings-full-page"
              role="dialog"
              aria-modal="true"
              aria-label={SUBVIEW_TITLES[subView]}
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 10 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="relative z-10 h-full w-full flex flex-col bg-[#000000] text-white overflow-hidden"
            >
              {/* Top Navigation Bar */}
              <header className="shrink-0 h-[58px] pt-[env(safe-area-inset-top)] px-3 flex items-center justify-between border-b border-white/[0.04]">
                <button
                  type="button"
                  onClick={handleBack}
                  className="w-11 h-11 rounded-full flex items-center justify-center text-[#f2f2f4] hover:bg-white/[0.08] active:bg-white/[0.12] transition-colors cursor-pointer shrink-0"
                  aria-label="Back"
                >
                  <ArrowLeft className="w-[21px] h-[21px]" strokeWidth={1.85} />
                </button>

                <h1 className="text-[18px] font-medium text-[#f2f2f4] tracking-[-0.01em] truncate px-2 text-center flex-1">
                  {SUBVIEW_TITLES[subView]}
                </h1>

                <div className="w-11 h-11 shrink-0" aria-hidden="true" />
              </header>

              {/* Scrollable Full-Page Body */}
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain touch-pan-y">
                <div className="w-full max-w-xl mx-auto px-4 pt-4 pb-[max(2.5rem,env(safe-area-inset-bottom))]">
                  <AnimatePresence mode="wait" initial={false}>
                    {/* ---------------- SETTINGS HOME (ENGLISH, NO GEM MANAGER, INCLUDES GET HELP) ---------------- */}
                    {subView === 'settings' && (
                      <motion.div
                        key="settings"
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 8 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="space-y-6"
                      >
                        {/* Group 1: Account & Usage Limits */}
                        <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                          <SettingsMenuRow
                            icon="person"
                            label="Manage account"
                            onClick={() => navigateTo('account')}
                          />
                          <SettingsMenuRow
                            icon="schedule"
                            label="Usage limits"
                            onClick={() => navigateTo('usage')}
                          />
                        </div>

                        {/* Section 2: Preferences */}
                        <div className="space-y-2.5">
                          <h2 className="px-4 text-[13.5px] font-medium text-[#9e9ea6]">
                            Preferences
                          </h2>

                          <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                            <SettingsMenuRow
                              icon="notifications"
                              label="Notifications"
                              onClick={() => navigateTo('notifications')}
                            />
                            <SettingsMenuRow
                              icon="manage_accounts"
                              label="Personal Intelligence"
                              onClick={() => navigateTo('intelligence')}
                            />
                            <SettingsMenuRow
                              icon="auto_awesome"
                              label="Task settings"
                              onClick={() => navigateTo('tasks')}
                            />

                            {/* Inline Theme Dropdown Row */}
                            <div className="relative w-full min-h-[58px] px-4 py-3.5 flex items-center gap-4 hover:bg-white/[0.04] transition-colors">
                              <Moon className="w-[20px] h-[20px] text-[#d4d4d8] shrink-0" strokeWidth={1.75} />
                              <span className="text-[15px] font-normal text-[#f2f2f4] flex-1 min-w-0 truncate">
                                Theme
                              </span>
                              <div className="relative flex items-center gap-1 text-[#9e9ea6] shrink-0">
                                <span className="text-[14px] whitespace-nowrap">
                                  {THEME_LABELS[prefs.theme]}
                                </span>
                                <ChevronsUpDown className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                                <select
                                  aria-label="Theme"
                                  value={prefs.theme}
                                  onChange={(e) =>
                                    updatePref('theme', e.target.value as ThemeOption)
                                  }
                                  className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                                >
                                  <option value="system" className="bg-[#1c1c1e] text-white">
                                    System
                                  </option>
                                  <option value="dark" className="bg-[#1c1c1e] text-white">
                                    Dark
                                  </option>
                                  <option value="oled" className="bg-[#1c1c1e] text-white">
                                    OLED Black
                                  </option>
                                </select>
                              </div>
                            </div>

                            <SettingsMenuRow
                              icon="record_voice_over"
                              label="Voice"
                              onClick={() => navigateTo('voice')}
                            />
                            <SettingsMenuRow
                              icon="music_note"
                              label="Media"
                              onClick={() => navigateTo('media')}
                            />
                            <SettingsMenuRow
                              icon="devices"
                              label="Device control"
                              onClick={() => navigateTo('device')}
                            />
                            <SettingsMenuRow
                              icon="menu_book"
                              label="Notebook"
                              onClick={() => navigateTo('notebook')}
                            />
                          </div>
                        </div>

                        {/* Section 3: Get help (Help -> Updates from screenshot, in English) */}
                        <div className="space-y-2.5">
                          <h2 className="px-4 text-[13.5px] font-medium text-[#9e9ea6]">
                            Get help
                          </h2>

                          <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                            <SettingsMenuRow
                              icon="help"
                              label="Help"
                              onClick={() => navigateTo('help')}
                            />
                            <SettingsMenuRow
                              icon="feedback"
                              label="Report a problem"
                              onClick={() => navigateTo('report')}
                            />
                            <SettingsMenuRow
                              icon="info"
                              label="About"
                              onClick={() => navigateTo('about')}
                            />
                            <SettingsMenuRow
                              icon="event_note"
                              label="Updates"
                              onClick={() => navigateTo('updates')}
                            />
                          </div>
                        </div>

                        {/* Subtle footer links */}
                        <div className="pt-2 flex items-center justify-center gap-2 text-[12px] text-[#71717a]">
                          <span>Privacy Policy</span>
                          <span aria-hidden="true">·</span>
                          <span>Terms of Service</span>
                        </div>
                      </motion.div>
                    )}

                    {/* ---------------- MANAGE ACCOUNT ---------------- */}
                    {subView === 'account' && (
                      <motion.div
                        key="account"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="space-y-5"
                      >
                        {currentUser ? (
                          <>
                            <div className="bg-[#171719] rounded-[24px] p-5 flex items-center gap-4">
                              {currentUser.avatarUrl?.trim() ? (
                                <img
                                  src={currentUser.avatarUrl.trim()}
                                  alt={currentUser.name}
                                  referrerPolicy="no-referrer"
                                  className="w-14 h-14 rounded-full object-cover bg-black/40 shrink-0"
                                />
                              ) : (
                                <div className="w-14 h-14 rounded-full bg-[#2c2c30] flex items-center justify-center text-[22px] font-semibold text-white shrink-0">
                                  {userInitial}
                                </div>
                              )}
                              <div className="min-w-0 flex-1">
                                <p className="text-[17px] font-semibold text-white truncate">
                                  {currentUser.name}
                                </p>
                                <p className="text-[13.5px] text-[#9e9ea6] truncate">
                                  {currentUser.email}
                                </p>
                              </div>
                            </div>

                            <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                              <div className="px-4 py-4 flex items-center justify-between gap-3">
                                <span className="text-[14.5px] text-[#9e9ea6]">Display name</span>
                                <span className="text-[14.5px] text-[#f2f2f4] truncate">
                                  {currentUser.name}
                                </span>
                              </div>
                              <div className="px-4 py-4 flex items-center justify-between gap-3">
                                <span className="text-[14.5px] text-[#9e9ea6]">Email address</span>
                                <span className="text-[14.5px] text-[#f2f2f4] truncate">
                                  {currentUser.email}
                                </span>
                              </div>
                            </div>

                            <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                              <SettingsMenuRow
                                icon="music_note"
                                label="Media & Google Colab GPU"
                                onClick={() => navigateTo('media')}
                              />
                              <SettingsMenuRow
                                icon="help"
                                label="Help"
                                onClick={() => navigateTo('help')}
                              />
                              <SettingsMenuRow
                                icon="feedback"
                                label="Report a problem"
                                onClick={() => navigateTo('report')}
                              />
                            </div>

                            <div className="bg-[#171719] rounded-[24px] p-5 space-y-2">
                              <div className="flex items-center gap-2.5">
                                <Shield className="w-[19px] h-[19px] text-[#d4d4d8] shrink-0" strokeWidth={1.75} />
                                <p className="text-[15.5px] font-medium text-[#f2f2f4]">Privacy</p>
                              </div>
                              <p className="text-[13.5px] text-[#9e9ea6] leading-relaxed">
                                Your conversations, uploads, and account details stay private to your account. We do not sell your personal information or share your private chats with others.
                              </p>
                            </div>

                            <button
                              type="button"
                              onClick={() => {
                                handleClose();
                                onLogout();
                              }}
                              className="w-full h-11 rounded-2xl bg-[#1f1f24] hover:bg-[#2a2a30] text-white text-[14.5px] font-medium transition-colors cursor-pointer flex items-center justify-center gap-2"
                            >
                              <LogOut className="w-[18px] h-[18px] text-white" strokeWidth={1.8} />
                              <span>Log out</span>
                            </button>
                          </>
                        ) : (
                          <>
                            <div className="bg-[#171719] rounded-[24px] p-6 text-center space-y-4">
                              <UserCircle className="w-10 h-10 text-[#8e8e93] mx-auto" strokeWidth={1.5} />
                              <div className="space-y-1">
                                <p className="text-[16px] font-medium text-white">Not signed in</p>
                                <p className="text-[13.5px] text-[#8e8e93]">
                                  Sign in to sync your chats and track daily usage limits.
                                </p>
                              </div>
                              {onOpenLogin && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    handleClose();
                                    onOpenLogin();
                                  }}
                                  className="w-full h-11 rounded-2xl bg-white text-black hover:bg-gray-200 text-[14.5px] font-semibold transition-colors cursor-pointer"
                                >
                                  Sign in
                                </button>
                              )}
                            </div>

                            <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                              <SettingsMenuRow
                                icon="music_note"
                                label="Media & Google Colab GPU"
                                onClick={() => navigateTo('media')}
                              />
                              <SettingsMenuRow
                                icon="help"
                                label="Help"
                                onClick={() => navigateTo('help')}
                              />
                              <SettingsMenuRow
                                icon="feedback"
                                label="Report a problem"
                                onClick={() => navigateTo('report')}
                              />
                            </div>

                            <div className="bg-[#171719] rounded-[24px] p-5 space-y-2">
                              <div className="flex items-center gap-2.5">
                                <Shield className="w-[19px] h-[19px] text-[#d4d4d8] shrink-0" strokeWidth={1.75} />
                                <p className="text-[15.5px] font-medium text-[#f2f2f4]">Privacy</p>
                              </div>
                              <p className="text-[13.5px] text-[#9e9ea6] leading-relaxed">
                                Your conversations, uploads, and account details stay private to your account. We do not sell your personal information or share your private chats with others.
                              </p>
                            </div>
                          </>
                        )}
                      </motion.div>
                    )}

                    {/* ---------------- USAGE LIMITS (SETTINGS ONLY) ---------------- */}
                    {subView === 'usage' && (
                      <motion.div
                        key="usage"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="space-y-4"
                      >
                        <div className="bg-[#171719] rounded-[24px] p-5 space-y-4">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[15.5px] font-medium text-white">
                              Daily Token Allowance
                            </span>
                            <span className="text-[12.5px] text-[#9e9ea6] whitespace-nowrap">
                              Resets in {resetTimeStr}
                            </span>
                          </div>

                          <div className="h-2 rounded-full overflow-hidden bg-[#2c2c30]">
                            <motion.div
                              initial={{ scaleX: 0 }}
                              animate={{ scaleX: usagePercentSvg / 100 }}
                              transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
                              className={`h-full w-full origin-left rounded-full ${
                                isLimitReached ? 'bg-amber-400' : 'bg-sky-400'
                              }`}
                            />
                          </div>

                          <div className="flex items-center justify-between text-[13.5px] tabular-nums text-[#d4d4d8]">
                            <span>{formatTokenUsageValue(usedTokens)} used</span>
                            <span className="font-semibold text-white">{usagePercentDisplay}%</span>
                          </div>
                        </div>

                        <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                          <div className="px-4 py-4 flex items-center justify-between">
                            <span className="text-[14.5px] text-[#9e9ea6]">Remaining tokens</span>
                            <span className="text-[15px] font-semibold text-emerald-400 tabular-nums">
                              {formatTokenUsageValue(remainingTokens)}
                            </span>
                          </div>
                          <div className="px-4 py-4 flex items-center justify-between">
                            <span className="text-[14.5px] text-[#9e9ea6]">Daily limit</span>
                            <span className="text-[15px] font-semibold text-white tabular-nums">
                              100,000
                            </span>
                          </div>
                        </div>
                      </motion.div>
                    )}

                    {/* ---------------- NOTIFICATIONS ---------------- */}
                    {subView === 'notifications' && (
                      <motion.div
                        key="notifications"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]"
                      >
                        <ToggleRow
                          label="Response completion alerts"
                          description="Notify when long generations finish."
                          checked={prefs.notifyOnReply}
                          onChange={(v) => updatePref('notifyOnReply', v)}
                        />
                        <ToggleRow
                          label="Sound effects"
                          description="Play a subtle chime when replies complete."
                          checked={prefs.notifySound}
                          onChange={(v) => updatePref('notifySound', v)}
                        />
                        <ToggleRow
                          label="Usage limit reminders"
                          description="Alert before reaching your daily token limit."
                          checked={prefs.notifyLimitAlert}
                          onChange={(v) => updatePref('notifyLimitAlert', v)}
                        />
                      </motion.div>
                    )}

                    {/* ---------------- PERSONAL INTELLIGENCE ---------------- */}
                    {subView === 'intelligence' && (
                      <motion.div
                        key="intelligence"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="space-y-4"
                      >
                        <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                          <ToggleRow
                            label="Remember conversation context"
                            description="Tailor replies using recent chat topics."
                            checked={prefs.personalContext}
                            onChange={(v) => updatePref('personalContext', v)}
                          />
                          <ToggleRow
                            label="Concise answers"
                            description="Prefer shorter, direct replies by default."
                            checked={prefs.conciseAnswers}
                            onChange={(v) => updatePref('conciseAnswers', v)}
                          />
                        </div>

                        <div className="bg-[#171719] rounded-[24px] p-4 space-y-2.5">
                          <label
                            htmlFor="custom-instruction-input"
                            className="text-[14.5px] font-medium text-[#f2f2f4] block"
                          >
                            Custom instructions
                          </label>
                          <textarea
                            id="custom-instruction-input"
                            rows={4}
                            value={prefs.customInstruction}
                            onChange={(e) => updatePref('customInstruction', e.target.value)}
                            placeholder="Share preferences for tone, formatting, or topics..."
                            className="w-full rounded-xl bg-[#242428] px-3.5 py-2.5 text-[14px] text-white placeholder-[#71717a] outline-none resize-none"
                          />
                        </div>
                      </motion.div>
                    )}

                    {/* ---------------- TASK SETTINGS ---------------- */}
                    {subView === 'tasks' && (
                      <motion.div
                        key="tasks"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]"
                      >
                        <ToggleRow
                          label="Auto-title conversations"
                          description="Generate concise titles from the first prompt."
                          checked={prefs.autoTitleChats}
                          onChange={(v) => updatePref('autoTitleChats', v)}
                        />
                        <ToggleRow
                          label="Auto-scroll replies"
                          description="Keep the latest response visible as it arrives."
                          checked={prefs.autoScrollReplies}
                          onChange={(v) => updatePref('autoScrollReplies', v)}
                        />
                        <ToggleRow
                          label="Enter key sends message"
                          description="Use Shift+Enter to insert a new line."
                          checked={prefs.enterToSend}
                          onChange={(v) => updatePref('enterToSend', v)}
                        />
                      </motion.div>
                    )}

                    {/* ---------------- VOICE SETTINGS ---------------- */}
                    {subView === 'voice' && (
                      <motion.div
                        key="voice"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="space-y-4"
                      >
                        <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                          <div className="px-4 py-4 flex items-center justify-between gap-3">
                            <label
                              htmlFor="voice-actor-select"
                              className="text-[15px] text-[#f2f2f4]"
                            >
                              Voice preset
                            </label>
                            <select
                              id="voice-actor-select"
                              value={genSettings.voiceActor}
                              onChange={(e) =>
                                onUpdateGenSettings('voiceActor', e.target.value as VoiceActorId)
                              }
                              className="h-9 px-3 rounded-xl bg-[#242428] text-[13.5px] text-white outline-none cursor-pointer"
                            >
                              {VOICE_ACTORS.map((actor) => (
                                <option key={actor.id} value={actor.id}>
                                  {actor.label}
                                </option>
                              ))}
                            </select>
                          </div>

                          <div className="px-4 py-4 space-y-2">
                            <div className="flex items-center justify-between text-[14px]">
                              <span className="text-[#f2f2f4]">Volume</span>
                              <span className="text-[#9e9ea6] tabular-nums">
                                {Math.round(genSettings.voiceVolume * 100)}%
                              </span>
                            </div>
                            <input
                              type="range"
                              min={0}
                              max={1}
                              step={0.05}
                              value={genSettings.voiceVolume}
                              onChange={(e) =>
                                onUpdateGenSettings('voiceVolume', Number(e.target.value))
                              }
                              className="w-full accent-sky-400 cursor-pointer"
                            />
                          </div>

                          <div className="px-4 py-4 space-y-2">
                            <div className="flex items-center justify-between text-[14px]">
                              <span className="text-[#f2f2f4]">Speaking speed</span>
                              <span className="text-[#9e9ea6] tabular-nums">
                                {genSettings.voiceRate.toFixed(2)}x
                              </span>
                            </div>
                            <input
                              type="range"
                              min={0.75}
                              max={1.45}
                              step={0.05}
                              value={genSettings.voiceRate}
                              onChange={(e) =>
                                onUpdateGenSettings('voiceRate', Number(e.target.value))
                              }
                              className="w-full accent-sky-400 cursor-pointer"
                            />
                          </div>

                          <ToggleRow
                            label="Auto-listen"
                            description="Keep microphone ready between voice turns."
                            checked={genSettings.voiceAutoListen}
                            onChange={(v) => onUpdateGenSettings('voiceAutoListen', v)}
                          />
                        </div>
                      </motion.div>
                    )}

                    {/* ---------------- MEDIA SETTINGS ---------------- */}
                    {subView === 'media' && (
                      <motion.div
                        key="media"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="space-y-5"
                      >
                        <div className="space-y-2">
                          <h3 className="px-4 text-[13.5px] font-medium text-[#9e9ea6]">
                            Photo Generation
                          </h3>
                          <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                            <div className="px-4 py-4 flex items-center justify-between gap-3">
                              <label htmlFor="photo-ar-select" className="text-[15px] text-[#f2f2f4]">
                                Aspect Ratio
                              </label>
                              <select
                                id="photo-ar-select"
                                value={genSettings.photoAspectRatio}
                                onChange={(e) =>
                                  onUpdateGenSettings(
                                    'photoAspectRatio',
                                    e.target.value as PhotoAspectRatio
                                  )
                                }
                                className="h-9 px-3 rounded-xl bg-[#242428] text-[13.5px] text-white outline-none cursor-pointer min-w-[116px]"
                              >
                                <option value="1:1">1:1</option>
                                <option value="16:9">16:9</option>
                                <option value="9:16">9:16</option>
                                <option value="4:3">4:3</option>
                                <option value="3:4">3:4</option>
                              </select>
                            </div>

                            <div className="px-4 py-4 flex items-center justify-between gap-3">
                              <label htmlFor="photo-q-select" className="text-[15px] text-[#f2f2f4]">
                                Quality
                              </label>
                              <select
                                id="photo-q-select"
                                value={genSettings.photoQuality}
                                onChange={(e) =>
                                  onUpdateGenSettings('photoQuality', e.target.value as PhotoQuality)
                                }
                                className="h-9 px-3 rounded-xl bg-[#242428] text-[13.5px] text-white outline-none cursor-pointer min-w-[116px]"
                              >
                                <option value="standard">Standard</option>
                                <option value="hd">HD</option>
                                <option value="ultra">Ultra HD</option>
                              </select>
                            </div>
                          </div>
                        </div>

                        <div className="space-y-2">
                          <h3 className="px-4 text-[13.5px] font-medium text-[#9e9ea6]">
                            Video Generation
                          </h3>
                          <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                            <div className="px-4 py-4 flex items-center justify-between gap-3">
                              <label
                                htmlFor="video-dur-select"
                                className="text-[15px] text-[#f2f2f4]"
                              >
                                Duration
                              </label>
                              <select
                                id="video-dur-select"
                                value={genSettings.videoDuration}
                                onChange={(e) =>
                                  onUpdateGenSettings(
                                    'videoDuration',
                                    Number(e.target.value) as VideoDuration
                                  )
                                }
                                className="h-9 px-3 rounded-xl bg-[#242428] text-[13.5px] text-white outline-none cursor-pointer min-w-[116px]"
                              >
                                <option value={3}>3 seconds</option>
                                <option value={5}>5 seconds</option>
                              </select>
                            </div>

                            <div className="px-4 py-4 flex items-center justify-between gap-3">
                              <label htmlFor="video-ar-select" className="text-[15px] text-[#f2f2f4]">
                                Aspect Ratio
                              </label>
                              <select
                                id="video-ar-select"
                                value={genSettings.videoAspectRatio}
                                onChange={(e) =>
                                  onUpdateGenSettings(
                                    'videoAspectRatio',
                                    e.target.value as VideoAspectRatio
                                  )
                                }
                                className="h-9 px-3 rounded-xl bg-[#242428] text-[13.5px] text-white outline-none cursor-pointer min-w-[116px]"
                              >
                                <option value="16:9">16:9</option>
                                <option value="9:16">9:16</option>
                                <option value="1:1">1:1</option>
                              </select>
                            </div>

                            <div className="px-4 py-4 flex items-center justify-between gap-3">
                              <label htmlFor="video-q-select" className="text-[15px] text-[#f2f2f4]">
                                Quality
                              </label>
                              <select
                                id="video-q-select"
                                value={genSettings.videoQuality}
                                onChange={(e) =>
                                  onUpdateGenSettings('videoQuality', e.target.value as VideoQuality)
                                }
                                className="h-9 px-3 rounded-xl bg-[#242428] text-[13.5px] text-white outline-none cursor-pointer min-w-[116px]"
                              >
                                <option value="480p">480p</option>
                                <option value="720p">720p</option>
                                <option value="1080p">1080p</option>
                              </select>
                            </div>
                          </div>
                        </div>

                        <div className="space-y-2">
                          <h3 className="px-4 text-[13.5px] font-medium text-[#9e9ea6]">
                            Google Colab GPU
                          </h3>
                          <div className="bg-[#171719] rounded-[24px] p-4 space-y-3.5">
                            <div className="flex items-start gap-3">
                              <div className="w-9 h-9 rounded-xl bg-[#242428] flex items-center justify-center shrink-0">
                                <Cpu className="w-4 h-4 text-sky-400" strokeWidth={1.75} />
                              </div>
                              <div className="min-w-0 flex-1">
                                <p className="text-[14.5px] font-medium text-[#f2f2f4]">
                                  Remote T4 GPU Video & Photo Worker
                                </p>
                                <p className="text-[12.5px] text-[#8e8e93] leading-relaxed mt-0.5">
                                  Run the notebook in Google Colab with T4 GPU enabled, then paste the generated HTTPS URL below.
                                </p>
                              </div>
                            </div>

                            <div className="space-y-1.5">
                              <label
                                htmlFor="colab-gpu-url-input"
                                className="text-[12.5px] text-[#9e9ea6] block"
                              >
                                Colab Worker URL
                              </label>
                              <input
                                id="colab-gpu-url-input"
                                type="url"
                                value={genSettings.colabGpuUrl || ''}
                                onChange={(e) => {
                                  onUpdateGenSettings('colabGpuUrl', e.target.value);
                                  setColabTestState({ testing: false });
                                }}
                                placeholder="https://xxxx.trycloudflare.com"
                                className="w-full h-11 rounded-xl bg-[#242428] px-3.5 text-[13.5px] text-white placeholder-[#71717a] outline-none focus:ring-1 focus:ring-sky-500/60"
                              />
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                disabled={colabTestState.testing || !(genSettings.colabGpuUrl || '').trim()}
                                onClick={async () => {
                                  const raw = (genSettings.colabGpuUrl || '').trim();
                                  if (!raw) return;
                                  setColabTestState({ testing: true });
                                  try {
                                    const res = await fetch('/api/colab/test', {
                                      method: 'POST',
                                      headers: { 'Content-Type': 'application/json' },
                                      body: JSON.stringify({ colabUrl: raw }),
                                    });
                                    const data = await res.json().catch(() => ({}));
                                    if (data?.ok) {
                                      if (typeof data.normalizedUrl === 'string') {
                                        onUpdateGenSettings('colabGpuUrl', data.normalizedUrl);
                                      }
                                      setColabTestState({
                                        testing: false,
                                        ok: true,
                                        message: `Connected: ${data.gpu || 'Google Colab GPU'}${
                                          data.videoModel ? ` (${data.videoModel.split('/').pop()})` : ''
                                        }`,
                                      });
                                    } else {
                                      setColabTestState({
                                        testing: false,
                                        ok: false,
                                        message: data?.error || 'Unable to reach Colab GPU URL.',
                                      });
                                    }
                                  } catch {
                                    setColabTestState({
                                      testing: false,
                                      ok: false,
                                      message: 'Connection test failed.',
                                    });
                                  }
                                }}
                                className="h-9 px-3.5 rounded-xl bg-white text-black hover:bg-gray-200 disabled:opacity-40 text-[13px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                              >
                                {colabTestState.testing ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : null}
                                Test connection
                              </button>

                              <a
                                href="/colab/bloopx_colab_gpu.ipynb"
                                download="bloopx_colab_gpu.ipynb"
                                className="h-9 px-3.5 rounded-xl bg-[#242428] hover:bg-[#2e2e34] text-[13px] font-medium text-white inline-flex items-center gap-1.5 transition-colors"
                              >
                                <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
                                Notebook (.ipynb)
                              </a>

                              <button
                                type="button"
                                onClick={async () => {
                                  try {
                                    const nbRes = await fetch('/colab/bloopx_colab_gpu.ipynb');
                                    const nbJson = await nbRes.json();
                                    const src = Array.isArray(nbJson?.cells?.[1]?.source)
                                      ? nbJson.cells[1].source.join('')
                                      : '';
                                    if (src && navigator.clipboard?.writeText) {
                                      await navigator.clipboard.writeText(src);
                                      setCopiedColabCode(true);
                                      setTimeout(() => setCopiedColabCode(false), 2000);
                                    }
                                  } catch {}
                                }}
                                className="h-9 px-3.5 rounded-xl bg-[#242428] hover:bg-[#2e2e34] text-[13px] font-medium text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                              >
                                {copiedColabCode ? (
                                  <Check className="w-3.5 h-3.5 text-emerald-400" strokeWidth={2} />
                                ) : (
                                  <Copy className="w-3.5 h-3.5" strokeWidth={1.75} />
                                )}
                                {copiedColabCode ? 'Copied code' : 'Copy Colab cell'}
                              </button>

                              <a
                                href="https://colab.research.google.com/"
                                target="_blank"
                                rel="noopener noreferrer"
                                className="h-9 px-3.5 rounded-xl bg-[#242428] hover:bg-[#2e2e34] text-[13px] font-medium text-sky-400 inline-flex items-center gap-1.5 transition-colors"
                              >
                                Open Colab
                              </a>
                            </div>

                            {colabTestState.message && (
                              <p
                                className={`text-[12.5px] leading-snug ${
                                  colabTestState.ok ? 'text-emerald-400' : 'text-amber-400'
                                }`}
                              >
                                {colabTestState.message}
                              </p>
                            )}
                          </div>
                        </div>
                      </motion.div>
                    )}

                    {/* ---------------- DEVICE CONTROL ---------------- */}
                    {subView === 'device' && (
                      <motion.div
                        key="device"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="space-y-4"
                      >
                        <div className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]">
                          <div className="px-4 py-4 flex items-center justify-between gap-3">
                            <div>
                              <p className="text-[15px] text-[#f2f2f4]">Microphone access</p>
                              <p className="text-[12.5px] text-[#8e8e93]">
                                Used for voice notes and live voice chat.
                              </p>
                            </div>
                            <span className="text-[13.5px] text-[#9e9ea6] shrink-0">
                              {micStatus}
                            </span>
                          </div>
                          <div className="px-4 py-4">
                            <button
                              type="button"
                              onClick={requestMicrophonePermission}
                              className="w-full h-11 rounded-xl bg-[#242428] hover:bg-[#2e2e34] text-[14px] font-medium text-white transition-colors cursor-pointer"
                            >
                              Test microphone permission
                            </button>
                          </div>
                        </div>
                      </motion.div>
                    )}

                    {/* ---------------- NOTEBOOK ---------------- */}
                    {subView === 'notebook' && (
                      <motion.div
                        key="notebook"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="bg-[#171719] rounded-[24px] p-4 space-y-2.5"
                      >
                        <label
                          htmlFor="notebook-area"
                          className="text-[14.5px] font-medium text-white block"
                        >
                          Quick Notes
                        </label>
                        <textarea
                          id="notebook-area"
                          rows={10}
                          value={prefs.notebookText}
                          onChange={(e) => updatePref('notebookText', e.target.value)}
                          placeholder="Write drafts, prompts, or reminders saved locally on your device..."
                          className="w-full rounded-xl bg-[#242428] px-3.5 py-3 text-[14px] text-white placeholder-[#71717a] outline-none resize-none leading-relaxed"
                        />
                      </motion.div>
                    )}

                    {/* ---------------- HELP & REPORT HUB (FROM PROFILE) ---------------- */}
                    {subView === 'help_report' && (
                      <motion.div
                        key="help_report"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]"
                      >
                        <SettingsMenuRow
                          icon="help"
                          label="Help"
                          onClick={() => navigateTo('help')}
                        />
                        <SettingsMenuRow
                          icon="feedback"
                          label="Report a problem"
                          onClick={() => navigateTo('report')}
                        />
                        <SettingsMenuRow
                          icon="info"
                          label="About"
                          onClick={() => navigateTo('about')}
                        />
                        <SettingsMenuRow
                          icon="event_note"
                          label="Updates"
                          onClick={() => navigateTo('updates')}
                        />
                      </motion.div>
                    )}

                    {/* ---------------- HELP ---------------- */}
                    {subView === 'help' && (
                      <motion.div
                        key="help"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]"
                      >
                        {HELP_ITEMS.map((item) => (
                          <div key={item.q} className="px-4 py-4 space-y-1.5">
                            <p className="text-[15px] font-medium text-[#f2f2f4] leading-snug">
                              {item.q}
                            </p>
                            <p className="text-[13.5px] text-[#9e9ea6] leading-relaxed">{item.a}</p>
                          </div>
                        ))}
                      </motion.div>
                    )}

                    {/* ---------------- REPORT A PROBLEM ---------------- */}
                    {subView === 'report' && (
                      <motion.div
                        key="report"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="space-y-4"
                      >
                        {reportSubmitted ? (
                          <div className="bg-[#171719] rounded-[24px] p-6 text-center space-y-3">
                            <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" strokeWidth={1.75} />
                            <p className="text-[16px] font-medium text-white">Report saved</p>
                            <p className="text-[13.5px] text-[#9e9ea6]">
                              Thank you for sharing feedback. Your note has been recorded.
                            </p>
                            <button
                              type="button"
                              onClick={() => setReportSubmitted(false)}
                              className="h-10 px-5 rounded-xl bg-[#242428] hover:bg-[#2e2e34] text-[13.5px] font-medium text-white transition-colors cursor-pointer"
                            >
                              Send another report
                            </button>
                          </div>
                        ) : (
                          <form
                            onSubmit={handleSubmitReport}
                            className="bg-[#171719] rounded-[24px] p-4 space-y-3.5"
                          >
                            <div className="space-y-1.5">
                              <label
                                htmlFor="report-category"
                                className="text-[13.5px] text-[#9e9ea6] block"
                              >
                                Category
                              </label>
                              <select
                                id="report-category"
                                value={reportCategory}
                                onChange={(e) => setReportCategory(e.target.value)}
                                className="w-full h-11 rounded-xl bg-[#242428] px-3.5 text-[14px] text-white outline-none cursor-pointer"
                              >
                                <option value="Bug">Bug or error</option>
                                <option value="Voice">Live voice issue</option>
                                <option value="Media">Photo or video issue</option>
                                <option value="Suggestion">Feature suggestion</option>
                              </select>
                            </div>

                            <div className="space-y-1.5">
                              <label
                                htmlFor="report-textarea"
                                className="text-[13.5px] text-[#9e9ea6] block"
                              >
                                Describe the issue
                              </label>
                              <textarea
                                id="report-textarea"
                                rows={5}
                                value={reportText}
                                onChange={(e) => setReportText(e.target.value)}
                                placeholder="Tell us what happened..."
                                className="w-full rounded-xl bg-[#242428] px-3.5 py-3 text-[14px] text-white placeholder-[#71717a] outline-none resize-none leading-relaxed"
                              />
                            </div>

                            <button
                              type="submit"
                              disabled={!reportText.trim()}
                              className="w-full h-11 rounded-xl bg-white text-black hover:bg-gray-200 disabled:opacity-40 text-[14px] font-semibold transition-colors cursor-pointer"
                            >
                              Submit report
                            </button>
                          </form>
                        )}
                      </motion.div>
                    )}

                    {/* ---------------- ABOUT ---------------- */}
                    {subView === 'about' && (
                      <motion.div
                        key="about"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="bg-[#171719] rounded-[24px] p-5 space-y-3"
                      >
                        <h2 className="text-[18px] font-semibold text-white">BloopX AI</h2>
                        <p className="text-[14px] text-[#9e9ea6] leading-relaxed">
                          An interactive assistant for real-time voice conversations, chat, file analysis, and photo or video creation.
                        </p>
                      </motion.div>
                    )}

                    {/* ---------------- UPDATES ---------------- */}
                    {subView === 'updates' && (
                      <motion.div
                        key="updates"
                        initial={{ opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 12 }}
                        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                        className="bg-[#171719] rounded-[24px] overflow-hidden divide-y divide-white/[0.07]"
                      >
                        {APP_UPDATES.map((item) => (
                          <div key={item.title} className="px-4 py-4 space-y-1">
                            <div className="flex items-baseline justify-between gap-2">
                              <p className="text-[15px] font-medium text-[#f2f2f4]">
                                {item.title}
                              </p>
                              <span className="text-[12px] text-[#8e8e93] whitespace-nowrap shrink-0">
                                {item.date}
                              </span>
                            </div>
                            <p className="text-[13.5px] text-[#9e9ea6] leading-relaxed">
                              {item.detail}
                            </p>
                          </div>
                        ))}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};
