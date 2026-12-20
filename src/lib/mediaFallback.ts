import type {
  PhotoAspectRatio,
  PhotoQuality,
  VideoAspectRatio,
  VideoDuration,
  VideoQuality,
} from '../types';

export interface FilterEditPlan {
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
  cropAspect?: PhotoAspectRatio | null;
}

const REAL_CAMERA_STYLE_SUFFIX =
  'Captured on Sony A7R V 50mm f/1.8 lens, ISO 400, real candid documentary photography, authentic natural skin pores and subtle imperfections, real fabric weave, subtle 35mm film grain, natural ambient lighting';

function getPhotoCanvasDimensions(
  aspectRatio: PhotoAspectRatio,
  quality: PhotoQuality
): [number, number] {
  const table: Record<PhotoAspectRatio, Record<PhotoQuality, [number, number]>> = {
    '1:1': { standard: [768, 768], hd: [1024, 1024], ultra: [1536, 1536] },
    '16:9': { standard: [896, 504], hd: [1280, 720], ultra: [1792, 1008] },
    '9:16': { standard: [504, 896], hd: [720, 1280], ultra: [1008, 1792] },
    '4:3': { standard: [800, 600], hd: [1152, 864], ultra: [1536, 1152] },
    '3:4': { standard: [600, 800], hd: [864, 1152], ultra: [1152, 1536] },
  };
  return table[aspectRatio][quality];
}

function clamp32(n: number): number {
  return Math.max(512, Math.min(1344, Math.round(n / 32) * 32));
}

function getFluxDimensions(aspectRatio: PhotoAspectRatio, quality: PhotoQuality): [number, number] {
  const [w, h] = getPhotoCanvasDimensions(aspectRatio, quality);
  const scaleDown = Math.max(w, h) > 1344 ? 1344 / Math.max(w, h) : 1;
  return [clamp32(w * scaleDown), clamp32(h * scaleDown)];
}

