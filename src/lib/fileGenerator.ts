import JSZip from 'jszip';
import { jsPDF } from 'jspdf';
import { GeneratedFileArtifact, GeneratedFileEntry } from '../types';

const EXTENSION_MIME_MAP: Record<string, string> = {
  zip: 'application/zip',
  pdf: 'application/pdf',
  txt: 'text/plain;charset=utf-8',
  md: 'text/markdown;charset=utf-8',
  json: 'application/json;charset=utf-8',
  csv: 'text/csv;charset=utf-8',
  tsv: 'text/tab-separated-values;charset=utf-8',
  html: 'text/html;charset=utf-8',
  htm: 'text/html;charset=utf-8',
  css: 'text/css;charset=utf-8',
  js: 'application/javascript;charset=utf-8',
  mjs: 'application/javascript;charset=utf-8',
  ts: 'text/typescript;charset=utf-8',
  tsx: 'text/typescript;charset=utf-8',
  jsx: 'text/javascript;charset=utf-8',
  py: 'text/x-python;charset=utf-8',
  java: 'text/x-java-source;charset=utf-8',
  c: 'text/x-c;charset=utf-8',
  cpp: 'text/x-c++;charset=utf-8',
  h: 'text/x-c;charset=utf-8',
  go: 'text/x-go;charset=utf-8',
  rs: 'text/x-rust;charset=utf-8',
  php: 'application/x-httpd-php;charset=utf-8',
  rb: 'text/x-ruby;charset=utf-8',
  sh: 'application/x-sh;charset=utf-8',
  bat: 'text/plain;charset=utf-8',
  ps1: 'text/plain;charset=utf-8',
  sql: 'application/sql;charset=utf-8',
  xml: 'application/xml;charset=utf-8',
  yaml: 'application/x-yaml;charset=utf-8',
  yml: 'application/x-yaml;charset=utf-8',
  svg: 'image/svg+xml;charset=utf-8',
  toml: 'application/toml;charset=utf-8',
  ini: 'text/plain;charset=utf-8',
  env: 'text/plain;charset=utf-8',
  rtf: 'application/rtf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export function inferMimeFromFilename(filename: string): string {
  const clean = (filename || '').trim().toLowerCase();
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx !== -1 && dotIdx < clean.length - 1) {
    const ext = clean.slice(dotIdx + 1);
    if (EXTENSION_MIME_MAP[ext]) return EXTENSION_MIME_MAP[ext];
  }
  return 'text/plain;charset=utf-8';
}

export function inferFormatBadge(filename: string, explicitFormat?: string): string {
  const cleanExplicit = (explicitFormat || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleanExplicit) return cleanExplicit.slice(0, 8);
  const clean = (filename || '').trim();
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx !== -1 && dotIdx < clean.length - 1) {
    return clean.slice(dotIdx + 1).toUpperCase().slice(0, 8);
  }
  return 'FILE';
}

function sanitizeFilename(name: string, fallbackExt = 'txt'): string {
  const cleaned = (name || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) return `file.${fallbackExt}`;
  return cleaned;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 2500);
}

function buildPdfBlob(title: string, rawText: string): Blob {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'pt',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 48;
  const marginTop = 54;
  const marginBottom = 50;
  const maxWidth = pageWidth - marginX * 2;
  let y = marginTop;

  if (title && title.trim()) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(17);
    const titleLines = doc.splitTextToSize(title.trim(), maxWidth) as string[];
    doc.text(titleLines, marginX, y);
    y += titleLines.length * 22 + 10;

    doc.setDrawColor(210, 210, 210);
    doc.line(marginX, y - 6, pageWidth - marginX, y - 6);
    y += 10;
  }

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(11);
  const normalizedBody = (rawText || '')
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');

  const paragraphs = normalizedBody.split('\n');
  for (const para of paragraphs) {
    if (!para.trim()) {
      y += 9;
      if (y > pageHeight - marginBottom) {
        doc.addPage();
        y = marginTop;
      }
      continue;
    }
    const wrapped = doc.splitTextToSize(para, maxWidth) as string[];
    for (const line of wrapped) {
      if (y > pageHeight - marginBottom) {
        doc.addPage();
        y = marginTop;
      }
      doc.text(line, marginX, y);
      y += 16;
    }
  }

  return doc.output('blob');
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function buildMinimalDocxBlob(title: string, text: string): Promise<Blob> {
  const zip = new JSZip();
  const fullText = [title ? title.trim() : '', text || ''].filter(Boolean).join('\n\n');
  const paragraphs = fullText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>`)
    .join('');

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );

  zip.folder('_rels')?.file(
    '.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );

  zip.folder('word')?.file(
    'document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${paragraphs}<w:sectPr/></w:body>
</w:document>`
  );

  return zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}

