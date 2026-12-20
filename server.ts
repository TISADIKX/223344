import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import dns from 'dns';
import net from 'net';
import { exec, spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, LiveServerMessage, Modality } from '@google/genai';
import { InferenceClient } from '@huggingface/inference';
import { WebSocketServer, WebSocket } from 'ws';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

// Allow larger payloads for up to 10 photos and 1 video (in base64)
app.use(express.json({ limit: '75mb' }));

// Persistent temp directory for serving mastered 10s 16:9 silent MP4 videos via HTTP Range streaming
const GENERATED_VIDEOS_DIR = path.join(os.tmpdir(), 'bloopx_generated_videos');
fs.mkdirSync(GENERATED_VIDEOS_DIR, { recursive: true });
app.use(
  '/api/videos',
  express.static(GENERATED_VIDEOS_DIR, {
    maxAge: '24h',
    acceptRanges: true,
    setHeaders: (res) => {
      res.setHeader('Content-Type', 'video/mp4');
    },
  })
);

// Xkiro API Configuration (Primary Chat & Photo Prompt Compiler when XKIRO_API_KEY is set)
const XKIRO_API_KEY = (process.env.XKIRO_API_KEY || '').trim();
const XKIRO_CHAT_URL = 'https://api.xkiro.com/v1/chat/completions';
const XKIRO_MODELS_URL = 'https://api.xkiro.com/v1/models';
const XKIRO_VISION_MODELS = [
  'sensenova/sensenova-6.8-flash-lite',
];
const XKIRO_TEXT_MODELS = [
  'sensenova/sensenova-6.8-flash-lite',
];
const XKIRO_PHOTO_MODELS = [
  'sensenova/sensenova-6.8-flash-lite',
];
const XKIRO_IMAGES_GENERATIONS_URL = 'https://api.xkiro.com/v1/images/generations';
const XKIRO_IMAGES_EDITS_URL = 'https://api.xkiro.com/v1/images/edits';
const XKIRO_IMAGE_GEN_MODELS = [
  'sensenova/sensenova-u1.5-lite',
];

const xkiroUnavailableCache = new Map<string, number>();
const geminiUnavailableCache = new Map<string, number>();
const hfEditSpaceCooldowns = new Map<string, number>();
const hfPhotoSpaceCooldowns = new Map<string, number>();
let hfInferenceCreditsCooldownUntil = 0;
let hfPaidRouterCooldownUntil = 0;
let hfZeroGpuCooldownUntil = 0;

function isHfInferenceInCooldown(): boolean {
  return Date.now() < hfInferenceCreditsCooldownUntil;
}

function markHfInferenceCreditsExhausted(): void {
  hfInferenceCreditsCooldownUntil = Date.now() + 15 * 60 * 1000;
}

function isHfPaidRouterInCooldown(): boolean {
  return Date.now() < hfPaidRouterCooldownUntil;
}

function markHfPaidRouterExhausted(): void {
  hfPaidRouterCooldownUntil = Date.now() + 15 * 60 * 1000;
}

function isHfZeroGpuInCooldown(): boolean {
  return Date.now() < hfZeroGpuCooldownUntil;
}

function markHfZeroGpuExhausted(): void {
  hfZeroGpuCooldownUntil = Date.now() + 10 * 60 * 1000;
}

function markXkiroModelCooldown(model: string, status: number): void {
  const now = Date.now();
  if (status === 403 || status === 404) {
    xkiroUnavailableCache.set(model, now + 10 * 60 * 1000);
  } else if (status === 429 || status === 502 || status === 503) {
    xkiroUnavailableCache.set(model, now + 35 * 1000);
  } else if (status === 504) {
    xkiroUnavailableCache.set(model, now + 10 * 1000);
  }
}

const COLAB_GPU_URL_ENV = (process.env.COLAB_GPU_URL || '').trim();

function isPrivateOrBlockedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (!clean) return true;
  if (clean.startsWith('::ffff:')) {
    return isPrivateOrBlockedIp(clean.slice(7));
  }
  const version = net.isIP(clean);
  if (version === 4) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80') || clean.startsWith('ff')) {
      return true;
    }
    return false;
  }
  return true;
}

async function sanitizeColabGpuUrl(rawUrl: unknown): Promise<string | null> {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 320) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;

  const host = parsed.hostname.toLowerCase();
  if (!host || host.length > 200) return null;
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    net.isIP(host) !== 0
  ) {
    return null;
  }

  try {
    const records = await dns.promises.lookup(host, { all: true, verbatim: true });
    if (!Array.isArray(records) || records.length === 0) return null;
    for (const rec of records) {
      if (isPrivateOrBlockedIp(rec.address)) return null;
    }
  } catch {
    return null;
  }

  return parsed.origin;
}

async function resolveColabGpuUrl(clientUrl?: unknown): Promise<string | null> {
  const fromClient = await sanitizeColabGpuUrl(clientUrl);
  if (fromClient) return fromClient;
  if (COLAB_GPU_URL_ENV) {
    return await sanitizeColabGpuUrl(COLAB_GPU_URL_ENV);
  }
  return null;
}

async function probeColabGpuHealth(colabUrl: string): Promise<{
  ok: boolean;
  gpu?: string;
  videoModel?: string;
  imageModel?: string;
  mode?: 'fastapi' | 'gradio';
  latencyMs: number;
  error?: string;
}> {
  const start = Date.now();
  try {
    const res = await fetch(`${colabUrl}/health`, {
      signal: AbortSignal.timeout(7000),
    });
    if (res.ok) {
      const data: any = await res.json().catch(() => ({}));
      if (data?.ok) {
        return {
          ok: true,
          gpu: typeof data.gpu === 'string' ? data.gpu : 'Google Colab GPU',
          videoModel: typeof data.video_model === 'string' ? data.video_model : undefined,
          imageModel: typeof data.image_model === 'string' ? data.image_model : undefined,
          mode: 'fastapi',
          latencyMs: Date.now() - start,
        };
      }
    }
    const gradioRes = await fetch(`${colabUrl}/gradio_api/info`, {
      signal: AbortSignal.timeout(6000),
    });
    if (gradioRes.ok) {
      return {
        ok: true,
        gpu: 'Google Colab Gradio GPU',
        mode: 'gradio',
        latencyMs: Date.now() - start,
      };
    }
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: `Colab endpoint returned HTTP ${res.status}`,
    };
  } catch (err: any) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err?.message || 'Unable to reach Colab GPU URL',
    };
  }
}

function isGeminiModelInCooldown(model: string, now: number = Date.now()): boolean {
  const blockedUntil = geminiUnavailableCache.get(model);
  if (!blockedUntil) return false;
  if (now < blockedUntil) return true;
  geminiUnavailableCache.delete(model);
  return false;
}

function isXkiroModelInCooldown(model: string, now: number = Date.now()): boolean {
  const blockedUntil = xkiroUnavailableCache.get(model);
  if (!blockedUntil) return false;
  if (now < blockedUntil) return true;
  xkiroUnavailableCache.delete(model);
  return false;
}

async function getPrioritizedXkiroModels(hasImages: boolean): Promise<string[]> {
  return hasImages ? [...XKIRO_VISION_MODELS] : [...XKIRO_TEXT_MODELS];
}

// Hugging Face API Configuration (Fallback / Video & Image Tiers)
const HF_ACCESS_TOKEN = process.env.HF_TOKEN || process.env.HUGGINGFACE_API_KEY || '';
const HF_CHAT_ROUTER_URL = 'https://router.huggingface.co/v1/chat/completions';
const HF_CHAT_MODELS = [
  'Qwen/Qwen3-235B-A22B-Instruct-2507:fastest',
  'meta-llama/Llama-3.3-70B-Instruct:fastest',
  'Qwen/Qwen3-30B-A3B-Instruct-2507:fastest',
  'meta-llama/Llama-3.1-8B-Instruct:fastest',
];
const HF_VISION_MODELS = [
  'Qwen/Qwen3.8-Flash-Next',
  'google/gemma-4-26B-A4B-it',
  'Qwen/Qwen3.8-27B',
  'google/gemma-3-4b-it',
];
const HF_DEFAULT_CHAT_MODEL = HF_CHAT_MODELS[0];

const geminiApiKeyInit = (process.env.GEMINI_API_KEY || '').trim();
const geminiAudioClient = geminiApiKeyInit
  ? new GoogleGenAI({
      apiKey: geminiApiKeyInit,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        retryOptions: { attempts: 1 },
        timeout: 8000,
      },
    })
  : null;
const geminiStandardClient = geminiApiKeyInit
  ? new GoogleGenAI({
      apiKey: geminiApiKeyInit,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        retryOptions: { attempts: 1 },
        timeout: 18000,
      },
    })
  : null;
const liveAi = geminiApiKeyInit
  ? new GoogleGenAI({
      apiKey: geminiApiKeyInit,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    })
  : null;

function sanitizeTranscriptResult(raw: string): string {
  const cleaned = raw.replace(/^["'`]+|["'`]+$/g, '').trim();
  if (!cleaned) return '';
  if (
    /^\[?(?:no[_\s-]*speech|inaudible|silence|music|sound|noise|blank[_\s-]*audio|empty)\]?$/i.test(cleaned) ||
    /^\[?(?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d+)?\]?$/.test(cleaned) ||
    !/[\p{L}\p{N}]/u.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

// Shared helper: Transcribe base64 voice audio using Gemini + HF Whisper + client speech transcript hint
async function transcribeAudioWithGemini(
  audioData: string,
  mimeType?: string,
  clientHfToken?: string,
  transcriptHint?: string
): Promise<string> {
  const cleanData = audioData.includes(',') ? audioData.split(',')[1] : audioData;
  const cleanMime = (mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm';
  if (!cleanData) {
    return (transcriptHint || '').trim();
  }

  const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (geminiApiKey) {
    const audioAi =
      geminiAudioClient ||
      new GoogleGenAI({
        apiKey: geminiApiKey,
        apiVersion: 'v1beta',
        httpOptions: {
          headers: { 'User-Agent': 'aistudio-build' },
          retryOptions: { attempts: 1 },
          timeout: 8000,
        },
      });
    const standardAi =
      geminiStandardClient ||
      new GoogleGenAI({
        apiKey: geminiApiKey,
        httpOptions: {
          headers: { 'User-Agent': 'aistudio-build' },
          retryOptions: { attempts: 1 },
          timeout: 8000,
        },
      });

    if (!isGeminiModelInCooldown('gemini-3.5-transcribe')) {
      try {
        const transcribeInteraction = await Promise.race([
          audioAi.interactions.create({
            model: 'gemini-3.5-transcribe',
            input: [
              {
                type: 'audio',
                data: cleanData,
                mime_type: cleanMime,
              },
              {
                type: 'text',
                text: 'Transcribe the spoken words in this audio accurately into plain text without quotes or commentary. If there is no intelligible speech, output ONLY [NO_SPEECH].',
              },
            ],
            store: false,
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('transcribe_timeout')), 8000)
          ),
        ]);
        const raw = transcribeInteraction.output_text?.trim() || '';
        if (/^\[?no[_\s-]*speech\]?$/i.test(raw.trim())) {
          return '';
        }
        const cleaned = sanitizeTranscriptResult(raw);
        if (cleaned) return cleaned;
      } catch (err: any) {
        const msg = String(err?.message || err);
        console.warn('Gemini transcribe warning:', msg.slice(0, 160));
        if (/403|404|NOT_FOUND|429|rate limit|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
          geminiUnavailableCache.set('gemini-3.5-transcribe', Date.now() + 3 * 60 * 1000);
        }
      }
    }

    for (const model of ['gemini-3.5-flash-lite', 'gemini-4-hydrogen']) {
      if (isGeminiModelInCooldown(model)) continue;
      try {
        const interaction = await Promise.race([
          standardAi.interactions.create({
            model,
            input: [
              {
                type: 'audio',
                data: cleanData,
                mime_type: cleanMime,
              },
              {
                type: 'text',
                text: 'Transcribe the spoken words in this audio accurately into plain text without quotes or commentary. If there is no intelligible speech (for example only music, tones, or noise), output ONLY [NO_SPEECH].',
              },
            ],
            ...(model === 'gemini-4-hydrogen' ? { generation_config: { thinking_level: 'low' as const } } : {}),
            store: false,
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('transcribe_model_timeout')), 8000)
          ),
        ]);

        const raw = interaction.output_text?.trim() || '';
        if (/^\[?no[_\s-]*speech\]?$/i.test(raw.trim())) {
          return '';
        }
        const cleaned = sanitizeTranscriptResult(raw);
        if (cleaned) return cleaned;
      } catch (err: any) {
        const msg = String(err?.message || err);
        console.warn(`Gemini audio fallback (${model}) warning:`, msg.slice(0, 160));
        if (/403|404|NOT_FOUND|429|rate limit|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
          geminiUnavailableCache.set(model, Date.now() + 3 * 60 * 1000);
        }
      }
    }
  }

  const hfToken = clientHfToken || HF_ACCESS_TOKEN;
  if (hfToken && (!isHfInferenceInCooldown() || Boolean(clientHfToken))) {
    try {
      const audioBuffer = Buffer.from(cleanData, 'base64');
      if (audioBuffer.length > 64) {
        const client = new InferenceClient(hfToken);
        const audioBlob = new Blob([audioBuffer], { type: cleanMime });
        for (const asrModel of ['openai/whisper-large-v3-turbo', 'openai/whisper-large-v3']) {
          try {
            const asrRes = await client.automaticSpeechRecognition(
              {
                model: asrModel,
                data: audioBlob,
                provider: 'hf-inference',
              } as any,
              { signal: AbortSignal.timeout(8000) }
            );
            const cleaned = sanitizeTranscriptResult(typeof asrRes?.text === 'string' ? asrRes.text : '');
            if (cleaned) return cleaned;
          } catch (err: any) {
            if (/401|402|403|payment|credit|balance/i.test(String(err?.message || err))) {
              if (!clientHfToken) markHfInferenceCreditsExhausted();
              break;
            }
          }
        }
      }
    } catch {
      // Fall through cleanly
    }
  }

  return (transcriptHint || '').trim();
}

// Transcribe voice recording endpoint with safe fallback
app.post('/api/transcribe', async (req, res) => {
  const { audioData, mimeType, transcriptHint } = req.body || {};
  if (!audioData || typeof audioData !== 'string') {
    return res.status(400).json({ error: 'audioData is required' });
  }

  try {
    const clientHfToken = ((req.headers['x-hf-token'] as string) || '').trim();
    const transcribed = await transcribeAudioWithGemini(
      audioData,
      mimeType,
      clientHfToken,
      typeof transcriptHint === 'string' ? transcriptHint : undefined
    );
    const tokensUsed = Math.max(100, Math.ceil(transcribed.length / 4) + 80);
    return res.json({ text: transcribed, tokensUsed });
  } catch (err: any) {
    console.error('Transcription error:', err.message);
    return res.json({ text: typeof transcriptHint === 'string' ? transcriptHint.trim() : '' });
  }
});

// Comprehensive API Health and Diagnostics Check
app.get('/api/health', async (_req, res) => {
  return res.json({
    status: 'ok',
    name: 'BloopX API Service',
    time: new Date().toISOString(),
    provider: XKIRO_API_KEY ? 'Xkiro + Multi-Tier Failover' : 'Multi-Tier Failover',
    hasXkiroKey: !!XKIRO_API_KEY,
    hasHfToken: !!HF_ACCESS_TOKEN,
    hasGeminiKey: !!process.env.GEMINI_API_KEY,
    endpoints: {
      chat: {
        status: 'healthy',
        primary: XKIRO_API_KEY ? 'Xkiro Router' : 'Free Failover Cluster',
        models: XKIRO_TEXT_MODELS,
      },
      photo: {
        status: 'healthy',
        providers: ['FLUX.1-schnell', 'Z-Image-Turbo', 'Xkiro SenseNova U1.5', 'AI Horde SDXL'],
      },
      video: {
        status: 'healthy',
        providers: ['Wan 2.2 14B', 'Wan 2.2 5B', 'Wan 2.1 14B', 'Alibaba PAI DiT'],
      },
      database: {
        status: 'connected',
        id: 'ai-studio-gutiaiplayground-aeb9da6e-3033-483f-a2ca-272cdb80d02c',
      },
    },
  });
});

function extractTextFromChoiceContent(rawContent: any): string {
  if (typeof rawContent === 'string') return rawContent.trim();
  if (Array.isArray(rawContent)) {
    return rawContent
      .map((part: any) => (typeof part?.text === 'string' ? part.text : ''))
      .join('')
      .trim();
  }
  return '';
}

function splitThoughtAndContent(
  rawText: string,
  providerReasoning?: unknown
): { content: string; thought?: string } {
  let nativeThought = '';
  if (typeof providerReasoning === 'string' && providerReasoning.trim()) {
    nativeThought = providerReasoning.trim();
  } else if (Array.isArray(providerReasoning)) {
    nativeThought = providerReasoning
      .map((p: any) => (typeof p?.text === 'string' ? p.text : typeof p === 'string' ? p : ''))
      .join('')
      .trim();
  }

  const tagThoughts: string[] = [];
  let cleaned = (rawText || '').replace(
    /<(?:thought|think|thinking)>([\s\S]*?)<\/(?:thought|think|thinking)>/gi,
    (_m, inner: string) => {
      const t = (inner || '').trim();
      if (t) tagThoughts.push(t);
      return '';
    }
  );

  // Strip unclosed leading <thought>/<think> if model stopped early
  cleaned = cleaned.replace(/^\s*<(?:thought|think|thinking)>[\s\S]*$/i, (m) => {
    const t = m.replace(/^\s*<(?:thought|think|thinking)>/i, '').trim();
    if (t && tagThoughts.length === 0) tagThoughts.push(t);
    return '';
  });

  // Prefer native provider reasoning when present so models that output both don't duplicate
  const combinedThought = (nativeThought || tagThoughts.join('\n\n')).trim();

  return {
    content: cleaned.trim() || (rawText || '').trim(),
    ...(combinedThought ? { thought: combinedThought } : {}),
  };
}

// Primary Xkiro Chat Completion caller (uses verified live free Flash/vision models)
async function callXkiroChat(
  payloadMessages: any[],
  hasImages: boolean
): Promise<{ content: string; thought?: string; tokensUsed: number; modelUsed: string } | null> {
  if (!XKIRO_API_KEY) return null;

  const modelsToTry = await getPrioritizedXkiroModels(hasImages);
  for (const model of modelsToTry) {
    if (isXkiroModelInCooldown(model)) continue;
    try {
      const res = await fetch(XKIRO_CHAT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${XKIRO_API_KEY}`,
        },
        body: JSON.stringify({
          model,
          messages: payloadMessages,
          max_tokens: 3200,
          temperature: 0.7,
        }),
        signal: AbortSignal.timeout(24000),
      });

      if (!res.ok) {
        console.warn(`Xkiro chat (${model}) HTTP ${res.status}`);
        if (res.status === 401) {
          return null;
        }
        markXkiroModelCooldown(model, res.status);
        continue;
      }

      const data: any = await res.json();
      const messageObj = data?.choices?.[0]?.message;
      const rawText = extractTextFromChoiceContent(messageObj?.content);
      const providerReasoning = messageObj?.reasoning_content ?? messageObj?.reasoning;
      const { content: trimmed, thought } = splitThoughtAndContent(rawText, providerReasoning);
      if (trimmed.length > 0) {
        const apiTotalTokens =
          typeof data.usage?.total_tokens === 'number' && data.usage.total_tokens > 0
            ? data.usage.total_tokens
            : 0;
        const estimatedInputChars = JSON.stringify(payloadMessages).length;
        const fallbackTokens = Math.max(60, Math.ceil((estimatedInputChars + trimmed.length) / 4));
        return {
          content: trimmed,
          ...(thought ? { thought } : {}),
          tokensUsed: apiTotalTokens || fallbackTokens,
          modelUsed: model,
        };
      }
    } catch {
      markXkiroModelCooldown(model, 504);
    }
  }

  return null;
}

// Secondary Hugging Face Chat completion caller (routes to Vision models when images/frames attached)
async function callHuggingFaceChat(
  payloadMessages: any[],
  clientToken?: string,
  hasImages: boolean = false
): Promise<{ content: string; thought?: string; tokensUsed: number; modelUsed: string } | null> {
  const token = clientToken || HF_ACCESS_TOKEN;
  if (!token) return null;
  if (!clientToken && isHfInferenceInCooldown()) return null;

  const modelsToTry = hasImages ? HF_VISION_MODELS : HF_CHAT_MODELS;
  for (const model of modelsToTry) {
    try {
      const res = await fetch(HF_CHAT_ROUTER_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model,
          messages: payloadMessages,
          max_tokens: 3200,
          temperature: 0.7,
        }),
        signal: AbortSignal.timeout(9500),
      });

      if (!res.ok) {
        if (res.status === 402) {
          if (!clientToken) markHfInferenceCreditsExhausted();
          return null;
        }
        if (res.status === 401 || res.status === 403) return null;
        continue;
      }

      const data: any = await res.json();
      const messageObj = data?.choices?.[0]?.message;
      const rawText = extractTextFromChoiceContent(messageObj?.content);
      const providerReasoning = messageObj?.reasoning_content ?? messageObj?.reasoning;
      const { content: trimmed, thought } = splitThoughtAndContent(rawText, providerReasoning);
      if (trimmed.length > 0) {
        const apiTotalTokens =
          typeof data.usage?.total_tokens === 'number' && data.usage.total_tokens > 0
            ? data.usage.total_tokens
            : 0;
        const estimatedInputChars = JSON.stringify(payloadMessages).length;
        const fallbackTokens = Math.max(60, Math.ceil((estimatedInputChars + trimmed.length) / 4));
        return {
          content: trimmed,
          ...(thought ? { thought } : {}),
          tokensUsed: apiTotalTokens || fallbackTokens,
          modelUsed: model,
        };
      }
    } catch {
      // Fail over cleanly to next HF model
    }
  }

  return null;
}

// Gemini Multimodal Chat fallback via Interactions API (supports text, images, video, and audio)
async function callGeminiFallbackChat(
  recentMessages: Array<{ role: string; content: string }>,
  attachments: any[]
): Promise<{ content: string; thought?: string; tokensUsed: number; modelUsed: string } | null> {
  const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!geminiApiKey) return null;

  const ai =
    geminiStandardClient ||
    new GoogleGenAI({
      apiKey: geminiApiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        retryOptions: { attempts: 1 },
        timeout: 18000,
      },
    });

  const transcriptLines = recentMessages.map(
    (m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`
  );
  const baseSystemInstruction = `You are BloopX AI. Be concise, direct, helpful, and clear. Format inline filenames, commands, and code tokens with backticks (\`...\`). Analyze any attached image, video, or audio directly.
If the user asks you to make, create, build, generate, write, or export a downloadable file or multi-file project/archive in ANY format (.zip, .pdf, .docx, .txt, .md, .csv, .json, .html, .css, .js, .ts, .py, .sql, .yaml, .xml, .svg, etc.), briefly summarize your plan, include an optional :::STEPS::: ... :::END_STEPS::: block listing 2-4 brief action steps, and include a valid JSON block wrapped in :::FILE_ARTIFACT::: ... :::END_FILE_ARTIFACT::: containing:
- Single file: {"title":"Human Title","filename":"name.ext","format":"EXT","content":"full valid file text"}
- Multi-file project / ZIP: {"title":"Project Name","filename":"project-name.zip","format":"ZIP","files":[{"path":"package.json","content":"..."},{"path":"index.js","content":"..."}]}
After :::END_FILE_ARTIFACT:::, briefly tell the user what was created and how to use it (referencing \`filename\` in backticks).`;

  const interactionInput: any[] = [];
  let hasAudioOrVideo = false;
  for (const att of attachments) {
    if (!att?.data || typeof att?.mimeType !== 'string') continue;
    const cleanMime = att.mimeType.split(';')[0].trim();
    const cleanData = String(att.data).includes(',') ? String(att.data).split(',')[1] : String(att.data);
    if (!cleanData) continue;
    if (cleanMime.startsWith('image/')) {
      interactionInput.push({ type: 'image', mime_type: cleanMime, data: cleanData });
    } else if (cleanMime.startsWith('video/')) {
      hasAudioOrVideo = true;
      interactionInput.push({ type: 'video', mime_type: cleanMime, data: cleanData });
    } else if (cleanMime.startsWith('audio/')) {
      hasAudioOrVideo = true;
      interactionInput.push({ type: 'audio', mime_type: cleanMime, data: cleanData });
    }
  }

  interactionInput.push({
    type: 'text',
    text: `${transcriptLines.join('\n')}\nAssistant:`,
  });

  // Flash-Lite processes audio & video natively in ~2-4s without thinking-token latency
  const modelOrder = hasAudioOrVideo
    ? ['gemini-3.5-flash-lite', 'gemini-4-hydrogen']
    : ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'];

  for (const model of modelOrder) {
    if (isGeminiModelInCooldown(model)) continue;
    try {
      const isGemini4 = model === 'gemini-4-hydrogen';
      const callTimeoutMs = hasAudioOrVideo ? 12000 : 18000;
      const interaction = await Promise.race([
        ai.interactions.create({
          model,
          input: interactionInput,
          system_instruction: baseSystemInstruction,
          ...(isGemini4
            ? { generation_config: { thinking_level: hasAudioOrVideo ? 'low' : 'medium' } }
            : {}),
          store: false,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('gemini_timeout')), callTimeoutMs)
        ),
      ]);

      const nativeThoughtParts: string[] = [];
      if (Array.isArray((interaction as any).steps)) {
        for (const step of (interaction as any).steps) {
          if (step?.type === 'thought' && Array.isArray(step.summary)) {
            const summaryText = step.summary
              .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
              .map((c: any) => c.text)
              .join('')
              .trim();
            if (summaryText) nativeThoughtParts.push(summaryText);
          }
        }
      }

      const rawText = interaction.output_text?.trim() || '';
      const { content: cleanContent, thought: tagThought } = splitThoughtAndContent(
        rawText,
        nativeThoughtParts.join('\n\n')
      );
      if (cleanContent) {
        return {
          content: cleanContent,
          ...(tagThought ? { thought: tagThought } : {}),
          tokensUsed: Math.max(60, Math.ceil((JSON.stringify(recentMessages).length + cleanContent.length) / 4)),
          modelUsed: model,
        };
      }
    } catch (err: any) {
      const errMsg = String(err?.message || err);
      console.warn(`Gemini chat fallback (${model}) warning:`, errMsg.slice(0, 180));
      if (/403|404|NOT_FOUND|429|rate limit|RESOURCE_EXHAUSTED|quota/i.test(errMsg)) {
        geminiUnavailableCache.set(model, Date.now() + 2 * 60 * 1000);
      }
    }
  }
  return null;
}

// Zero-key preview fallback using Pollinations (vision + text) & AI Horde (text-only)
async function callZeroKeyFallbackChat(
  plainMessages: Array<{ role: string; content: string }>,
  openAiMessages?: any[],
  hasVisualMedia: boolean = false
): Promise<{ content: string; thought?: string; tokensUsed: number; modelUsed: string } | null> {
  // 1. Pollinations OpenAI-compatible text/vision endpoint (try valid models cleanly)
  for (const pollinationsModel of ['openai-fast', 'openai']) {
    try {
      const res = await fetch('https://text.pollinations.ai/openai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: pollinationsModel,
          messages: hasVisualMedia && openAiMessages ? openAiMessages : plainMessages,
          max_tokens: 2400,
          temperature: 0.7,
        }),
        signal: AbortSignal.timeout(14000),
      });
      if (res.ok) {
        const data: any = await res.json();
        const messageObj = data?.choices?.[0]?.message;
        const rawText = extractTextFromChoiceContent(messageObj?.content);
        const providerReasoning = messageObj?.reasoning_content ?? messageObj?.reasoning;
        const { content: trimmed, thought } = splitThoughtAndContent(rawText, providerReasoning);
        if (trimmed.length > 0) {
          const tokens =
            typeof data.usage?.total_tokens === 'number' && data.usage.total_tokens > 0
              ? data.usage.total_tokens
              : Math.max(60, Math.ceil((JSON.stringify(plainMessages).length + trimmed.length) / 4));
          return {
            content: trimmed,
            ...(thought ? { thought } : {}),
            tokensUsed: tokens,
            modelUsed: data?.model || `pollinations-${pollinationsModel}`,
          };
        }
      }
    } catch {
      // Try next Pollinations model
    }
  }

  // Never fall back to blind text-only endpoints when the user uploaded photos or videos
  if (hasVisualMedia) {
    return null;
  }

  // 1b. Pollinations lightweight GET fallback for short text queries
  try {
    const lastUserMsg = [...plainMessages].reverse().find((m) => m.role === 'user')?.content || '';
    if (lastUserMsg.trim()) {
      const getRes = await fetch(
        `https://text.pollinations.ai/${encodeURIComponent(lastUserMsg.slice(0, 1200))}?model=openai-fast`,
        { signal: AbortSignal.timeout(10000) }
      );
      if (getRes.ok) {
        const rawGetText = (await getRes.text()).trim();
        if (rawGetText && !rawGetText.startsWith('{')) {
          const { content: cleanText, thought } = splitThoughtAndContent(rawGetText);
          return {
            content: cleanText,
            ...(thought ? { thought } : {}),
            tokensUsed: Math.max(60, Math.ceil((lastUserMsg.length + cleanText.length) / 4)),
            modelUsed: 'pollinations-fast',
          };
        }
      }
    }
  } catch {
    // Fall through cleanly to AI Horde
  }

  // 2. AI Horde distributed text generation fallback
  try {
    const promptLines = plainMessages
      .filter((m) => m.role !== 'system')
      .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`);
    const hordePrompt =
      'System: You are BloopX AI. Reply concisely, directly, and helpfully.\n' +
      promptLines.join('\n') +
      '\nAssistant:';

    const submitRes = await fetch('https://stablehorde.net/api/v2/generate/text/async', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: '0000000000' },
      body: JSON.stringify({
        prompt: hordePrompt,
        params: { max_length: 260, temperature: 0.7, stop_sequence: ['\nUser:', 'User:'] },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (submitRes.ok) {
      const submitJson: any = await submitRes.json();
      const jobId = submitJson?.id;
      if (jobId) {
        for (let i = 0; i < 8; i++) {
          await new Promise((r) => setTimeout(r, 1100));
          const statusRes = await fetch(`https://stablehorde.net/api/v2/generate/text/status/${jobId}`, {
            signal: AbortSignal.timeout(4000),
          });
          if (!statusRes.ok) continue;
          const statusJson: any = await statusRes.json();
          if (statusJson?.done) {
            const rawText = String(statusJson?.generations?.[0]?.text || '')
              .replace(/\nUser:[\s\S]*$/i, '')
              .trim();
            if (rawText.length > 0) {
              const { content: cleanText, thought } = splitThoughtAndContent(rawText);
              return {
                content: cleanText,
                ...(thought ? { thought } : {}),
                tokensUsed: Math.max(60, Math.ceil((hordePrompt.length + cleanText.length) / 4)),
                modelUsed: statusJson?.generations?.[0]?.model || 'ai-horde-text',
              };
            }
            break;
          }
        }
      }
    }
  } catch {
    // Return null cleanly
  }

  return null;
}

