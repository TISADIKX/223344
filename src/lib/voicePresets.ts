import { VoiceActorId } from '../types';

export interface VoiceActorPreset {
  id: VoiceActorId;
  label: string;
  subtitle: string;
  gender: 'female' | 'male';
  kokoroVoice: string;
  edgeVoice: string;
  browserKeywords: string[];
  defaultBrowserPitch: number;
}

export const VOICE_ACTORS: VoiceActorPreset[] = [
  {
    id: 'am_adam',
    label: 'Adam',
    subtitle: 'Deep & calm US Male',
    gender: 'male',
    kokoroVoice: 'am_adam',
    edgeVoice: 'en-US-AndrewNeural - en-US (Male)',
    browserKeywords: ['mark', 'david', 'guy', 'george', 'ryan', 'google uk english male', 'daniel', 'alex', 'aaron', 'fred', 'arthur', 'andrew', 'adam', 'male'],
    defaultBrowserPitch: 0.72,
  },
];

export function getVoiceActorPreset(id?: string): VoiceActorPreset {
  return VOICE_ACTORS.find((v) => v.id === id) || VOICE_ACTORS[0];
}

export function cleanTextForSpeech(rawText: string): string {
  return (rawText || '')
    .replace(/<thought>[\s\S]*?<\/thought>/gi, ' ')
    .replace(/:::FILE_ARTIFACT:::[\s\S]*?:::END_FILE_ARTIFACT:::/gi, ' ')
    .replace(/:::STEPS:::[\s\S]*?:::END_STEPS:::/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' Code snippet omitted. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_#>~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const FEMALE_VOICE_PATTERN =
  /\b(female|woman|girl|zira|aria|ava|jenny|sonia|samantha|victoria|karen|susan|libby|serena|kate|emma|hazel|heera|kalpana|veena|lekha|tessa|moira|fiona|sara|claire|allison|amelie|alice|anna|catherine|ellen|kathy|melina|monica|nicole|paulina|sangeeta|yuna|cortana)\b|google us english(?!.*male)|google uk english female/i;

export function selectBrowserSpeechVoice(
  voices: SpeechSynthesisVoice[],
  actorId?: string,
  preferBengali?: boolean
): SpeechSynthesisVoice | null {
  if (!voices || voices.length === 0) return null;

  if (preferBengali) {
    const bnVoices = voices.filter((v) => /^bn/i.test(v.lang) || /bengali|bangla/i.test(v.name));
    if (bnVoices.length > 0) {
      return (
        bnVoices.find((v) => /pradeep|bashkar|male/i.test(v.name) && !FEMALE_VOICE_PATTERN.test(v.name)) ||
        bnVoices.find((v) => !FEMALE_VOICE_PATTERN.test(v.name)) ||
        bnVoices[0]
      );
    }
  }

  const preset = getVoiceActorPreset(actorId);
  const englishVoices = voices.filter((v) => /^en/i.test(v.lang));
  const pool = englishVoices.length > 0 ? englishVoices : voices;
  const nonFemalePool = pool.filter((v) => !FEMALE_VOICE_PATTERN.test(v.name));
  const searchPool = nonFemalePool.length > 0 ? nonFemalePool : pool;

  for (const kw of preset.browserKeywords) {
    const match = searchPool.find((v) => v.name.toLowerCase().includes(kw) || v.lang.toLowerCase().includes(kw));
    if (match) return match;
  }

  return nonFemalePool[0] || pool[0] || voices[0] || null;
}
