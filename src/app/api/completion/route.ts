import { deepseek } from '@ai-sdk/deepseek';
import { streamText } from 'ai';
import {
  assertPromptLength,
  checkApiKey,
  checkRateLimit,
  checkSameOrigin,
  MAX_PROMPT_BODY_BYTES,
  readJsonBody,
  toErrorResponse,
} from '@/lib/api-guard';

const MODEL = 'deepseek-chat';

export async function POST(request: Request): Promise<Response> {
  try {
    const originError = checkSameOrigin(request);
    if (originError) return originError;

    const keyError = checkApiKey();
    if (keyError) return keyError;

    const rateLimited = checkRateLimit(request);
    if (rateLimited) return rateLimited;

    const parsed = await readJsonBody(request, MAX_PROMPT_BODY_BYTES);
    if ('error' in parsed) return parsed.error;
    const { prompt } = (parsed.body ?? {}) as { prompt?: string };

    if (!prompt?.trim()) {
      return Response.json({ error: 'Prompt is required' }, { status: 400 });
    }
    const trimmedPrompt = prompt.trim();
    assertPromptLength(trimmedPrompt);

    const result = streamText({
      model: deepseek(MODEL),
      system:
        'You are a concise chef. Reply with one short paragraph (max 3 sentences) of serving suggestions: pairings, sides, or drinks.',
      prompt: trimmedPrompt,
    });

    return result.toUIMessageStreamResponse();
  } catch (error) {
    return toErrorResponse(error, 'Completion API error:');
  }
}