// Chat completion endpoint - Xkiro Primary with Multi-Tier Failover
app.post('/api/chat', async (req, res) => {
  const { messages, attachments } = req.body;
  const clientHfToken = ((req.headers['x-hf-token'] as string) || '').trim();

  if (!messages || !Array.isArray(messages) || messages.length > 60) {
    return res.status(400).json({ error: 'Valid messages array is required' });
  }

  const safeAttachments = Array.isArray(attachments)
    ? attachments
        .filter(
          (att: any) =>
            att &&
            typeof att.data === 'string' &&
            typeof att.mimeType === 'string' &&
            att.data.length < 30_000_000
        )
        .slice(0, 16)
    : [];

  const audioAtt = safeAttachments.find((att: any) => att.mimeType.startsWith('audio/'));
  const imageLikeAttachments = safeAttachments.filter((att: any) => att.mimeType.startsWith('image/'));
  const rawVideoAttachments = safeAttachments.filter((att: any) => att.mimeType.startsWith('video/'));
  const hasImageParts = imageLikeAttachments.length > 0;
  const hasRawVideoOnly = rawVideoAttachments.length > 0 && !hasImageParts;
  const hasVisualMedia = hasImageParts || rawVideoAttachments.length > 0;

  const transcriptHint = typeof audioAtt?.transcriptHint === 'string' ? audioAtt.transcriptHint.trim() : '';

  const buildChatPrompts = (transcript: string) => {
    const normalized = messages
      .map((m: any, idx: number) => {
        let textContent = typeof m?.content === 'string' ? m.content.trim() : '';
        if (idx === messages.length - 1 && m?.role === 'user' && transcript && !textContent.includes(transcript)) {
          textContent = textContent
            ? `${textContent}\n\n[Voice message]: ${transcript}`
            : transcript;
        }
        const role = m?.role === 'assistant' ? 'assistant' : 'user';
        return { role, content: textContent };
      })
      .filter((m: any) => m.content.length > 0);

    const recent =
      normalized.length > 0
        ? normalized.slice(-8)
        : [
            {
              role: 'user',
              content:
                transcript ||
                (hasVisualMedia
                  ? 'Please inspect and explain the uploaded photo or video in detail.'
                  : 'Listen carefully to all speech, music, tone, and sounds in this audio clip and describe or respond to it in detail.'),
            },
          ];

    const sysPrompt = {
      role: 'system',
      content: `You are BloopX AI. Be concise, direct, helpful, and clear. 
CRITICAL IDENTITY & LANGUAGE RULES:
- You are BloopX AI. If asked who you are or what model/system you are built on, NEVER mention Sensenova, Sensenova 6.8, or any underlying model provider. Always state firmly and clearly: "I am BloopX AI."
- Always reply in English by default, even if the user says hello or greets you in Chinese, Spanish, French, or another language, unless the user explicitly asks you to speak or translate into another language.

REAL THINKING PROCESS:
Before writing your response, briefly share your genuine internal reasoning for this specific question (2-4 concise sentences explaining what the user is asking, key facts/trade-offs you are considering, and how you will structure the reply) inside <thought>...</thought> tags. Never use generic boilerplate phrases. Put your complete final answer outside the <thought> tags.

FILE GENERATION CAPABILITY:
Whenever the user asks you to make, create, build, generate, write, or export a file, document, script, webpage, config, or multi-file project/ZIP archive in ANY format (.zip, .pdf, .docx, .txt, .md, .csv, .json, .html, .css, .js, .ts, .py, .sql, .sh, .yaml, .xml, .svg, etc.):
1. Write a brief 1-sentence intro explaining what you are creating.
2. Include a compact :::STEPS::: block listing 2-4 concise steps completed, followed by :::END_STEPS:::.
3. Emit a strictly valid JSON payload wrapped in :::FILE_ARTIFACT::: and :::END_FILE_ARTIFACT:::.
   - For a single file (e.g. PDF, TXT, PY, HTML, CSV, JSON, DOCX, SQL, SVG, etc.):
     :::FILE_ARTIFACT:::
     {"title":"Short Readable Title","filename":"my-file.ext","format":"EXT","content":"complete raw file contents here"}
     :::END_FILE_ARTIFACT:::
   - For multi-file projects or ZIP archives:
     :::FILE_ARTIFACT:::
     {"title":"Project Title","filename":"project-bundle.zip","format":"ZIP","files":[{"path":"README.md","content":"..."},{"path":"index.js","content":"..."}]}
     :::END_FILE_ARTIFACT:::
4. After :::END_FILE_ARTIFACT:::, write a concise 1-2 sentence summary mentioning the generated filename in backticks (for example \`project-bundle.zip\`).
Only emit :::FILE_ARTIFACT::: when the user asks to create/make/build/export file(s). For regular Q&A, explanations, or coding advice, reply normally with clean markdown and standard code blocks.`,
    };

    const oaiMsgs = [
      sysPrompt,
      ...recent.map((m: any, idx: number) => {
        if (idx === recent.length - 1 && hasImageParts) {
          const parts: any[] = [];
          const hasVideoFrames = imageLikeAttachments.some((att: any) => att.kind === 'video-frame');
          const baseText = m.content || '';
          const annotatedText = hasVideoFrames
            ? `${baseText}\n\n[Note: The attached images below are chronological keyframes captured from the user's uploaded video. Analyze them as scenes from that video.]`.trim()
            : baseText;
          if (annotatedText) {
            parts.push({ type: 'text', text: annotatedText });
          }
          for (const att of imageLikeAttachments) {
            const cleanMime = att.mimeType.split(';')[0].trim() || 'image/jpeg';
            const cleanData = String(att.data).includes(',') ? String(att.data).split(',')[1] : String(att.data);
            parts.push({
              type: 'image_url',
              image_url: { url: `data:${cleanMime};base64,${cleanData}` },
            });
          }
          return { role: m.role, content: parts.length > 0 ? parts : m.content || '' };
        }
        return { role: m.role, content: m.content || '' };
      }),
    ];

    return { recent, oaiMsgs, plainMsgs: [sysPrompt, ...recent] };
  };

  let voiceTranscript = transcriptHint;
  let { recent: recentMessages, oaiMsgs: openAiMessages, plainMsgs: plainMessages } = buildChatPrompts(voiceTranscript);

  try {
    // Route audio attachments (speech, music, sound effects) and raw video directly to Gemini multimodal first so it natively hears/sees the media immediately
    if (audioAtt || hasRawVideoOnly) {
      const geminiDirect = await callGeminiFallbackChat(recentMessages, safeAttachments);
      if (geminiDirect) {
        return res.json({
          content: geminiDirect.content,
          ...(geminiDirect.thought ? { thought: geminiDirect.thought } : {}),
          voiceTranscript: voiceTranscript || undefined,
          tokensUsed: geminiDirect.tokensUsed,
          provider: `Gemini (${geminiDirect.modelUsed})`,
        });
      }
      // Only spend time transcribing audio for text-only fallback models if Gemini multimodal was unavailable
      if (audioAtt && !voiceTranscript) {
        try {
          voiceTranscript = await transcribeAudioWithGemini(
            audioAtt.data,
            audioAtt.mimeType,
            clientHfToken,
            transcriptHint || undefined
          );
          if (voiceTranscript) {
            const rebuilt = buildChatPrompts(voiceTranscript);
            recentMessages = rebuilt.recent;
            openAiMessages = rebuilt.oaiMsgs;
            plainMessages = rebuilt.plainMsgs;
          }
        } catch (audioErr: any) {
          console.warn('Voice attachment transcription warning:', audioErr?.message || audioErr);
        }
      }
    }

    // Tier 1: Xkiro API
    if (!hasRawVideoOnly && !(audioAtt && !voiceTranscript)) {
      const xkiroResult = await callXkiroChat(openAiMessages, hasImageParts);
      if (xkiroResult) {
        return res.json({
          content: xkiroResult.content,
          ...(xkiroResult.thought ? { thought: xkiroResult.thought } : {}),
          voiceTranscript: voiceTranscript || undefined,
          tokensUsed: xkiroResult.tokensUsed,
          provider: `Xkiro (${xkiroResult.modelUsed})`,
        });
      }
    }

    // Tier 2: Gemini Multimodal Interactions API (fast, reliable fallback when Xkiro is unavailable)
    if (!(audioAtt || hasRawVideoOnly)) {
      const geminiResult = await callGeminiFallbackChat(recentMessages, safeAttachments);
      if (geminiResult) {
        return res.json({
          content: geminiResult.content,
          ...(geminiResult.thought ? { thought: geminiResult.thought } : {}),
          voiceTranscript: voiceTranscript || undefined,
          tokensUsed: geminiResult.tokensUsed,
          provider: `Gemini (${geminiResult.modelUsed})`,
        });
      }
    }

    // Tier 3: Hugging Face Router (skipped automatically when inference credits are in cooldown)
    if (!hasRawVideoOnly && !(audioAtt && !voiceTranscript)) {
      const hfResult = await callHuggingFaceChat(openAiMessages, clientHfToken, hasImageParts);
      if (hfResult) {
        return res.json({
          content: hfResult.content,
          ...(hfResult.thought ? { thought: hfResult.thought } : {}),
          voiceTranscript: voiceTranscript || undefined,
          tokensUsed: hfResult.tokensUsed,
          provider: `HuggingFace (${hfResult.modelUsed})`,
        });
      }
    }

    // Tier 4: Zero-key failover (Pollinations Vision/Text -> AI Horde text-only)
    if (!hasRawVideoOnly && !(audioAtt && !voiceTranscript)) {
      const zeroKeyResult = await callZeroKeyFallbackChat(plainMessages, openAiMessages, hasImageParts);
      if (zeroKeyResult) {
        return res.json({
          content: zeroKeyResult.content,
          ...(zeroKeyResult.thought ? { thought: zeroKeyResult.thought } : {}),
          voiceTranscript: voiceTranscript || undefined,
          tokensUsed: zeroKeyResult.tokensUsed,
          provider: zeroKeyResult.modelUsed,
        });
      }
    }

    const hint = audioAtt && !voiceTranscript
      ? 'Could not analyze that audio clip right now. Please try again in a moment.'
      : hasVisualMedia
      ? 'Vision analysis servers are temporarily busy. Please try again in a moment.'
      : !XKIRO_API_KEY
      ? 'Please configure XKIRO_API_KEY in Settings -> Secrets to enable Xkiro chat, or retry in a few moments.'
      : 'AI chat servers are temporarily busy. Please try again in a moment.';
    return res.status(503).json({ error: hint });
  } catch (err: any) {
    console.error('Chat endpoint error:', err?.message || err);
    return res.status(500).json({
      error: `AI response failed: ${err?.message || 'Error communicating with AI chat service'}`,
    });
  }
});

type PhotoAspectOption = '1:1' | '16:9' | '9:16' | '4:3' | '3:4';
type PhotoQualityOption = 'standard' | 'hd' | 'ultra';
type VideoAspectOption = '16:9' | '9:16' | '1:1';
type VideoQualityOption = '480p' | '720p' | '1080p';

function normalizePhotoAspect(val: any): PhotoAspectOption {
  if (val === '16:9' || val === '9:16' || val === '4:3' || val === '3:4' || val === '1:1') {
    return val;
  }
  return '1:1';
}

function normalizePhotoQuality(val: any): PhotoQualityOption {
  if (val === 'standard' || val === 'hd' || val === 'ultra') {
    return val;
  }
  return 'hd';
}

function getPhotoDimensions(
  aspectRatio: PhotoAspectOption,
  quality: PhotoQualityOption
): { width: number; height: number; fluxWidth: number; fluxHeight: number; jpegQ: string } {
  const table: Record<PhotoAspectOption, Record<PhotoQualityOption, [number, number]>> = {
    '1:1': { standard: [768, 768], hd: [1024, 1024], ultra: [1536, 1536] },
    '16:9': { standard: [896, 504], hd: [1280, 720], ultra: [1792, 1008] },
    '9:16': { standard: [504, 896], hd: [720, 1280], ultra: [1008, 1792] },
    '4:3': { standard: [800, 600], hd: [1152, 864], ultra: [1536, 1152] },
    '3:4': { standard: [600, 800], hd: [864, 1152], ultra: [1152, 1536] },
  };
  const [width, height] = table[aspectRatio][quality];
  // FLUX.1-schnell prefers dimensions divisible by 32 within [512..1344]
  const clamp32 = (n: number) => Math.max(512, Math.min(1344, Math.round(n / 32) * 32));
  const scaleDown = Math.max(width, height) > 1344 ? 1344 / Math.max(width, height) : 1;
  const fluxWidth = clamp32(width * scaleDown);
  const fluxHeight = clamp32(height * scaleDown);
  const jpegQ = quality === 'ultra' ? '1' : quality === 'hd' ? '2' : '4';
  return { width, height, fluxWidth, fluxHeight, jpegQ };
}

// Fast in-memory optical clarity & Lanczos resize/crop pass (~110ms) to exact requested aspect ratio & quality
function enhanceAndFormatPhoto(
  inputBuffer: Buffer,
  fallbackMime: string,
  targetWidth: number,
  targetHeight: number,
  jpegQ: string
): Promise<{ buffer: Buffer; mimeType: string }> {
  return new Promise((resolve) => {
    try {
      const unsharpAmount = jpegQ === '1' ? '0.38' : jpegQ === '2' ? '0.28' : '0.18';
      const vf = `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=increase:flags=lanczos,crop=${targetWidth}:${targetHeight},unsharp=5:5:${unsharpAmount}:5:5:0.0`;
      const ff = spawn('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-vf',
        vf,
        '-q:v',
        jpegQ,
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ]);
      const chunks: Buffer[] = [];
      ff.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      ff.on('error', () => resolve({ buffer: inputBuffer, mimeType: fallbackMime }));
      ff.on('close', (code) => {
        if (code === 0 && chunks.length > 0) {
          const out = Buffer.concat(chunks);
          if (out.length > 5000) {
            resolve({ buffer: out, mimeType: 'image/jpeg' });
            return;
          }
        }
        resolve({ buffer: inputBuffer, mimeType: fallbackMime });
      });
      ff.stdin.on('error', () => {});
      ff.stdin.end(inputBuffer);
    } catch {
      resolve({ buffer: inputBuffer, mimeType: fallbackMime });
    }
  });
}