export function sanitizeRealisticPromptClient(rawPrompt: string): string {
  let s = rawPrompt
    .replace(
      /^(please\s+)?(generate|create|make|draw|give\s+me|show\s+me)\s+(a\s+|an\s+)?(realistic\s+)?(photo|photograph|image|picture)\s+(of\s+)?/i,
      ''
    )
    .replace(/\b(?:do\s+not|don't|no|without)\s+(?:any\s+|a\s+)?(?:hat|cap|helmet|headwear)\b/gi, 'uncovered bare head with visible natural hair')
    .replace(/\b(?:not|never|don't|do\s+not)\s+smil(?:ing|e)\b/gi, 'calm serious neutral facial expression')
    .replace(/\b(?:no|without)\s+(?:glasses|eyeglasses|spectacles|sunglasses)\b/gi, 'clear bare face and eyes')
    .replace(/\b(?:no|without)\s+(?:people|humans|person|crowd)\b/gi, 'empty uninhabited scene')
    .replace(/\b(?:no|without)\s+(?:beard|mustache|facial\s+hair)\b/gi, 'clean-shaven smooth jawline')
    .replace(
      /\b(?:not?\s+a?\s*|don'?t\s+make\s+it\s*|no\s+|without\s+)?(?:cartoon(?:ish|y)?|anime|3d(?:\s+render)?|cgi|illustration|illustrated|animated|painting|drawing|sketch|comic|pixar|disney|ai\s+art|masterpiece)\b/gi,
      ''
    )
    .replace(/\s{2,}/g, ' ')
    .replace(/^[,.\s]+|[,.\s]+$/g, '')
    .trim();

  if (!s) s = rawPrompt.trim();
  return `Unedited RAW 35mm DSLR photograph of ${s}`;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:')) {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read blob'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (!src.startsWith('data:') && !src.startsWith('blob:') && !src.startsWith('/')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image load error'));
    img.src = src;
  });
}

// Instant pixel-accurate Canvas photo filter editor (for serverless environments without FFmpeg)
export async function applyCanvasPhotoFilterPlan(
  sourceBase64: string,
  sourceMime: string,
  plan: FilterEditPlan,
  aspectRatio: PhotoAspectRatio,
  quality: PhotoQuality
): Promise<string | null> {
  try {
    const cleanB64 = sourceBase64.includes(',') ? sourceBase64.split(',')[1] : sourceBase64;
    const img = await loadImageElement(`data:${sourceMime};base64,${cleanB64}`);
    const [outW, outH] = getPhotoCanvasDimensions(aspectRatio, quality);

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const filterParts: string[] = [];
    const bPct = Math.round((1 + Math.max(-0.45, Math.min(0.45, Number(plan.brightness) || 0))) * 100);
    const cPct = Math.round(Math.max(0.4, Math.min(2.0, Number(plan.contrast) || 1)) * 100);
    const sPct = plan.grayscale
      ? 0
      : Math.round(Math.max(0, Math.min(2.4, Number(plan.saturation ?? 1))) * 100);

    if (bPct !== 100) filterParts.push(`brightness(${bPct}%)`);
    if (cPct !== 100) filterParts.push(`contrast(${cPct}%)`);
    if (sPct !== 100) filterParts.push(`saturate(${sPct}%)`);
    if (plan.grayscale) filterParts.push('grayscale(100%)');
    if (plan.sepia || plan.vintage) filterParts.push('sepia(85%)');
    if (plan.invert) filterParts.push('invert(100%)');
    const blurPx = Math.max(0, Math.min(18, Number(plan.blur) || 0));
    if (blurPx > 0.2) filterParts.push(`blur(${blurPx.toFixed(1)}px)`);

    ctx.save();
    if (filterParts.length > 0) {
      ctx.filter = filterParts.join(' ');
    }

    const rotated90or270 = plan.rotate === 90 || plan.rotate === 270;
    const srcW = rotated90or270 ? img.naturalHeight || outH : img.naturalWidth || outW;
    const srcH = rotated90or270 ? img.naturalWidth || outW : img.naturalHeight || outH;
    const scale = Math.max(outW / srcW, outH / srcH);
    const drawW = (img.naturalWidth || outW) * scale;
    const drawH = (img.naturalHeight || outH) * scale;

    ctx.translate(outW / 2, outH / 2);
    if (plan.rotate) {
      ctx.rotate((plan.rotate * Math.PI) / 180);
    }
    ctx.scale(plan.flipH ? -1 : 1, plan.flipV ? -1 : 1);
    ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();

    const warmth = Math.max(-0.35, Math.min(0.35, Number(plan.warmth) || 0));
    if (warmth !== 0) {
      ctx.save();
      ctx.globalCompositeOperation = 'soft-light';
      ctx.fillStyle =
        warmth > 0
          ? `rgba(255, 165, 65, ${(warmth * 0.65).toFixed(2)})`
          : `rgba(75, 150, 255, ${(Math.abs(warmth) * 0.65).toFixed(2)})`;
      ctx.fillRect(0, 0, outW, outH);
      ctx.restore();
    }

    if (plan.vignette || plan.vintage) {
      const grad = ctx.createRadialGradient(
        outW / 2,
        outH / 2,
        Math.min(outW, outH) * 0.34,
        outW / 2,
        outH / 2,
        Math.max(outW, outH) * 0.72
      );
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(1, 'rgba(0,0,0,0.48)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, outW, outH);
    }

    return canvas.toDataURL('image/jpeg', 0.92);
  } catch {
    return null;
  }
}

const hfPhotoClientCooldowns = new Map<string, number>();

function isHfPhotoSpaceCoolingDown(spaceBaseUrl: string): boolean {
  const until = hfPhotoClientCooldowns.get(spaceBaseUrl) || 0;
  if (until && Date.now() >= until) {
    hfPhotoClientCooldowns.delete(spaceBaseUrl);
    return false;
  }
  return Date.now() < until;
}

function markHfPhotoSpaceCooldown(spaceBaseUrl: string, ms: number = 2 * 60 * 1000): void {
  hfPhotoClientCooldowns.set(spaceBaseUrl, Date.now() + ms);
}

function getQwenAspectRatioClient(aspectRatio: PhotoAspectRatio): string {
  switch (aspectRatio) {
    case '16:9':
      return '16:9';
    case '9:16':
      return '9:16';
    case '4:3':
      return '4:3';
    case '3:4':
      return '3:4';
    default:
      return '1:1';
  }
}

async function callGradioPhotoInBrowser(
  spaceBaseUrl: string,
  dataPayload: unknown[],
  endpointPath: string,
  timeoutMs: number,
  skipCooldownCheck: boolean = false
): Promise<string | null> {
  if (!skipCooldownCheck && isHfPhotoSpaceCoolingDown(spaceBaseUrl)) return null;
  try {
    const postRes = await fetch(`${spaceBaseUrl}/gradio_api/call${endpointPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: dataPayload }),
      signal: AbortSignal.timeout(12000),
    });
    if (!postRes.ok) {
      if (postRes.status === 401 || postRes.status === 404 || postRes.status === 429) {
        markHfPhotoSpaceCooldown(spaceBaseUrl, postRes.status === 401 || postRes.status === 404 ? 10 * 60 * 1000 : 2 * 60 * 1000);
      }
      return null;
    }
    const postJson: any = await postRes.json();
    const eventId = postJson?.event_id;
    if (!eventId) return null;

    const sseRes = await fetch(`${spaceBaseUrl}/gradio_api/call${endpointPath}/${eventId}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!sseRes.ok) return null;

    const text = await sseRes.text();
    if (text.includes('event: error')) {
      const isQuota = /ZeroGPU quota|exceeded your.*quota|runs limit/i.test(text);
      markHfPhotoSpaceCooldown(spaceBaseUrl, isQuota ? 2 * 60 * 1000 : 45 * 1000);
      return null;
    }

    const match = text.match(/"url":\s*"([^"]+)"/);
    if (!match || !match[1] || match[1].includes('Error:')) return null;

    const imgUrl = match[1].startsWith('http')
      ? match[1]
      : `${spaceBaseUrl}/gradio_api/file=${match[1]}`;

    try {
      const imgRes = await fetch(imgUrl, { signal: AbortSignal.timeout(12000) });
      if (imgRes.ok) {
        const blob = await imgRes.blob();
        if (blob.size > 4000) return await blobToDataUrl(blob);
      }
    } catch {
      return imgUrl;
    }
    return imgUrl;
  } catch {
    return null;
  }
}



function getZImageResolutionLabelClient(aspectRatio: PhotoAspectRatio): string {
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

export async function generatePhotoDirectlyInBrowser(
  rawPrompt: string,
  aspectRatio: PhotoAspectRatio,
  quality: PhotoQuality,
  compiledPrompt?: string
): Promise<string | null> {
  const scenePrompt = compiledPrompt || sanitizeRealisticPromptClient(rawPrompt);
  const framingHint =
    aspectRatio === '16:9' || aspectRatio === '4:3'
      ? 'wide horizontal composition'
      : aspectRatio === '9:16' || aspectRatio === '3:4'
      ? 'vertical portrait framing'
      : 'balanced square framing';
  const fullPrompt = `${scenePrompt}, ${framingHint}. ${REAL_CAMERA_STYLE_SUFFIX}`;
  const [fluxW, fluxH] = getFluxDimensions(aspectRatio, quality);
  const seed = Math.floor(Math.random() * 2147483647);
  const fluxSteps = quality === 'ultra' ? 6 : 4;
  const zImageRes = getZImageResolutionLabelClient(aspectRatio);
  const qwenAr = getQwenAspectRatioClient(aspectRatio);
  const negPrompt = 'cartoon, anime, illustration, cgi, 3d render, watermark, text, blurry';

  // Try verified RUNNING Hugging Face Spaces SEQUENTIALLY (max 1 ZeroGPU reservation at a time to preserve IP quota)
  const spaceAttempts: Array<{
    baseUrl: string;
    endpoint: string;
    payload: unknown[];
    timeoutMs: number;
  }> = [
    {
      baseUrl: 'https://tongyi-mai-z-image-turbo.hf.space',
      endpoint: '/generate',
      payload: [fullPrompt, zImageRes, seed, 8, 3.0, true, []],
      timeoutMs: 28000,
    },
    {
      baseUrl: 'https://black-forest-labs-flux-1-schnell.hf.space',
      endpoint: '/infer',
      payload: [fullPrompt, seed, true, fluxW, fluxH, fluxSteps],
      timeoutMs: 26000,
    },
    {
      baseUrl: 'https://black-forest-labs-flux-2-klein-4b.hf.space',
      endpoint: '/infer',
      payload: [fullPrompt, [], 'Distilled (4 steps)', seed, true, fluxW, fluxH, 4, 1.0, false],
      timeoutMs: 26000,
    },
    {
      baseUrl: 'https://black-forest-labs-flux-2-klein-9b.hf.space',
      endpoint: '/generate',
      payload: [fullPrompt, [], 'Distilled (4 steps)', seed, true, fluxW, fluxH, 4, 1.0, false],
      timeoutMs: 28000,
    },
    {
      baseUrl: 'https://mrfakename-z-image-turbo.hf.space',
      endpoint: '/generate_image',
      payload: [fullPrompt, fluxH, fluxW, 9, seed, true],
      timeoutMs: 26000,
    },
    {
      baseUrl: 'https://linoyts-z-image-turbo-realism.hf.space',
      endpoint: '/generate_image',
      payload: [fullPrompt, fluxH, fluxW, 10, seed, true],
      timeoutMs: 26000,
    },
    {
      baseUrl: 'https://mcp-tools-z-image-turbo.hf.space',
      endpoint: '/generate',
      payload: [fullPrompt, zImageRes, seed, 8, 3.0, true],
      timeoutMs: 26000,
    },
    {
      baseUrl: 'https://qwen-qwen-image.hf.space',
      endpoint: '/infer',
      payload: [fullPrompt, seed, true, qwenAr, 4.0, 28, true],
      timeoutMs: 28000,
    },
    {
      baseUrl: 'https://multimodalart-stable-diffusion-3-5-large-turbox.hf.space',
      endpoint: '/infer',
      payload: [fullPrompt, negPrompt, seed, true, Math.min(1024, fluxW), Math.min(1024, fluxH), 1.5, 8],
      timeoutMs: 26000,
    },
    {
      baseUrl: 'https://kingnish-sdxl-flash.hf.space',
      endpoint: '/run',
      payload: [fullPrompt, negPrompt, true, seed, fluxW, fluxH, 3, 8, true],
      timeoutMs: 24000,
    },
  ];

  let quotaHits = 0;
  for (const sp of spaceAttempts) {
    const out = await callGradioPhotoInBrowser(sp.baseUrl, sp.payload, sp.endpoint, sp.timeoutMs);
    if (out) return out;
    if (isHfPhotoSpaceCoolingDown(sp.baseUrl)) {
      quotaHits += 1;
      if (quotaHits >= 2) break;
    }
  }

  // Fallback to Pollinations FLUX direct image fetch if HF ZeroGPU Spaces hit IP quota
  try {
    const pUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(
      fullPrompt.slice(0, 460)
    )}?width=${Math.min(1024, fluxW)}&height=${Math.min(1024, fluxH)}&seed=${seed}&nologo=true&enhance=false&model=flux`;
    const pRes = await fetch(pUrl, { signal: AbortSignal.timeout(16000) });
    if (pRes.ok) {
      const blob = await pRes.blob();
      if (blob.size > 4000) {
        return await blobToDataUrl(blob);
      }
    }
  } catch {
    // Ignore browser Pollinations error
  }

  return null;
}

async function callGradioPhotoEditInBrowser(
  spaceBaseUrl: string,
  endpointPath: string,
  sourceBlob: Blob,
  sourceMime: string,
  buildPayload: (uploadedPath: string, fileName: string) => unknown[],
  timeoutMs: number
): Promise<string | null> {
  if (isHfPhotoSpaceCoolingDown(spaceBaseUrl)) return null;
  try {
    const ext = sourceMime.includes('png') ? 'png' : sourceMime.includes('webp') ? 'webp' : 'jpg';
    const fileName = `photo.${ext}`;
    const form = new FormData();
    form.append('files', sourceBlob, fileName);
    const upRes = await fetch(`${spaceBaseUrl}/gradio_api/upload`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(12000),
    });
    if (!upRes.ok) {
      if (upRes.status === 401 || upRes.status === 404) {
        markHfPhotoSpaceCooldown(spaceBaseUrl, 10 * 60 * 1000);
      }
      return null;
    }
    const uploadedPaths: any = await upRes.json();
    const uploadedPath = Array.isArray(uploadedPaths) ? uploadedPaths[0] : '';
    if (!uploadedPath) return null;

    return await callGradioPhotoInBrowser(
      spaceBaseUrl,
      buildPayload(uploadedPath, fileName),
      endpointPath,
      timeoutMs,
      false
    );
  } catch {
    return null;
  }
}

export async function editPhotoDirectlyInBrowser(
  sourceBase64: string,
  editInstruction: string,
  _aspectRatio: PhotoAspectRatio,
  _editedPrompt?: string,
  _strength: number = 0.58,
  sourceMime: string = 'image/jpeg'
): Promise<string | null> {
  const cleanB64 = sourceBase64.includes(',') ? sourceBase64.split(',')[1] : sourceBase64;
  let sourceBlob: Blob | null = null;
  try {
    const byteStr = atob(cleanB64);
    const bytes = new Uint8Array(byteStr.length);
    for (let i = 0; i < byteStr.length; i++) bytes[i] = byteStr.charCodeAt(i);
    sourceBlob = new Blob([bytes], { type: sourceMime || 'image/jpeg' });
  } catch {
    sourceBlob = null;
  }

  if (!sourceBlob) return null;

  const makeFileData = (spaceBaseUrl: string, uploadedPath: string, fileName: string) => ({
    path: uploadedPath,
    url: `${spaceBaseUrl}/gradio_api/file=${uploadedPath}`,
    orig_name: fileName,
    mime_type: sourceMime,
    is_stream: false,
    meta: { _type: 'gradio.FileData' },
  });

  const makeGalleryItem = (spaceBaseUrl: string, uploadedPath: string, fileName: string) => ({
    image: makeFileData(spaceBaseUrl, uploadedPath, fileName),
    caption: null,
  });

  const editAttempts: Array<{
    baseUrl: string;
    endpoint: string;
    buildPayload: (uploadedPath: string, fileName: string) => unknown[];
    timeoutMs: number;
    isCpu?: boolean;
  }> = [
    {
      baseUrl: 'https://black-forest-labs-flux-1-kontext-dev.hf.space',
      endpoint: '/infer',
      buildPayload: (uploadedPath, fileName) => [
        makeFileData('https://black-forest-labs-flux-1-kontext-dev.hf.space', uploadedPath, fileName),
        editInstruction,
        0,
        true,
        2.5,
        12,
      ],
      timeoutMs: 36000,
    },
    {
      baseUrl: 'https://multimodalart-qwen-image-edit-fast.hf.space',
      endpoint: '/infer',
      buildPayload: (uploadedPath, fileName) => [
        makeFileData('https://multimodalart-qwen-image-edit-fast.hf.space', uploadedPath, fileName),
        editInstruction,
        0,
        true,
        1,
        4,
        false,
      ],
      timeoutMs: 26000,
    },
    {
      baseUrl: 'https://qwen-qwen-image-edit-2511.hf.space',
      endpoint: '/infer',
      buildPayload: (uploadedPath, fileName) => [
        [makeGalleryItem('https://qwen-qwen-image-edit-2511.hf.space', uploadedPath, fileName)],
        editInstruction,
        0,
        true,
        4.0,
        12,
        1024,
        1024,
        false,
      ],
      timeoutMs: 34000,
    },
    {
      baseUrl: 'https://qwen-qwen-image-edit.hf.space',
      endpoint: '/infer',
      buildPayload: (uploadedPath, fileName) => [
        makeFileData('https://qwen-qwen-image-edit.hf.space', uploadedPath, fileName),
        editInstruction,
        0,
        true,
        4,
        12,
        false,
      ],
      timeoutMs: 30000,
    },
    {
      baseUrl: 'https://black-forest-labs-flux-2-klein-4b.hf.space',
      endpoint: '/infer',
      buildPayload: (uploadedPath, fileName) => [
        editInstruction,
        [makeGalleryItem('https://black-forest-labs-flux-2-klein-4b.hf.space', uploadedPath, fileName)],
        'Distilled (4 steps)',
        0,
        true,
        1024,
        1024,
        4,
        1.0,
        false,
      ],
      timeoutMs: 32000,
    },
    {
      baseUrl: 'https://black-forest-labs-flux-2-klein-9b.hf.space',
      endpoint: '/generate',
      buildPayload: (uploadedPath, fileName) => [
        editInstruction,
        [makeGalleryItem('https://black-forest-labs-flux-2-klein-9b.hf.space', uploadedPath, fileName)],
        'Distilled (4 steps)',
        0,
        true,
        1024,
        1024,
        4,
        1.0,
        false,
      ],
      timeoutMs: 36000,
    },
  ];

  // Run sequentially to preserve ZeroGPU quota; skip remaining ZeroGPU Spaces after 2 quota hits.
  let quotaHits = 0;
  for (const sp of editAttempts) {
    if (quotaHits >= 2 && !sp.isCpu) continue;
    const out = await callGradioPhotoEditInBrowser(
      sp.baseUrl,
      sp.endpoint,
      sourceBlob,
      sourceMime,
      sp.buildPayload,
      sp.timeoutMs
    );
    if (out) return out;
    if (!sp.isCpu && isHfPhotoSpaceCoolingDown(sp.baseUrl)) {
      quotaHits += 1;
    }
  }
  return null;
}

function getTargetVideoDimensions(
  aspectRatio: VideoAspectRatio,
  quality: VideoQuality
): [number, number] {
  const table: Record<VideoAspectRatio, Record<VideoQuality, [number, number]>> = {
    '16:9': { '480p': [854, 480], '720p': [1280, 720], '1080p': [1920, 1080] },
    '9:16': { '480p': [480, 854], '720p': [720, 1280], '1080p': [1080, 1920] },
    '1:1': { '480p': [480, 480], '720p': [720, 720], '1080p': [1080, 1080] },
  };
  return table[aspectRatio][quality];
}

function readEbmlVint(bytes: Uint8Array, offset: number, keepMarker: boolean): {
  value: number;
  length: number;
  unknown: boolean;
} | null {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > bytes.length) return null;

  let value = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i++) {
    const b = bytes[offset + i];
    value = value * 256 + b;
    if (b !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

function encodeEbmlSizeVint(size: number, fixedLength?: number): Uint8Array {
  let length = fixedLength || 1;
  if (!fixedLength) {
    while (length < 8 && size >= Math.pow(2, 7 * length) - 1) {
      length += 1;
    }
  }
  const out = new Uint8Array(length);
  let rem = size;
  for (let i = length - 1; i > 0; i--) {
    out[i] = rem % 256;
    rem = Math.floor(rem / 256);
  }
  out[0] = (1 << (8 - length)) | rem;
  return out;
}

/**
 * Patches or inserts the EBML Duration float element (0x4489) in a WebM blob's Info section
 * so Chrome/Android/Firefox display the exact duration (e.g. 0:05) instead of 0:00 / Infinity.
 */
async function fixWebmDurationBlob(blob: Blob, durationMs: number): Promise<Blob> {
  if (!blob || blob.size < 64 || !Number.isFinite(durationMs) || durationMs <= 0) {
    return blob;
  }
  try {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    // Verify EBML magic bytes: 1A 45 DF A3
    if (bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
      return blob;
    }

    // Locate Segment (0x18538067)
    let pos = 0;
    const ebmlId = readEbmlVint(bytes, pos, true);
    if (!ebmlId) return blob;
    pos += ebmlId.length;
    const ebmlSize = readEbmlVint(bytes, pos, false);
    if (!ebmlSize || ebmlSize.unknown) return blob;
    pos += ebmlSize.length + ebmlSize.value;

    const segStart = pos;
    if (segStart + 5 >= bytes.length) return blob;
    const segId = readEbmlVint(bytes, segStart, true);
    if (!segId || segId.value !== 0x18538067) return blob;
    const segSizeOffset = segStart + segId.length;
    const segSize = readEbmlVint(bytes, segSizeOffset, false);
    if (!segSize) return blob;
    const segDataStart = segSizeOffset + segSize.length;

    // Top-level Segment element IDs that bound an unknown-size Info section
    const topLevelIds = new Set([
      0x114d9b74, // SeekHead
      0x1549a966, // Info
      0x1654ae6b, // Tracks
      0x1f43b675, // Cluster
      0x1c53bb6b, // Cues
      0x1254c367, // Tags
      0x1941a469, // Attachments
      0x1043a770, // Chapters
    ]);

    let infoOffset = -1;
    let infoSizeOffset = -1;
    let infoSizeLen = 0;
    let infoSizeUnknown = false;
    let infoDataStart = -1;
    let infoDataEnd = -1;

    let scan = segDataStart;
    const scanLimit = Math.min(bytes.length, segDataStart + 65536);
    while (scan < scanLimit) {
      const elId = readEbmlVint(bytes, scan, true);
      if (!elId) break;
      const elSizeOff = scan + elId.length;
      const elSize = readEbmlVint(bytes, elSizeOff, false);
      if (!elSize) break;
      const elDataStart = elSizeOff + elSize.length;

      if (elId.value === 0x1549a966) {
        infoOffset = scan;
        infoSizeOffset = elSizeOff;
        infoSizeLen = elSize.length;
        infoSizeUnknown = elSize.unknown;
        infoDataStart = elDataStart;
        if (elSize.unknown) {
          let endPos = elDataStart;
          while (endPos < Math.min(bytes.length, elDataStart + 16384)) {
            if (endPos + 4 <= bytes.length) {
              const maybeId =
                ((bytes[endPos] << 24) >>> 0) +
                (bytes[endPos + 1] << 16) +
                (bytes[endPos + 2] << 8) +
                bytes[endPos + 3];
              if (topLevelIds.has(maybeId) && maybeId !== 0x1549a966) {
                break;
              }
            }
            endPos += 1;
          }
          infoDataEnd = endPos;
        } else {
          infoDataEnd = Math.min(bytes.length, elDataStart + elSize.value);
        }
        break;
      }

      if (elSize.unknown || elId.value === 0x1f43b675) break;
      scan = elDataStart + elSize.value;
    }

    if (infoOffset < 0 || infoDataStart < 0 || infoDataEnd <= infoDataStart) {
      return blob;
    }

    // Parse Info children for TimecodeScale (0x2AD7B1) and existing Duration (0x4489)
    let timecodeScale = 1_000_000;
    let durationDataOffset = -1;
    let durationDataLen = 0;
    let child = infoDataStart;
    while (child < infoDataEnd) {
      const cId = readEbmlVint(bytes, child, true);
      if (!cId) break;
      const cSizeOff = child + cId.length;
      const cSize = readEbmlVint(bytes, cSizeOff, false);
      if (!cSize || cSize.unknown) break;
      const cDataStart = cSizeOff + cSize.length;
      const cDataEnd = Math.min(infoDataEnd, cDataStart + cSize.value);
      if (cId.value === 0x2ad7b1 && cDataEnd > cDataStart) {
        let scaleVal = 0;
        for (let i = cDataStart; i < cDataEnd; i++) {
          scaleVal = scaleVal * 256 + bytes[i];
        }
        if (scaleVal > 0) timecodeScale = scaleVal;
      } else if (cId.value === 0x4489) {
        durationDataOffset = cDataStart;
        durationDataLen = cDataEnd - cDataStart;
      }
      child = cDataEnd;
    }

    const scaledDuration = (durationMs * 1_000_000) / timecodeScale;

    // Fast path: overwrite existing Duration element in place (no byte shifts)
    if (durationDataOffset >= 0 && (durationDataLen === 8 || durationDataLen === 4)) {
      const view = new DataView(buffer);
      if (durationDataLen === 8) {
        view.setFloat64(durationDataOffset, scaledDuration, false);
      } else {
        view.setFloat32(durationDataOffset, scaledDuration, false);
      }
      return new Blob([buffer], { type: blob.type || 'video/webm' });
    }

    // Insert new 8-byte float64 Duration element: ID 44 89, Size 88 (8 bytes), Value float64 BE
    const durEl = new Uint8Array(11);
    durEl[0] = 0x44;
    durEl[1] = 0x89;
    durEl[2] = 0x88;
    new DataView(durEl.buffer).setFloat64(3, scaledDuration, false);

    const oldInfoPayload = bytes.subarray(infoDataStart, infoDataEnd);
    const newInfoPayload = new Uint8Array(oldInfoPayload.length + durEl.length);
    newInfoPayload.set(oldInfoPayload, 0);
    newInfoPayload.set(durEl, oldInfoPayload.length);

    const newInfoSizeVint = infoSizeUnknown
      ? encodeEbmlSizeVint(newInfoPayload.length, infoSizeLen)
      : encodeEbmlSizeVint(newInfoPayload.length);

    const oldHeaderLen = infoSizeLen;
    const delta = newInfoSizeVint.length - oldHeaderLen + durEl.length;

    const beforeInfo = bytes.subarray(0, infoSizeOffset).slice();
    if (!segSize.unknown && segSizeOffset < infoSizeOffset) {
      const updatedSegSize = segSize.value + delta;
      if (updatedSegSize < Math.pow(2, 7 * segSize.length) - 1) {
        const updatedSegVint = encodeEbmlSizeVint(updatedSegSize, segSize.length);
        beforeInfo.set(updatedSegVint, segSizeOffset);
      } else {
        // Fallback to unknown Segment size if VINT width overflows
        const unknownSeg = new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
        if (segSize.length === 8) {
          beforeInfo.set(unknownSeg, segSizeOffset);
        }
      }
    }

    const afterInfo = bytes.subarray(infoDataEnd);
    const merged = new Uint8Array(
      beforeInfo.length + newInfoSizeVint.length + newInfoPayload.length + afterInfo.length
    );
    let writePos = 0;
    merged.set(beforeInfo, writePos);
    writePos += beforeInfo.length;
    merged.set(newInfoSizeVint, writePos);
    writePos += newInfoSizeVint.length;
    merged.set(newInfoPayload, writePos);
    writePos += newInfoPayload.length;
    merged.set(afterInfo, writePos);
    return new Blob([merged.buffer], {
      type: blob.type || 'video/webm',
    });
  } catch {
    return blob;
  }
}

async function recordCanvasWithFallbackCodecs(
  canvas: HTMLCanvasElement,
  durationMs: number,
  fps: number,
  quality: VideoQuality,
  renderAtElapsed: (elapsedMs: number) => void,
  onProgress?: (pct: number) => void,
  progressStart: number = 84
): Promise<Blob | null> {
  if (
    typeof MediaRecorder === 'undefined' ||
    typeof canvas.captureStream !== 'function'
  ) {
    return null;
  }

  // Prefer VP8/VP9 WebM (reliably supported at 480p-1080p on Chrome/Android/Firefox),
  // then patch its EBML Duration header so the player always displays the real length (e.g. 0:05).
  const mimeCandidates = [
    'video/webm;codecs=vp8',
    'video/webm;codecs=vp9',
    'video/webm',
    'video/mp4',
    '',
  ].filter((m) => m === '' || MediaRecorder.isTypeSupported(m));

  const bps = quality === '1080p' ? 5_500_000 : quality === '720p' ? 3_500_000 : 1_800_000;
  const targetMs = Math.max(1000, Math.min(5000, Math.round(durationMs)));

  for (const mimeType of mimeCandidates) {
    let stream: MediaStream | null = null;
    try {
      renderAtElapsed(0);
      stream = canvas.captureStream(fps);
      const options: MediaRecorderOptions = mimeType
        ? { mimeType, videoBitsPerSecond: bps }
        : { videoBitsPerSecond: bps };

      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream, options);
      } catch {
        recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);
      }

      const chunks: Blob[] = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };

      const outType = (mimeType || recorder.mimeType || 'video/webm').split(';')[0];
      const recordedPromise = new Promise<Blob>((resolve, reject) => {
        let settled = false;
        const finishStop = (blob: Blob) => {
          if (settled) return;
          settled = true;
          resolve(blob);
        };
        recorder.onstop = () => {
          finishStop(new Blob(chunks, { type: outType }));
        };
        recorder.onerror = () => {
          if (chunks.length > 0) {
            finishStop(new Blob(chunks, { type: outType }));
          } else {
            settled = true;
            reject(new Error('MediaRecorder error'));
          }
        };
      });

      recorder.start(250);

      const startWall = performance.now();
      let recordedElapsedMs = targetMs;
      await new Promise<void>((resolve) => {
        let timerId: ReturnType<typeof setTimeout> | null = null;
        let rafId = 0;
        let finished = false;

        const finishLoop = (elapsed: number) => {
          if (finished) return;
          finished = true;
          recordedElapsedMs = Math.max(targetMs, Math.round(elapsed));
          if (timerId) clearTimeout(timerId);
          if (rafId) cancelAnimationFrame(rafId);
          resolve();
        };

        const step = () => {
          if (finished) return;
          const elapsed = performance.now() - startWall;
          const clampedElapsed = Math.min(targetMs, Math.max(0, elapsed));
          renderAtElapsed(clampedElapsed);
          const ratio = clampedElapsed / targetMs;
          onProgress?.(Math.min(97, Math.round(progressStart + ratio * (97 - progressStart))));
          if (elapsed >= targetMs) {
            finishLoop(elapsed);
            return;
          }
          rafId = requestAnimationFrame(step);
        };

        // Heartbeat fallback timer keeps frames advancing even when requestAnimationFrame is throttled
        const bgTick = () => {
          if (finished) return;
          const elapsed = performance.now() - startWall;
          const clampedElapsed = Math.min(targetMs, Math.max(0, elapsed));
          renderAtElapsed(clampedElapsed);
          const ratio = clampedElapsed / targetMs;
          onProgress?.(Math.min(97, Math.round(progressStart + ratio * (97 - progressStart))));
          if (elapsed >= targetMs) {
            finishLoop(elapsed);
            return;
          }
          timerId = setTimeout(bgTick, 80);
        };

        rafId = requestAnimationFrame(step);
        timerId = setTimeout(bgTick, 80);
      });

      // Give the encoder one brief frame tick to flush the final drawn frame at targetMs
      await new Promise((r) => setTimeout(r, 60));

      if (recorder.state !== 'inactive') {
        try {
          recorder.requestData();
        } catch {}
        try {
          recorder.stop();
        } catch {}
      }

      // Guard against Android/Chrome MediaRecorder.onstop hanging after recorder.stop()
      const rawBlob = await Promise.race([
        recordedPromise,
        new Promise<Blob>((resolve) =>
          setTimeout(() => resolve(new Blob(chunks, { type: outType })), 2500)
        ),
      ]);
      try {
        stream.getTracks().forEach((t) => t.stop());
      } catch {}

      if (rawBlob.size >= 4000) {
        const finalDurationMs = Math.min(5000, Math.max(1000, recordedElapsedMs));
        if (rawBlob.type.includes('webm') || !rawBlob.type.includes('mp4')) {
          return await fixWebmDurationBlob(rawBlob, finalDurationMs);
        }
        return rawBlob;
      }
    } catch {
      try {
        stream?.getTracks().forEach((t) => t.stop());
      } catch {}
    }
  }

  return null;
}

export async function conformVideoToSettingsInBrowser(
  videoUrl: string,
  targetDuration: VideoDuration,
  aspectRatio: VideoAspectRatio,
  quality: VideoQuality,
  serverMastered: boolean = false,
  onProgress?: (pct: number) => void
): Promise<string | null> {
  if (!videoUrl) return null;

  let sourceBlobUrl: string | null = null;
  let sourceBlob: Blob | null = null;
  let shouldRevokeSource = false;
  let videoEl: HTMLVideoElement | null = null;

  try {
    if (videoUrl.startsWith('blob:') || videoUrl.startsWith('data:')) {
      sourceBlobUrl = videoUrl;
      try {
        const bRes = await fetch(videoUrl);
        if (bRes.ok) sourceBlob = await bRes.blob();
      } catch {}
    } else {
      const res = await fetch(videoUrl, { signal: AbortSignal.timeout(16000) });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (blob.size < 4000) return null;
      sourceBlob = blob;
      sourceBlobUrl = URL.createObjectURL(blob);
      shouldRevokeSource = true;
    }

    const safeTargetDuration = Math.min(5, Math.max(1, Number(targetDuration) || 5));

    const video = document.createElement('video');
    videoEl = video;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.preload = 'auto';
    video.style.position = 'fixed';
    video.style.left = '-9999px';
    video.style.top = '-9999px';
    video.style.width = '2px';
    video.style.height = '2px';
    video.style.opacity = '0.01';
    video.style.pointerEvents = 'none';
    document.body.appendChild(video);
    video.src = sourceBlobUrl;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('video metadata timeout')), 14000);
      video.onloadedmetadata = () => {
        clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        clearTimeout(timer);
        reject(new Error('video load error'));
      };
    });

    let rawDuration =
      Number.isFinite(video.duration) && video.duration > 0.2 ? video.duration : 0;

    // Resolve Chromium Infinity duration on un-indexed WebM blobs before deciding whether to re-encode
    if (video.duration === Infinity && sourceBlob && sourceBlob.type.includes('webm')) {
      const patched = await fixWebmDurationBlob(sourceBlob, safeTargetDuration * 1000);
      const patchedUrl = URL.createObjectURL(patched);
      if (shouldRevokeSource && sourceBlobUrl) URL.revokeObjectURL(sourceBlobUrl);
      sourceBlobUrl = patchedUrl;
      shouldRevokeSource = true;
      rawDuration = safeTargetDuration;
      if (serverMastered) {
        shouldRevokeSource = false;
        onProgress?.(99);
        return sourceBlobUrl;
      }
    }

    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    const [outW, outH] = getTargetVideoDimensions(aspectRatio, quality);
    const targetRatio = outW / outH;
    const actualRatio = vw > 0 && vh > 0 ? vw / vh : targetRatio;
    const hasFiniteDuration = Number.isFinite(rawDuration) && rawDuration > 0.2;
    const durationCoversTarget =
      hasFiniteDuration &&
      rawDuration >= safeTargetDuration - 0.35 &&
      rawDuration <= safeTargetDuration + 0.4;
    const aspectMatches = Math.abs(actualRatio - targetRatio) <= 0.06;
    const qualityMatches = vw >= outW * 0.9 && vh >= outH * 0.9;

    // Only skip re-encoding when the clip has a real, finite duration matching targetDuration (never 0s/Infinity!)
    if ((serverMastered && durationCoversTarget) || (durationCoversTarget && aspectMatches && qualityMatches)) {
      shouldRevokeSource = false;
      onProgress?.(99);
      return sourceBlobUrl;
    }

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      shouldRevokeSource = false;
      return sourceBlobUrl;
    }

    const drawCoverSource = (
      src: CanvasImageSource,
      srcW: number,
      srcH: number,
      targetCtx: CanvasRenderingContext2D,
      dstW: number,
      dstH: number
    ) => {
      const scale = Math.max(dstW / Math.max(1, srcW), dstH / Math.max(1, srcH));
      const drawW = srcW * scale;
      const drawH = srcH * scale;
      targetCtx.drawImage(src, (dstW - drawW) / 2, (dstH - drawH) / 2, drawW, drawH);
    };

    // Wait for first decoded frame ready
    video.currentTime = 0;
    await new Promise<void>((resolve) => {
      if (video.readyState >= 2) {
        resolve();
        return;
      }
      const t = setTimeout(resolve, 2000);
      video.oncanplay = () => {
        clearTimeout(t);
        resolve();
      };
    });

    // Forward-only mastering to the FULL safeTargetDuration (e.g. 5s):
    // smoothly slow down short clips (min 0.5x), then gently hold the final frame forward (never reverse/ping-pong!)
    let playbackRate = 1.0;
    if (rawDuration > 0.25 && rawDuration < safeTargetDuration - 0.15) {
      const idealRate = rawDuration / safeTargetDuration;
      playbackRate = Math.max(0.5, Math.min(1.0, idealRate));
    }

    video.playbackRate = playbackRate;
    video.loop = false;

    // Pre-draw frame 0 so the canvas is never blank if playback takes a moment to start
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      drawCoverSource(video, video.videoWidth, video.videoHeight, ctx, outW, outH);
    }
    await video.play().catch(() => {});

    const targetMs = Math.round(safeTargetDuration * 1000);
    let lastGoodFrameDrawn = video.videoWidth > 0 && video.videoHeight > 0;
    const outBlob = await recordCanvasWithFallbackCodecs(
      canvas,
      targetMs,
      30,
      quality,
      () => {
        if (!video.ended && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
          drawCoverSource(video, video.videoWidth, video.videoHeight, ctx, outW, outH);
          lastGoodFrameDrawn = true;
        } else if (!lastGoodFrameDrawn && video.videoWidth > 0 && video.videoHeight > 0) {
          drawCoverSource(video, video.videoWidth, video.videoHeight, ctx, outW, outH);
          lastGoodFrameDrawn = true;
        }
      },
      onProgress,
      85
    );

    video.pause();

    if (outBlob && outBlob.size >= 4000) {
      if (shouldRevokeSource && sourceBlobUrl) {
        URL.revokeObjectURL(sourceBlobUrl);
      }
      onProgress?.(99);
      return URL.createObjectURL(outBlob);
    }

    if (shouldRevokeSource && sourceBlobUrl) {
      shouldRevokeSource = false;
      return sourceBlobUrl;
    }
    return null;
  } catch {
    if (shouldRevokeSource && sourceBlobUrl) {
      shouldRevokeSource = false;
      return sourceBlobUrl;
    }
    return null;
  } finally {
    if (videoEl) {
      try {
        videoEl.pause();
        videoEl.src = '';
        videoEl.remove();
      } catch {}
    }
  }
}

export async function generateMultiKeyframeMotionVideoInBrowser(
  rawPrompt: string,
  targetDuration: VideoDuration,
  aspectRatio: VideoAspectRatio,
  quality: VideoQuality,
  onProgress?: (pct: number) => void
): Promise<string | null> {
  if (
    typeof MediaRecorder === 'undefined' ||
    typeof HTMLCanvasElement === 'undefined' ||
    typeof document.createElement('canvas').captureStream !== 'function'
  ) {
    return null;
  }

  const baseScene = sanitizeRealisticPromptClient(rawPrompt);
  const photoAspect: PhotoAspectRatio =
    aspectRatio === '9:16' ? '9:16' : aspectRatio === '1:1' ? '1:1' : '16:9';
  const [outW, outH] = getTargetVideoDimensions(aspectRatio, quality);

  const sceneCues = [
    `${baseScene}, opening establishing cinema shot, natural motion beginning, crisp 35mm photography`,
    `${baseScene}, dynamic mid-action cinematic frame, natural subject movement and shifting light, crisp 35mm photography`,
    `${baseScene}, atmospheric closing motion frame, cinematic depth of field, crisp 35mm photography`,
  ];

  onProgress?.(48);

  const loadBitmap = (url: string): Promise<HTMLImageElement | null> =>
    new Promise((resolve) => {
      const img = new Image();
      if (!url.startsWith('data:') && !url.startsWith('blob:') && !url.startsWith('/')) {
        img.crossOrigin = 'anonymous';
      }
      const t = setTimeout(() => resolve(null), 12000);
      img.onload = () => {
        clearTimeout(t);
        resolve(img.naturalWidth > 0 ? img : null);
      };
      img.onerror = () => {
        clearTimeout(t);
        resolve(null);
      };
      img.src = url;
    });

  const fetchServerKeyframe = async (cue: string): Promise<HTMLImageElement | null> => {
    try {
      const res = await fetch('/api/generate-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: cue,
          aspectRatio: photoAspect,
          quality: 'hd',
        }),
        signal: AbortSignal.timeout(34000),
      });
      if (!res.ok) return null;
      const j = await res.json().catch(() => null);
      if (typeof j?.imageUrl === 'string' && j.imageUrl) {
        return await loadBitmap(j.imageUrl);
      }
      return null;
    } catch {
      return null;
    }
  };

  // Fetch up to 2 distinct keyframes SEQUENTIALLY (server keyframe handles Colab / HF / Pollinations / Horde reliably)
  const frames: HTMLImageElement[] = [];
  for (let i = 0; i < 2; i++) {
    let img: HTMLImageElement | null = null;
    const srvImg = await fetchServerKeyframe(sceneCues[i]);
    if (srvImg) {
      img = srvImg;
    } else {
      const u = await generatePhotoDirectlyInBrowser(sceneCues[i], photoAspect, i === 0 ? 'hd' : 'standard');
      if (u) {
        img = await loadBitmap(u);
      }
    }
    if (img) {
      frames.push(img);
    }
    onProgress?.(Math.min(79, 55 + (i + 1) * 12));
  }

  if (frames.length === 0) {
    return null;
  }

  onProgress?.(82);

  try {
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const drawMotionFrame = (
      img: HTMLImageElement,
      zoom: number,
      panXRatio: number,
      panYRatio: number,
      alpha: number
    ) => {
      const iw = img.naturalWidth || outW;
      const ih = img.naturalHeight || outH;
      const baseScale = Math.max(outW / iw, outH / ih);
      const drawW = iw * baseScale * zoom;
      const drawH = ih * baseScale * zoom;
      const slackX = Math.max(0, drawW - outW);
      const slackY = Math.max(0, drawH - outH);
      const x = (outW - drawW) / 2 + panXRatio * (slackX * 0.45);
      const y = (outH - drawH) / 2 + panYRatio * (slackY * 0.45);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.drawImage(img, x, y, drawW, drawH);
      ctx.restore();
    };

    const targetMs = Math.min(5, Math.max(1, Number(targetDuration) || 5)) * 1000;
    const outBlob = await recordCanvasWithFallbackCodecs(
      canvas,
      targetMs,
      30,
      quality,
      (elapsedMs) => {
        const tNorm = Math.min(1, Math.max(0, elapsedMs / targetMs));
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, outW, outH);

        if (frames.length === 1) {
          const zoom = 1.04 + 0.08 * tNorm;
          const panX = Math.sin(tNorm * Math.PI) * 0.5;
          const panY = (tNorm - 0.5) * 0.35;
          drawMotionFrame(frames[0], zoom, panX, panY, 1);
          return;
        }

        const scaled = tNorm * (frames.length - 1);
        const idx = Math.min(frames.length - 2, Math.floor(scaled));
        const localT = scaled - idx;
        const smoothMix = localT * localT * (3 - 2 * localT);
        const dir = idx % 2 === 0 ? 1 : -1;

        drawMotionFrame(
          frames[idx],
          1.05 + 0.07 * localT,
          dir * (localT - 0.5) * 0.55,
          (localT - 0.5) * 0.25,
          1
        );
        if (smoothMix > 0.01) {
          drawMotionFrame(
            frames[idx + 1],
            1.05 + 0.07 * (1 - localT),
            -dir * (localT - 0.5) * 0.55,
            (0.5 - localT) * 0.25,
            smoothMix
          );
        }
      },
      onProgress,
      83
    );

    if (!outBlob || outBlob.size < 4000) return null;
    onProgress?.(99);
    return URL.createObjectURL(outBlob);
  } catch {
    return null;
  }
}



