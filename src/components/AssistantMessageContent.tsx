import React, { useState, useEffect, useMemo } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { marked } from 'marked';
import { GeneratedFileArtifact } from '../types';
import { downloadGeneratedArtifact } from '../lib/fileGenerator';
import { selectBrowserSpeechVoice } from '../lib/voicePresets';
import { ClaudeStarburstIcon } from './ClaudeThinkingBlock';

interface AssistantMessageContentProps {
  content: string;
  generatedFiles?: GeneratedFileArtifact[];
  thought?: string;
  steps?: string[];
  stepSummary?: string;
  feedback?: 'up' | 'down' | null;
  animateReveal?: boolean;
  onFeedback?: (value: 'up' | 'down') => void;
  onRegenerate?: () => void;
}

type Segment =
  | { type: 'markdown'; text: string }
  | { type: 'code'; lang: string; code: string };

function renderSafeMarkdownHtml(markdownText: string): string {
  const rawHtml = marked.parse(markdownText || '') as string;
  return rawHtml
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<\/?(?:iframe|object|embed|form)[^>]*>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1="#"');
}

function splitMarkdownAndCodeBlocks(text: string): Segment[] {
  if (!text) return [];
  const segments: Segment[] = [];
  const fenceRegex = /```([a-zA-Z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const mdPart = text.slice(lastIndex, match.index).trim();
      if (mdPart) segments.push({ type: 'markdown', text: mdPart });
    }
    segments.push({
      type: 'code',
      lang: (match[1] || '').trim(),
      code: (match[2] || '').replace(/\n+$/, ''),
    });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    const tail = text.slice(lastIndex).trim();
    if (tail) segments.push({ type: 'markdown', text: tail });
  }

  return segments;
}

const CodeBlockCard: React.FC<{ code: string; lang: string }> = ({ code, lang }) => {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {}
  };

  return (
    <>
      <div className="my-3.5 rounded-2xl border border-white/[0.11] bg-[#16181c] overflow-hidden shadow-sm">
        <div className="flex items-center justify-between px-3.5 py-2 border-b border-white/[0.08] bg-[#1c1e23] select-none">
          <span className="text-[12.5px] font-medium text-[#9ca3af] tracking-tight">
            {lang ? `Code · ${lang}` : 'Code'}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleCopy}
              className="w-7 h-7 rounded-lg flex items-center justify-center text-[#9ca3af] hover:text-white hover:bg-white/[0.08] transition cursor-pointer"
              title={copied ? 'Copied' : 'Copy code'}
              aria-label="Copy code"
            >
              <span className="material-symbols-outlined text-[16px]">
                {copied ? 'check' : 'content_copy'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="w-7 h-7 rounded-lg flex items-center justify-center text-[#9ca3af] hover:text-white hover:bg-white/[0.08] transition cursor-pointer"
              title="Expand code"
              aria-label="Expand code"
            >
              <span className="material-symbols-outlined text-[16px]">open_in_full</span>
            </button>
          </div>
        </div>
        <pre className="!my-0 !border-none !rounded-none !bg-transparent p-3.5 overflow-x-auto max-h-[340px]">
          <code className="!bg-transparent !border-none !p-0 text-[13.5px] leading-[1.6] text-[#e6eaf0] font-mono">
            {code}
          </code>
        </pre>
      </div>

      <AnimatePresence>
        {expanded && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
            onClick={() => setExpanded(false)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-3xl max-h-[85vh] rounded-2xl border border-white/15 bg-[#16181c] shadow-2xl flex flex-col overflow-hidden"
            >
              <div className="flex items-center justify-between px-4 py-3 border-b border-white/10 bg-[#1e2026] shrink-0">
                <span className="text-[13px] font-semibold text-white">
                  {lang ? `Code · ${lang}` : 'Code'}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="h-8 px-2.5 rounded-lg flex items-center gap-1.5 text-[12px] text-[#d1d5db] hover:text-white hover:bg-white/10 transition cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[15px]">
                      {copied ? 'check' : 'content_copy'}
                    </span>
                    <span>{copied ? 'Copied' : 'Copy'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpanded(false)}
                    className="w-8 h-8 rounded-lg flex items-center justify-center text-[#9ca3af] hover:text-white hover:bg-white/10 transition cursor-pointer"
                    aria-label="Close code view"
                  >
                    <span className="material-symbols-outlined text-[18px]">close_fullscreen</span>
                  </button>
                </div>
              </div>
              <pre className="!my-0 !border-none !rounded-none !bg-transparent p-4 overflow-auto flex-1 touch-pan-y">
                <code className="!bg-transparent !border-none !p-0 text-[13.5px] leading-[1.65] text-[#e6eaf0] font-mono">
                  {code}
                </code>
              </pre>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
};

const FileArtifactCard: React.FC<{ artifact: GeneratedFileArtifact }> = ({ artifact }) => {
  const [downloading, setDownloading] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const handleDownload = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (downloading) return;
    setDownloading(true);
    try {
      await downloadGeneratedArtifact(artifact);
      setDownloaded(true);
      setTimeout(() => setDownloaded(false), 2000);
    } catch (err) {
      console.error('File download error:', err);
    } finally {
      setDownloading(false);
    }
  };

  const fileEntries = useMemo(() => {
    if (artifact.files && artifact.files.length > 0) return artifact.files;
    if (artifact.content !== undefined) {
      return [{ path: artifact.filename, content: artifact.content }];
    }
    return [];
  }, [artifact]);

  return (
    <motion.div
      initial={{ opacity: 0, y: 8, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
      className="my-3.5"
    >
      <div
        onClick={() => {
          if (fileEntries.length > 0) setPreviewOpen((p) => !p);
        }}
        className="w-full rounded-[20px] bg-[#222326] hover:bg-[#27282c] border border-white/[0.09] px-3.5 py-3 flex items-center justify-between gap-3 transition-colors duration-150 cursor-pointer shadow-sm"
      >
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-11 h-11 rounded-xl bg-white/[0.06] border border-white/[0.06] flex items-center justify-center shrink-0 text-[#d1d5db]">
            <span className="material-symbols-outlined text-[21px]">
              {artifact.format === 'ZIP' ? 'folder_zip' : 'description'}
            </span>
          </div>
          <div className="min-w-0">
            <div className="text-[15px] font-semibold text-white truncate leading-snug">
              {artifact.title || artifact.filename}
            </div>
            <div className="text-[12.5px] font-medium text-[#9ca3af] flex items-center gap-1.5 mt-0.5">
              <span>{artifact.format}</span>
              {artifact.files && artifact.files.length > 1 && (
                <>
                  <span className="opacity-45">·</span>
                  <span>{artifact.files.length} files</span>
                </>
              )}
            </div>
          </div>
        </div>

        <motion.button
          type="button"
          whileTap={{ scale: 0.9 }}
          onClick={handleDownload}
          disabled={downloading}
          className="w-10 h-10 rounded-xl flex items-center justify-center text-[#d1d5db] hover:text-white hover:bg-white/[0.08] transition cursor-pointer shrink-0"
          title={`Download ${artifact.filename}`}
          aria-label={`Download ${artifact.filename}`}
        >
          <span className="material-symbols-outlined text-[21px]">
            {downloaded ? 'check' : downloading ? 'hourglass_top' : 'download'}
          </span>
        </motion.button>
      </div>

      <AnimatePresence>
        {previewOpen && fileEntries.length > 0 && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            className="overflow-hidden"
          >
            <div className="mt-2 rounded-2xl border border-white/[0.09] bg-[#16181c] p-3 space-y-2.5 max-h-[280px] overflow-y-auto touch-pan-y">
              <div className="flex items-center justify-between text-[12px] text-[#9ca3af] px-1">
                <span>{artifact.filename}</span>
                <button
                  type="button"
                  onClick={handleDownload}
                  className="text-[#8cc2ff] hover:underline font-medium cursor-pointer flex items-center gap-1"
                >
                  <span className="material-symbols-outlined text-[14px]">download</span>
                  <span>Download {artifact.format}</span>
                </button>
              </div>
              {fileEntries.map((entry, fIdx) => (
                <div key={fIdx} className="rounded-xl border border-white/[0.07] bg-[#1c1e23] overflow-hidden">
                  <div className="px-3 py-1.5 text-[11.5px] font-mono text-[#8cc2ff] border-b border-white/[0.06] bg-white/[0.02]">
                    {entry.path}
                  </div>
                  <pre className="!my-0 !border-none !rounded-none !bg-transparent p-2.5 overflow-x-auto max-h-36">
                    <code className="!bg-transparent !border-none !p-0 text-[12px] leading-relaxed text-[#e0e4ec] font-mono">
                      {entry.content}
                    </code>
                  </pre>
                </div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
};

export const AssistantMessageContent: React.FC<AssistantMessageContentProps> = ({
  content,
  generatedFiles,
  thought,
  steps,
  stepSummary,
  feedback,
  animateReveal = false,
  onFeedback,
  onRegenerate,
}) => {
  const [displayedText, setDisplayedText] = useState<string>(animateReveal ? '' : content);
  const [stepsExpanded, setStepsExpanded] = useState(false);
  const [copiedFull, setCopiedFull] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);

  // Progressive reveal animation for freshly generated replies
  useEffect(() => {
    if (!animateReveal) {
      setDisplayedText(content);
      return;
    }
    if (!content) {
      setDisplayedText('');
      return;
    }

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) {
      setDisplayedText(content);
      return;
    }

    let index = 0;
    const total = content.length;
    const stepSize = Math.max(8, Math.ceil(total / 34));
    const timer = setInterval(() => {
      index = Math.min(total, index + stepSize);
      setDisplayedText(content.slice(0, index));
      if (index >= total) {
        clearInterval(timer);
      }
    }, 16);

    return () => clearInterval(timer);
  }, [content, animateReveal]);

  useEffect(() => {
    return () => {
      if (isSpeaking && typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [isSpeaking]);

  const segments = useMemo(() => splitMarkdownAndCodeBlocks(displayedText), [displayedText]);
  const isRevealFinished = displayedText.length >= content.length;
  const trimmedThought = (thought || '').trim();
  const realSteps = useMemo(
    () =>
      Array.isArray(steps)
        ? steps
            .map((s) => (s || '').trim())
            .filter(
              (s) =>
                s.length > 0 &&
                !/^Analyzed request:/i.test(s) &&
                !/^Synthesized concise, verified response$/i.test(s)
            )
        : [],
    [steps]
  );
  const hasRealReasoning = trimmedThought.length > 0 || realSteps.length > 0;

  const handleCopyFull = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedFull(true);
      setTimeout(() => setCopiedFull(false), 1800);
    } catch {}
  };

  const handleDownloadAsText = () => {
    const firstFile = generatedFiles?.[0];
    if (firstFile) {
      downloadGeneratedArtifact(firstFile).catch(() => {});
      return;
    }
    downloadGeneratedArtifact({
      id: `export_${Date.now()}`,
      title: 'Response',
      filename: 'response.md',
      format: 'MD',
      mimeType: 'text/markdown;charset=utf-8',
      content,
    }).catch(() => {});
  };

  const handleSpeakToggle = () => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    if (isSpeaking) {
      window.speechSynthesis.cancel();
      setIsSpeaking(false);
      return;
    }
    const plainText = content
      .replace(/```[\s\S]*?```/g, ' Code block omitted. ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/[*_#>]+/g, ' ')
      .trim();
    if (!plainText) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(plainText);
    const isBengali = /[\u0980-\u09FF]/.test(plainText);
    const chosenVoice = selectBrowserSpeechVoice(window.speechSynthesis.getVoices(), 'am_adam', isBengali);
    if (chosenVoice) {
      utter.voice = chosenVoice;
      utter.lang = chosenVoice.lang || (isBengali ? 'bn-BD' : 'en-US');
    }
    utter.pitch = isBengali ? 0.85 : 0.72;
    utter.rate = 0.98;
    utter.onend = () => setIsSpeaking(false);
    utter.onerror = () => setIsSpeaking(false);
    setIsSpeaking(true);
    window.speechSynthesis.speak(utter);
  };

  // Render markdown segments & place generated file cards neatly right after intro paragraph or at end
  const firstSegment = segments.length === 1 ? segments[0] : null;
  const splitIntroRest =
    generatedFiles &&
    generatedFiles.length > 0 &&
    firstSegment &&
    firstSegment.type === 'markdown'
      ? firstSegment.text.split(/\n\s*\n/)
      : null;

  return (
    <div className="w-full">
      {/* Real AI Thought Disclosure (only shown when genuine model thought or file steps exist) */}
      {hasRealReasoning && (
        <div className="mb-2.5">
          <div className="flex items-center justify-between gap-2 max-w-2xl">
            <button
              type="button"
              onClick={() => setStepsExpanded((p) => !p)}
              className="inline-flex items-center gap-2 text-[13.5px] font-medium text-[#9ca3af] hover:text-[#e5e7eb] transition cursor-pointer select-none min-w-0"
            >
              <ClaudeStarburstIcon className="w-4 h-4" active={false} />
              <span className="truncate">
                {stepSummary ||
                  (realSteps.length > 0
                    ? `${realSteps.length} ${realSteps.length === 1 ? 'step' : 'steps'}`
                    : 'Thought process')}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setStepsExpanded((p) => !p)}
              className="w-8 h-8 rounded-lg flex items-center justify-center text-[#9ca3af] hover:text-white hover:bg-white/[0.08] transition cursor-pointer shrink-0"
              title={stepsExpanded ? 'Hide thinking' : 'See what AI thought'}
              aria-label={stepsExpanded ? 'Hide thinking' : 'See what AI thought'}
              aria-expanded={stepsExpanded}
            >
              <span
                className={`material-symbols-outlined text-[18px] leading-none transition-transform duration-150 ${
                  stepsExpanded ? 'rotate-90 text-white' : ''
                }`}
              >
                chevron_right
              </span>
            </button>
          </div>

          <AnimatePresence>
            {stepsExpanded && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                className="overflow-hidden"
              >
                <div className="mt-1.5 mb-2.5 rounded-2xl bg-[#1f2024] border border-white/[0.08] px-3.5 py-3 space-y-2 text-[13px] text-[#b4b8c0] max-w-2xl">
                  {trimmedThought && (
                    <div className="whitespace-pre-wrap leading-relaxed text-[#b8bcc4]">
                      {trimmedThought}
                    </div>
                  )}
                  {realSteps.length > 0 && (
                    <div className={trimmedThought ? 'pt-2 border-t border-white/[0.07] space-y-1.5' : 'space-y-1.5'}>
                      {realSteps.map((step, sIdx) => (
                        <div key={sIdx} className="flex items-start gap-2.5 text-[12.5px] leading-relaxed">
                          <span className="mt-[7px] w-1.5 h-1.5 rounded-full bg-[#8e9299] shrink-0" />
                          <span>{step}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* Body Prose + Bordered Code Cards + File Artifact Cards */}
      {splitIntroRest && splitIntroRest.length > 1 ? (
        <>
          <div dangerouslySetInnerHTML={{ __html: renderSafeMarkdownHtml(splitIntroRest[0]) }} />
          {isRevealFinished &&
            generatedFiles?.map((file) => <FileArtifactCard key={file.id} artifact={file} />)}
          <div
            dangerouslySetInnerHTML={{
              __html: renderSafeMarkdownHtml(splitIntroRest.slice(1).join('\n\n')),
            }}
          />
        </>
      ) : (
        <>
          {segments.map((seg, sIdx) =>
            seg.type === 'code' ? (
              <CodeBlockCard key={sIdx} code={seg.code} lang={seg.lang} />
            ) : (
              <div
                key={sIdx}
                dangerouslySetInnerHTML={{ __html: renderSafeMarkdownHtml(seg.text) }}
              />
            )
          )}
          {isRevealFinished &&
            generatedFiles &&
            generatedFiles.length > 0 &&
            generatedFiles.map((file) => <FileArtifactCard key={file.id} artifact={file} />)}
        </>
      )}

      {/* Uniform Action Bar — identical icon & hitbox sizes across all 6 options */}
      {isRevealFinished && content.trim().length > 0 && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.2 }}
          className="mt-3 flex items-center gap-1.5 text-[#8e9299]"
        >
          <button
            type="button"
            onClick={handleCopyFull}
            className="w-9 h-9 rounded-lg flex items-center justify-center hover:text-white hover:bg-white/[0.06] transition cursor-pointer shrink-0"
            title={copiedFull ? 'Copied' : 'Copy response'}
            aria-label="Copy response"
          >
            <span className="material-symbols-outlined text-[18px] leading-none inline-flex items-center justify-center w-[18px] h-[18px]">
              {copiedFull ? 'check' : 'content_copy'}
            </span>
          </button>

          <button
            type="button"
            onClick={handleDownloadAsText}
            className="w-9 h-9 rounded-lg flex items-center justify-center hover:text-white hover:bg-white/[0.06] transition cursor-pointer shrink-0"
            title={generatedFiles?.length ? 'Download file' : 'Export markdown'}
            aria-label="Download or export"
          >
            <span className="material-symbols-outlined text-[18px] leading-none inline-flex items-center justify-center w-[18px] h-[18px]">
              download
            </span>
          </button>

          <button
            type="button"
            onClick={handleSpeakToggle}
            className={`w-9 h-9 rounded-lg flex items-center justify-center hover:bg-white/[0.06] transition cursor-pointer shrink-0 ${
              isSpeaking ? 'text-[#8cc2ff]' : 'hover:text-white'
            }`}
            title={isSpeaking ? 'Stop reading' : 'Read aloud'}
            aria-label={isSpeaking ? 'Stop reading' : 'Read aloud'}
          >
            <span className="material-symbols-outlined text-[18px] leading-none inline-flex items-center justify-center w-[18px] h-[18px]">
              {isSpeaking ? 'stop_circle' : 'play_arrow'}
            </span>
          </button>

          {onFeedback && (
            <>
              <button
                type="button"
                onClick={() => onFeedback('up')}
                className={`w-9 h-9 rounded-lg flex items-center justify-center hover:bg-white/[0.06] transition cursor-pointer shrink-0 ${
                  feedback === 'up' ? 'text-emerald-400' : 'hover:text-white'
                }`}
                title="Good response"
                aria-label="Good response"
              >
                <span className="material-symbols-outlined text-[18px] leading-none inline-flex items-center justify-center w-[18px] h-[18px]">
                  thumb_up
                </span>
              </button>

              <button
                type="button"
                onClick={() => onFeedback('down')}
                className={`w-9 h-9 rounded-lg flex items-center justify-center hover:bg-white/[0.06] transition cursor-pointer shrink-0 ${
                  feedback === 'down' ? 'text-rose-400' : 'hover:text-white'
                }`}
                title="Needs improvement"
                aria-label="Needs improvement"
              >
                <span className="material-symbols-outlined text-[18px] leading-none inline-flex items-center justify-center w-[18px] h-[18px]">
                  thumb_down
                </span>
              </button>
            </>
          )}

          {onRegenerate && (
            <button
              type="button"
              onClick={onRegenerate}
              className="w-9 h-9 rounded-lg flex items-center justify-center hover:text-white hover:bg-white/[0.06] transition cursor-pointer shrink-0"
              title="Regenerate response"
              aria-label="Regenerate response"
            >
              <span className="material-symbols-outlined text-[18px] leading-none inline-flex items-center justify-center w-[18px] h-[18px]">
                refresh
              </span>
            </button>
          )}
        </motion.div>
      )}
    </div>
  );
};