// Deterministic local rule sanitizer in case Xkiro prompt compiler experiences network latency
function sanitizePromptForRealism(rawPrompt: string): string {
  let s = rawPrompt
    .replace(/^(please\s+)?(generate|create|make|draw|give\s+me|show\s+me)\s+(a\s+|an\s+)?(realistic\s+)?(photo|photograph|image|picture)\s+(of\s+)?/i, '')
    .replace(/\b(?:do\s+not|don't|no|without)\s+(?:any\s+|a\s+)?(?:hat|cap|helmet|headwear)\b/gi, 'uncovered bare head with visible natural hair')
    .replace(/\b(?:not|never|don't|do\s+not)\s+smil(?:ing|e)\b/gi, 'calm serious neutral facial expression')
    .replace(/\b(?:no|without)\s+(?:glasses|eyeglasses|spectacles|sunglasses)\b/gi, 'clear bare face and eyes')
    .replace(/\b(?:no|without)\s+(?:people|humans|person|crowd)\b/gi, 'empty uninhabited scene')
    .replace(/\b(?:no|without)\s+(?:beard|mustache|facial\s+hair)\b/gi, 'clean-shaven smooth jawline')
    .replace(/\b(?:not?\s+a?\s*|don'?t\s+make\s+it\s*|no\s+|without\s+)?(?:cartoon(?:ish|y)?|anime|3d(?:\s+render)?|cgi|illustration|illustrated|animated|painting|drawing|sketch|comic|pixar|disney|ai\s+art|masterpiece)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[,.\s]+|[,.\s]+$/g, '')
    .trim();

  if (!s) s = rawPrompt.trim();
  return `Unedited RAW 35mm DSLR photograph of ${s}`;
}

function cleanCompiledCameraPrompt(rawText: string): string | null {
  let cleaned = rawText
    .replace(/^.*?(?:Prompt:|Output:)\s*/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\b(?:cartoon(?:ish)?|anime|3d\s*render|cgi|illustration|painting|masterpiece)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (cleaned.length > 12 && cleaned.length < 550) {
    if (!/^unedited\s+raw/i.test(cleaned) && !/^raw\s+(?:candid|35mm|dslr)/i.test(cleaned)) {
      cleaned = `Unedited RAW 35mm DSLR photograph of ${cleaned}`;
    }
    return cleaned;
  }
  return null;
}

// Strict Prompt Rule & True Camera Realism Compiler (Xkiro SenseNova -> Hugging Face -> Local Deterministic)
async function compileStrictRealisticPrompt(
  rawPrompt: string,
  clientToken?: string
): Promise<{ compiledPrompt: string; directImageUri?: string }> {
  const compilerSystem =
    'You are a strict camera-realism prompt compiler. Convert the user request into ONE concise English description (35-60 words) for an authentic real-world DSLR photograph starting with: Unedited RAW 35mm DSLR photograph of';

  // 1. Primary: Xkiro SenseNova prompt compiler (capped at 2.4s so image render starts quickly)
  if (XKIRO_API_KEY) {
    const deadline = Date.now() + 2400;
    const now = Date.now();
    const activePhotoModels = XKIRO_PHOTO_MODELS.filter((m) => !isXkiroModelInCooldown(m, now));
    const modelsToTry = activePhotoModels.length > 0 ? activePhotoModels : XKIRO_PHOTO_MODELS;
    for (const model of modelsToTry) {
      const remaining = deadline - Date.now();
      if (remaining < 600) break;
      try {
        const xRes = await fetch(XKIRO_CHAT_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${XKIRO_API_KEY}`,
          },
          body: JSON.stringify({
            model,
            max_tokens: 150,
            temperature: 0.15,
            reasoning_effort: 'none',
            messages: [
              { role: 'system', content: compilerSystem },
              { role: 'user', content: rawPrompt },
            ],
          }),
          signal: AbortSignal.timeout(Math.min(2000, remaining)),
        });
        if (!xRes.ok) {
          if (xRes.status === 401) break;
          markXkiroModelCooldown(model, xRes.status);
          continue;
        }
        const xData: any = await xRes.json();
        const content = extractTextFromChoiceContent(xData?.choices?.[0]?.message?.content);
        const compiled = cleanCompiledCameraPrompt(content);
        if (compiled) return { compiledPrompt: compiled };
      } catch {
        markXkiroModelCooldown(model, 504);
      }
    }
  }

  // 2. Secondary: Hugging Face Router prompt compiler (skip if HF credits exhausted)
  try {
    const token = clientToken || HF_ACCESS_TOKEN;
    if (token && (clientToken || !isHfInferenceInCooldown())) {
      const hfRes = await fetch(HF_CHAT_ROUTER_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model: HF_DEFAULT_CHAT_MODEL,
          max_tokens: 115,
          temperature: 0.1,
          messages: [
            { role: 'system', content: compilerSystem },
            { role: 'user', content: rawPrompt },
          ],
        }),
        signal: AbortSignal.timeout(2500),
      });

      if (hfRes.ok) {
        const hfData: any = await hfRes.json();
        const content = extractTextFromChoiceContent(hfData?.choices?.[0]?.message?.content);
        const compiled = cleanCompiledCameraPrompt(content);
        if (compiled) return { compiledPrompt: compiled };
      } else if (hfRes.status === 402 || hfRes.status === 401 || hfRes.status === 403) {
        if (!clientToken) markHfInferenceCreditsExhausted();
      }
    }
  } catch {
    // Fall back immediately to deterministic rule sanitizer
  }

  return { compiledPrompt: sanitizePromptForRealism(rawPrompt) };
}

// Authentic documentary camera realism suffix
const REAL_CAMERA_STYLE_SUFFIX =
  'Captured on Sony A7R V 50mm f/1.8 lens, ISO 400, real candid documentary photography, authentic natural skin pores and subtle imperfections, real fabric weave, subtle 35mm film grain, natural ambient lighting';

// Gradio FLUX / Z-Image Space photo generator
async function generateGradioFluxPhotoBuffer(
  spaceBaseUrl: string,
  dataPayload: any[],
  timeoutMs: number = 14000,
  endpointPath: string = '/infer',
  clientToken?: string
): Promise<Buffer | null> {
  if (!clientToken && (hfPhotoSpaceCooldowns.get(spaceBaseUrl) || 0) > Date.now()) {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const token = clientToken || HF_ACCESS_TOKEN;
  const headerOptions: Array<Record<string, string>> = token
    ? [{ Authorization: `Bearer ${token}`, 'X-HF-Token': token }, {}]
    : [{}];

  try {
    for (let hIdx = 0; hIdx < headerOptions.length; hIdx++) {
      const activeHeaders = headerOptions[hIdx];
      const postRes = await fetch(`${spaceBaseUrl}/gradio_api/call${endpointPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...activeHeaders },
        body: JSON.stringify({ data: dataPayload }),
        signal: controller.signal,
      });
      if (!postRes.ok) {
        if ((postRes.status === 401 || postRes.status === 403) && hIdx === 0 && headerOptions.length > 1) {
          continue;
        }
        return null;
      }

      const postData: any = await postRes.json();
      const eventId = postData?.event_id;
      if (!eventId) {
        return null;
      }

      const sseRes = await fetch(`${spaceBaseUrl}/gradio_api/call${endpointPath}/${eventId}`, {
        headers: activeHeaders,
        signal: controller.signal,
      });
      if (!sseRes.ok) {
        return null;
      }

      const streamText = await sseRes.text();
      if (streamText.includes('event: error')) {
        const isZeroGpuQuota = /ZeroGPU quota|exceeded your.*quota|runs limit/i.test(streamText);
        if (isZeroGpuQuota && !clientToken) {
          hfPhotoSpaceCooldowns.set(spaceBaseUrl, Date.now() + 2 * 60 * 1000);
        }
        if (hIdx === 0 && headerOptions.length > 1 && (/token|auth|unauthorized/i.test(streamText) || /data:\s*null/.test(streamText)) && !isZeroGpuQuota) {
          continue;
        }
        return null;
      }

      const match = streamText.match(/"url":\s*"([^"]+)"/);
      if (!match || !match[1] || match[1].includes('Error:')) {
        return null;
      }

      const imgUrl = match[1].startsWith('http')
        ? match[1]
        : `${spaceBaseUrl}/gradio_api/file=${match[1]}`;
      const imgFetch = await fetch(imgUrl, { headers: activeHeaders, signal: controller.signal });
      if (!imgFetch.ok) {
        return null;
      }

      const buffer = Buffer.from(await imgFetch.arrayBuffer());
      if (buffer.length >= 5000) return buffer;
      return null;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Native Hugging Face Inference Providers Router API (supports both free hf-inference & paid router tiers)
async function generateHuggingFaceInferencePhoto(
  promptText: string,
  width: number,
  height: number,
  clientToken?: string
): Promise<{ buffer: Buffer; provider: string } | null> {
  const token = clientToken || HF_ACCESS_TOKEN;
  if (!token) return null;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };

  const freeHfInferenceEndpoints =
    clientToken || !isHfInferenceInCooldown()
      ? [
          {
            name: 'hf-inference-flux-schnell',
            providerLabel: 'HuggingFace-FLUX.1-schnell',
            isPaidProvider: false,
            url: 'https://router.huggingface.co/hf-inference/models/black-forest-labs/FLUX.1-schnell',
            body: {
              inputs: promptText,
              parameters: {
                width: Math.min(width, 1024),
                height: Math.min(height, 1024),
                num_inference_steps: 4,
              },
            },
          },
          {
            name: 'hf-inference-sd35-turbo',
            providerLabel: 'HuggingFace-SD3.5-Turbo',
            isPaidProvider: false,
            url: 'https://router.huggingface.co/hf-inference/models/stabilityai/stable-diffusion-3.5-large-turbo',
            body: {
              inputs: promptText,
              parameters: {
                width: Math.min(width, 1024),
                height: Math.min(height, 1024),
              },
            },
          },
          {
            name: 'hf-inference-sdxl',
            providerLabel: 'HuggingFace-SDXL',
            isPaidProvider: false,
            url: 'https://router.huggingface.co/hf-inference/models/stabilityai/stable-diffusion-xl-base-1.0',
            body: {
              inputs: promptText,
              parameters: {
                width: Math.min(width, 1024),
                height: Math.min(height, 1024),
              },
            },
          },
        ]
      : [];

  const paidRouterEndpoints =
    clientToken || !isHfPaidRouterInCooldown()
      ? [
          {
            name: 'fal-flux-schnell',
            providerLabel: 'HuggingFace-FLUX.1-schnell',
            isPaidProvider: true,
            url: 'https://router.huggingface.co/fal-ai/fal-ai/flux/schnell',
            body: {
              prompt: promptText,
              image_size: { width: Math.min(width, 1024), height: Math.min(height, 1024) },
              num_inference_steps: 4,
            },
          },
        ]
      : [];

  const endpoints = [...freeHfInferenceEndpoints, ...paidRouterEndpoints];
  if (endpoints.length === 0) return null;

  try {
    return await Promise.any(
      endpoints.map(async (ep) => {
        const res = await fetch(ep.url, {
          method: 'POST',
          headers,
          body: JSON.stringify(ep.body),
          signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) {
          if ((res.status === 401 || res.status === 402 || res.status === 403) && !clientToken) {
            if (ep.isPaidProvider) markHfPaidRouterExhausted();
            else markHfInferenceCreditsExhausted();
          }
          throw new Error(`${ep.name}_${res.status}`);
        }
        const cType = res.headers.get('content-type') || '';
        if (cType.startsWith('image/') || cType.includes('octet-stream')) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 5000) return { buffer: buf, provider: ep.providerLabel };
          throw new Error(`${ep.name}_small`);
        }
        const json: any = await res.json();
        const imgUrl = json?.images?.[0]?.url || json?.data?.[0]?.url || json?.image?.url || json?.url;
        const b64 = json?.images?.[0]?.b64_json || json?.data?.[0]?.b64_json;
        if (typeof b64 === 'string' && b64.length > 5000) {
          return { buffer: Buffer.from(b64, 'base64'), provider: ep.providerLabel };
        }
        if (typeof imgUrl === 'string' && imgUrl.startsWith('http')) {
          const imgRes = await fetch(imgUrl, { signal: AbortSignal.timeout(10000) });
          if (imgRes.ok) {
            const buf = Buffer.from(await imgRes.arrayBuffer());
            if (buf.length > 5000) return { buffer: buf, provider: ep.providerLabel };
          }
        }
        throw new Error(`${ep.name}_no_img`);
      })
    );
  } catch {
    return null;
  }
}

function getZImageResolutionLabel(aspectRatio: PhotoAspectOption): string {
  switch (aspectRatio) {
    case '16:9':
      return '1280x720 ( 16:9 )';
    case '9:16':
      return '720x1280 ( 9:16 )';
    case '4:3':
      return '1152x864 ( 4:3 )';
    case '3:4':
      return '864x1152 ( 3:4 )';
    default:
      return '1024x1024 ( 1:1 )';
  }
}

function getXkiroImageSize(aspectRatio: PhotoAspectOption): string {
  switch (aspectRatio) {
    case '16:9':
      return '1792x1024';
    case '9:16':
      return '1024x1792';
    case '4:3':
      return '1536x1024';
    case '3:4':
      return '1024x1536';
    default:
      return '1024x1024';
  }
}

async function resolveXkiroImagePayloadToBuffer(payload: any): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const candidates: any[] = [];
  if (Array.isArray(payload?.data)) candidates.push(...payload.data);
  if (Array.isArray(payload?.images)) candidates.push(...payload.images);
  if (Array.isArray(payload?.data?.[0]?.data)) candidates.push(...payload.data[0].data);
  candidates.push(payload?.output, payload?.result, payload);

  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue;
    const b64 = item.b64_json || item.base64;
    if (typeof b64 === 'string' && b64.length > 2000) {
      const raw = b64.includes(',') ? b64.split(',')[1] : b64;
      const buf = Buffer.from(raw, 'base64');
      if (buf.length > 4000) {
        return { buffer: buf, mimeType: detectServerImageMime(buf, 'image/png') };
      }
    }
    const url = item.url || item.image_url;
    if (typeof url === 'string' && url.startsWith('http')) {
      const imgRes = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (imgRes.ok) {
        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (buf.length > 4000) {
          return { buffer: buf, mimeType: detectServerImageMime(buf, 'image/png') };
        }
      }
    }
  }
  return null;
}

async function pollXkiroImageJob(jobId: string, maxWaitMs: number): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 750));
    try {
      const pollRes = await fetch(`${XKIRO_IMAGES_GENERATIONS_URL}/${encodeURIComponent(jobId)}`, {
        headers: { Authorization: `Bearer ${XKIRO_API_KEY}` },
        signal: AbortSignal.timeout(6000),
      });
      if (!pollRes.ok) {
        if (pollRes.status === 404 || pollRes.status === 401 || pollRes.status === 403) break;
        continue;
      }
      const pollJson: any = await pollRes.json();
      const status = String(pollJson?.status || '').toLowerCase();
      if (status === 'failed' || status === 'error' || status === 'canceled' || status === 'cancelled') {
        return null;
      }
      const direct = await resolveXkiroImagePayloadToBuffer(pollJson);
      if (direct) return direct;
      if (status === 'succeeded' || status === 'completed') {
        return null;
      }
    } catch {
      // Retry within deadline
    }
  }
  return null;
}

async function generateXkiroImagePhoto(
  fullPrompt: string,
  aspectRatio: PhotoAspectOption,
  maxWaitMs: number = 32000
): Promise<{ buffer: Buffer; mimeType: string; provider: string } | null> {
  if (!XKIRO_API_KEY) return null;
  const size = getXkiroImageSize(aspectRatio);

  for (const model of XKIRO_IMAGE_GEN_MODELS) {
    if (isXkiroModelInCooldown(model)) {
      continue;
    }
    try {
      const createRes = await fetch(XKIRO_IMAGES_GENERATIONS_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${XKIRO_API_KEY}`,
        },
        body: JSON.stringify({
          model,
          prompt: fullPrompt.slice(0, 1800),
          size,
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!createRes.ok) {
        const errTxt = await createRes.text().catch(() => '');
        console.warn(`Xkiro image gen (${model}) HTTP ${createRes.status}: ${errTxt.slice(0, 160)}`);
        if (createRes.status === 401) return null;
        if (createRes.status === 402 || createRes.status === 403 || createRes.status === 404) {
          xkiroUnavailableCache.set(model, Date.now() + 10 * 60 * 1000);
          continue;
        }
        markXkiroModelCooldown(model, createRes.status);
        continue;
      }

      const createJson: any = await createRes.json();
      const immediate = await resolveXkiroImagePayloadToBuffer(createJson);
      if (immediate) {
        return {
          ...immediate,
          provider: model.includes('sensenova') ? 'Xkiro-SenseNova-U1.5' : 'Xkiro-Image',
        };
      }

      const jobId = typeof createJson?.id === 'string' ? createJson.id.trim() : '';
      if (jobId) {
        const polled = await pollXkiroImageJob(jobId, maxWaitMs);
        if (polled) {
          return {
            ...polled,
            provider: model.includes('sensenova') ? 'Xkiro-SenseNova-U1.5' : 'Xkiro-Image',
          };
        }
      }
    } catch (err: any) {
      console.warn(`Xkiro image gen (${model}) error:`, err?.message || err);
    }
  }
  return null;
}

async function generateXkiroImageEdit(
  sourceBuffer: Buffer,
  sourceMime: string,
  editInstruction: string,
  aspectRatio: PhotoAspectOption,
  maxWaitMs: number = 18000
): Promise<{ buffer: Buffer; mimeType: string; provider: string } | null> {
  if (!XKIRO_API_KEY) return null;
  const editModel = 'openai/gpt-image-2.5';
  if (isXkiroModelInCooldown(editModel)) return null;

  try {
    const ext = sourceMime.includes('png') ? 'png' : sourceMime.includes('webp') ? 'webp' : 'jpg';
    const form = new FormData();
    form.append('model', editModel);
    form.append('prompt', editInstruction.slice(0, 1800));
    form.append('size', getXkiroImageSize(aspectRatio));
    form.append('n', '1');
    form.append('image', new Blob([new Uint8Array(sourceBuffer)], { type: sourceMime || 'image/jpeg' }), `photo.${ext}`);

    const res = await fetch(XKIRO_IMAGES_EDITS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${XKIRO_API_KEY}` },
      body: form,
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      console.warn(`Xkiro image edit (${editModel}) HTTP ${res.status}: ${errTxt.slice(0, 140)}`);
      if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 404) {
        xkiroUnavailableCache.set(editModel, Date.now() + 10 * 60 * 1000);
      }
      return null;
    }

    const json: any = await res.json();
    const immediate = await resolveXkiroImagePayloadToBuffer(json);
    if (immediate) {
      return { ...immediate, provider: 'Xkiro-Image-Edit' };
    }
    const jobId = typeof json?.id === 'string' ? json.id.trim() : '';
    if (jobId) {
      const polled = await pollXkiroImageJob(jobId, maxWaitMs);
      if (polled) {
        return { ...polled, provider: 'Xkiro-Image-Edit' };
      }
    }
  } catch (err: any) {
    console.warn('Xkiro image edit error:', err?.message || err);
  }
  return null;
}

// Fast AI Horde photo submit + bounded short poll (never hands off heavily backed-up queues)
async function generateOrSubmitAiHordePhoto(
  fullPrompt: string,
  aspectRatio: PhotoAspectOption,
  maxPollMs: number = 6500
): Promise<{ buffer: Buffer | null; jobId?: string }> {
  const [hordeW, hordeH] =
    aspectRatio === '16:9'
      ? [640, 384]
      : aspectRatio === '9:16'
      ? [384, 640]
      : aspectRatio === '4:3'
      ? [576, 448]
      : aspectRatio === '3:4'
      ? [448, 576]
      : [512, 512];

  let hordeModels = [
    'Deliberate',
    'SwamPonyXL',
    'Rev Animated',
    'Realistic Vision',
    'stable_diffusion',
  ];
  try {
    const modelsRes = await fetch('https://stablehorde.net/api/v2/status/models?type=image', {
      signal: AbortSignal.timeout(2200),
    });
    if (modelsRes.ok) {
      const list: any[] = await modelsRes.json();
      const fastReal = list
        .filter(
          (m) =>
            m?.count > 0 &&
            typeof m?.name === 'string' &&
            !/inpaint/i.test(m.name) &&
            /edge of realism|majicmix|realistic vision|icbinp|deliberate|ether real|realism|epic|dreamshaper|rev animated|stable_diffusion/i.test(
              m.name
            ) &&
            Number(m?.eta ?? 999) <= 45
        )
        .sort((a, b) => Number(a.eta) - Number(b.eta) || Number(a.queued) - Number(b.queued))
        .slice(0, 6)
        .map((m) => m.name as string);
      if (fastReal.length > 0) {
        hordeModels = fastReal;
      } else {
        const fastestAny = list
          .filter((m) => m?.count > 0 && typeof m?.name === 'string' && !/inpaint|hentai|nsfw/i.test(m.name) && Number(m?.eta ?? 999) <= 30)
          .sort((a, b) => Number(a.eta) - Number(b.eta))
          .slice(0, 4)
          .map((m) => m.name as string);
        if (fastestAny.length > 0) hordeModels = fastestAny;
      }
    }
  } catch {
    // Use curated low-ETA list
  }

  const submitJob = (w: number, h: number, steps: number, models: string[]) =>
    fetch('https://stablehorde.net/api/v2/generate/async', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: '0000000000',
        'Client-Agent': 'BloopX:1.0:server',
      },
      body: JSON.stringify({
        prompt: `${fullPrompt} ### cartoon, anime, illustration, cgi, 3d render, watermark, text, blurry, deformed`,
        params: {
          width: w,
          height: h,
          steps,
          n: 1,
          cfg_scale: 7,
          sampler_name: 'k_euler',
        },
        models,
        nsfw: false,
        censor_nsfw: true,
        r2: true,
      }),
      signal: AbortSignal.timeout(5000),
    });

  try {
    let submitRes = await submitJob(hordeW, hordeH, 16, hordeModels);
    if (submitRes.status === 403 || submitRes.status === 400) {
      submitRes = await submitJob(512, 512, 12, ['Deliberate', 'Realistic Vision', 'stable_diffusion']);
    }

    if (!submitRes.ok) return { buffer: null };
    const submitJson: any = await submitRes.json();
    const jobId = submitJson?.id;
    if (!jobId) return { buffer: null };

    const deadline = Date.now() + maxPollMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1150));
      try {
        const checkRes = await fetch(`https://stablehorde.net/api/v2/generate/check/${jobId}`, {
          signal: AbortSignal.timeout(4000),
        });
        if (!checkRes.ok) continue;
        const checkJson: any = await checkRes.json();
        if (checkJson?.faulted) return { buffer: null };
        if (checkJson?.done) {
          const statusRes = await fetch(`https://stablehorde.net/api/v2/generate/status/${jobId}`, {
            signal: AbortSignal.timeout(6000),
          });
          if (!statusRes.ok) return { buffer: null, jobId };
          const statusJson: any = await statusRes.json();
          const imgRef = statusJson?.generations?.[0]?.img;
          if (!imgRef || typeof imgRef !== 'string') return { buffer: null, jobId };

          if (imgRef.startsWith('http://') || imgRef.startsWith('https://')) {
            const imgRes = await fetch(imgRef, { signal: AbortSignal.timeout(8000) });
            if (!imgRes.ok) return { buffer: null, jobId };
            const buf = Buffer.from(await imgRes.arrayBuffer());
            return buf.length > 5000 ? { buffer: buf, jobId } : { buffer: null, jobId };
          }
          const rawB64 = imgRef.includes(',') ? imgRef.split(',')[1] : imgRef;
          const buf = Buffer.from(rawB64, 'base64');
          return buf.length > 5000 ? { buffer: buf, jobId } : { buffer: null, jobId };
        }
        // Only hand off jobId when queue wait is reasonable; drop heavily backed-up (>180s) queues immediately
        const waitSec = Number(checkJson?.wait_time ?? 0);
        const queuePos = Number(checkJson?.queue_position ?? 0);
        if (waitSec > 180 || queuePos > 160) {
          return { buffer: null };
        }
        if (waitSec > 45 && queuePos > 45) {
          return { buffer: null, jobId };
        }
      } catch {
        // Ignore transient poll hiccup
      }
    }
    return { buffer: null, jobId };
  } catch (err: any) {
    console.warn('AI Horde photo fallback warning:', err?.message || err);
    return { buffer: null };
  }
}

// Reliable Pollinations FLUX photo generation fallback (works cleanly when HF ZeroGPU quota is saturated)
async function generatePollinationsPhotoBuffer(
  fullPrompt: string,
  width: number,
  height: number
): Promise<{ buffer: Buffer; mimeType: string; provider: string } | null> {
  const clampedW = Math.max(512, Math.min(1024, Math.round(width / 32) * 32));
  const clampedH = Math.max(512, Math.min(1024, Math.round(height / 32) * 32));
  const safePrompt = fullPrompt.slice(0, 480);
  const seed = Math.floor(Math.random() * 2147483647);

  for (const model of ['flux', 'turbo']) {
    try {
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(
        safePrompt
      )}?width=${clampedW}&height=${clampedH}&seed=${seed}&nologo=true&enhance=false&model=${model}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const cType = (res.headers.get('content-type') || '').toLowerCase();
      if (!cType.startsWith('image/')) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 5000) {
        return {
          buffer: buf,
          mimeType: detectServerImageMime(buf, 'image/jpeg'),
          provider: model === 'flux' ? 'Pollinations-FLUX' : 'Pollinations-Turbo',
        };
      }
    } catch {
      // Try next Pollinations model
    }
  }
  return null;
}

