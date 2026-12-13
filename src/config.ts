import 'dotenv/config';
import { z } from 'zod';
export const env=z.object({PORT:z.coerce.number().int().min(1).max(65535).default(3000),HOST:z.string().default('0.0.0.0'),ROBOT_TOKEN:z.string().min(32).refine(v=>!v.startsWith('replace-with')),GROQ_API_KEY:z.string().default(''),GROQ_CHAT_MODEL:z.string().default('llama-3.1-8b-instant'),GROQ_STT_MODEL:z.string().default('whisper-large-v3-turbo'),FIRE_TV_ADDRESS:z.string().default(''),ADB_PATH:z.string().default('adb'),VAD_THRESHOLD:z.coerce.number().min(1).max(32767).default(500)}).parse(process.env);
