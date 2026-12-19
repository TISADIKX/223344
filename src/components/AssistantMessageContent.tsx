import React, { useState, useEffect, useMemo } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  Copy,
  Check,
  Download,
  Play,
  Square,
  ThumbsUp,
  ThumbsDown,
  RotateCw,
  ChevronRight,
  Maximize2,
  Minimize2,
  FileArchive,
  FileText,
  Hourglass,
} from 'lucide-react';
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
              {copied ? (
                <Check className="w-[15px] h-[15px]" strokeWidth={1.75} />
              ) : (
                <Copy className="w-[15px] h-[15px]" strokeWidth={1.75} />
              )}
            </button>
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="w-7 h-7 rounded-lg flex items-center justify-center text-[#9ca3af] hover:text-white hover:bg-white/[0.08] transition cursor-pointer"
              title="Expand code"
              aria-label="Expand code"
            >
              <Maximize2 className="w-[15px] h-[15px]" strokeWidth={1.75} />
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
                    {copied ? (
                      <Check className="w-[15px] h-[15px]" strokeWidth={1.75} />
                    ) : (
                      <Copy className="w-[15px] h-[15px]" strokeWidth={1.75} />
                    )}
                    <span>{copied ? 'Copied' : 'Copy'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpanded(false)}
                    className="w-8 h-8 rounded-lg flex items-center justify-center text-[#9ca3af] hover:text-white hover:bg-white/10 transition cursor-pointer"
                    aria-label="Close code view"
                  >
                    <Minimize2 className="w-[16px] h-[16px]" strokeWidth={1.75} />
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
            {artifact.format === 'ZIP' ? (
              <FileArchive className="w-5 h-5" strokeWidth={1.75} />
            ) : (
              <FileText className="w-5 h-5" strokeWidth={1.75} />
            )}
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
          {downloaded ? (
            <Check className="w-[19px] h-[19px]" strokeWidth={1.75} />
          ) : downloading ? (
            <Hourglass className="w-[18px] h-[18px]" strokeWidth={1.75} />
          ) : (
            <Download className="w-[19px] h-[19px]" strokeWidth={1.75} />
          )}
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
                  <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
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
  const hasRealReasoning = realSteps.length > 0;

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
      {/* Step-by-step Summary (header keeps starburst icon, ticks live inside circled right side of steps) */}
      {hasRealReasoning && (
        <div className="mb-2.5">
          <div className="flex items-center justify-between gap-2 max-w-2xl">
            <button
              type="button"
              onClick={() => setStepsExpanded((p) => !p)}
              className="inline-flex items-center gap-2 text-[13.5px] font-medium text-[#b4b8c0] hover:text-white transition cursor-pointer select-none min-w-0"
              aria-expanded={stepsExpanded}
            >
              <ClaudeStarburstIcon className="w-4 h-4" active={false} />
              <span className="truncate">
                {stepSummary && !/^Thought for\s+\d+/i.test(stepSummary)
                  ? stepSummary
                  : `Completed · ${realSteps.length} ${realSteps.length === 1 ? 'step' : 'steps'}`}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setStepsExpanded((p) => !p)}
              className="w-7 h-7 rounded-md flex items-center justify-center text-[#9ca3af] hover:text-white hover:bg-white/[0.08] transition cursor-pointer shrink-0"
              title={stepsExpanded ? 'Hide steps' : 'Show steps'}
              aria-label={stepsExpanded ? 'Hide steps' : 'Show steps'}
              aria-expanded={stepsExpanded}
            >
              <ChevronRight
                className={`w-4 h-4 transition-transform duration-150 ${
                  stepsExpanded ? 'rotate-90 text-white' : ''
                }`}
                strokeWidth={1.75}
              />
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
                <div className="mt-1.5 mb-2.5 rounded-2xl bg-[#1f2024] border border-white/[0.08] px-3.5 py-3 space-y-2.5 max-w-2xl">
                  {realSteps.map((step, sIdx) => (
                    <div
                      key={sIdx}
                      className="flex items-center justify-between gap-3 text-[13px] leading-snug text-[#d4d8df]"
                    >
                      <span className="min-w-0 flex-1">{step}</span>
                      <span className="w-5 h-5 rounded-full bg-emerald-500/15 border border-emerald-500/45 flex items-center justify-center shrink-0">
                        <Check
                          className="w-3 h-3 text-emerald-400"
                          strokeWidth={2.75}
                        />
                      </span>
                    </div>
                  ))}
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

      {/* Uniform Action Bar — compact, optically matched Lucide icons across all 6 buttons */}
      {isRevealFinished && content.trim().length > 0 && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.2 }}
          className="mt-2.5 flex items-center gap-1 text-[#8e9299]"
        >
          <button
            type="button"
            onClick={handleCopyFull}
            className="w-7 h-7 rounded-md flex items-center justify-center hover:text-white hover:bg-white/[0.06] transition cursor-pointer shrink-0"
            title={copiedFull ? 'Copied' : 'Copy response'}
            aria-label="Copy response"
          >
            {copiedFull ? (
              <Check className="w-[15px] h-[15px]" strokeWidth={1.75} />
            ) : (
              <Copy className="w-[15px] h-[15px]" strokeWidth={1.75} />
            )}
          </button>

          <button
            type="button"
            onClick={handleDownloadAsText}
            className="w-7 h-7 rounded-md flex items-center justify-center hover:text-white hover:bg-white/[0.06] transition cursor-pointer shrink-0"
            title={generatedFiles?.length ? 'Download file' : 'Export markdown'}
            aria-label="Download or export"
          >
            <Download className="w-[15px] h-[15px]" strokeWidth={1.75} />
          </button>

          <button
            type="button"
            onClick={handleSpeakToggle}
            className={`w-7 h-7 rounded-md flex items-center justify-center hover:bg-white/[0.06] transition cursor-pointer shrink-0 ${
              isSpeaking ? 'text-[#8cc2ff]' : 'hover:text-white'
            }`}
            title={isSpeaking ? 'Stop reading' : 'Read aloud'}
            aria-label={isSpeaking ? 'Stop reading' : 'Read aloud'}
          >
            {isSpeaking ? (
              <Square className="w-[13px] h-[13px]" strokeWidth={1.75} />
            ) : (
              <Play className="w-[15px] h-[15px]" strokeWidth={1.75} />
            )}
          </button>

          {onFeedback && (
            <>
              <button
                type="button"
                onClick={() => onFeedback('up')}
                className={`w-7 h-7 rounded-md flex items-center justify-center hover:bg-white/[0.06] transition cursor-pointer shrink-0 ${
                  feedback === 'up' ? 'text-emerald-400' : 'hover:text-white'
                }`}
                title="Good response"
                aria-label="Good response"
              >
                <ThumbsUp className="w-[15px] h-[15px]" strokeWidth={1.75} />
              </button>

              <button
                type="button"
                onClick={() => onFeedback('down')}
                className={`w-7 h-7 rounded-md flex items-center justify-center hover:bg-white/[0.06] transition cursor-pointer shrink-0 ${
                  feedback === 'down' ? 'text-rose-400' : 'hover:text-white'
                }`}
                title="Needs improvement"
                aria-label="Needs improvement"
              >
                <ThumbsDown className="w-[15px] h-[15px]" strokeWidth={1.75} />
              </button>
            </>
          )}

          {onRegenerate && (
            <button
              type="button"
              onClick={onRegenerate}
              className="w-7 h-7 rounded-md flex items-center justify-center hover:text-white hover:bg-white/[0.06] transition cursor-pointer shrink-0"
              title="Regenerate response"
              aria-label="Regenerate response"
            >
              <RotateCw className="w-[15px] h-[15px]" strokeWidth={1.75} />
            </button>
          )}
        </motion.div>
      )}
    </div>
  );
};