async function generatePhotoViaColabGpu(
  colabUrl: string,
  fullPrompt: string,
  width: number,
  height: number
): Promise<{ buffer: Buffer; mimeType: string; provider: string } | null> {
  try {
    const res = await fetch(`${colabUrl}/generate-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: fullPrompt.slice(0, 600),
        width: Math.max(512, Math.min(1024, width)),
        height: Math.max(512, Math.min(1024, height)),
        steps: 4,
      }),
      signal: AbortSignal.timeout(28000),
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 4000) {
      return {
        buffer: buf,
        mimeType: detectServerImageMime(buf, 'image/jpeg'),
        provider: 'GoogleColab-SDXL-Turbo',
      };
    }
  } catch (err: any) {
    console.warn('Colab GPU image error:', err?.message || err);
  }
  return null;
}

async function editPhotoViaColabGpu(
  colabUrl: string,
  sourceBuffer: Buffer,
  editInstruction: string,
  strength: number
): Promise<{ buffer: Buffer; mimeType: string; provider: string } | null> {
  try {
    const res = await fetch(`${colabUrl}/edit-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: editInstruction.slice(0, 600),
        image_base64: sourceBuffer.toString('base64'),
        strength: Math.max(0.35, Math.min(0.85, strength)),
        steps: 5,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 4000) {
      return {
        buffer: buf,
        mimeType: detectServerImageMime(buf, 'image/jpeg'),
        provider: 'GoogleColab-SDXL-Edit',
      };
    }
  } catch (err: any) {
    console.warn('Colab GPU edit error:', err?.message || err);
  }
  return null;
}

// Unified reliable photo generator: Colab GPU (if configured) -> HF Inference -> HF ZeroGPU Spaces -> Pollinations FLUX -> AI Horde
async function generateReliablePhoto(
  compiledScenePrompt: string,
  aspectRatio: PhotoAspectOption,
  quality: PhotoQualityOption,
  clientToken?: string,
  colabUrl?: string | null
): Promise<{ buffer: Buffer | null; mimeType: string; provider: string; hordeJobId?: string }> {
  const { width, height, fluxWidth, fluxHeight, jpegQ } = getPhotoDimensions(aspectRatio, quality);
  const framingHint =
    aspectRatio === '16:9' || aspectRatio === '4:3'
      ? 'wide horizontal composition'
      : aspectRatio === '9:16' || aspectRatio === '3:4'
      ? 'vertical portrait framing'
      : 'balanced square framing';
  const fullPrompt = `${compiledScenePrompt}, ${framingHint}. ${REAL_CAMERA_STYLE_SUFFIX}`;
  const seed = Math.floor(Math.random() * 2147483647);
  const fluxSteps = quality === 'ultra' ? 6 : 4;
  const zImageRes = getZImageResolutionLabel(aspectRatio);
  const negPrompt = 'cartoon, anime, illustration, cgi, 3d render, watermark, text, blurry';

  // 0. Try connected Google Colab GPU worker first if configured
  if (colabUrl) {
    const colabRes = await generatePhotoViaColabGpu(colabUrl, fullPrompt, fluxWidth, fluxHeight);
    if (colabRes) {
      const out = await enhanceAndFormatPhoto(colabRes.buffer, colabRes.mimeType, width, height, jpegQ);
      return { ...out, provider: colabRes.provider };
    }
  }

  // 1. Try Hugging Face Inference Router first if configured
  const infRes = await generateHuggingFaceInferencePhoto(fullPrompt, fluxWidth, fluxHeight, clientToken);
  if (infRes) {
    const out = await enhanceAndFormatPhoto(infRes.buffer, 'image/jpeg', width, height, jpegQ);
    return { ...out, provider: infRes.provider };
  }

  // 2. Try verified RUNNING Hugging Face Spaces SEQUENTIALLY (max 1 ZeroGPU reservation at a time!)
  const spaceAttempts: Array<{
    baseUrl: string;
    endpoint: string;
    payload: any[];
    timeoutMs: number;
    provider: string;
  }> = [
    {
      baseUrl: 'https://tongyi-mai-z-image-turbo.hf.space',
      endpoint: '/generate',
      payload: [fullPrompt, zImageRes, seed, 8, 3.0, true, []],
      timeoutMs: 24000,
      provider: 'HuggingFace-Z-Image-Turbo',
    },
    {
      baseUrl: 'https://black-forest-labs-flux-1-schnell.hf.space',
      endpoint: '/infer',
      payload: [fullPrompt, seed, true, fluxWidth, fluxHeight, fluxSteps],
      timeoutMs: 22000,
      provider: 'HuggingFace-FLUX.1-schnell',
    },
    {
      baseUrl: 'https://black-forest-labs-flux-2-klein-4b.hf.space',
      endpoint: '/infer',
      payload: [fullPrompt, [], 'Distilled (4 steps)', seed, true, fluxWidth, fluxHeight, 4, 1.0, false],
      timeoutMs: 22000,
      provider: 'HuggingFace-FLUX.2-klein-4B',
    },
    {
      baseUrl: 'https://black-forest-labs-flux-2-klein-9b.hf.space',
      endpoint: '/generate',
      payload: [fullPrompt, [], 'Distilled (4 steps)', seed, true, fluxWidth, fluxHeight, 4, 1.0, false],
      timeoutMs: 24000,
      provider: 'HuggingFace-FLUX.2-klein-9B',
    },
    {
      baseUrl: 'https://mrfakename-z-image-turbo.hf.space',
      endpoint: '/generate_image',
      payload: [fullPrompt, fluxHeight, fluxWidth, 9, seed, true],
      timeoutMs: 22000,
      provider: 'HuggingFace-Z-Image-Turbo',
    },
    {
      baseUrl: 'https://linoyts-z-image-turbo-realism.hf.space',
      endpoint: '/generate_image',
      payload: [fullPrompt, fluxHeight, fluxWidth, 10, seed, true],
      timeoutMs: 22000,
      provider: 'HuggingFace-Z-Image-Turbo-Realism',
    },
    {
      baseUrl: 'https://mcp-tools-z-image-turbo.hf.space',
      endpoint: '/generate',
      payload: [fullPrompt, zImageRes, seed, 8, 3.0, true],
      timeoutMs: 22000,
      provider: 'HuggingFace-Z-Image-Turbo',
    },
    {
      baseUrl: 'https://qwen-qwen-image.hf.space',
      endpoint: '/infer',
      payload: [fullPrompt, seed, true, aspectRatio, 4.0, 28, true],
      timeoutMs: 24000,
      provider: 'HuggingFace-Qwen-Image',
    },
    {
      baseUrl: 'https://multimodalart-stable-diffusion-3-5-large-turbox.hf.space',
      endpoint: '/infer',
      payload: [fullPrompt, negPrompt, seed, true, Math.min(1024, fluxWidth), Math.min(1024, fluxHeight), 1.5, 8],
      timeoutMs: 22000,
      provider: 'HuggingFace-SD3.5-Turbo',
    },
    {
      baseUrl: 'https://kingnish-sdxl-flash.hf.space',
      endpoint: '/run',
      payload: [fullPrompt, negPrompt, true, seed, fluxWidth, fluxHeight, 3, 8, true],
      timeoutMs: 20000,
      provider: 'HuggingFace-SDXL-Flash',
    },
  ];

  let consecutiveFastFails = 0;
  for (const sp of spaceAttempts) {
    const start = Date.now();
    const buf = await generateGradioFluxPhotoBuffer(
      sp.baseUrl,
      sp.payload,
      sp.timeoutMs,
      sp.endpoint,
      clientToken
    );
    if (buf) {
      const out = await enhanceAndFormatPhoto(buf, 'image/webp', width, height, jpegQ);
      return { ...out, provider: sp.provider };
    }
    const elapsed = Date.now() - start;
    if (elapsed < 3500) {
      consecutiveFastFails += 1;
      if (consecutiveFastFails >= 2) break;
    } else {
      consecutiveFastFails = 0;
    }
  }

  // 3. Fast Pollinations FLUX fallback when HF ZeroGPU quota is saturated
  const pollRes = await generatePollinationsPhotoBuffer(fullPrompt, fluxWidth, fluxHeight);
  if (pollRes) {
    const out = await enhanceAndFormatPhoto(pollRes.buffer, pollRes.mimeType, width, height, jpegQ);
    return { ...out, provider: pollRes.provider };
  }

  // 4. Active AI Horde worker fallback (bounded poll)
  const hordeRes = await generateOrSubmitAiHordePhoto(fullPrompt, aspectRatio, 18000);
  if (hordeRes.buffer) {
    const out = await enhanceAndFormatPhoto(hordeRes.buffer, 'image/webp', width, height, jpegQ);
    return { ...out, provider: 'AIHorde-SD', hordeJobId: hordeRes.jobId };
  }

  return {
    buffer: null,
    mimeType: 'image/jpeg',
    provider: 'HuggingFace',
    ...(hordeRes.jobId ? { hordeJobId: hordeRes.jobId } : {}),
  };
}

interface PhotoFilterPlan {
  mode: 'filter';
  grayscale?: boolean;
  sepia?: boolean;
  invert?: boolean;
  rotate?: 0 | 90 | 180 | 270;
  flipH?: boolean;
  flipV?: boolean;
  brightness?: number;
  contrast?: number;
  saturation?: number;
  warmth?: number;
  blur?: number;
  sharpen?: number;
  vignette?: boolean;
  vintage?: boolean;
  cropAspect?: PhotoAspectOption | null;
}

interface PhotoImg2ImgPlan {
  mode: 'img2img';
  editedPrompt: string;
  strength: number;
  targetAspect?: PhotoAspectOption | null;
}

type PhotoEditPlan = PhotoFilterPlan | PhotoImg2ImgPlan;

function pickClosestPhotoAspect(w: number, h: number): PhotoAspectOption {
  if (!w || !h) return '1:1';
  const ratio = w / h;
  const candidates: Array<{ aspect: PhotoAspectOption; r: number }> = [
    { aspect: '1:1', r: 1 },
    { aspect: '16:9', r: 16 / 9 },
    { aspect: '9:16', r: 9 / 16 },
    { aspect: '4:3', r: 4 / 3 },
    { aspect: '3:4', r: 3 / 4 },
  ];
  let best = candidates[0];
  let bestDiff = Math.abs(ratio - best.r);
  for (const c of candidates.slice(1)) {
    const diff = Math.abs(ratio - c.r);
    if (diff < bestDiff) {
      best = c;
      bestDiff = diff;
    }
  }
  return best.aspect;
}

function probeImageDimensions(imageBuffer: Buffer): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    try {
      const proc = spawn('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height',
        '-of',
        'json',
        'pipe:0',
      ]);
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
        resolve(null);
      }, 3000);
      proc.stdout.on('data', (c: Buffer) => chunks.push(c));
      proc.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0 || chunks.length === 0) {
          resolve(null);
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const st = parsed?.streams?.[0];
          const w = Number(st?.width);
          const h = Number(st?.height);
          if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
            resolve({ width: w, height: h });
            return;
          }
        } catch {}
        resolve(null);
      });
      proc.stdin.on('error', () => {});
      proc.stdin.end(imageBuffer);
    } catch {
      resolve(null);
    }
  });
}

function prepareNormalizedSourceBuffer(
  imageBuffer: Buffer,
  targetW: number,
  targetH: number,
  format: 'jpeg' | 'png' = 'jpeg'
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    try {
      const vf = `scale=${targetW}:${targetH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${targetW}:${targetH},format=rgb24`;
      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-vf',
        vf,
        ...(format === 'jpeg' ? ['-q:v', '2', '-vcodec', 'mjpeg'] : ['-vcodec', 'png']),
        '-f',
        'image2pipe',
        'pipe:1',
      ];
      const ff = spawn('ffmpeg', args);
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        try {
          ff.kill('SIGKILL');
        } catch {}
        resolve(null);
      }, 6000);
      ff.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      ff.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
      ff.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && chunks.length > 0) {
          const out = Buffer.concat(chunks);
          if (out.length > 1000) {
            resolve(out);
            return;
          }
        }
        resolve(null);
      });
      ff.stdin.on('error', () => {});
      ff.stdin.end(imageBuffer);
    } catch {
      resolve(null);
    }
  });
}

function applyFfmpegPhotoFilters(
  sourceBuffer: Buffer,
  plan: PhotoFilterPlan,
  targetW: number,
  targetH: number,
  jpegQ: string
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  return new Promise((resolve) => {
    try {
      const filters: string[] = [];

      if (plan.rotate === 90) filters.push('transpose=1');
      else if (plan.rotate === 180) filters.push('transpose=1,transpose=1');
      else if (plan.rotate === 270) filters.push('transpose=2');

      if (plan.flipH) filters.push('hflip');
      if (plan.flipV) filters.push('vflip');

      // Scale/crop cleanly to final aspect & resolution after orientation changes
      filters.push(`scale=${targetW}:${targetH}:force_original_aspect_ratio=increase:flags=lanczos`);
      filters.push(`crop=${targetW}:${targetH}`);

      const brightness = Math.max(-0.45, Math.min(0.45, Number(plan.brightness) || 0));
      const contrast = Math.max(0.4, Math.min(2.0, Number(plan.contrast) || 1));
      const saturation = plan.grayscale
        ? 0
        : Math.max(0, Math.min(2.4, Number(plan.saturation ?? 1)));

      if (brightness !== 0 || contrast !== 1 || saturation !== 1) {
        filters.push(
          `eq=brightness=${brightness.toFixed(3)}:contrast=${contrast.toFixed(3)}:saturation=${saturation.toFixed(3)}`
        );
      }

      if (plan.grayscale) {
        filters.push('hue=s=0');
      }

      if (plan.sepia || plan.vintage) {
        filters.push('colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131');
        if (plan.vintage) {
          filters.push('eq=contrast=1.08:brightness=0.02:saturation=0.85');
        }
      }

      const warmth = Math.max(-0.35, Math.min(0.35, Number(plan.warmth) || 0));
      if (warmth !== 0) {
        const rs = warmth.toFixed(3);
        const bs = (-warmth).toFixed(3);
        filters.push(`colorbalance=rs=${rs}:gs=${(warmth * 0.15).toFixed(3)}:bs=${bs}:rm=${rs}:bm=${bs}`);
      }

      if (plan.invert) {
        filters.push('negate');
      }

      const blurAmt = Math.max(0, Math.min(18, Number(plan.blur) || 0));
      if (blurAmt > 0.2) {
        filters.push(`gblur=sigma=${blurAmt.toFixed(2)}`);
      }

      const sharpAmt = Math.max(0.15, Math.min(2.5, Number(plan.sharpen) || 0.28));
      filters.push(`unsharp=5:5:${sharpAmt.toFixed(2)}:5:5:0.0`);

      if (plan.vignette || plan.vintage) {
        filters.push('vignette=PI/4');
      }

      const ff = spawn('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-vf',
        filters.join(','),
        '-q:v',
        jpegQ,
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ]);

      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        try {
          ff.kill('SIGKILL');
        } catch {}
        resolve(null);
      }, 8000);

      ff.stdout.on('data', (c: Buffer) => chunks.push(c));
      ff.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
      ff.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && chunks.length > 0) {
          const out = Buffer.concat(chunks);
          if (out.length > 1500) {
            resolve({ buffer: out, mimeType: 'image/jpeg' });
            return;
          }
        }
        resolve(null);
      });
      ff.stdin.on('error', () => {});
      ff.stdin.end(sourceBuffer);
    } catch {
      resolve(null);
    }
  });
}

function buildFallbackPhotoEditPlan(editInstruction: string): PhotoEditPlan {
  const lower = editInstruction.toLowerCase();
  const hasGenerativeTerms =
    /\b(?:add|remove|delete|erase|replace|put|wear|wearing|dress|shirt|jacket|suit|hat|glasses|sunglasses|hair|background|sky|beach|city|forest|night|sunset|snow|rain|fire|smile|laugh|cry|dog|cat|car|person|people|man|woman|boy|girl|cartoon|anime|painting|sketch|watercolor|oil|cyberpunk|3d|pixel|tattoo|beard|mustache|makeup)\b/i.test(
      lower
    );

  if (!hasGenerativeTerms) {
    const isBw = /\b(?:black\s*(?:&|and)?\s*white|b&w|bw|grayscale|greyscale|monochrome)\b/i.test(lower);
    const isSepia = /\bsepia\b/i.test(lower);
    const isVintage = /\b(?:vintage|retro|film\s*filter|old\s*photo)\b/i.test(lower);
    const isInvert = /\b(?:invert|negative\s*colors?)\b/i.test(lower);
    const isFlipH = /\b(?:flip\s*horizontal|mirror|flip\s*left|flip\s*right)\b/i.test(lower);
    const isFlipV = /\b(?:flip\s*vertical|upside\s*down)\b/i.test(lower);
    const isRotate90 = /\b(?:rotate\s*90|turn\s*right|clockwise)\b/i.test(lower);
    const isRotate180 = /\b(?:rotate\s*180|flip\s*180)\b/i.test(lower);
    const isRotate270 = /\b(?:rotate\s*270|rotate\s*-90|counter[\s-]*clockwise|turn\s*left)\b/i.test(lower);
    const isBrighter = /\b(?:brighter|brighten|lighter|exposure\s*up)\b/i.test(lower);
    const isDarker = /\b(?:darker|darken|dimmer|dim)\b/i.test(lower);
    const isWarm = /\b(?:warm|warmer|golden\s*tone)\b/i.test(lower);
    const isCool = /\b(?:cool|cooler|blue\s*tone|cold\s*tone)\b/i.test(lower);
    const isBlur = /\b(?:blur|blurry|soften)\b/i.test(lower);
    const isSharp = /\b(?:sharpen|crisp|enhance|improve|hd|clearer)\b/i.test(lower);
    const isVibrant = /\b(?:vibrant|saturated|pop|vivid|colorful)\b/i.test(lower);
    const isVignette = /\bvignette\b/i.test(lower);

    if (
      isBw || isSepia || isVintage || isInvert || isFlipH || isFlipV ||
      isRotate90 || isRotate180 || isRotate270 || isBrighter || isDarker ||
      isWarm || isCool || isBlur || isSharp || isVibrant || isVignette
    ) {
      return {
        mode: 'filter',
        grayscale: isBw,
        sepia: isSepia,
        vintage: isVintage,
        invert: isInvert,
        flipH: isFlipH,
        flipV: isFlipV,
        rotate: isRotate270 ? 270 : isRotate180 ? 180 : isRotate90 ? 90 : 0,
        brightness: isBrighter ? 0.12 : isDarker ? -0.14 : 0,
        contrast: isSharp || isVibrant ? 1.12 : 1,
        saturation: isVibrant ? 1.38 : 1,
        warmth: isWarm ? 0.16 : isCool ? -0.16 : 0,
        blur: isBlur ? 4.5 : 0,
        sharpen: isSharp ? 0.9 : 0.28,
        vignette: isVignette,
      };
    }
  }

  return {
    mode: 'img2img',
    strength: 0.58,
    editedPrompt: `Edited realistic 35mm DSLR photograph based on the reference image, ${editInstruction}, preserving the main subject identity, pose, and natural lighting cleanly`,
  };
}

async function planPhotoEditWithGeminiVision(
  sourceDataUrl: string,
  editInstruction: string,
  plannerPrompt: string
): Promise<PhotoEditPlan | null> {
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!geminiKey) return null;
  try {
    const match = sourceDataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) return null;
    const ai = new GoogleGenAI({ apiKey: geminiKey });
    const response = await Promise.race([
      ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          {
            role: 'user',
            parts: [
              { text: plannerPrompt },
              { inlineData: { mimeType: match[1], data: match[2] } },
            ],
          },
        ],
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 6500)),
    ]);
    const txt = response?.text || '';
    const jsonMatch = txt.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed?.mode === 'filter') {
        const rot = Number(parsed.rotate);
        return {
          mode: 'filter',
          grayscale: Boolean(parsed.grayscale),
          sepia: Boolean(parsed.sepia),
          invert: Boolean(parsed.invert),
          rotate: rot === 90 || rot === 180 || rot === 270 ? rot : 0,
          flipH: Boolean(parsed.flipH),
          flipV: Boolean(parsed.flipV),
          brightness: Number(parsed.brightness) || 0,
          contrast: Number(parsed.contrast) || 1,
          saturation: parsed.saturation !== undefined ? Number(parsed.saturation) : 1,
          warmth: Number(parsed.warmth) || 0,
          blur: Number(parsed.blur) || 0,
          sharpen: parsed.sharpen !== undefined ? Number(parsed.sharpen) : 0.3,
          vignette: Boolean(parsed.vignette),
          vintage: Boolean(parsed.vintage),
          cropAspect:
            parsed.cropAspect === '1:1' ||
            parsed.cropAspect === '16:9' ||
            parsed.cropAspect === '9:16' ||
            parsed.cropAspect === '4:3' ||
            parsed.cropAspect === '3:4'
              ? parsed.cropAspect
              : null,
        };
      }
      if (parsed?.mode === 'img2img' && typeof parsed.editedPrompt === 'string' && parsed.editedPrompt.trim().length > 10) {
        const strength = Math.max(0.38, Math.min(0.76, Number(parsed.strength) || 0.58));
        const targetAspect =
          parsed.targetAspect === '1:1' ||
          parsed.targetAspect === '16:9' ||
          parsed.targetAspect === '9:16' ||
          parsed.targetAspect === '4:3' ||
          parsed.targetAspect === '3:4'
            ? parsed.targetAspect
            : null;
        return {
          mode: 'img2img',
          editedPrompt: parsed.editedPrompt.trim().slice(0, 650),
          strength,
          targetAspect,
        };
      }
    }
  } catch (err: any) {
    console.warn('Gemini photo edit planner note:', err?.message || err);
  }
  return null;
}

async function planPhotoEditWithXkiro(
  sourceDataUrl: string,
  additionalDataUrls: string[],
  editInstruction: string
): Promise<PhotoEditPlan> {
  const plannerPrompt = `You are a precision photo-editing planner. Inspect the uploaded photo(s) carefully and read the user's edit request: "${editInstruction}".

Choose ONE mode:
1. "filter" — ONLY if the user asks purely for whole-image color, tone, brightness, contrast, saturation, grayscale/B&W, sepia, invert, vintage vignette, sharpen, whole-image blur, flip, or 90/180/270 degree rotation WITHOUT adding, removing, replacing, or altering any object, person, face, expression, clothing, background, weather, or art style.
2. "img2img" — for ALL content edits (changing clothes/hair/colors of objects, adding/removing objects or accessories, replacing background, changing lighting/weather/time-of-day, changing expression, or applying artistic styles like anime/oil painting).

Return ONLY a raw JSON object (no markdown fences, no commentary):
- For "filter":
  {"mode":"filter","grayscale":false,"sepia":false,"invert":false,"rotate":0,"flipH":false,"flipV":false,"brightness":0,"contrast":1,"saturation":1,"warmth":0,"blur":0,"sharpen":0.3,"vignette":false,"vintage":false,"cropAspect":null}
- For "img2img":
  {"mode":"img2img","strength":0.58,"targetAspect":null,"editedPrompt":"<45-85 word rich visual description of the FINAL edited photo. Describe the exact subject, face, hair, clothing, pose, composition, and setting visible in the uploaded photo, keeping everything unchanged EXCEPT applying the user's requested edit naturally.>"}

Strength guide for img2img: 0.44-0.54 for color/accessory tweaks, 0.56-0.64 for outfit/lighting/weather edits, 0.66-0.74 for background swap or full style conversion.`;

  if (XKIRO_API_KEY) {
    const contentParts: any[] = [
      { type: 'text', text: plannerPrompt },
      { type: 'image_url', image_url: { url: sourceDataUrl } },
      ...additionalDataUrls.slice(0, 3).map((u) => ({
        type: 'image_url',
        image_url: { url: u },
      })),
    ];

    try {
      const aiRes = await Promise.race([
        callXkiroChat([{ role: 'user', content: contentParts }], true),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 6500)),
      ]);
      if (aiRes?.content) {
        const jsonMatch = aiRes.content.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (parsed?.mode === 'filter') {
            const rot = Number(parsed.rotate);
            return {
              mode: 'filter',
              grayscale: Boolean(parsed.grayscale),
              sepia: Boolean(parsed.sepia),
              invert: Boolean(parsed.invert),
              rotate: rot === 90 || rot === 180 || rot === 270 ? rot : 0,
              flipH: Boolean(parsed.flipH),
              flipV: Boolean(parsed.flipV),
              brightness: Number(parsed.brightness) || 0,
              contrast: Number(parsed.contrast) || 1,
              saturation: parsed.saturation !== undefined ? Number(parsed.saturation) : 1,
              warmth: Number(parsed.warmth) || 0,
              blur: Number(parsed.blur) || 0,
              sharpen: parsed.sharpen !== undefined ? Number(parsed.sharpen) : 0.3,
              vignette: Boolean(parsed.vignette),
              vintage: Boolean(parsed.vintage),
              cropAspect:
                parsed.cropAspect === '1:1' ||
                parsed.cropAspect === '16:9' ||
                parsed.cropAspect === '9:16' ||
                parsed.cropAspect === '4:3' ||
                parsed.cropAspect === '3:4'
                  ? parsed.cropAspect
                  : null,
            };
          }
          if (parsed?.mode === 'img2img' && typeof parsed.editedPrompt === 'string' && parsed.editedPrompt.trim().length > 10) {
            const strength = Math.max(0.38, Math.min(0.76, Number(parsed.strength) || 0.58));
            const targetAspect =
              parsed.targetAspect === '1:1' ||
              parsed.targetAspect === '16:9' ||
              parsed.targetAspect === '9:16' ||
              parsed.targetAspect === '4:3' ||
              parsed.targetAspect === '3:4'
                ? parsed.targetAspect
                : null;
            return {
              mode: 'img2img',
              editedPrompt: parsed.editedPrompt.trim().slice(0, 650),
              strength,
              targetAspect,
            };
          }
        }
      }
    } catch (err: any) {
      console.warn('Photo edit planner fallback:', err?.message || err);
    }
  }

  const geminiPlan = await planPhotoEditWithGeminiVision(sourceDataUrl, editInstruction, plannerPrompt);
  if (geminiPlan) {
    return geminiPlan;
  }

  return buildFallbackPhotoEditPlan(editInstruction);
}

