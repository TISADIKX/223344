export type ChatMode = 'chat' | 'photo' | 'video';

export interface AttachedMedia {
  id: string;
  file: File;
  name: string;
  mimeType: string;
  type: 'image' | 'video' | 'audio';
  previewUrl: string;
  base64Data: string;
  aspectRatio?: PhotoAspectRatio;
  frames?: Array<{ data: string; mimeType: string; timeSec: number }>;
  durationSec?: number;
}

export interface RecordedVoice {
  id: string;
  blobUrl: string;
  dataUri: string;
  base64Data: string;
  mimeType: string;
  durationSeconds: number;
  speechTranscript?: string;
}

export interface MessageAttachment {
  name: string;
  type: 'image' | 'video' | 'audio';
  previewUrl: string;
  durationSeconds?: number;
}

export type PhotoAspectRatio = '1:1' | '16:9' | '9:16' | '4:3' | '3:4';
export type PhotoQuality = 'standard' | 'hd' | 'ultra';

export type VideoAspectRatio = '16:9' | '9:16' | '1:1';
export type VideoDuration = 3 | 5;
export type VideoQuality = '480p' | '720p' | '1080p';

export type AspectRatio = PhotoAspectRatio;

export type VoiceActorId =
  | 'af_heart'
  | 'af_bella'
  | 'af_nova'
  | 'am_adam'
  | 'am_michael'
  | 'bf_emma'
  | 'bm_george';

export interface GenerationSettings {
  photoQuality: PhotoQuality;
  photoAspectRatio: PhotoAspectRatio;
  videoDuration: VideoDuration;
  videoAspectRatio: VideoAspectRatio;
  videoQuality: VideoQuality;
  voiceActor: VoiceActorId;
  voiceVolume: number;
  voiceRate: number;
  voicePitch: number;
  voiceAutoListen: boolean;
  colabGpuUrl?: string;
}

export interface GeneratedPhoto {
  url: string;
  prompt: string;
  aspectRatio?: PhotoAspectRatio;
  quality?: PhotoQuality;
  model?: string;
  provider?: string;
}

export interface GeneratedVideo {
  url: string;
  prompt: string;
  duration?: number;
  aspectRatio?: VideoAspectRatio;
  quality?: VideoQuality;
  model?: string;
  provider?: string;
}

export interface GeneratedFileEntry {
  path: string;
  content: string;
}

export interface GeneratedFileArtifact {
  id: string;
  title: string;
  filename: string;
  format: string;
  mimeType: string;
  content?: string;
  files?: GeneratedFileEntry[];
}

export interface Message {
  role: 'user' | 'assistant';
  content: string;
  voiceTranscript?: string;
  attachments?: MessageAttachment[];
  generatedPhoto?: GeneratedPhoto;
  generatedVideo?: GeneratedVideo;
  generatedFiles?: GeneratedFileArtifact[];
  thought?: string;
  steps?: string[];
  stepSummary?: string;
  feedback?: 'up' | 'down' | null;
}

export interface UserAccount {
  uid?: string;
  name: string;
  email: string;
  avatarUrl?: string;
}

export interface UserTokenAllowance {
  usedTokens: number;
  limitTokens: number;
  resetAt: number;
}

export interface ChatSession {
  id: string;
  userId?: string;
  title: string;
  messages: Message[];
  createdAt: number;
  updatedAt: number;
  chatMode?: ChatMode;
}
