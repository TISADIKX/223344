import { handleLiveVoiceStatusRequest } from './_lib/ai-core.js';
import { type ApiRequest, type ApiResponse, getHeaderValue, sendJson } from './_lib/http.js';

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  try {
    const result = await handleLiveVoiceStatusRequest({
      clientHfToken: getHeaderValue(req, 'x-hf-token'),
    });
    sendJson(res, result.status, result.body);
  } catch {
    sendJson(res, 200, {
      hfRouterAvailable: false,
      hfModel: 'Qwen/Qwen3-235B-A22B-Instruct-2507',
      geminiLiveAvailable: true,
      geminiLiveWsAvailable: false,
      status: 'fallback',
    });
  }
}