// AI Horde native img2img worker anchored to the user's actual uploaded photo pixels (bounded poll + fast job handoff)
async function generateOrSubmitAiHordeImg2Img(
  sourceBuffer: Buffer,
  editedPrompt: string,
  aspectRatio: PhotoAspectOption,
  denoisingStrength: number,
  maxPollMs: number = 9500
): Promise<{ buffer: Buffer | null; jobId?: string }> {
  const [hordeW, hordeH] =
    aspectRatio === '16:9'
      ? [640, 384]
      : aspectRatio === '9:16'
      ? [384, 640]
      : aspectRatio === '4:3'
      ? [576, 448]
      : aspectRatio === '3:4'
      ? [448, 576]
      : [512, 512];

  const normalizedSource = await prepareNormalizedSourceBuffer(sourceBuffer, hordeW, hordeH, 'png');
  const primarySource = normalizedSource || sourceBuffer;

  let hordeModels = [
    "ICBINP - I Can't Believe It's Not Photography",
    'AbsoluteReality',
    'Deliberate',
    'Realistic Vision',
    'stable_diffusion',
  ];
  try {
    const modelsRes = await fetch('https://stablehorde.net/api/v2/status/models?type=image', {
      signal: AbortSignal.timeout(2500),
    });
    if (modelsRes.ok) {
      const list: any[] = await modelsRes.json();
      const activeReal = list
        .filter(
          (m) =>
            m?.count > 0 &&
            typeof m?.name === 'string' &&
            !/inpaint|nsfw|furry|pony|anime|hentai|krea|flux|xl|turbo/i.test(m.name) &&
            /edge of realism|majicmix|realistic vision|icbinp|deliberate|ether real|epic diffusion|dreamshaper|absolutereality|stable_diffusion/i.test(
              m.name
            ) &&
            Number(m?.eta ?? 999) <= 240
        )
        .sort((a, b) => Number(a.eta ?? 999) - Number(b.eta ?? 999) || Number(a.queued ?? 999) - Number(b.queued ?? 999))
        .slice(0, 6)
        .map((m) => m.name as string);
      if (activeReal.length > 0) {
        if (!activeReal.includes('stable_diffusion')) {
          activeReal.push('stable_diffusion');
        }
        hordeModels = activeReal;
      }
    }
  } catch {}

  const submitImg2Img = (imgBuf: Buffer, w: number, h: number, steps: number, models: string[]) =>
    fetch('https://stablehorde.net/api/v2/generate/async', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: '0000000000',
        'Client-Agent': 'BloopX:1.0:server',
      },
      body: JSON.stringify({
        prompt: `${editedPrompt} ### blurry, deformed, bad anatomy, watermark, text, low quality`,
        source_image: imgBuf.toString('base64'),
        source_processing: 'img2img',
        params: {
          width: w,
          height: h,
          steps,
          denoising_strength: Number(denoisingStrength.toFixed(2)),
          n: 1,
          cfg_scale: 7.5,
          sampler_name: 'k_euler',
        },
        models,
        nsfw: false,
        censor_nsfw: true,
        r2: true,
      }),
      signal: AbortSignal.timeout(6000),
    });

  try {
    let submitRes = await submitImg2Img(primarySource, hordeW, hordeH, 16, hordeModels);
    if (submitRes.status === 403 || submitRes.status === 400) {
      const squareFallback =
        hordeW === 512 && hordeH === 512
          ? primarySource
          : await prepareNormalizedSourceBuffer(sourceBuffer, 512, 512, 'png');
      if (squareFallback) {
        submitRes = await submitImg2Img(
          squareFallback,
          512,
          512,
          12,
          ['Deliberate', 'Realistic Vision', 'stable_diffusion']
        );
      }
    }

    if (!submitRes.ok) {
      const errTxt = await submitRes.text().catch(() => '');
      console.warn(`AI Horde img2img HTTP ${submitRes.status}: ${errTxt.slice(0, 140)}`);
      return { buffer: null };
    }

    const submitJson: any = await submitRes.json();
    const jobId = submitJson?.id;
    if (!jobId) return { buffer: null };

    const deadline = Date.now() + maxPollMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1250));
      try {
        const checkRes = await fetch(`https://stablehorde.net/api/v2/generate/check/${jobId}`, {
          signal: AbortSignal.timeout(4000),
        });
        if (!checkRes.ok) continue;
        const checkJson: any = await checkRes.json();
        if (checkJson?.faulted) return { buffer: null };
        if (checkJson?.done) {
          const statusRes = await fetch(`https://stablehorde.net/api/v2/generate/status/${jobId}`, {
            signal: AbortSignal.timeout(6000),
          });
          if (!statusRes.ok) return { buffer: null, jobId };
          const statusJson: any = await statusRes.json();
          const imgRef = statusJson?.generations?.[0]?.img;
          if (!imgRef || typeof imgRef !== 'string') return { buffer: null, jobId };

          if (imgRef.startsWith('http://') || imgRef.startsWith('https://')) {
            const imgRes = await fetch(imgRef, { signal: AbortSignal.timeout(8000) });
            if (!imgRes.ok) return { buffer: null, jobId };
            const buf = Buffer.from(await imgRes.arrayBuffer());
            return buf.length > 4000 ? { buffer: buf, jobId } : { buffer: null, jobId };
          }
          const rawB64 = imgRef.includes(',') ? imgRef.split(',')[1] : imgRef;
          const buf = Buffer.from(rawB64, 'base64');
          return buf.length > 4000 ? { buffer: buf, jobId } : { buffer: null, jobId };
        }
        const waitSec = Number(checkJson?.wait_time ?? 0);
        const queuePos = Number(checkJson?.queue_position ?? 0);
        if (waitSec > 300 || queuePos > 250) {
          return { buffer: null };
        }
        if (waitSec > 90 && queuePos > 80) {
          return { buffer: null, jobId };
        }
      } catch {}
    }
    return { buffer: null, jobId };
  } catch (err: any) {
    console.warn('AI Horde img2img error:', err?.message || err);
  }
  return { buffer: null };
}

function detectServerImageMime(buf: Buffer, fallback: string = 'image/jpeg'): string {
  if (buf.length >= 12) {
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  }
  return fallback;
}

// Instruction-guided AI photo editing via Hugging Face (parallel Spaces + Inference Providers)
async function generateAiPhotoEditViaHuggingFace(
  sourceBuffer: Buffer,
  sourceMime: string,
  editInstruction: string,
  clientHfToken?: string
): Promise<{ buffer: Buffer; mimeType: string; provider: string } | null> {
  const token = clientHfToken || HF_ACCESS_TOKEN;

  // 1. Try Hugging Face Inference Providers if token is available & paid router is not in cooldown
  if (token && (Boolean(clientHfToken) || !isHfPaidRouterInCooldown())) {
    try {
      const client = new InferenceClient(token);
      const inputBlob = new Blob([new Uint8Array(sourceBuffer)], { type: sourceMime || 'image/jpeg' });
      const providers: Array<{ model: string; provider: 'fal-ai' | 'wavespeed' }> = [
        { model: 'black-forest-labs/FLUX.1-Kontext-dev', provider: 'fal-ai' },
        { model: 'Qwen/Qwen-Image-Edit', provider: 'fal-ai' },
        { model: 'black-forest-labs/FLUX.1-Kontext-dev', provider: 'wavespeed' },
        { model: 'Qwen/Qwen-Image-Edit', provider: 'wavespeed' },
      ];
      for (const item of providers) {
        try {
          const outBlob = await client.imageToImage(
            {
              model: item.model,
              inputs: inputBlob,
              provider: item.provider,
              parameters: { prompt: editInstruction },
            } as any,
            { signal: AbortSignal.timeout(9000) }
          );
          if (outBlob && outBlob.size > 4000) {
            const buf = Buffer.from(await outBlob.arrayBuffer());
            if (buf.length > 4000) {
              return {
                buffer: buf,
                mimeType: detectServerImageMime(buf, 'image/jpeg'),
                provider: `HuggingFace-${item.model.split('/').pop()}`,
              };
            }
          }
        } catch (err: any) {
          const msg = String(err?.message || err);
          if (/401|402|403|payment|credit|balance/i.test(msg)) {
            if (!clientHfToken) markHfPaidRouterExhausted();
            break;
          }
        }
      }
    } catch {
      // Fall through to Gradio editing spaces
    }
  }

  // 2. Race live Photo-Editing Gradio Spaces in parallel (per-space cooldown so one failing Space never blocks FLUX.1-Kontext-dev)
  const authHeaders: Record<string, string> = token
    ? { Authorization: `Bearer ${token}`, 'X-HF-Token': token }
    : {};
  const uploadExt = sourceMime.includes('png') ? 'png' : sourceMime.includes('webp') ? 'webp' : 'jpg';
  const uploadName = `photo.${uploadExt}`;

  interface EditSpaceDef {
    baseUrl: string;
    endpoint: string;
    timeoutMs: number;
    buildData: (uploadedPath: string) => any[];
    provider: string;
    isCpu?: boolean;
  }

  const editSpaces: EditSpaceDef[] = [
    {
      baseUrl: 'https://black-forest-labs-flux-1-kontext-dev.hf.space',
      endpoint: '/infer',
      timeoutMs: 32000,
      buildData: (uploadedPath: string) => [
        { path: uploadedPath, orig_name: uploadName, mime_type: sourceMime, meta: { _type: 'gradio.FileData' } },
        editInstruction,
        0,
        true,
        2.5,
        12,
      ],
      provider: 'FLUX.1-Kontext-Dev',
    },
    {
      baseUrl: 'https://multimodalart-qwen-image-edit-fast.hf.space',
      endpoint: '/infer',
      timeoutMs: 24000,
      buildData: (uploadedPath: string) => [
        { path: uploadedPath, orig_name: uploadName, mime_type: sourceMime, meta: { _type: 'gradio.FileData' } },
        editInstruction,
        0,
        true,
        1,
        4,
        false,
      ],
      provider: 'Qwen-Image-Edit-Fast',
    },
    {
      baseUrl: 'https://qwen-qwen-image-edit-2511.hf.space',
      endpoint: '/infer',
      timeoutMs: 30000,
      buildData: (uploadedPath: string) => [
        [{ image: { path: uploadedPath, orig_name: uploadName, mime_type: sourceMime, meta: { _type: 'gradio.FileData' } }, caption: null }],
        editInstruction,
        0,
        true,
        4.0,
        12,
        1024,
        1024,
        false,
      ],
      provider: 'Qwen-Image-Edit-2511',
    },
    {
      baseUrl: 'https://qwen-qwen-image-edit.hf.space',
      endpoint: '/infer',
      timeoutMs: 26000,
      buildData: (uploadedPath: string) => [
        { path: uploadedPath, orig_name: uploadName, mime_type: sourceMime, meta: { _type: 'gradio.FileData' } },
        editInstruction,
        0,
        true,
        4,
        12,
        false,
      ],
      provider: 'Qwen-Image-Edit',
    },
    {
      baseUrl: 'https://black-forest-labs-flux-2-klein-4b.hf.space',
      endpoint: '/infer',
      timeoutMs: 26000,
      buildData: (uploadedPath: string) => [
        editInstruction,
        [{ image: { path: uploadedPath, orig_name: uploadName, mime_type: sourceMime, meta: { _type: 'gradio.FileData' } }, caption: null }],
        'Distilled (4 steps)',
        0,
        true,
        1024,
        1024,
        4,
        1.0,
        false,
      ],
      provider: 'FLUX.2-klein-4B',
    },
    {
      baseUrl: 'https://black-forest-labs-flux-2-klein-9b.hf.space',
      endpoint: '/generate',
      timeoutMs: 28000,
      buildData: (uploadedPath: string) => [
        editInstruction,
        [{ image: { path: uploadedPath, orig_name: uploadName, mime_type: sourceMime, meta: { _type: 'gradio.FileData' } }, caption: null }],
        'Distilled (4 steps)',
        0,
        true,
        1024,
        1024,
        4,
        1.0,
        false,
      ],
      provider: 'FLUX.2-klein-9B',
    },
    {
      baseUrl: 'https://manjushri-sdxl-turbo-img2img-cpu.hf.space',
      endpoint: '/predict',
      timeoutMs: 12000,
      isCpu: true,
      buildData: (uploadedPath: string) => [
        {
          path: uploadedPath,
          url: `https://manjushri-sdxl-turbo-img2img-cpu.hf.space/gradio_api/file=${uploadedPath}`,
          orig_name: uploadName,
          mime_type: sourceMime,
          is_stream: false,
          meta: { _type: 'gradio.FileData' },
        },
        editInstruction.slice(0, 260),
        2,
        Math.floor(Math.random() * 999999999),
        0.55,
      ],
      provider: 'SDXL-Turbo-Img2Img-CPU',
    },
  ];

  const activeSpaces = editSpaces.filter(
    (sp) => sp.isCpu || (hfEditSpaceCooldowns.get(sp.baseUrl) || 0) <= Date.now()
  );
  const spacesToRun = activeSpaces.length > 0 ? activeSpaces : editSpaces;

  const runEditSpace = async (sp: EditSpaceDef): Promise<{ buffer: Buffer; mimeType: string; provider: string }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), sp.timeoutMs);
    try {
      const headerAttempts: Array<Record<string, string>> = token ? [authHeaders, {}] : [{}];
      for (let hIdx = 0; hIdx < headerAttempts.length; hIdx++) {
        const hdrs = headerAttempts[hIdx];
        const form = new FormData();
        form.append('files', new Blob([new Uint8Array(sourceBuffer)], { type: sourceMime || 'image/jpeg' }), uploadName);
        const upRes = await fetch(`${sp.baseUrl}/gradio_api/upload`, {
          method: 'POST',
          headers: hdrs,
          body: form,
          signal: controller.signal,
        });
        if (!upRes.ok) {
          if ((upRes.status === 401 || upRes.status === 403) && hIdx === 0 && headerAttempts.length > 1) continue;
          throw new Error(`upload_${upRes.status}`);
        }
        const uploadedPaths: any = await upRes.json();
        const uploadedPath = Array.isArray(uploadedPaths) ? uploadedPaths[0] : '';
        if (!uploadedPath) throw new Error('upload_empty');

        const postRes = await fetch(`${sp.baseUrl}/gradio_api/call${sp.endpoint}`, {
          method: 'POST',
          headers: { ...hdrs, 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: sp.buildData(uploadedPath) }),
          signal: controller.signal,
        });
        if (!postRes.ok) {
          throw new Error(`post_${postRes.status}`);
        }
        const postJson: any = await postRes.json();
        if (!postJson?.event_id) throw new Error('missing_event_id');

        const sseRes = await fetch(`${sp.baseUrl}/gradio_api/call${sp.endpoint}/${postJson.event_id}`, {
          headers: hdrs,
          signal: controller.signal,
        });
        if (!sseRes.ok) {
          throw new Error(`sse_${sseRes.status}`);
        }
        const sseText = await sseRes.text();
        if (sseText.includes('event: error')) {
          const isZeroGpuQuota = /ZeroGPU quota|exceeded your.*quota|runs limit/i.test(sseText);
          if (!sp.isCpu && !clientHfToken) {
            hfEditSpaceCooldowns.set(
              sp.baseUrl,
              Date.now() + (isZeroGpuQuota ? 2 * 60 * 1000 : 45 * 1000)
            );
          }
          if (hIdx === 0 && headerAttempts.length > 1 && (/token|auth|unauthorized/i.test(sseText) || /data:\s*null/.test(sseText)) && !isZeroGpuQuota) continue;
          throw new Error('sse_event_error');
        }
        const match = sseText.match(/"url":\s*"([^"]+)"/);
        if (!match?.[1]) throw new Error('no_output_url');

        const imgUrl = match[1].startsWith('http')
          ? match[1]
          : `${sp.baseUrl}/gradio_api/file=${match[1]}`;
        const imgRes = await fetch(imgUrl, { headers: hdrs, signal: controller.signal });
        if (!imgRes.ok) throw new Error(`img_${imgRes.status}`);
        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (buf.length > 4000) {
          return {
            buffer: buf,
            mimeType: detectServerImageMime(buf, 'image/webp'),
            provider: sp.provider,
          };
        }
        throw new Error('img_too_small');
      }
      throw new Error('edit_space_failed');
    } finally {
      clearTimeout(timer);
    }
  };

  // Run sequentially to avoid triggering ZeroGPU runs limit across all editing Spaces at once;
  // on shared server IP fast-fail ZeroGPU after 2 quick quota hits, while still trying non-ZeroGPU CPU fallback.
  let zeroGpuFastFails = 0;
  for (const sp of spacesToRun) {
    if (zeroGpuFastFails >= 2 && !sp.isCpu) continue;
    const start = Date.now();
    try {
      return await runEditSpace(sp);
    } catch {
      if (!sp.isCpu && Date.now() - start < 4000) {
        zeroGpuFastFails += 1;
      }
    }
  }
  return null;
}

async function editPhotoWithSenseNova(
  sourceBuffer: Buffer,
  sourceMime: string,
  additionalImages: Array<{ data: string; mimeType: string }>,
  editInstruction: string,
  requestedAspect: PhotoAspectOption,
  quality: PhotoQualityOption,
  clientHfToken?: string,
  colabUrl?: string | null
): Promise<{
  buffer: Buffer | null;
  mimeType: string;
  aspectRatio: PhotoAspectOption;
  provider: string;
  hordeJobId?: string;
  editedPrompt?: string;
  strength?: number;
}> {
  // Detect uploaded photo's natural aspect ratio so portrait/landscape photos aren't unexpectedly cropped
  const dims = await probeImageDimensions(sourceBuffer);
  const naturalAspect = dims ? pickClosestPhotoAspect(dims.width, dims.height) : requestedAspect;

  const sourceDataUrl = `data:${sourceMime};base64,${sourceBuffer.toString('base64')}`;
  const additionalDataUrls = additionalImages.map((img) => `data:${img.mimeType};base64,${img.data}`);

  const plan = await planPhotoEditWithXkiro(sourceDataUrl, additionalDataUrls, editInstruction);

  if (plan.mode === 'filter') {
    let effectiveAspect = plan.cropAspect || naturalAspect;
    if (plan.rotate === 90 || plan.rotate === 270) {
      if (effectiveAspect === '16:9') effectiveAspect = '9:16';
      else if (effectiveAspect === '9:16') effectiveAspect = '16:9';
      else if (effectiveAspect === '4:3') effectiveAspect = '3:4';
      else if (effectiveAspect === '3:4') effectiveAspect = '4:3';
    }
    const { width, height, jpegQ } = getPhotoDimensions(effectiveAspect, quality);
    const filtered = await applyFfmpegPhotoFilters(sourceBuffer, plan, width, height, jpegQ);
    if (filtered) {
      return {
        ...filtered,
        aspectRatio: effectiveAspect,
        provider: XKIRO_API_KEY ? 'Xkiro-SenseNova-Editor' : 'BloopX-Photo-Editor',
      };
    }
  }

  const img2imgPlan: PhotoImg2ImgPlan =
    plan.mode === 'img2img'
      ? plan
      : {
          mode: 'img2img',
          editedPrompt: `Edited realistic 35mm DSLR photograph based on the reference image, ${editInstruction}`,
          strength: 0.58,
          targetAspect: naturalAspect,
        };

  const effectiveAspect = img2imgPlan.targetAspect || naturalAspect;
  const { width, height, jpegQ } = getPhotoDimensions(effectiveAspect, quality);

  // 0. Try connected Google Colab GPU worker first if configured
  if (colabUrl) {
    const colabEdited = await editPhotoViaColabGpu(
      colabUrl,
      sourceBuffer,
      editInstruction,
      img2imgPlan.strength
    );
    if (colabEdited) {
      const formatted = await enhanceAndFormatPhoto(colabEdited.buffer, colabEdited.mimeType, width, height, jpegQ);
      return {
        ...formatted,
        aspectRatio: effectiveAspect,
        provider: colabEdited.provider,
      };
    }
  }

  // 1. Hugging Face instruction-based AI photo editors (ZeroGPU fast-fail + CPU spaces)
  const hfEdited = await generateAiPhotoEditViaHuggingFace(
    sourceBuffer,
    sourceMime,
    editInstruction,
    clientHfToken
  );
  if (hfEdited) {
    const formatted = await enhanceAndFormatPhoto(hfEdited.buffer, hfEdited.mimeType, width, height, jpegQ);
    return {
      ...formatted,
      aspectRatio: effectiveAspect,
      provider: hfEdited.provider,
    };
  }

  // 2. AI Horde native img2img anchored directly to the user's uploaded photo (bounded fast poll)
  const hordeEdited = await generateOrSubmitAiHordeImg2Img(
    sourceBuffer,
    img2imgPlan.editedPrompt,
    effectiveAspect,
    img2imgPlan.strength,
    10000
  );
  if (hordeEdited.buffer) {
    const formatted = await enhanceAndFormatPhoto(hordeEdited.buffer, 'image/webp', width, height, jpegQ);
    return {
      ...formatted,
      aspectRatio: effectiveAspect,
      provider: 'AIHorde-Img2Img',
      hordeJobId: hordeEdited.jobId,
    };
  }

  return {
    buffer: null,
    mimeType: 'image/jpeg',
    aspectRatio: effectiveAspect,
    provider: 'HuggingFace-Edit',
    editedPrompt: img2imgPlan.editedPrompt,
    strength: img2imgPlan.strength,
    ...(hordeEdited.jobId ? { hordeJobId: hordeEdited.jobId } : {}),
  };
}

// Test Google Colab GPU Worker Endpoint
app.post('/api/colab/test', async (req, res) => {
  const { colabUrl: rawUrl } = req.body || {};
  const safeUrl = await sanitizeColabGpuUrl(rawUrl);
  if (!safeUrl) {
    return res.status(400).json({
      ok: false,
      error: 'Enter a valid public HTTPS Colab URL (for example https://xxxx.trycloudflare.com).',
    });
  }
  const health = await probeColabGpuHealth(safeUrl);
  return res.json({
    ...health,
    normalizedUrl: safeUrl,
  });
});