export async function downloadGeneratedArtifact(artifact: GeneratedFileArtifact): Promise<void> {
  const ext = inferFormatBadge(artifact.filename, artifact.format).toLowerCase();
  const safeName = sanitizeFilename(artifact.filename, ext || 'txt');

  // 1. Multi-file or explicit ZIP archive
  if (ext === 'zip' || (Array.isArray(artifact.files) && artifact.files.length > 0)) {
    const zip = new JSZip();
    const entries: GeneratedFileEntry[] =
      Array.isArray(artifact.files) && artifact.files.length > 0
        ? artifact.files
        : [{ path: safeName.replace(/\.zip$/i, '.txt') || 'README.txt', content: artifact.content || '' }];

    for (const entry of entries) {
      const cleanPath = String(entry.path || 'file.txt').replace(/^\/+/, '');
      if (!cleanPath) continue;
      zip.file(cleanPath, typeof entry.content === 'string' ? entry.content : String(entry.content || ''));
    }

    const zipBlob = await zip.generateAsync({ type: 'blob', mimeType: 'application/zip' });
    const zipName = safeName.toLowerCase().endsWith('.zip') ? safeName : `${safeName}.zip`;
    triggerBlobDownload(zipBlob, zipName);
    return;
  }

  // 2. Real binary PDF generation
  if (ext === 'pdf') {
    const pdfBlob = buildPdfBlob(artifact.title, artifact.content || '');
    const pdfName = safeName.toLowerCase().endsWith('.pdf') ? safeName : `${safeName}.pdf`;
    triggerBlobDownload(pdfBlob, pdfName);
    return;
  }

  // 3. Real DOCX OpenXML archive
  if (ext === 'docx') {
    const docxBlob = await buildMinimalDocxBlob(artifact.title, artifact.content || '');
    const docxName = safeName.toLowerCase().endsWith('.docx') ? safeName : `${safeName}.docx`;
    triggerBlobDownload(docxBlob, docxName);
    return;
  }

  // 4. Data URI base64 content if provided
  const rawContent = artifact.content || '';
  if (rawContent.startsWith('data:') && rawContent.includes(';base64,')) {
    const res = await fetch(rawContent);
    const blob = await res.blob();
    triggerBlobDownload(blob, safeName);
    return;
  }

  // 5. Any text, code, markup, data, config, or custom format
  const mime = artifact.mimeType || inferMimeFromFilename(safeName);
  const blob = new Blob([rawContent], { type: mime });
  triggerBlobDownload(blob, safeName);
}

/**
 * Cleanly parses structured :::FILE_ARTIFACT::: blocks (or fenced ```file-artifact JSON blocks)
 * returned by the AI chat backend, and also synthesizes downloadable file cards if the user
 * asked to create a file and the model returned named code blocks.
 */
