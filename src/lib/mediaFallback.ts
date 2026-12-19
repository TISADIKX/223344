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
      if (/ZeroGPU quota|exceeded your.*quota|runs limit/i.test(text)) {
        markHfPhotoSpaceCooldown(spaceBaseUrl, 2 * 60 * 1000);
      }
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

  // Race ONLY verified best RUNNING Hugging Face Spaces from the user's own IP
  try {
    return await Promise.any([
      callGradioPhotoInBrowser(
        'https://black-forest-labs-flux-2-klein-9b.hf.space',
        [fullPrompt, [], 'Distilled (4 steps)', seed, true, fluxW, fluxH, 4, 1.0, false],
        '/generate',
        26000
      ).then((u) => {
        if (!u) throw new Error('flux2_9b_empty');
        return u;
      }),
      callGradioPhotoInBrowser(
        'https://black-forest-labs-flux-2-klein-4b.hf.space',
        [fullPrompt, [], 'Distilled (4 steps)', seed, true, fluxW, fluxH, 4, 1.0, false],
        '/infer',
        26000
      ).then((u) => {
        if (!u) throw new Error('flux2_4b_empty');
        return u;
      }),
      callGradioPhotoInBrowser(
        'https://black-forest-labs-flux-1-schnell.hf.space',
        [fullPrompt, seed, true, fluxW, fluxH, fluxSteps],
        '/infer',
        26000
      ).then((u) => {
        if (!u) throw new Error('flux_empty');
        return u;
      }),
      callGradioPhotoInBrowser(
        'https://tongyi-mai-z-image-turbo.hf.space',
        [fullPrompt, zImageRes, seed, 8, 3.0, true, []],
        '/generate',
        26000
      ).then((u) => {
        if (!u) throw new Error('zimage_empty');
        return u;
      }),
      callGradioPhotoInBrowser(
        'https://mrfakename-z-image-turbo.hf.space',
        [fullPrompt, fluxH, fluxW, 9, seed, true],
        '/generate_image',
        26000
      ).then((u) => {
        if (!u) throw new Error('zimage2_empty');
        return u;
      }),
      callGradioPhotoInBrowser(
        'https://linoyts-z-image-turbo-realism.hf.space',
        [fullPrompt, fluxH, fluxW, 10, seed, true],
        '/generate_image',
        26000
      ).then((u) => {
        if (!u) throw new Error('zimage_realism_empty');
        return u;
      }),
      callGradioPhotoInBrowser(
        'https://qwen-qwen-image.hf.space',
        [fullPrompt, seed, true, qwenAr, 4.0, 28, true],
        '/infer',
        26000
      ).then((u) => {
        if (!u) throw new Error('qwen_image_empty');
        return u;
      }),
      callGradioPhotoInBrowser(
        'https://mcp-tools-z-image-turbo.hf.space',
        [fullPrompt, zImageRes, seed, 8, 3.0, true],
        '/generate',
        26000
      ).then((u) => {
        if (!u) throw new Error('zimage3_empty');
        return u;
      }),
      callGradioPhotoInBrowser(
        'https://multimodalart-stable-diffusion-3-5-large-turbox.hf.space',
        [fullPrompt, negPrompt, seed, true, Math.min(1024, fluxW), Math.min(1024, fluxH), 1.5, 8],
        '/infer',
        26000
      ).then((u) => {
        if (!u) throw new Error('sd35_empty');
        return u;
      }),
      callGradioPhotoInBrowser(
        'https://kingnish-sdxl-flash.hf.space',
        [fullPrompt, negPrompt, true, seed, fluxW, fluxH, 3, 8, true],
        '/run',
        26000
      ).then((u) => {
        if (!u) throw new Error('sdxl_flash_empty');
        return u;
      }),
    ]);
  } catch {
    return null;
  }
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

  const makeFileData = (uploadedPath: string, fileName: string) => ({
    path: uploadedPath,
    orig_name: fileName,
    mime_type: sourceMime,
    meta: { _type: 'gradio.FileData' },
  });

  const makeGalleryItem = (uploadedPath: string, fileName: string) => ({
    image: makeFileData(uploadedPath, fileName),
    caption: null,
  });

  const racers: Array<Promise<string>> = [
    callGradioPhotoEditInBrowser(
      'https://black-forest-labs-flux-2-klein-9b.hf.space',
      '/generate',
      sourceBlob,
      sourceMime,
      (uploadedPath, fileName) => [
        editInstruction,
        [makeGalleryItem(uploadedPath, fileName)],
        'Distilled (4 steps)',
        0,
        true,
        1024,
        1024,
        4,
        1.0,
        false,
      ],
      34000
    ).then((u) => {
      if (!u) throw new Error('flux2_9b_edit_empty');
      return u;
    }),
    callGradioPhotoEditInBrowser(
      'https://black-forest-labs-flux-2-klein-4b.hf.space',
      '/infer',
      sourceBlob,
      sourceMime,
      (uploadedPath, fileName) => [
        editInstruction,
        [makeGalleryItem(uploadedPath, fileName)],
        'Distilled (4 steps)',
        0,
        true,
        1024,
        1024,
        4,
        1.0,
        false,
      ],
      30000
    ).then((u) => {
      if (!u) throw new Error('flux2_4b_edit_empty');
      return u;
    }),
    callGradioPhotoEditInBrowser(
      'https://black-forest-labs-flux-1-kontext-dev.hf.space',
      '/infer',
      sourceBlob,
      sourceMime,
      (uploadedPath, fileName) => [
        makeFileData(uploadedPath, fileName),
        editInstruction,
        0,
        true,
        2.5,
        12,
      ],
      34000
    ).then((u) => {
      if (!u) throw new Error('kontext_edit_empty');
      return u;
    }),
    callGradioPhotoEditInBrowser(
      'https://qwen-qwen-image-edit-2511.hf.space',
      '/infer',
      sourceBlob,
      sourceMime,
      (uploadedPath, fileName) => [
        [makeGalleryItem(uploadedPath, fileName)],
        editInstruction,
        0,
        true,
        4.0,
        12,
        1024,
        1024,
        false,
      ],
      34000
    ).then((u) => {
      if (!u) throw new Error('qwen_2511_edit_empty');
      return u;
    }),
    callGradioPhotoEditInBrowser(
      'https://multimodalart-qwen-image-edit-fast.hf.space',
      '/infer',
      sourceBlob,
      sourceMime,
      (uploadedPath, fileName) => [
        makeFileData(uploadedPath, fileName),
        editInstruction,
        0,
        true,
        1,
        4,
        false,
      ],
      24000
    ).then((u) => {
      if (!u) throw new Error('qwen_fast_edit_empty');
      return u;
    }),
    callGradioPhotoEditInBrowser(
      'https://qwen-qwen-image-edit.hf.space',
      '/infer',
      sourceBlob,
      sourceMime,
      (uploadedPath, fileName) => [
        makeFileData(uploadedPath, fileName),
        editInstruction,
        0,
        true,
        4,
        12,
        false,
      ],
      28000
    ).then((u) => {
      if (!u) throw new Error('qwen_edit_empty');
      return u;
    }),
  ];

  try {
    return await Promise.any(racers);
  } catch {
    return null;
  }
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

  // Prefer VP8/VP9 WebM before MP4 because avc1.42E01E (Level 3.0) rejects 720p/1080p on Chrome
  const mimeCandidates = [
    'video/webm;codecs=vp8',
    'video/webm;codecs=vp9',
    'video/webm',
    'video/mp4',
    '',
  ].filter((m) => m === '' || MediaRecorder.isTypeSupported(m));

  const bps = quality === '1080p' ? 5_500_000 : quality === '720p' ? 3_500_000 : 1_800_000;

  for (const mimeType of mimeCandidates) {
    let stream: MediaStream | null = null;
    try {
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

      const recordedPromise = new Promise<Blob>((resolve, reject) => {
        recorder.onstop = () => {
          const outType = (mimeType || recorder.mimeType || 'video/webm').split(';')[0];
          resolve(new Blob(chunks, { type: outType }));
        };
        recorder.onerror = () => reject(new Error('MediaRecorder error'));
      });

      renderAtElapsed(0);
      recorder.start(250);

      const startWall = performance.now();
      await new Promise<void>((resolve) => {
        let timerId: ReturnType<typeof setTimeout> | null = null;
        let rafId = 0;
        let finished = false;

        const finishLoop = () => {
          if (finished) return;
          finished = true;
          if (timerId) clearTimeout(timerId);
          if (rafId) cancelAnimationFrame(rafId);
          resolve();
        };

        const step = () => {
          if (finished) return;
          const elapsed = performance.now() - startWall;
          const clampedElapsed = Math.min(durationMs, Math.max(0, elapsed));
          renderAtElapsed(clampedElapsed);
          const ratio = durationMs > 0 ? clampedElapsed / durationMs : 1;
          onProgress?.(Math.min(99, Math.round(progressStart + ratio * (99 - progressStart))));
          if (elapsed >= durationMs) {
            finishLoop();
            return;
          }
          rafId = requestAnimationFrame(step);
        };

        // Heartbeat fallback timer in case background throttling pauses requestAnimationFrame
        const bgTick = () => {
          if (finished) return;
          const elapsed = performance.now() - startWall;
          if (elapsed >= durationMs) {
            renderAtElapsed(durationMs);
            finishLoop();
            return;
          }
          timerId = setTimeout(bgTick, 120);
        };

        rafId = requestAnimationFrame(step);
        timerId = setTimeout(bgTick, 120);
      });

      if (recorder.state !== 'inactive') {
        recorder.stop();
      }

      const outBlob = await recordedPromise;
      stream.getTracks().forEach((t) => t.stop());

      if (outBlob.size >= 4000) {
        return outBlob;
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
  let shouldRevokeSource = false;
  let videoEl: HTMLVideoElement | null = null;

  try {
    if (videoUrl.startsWith('blob:') || videoUrl.startsWith('data:')) {
      sourceBlobUrl = videoUrl;
    } else {
      const res = await fetch(videoUrl, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (blob.size < 4000) return null;
      sourceBlobUrl = URL.createObjectURL(blob);
      shouldRevokeSource = true;
    }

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

    const safeTargetDuration = Math.min(5, Math.max(1, Number(targetDuration) || 5));
    const rawDuration = Number.isFinite(video.duration) && video.duration > 0.2 ? video.duration : 0;
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    const [outW, outH] = getTargetVideoDimensions(aspectRatio, quality);
    const targetRatio = outW / outH;
    const actualRatio = vw > 0 && vh > 0 ? vw / vh : targetRatio;
    const durationWithinLimit = rawDuration > 0 && rawDuration <= safeTargetDuration + 0.35;
    const durationMatches = rawDuration > 0 && Math.abs(rawDuration - safeTargetDuration) <= 0.45;
    const aspectMatches = Math.abs(actualRatio - targetRatio) <= 0.06;
    const qualityMatches = vw >= outW * 0.9 && vh >= outH * 0.9;

    // Return immediately when server already mastered a valid forward-only <= 5s clip, or specs match
    if ((serverMastered && durationWithinLimit) || (durationMatches && aspectMatches && qualityMatches)) {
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

    // Forward-only playback: never reverse or ping-pong frames. Gently slow down short clips (min 0.5x) up to safeTargetDuration (max 5s).
    let playbackRate = 1.0;
    let finalDurationSec = safeTargetDuration;
    if (rawDuration > 0.25 && rawDuration < safeTargetDuration - 0.15) {
      const idealRate = rawDuration / safeTargetDuration;
      playbackRate = Math.max(0.5, Math.min(1.0, idealRate));
      finalDurationSec = Math.min(safeTargetDuration, rawDuration / playbackRate);
    }

    video.playbackRate = playbackRate;
    video.loop = false;
    await video.play().catch(() => {});

    const targetMs = Math.round(finalDurationSec * 1000);
    const outBlob = await recordCanvasWithFallbackCodecs(
      canvas,
      targetMs,
      30,
      quality,
      () => {
        const srcW = video.videoWidth || outW;
        const srcH = video.videoHeight || outH;
        drawCoverSource(video, srcW, srcH, ctx, outW, outH);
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

  // Fetch up to 3 distinct keyframes from direct browser HF Spaces + server HF endpoints
  const framePromises: Array<Promise<HTMLImageElement | null>> = [
    Promise.race([
      generatePhotoDirectlyInBrowser(sceneCues[0], photoAspect, 'hd').then((u) =>
        u ? loadBitmap(u) : null
      ),
      new Promise<null>((r) => setTimeout(() => r(null), 32000)),
    ]),
    Promise.race([
      fetchServerKeyframe(sceneCues[1]),
      new Promise<null>((r) => setTimeout(() => r(null), 36000)),
    ]),
    Promise.race([
      fetchServerKeyframe(sceneCues[2]),
      new Promise<null>((r) => setTimeout(() => r(null), 36000)),
    ]),
  ];

  let completedCount = 0;
  const loadedFramesRaw = await Promise.all(
    framePromises.map((p) =>
      p.then((img) => {
        completedCount += 1;
        onProgress?.(Math.min(79, 52 + completedCount * 9));
        return img;
      })
    )
  );

  let frames = loadedFramesRaw.filter((img): img is HTMLImageElement => Boolean(img));

  // Last-resort single retry via Hugging Face Spaces if all 3 timed out simultaneously on weak network
  if (frames.length === 0) {
    const retryImg = await fetchServerKeyframe(sceneCues[0]);
    if (retryImg) {
      frames = [retryImg];
    } else {
      const hfRetryUrl = await generatePhotoDirectlyInBrowser(sceneCues[0], photoAspect, 'standard');
      if (hfRetryUrl) {
        const hfImg = await loadBitmap(hfRetryUrl);
        if (hfImg) frames = [hfImg];
      }
    }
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