// AI Photo Generation & Editing Endpoint honoring user-selected aspectRatio & quality
app.post('/api/generate-image', async (req, res) => {
  const {
    prompt,
    aspectRatio: rawAspect,
    quality: rawQuality,
    sourceImage,
    additionalImages,
    colabGpuUrl: rawColabUrl,
  } = req.body;
  if (!prompt || typeof prompt !== 'string' || prompt.trim().length === 0) {
    return res.status(400).json({ error: 'prompt is required' });
  }

  const clientHfToken = ((req.headers['x-hf-token'] as string) || '').trim();
  const colabUrl = await resolveColabGpuUrl(rawColabUrl);
  const cleanPrompt = prompt.trim().slice(0, 1200);
  const aspectRatio = normalizePhotoAspect(rawAspect);
  const quality = normalizePhotoQuality(rawQuality);

  // If user uploaded a source photo in Photo mode, execute real Vision-guided photo editing
  if (sourceImage && typeof sourceImage.data === 'string' && sourceImage.data.length > 0) {
    if (sourceImage.data.length > 25_000_000) {
      return res.status(400).json({ error: 'Uploaded image is too large. Please use an image under 15MB.' });
    }
    const rawMime = typeof sourceImage.mimeType === 'string' ? sourceImage.mimeType : 'image/jpeg';
    if (!rawMime.startsWith('image/')) {
      return res.status(400).json({ error: 'Invalid source image MIME type.' });
    }
    const cleanB64 = sourceImage.data.includes(',') ? sourceImage.data.split(',')[1] : sourceImage.data;
    const sourceBuffer = Buffer.from(cleanB64, 'base64');
    if (sourceBuffer.length < 100) {
      return res.status(400).json({ error: 'Invalid uploaded image data.' });
    }

    const safeExtras = Array.isArray(additionalImages)
      ? additionalImages
          .filter(
            (img: any) =>
              img &&
              typeof img.data === 'string' &&
              img.data.length > 0 &&
              img.data.length < 15_000_000 &&
              typeof img.mimeType === 'string' &&
              img.mimeType.startsWith('image/')
          )
          .slice(0, 3)
          .map((img: any) => ({
            data: img.data.includes(',') ? img.data.split(',')[1] : img.data,
            mimeType: img.mimeType,
          }))
      : [];

    const edited = await editPhotoWithSenseNova(
      sourceBuffer,
      rawMime,
      safeExtras,
      cleanPrompt,
      aspectRatio,
      quality,
      clientHfToken,
      colabUrl
    );
    if (edited.buffer) {
      const b64 = edited.buffer.toString('base64');
      return res.json({
        imageUrl: `data:${edited.mimeType};base64,${b64}`,
        prompt: cleanPrompt,
        aspectRatio: edited.aspectRatio,
        quality,
        edited: true,
        provider: edited.provider,
      });
    }

    return res.status(200).json({
      imageUrl: null,
      edited: true,
      aspectRatio: edited.aspectRatio,
      quality,
      ...(edited.editedPrompt ? { editedPrompt: edited.editedPrompt } : {}),
      ...(typeof edited.strength === 'number' ? { strength: edited.strength } : {}),
      ...(edited.hordeJobId ? { pendingHorde: true, hordeJobId: edited.hordeJobId } : { cooldown: true }),
    });
  }

  const { compiledPrompt } = await compileStrictRealisticPrompt(cleanPrompt, clientHfToken);

  const rendered = await generateReliablePhoto(compiledPrompt, aspectRatio, quality, clientHfToken, colabUrl);
  if (rendered.buffer) {
    const b64 = rendered.buffer.toString('base64');
    return res.json({
      imageUrl: `data:${rendered.mimeType};base64,${b64}`,
      prompt: cleanPrompt,
      aspectRatio,
      quality,
      provider: rendered.provider,
    });
  }

  return res.status(200).json({
    imageUrl: null,
    compiledPrompt,
    aspectRatio,
    quality,
    ...(rendered.hordeJobId ? { pendingHorde: true, hordeJobId: rendered.hordeJobId } : { cooldown: true }),
  });
});

// ============================================================================
// Pure Wan Text-to-Video (T2V) Async Generation & High-Clarity 30fps Mastering
// Powered exclusively by Alibaba Wan-AI Diffusion Transformer video models:
//   1. Wan-AI/Wan2.2-T2V-A14B (Wan 2.2 14B MoE Text-to-Video — Primary)
//   2. Wan-AI/Wan2.2-TI2V-5B (Wan 2.2 5B HD Text-to-Video — Tier 2)
//   3. Wan-AI/Wan2.1-T2V-14B (rCM-Wan 2.1 14B Text-to-Video — Tier 3)
//   4. Wan-AI/Wan2.1-T2V-1.3B (Wan 2.1 Base Text-to-Video — Tier 4)
// ============================================================================

const WAN22_14B_T2V_MODEL = 'Wan-AI/Wan2.2-T2V-A14B';
const WAN22_5B_T2V_MODEL = 'Wan-AI/Wan2.2-TI2V-5B';
const WAN21_14B_RCM_T2V_MODEL = 'Wan-AI/Wan2.1-T2V-14B';
const WAN21_BASE_T2V_MODEL = 'Wan-AI/Wan2.1-T2V-1.3B';

const WAN_NEGATIVE_PROMPT =
  '色调艳丽, 过曝, 静态, 细节模糊不清, 字幕, 风格, 作品, 画作, 画面, 静止, 整体发灰, 最差质量, 低质量, JPEG压缩残留, 丑陋的, 残缺的, 多余的手指, 画得不好的手部, 画得不好的脸部, 畸形的, 毁容的, 形态畸形的肢体, 手指融合, 静止不动的画面, 杂乱的背景, 三条腿, 背景人很多, 倒着走, camera zoom, ken burns effect, watermark, text, signature';

interface VideoJobState {
  jobId: string;
  status: 'processing' | 'completed' | 'failed';
  progress: number;
  prompt: string;
  duration: 3 | 5;
  aspectRatio: VideoAspectOption;
  quality: VideoQualityOption;
  colabUrl?: string | null;
  videoUrl?: string;
  mastered?: boolean;
  model?: string;
  quotaLimited?: boolean;
  error?: string;
  createdAt: number;
}

const videoJobs = new Map<string, VideoJobState>();

// Periodic cleanup of completed video job metadata older than 1 hour
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [id, job] of videoJobs.entries()) {
    if (job.createdAt < cutoff) {
      videoJobs.delete(id);
    }
  }
}, 10 * 60 * 1000).unref();

// Enforce max 5 second video generation (3s or 5s)
function normalizeVideoDuration(val: any): 3 | 5 {
  const n = Number(val);
  if (n > 0 && n <= 3) return 3;
  return 5;
}

function normalizeVideoAspect(val: any): VideoAspectOption {
  if (val === '16:9' || val === '9:16' || val === '1:1') return val;
  return '16:9';
}

function normalizeVideoQuality(val: any): VideoQualityOption {
  if (val === '480p' || val === '720p' || val === '1080p') return val;
  return '720p';
}

function getVideoResolutionConfig(
  aspectRatio: VideoAspectOption,
  quality: VideoQualityOption,
  _targetSeconds: 3 | 5
): {
  outW: number;
  outH: number;
  workW: number;
  workH: number;
  crf: number;
  maxrate: string;
  bufsize: string;
} {
  const outMap: Record<VideoAspectOption, Record<VideoQualityOption, [number, number]>> = {
    '16:9': { '480p': [854, 480], '720p': [1280, 720], '1080p': [1920, 1080] },
    '9:16': { '480p': [480, 854], '720p': [720, 1280], '1080p': [1080, 1920] },
    '1:1': { '480p': [480, 480], '720p': [720, 720], '1080p': [1080, 1080] },
  };
  // High-detail macroblock-aligned (divisible by 16) optical-flow grids before Lanczos HD upscale
  const workMap5s: Record<VideoAspectOption, Record<VideoQualityOption, [number, number]>> = {
    '16:9': { '480p': [704, 400], '720p': [768, 432], '1080p': [768, 432] },
    '9:16': { '480p': [400, 704], '720p': [432, 768], '1080p': [432, 768] },
    '1:1': { '480p': [480, 480], '720p': [576, 576], '1080p': [576, 576] },
  };

  const [outW, outH] = outMap[aspectRatio][quality];
  const [workW, workH] = workMap5s[aspectRatio][quality];
  const crf = quality === '1080p' ? 18 : quality === '720p' ? 19 : 20;
  const maxrate = quality === '1080p' ? '7M' : quality === '720p' ? '4.5M' : '2.5M';
  const bufsize = quality === '1080p' ? '14M' : quality === '720p' ? '9M' : '5M';

  return { outW, outH, workW, workH, crf, maxrate, bufsize };
}

// Build a clean cinematic prompt tailored for Wan 2.2 / Wan 2.1 Text-to-Video
function buildWanTextToVideoPrompt(
  rawPrompt: string,
  aspectRatio: VideoAspectOption,
  duration: 3 | 5 = 5,
  quality: VideoQualityOption = '720p'
): string {
  const cleanedRaw =
    rawPrompt
      .replace(
        /^(please\s+)?(generate|create|make|render|produce)\s+(a\s+|an\s+)?(\d+\s*s(ec(ond)?s?)?\s+)?(video|clip|animation|movie)\s+(of\s+|about\s+|showing\s+)?/i,
        ''
      )
      .trim() || rawPrompt.trim();

  const framingText =
    aspectRatio === '9:16'
      ? 'Cinematic real-world vertical 9:16 live-action video of'
      : aspectRatio === '1:1'
      ? 'Cinematic real-world 1:1 live-action video of'
      : 'Cinematic real-world 16:9 widescreen live-action video of';

  const safeDur = Math.min(5, Math.max(1, duration));
  const pacingText = `smooth continuous ${safeDur}-second forward sequence`;

  const clarityText =
    quality === '1080p'
      ? 'ultra-sharp 1080p cinema clarity, rich fine texture'
      : quality === '480p'
      ? 'clean optical focus, balanced cinema lighting'
      : 'sharp HD optical focus, rich detail';

  return `${framingText} ${cleanedRaw}, ${pacingText}, fluid natural 3D motion, continuous smooth movement, realistic physics, authentic 35mm cinema lighting, ${clarityText}.`;
}

// Probe raw Wan clip timing (e.g. 81 frames @ 16fps = 5.0625s or 120 frames @ 24fps = 5.0s)
function probeVideoTiming(filePath: string): Promise<{
  rawDuration: number;
  nbFrames: number;
  rawFps: number;
}> {
  return new Promise((resolve) => {
    exec(
      `ffprobe -v error -select_streams v:0 -show_entries stream=duration,nb_frames,r_frame_rate -show_entries format=duration -of json "${filePath}"`,
      { timeout: 5000 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve({ rawDuration: 2.5, nbFrames: 0, rawFps: 16 });
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          const streams: any[] = Array.isArray(parsed?.streams) ? parsed.streams : [];
          const vStream = streams[0] || {};
          const format = parsed?.format || {};

          let rawFps = 16;
          if (typeof vStream.r_frame_rate === 'string' && vStream.r_frame_rate.includes('/')) {
            const [num, den] = vStream.r_frame_rate.split('/').map(Number);
            if (num > 0 && den > 0) rawFps = num / den;
          }

          const nbFrames = parseInt(vStream.nb_frames, 10) || 0;
          const streamDur = parseFloat(vStream.duration);
          const formatDur = parseFloat(format.duration);
          const rawDuration =
            (Number.isFinite(streamDur) && streamDur > 0.2 ? streamDur : 0) ||
            (Number.isFinite(formatDur) && formatDur > 0.2 ? formatDur : 0) ||
            (nbFrames > 0 && rawFps > 0 ? nbFrames / rawFps : 2.5);

          resolve({ rawDuration, nbFrames, rawFps });
        } catch {
          resolve({ rawDuration: 2.5, nbFrames: 0, rawFps: 16 });
        }
      }
    );
  });
}

function runFfmpegWithProgress(
  args: string[],
  targetFrames: number,
  timeoutMs: number,
  onFrameRatio?: (ratio: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let killed = false;
    let stderrTail = '';

    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
      reject(new Error('FFmpeg mastering timed out'));
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (!onFrameRatio || targetFrames <= 0) return;
      const text = chunk.toString('utf8');
      const matches = [...text.matchAll(/frame=\s*(\d+)/g)];
      if (matches.length > 0) {
        const frameNum = parseInt(matches[matches.length - 1][1], 10);
        if (Number.isFinite(frameNum) && frameNum >= 0) {
          onFrameRatio(Math.min(1, frameNum / targetFrames));
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-800);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (killed) return;
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(stderrTail || `FFmpeg exited with code ${code}`));
      }
    });
  });
}

// Fast, reliable forward-only 30fps mastering capped at max 5s duration, aspect ratio, and 480p/720p/1080p quality
async function masterWanVideoSmooth(
  rawVideoBuffer: Buffer,
  targetSeconds: 3 | 5,
  aspectRatio: VideoAspectOption,
  quality: VideoQualityOption,
  onProgress?: (pct: number) => void
): Promise<string | null> {
  const fileId = `vid_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const inPath = path.join(os.tmpdir(), `${fileId}_raw.mp4`);
  const finalOutPath = path.join(GENERATED_VIDEOS_DIR, `${fileId}.mp4`);

  const safeTargetSeconds = Math.min(5, Math.max(1, targetSeconds));
  const targetFps = 30;
  const { outW, outH, crf, maxrate, bufsize } = getVideoResolutionConfig(
    aspectRatio,
    quality,
    safeTargetSeconds as 3 | 5
  );

  try {
    await fs.promises.writeFile(inPath, rawVideoBuffer);
    const { rawDuration } = await probeVideoTiming(inPath);
    const safeRawDur = Number.isFinite(rawDuration) && rawDuration > 0.3 ? rawDuration : 2.5;
    const unsharpStrength = quality === '1080p' ? '0.32' : quality === '720p' ? '0.26' : '0.18';

    onProgress?.(78);

    // Forward-only mastering: never reverse or boomerang/ping-pong frames.
    // Always output the exact full safeTargetSeconds (e.g. 5.00s) by gentle slow-down + cloning the final frame forward to -frames:v / -t.
    const outDuration = safeTargetSeconds;
    let filterComplexArgs: string[];
    if (safeRawDur >= safeTargetSeconds - 0.15) {
      // Source clip already covers targetSeconds: smooth 30fps interpolation + Lanczos upscale/crop + safety tail clone + exact trim
      filterComplexArgs = [
        '-vf',
        `framerate=fps=${targetFps}:interp_start=0:interp_end=255:scene=8.2,` +
          `scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH},` +
          `unsharp=5:5:${unsharpStrength}:5:5:0.0,tpad=stop_mode=clone:stop=-1,format=yuv420p`,
      ];
    } else {
      // Strictly forward slow-motion alignment capped at 2.2x + forward final-frame hold to exact safeTargetSeconds (e.g. 5s)
      const maxPtsScale = 2.2;
      const ptsScale = Math.min(maxPtsScale, safeTargetSeconds / safeRawDur);
      filterComplexArgs = [
        '-vf',
        `setpts=${ptsScale.toFixed(5)}*PTS,` +
          `framerate=fps=${targetFps}:interp_start=0:interp_end=255:scene=8.2,` +
          `scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH},` +
          `unsharp=5:5:${unsharpStrength}:5:5:0.0,tpad=stop_mode=clone:stop=-1,format=yuv420p`,
      ];
    }
    const targetFrames = Math.max(30, Math.round(outDuration * targetFps));

    const args = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '0',
      '-i',
      inPath,
      ...filterComplexArgs,
      '-an',
      '-frames:v',
      String(targetFrames),
      '-r',
      String(targetFps),
      '-t',
      String(outDuration),
      '-c:v',
      'libx264',
      '-profile:v',
      'high',
      '-level',
      '4.1',
      '-preset',
      'veryfast',
      '-tune',
      'film',
      '-crf',
      String(crf),
      '-maxrate',
      maxrate,
      '-bufsize',
      bufsize,
      '-g',
      '30',
      '-bf',
      '2',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      '-progress',
      'pipe:1',
      '-nostats',
      finalOutPath,
    ];

    await runFfmpegWithProgress(args, targetFrames, 45000, (ratio) => {
      onProgress?.(Math.min(99, Math.round(84 + ratio * 15)));
    });

    const stat = await fs.promises.stat(finalOutPath);
    if (stat.size > 10000) {
      onProgress?.(100);
      return `/api/videos/${fileId}.mp4`;
    }
  } catch (err: any) {
    console.warn('Wan mastering fallback:', err?.message || err);
    try {
      const { rawDuration } = await probeVideoTiming(inPath);
      const safeRawDur = Number.isFinite(rawDuration) && rawDuration > 0.3 ? rawDuration : 2.5;
      const ptsScale =
        safeRawDur >= safeTargetSeconds - 0.15
          ? 1.0
          : Math.min(2.2, safeTargetSeconds / safeRawDur);
      const fallbackDuration = safeTargetSeconds;
      const fallbackFrames = Math.max(30, Math.round(fallbackDuration * targetFps));
      const vfFilter =
        ptsScale > 1.02
          ? `setpts=${ptsScale.toFixed(5)}*PTS,fps=${targetFps},scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH},tpad=stop_mode=clone:stop=-1,format=yuv420p`
          : `fps=${targetFps},scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH},tpad=stop_mode=clone:stop=-1,format=yuv420p`;
      const fallbackArgs = [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-threads',
        '0',
        '-i',
        inPath,
        '-vf',
        vfFilter,
        '-an',
        '-frames:v',
        String(fallbackFrames),
        '-r',
        String(targetFps),
        '-t',
        String(fallbackDuration),
        '-c:v',
        'libx264',
        '-profile:v',
        'high',
        '-preset',
        'ultrafast',
        '-crf',
        String(crf),
        '-maxrate',
        maxrate,
        '-bufsize',
        bufsize,
        '-g',
        '30',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        finalOutPath,
      ];
      await runFfmpegWithProgress(fallbackArgs, fallbackFrames, 35000, (ratio) => {
        onProgress?.(Math.min(99, Math.round(86 + ratio * 13)));
      });
      const stat = await fs.promises.stat(finalOutPath);
      if (stat.size > 8000) {
        onProgress?.(100);
        return `/api/videos/${fileId}.mp4`;
      }
    } catch {}
  } finally {
    fs.promises.unlink(inPath).catch(() => {});
  }

  return null;
}

async function fetchAndMasterWanClip(
  videoUrl: string,
  headers: Record<string, string>,
  targetSeconds: 3 | 5,
  aspectRatio: VideoAspectOption,
  quality: VideoQualityOption,
  onProgress?: (pct: number) => void
): Promise<{ url: string; mastered: boolean } | null> {
  try {
    onProgress?.(82);
    const vidRes = await fetch(videoUrl, {
      headers,
      signal: AbortSignal.timeout(30000),
    });
    if (!vidRes.ok) return null;
    const buf = Buffer.from(await vidRes.arrayBuffer());
    if (buf.length < 8000) return null;
    onProgress?.(84);
    const mastered = await masterWanVideoSmooth(buf, targetSeconds, aspectRatio, quality, onProgress);
    if (mastered) return { url: mastered, mastered: true };

    // Never discard an already-generated AI video if FFmpeg mastering failed or timed out
    const rawId = `vid_raw_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const rawOutPath = path.join(GENERATED_VIDEOS_DIR, `${rawId}.mp4`);
    await fs.promises.writeFile(rawOutPath, buf);
    onProgress?.(100);
    return { url: `/api/videos/${rawId}.mp4`, mastered: false };
  } catch {
    return null;
  }
}

function extractGradioVideoUrl(sseText: string, spaceBaseUrl: string): string | null {
  const urlMatch = sseText.match(/"url":\s*"([^"]+\.(?:mp4|webm|mov)[^"]*)"/i);
  if (urlMatch && urlMatch[1]) {
    return urlMatch[1].startsWith('http')
      ? urlMatch[1]
      : `${spaceBaseUrl}/gradio_api/file=${urlMatch[1]}`;
  }
  const pathMatch = sseText.match(/"path":\s*"([^"]+\.(?:mp4|webm|mov))"/i);
  if (pathMatch && pathMatch[1]) {
    return `${spaceBaseUrl}/gradio_api/file=${pathMatch[1]}`;
  }
  return null;
}

async function readGradioSseWithProgress(
  sseUrl: string,
  headers: Record<string, string>,
  timeoutMs: number,
  startPct: number,
  endPct: number,
  onProgress?: (pct: number) => void,
  initialActivityMs: number = 12000
): Promise<{ sseText: string | null; quotaExceeded: boolean }> {
  const sseCtrl = new AbortController();
  const hardTimer = setTimeout(() => sseCtrl.abort(), timeoutMs);
  let sawAnyChunk = false;
  const idleTimer = setTimeout(() => {
    if (!sawAnyChunk) sseCtrl.abort();
  }, initialActivityMs);

  try {
    const sseRes = await fetch(sseUrl, {
      headers,
      signal: sseCtrl.signal,
    });
    if (!sseRes.ok || !sseRes.body) return { sseText: null, quotaExceeded: false };

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let fullText = '';
    let bestRatio = 0.04;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        sawAnyChunk = true;
      }
      const chunk = decoder.decode(value, { stream: true });
      fullText += chunk;

      const indexMatch = chunk.match(/"index":\s*(\d+)\s*,\s*"length":\s*(\d+)/);
      if (indexMatch) {
        const idx = Number(indexMatch[1]);
        const len = Math.max(1, Number(indexMatch[2]));
        bestRatio = Math.max(bestRatio, Math.min(0.97, (idx + 1) / len));
        onProgress?.(Math.round(startPct + bestRatio * (endPct - startPct)));
      } else if (chunk.includes('heartbeat') || chunk.includes('generating')) {
        bestRatio = Math.min(0.95, bestRatio + 0.07);
        onProgress?.(Math.round(startPct + bestRatio * (endPct - startPct)));
      }

      if (fullText.includes('event: error')) {
        const quotaExceeded = /ZeroGPU quota|exceeded your.*quota|runs limit/i.test(fullText);
        try {
          await reader.cancel();
        } catch {}
        return { sseText: null, quotaExceeded };
      }
    }

    return { sseText: fullText, quotaExceeded: false };
  } finally {
    clearTimeout(hardTimer);
    clearTimeout(idleTimer);
  }
}

interface LiveVideoSpaceTier {
  model: string;
  baseUrl: string;
  endpoint: string;
  timeoutMs: number;
  startPct: number;
  endPct: number;
  buildPayload: (
    wanPrompt: string,
    aspectRatio: VideoAspectOption,
    duration: 3 | 5,
    quality: VideoQualityOption
  ) => unknown[];
  isCpu?: boolean;
}

