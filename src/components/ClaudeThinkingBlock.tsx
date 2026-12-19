import React, { useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Check, ChevronRight } from 'lucide-react';

export interface ThinkingPlan {
  activeLabel: string;
  summaryLabel: string;
  steps: string[];
}

export function buildThinkingPlan(
  promptPreview = '',
  opts: {
    mode?: 'chat' | 'photo' | 'video' | null;
    hasMedia?: boolean;
    hasVoice?: boolean;
    hasFiles?: boolean;
    isPhotoEdit?: boolean;
    videoDuration?: number;
    videoQuality?: string;
  } = {}
): ThinkingPlan {
  const {
    mode = 'chat',
    hasMedia = false,
    hasVoice = false,
    hasFiles = false,
    isPhotoEdit = false,
    videoDuration,
    videoQuality,
  } = opts;
  const text = (promptPreview || '').trim();

  if (mode === 'photo') {
    return {
      activeLabel: isPhotoEdit ? 'Editing image...' : 'Creating image...',
      summaryLabel: isPhotoEdit ? 'Image edited' : 'Image created',
      steps: isPhotoEdit
        ? ['Analyzed source image', 'Applied edits', 'Rendered final image']
        : ['Interpreted visual prompt', 'Generated image', 'Finalized output'],
    };
  }

  if (mode === 'video') {
    const durPart = videoDuration ? `${videoDuration}s ` : '';
    const qualPart = videoQuality ? `${videoQuality} ` : '';
    return {
      activeLabel: `Generating ${durPart}${qualPart}video...`,
      summaryLabel: 'Video generated',
      steps: ['Planned video scenes', 'Synthesized motion frames', 'Finalized video'],
    };
  }

  const isFileTask =
    hasFiles ||
    /\b(make|create|write|build|generate|export|save|download)\b[\s\S]{0,60}\b(file|files|zip|pdf|csv|json|txt|html|css|js|ts|py|python|sql|xml|yaml|yml|svg|markdown|md|docx?|script|archive|project|bot)\b/i.test(
      text
    );
  if (isFileTask) {
    return {
      activeLabel: 'Writing files...',
      summaryLabel: 'Created files · 3 steps',
      steps: ['Reviewed requirements', 'Built code & files', 'Prepared output'],
    };
  }

  const isResearchTask =
    /\b(research|search|look\s*up|find\s+out|investigate|latest|news|compare|history\s+of|who\s+is|what\s+is|how\s+does|explain|details\s+about|tell\s+me\s+about|deep\s+dive|study|guide|sources?)\b|গবেষণা|খোঁজ|সার্চ|তথ্য|বিস্তারিত|ইতিহাস/i.test(
      text
    );
  if (isResearchTask) {
    return {
      activeLabel: 'Researching...',
      summaryLabel: 'Researched · 3 steps',
      steps: [
        'Understood your request',
        'Researched relevant information',
        'Prepared the answer',
      ],
    };
  }

  if (hasVoice) {
    return {
      activeLabel: 'Listening & analyzing...',
      summaryLabel: 'Answered · 2 steps',
      steps: ['Processed voice message', 'Prepared the answer'],
    };
  }

  if (hasMedia) {
    return {
      activeLabel: 'Inspecting media...',
      summaryLabel: 'Analyzed media · 3 steps',
      steps: ['Inspected uploaded media', 'Analyzed details', 'Prepared the answer'],
    };
  }

  const isAnalysisTask =
    /\b(calculate|solve|math|equation|analyze|analysis|debug|fix|error|bug|optimize|plan|strategy|review|audit|convert|translate)\b|হিসাব|সমাধান|বিশ্লেষণ|ভুল|অনুবাদ/i.test(
      text
    );
  if (isAnalysisTask) {
    return {
      activeLabel: 'Analyzing...',
      summaryLabel: 'Analyzed · 3 steps',
      steps: ['Reviewed the problem', 'Analyzed & verified', 'Prepared the answer'],
    };
  }

  return {
    activeLabel: 'Thinking...',
    summaryLabel: 'Completed · 2 steps',
    steps: ['Understood your message', 'Prepared the answer'],
  };
}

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
    <g
      stroke="#d97757"
      strokeWidth="2"
      strokeLinecap="round"
      className={active ? 'claude-starburst-rays' : ''}
    >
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

  const plan = useMemo(
    () => buildThinkingPlan(promptPreview, { mode, hasMedia, hasVoice }),
    [promptPreview, mode, hasMedia, hasVoice]
  );

  useEffect(() => {
    setElapsedSec(0);
    const start = Date.now();
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - start) / 1000));
    }, 400);
    return () => clearInterval(timer);
  }, [promptPreview, mode]);

  const headerText = (thinkingLabel && thinkingLabel.trim()) || plan.activeLabel;
  const activeStepIdx = Math.min(plan.steps.length - 1, Math.floor(elapsedSec / 2));

  return (
    <div className="w-full max-w-2xl select-none">
      <div className="flex items-center justify-between gap-2 py-1">
        <button
          type="button"
          onClick={() => setIsExpanded((prev) => !prev)}
          className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer group"
          aria-expanded={isExpanded}
          aria-label={isExpanded ? 'Hide steps' : 'Show steps'}
        >
          <ClaudeStarburstIcon className="w-4 h-4" active />
          <span className="thinking-shimmer text-[14px] font-medium truncate">
            {headerText}
          </span>
          {elapsedSec > 0 && !rightAccessory && (
            <span className="text-[12px] text-[#7e828a] tabular-nums shrink-0">
              {elapsedSec}s
            </span>
          )}
        </button>

        <div className="flex items-center gap-1 shrink-0">
          {rightAccessory}
          <button
            type="button"
            onClick={() => setIsExpanded((prev) => !prev)}
            className="w-7 h-7 rounded-md flex items-center justify-center text-[#9ca3af] hover:text-white hover:bg-white/[0.08] transition cursor-pointer shrink-0"
            title={isExpanded ? 'Hide steps' : 'Show steps'}
            aria-label={isExpanded ? 'Hide steps' : 'Show steps'}
            aria-expanded={isExpanded}
          >
            <ChevronRight
              className={`w-4 h-4 transition-transform duration-200 ${
                isExpanded ? 'rotate-90 text-[#e5e7eb]' : ''
              }`}
              strokeWidth={1.75}
            />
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
            <div className="mt-1.5 mb-2 rounded-2xl bg-[#1f2024] border border-white/[0.08] px-3.5 py-3 space-y-2.5">
              {plan.steps.map((step, idx) => {
                const isDone = idx < activeStepIdx;
                const isActive = idx === activeStepIdx;
                return (
                  <div
                    key={idx}
                    className="flex items-center justify-between gap-3 text-[13px] leading-snug"
                  >
                    <span
                      className={`min-w-0 flex-1 ${
                        isDone
                          ? 'text-[#9ca3af]'
                          : isActive
                          ? 'text-[#f2f2f4] font-medium'
                          : 'text-[#6e727a]'
                      }`}
                    >
                      {step}
                    </span>
                    {isDone ? (
                      <span className="w-5 h-5 rounded-full bg-emerald-500/15 border border-emerald-500/45 flex items-center justify-center shrink-0">
                        <Check
                          className="w-3 h-3 text-emerald-400"
                          strokeWidth={2.75}
                        />
                      </span>
                    ) : isActive ? (
                      <span className="w-5 h-5 rounded-full border border-emerald-500/45 bg-emerald-500/10 flex items-center justify-center shrink-0">
                        <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                      </span>
                    ) : (
                      <span className="w-5 h-5 rounded-full border border-white/[0.12] flex items-center justify-center shrink-0" />
                    )}
                  </div>
                );
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
