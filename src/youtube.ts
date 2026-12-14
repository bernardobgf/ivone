// Acha um video no YouTube para tocar direto ("toca o video do gato").
// Usa a YouTube Data API v3 (search.list) se YOUTUBE_API_KEY estiver no
// .env; sem chave, o robo abre a tela de busca do YouTube na TV.

import { logger } from "./log.js";

const log = logger("YOUTUBE");

export type Video = { id: string; title: string };

export function youtubeApiEnabled(): boolean {
  return !!process.env.YOUTUBE_API_KEY;
}

export async function findVideo(query: string): Promise<Video | null> {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key || !query.trim()) return null;

  const url = new URL("https://www.googleapis.com/youtube/v3/search");
  url.search = new URLSearchParams({
    part: "snippet",
    type: "video",
    maxResults: "1",
    regionCode: "BR",
    relevanceLanguage: "pt",
    safeSearch: "moderate",
    q: query,
    key,
  }).toString();

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) {
      log.warn("Busca no YouTube falhou", { status: res.status });
      return null;
    }
    const data = (await res.json()) as {
      items?: { id?: { videoId?: string }; snippet?: { title?: string } }[];
    };
    const item = data.items?.find((i) => i.id?.videoId);
    return item ? { id: item.id!.videoId!, title: item.snippet?.title ?? query } : null;
  } catch (error) {
    log.warn("Busca no YouTube falhou", { erro: error });
    return null;
  }
}