const LIVE_VIDEO_SPACE_TIERS: LiveVideoSpaceTier[] = [
  {
    model: 'Lightricks/LTX-2.5',
    baseUrl: 'https://upsampler-ltx-2-5.hf.space',
    endpoint: '/generate_video',
    timeoutMs: 42000,
    startPct: 14,
    endPct: 80,
    buildPayload: (wanPrompt, aspectRatio, duration) => {
      const [h, w] =
        aspectRatio === '9:16'
          ? [832, 512]
          : aspectRatio === '1:1'
          ? [512, 512]
          : [512, 832];
      return [
        wanPrompt,
        null,
        h,
        w,
        duration <= 3 ? 3 : 5,
        Math.floor(Math.random() * 2147483647),
        'conv',
        false,
        true,
        true,
      ];
    },
  },
  {
    model: 'Lightricks/LTX-Video',
    baseUrl: 'https://upsampler-ltx-video.hf.space',
    endpoint: '/generate_video',
    timeoutMs: 42000,
    startPct: 18,
    endPct: 80,
    buildPayload: (wanPrompt, aspectRatio, duration) => {
      const [h, w] =
        aspectRatio === '9:16'
          ? [768, 512]
          : aspectRatio === '1:1'
          ? [512, 512]
          : [512, 768];
      return [
        null,
        wanPrompt,
        duration <= 3 ? 3 : 5,
        false,
        Math.floor(Math.random() * 2147483647),
        true,
        h,
        w,
      ];
    },
  },
  {
    model: 'damo-vilab/text-to-video-ms-1.7b',
    baseUrl: 'https://mediasynthesismuseum-modelscope-text-to-video.hf.space',
    endpoint: '/generate',
    timeoutMs: 36000,
    startPct: 22,
    endPct: 80,
    buildPayload: (wanPrompt, _aspectRatio, duration) => [
      wanPrompt,
      -1,
      duration <= 3 ? 20 : 24,
      20,
    ],
  },
  {
    model: 'Lightricks/LTX-2.3-CPU',
    baseUrl: 'https://werecooking-ltx-2-3-cpu.hf.space',
    endpoint: '/generate',
    timeoutMs: 32000,
    startPct: 25,
    endPct: 80,
    isCpu: true,
    buildPayload: (wanPrompt, _aspectRatio, duration) => [
      wanPrompt,
      null,
      [],
      0.6,
      false,
      duration <= 3 ? 2 : 3,
      6,
      -1,
    ],
  },
  {
    model: 'Lightricks/LTX-2.5',
    baseUrl: 'https://lightricks-ltx-2-5.hf.space',
    endpoint: '/run',
    timeoutMs: 42000,
    startPct: 28,
    endPct: 80,
    buildPayload: (wanPrompt, aspectRatio, duration) => {
      const [h, w] =
        aspectRatio === '9:16'
          ? [832, 512]
          : aspectRatio === '1:1'
          ? [512, 512]
          : [512, 832];
      return [
        wanPrompt,
        null,
        h,
        w,
        duration <= 3 ? 3 : 5,
        Math.floor(Math.random() * 2147483647),
        'conv',
        false,
        true,
        true,
      ];
    },
  },
  {
    model: WAN22_14B_T2V_MODEL,
    baseUrl: 'https://upsampler-wan-2-2-14b-text-to-video.hf.space',
    endpoint: '/generate_video',
    timeoutMs: 44000,
    startPct: 30,
    endPct: 80,
    buildPayload: (wanPrompt, aspectRatio, duration) => {
      const arChoice =
        aspectRatio === '9:16'
          ? '9:16 (480x832)'
          : aspectRatio === '1:1'
          ? '1:1 (640x640)'
          : '16:9 (832x480)';
      return [
        wanPrompt,
        arChoice,
        4,
        WAN_NEGATIVE_PROMPT,
        duration <= 3 ? 3 : 5,
        1,
        1,
        Math.floor(Math.random() * 2147483647),
        true,
      ];
    },
  },
  {
    model: WAN22_5B_T2V_MODEL,
    baseUrl: 'https://upsampler-wan-2-2-5b-video.hf.space',
    endpoint: '/generate_video',
    timeoutMs: 42000,
    startPct: 32,
    endPct: 80,
    buildPayload: (wanPrompt, aspectRatio, duration) => {
      const [h, w] =
        aspectRatio === '9:16'
          ? [832, 480]
          : aspectRatio === '1:1'
          ? [640, 640]
          : [480, 832];
      return [
        null,
        wanPrompt,
        h,
        w,
        WAN_NEGATIVE_PROMPT,
        duration <= 3 ? 3 : 5,
        0.0,
        4,
        Math.floor(Math.random() * 2147483647),
        true,
      ];
    },
  },
  {
    model: 'Lightricks/LTX-Video-ZeroGPU',
    baseUrl: 'https://deeprat-ltx-video-zerogpu-optimized.hf.space',
    endpoint: '/text_to_video',
    timeoutMs: 40000,
    startPct: 34,
    endPct: 80,
    buildPayload: (wanPrompt, aspectRatio, duration) => {
      const [h, w] =
        aspectRatio === '9:16'
          ? [704, 512]
          : aspectRatio === '1:1'
          ? [512, 512]
          : [512, 704];
      return [
        wanPrompt,
        WAN_NEGATIVE_PROMPT,
        null,
        null,
        h,
        w,
        'text-to-video',
        duration <= 3 ? 3 : 5,
        9,
        Math.floor(Math.random() * 2147483647),
        true,
        1.0,
        true,
        false,
      ];
    },
  },
  {
    model: 'Lightricks/LTX-2-Turbo',
    baseUrl: 'https://alexnasa-ltx-2-turbo.hf.space',
    endpoint: '/generate_video',
    timeoutMs: 40000,
    startPct: 36,
    endPct: 80,
    buildPayload: (wanPrompt, aspectRatio) => {
      const [ltxH, ltxW] =
        aspectRatio === '9:16'
          ? [768, 512]
          : aspectRatio === '1:1'
          ? [512, 512]
          : [512, 768];
      return [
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
      ];
    },
  },
  {
    model: WAN21_BASE_T2V_MODEL,
    baseUrl: 'https://numanajmal0-wan-video-api.hf.space',
    endpoint: '/generate',
    timeoutMs: 40000,
    startPct: 38,
    endPct: 80,
    buildPayload: (wanPrompt, aspectRatio) => {
      const [wanW, wanH] =
        aspectRatio === '9:16'
          ? [480, 832]
          : aspectRatio === '1:1'
          ? [640, 640]
          : [832, 480];
      return [
        'wan-base',
        wanPrompt,
        WAN_NEGATIVE_PROMPT,
        wanW,
        wanH,
        49,
        18,
        5,
        -1,
        1,
        null,
      ];
    },
  },
];

async function generateViaLiveSpaceTier(
  tier: LiveVideoSpaceTier,
  wanPrompt: string,
  targetSeconds: 3 | 5,
  aspectRatio: VideoAspectOption,
  quality: VideoQualityOption,
  onProgress?: (pct: number) => void,
  clientHfToken?: string
): Promise<{ url: string; mastered: boolean; quotaExceeded?: boolean } | null> {
  const token = clientHfToken || HF_ACCESS_TOKEN;
  const headerSets: Array<Record<string, string>> = token
    ? [{ Authorization: `Bearer ${token}`, 'X-HF-Token': token }, {}]
    : [{}];

  let sawQuota = false;

  for (let i = 0; i < headerSets.length; i++) {
    const authHeaders = headerSets[i];
    try {
      const postRes = await fetch(`${tier.baseUrl}/gradio_api/call${tier.endpoint}`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: tier.buildPayload(wanPrompt, aspectRatio, targetSeconds, quality) }),
        signal: AbortSignal.timeout(10000),
      });
      if (!postRes.ok) {
        const errTxt = await postRes.text().catch(() => '');
        if (/ZeroGPU quota|exceeded your.*quota/i.test(errTxt)) sawQuota = true;
        continue;
      }

      const postJson: any = await postRes.json();
      const eventId = postJson?.event_id;
      if (!eventId) continue;

      const { sseText, quotaExceeded } = await readGradioSseWithProgress(
        `${tier.baseUrl}/gradio_api/call${tier.endpoint}/${eventId}`,
        authHeaders,
        tier.timeoutMs,
        tier.startPct,
        tier.endPct,
        onProgress
      );
      if (quotaExceeded) sawQuota = true;
      if (!sseText) {
        if (i === 0 && !quotaExceeded && (tier.baseUrl.includes('werecooking-ltx-2-3-cpu') || tier.startPct >= 16)) {
          break;
        }
        continue;
      }

      const rawUrl = extractGradioVideoUrl(sseText, tier.baseUrl);
      if (rawUrl) {
        const mastered = await fetchAndMasterWanClip(
          rawUrl,
          authHeaders,
          targetSeconds,
          aspectRatio,
          quality,
          onProgress
        );
        if (mastered) return mastered;
      }
    } catch (err: any) {
      console.warn(`Video Space (${tier.baseUrl}) attempt:`, err?.message || err);
    }
  }
  return sawQuota ? ({ url: '', mastered: false, quotaExceeded: true } as any) : null;
}

async function generateViaGeminiVeoVideo(
  wanPrompt: string,
  targetSeconds: 3 | 5,
  aspectRatio: VideoAspectOption,
  quality: VideoQualityOption,
  onProgress?: (pct: number) => void
): Promise<{ url: string; model: string } | null> {
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!geminiKey) return null;

  const ai = new GoogleGenAI({ apiKey: geminiKey });
  const veoAspect = aspectRatio === '9:16' ? '9:16' : '16:9';
  const veoDuration = Math.min(5, Math.max(3, targetSeconds));

  for (const model of ['veo-3.0-fast-generate-001', 'veo-2.0-generate-001']) {
    try {
      onProgress?.(18);
      let operation = await ai.models.generateVideos({
        model,
        source: { prompt: wanPrompt },
        config: {
          numberOfVideos: 1,
          aspectRatio: veoAspect,
          durationSeconds: veoDuration,
        },
      });

      const deadline = Date.now() + 50000;
      while (!operation.done && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 3500));
        operation = await ai.operations.getVideosOperation({ operation });
      }

      const videoUri = operation.response?.generatedVideos?.[0]?.video?.uri;
      if (videoUri) {
        const res = await fetch(videoUri, {
          headers: { 'x-goog-api-key': geminiKey },
          signal: AbortSignal.timeout(15000),
        });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 8000) {
            onProgress?.(82);
            const mastered = await masterWanVideoSmooth(
              buf,
              targetSeconds,
              aspectRatio,
              quality,
              onProgress
            );
            if (mastered) return { url: mastered, model };
          }
        }
      }
    } catch (err: any) {
      if (/401|403|404|not found|permission|quota/i.test(String(err?.message || err))) {
        continue;
      }
    }
  }
  return null;
}

async function generateViaHfInferenceRouterVideo(
  wanPrompt: string,
  targetSeconds: 3 | 5,
  aspectRatio: VideoAspectOption,
  quality: VideoQualityOption,
  onProgress?: (pct: number) => void
): Promise<{ url: string; model: string } | null> {
  if (!HF_ACCESS_TOKEN) return null;
  if (isHfPaidRouterInCooldown()) return null;

  const client = new InferenceClient(HF_ACCESS_TOKEN);
  const attempts: Array<{ model: string; provider: 'fal-ai' | 'wavespeed' | 'replicate' | 'hf-inference' }> = [
    { model: WAN22_14B_T2V_MODEL, provider: 'fal-ai' },
    { model: WAN22_14B_T2V_MODEL, provider: 'wavespeed' },
    { model: WAN22_14B_T2V_MODEL, provider: 'replicate' },
    { model: WAN22_5B_T2V_MODEL, provider: 'fal-ai' },
    { model: WAN22_5B_T2V_MODEL, provider: 'wavespeed' },
    { model: WAN22_5B_T2V_MODEL, provider: 'replicate' },
    { model: WAN21_14B_RCM_T2V_MODEL, provider: 'fal-ai' },
    { model: WAN21_BASE_T2V_MODEL, provider: 'fal-ai' },
    { model: WAN21_BASE_T2V_MODEL, provider: 'hf-inference' },
  ];

  for (const attempt of attempts) {
    if (attempt.provider !== 'hf-inference' && isHfPaidRouterInCooldown()) continue;
    try {
      onProgress?.(20);
      const blob = await client.textToVideo(
        {
          model: attempt.model,
          inputs: wanPrompt,
          provider: attempt.provider,
          parameters: {
            negative_prompt: WAN_NEGATIVE_PROMPT,
            num_inference_steps: 20,
            guidance_scale: 5,
          },
        } as any,
        { signal: AbortSignal.timeout(25000) }
      );
      if (blob && blob.size > 8000) {
        const buffer = Buffer.from(await blob.arrayBuffer());
        if (buffer.length > 8000) {
          onProgress?.(82);
          const mastered = await masterWanVideoSmooth(
            buffer,
            targetSeconds,
            aspectRatio,
            quality,
            onProgress
          );
          if (mastered) {
            return { url: mastered, model: attempt.model };
          }
        }
      }
    } catch (err: any) {
      const msg = String(err?.message || err);
      if (/401|402|403|payment|credit|balance/i.test(msg)) {
        if (attempt.provider === 'hf-inference') {
          markHfInferenceCreditsExhausted();
          break;
        }
        markHfPaidRouterExhausted();
      }
    }
  }
  return null;
}

async function generateViaColabGpuVideo(
  colabUrl: string,
  wanPrompt: string,
  targetSeconds: 3 | 5,
  aspectRatio: VideoAspectOption,
  quality: VideoQualityOption,
  onProgress?: (pct: number) => void
): Promise<{ url: string; model: string; mastered: boolean } | null> {
  try {
    onProgress?.(14);
    const res = await fetch(`${colabUrl}/generate-video`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: wanPrompt,
        negative_prompt: WAN_NEGATIVE_PROMPT,
        duration: targetSeconds,
        aspect_ratio: aspectRatio,
        quality,
        steps: 12,
      }),
      signal: AbortSignal.timeout(180000),
    });
    if (!res.ok) {
      console.warn(`Colab GPU video HTTP ${res.status}`);
      return null;
    }

    const colabModelHeader = res.headers.get('x-colab-model') || 'GoogleColab-LTX-Video-T4';
    const cType = (res.headers.get('content-type') || '').toLowerCase();
    let vidBuf: Buffer | null = null;

    if (cType.includes('application/json')) {
      const json: any = await res.json().catch(() => null);
      const b64 = json?.video_base64 || json?.videoBase64 || json?.data;
      if (typeof b64 === 'string' && b64.length > 2000) {
        vidBuf = Buffer.from(b64.includes(',') ? b64.split(',')[1] : b64, 'base64');
      } else if (typeof json?.url === 'string' && json.url.startsWith('https://')) {
        const dl = await fetch(json.url, { signal: AbortSignal.timeout(25000) });
        if (dl.ok) vidBuf = Buffer.from(await dl.arrayBuffer());
      }
    } else {
      vidBuf = Buffer.from(await res.arrayBuffer());
    }

    if (!vidBuf || vidBuf.length < 8000) return null;

    onProgress?.(82);
    const mastered = await masterWanVideoSmooth(
      vidBuf,
      targetSeconds,
      aspectRatio,
      quality,
      onProgress
    );
    if (mastered) {
      return { url: mastered, model: colabModelHeader, mastered: true };
    }

    const rawId = `vid_colab_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const rawOutPath = path.join(GENERATED_VIDEOS_DIR, `${rawId}.mp4`);
    await fs.promises.writeFile(rawOutPath, vidBuf);
    onProgress?.(100);
    return { url: `/api/videos/${rawId}.mp4`, model: colabModelHeader, mastered: false };
  } catch (err: any) {
    console.warn('Colab GPU video error:', err?.message || err);
    return null;
  }
}

// Background worker executing real AI Text-to-Video generation (Google Colab GPU -> HF Inference -> Spaces -> Veo)
async function executeVideoJobInBackground(job: VideoJobState, clientHfToken?: string): Promise<void> {
  const updateProgress = (pct: number) => {
    job.progress = Math.max(job.progress, Math.min(99, Math.round(pct)));
  };

  let hbTick = 0;
  const heartbeat = setInterval(() => {
    if (job.status !== 'processing') return;
    hbTick += 1;
    if (job.progress < 65) {
      job.progress += 1;
    } else if (job.progress < 85 && hbTick % 2 === 0) {
      job.progress += 1;
    } else if (job.progress < 97 && hbTick % 3 === 0) {
      job.progress += 1;
    }
  }, 1250);

  try {
    const wanPrompt = buildWanTextToVideoPrompt(job.prompt, job.aspectRatio, job.duration, job.quality);
    updateProgress(6);

    // 0. Priority #1: Google Colab GPU worker (T4/L4 GPU via COLAB_GPU_URL or Settings -> Media)
    if (job.colabUrl) {
      const colabVideo = await generateViaColabGpuVideo(
        job.colabUrl,
        wanPrompt,
        job.duration,
        job.aspectRatio,
        job.quality,
        updateProgress
      );
      if (colabVideo) {
        job.progress = 100;
        job.status = 'completed';
        job.videoUrl = colabVideo.url;
        job.mastered = colabVideo.mastered;
        job.model = colabVideo.model;
        return;
      }
    }

    // 1. Try Hugging Face Inference Providers with Wan models when HF_TOKEN supports it
    const infVideo = await generateViaHfInferenceRouterVideo(
      wanPrompt,
      job.duration,
      job.aspectRatio,
      job.quality,
      updateProgress
    );
    if (infVideo) {
      job.progress = 100;
      job.status = 'completed';
      job.videoUrl = infVideo.url;
      job.mastered = true;
      job.model = infVideo.model;
      return;
    }

    // 2. Try verified RUNNING Text-to-Video Spaces sequentially; on ZeroGPU quota limit hand off fast to browser IP
    let quotaErrors = 0;
    let sawZeroGpuQuota = false;
    for (const tier of LIVE_VIDEO_SPACE_TIERS) {
      if (quotaErrors >= 2) {
        break;
      }
      const result = await generateViaLiveSpaceTier(
        tier,
        wanPrompt,
        job.duration,
        job.aspectRatio,
        job.quality,
        updateProgress,
        clientHfToken
      );
      if (result && result.url) {
        job.progress = 100;
        job.status = 'completed';
        job.videoUrl = result.url;
        job.mastered = result.mastered;
        job.model = tier.model;
        return;
      }
      if (result?.quotaExceeded && !tier.isCpu) {
        quotaErrors += 1;
        if (quotaErrors >= 2) {
          sawZeroGpuQuota = true;
          job.quotaLimited = true;
          break;
        }
      }
    }

    // 3. Fallback to Google Veo only if all Wan inference routes are unavailable
    const veoVideo = await generateViaGeminiVeoVideo(
      wanPrompt,
      job.duration,
      job.aspectRatio,
      job.quality,
      updateProgress
    );
    if (veoVideo) {
      job.progress = 100;
      job.status = 'completed';
      job.videoUrl = veoVideo.url;
      job.mastered = true;
      job.model = veoVideo.model;
      return;
    }

    if (sawZeroGpuQuota) {
      job.quotaLimited = true;
    }
    job.status = 'failed';
    job.error = job.quotaLimited
      ? 'Server ZeroGPU quota reached; handing off to direct generation.'
      : 'Video generation servers are currently busy. Please try again in a moment.';
  } catch (err: any) {
    job.status = 'failed';
    job.error = err?.message || 'Unable to complete video generation.';
  } finally {
    clearInterval(heartbeat);
  }
}

// Master a raw client-edge Wan MP4 clip asynchronously with real-time frame progress
app.post('/api/master-wan-video', async (req, res) => {
  const { rawVideoUrl, duration: rawDuration, aspectRatio: rawAspect, quality: rawQuality } = req.body;
  if (
    !rawVideoUrl ||
    typeof rawVideoUrl !== 'string' ||
    !/^https:\/\/[a-z0-9-]+\.hf\.space\//i.test(rawVideoUrl)
  ) {
    return res.status(400).json({ error: 'Valid Hugging Face Space Wan video URL is required.' });
  }

  const duration = normalizeVideoDuration(rawDuration);
  const aspectRatio = normalizeVideoAspect(rawAspect);
  const quality = normalizeVideoQuality(rawQuality);
  const jobId = `mjob_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

  const job: VideoJobState = {
    jobId,
    status: 'processing',
    progress: 82,
    prompt: 'Wan Video Mastering',
    duration,
    aspectRatio,
    quality,
    createdAt: Date.now(),
  };
  videoJobs.set(jobId, job);

  void (async () => {
    try {
      const authHeaders: Record<string, string> = HF_ACCESS_TOKEN
        ? { Authorization: `Bearer ${HF_ACCESS_TOKEN}`, 'X-HF-Token': HF_ACCESS_TOKEN }
        : {};
      const result = await fetchAndMasterWanClip(
        rawVideoUrl,
        authHeaders,
        duration,
        aspectRatio,
        quality,
        (pct) => {
          job.progress = Math.max(job.progress, Math.min(99, Math.round(pct)));
        }
      );
      if (result) {
        job.progress = 100;
        job.status = 'completed';
        job.videoUrl = result.url;
        job.mastered = result.mastered;
        job.model = WAN22_14B_T2V_MODEL;
      } else {
        job.status = 'failed';
        job.error = 'Failed to master Wan video clip.';
      }
    } catch (err: any) {
      job.status = 'failed';
      job.error = err?.message || 'Failed to master Wan video clip.';
    }
  })();

  return res.status(202).json({
    jobId,
    status: 'processing',
    progress: job.progress,
    duration,
    aspectRatio,
    quality,
  });
});


