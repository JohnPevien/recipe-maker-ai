import { deepseek } from '@ai-sdk/deepseek';
import { streamObject } from 'ai';
import {
  assertPromptLength,
  checkApiKey,
  checkRateLimit,
  checkSameOrigin,
  MAX_PROMPT_BODY_BYTES,
  readJsonBody,
  toErrorResponse,
} from '@/lib/api-guard';
import { recipeSchema } from '@/lib/recipe-schema';

const MODEL = 'deepseek-chat';

// DeepSeek's json_object mode needs the word "json" in the prompt and does not
// enforce a schema server-side, so spell the shape out and let the SDK validate.
const RECIPE_JSON_SHAPE = `{
  "name": string,
  "description": string,
  "servings": integer,
  "prepMinutes": integer,
  "cookMinutes": integer,
  "difficulty": "easy" | "medium" | "hard",
  "ingredients": [{ "name": string, "amount": string }],
  "steps": [string],
  "tips": [string]
}`;

// `useObject` posts its input verbatim as the JSON body, so the prompt may be a
// bare string or an object with a `prompt` field. Narrow once, then read.
function readPrompt(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw !== null && typeof raw === 'object' && 'prompt' in raw && typeof raw.prompt === 'string') {
    return raw.prompt;
  }
  return '';
}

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
    const prompt = readPrompt(parsed.body).trim();

    if (!prompt) {
      return Response.json({ error: 'Prompt is required' }, { status: 400 });
    }
    assertPromptLength(prompt);

    const result = streamObject({
      model: deepseek(MODEL),
      schema: recipeSchema,
      schemaName: 'Recipe',
      schemaDescription: 'A complete cooking recipe.',
      system: 'You are a professional chef. Reply with a single json object and nothing else.',
      prompt: `Create a detailed recipe for: ${prompt}\n\nReturn json using exactly these keys:\n${RECIPE_JSON_SHAPE}`,
      onError({ error }) {
        console.error('Recipe stream error:', error);
      },
    });
    return result.toTextStreamResponse();

  } catch (error) {
    console.error('Recipe stream error:', error);
    return toErrorResponse(error, 'Recipe API error:');
  }
}
