import React, { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';

interface ClaudeThinkingBlockProps {
  promptPreview?: string;
  mode?: 'chat' | 'photo' | 'video' | null;
  thinkingLabel?: string;
  hasMedia?: boolean;
  hasVoice?: boolean;
  rightAccessory?: React.ReactNode;
}

export const ClaudeStarburstIcon: React.FC<{ className?: string; active?: boolean }> = ({
  className = 'w-[18px] h-[18px]',
  active = true,
}) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    className={`${className} ${active ? 'claude-starburst' : ''} shrink-0`}
    aria-hidden="true"
  >
    <g stroke="#d97757" strokeWidth="2" strokeLinecap="round" className={active ? 'claude-starburst-rays' : ''}>
      <line x1="12" y1="2.5" x2="12" y2="7" />
      <line x1="12" y1="17" x2="12" y2="21.5" />
      <line x1="2.5" y1="12" x2="7" y2="12" />
      <line x1="17" y1="12" x2="21.5" y2="12" />
      <line x1="5.28" y1="5.28" x2="8.46" y2="8.46" />
      <line x1="15.54" y1="15.54" x2="18.72" y2="18.72" />
      <line x1="18.72" y1="5.28" x2="15.54" y2="8.46" />
      <line x1="8.46" y1="15.54" x2="5.28" y2="18.72" />
    </g>
    <circle cx="12" cy="12" r="2.2" fill="#e89a7e" />
  </svg>
);

export const ClaudeThinkingBlock: React.FC<ClaudeThinkingBlockProps> = ({
  promptPreview = '',
  mode = 'chat',
  thinkingLabel,
  hasMedia = false,
  hasVoice = false,
  rightAccessory,
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    setElapsedSec(0);
    const start = Date.now();
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - start) / 1000));
    }, 400);
    return () => clearInterval(timer);
  }, [promptPreview, mode]);

  const headerText = (() => {
    if (thinkingLabel && thinkingLabel.trim()) return thinkingLabel.trim();
    if (mode === 'photo') return 'Creating image...';
    if (mode === 'video') return 'Generating video...';
    if (hasVoice) return 'Listening & thinking...';
    if (hasMedia) return 'Inspecting media & thinking...';
    return 'Thinking...';
  })();

  const liveStatusLine = (() => {
    if (mode === 'photo') {
      return 'Generating photorealistic image output based on your prompt and aspect ratio settings.';
    }
    if (mode === 'video') {
      return 'Synthesizing video motion frames with the Wan model using your duration and quality settings.';
    }
    if (hasVoice) {
      return 'Transcribing your voice message and preparing a direct response.';
    }
    if (hasMedia) {
      return 'Inspecting uploaded visual media before writing the final response.';
    }
    return 'Reasoning through your request in real time — the model’s actual thought will appear here once generated.';
  })();

  return (
    <div className="w-full max-w-2xl select-none">
      <div className="flex items-center justify-between gap-2 py-1">
        <button
          type="button"
          onClick={() => setIsExpanded((prev) => !prev)}
          className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer group"
          aria-expanded={isExpanded}
          aria-label={isExpanded ? 'Hide AI thinking details' : 'See what AI is thinking'}
        >
          <ClaudeStarburstIcon className="w-[18px] h-[18px]" active />
          <span className="thinking-shimmer text-[14.5px] font-medium truncate">
            {headerText}
          </span>
          {elapsedSec > 0 && !rightAccessory && (
            <span className="text-[12px] text-[#7e828a] tabular-nums shrink-0">
              {elapsedSec}s
            </span>
          )}
        </button>

        {/* Right-side accessory + button to inspect live thinking */}
        <div className="flex items-center gap-1.5 shrink-0">
          {rightAccessory}
          <button
            type="button"
            onClick={() => setIsExpanded((prev) => !prev)}
            className="w-8 h-8 rounded-lg flex items-center justify-center text-[#9ca3af] hover:text-white hover:bg-white/[0.08] transition cursor-pointer shrink-0"
            title={isExpanded ? 'Hide thinking process' : 'See what AI is thinking'}
            aria-label={isExpanded ? 'Hide thinking process' : 'See what AI is thinking'}
            aria-expanded={isExpanded}
          >
            <span
              className={`material-symbols-outlined text-[18px] leading-none transition-transform duration-200 ${
                isExpanded ? 'rotate-90 text-[#e5e7eb]' : ''
              }`}
            >
              chevron_right
            </span>
          </button>
        </div>
      </div>

      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            className="overflow-hidden"
          >
            <div className="mt-1.5 mb-2 rounded-2xl bg-[#1f2024] border border-white/[0.08] px-3.5 py-3 flex items-start gap-2.5">
              <div className="mt-0.5 shrink-0">
                <ClaudeStarburstIcon className="w-4 h-4" active />
              </div>
              <p className="text-[13px] text-[#b4b8c0] leading-relaxed">
                {liveStatusLine}
              </p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
