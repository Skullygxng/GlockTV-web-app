import type { MediaItem } from './media';
import type { PlaybackServer } from './playback';

export const PLAYBACK_SLOW_MS = 8_000;
/*
 * How long a server that has not answered at all gets before the player moves
 * to the next one by itself. It is deliberately generous: a phone on a weak
 * connection can take a while to load a provider's page, and failing over a
 * frame that was about to come up is worse than waiting a few more seconds.
 * Once the page has loaded, the timer stands down and the slow notice offers
 * the next server instead.
 */
export const PLAYBACK_FALLBACK_MS = 20_000;
export const PARTY_PLAYBACK_FALLBACK_MS = 22_000;
/*
 * How long a player may sit "ready" with its clock not moving before the
 * viewer is offered another server. Ready only means the provider's player
 * loaded; a provider that cannot find the title still reports it, then spins.
 */
export const PLAYBACK_STALL_MS = 15_000;

export type PlaybackHealthState = 'loading' | 'slow' | 'ready' | 'unavailable';

export function serversForMedia(servers: PlaybackServer[], mediaType: MediaItem['mediaType']) {
  const key = mediaType === 'movie' ? 'movieUrlTemplate' : 'tvUrlTemplate';
  return servers.filter((server) => Boolean(server[key]?.trim()));
}

export function nextPlaybackServerId(
  servers: PlaybackServer[],
  mediaType: MediaItem['mediaType'],
  currentId: string,
  attemptedIds: Iterable<string>,
) {
  const compatible = serversForMedia(servers, mediaType);
  const attempted = new Set(attemptedIds);
  attempted.add(currentId);
  return compatible.find((server) => !attempted.has(server.id))?.id ?? null;
}

export function playbackSessionExhausted(
  servers: PlaybackServer[],
  mediaType: MediaItem['mediaType'],
  attemptedIds: Iterable<string>,
) {
  const compatible = serversForMedia(servers, mediaType);
  if (!compatible.length) return true;
  const attempted = new Set(attemptedIds);
  return compatible.every((server) => attempted.has(server.id));
}

export function providerEmitsPlaybackSignal(server?: PlaybackServer | null) {
  return server?.commandMode === 'cinesrc' || server?.commandMode === 'vidzen';
}

export function providerAllowsAutomaticFailover(server?: PlaybackServer | null) {
  return providerEmitsPlaybackSignal(server);
}

export function isProviderPlaybackSignal(raw: unknown) {
  try {
    const payload = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!payload || typeof payload !== 'object') return false;
    const message = payload as {
      type?: unknown;
      event?: unknown;
      data?: { event?: unknown };
    };
    if (typeof message.type === 'string' && message.type.startsWith('cinesrc:')) {
      return ['ready', 'play', 'pause', 'seeked', 'timeupdate', 'ended'].includes(message.type.slice('cinesrc:'.length));
    }
    const eventName = message.type === 'mplayer' ? message.event : message.data?.event;
    return (message.type === 'PLAYER_EVENT' || message.type === 'mplayer')
      && ['ready', 'play', 'pause', 'seeked', 'timeupdate', 'ended'].includes(String(eventName));
  } catch {
    return false;
  }
}