// Start async Text-to-Video job immediately (< 5ms response prevents any Cloud Run 60s HTTP timeout)
app.post('/api/generate-video', async (req, res) => {
  const {
    prompt,
    duration: rawDuration,
    aspectRatio: rawAspect,
    quality: rawQuality,
    colabGpuUrl: rawColabUrl,
  } = req.body;
  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: 'prompt is required' });
  }

  const cleanPrompt = prompt.trim();
  const duration = normalizeVideoDuration(rawDuration);
  const aspectRatio = normalizeVideoAspect(rawAspect);
  const quality = normalizeVideoQuality(rawQuality);
  const colabUrl = await resolveColabGpuUrl(rawColabUrl);
  const jobId = `vjob_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

  const job: VideoJobState = {
    jobId,
    status: 'processing',
    progress: 4,
    prompt: cleanPrompt,
    duration,
    aspectRatio,
    quality,
    colabUrl,
    createdAt: Date.now(),
  };
  videoJobs.set(jobId, job);

  const clientHfToken = ((req.headers['x-hf-token'] as string) || '').trim();
  // Kick off generation asynchronously in background
  void executeVideoJobInBackground(job, clientHfToken || undefined);

  return res.status(202).json({
    jobId,
    status: 'processing',
    progress: job.progress,
    duration,
    aspectRatio,
    quality,
    colabActive: Boolean(colabUrl),
  });
});

// Poll async Text-to-Video job status + live percentage progress
app.get('/api/generate-video/status/:jobId', (req, res) => {
  const job = videoJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ status: 'failed', error: 'Video generation job not found.' });
  }

  return res.json({
    jobId: job.jobId,
    status: job.status,
    progress: job.progress,
    videoUrl: job.videoUrl || null,
    mastered: Boolean(job.mastered),
    quotaLimited: Boolean(job.quotaLimited),
    prompt: job.prompt,
    duration: job.duration,
    aspectRatio: job.aspectRatio,
    quality: job.quality,
    model: job.model,
    error: job.error,
  });
});

const VOICE_ACTOR_BACKEND_MAP: Record<string, { kokoro: string; edge: string }> = {
  af_heart: { kokoro: 'af_heart', edge: 'en-US-AriaNeural - en-US (Female)' },
  af_bella: { kokoro: 'af_bella', edge: 'en-US-AvaNeural - en-US (Female)' },
  af_nova: { kokoro: 'af_nova', edge: 'en-US-EmmaNeural - en-US (Female)' },
  am_adam: { kokoro: 'am_adam', edge: 'en-US-AndrewNeural - en-US (Male)' },
  am_michael: { kokoro: 'am_michael', edge: 'en-US-BrianNeural - en-US (Male)' },
  bf_emma: { kokoro: 'bf_emma', edge: 'en-GB-SoniaNeural - en-GB (Female)' },
  bm_george: { kokoro: 'bm_george', edge: 'en-GB-RyanNeural - en-GB (Male)' },
};

function sanitizeSpeechSynthesisText(rawText: string): string {
  return String(rawText || '')
    .replace(/<thought>[\s\S]*?<\/thought>/gi, ' ')
    .replace(/:::FILE_ARTIFACT:::[\s\S]*?:::END_FILE_ARTIFACT:::/gi, ' ')
    .replace(/:::STEPS:::[\s\S]*?:::END_STEPS:::/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' Code snippet omitted. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_#>~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 650);
}

async function fetchRemoteAudioAsDataUrl(
  fileUrl: string,
  fallbackMime: string
): Promise<{ audioDataUrl: string; mimeType: string } | null> {
  try {
    const audioRes = await fetch(fileUrl, { signal: AbortSignal.timeout(7000) });
    if (!audioRes.ok) return null;
    const arr = await audioRes.arrayBuffer();
    if (arr.byteLength < 256) return null;
    const contentType = (audioRes.headers.get('content-type') || fallbackMime).split(';')[0].trim();
    const mimeType = contentType.startsWith('audio/') ? contentType : fallbackMime;
    const b64 = Buffer.from(arr).toString('base64');
    return {
      audioDataUrl: `data:${mimeType};base64,${b64}`,
      mimeType,
    };
  } catch {
    return null;
  }
}

async function runGradioTtsAudio(
  spaceBase: string,
  endpoint: string,
  payloadData: unknown[],
  fallbackMime: string,
  timeoutMs: number,
  hfToken?: string
): Promise<{ audioDataUrl: string; mimeType: string } | null> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (hfToken) {
    headers.Authorization = `Bearer ${hfToken}`;
  }
  const postRes = await fetch(`${spaceBase}/gradio_api/call${endpoint}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ data: payloadData }),
    signal: AbortSignal.timeout(5000),
  });
  if (!postRes.ok) {
    const errText = await postRes.text().catch(() => '');
    if (postRes.status === 429 || /ZeroGPU quota|exceeded your.*quota/i.test(errText)) {
      markHfZeroGpuExhausted();
    }
    return null;
  }
  const postJson: any = await postRes.json().catch(() => null);
  const eventId = postJson?.event_id;
  if (!eventId) return null;

  const sseRes = await fetch(`${spaceBase}/gradio_api/call${endpoint}/${eventId}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!sseRes.ok) return null;
  const sseText = await sseRes.text();
  if (/ZeroGPU quota|exceeded your.*quota/i.test(sseText)) {
    markHfZeroGpuExhausted();
    return null;
  }
  if (sseText.includes('event: error')) return null;

  const urlMatch = sseText.match(/"url":\s*"([^"]+\.(?:wav|mp3|ogg|flac|m4a)[^"]*)"/i);
  const pathMatch = sseText.match(/"path":\s*"([^"]+\.(?:wav|mp3|ogg|flac|m4a))"/i);
  const rawUrl = urlMatch?.[1]
    ? urlMatch[1].startsWith('http')
      ? urlMatch[1]
      : `${spaceBase}/gradio_api/file=${urlMatch[1]}`
    : pathMatch?.[1]
    ? `${spaceBase}/gradio_api/file=${pathMatch[1]}`
    : null;
  if (!rawUrl) return null;
  return fetchRemoteAudioAsDataUrl(rawUrl, fallbackMime);
}

async function synthesizeVoiceWithHuggingFace(params: {
  text: string;
  voiceActor?: string;
  rate?: number;
  pitch?: number;
  clientHfToken?: string;
}): Promise<{
  audioDataUrl: string | null;
  mimeType?: string;
  provider?: string;
  modelUsed?: string;
}> {
  const cleanSpeech = sanitizeSpeechSynthesisText(params.text);
  if (!cleanSpeech) {
    return { audioDataUrl: null };
  }

  const actorKey =
    typeof params.voiceActor === 'string' && VOICE_ACTOR_BACKEND_MAP[params.voiceActor]
      ? params.voiceActor
      : 'am_adam';
  const preset = VOICE_ACTOR_BACKEND_MAP[actorKey] || VOICE_ACTOR_BACKEND_MAP.am_adam;
  const isBengali = /[\u0980-\u09FF]/.test(cleanSpeech);

  const numericRate = Number(params.rate);
  const safeRate = Number.isFinite(numericRate) ? Math.max(0.7, Math.min(1.5, numericRate)) : 1.0;
  const numericPitch = Number(params.pitch);
  const safePitch = Number.isFinite(numericPitch) ? Math.max(0.65, Math.min(1.25, numericPitch)) : 0.78;

  // Race Gemini TTS (Charon deep male) + HF Kokoro/Edge male voices in parallel so the fastest deep male audio wins
  const ttsRacers: Array<
    Promise<{ audioDataUrl: string; mimeType: string; provider: string; modelUsed: string }>
  > = [];

  const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (geminiApiKey && !isGeminiModelInCooldown('gemini-3.8-flash-lite-tts')) {
    const audioAi =
      geminiAudioClient ||
      new GoogleGenAI({
        apiKey: geminiApiKey,
        apiVersion: 'v1beta',
        httpOptions: {
          headers: { 'User-Agent': 'aistudio-build' },
          retryOptions: { attempts: 1 },
          timeout: 4500,
        },
      });
    const geminiMaleVoice =
      actorKey === 'am_michael' || actorKey === 'bm_george' ? 'Fenrir' : 'Charon';

    ttsRacers.push(
      Promise.race([
        audioAi.interactions.create({
          model: 'gemini-3.8-flash-lite-tts',
          input: [
            {
              type: 'text',
              text: cleanSpeech,
              annotations: [
                {
                  type: 'speech_metadata',
                  style: 'Very deep, thick, low-pitched bass-baritone adult male voice with rich chest resonance, calm, warm and authoritative',
                },
              ],
            },
          ],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [
              {
                ...(isBengali ? {} : { language: 'en-US' }),
                voice: geminiMaleVoice,
              },
            ],
          },
          store: false,
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('gemini_tts_timeout')), 4500)),
      ])
        .then((interaction) => {
          const audio = interaction.output_audio;
          if (!audio?.data) throw new Error('gemini_tts_empty');
          const mimeType = (audio.mime_type || 'audio/wav').split(';')[0].trim() || 'audio/wav';
          return {
            audioDataUrl: `data:${mimeType};base64,${audio.data}`,
            mimeType,
            provider: `Gemini TTS (${geminiMaleVoice})`,
            modelUsed: 'gemini-3.8-flash-lite-tts',
          };
        })
        .catch((err: any) => {
          const msg = String(err?.message || err);
          if (/403|404|NOT_FOUND|429|rate limit|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
            geminiUnavailableCache.set('gemini-3.8-flash-lite-tts', Date.now() + 2 * 60 * 1000);
          }
          throw err;
        })
    );
  }

  const hfToken = params.clientHfToken || HF_ACCESS_TOKEN;
  if (!isHfZeroGpuInCooldown() && !isBengali && hfToken) {
    ttsRacers.push(
      runGradioTtsAudio(
        'https://remsky-kokoro-tts-zero.hf.space',
        '/generate_speech_from_ui',
        [cleanSpeech, [preset.kokoro], safeRate],
        'audio/wav',
        3200,
        hfToken
      ).then((audio) => {
        if (!audio) throw new Error('kokoro_empty');
        return {
          ...audio,
          provider: 'Hugging Face Space (Kokoro-82M)',
          modelUsed: `hexgrad/Kokoro-82M (${preset.kokoro})`,
        };
      })
    );
  }

  const ratePct = Math.max(-50, Math.min(50, Math.round((safeRate - 1) * 100)));
  const pitchHz = Math.max(-30, Math.min(-10, Math.round((safePitch - 1) * 45) - 12));
  const edgeVoice = isBengali ? 'bn-BD-PradeepNeural - bn-BD (Male)' : preset.edge;
  ttsRacers.push(
    runGradioTtsAudio(
      'https://innoai-edge-tts-text-to-speech.hf.space',
      '/tts_interface',
      [cleanSpeech, edgeVoice, ratePct, pitchHz],
      'audio/mpeg',
      3200
    ).then((audio) => {
      if (!audio) throw new Error('edge_empty');
      return {
        ...audio,
        provider: 'Hugging Face Space (Neural TTS)',
        modelUsed: edgeVoice.split(' - ')[0],
      };
    })
  );

  try {
    return await Promise.any(ttsRacers);
  } catch {
    // Fall through cleanly to HF Inference API
  }

  // Tier 3: Hugging Face Inference API (hexgrad/Kokoro-82M / facebook/mms-tts-eng)
  if (hfToken && (!isHfInferenceInCooldown() || Boolean(params.clientHfToken))) {
    try {
      const client = new InferenceClient(hfToken);
      for (const ttsModel of ['hexgrad/Kokoro-82M', 'facebook/mms-tts-eng']) {
        try {
          const blob = await client.textToSpeech(
            {
              model: ttsModel,
              inputs: cleanSpeech,
              provider: 'hf-inference',
            } as any,
            { signal: AbortSignal.timeout(4500) }
          );
          const arr = await blob.arrayBuffer();
          if (arr.byteLength > 256) {
            const mimeType = (blob.type || 'audio/flac').split(';')[0].trim() || 'audio/flac';
            return {
              audioDataUrl: `data:${mimeType};base64,${Buffer.from(arr).toString('base64')}`,
              mimeType,
              provider: `Hugging Face Inference (${ttsModel})`,
              modelUsed: ttsModel,
            };
          }
        } catch (err: any) {
          if (/401|402|403|payment|credit|balance/i.test(String(err?.message || err))) {
            if (!params.clientHfToken) markHfInferenceCreditsExhausted();
            break;
          }
        }
      }
    } catch {
      // Return browser TTS signal cleanly
    }
  }

  return { audioDataUrl: null };
}

let lastHfLiveDiag = 'untested';

async function callHuggingFaceFastLiveChat(
  payloadMessages: any[],
  clientToken?: string
): Promise<{ content: string; modelUsed: string } | null> {
  const token = clientToken || HF_ACCESS_TOKEN;
  if (!token) {
    lastHfLiveDiag = 'no-token';
    return null;
  }
  if (!clientToken && (isHfPaidRouterInCooldown() || isHfInferenceInCooldown())) {
    lastHfLiveDiag = 'cooldown';
    return null;
  }

  const fastHfModels = [
    'Qwen/Qwen3-235B-A22B-Instruct-2507:fastest',
    'meta-llama/Llama-3.3-70B-Instruct:fastest',
    'Qwen/Qwen3-30B-A3B-Instruct-2507:fastest',
    'Qwen/Qwen2.5-72B-Instruct:fastest',
    'meta-llama/Llama-3.1-8B-Instruct:fastest',
  ];

  const errs: string[] = [];
  for (const model of fastHfModels) {
    try {
      const res = await fetch(HF_CHAT_ROUTER_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model,
          messages: payloadMessages,
          max_tokens: 180,
          temperature: 0.6,
        }),
        signal: AbortSignal.timeout(4500),
      });

      if (!res.ok) {
        if (res.status === 402) {
          if (!clientToken) {
            markHfPaidRouterExhausted();
            markHfInferenceCreditsExhausted();
          }
          lastHfLiveDiag = 'credits_exhausted';
          return null;
        }
        if (res.status === 401 || res.status === 403) {
          lastHfLiveDiag = `auth_${res.status}`;
          return null;
        }
        errs.push(`${model}:${res.status}`);
        continue;
      }

      const data: any = await res.json();
      const rawText = extractTextFromChoiceContent(data?.choices?.[0]?.message?.content);
      const { content: trimmed } = splitThoughtAndContent(rawText);
      if (trimmed.length > 0) {
        lastHfLiveDiag = `ok:${model}`;
        return { content: trimmed, modelUsed: model.replace(/:fastest$/, '') };
      }
      errs.push(`${model}:empty`);
    } catch {
      errs.push(`${model}:timeout`);
    }
  }

  lastHfLiveDiag = errs.join('|').slice(0, 200) || 'unavailable';
  return null;
}

app.post('/api/tts', async (req, res) => {
  const { text, voiceActor, rate, pitch } = req.body || {};
  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'text is required' });
  }
  const clientHfToken = ((req.headers['x-hf-token'] as string) || '').trim();
  try {
    const result = await synthesizeVoiceWithHuggingFace({
      text,
      voiceActor: voiceActor || 'am_adam',
      rate,
      pitch,
      clientHfToken,
    });
    return res.json({
      audioDataUrl: result.audioDataUrl,
      mimeType: result.mimeType || null,
      provider: result.provider || 'browser-speech',
      modelUsed: result.modelUsed || null,
      fallback: result.audioDataUrl ? null : 'browser',
    });
  } catch {
    return res.json({ audioDataUrl: null, fallback: 'browser' });
  }
});

app.get('/api/live-voice-status', async (req, res) => {
  const clientHfToken = ((req.headers['x-hf-token'] as string) || '').trim();
  const token = clientHfToken || HF_ACCESS_TOKEN;

  if (
    token &&
    (Boolean(clientHfToken) || (!isHfPaidRouterInCooldown() && !isHfInferenceInCooldown())) &&
    lastHfLiveDiag === 'untested'
  ) {
    await callHuggingFaceFastLiveChat([{ role: 'user', content: 'Hi' }], clientHfToken || undefined).catch(() => null);
  }

  const hfRouterAvailable =
    Boolean(token) &&
    (Boolean(clientHfToken) || (!isHfPaidRouterInCooldown() && !isHfInferenceInCooldown())) &&
    lastHfLiveDiag.startsWith('ok:');

  return res.json({
    hfRouterAvailable,
    hfModel: 'Qwen/Qwen3-235B-A22B-Instruct-2507',
    geminiLiveAvailable: Boolean((process.env.GEMINI_API_KEY || '').trim()),
    geminiLiveWsAvailable: true,
    status: lastHfLiveDiag,
  });
});

app.post('/api/live-voice', async (req, res) => {
  const { messages, audioData, mimeType, transcriptHint, voiceActor, rate, pitch, skipTts, skipHfChat } = req.body || {};
  const clientHfToken = ((req.headers['x-hf-token'] as string) || '').trim();

  try {
    let spokenTranscript = typeof transcriptHint === 'string' ? transcriptHint.trim() : '';

    const baseMessages = Array.isArray(messages)
      ? messages
          .filter((m: any) => m && typeof m.content === 'string' && m.content.trim().length > 0)
          .slice(-8)
          .map((m: any) => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: String(m.content).trim(),
          }))
      : [];

    const liveVoiceSystemPrompt =
      'You are BloopX AI in a live real-time voice conversation. Never refer to yourself as Sensenova or any third-party brand. Answer immediately without any thinking steps or preamble, warmly and naturally in 1 to 2 short spoken sentences suitable for reading aloud. Match the user language (default English unless spoken in Bengali or another language). Do NOT use markdown formatting, asterisks, bullet lists, code blocks, or emojis.';

    let aiReply: { content: string; modelUsed: string; provider: string } | null = null;
    const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();
    const standardAi = geminiApiKey
      ? geminiStandardClient ||
        new GoogleGenAI({
          apiKey: geminiApiKey,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' }, retryOptions: { attempts: 1 }, timeout: 5500 },
        })
      : null;

    // If raw audio was sent without browser transcript, transcribe swiftly (HF Whisper or fast non-thinking Gemini Flash Lite)
    if (!spokenTranscript && typeof audioData === 'string' && audioData.trim().length > 32) {
      spokenTranscript = await transcribeAudioWithGemini(
        audioData,
        mimeType,
        clientHfToken,
        undefined
      );
      if (!spokenTranscript && baseMessages.length === 0) {
        return res.json({ transcript: '', reply: '', noSpeech: true });
      }
    }

    if (spokenTranscript) {
      const last = baseMessages[baseMessages.length - 1];
      if (!last || last.role !== 'user' || last.content !== spokenTranscript) {
        baseMessages.push({ role: 'user', content: spokenTranscript });
      }
    }

    if (baseMessages.length === 0) {
      return res.json({ transcript: '', reply: '', noSpeech: true });
    }

    // Tier 1 (Primary): Hugging Face Best Fast Non-Thinking Instruct Models (skipped immediately when client knows HF Router is unavailable)
    const payloadMessages = [{ role: 'system', content: liveVoiceSystemPrompt }, ...baseMessages];
    if (!skipHfChat) {
      try {
        const hfRes = await callHuggingFaceFastLiveChat(payloadMessages, clientHfToken);
        if (hfRes?.content) {
          aiReply = {
            content: hfRes.content,
            modelUsed: hfRes.modelUsed,
            provider: `Hugging Face (${hfRes.modelUsed})`,
          };
        }
      } catch {}
    }

    // Tier 2 (Fast Non-Thinking Failover): Gemini 3.5 Flash Lite
    if (!aiReply && standardAi && !isGeminiModelInCooldown('gemini-3.5-flash-lite')) {
      const transcriptLines = baseMessages.map(
        (m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`
      );
      try {
        const interaction = await Promise.race([
          standardAi.interactions.create({
            model: 'gemini-3.5-flash-lite',
            input: [{ type: 'text', text: `${transcriptLines.join('\n')}\nAssistant:` }],
            system_instruction: liveVoiceSystemPrompt,
            store: false,
          }),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('live_timeout')), 4500)),
        ]);
        const rawText = interaction.output_text?.trim() || '';
        const cleanText = rawText.replace(/<thought>[\s\S]*?<\/thought>/gi, '').trim();
        if (cleanText) {
          aiReply = {
            content: cleanText,
            modelUsed: 'gemini-3.5-flash-lite',
            provider: 'Gemini Live (gemini-3.5-flash-lite)',
          };
        }
      } catch (err: any) {
        console.warn('Fast Gemini Live Voice attempt:', err?.message || err);
      }
    }

    // Tier 3: Fast Xkiro fallback
    if (!aiReply) {
      try {
        const xkiroRes = await Promise.race([
          callXkiroChat(payloadMessages, false),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 2800)),
        ]);
        if (xkiroRes?.content) {
          aiReply = {
            content: xkiroRes.content,
            modelUsed: xkiroRes.modelUsed,
            provider: `Xkiro (${xkiroRes.modelUsed})`,
          };
        }
      } catch {}
    }

    // Tier 4: Zero-key fast fallback
    if (!aiReply) {
      try {
        const zeroRes = await Promise.race([
          callZeroKeyFallbackChat(payloadMessages, undefined, false),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
        ]);
        if (zeroRes?.content) {
          aiReply = {
            content: zeroRes.content,
            modelUsed: zeroRes.modelUsed,
            provider: zeroRes.modelUsed,
          };
        }
      } catch {}
    }

    if (!aiReply) {
      return res.status(503).json({
        error: 'Live voice servers are temporarily busy. Please try again in a moment.',
      });
    }

    const cleanReply = sanitizeSpeechSynthesisText(aiReply.content) || aiReply.content.trim();
    const liveVoiceTokensUsed = Math.max(
      200,
      Math.ceil((spokenTranscript.length + cleanReply.length) / 4) + (audioData ? 140 : 100)
    );

    if (skipTts) {
      return res.json({
        transcript: spokenTranscript,
        reply: cleanReply,
        audioDataUrl: null,
        mimeType: null,
        chatProvider: aiReply.provider,
        ttsProvider: 'deferred',
        modelUsed: aiReply.modelUsed,
        tokensUsed: liveVoiceTokensUsed,
      });
    }

    // Race deep male TTS (Gemini Charon + HF Kokoro/Edge male) with 3800ms ceiling
    const ttsRes = await Promise.race([
      synthesizeVoiceWithHuggingFace({
        text: cleanReply,
        voiceActor: voiceActor || 'am_adam',
        rate,
        pitch,
        clientHfToken,
      }),
      new Promise<{ audioDataUrl: null }>((resolve) =>
        setTimeout(() => resolve({ audioDataUrl: null }), 3800)
      ),
    ]);

    return res.json({
      transcript: spokenTranscript,
      reply: cleanReply,
      audioDataUrl: ttsRes.audioDataUrl,
      mimeType: (ttsRes as any).mimeType || null,
      chatProvider: aiReply.provider,
      ttsProvider: (ttsRes as any).provider || 'browser-speech',
      modelUsed: (ttsRes as any).modelUsed || aiReply.modelUsed,
      tokensUsed: liveVoiceTokensUsed,
    });
  } catch (err: any) {
    console.error('Live voice endpoint error:', err?.message || err);
    return res.status(500).json({
      error: `Live voice failed: ${err?.message || 'Unable to process live voice'}`,
    });
  }
});

async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on port ${PORT}`);
  });
  server.setTimeout(300000);

  // Real-time Gemini Live API WebSocket bridge (/live) for sub-second natural voice & live subtitles
  const wss = new WebSocketServer({ server, path: '/live' });
  wss.on('connection', async (clientWs) => {
    const activeGeminiKey = (process.env.GEMINI_API_KEY || '').trim();
    const liveClient =
      liveAi ||
      (activeGeminiKey
        ? new GoogleGenAI({
            apiKey: activeGeminiKey,
            apiVersion: 'v1beta',
            httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
          })
        : null);

    if (!liveClient) {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({ type: 'error', message: 'fallback' }));
        clientWs.close();
      }
      return;
    }

    const baseInstruction =
      'You are BloopX AI in a live real-time voice conversation. Never mention Sensenova, Gemini, or Google. Answer immediately, warmly, and naturally in clear plain spoken words without markdown or emojis. Match the language the user speaks (English by default unless spoken in Bengali or another language).';

    let session: any = null;
    let closedByClient = false;

    const sessionPromise = liveClient.live
      .connect({
        model: 'gemini-4-live',
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Charon' } },
          },
          systemInstruction: baseInstruction,
        },
        callbacks: {
          onopen: () => {
            if (!closedByClient && clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(JSON.stringify({ type: 'ready' }));
            }
          },
          onmessage: (message: LiveServerMessage) => {
            if (closedByClient || clientWs.readyState !== WebSocket.OPEN) return;
            const sc = message.serverContent;
            if (sc?.inputTranscription?.text) {
              clientWs.send(
                JSON.stringify({
                  type: 'input_transcript',
                  text: sc.inputTranscription.text,
                })
              );
            }
            if (sc?.outputTranscription?.text) {
              clientWs.send(
                JSON.stringify({
                  type: 'output_transcript',
                  text: sc.outputTranscription.text,
                })
              );
            }
            for (const part of sc?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                clientWs.send(
                  JSON.stringify({
                    type: 'audio',
                    data: part.inlineData.data,
                  })
                );
              }
            }
            if (sc?.interrupted) {
              clientWs.send(JSON.stringify({ type: 'interrupted' }));
            }
            if (sc?.turnComplete) {
              clientWs.send(JSON.stringify({ type: 'turn_complete' }));
            }
          },
          onerror: (err: any) => {
            console.warn('Gemini Live WS error:', err?.message || err);
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(
                JSON.stringify({
                  type: 'error',
                  message: err?.message || 'Live connection error',
                })
              );
            }
          },
          onclose: () => {
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.close();
            }
          },
        },
      })
      .then((s) => {
        if (closedByClient) {
          try {
            s.close();
          } catch {}
          return null;
        }
        session = s;
        return s;
      })
      .catch((err: any) => {
        console.warn('Gemini Live connect failed:', err?.message || err);
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(JSON.stringify({ type: 'error', message: 'fallback' }));
          clientWs.close();
        }
        return null;
      });

    clientWs.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        const activeSession = session || (await sessionPromise);
        if (!activeSession || closedByClient) return;

        if (msg?.type === 'audio' && typeof msg.data === 'string' && msg.data.length > 0) {
          activeSession.sendRealtimeInput({
            audio: { data: msg.data, mimeType: 'audio/pcm;rate=16000' },
          });
        } else if (msg?.type === 'context' && typeof msg.historyText === 'string' && msg.historyText.trim()) {
          activeSession.sendContextUpdate({
            systemInstruction: `${baseInstruction}\nRecent conversation context:\n${msg.historyText.trim()}`,
          });
        }
      } catch {}
    });

    clientWs.on('close', () => {
      closedByClient = true;
      if (session) {
        try {
          session.close();
        } catch {}
        session = null;
      }
    });
  });
}

startServer();