export function extractFileArtifactsFromText(
  rawText: string,
  userPrompt: string = ''
): {
  cleanText: string;
  thought?: string;
  files: GeneratedFileArtifact[];
  steps: string[];
  stepSummary?: string;
} {
  if (!rawText || typeof rawText !== 'string') {
    return { cleanText: '', files: [], steps: [] };
  }

  const artifacts: GeneratedFileArtifact[] = [];
  const steps: string[] = [];
  const extractedThoughts: string[] = [];
  let stepSummary: string | undefined;
  let workingText = rawText;

  // Strip any raw <thought>/<think>/<thinking> blocks that slipped through
  workingText = workingText.replace(
    /<(?:thought|think|thinking)>([\s\S]*?)<\/(?:thought|think|thinking)>/gi,
    (_m, inner: string) => {
      const t = (inner || '').trim();
      if (t) extractedThoughts.push(t);
      return '';
    }
  );

  // Extract optional :::STEPS::: ... :::END_STEPS::: metadata
  workingText = workingText.replace(
    /:::STEPS:::\s*([\s\S]*?)\s*:::END_STEPS:::/gi,
    (_m, inner: string) => {
      const lines = inner
        .split('\n')
        .map((l) => l.replace(/^[-*\d.)\s]+/, '').trim())
        .filter(Boolean);
      steps.push(...lines);
      if (lines.length > 0 && !stepSummary) {
        stepSummary = `${lines.length} ${lines.length === 1 ? 'step' : 'steps'}`;
      }
      return '';
    }
  );

  const tryParseArtifactJson = (jsonCandidate: string, indexOffset: number): GeneratedFileArtifact | null => {
    const cleanedJson = jsonCandidate
      .trim()
      .replace(/^```(?:json|file-artifact)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    if (!cleanedJson) return null;
    try {
      const parsed = JSON.parse(cleanedJson);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item || typeof item !== 'object') continue;
        const rawFilename =
          typeof item.filename === 'string' && item.filename.trim()
            ? item.filename.trim()
            : typeof item.name === 'string' && item.name.trim()
            ? item.name.trim()
            : Array.isArray(item.files) && item.files.length > 0
            ? 'project-files.zip'
            : 'generated-file.txt';
        const format = inferFormatBadge(rawFilename, item.format);
        const title =
          typeof item.title === 'string' && item.title.trim()
            ? item.title.trim()
            : rawFilename.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ');
        const filesArr: GeneratedFileEntry[] | undefined = Array.isArray(item.files)
          ? item.files
              .filter((f: any) => f && typeof f.path === 'string' && typeof f.content === 'string')
              .map((f: any) => ({ path: f.path, content: f.content }))
          : undefined;
        const singleContent =
          typeof item.content === 'string'
            ? item.content
            : Array.isArray(filesArr) && filesArr.length === 1 && format !== 'ZIP'
            ? filesArr[0].content
            : undefined;

        if (!filesArr?.length && singleContent === undefined) continue;

        if (Array.isArray(item.steps)) {
          item.steps
            .filter((s: any) => typeof s === 'string' && s.trim())
            .forEach((s: string) => steps.push(s.trim()));
        }
        if (typeof item.stepSummary === 'string' && item.stepSummary.trim()) {
          stepSummary = item.stepSummary.trim();
        }

        const artifact: GeneratedFileArtifact = {
          id: `file_${Date.now()}_${indexOffset}_${i}`,
          title,
          filename: rawFilename,
          format,
          mimeType:
            typeof item.mimeType === 'string' && item.mimeType.trim()
              ? item.mimeType.trim()
              : inferMimeFromFilename(rawFilename),
          ...(singleContent !== undefined ? { content: singleContent } : {}),
          ...(filesArr && filesArr.length > 0 ? { files: filesArr } : {}),
        };
        return artifact;
      }
    } catch {
      // Ignore malformed JSON blocks safely
    }
    return null;
  };

  // Extract :::FILE_ARTIFACT::: ... :::END_FILE_ARTIFACT:::
  let blockIdx = 0;
  workingText = workingText.replace(
    /:::FILE_ARTIFACT:::\s*([\s\S]*?)\s*:::END_FILE_ARTIFACT:::/gi,
    (fullMatch, inner: string) => {
      const parsed = tryParseArtifactJson(inner, blockIdx++);
      if (parsed) {
        artifacts.push(parsed);
        return '';
      }
      return fullMatch;
    }
  );

  // Extract ```file-artifact ... ```
  workingText = workingText.replace(
    /```file-artifact\s*([\s\S]*?)\s*```/gi,
    (fullMatch, inner: string) => {
      const parsed = tryParseArtifactJson(inner, blockIdx++);
      if (parsed) {
        artifacts.push(parsed);
        return '';
      }
      return fullMatch;
    }
  );

  // Also detect plain ```json blocks that specifically carry our file artifact schema
  workingText = workingText.replace(
    /```json\s*(\{[\s\S]*?"filename"\s*:[\s\S]*?(?:"files"|"content")\s*:[\s\S]*?\})\s*```/gi,
    (fullMatch, inner: string) => {
      const parsed = tryParseArtifactJson(inner, blockIdx++);
      if (parsed) {
        artifacts.push(parsed);
        return '';
      }
      return fullMatch;
    }
  );

  // Smart fallback: if the user explicitly asked to make/create/export a file in any format
  // and the LLM answered with markdown code block(s) instead of :::FILE_ARTIFACT:::, convert seamlessly!
  const asksForFileCreation =
    /\b(make|create|write|build|generate|export|give|save|download)\b[\s\S]{0,60}\b(file|files|zip|pdf|csv|json|txt|html|css|js|ts|py|python|sql|xml|yaml|yml|svg|markdown|md|docx?|script|archive|project|bot|config)\b|\b(?:in|as)\s+\.?(?:zip|pdf|csv|json|txt|html|css|js|ts|py|sql|xml|yaml|yml|svg|md|docx?)\b/i.test(
      userPrompt
    );

  if (artifacts.length === 0 && asksForFileCreation) {
    const extReqMatch = userPrompt.match(
      /\b\.?(zip|pdf|csv|tsv|json|txt|html|css|js|jsx|ts|tsx|py|java|cpp|c|go|rs|php|rb|sh|bat|ps1|sql|xml|yaml|yml|svg|md|docx?|rtf|toml|ini|env)\b/i
    );
    const requestedExt = extReqMatch ? extReqMatch[1].toLowerCase() : '';

    const codeMatches = [...workingText.matchAll(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g)];
    if (codeMatches.length > 1 || requestedExt === 'zip') {
      const entries: GeneratedFileEntry[] = codeMatches.map((m, idx) => {
        const lang = (m[1] || requestedExt || 'txt').toLowerCase();
        const ext =
          lang === 'python'
            ? 'py'
            : lang === 'javascript'
            ? 'js'
            : lang === 'typescript'
            ? 'ts'
            : lang === 'bash' || lang === 'shell'
            ? 'sh'
            : lang || 'txt';
        const firstLineComment = m[2].match(/^(?:#|\/\/|<!--)\s*([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+)/);
        const entryPath = firstLineComment ? firstLineComment[1] : `file-${idx + 1}.${ext}`;
        return { path: entryPath, content: m[2].trim() };
      });
      if (entries.length > 0) {
        const slug =
          userPrompt
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 28) || 'generated-files';
        artifacts.push({
          id: `file_${Date.now()}_fallback_zip`,
          title: slug.replace(/-/g, ' ').replace(/^\w/, (c) => c.toUpperCase()),
          filename: `${slug}.zip`,
          format: 'ZIP',
          mimeType: 'application/zip',
          files: entries,
        });
      }
    } else if (codeMatches.length === 1) {
      const lang = (codeMatches[0][1] || '').toLowerCase();
      const langExt =
        requestedExt ||
        (lang === 'python'
          ? 'py'
          : lang === 'javascript'
          ? 'js'
          : lang === 'typescript'
          ? 'ts'
          : lang === 'bash' || lang === 'shell'
          ? 'sh'
          : lang === 'markdown'
          ? 'md'
          : lang || 'txt');
      const slug =
        userPrompt
          .toLowerCase()
          .replace(/\b(make|create|generate|write|a|an|the|file|for|me|in)\b/g, ' ')
          .trim()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 28) || 'generated-file';
      const filename = `${slug}.${langExt}`;
      artifacts.push({
        id: `file_${Date.now()}_fallback_single`,
        title: slug.replace(/-/g, ' ').replace(/^\w/, (c) => c.toUpperCase()),
        filename,
        format: langExt.toUpperCase(),
        mimeType: inferMimeFromFilename(filename),
        content: codeMatches[0][2].trim(),
      });
    } else if (
      requestedExt &&
      /^(pdf|txt|md|csv|json|html|svg|docx?|rtf)$/i.test(requestedExt) &&
      workingText.trim().length > 20
    ) {
      const slug =
        userPrompt
          .toLowerCase()
          .replace(/\b(make|create|generate|write|a|an|the|file|for|me|in|as)\b/g, ' ')
          .trim()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 28) || 'document';
      const filename = `${slug}.${requestedExt}`;
      artifacts.push({
        id: `file_${Date.now()}_fallback_doc`,
        title: slug.replace(/-/g, ' ').replace(/^\w/, (c) => c.toUpperCase()),
        filename,
        format: requestedExt.toUpperCase(),
        mimeType: inferMimeFromFilename(filename),
        content: workingText.trim(),
      });
    }
  }

  if (steps.length > 0 && !stepSummary) {
    stepSummary = `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`;
  } else if (artifacts.length > 0 && !stepSummary) {
    const fileCount = artifacts.reduce(
      (acc, a) => acc + (a.files?.length ? a.files.length : 1),
      0
    );
    if (fileCount > 1) {
      stepSummary = `${fileCount} files created`;
    }
  }

  const combinedThought = extractedThoughts.join('\n\n').trim();

  return {
    cleanText: workingText.replace(/\n{3,}/g, '\n\n').trim(),
    ...(combinedThought ? { thought: combinedThought } : {}),
    files: artifacts,
    steps,
    stepSummary,
  };
}
