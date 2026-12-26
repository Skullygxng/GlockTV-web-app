import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { Check, ChevronDown, Film, LoaderCircle, PictureInPicture2, RotateCw, ShieldCheck, VolumeX, X } from 'lucide-react';
import { imageUrl, type MediaItem } from '../lib/media';
import { buildPlaybackUrl, canResumePlaybackServer, getDefaultPlaybackServerId, getPlaybackServers, type PlaybackConfig } from '../lib/playback';
import { useDialogBehavior } from '../hooks/useDialogBehavior';
import {
  PLAYBACK_FALLBACK_MS,
  PLAYBACK_SLOW_MS,
  PLAYBACK_STALL_MS,
  isProviderPlaybackSignal,
  nextPlaybackServerId,
  providerAllowsAutomaticFailover,
} from '../lib/playbackRecovery';
import { parsePlaybackProgressEvent } from '../lib/playbackProgress';
import {
  CINESRC_ORIGIN,
  cineSrcEventName,
  mutedAutostartCommands,
  needsMutedAutostart,
  unmuteCommand,
} from '../lib/playbackAutostart';
import { useWatchProgress } from './WatchProgressProvider';
import { formatProgressPosition, isProgressComplete, isResumable } from '../lib/watchProgress';
import type { TitleContext, TmdbClient } from '../lib/tmdb';
import { EpisodeBrowser } from './EpisodeBrowser';
import '../playback.css';
import { site } from '../config/site';
import { isHomeScreenApp, safariHandOffUrl } from '../lib/liveTvLink';

interface PlaybackModalProps {
  item: MediaItem;
  config: PlaybackConfig;
  client: TmdbClient;
  /* Where to open a series. Omitted everywhere except a resume, which knows
     the real episode the viewer stopped on. */
  initialSeason?: number;
  initialEpisode?: number;
  onClose: () => void;
  onSelect?: (item: MediaItem) => void;
}

type PlayerState = 'loading' | 'loaded' | 'slow' | 'unavailable';

/*
 * How long the resumed-from notice stays up.
 *
 * It has to go away on its own. The player's controls belong to the provider
 * and sit inside the iframe, so anything GlockTV draws over the frame is
 * potentially covering a control it cannot see - which is exactly the thing
 * this codebase refuses to do with an ad, and the same rule applies to its own
 * chrome.
 */
export const RESUME_NOTICE_MS = 8_000;

/* A season or episode of 0 is the movie sentinel, not a real episode. */
function positiveOr(value: number | undefined, fallback: number) {
  return Number.isInteger(value) && (value ?? 0) > 0 ? value! : fallback;
}

export function PlaybackModal({
  item,
  config,
  client,
  initialSeason,
  initialEpisode,
  onClose,
  onSelect,
}: PlaybackModalProps) {
  const servers = useMemo(() => getPlaybackServers(config), [config]);
  const compatibleServers = useMemo(() => servers.filter((server) => (
    item.mediaType === 'movie'
      ? Boolean(server.movieUrlTemplate?.trim())
      : Boolean(server.tvUrlTemplate?.trim())
  )), [item.mediaType, servers]);
  const progress = useWatchProgress();

  /*
   * The resume point, taken once when the player opens.
   *
   * Deliberately not reactive: cloud history can finish loading a moment after
   * the player mounts, and seeking somebody who has already started watching is
   * worse than resuming from the slightly older position this device already
   * knew. A finished title returns nothing, so watching it again starts at the
   * beginning rather than at the credits.
   */
  const savedFor = useCallback((seasonNumber: number, episodeNumber: number) => {
    const entry = progress.entryFor(item, seasonNumber, episodeNumber);
    return isResumable(entry) ? entry : null;
  }, [progress, item.id, item.mediaType]);

  const initialProgress = useMemo(
    () => savedFor(positiveOr(initialSeason, 1), positiveOr(initialEpisode, 1)),
    /* Once per title. savedFor changes identity whenever any entry does. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [item.id, item.mediaType],
  );
  const initialSavedServer = compatibleServers.find((server) => server.id === initialProgress?.providerId);
  const canResumeInitialProgress = canResumePlaybackServer(initialSavedServer, item.mediaType);
  const [season, setSeason] = useState(() => positiveOr(initialSeason, 1));
  const [episode, setEpisode] = useState(() => positiveOr(initialEpisode, 1));
  const [serverId, setServerId] = useState(() => canResumeInitialProgress
    ? initialSavedServer!.id
    : getDefaultPlaybackServerId(compatibleServers, item.mediaType));
  const [resumeAt, setResumeAt] = useState(() => canResumeInitialProgress ? initialProgress?.positionSeconds ?? 0 : 0);
  /*
   * What we resumed from, so the viewer is told rather than silently moved.
   * Cleared the moment they start over, change episode or change server.
   */
  const [resumedFrom, setResumedFrom] = useState(() => (
    canResumeInitialProgress ? initialProgress?.positionSeconds ?? 0 : 0
  ));
  const [nextEpisode, setNextEpisode] = useState<{ season: number; episode: number } | null>(null);
  /* Bumped when the provider says this episode finished, so the next-episode
     lookup runs again rather than once per episode. */
  const [finishedRevision, setFinishedRevision] = useState(0);
  const [serverOpen, setServerOpen] = useState(false);
  const [playerRevision, setPlayerRevision] = useState(0);
  const [playerState, setPlayerState] = useState<PlayerState>('loading');
  /*
   * The provider said it was ready but its clock has not moved. CineSrc
   * reports "ready" as soon as its own player has loaded - including for a
   * title it then cannot find, where it spins forever - and "ready" is what
   * stands the loading timers down. So readiness alone is not playback: only
   * a position that actually advances is.
   */
  const [stalled, setStalled] = useState(false);
  const stallTimer = useRef<number | null>(null);
  const firstObservedTime = useRef<number | null>(null);
  const playbackAdvanced = useRef(false);
  const [context, setContext] = useState<TitleContext | null>(null);
  const iframe = useRef<HTMLIFrameElement>(null);
  /*
   * Muted autostart bookkeeping (see lib/playbackAutostart). Refs, not state,
   * because the message listener reads them at the moment an event lands and
   * must never see a stale copy - a stale "not yet sent" would re-mute a
   * viewer who had already turned the sound on.
   */
  const autostartSent = useRef(false);
  const providerStartedItself = useRef(false);
  /*
   * Whether GlockTV muted this frame. Deliberately NOT cleared on a timer:
   * a notice that hides itself after a few seconds left viewers with a silent
   * video and nothing on screen explaining why. It stays until they act on it
   * or the frame is replaced.
   */
  const [startedMuted, setStartedMuted] = useState(false);
  /* Set once they tap "Turn sound on" - drives a short follow-up line saying
     where sound can always be turned on if the tap was not honoured. */
  const [unmuteTried, setUnmuteTried] = useState(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const playerReady = useRef(false);
  /*
   * The provider's page has answered: it fired load, or it has posted
   * something. That is not playback - the player inside may still be booting -
   * but it does mean the server is there, so it is never failed over on a timer.
   */
  const providerPageAlive = useRef(false);
  /*
   * The viewer picked this server by hand, or asked to retry it. A server
   * somebody chose is never taken away from them by the slow-server timer.
   */
  const userPickedServer = useRef(false);
  const attemptedServers = useRef(new Set<string>());
  /* The server a position was observed on, read by record() without making it
     depend on the state value and re-subscribe the message listener. */
  const serverIdRef = useRef(serverId);
  const progressPosition = useRef(canResumeInitialProgress ? initialProgress?.positionSeconds ?? 0 : 0);
  const progressDuration = useRef(canResumeInitialProgress ? initialProgress?.durationSeconds : undefined);
  const playbackUrl = buildPlaybackUrl(item, config, { season, episode, startAt: resumeAt }, serverId);
  const activeServer = compatibleServers.find((server) => server.id === serverId) ?? compatibleServers[0];
  const playerName = item.mediaType === 'movie' ? 'Movie player' : 'TV player';

  /*
   * Every observed position leaves through here, so the local store and the
   * cloud can never be told two different things. flush is for the moments the
   * position matters most - pausing, finishing, changing episode, closing -
   * where waiting out the throttle could lose it.
   */
  const record = useCallback((flush = false) => {
    if (!Number.isFinite(progressPosition.current)) return;
    progress.recordProgress({
      subject: item,
      positionSeconds: progressPosition.current,
      durationSeconds: progressDuration.current,
      providerId: serverIdRef.current,
      seasonNumber: season,
      episodeNumber: episode,
      flush,
    });
  }, [progress, item, season, episode]);

  /*
   * The message listener reads this rather than closing over record directly.
   * record's identity changes with every position it reports, and a listener
   * that depends on it would tear down and re-add itself several times a
   * second for the whole of a film.
   */
  const recordRef = useRef(record);
  useEffect(() => { recordRef.current = record; }, [record]);

  /*
   * Start over is a real restart, not a seek: the position is zeroed and
   * recorded before the frame reloads, so leaving now does not put the old
   * resume point back the next time this title is opened.
   */
  const startOver = () => {
    progressPosition.current = 0;
    record(true);
    setResumeAt(0);
    setResumedFrom(0);
    setNextEpisode(null);
    setPlayerRevision((revision) => revision + 1);
  };

  /*
   * Retry means "unstick this player", not "start over somewhere else". It
   * used to jump back to the default server and reload from wherever this
   * session began, so a viewer an hour into a film lost their place and their
   * chosen server with one tap. It now saves the current position first and
   * reloads the same server there - exactly what choosing a server already
   * did - falling back to the start only where that server cannot resume.
   */
  const retry = () => {
    /*
     * One exception, and it is deliberate: once every server has failed,
     * staying on the last one tried would just fail again, so retrying after
     * "Provider unavailable" starts from the first server.
     */
    const everyServerFailed = playerState === 'unavailable';
    const targetId = everyServerFailed
      ? getDefaultPlaybackServerId(compatibleServers, item.mediaType)
      : serverId;
    attemptedServers.current = new Set();
    /* Holding the server they are on, the viewer has said which one they want;
       after every server has failed, retrying starts over from the default. */
    userPickedServer.current = !everyServerFailed;
    playerReady.current = false;
    setPlayerState('loading');
    const target = compatibleServers.find((server) => server.id === targetId);
    const canResume = target ? canResumePlaybackServer(target, item.mediaType) : false;
    record(true);
    serverIdRef.current = targetId;
    setResumeAt(canResume ? progressPosition.current : 0);
    setResumedFrom(canResume ? progressPosition.current : 0);
    setServerId(targetId);
    setPlayerRevision((revision) => revision + 1);
  };

  const selectServer = (nextId: string) => {
    const nextServer = compatibleServers.find((server) => server.id === nextId);
    if (!nextServer) return;

    userPickedServer.current = true;
    const canResumeNext = canResumePlaybackServer(nextServer, item.mediaType);
    serverIdRef.current = nextId;
    record(true);

    setResumeAt(canResumeNext ? progressPosition.current : 0);
    setResumedFrom(canResumeNext ? progressPosition.current : 0);
    setServerId(nextId);
    setServerOpen(false);
    setPlayerRevision((revision) => revision + 1);
  };

  /* The server "Next server" would move to, named so the offer is concrete. */
  const nextServerLabel = (() => {
    if (compatibleServers.length < 2) return '';
    const index = Math.max(0, compatibleServers.findIndex((server) => server.id === serverId));
    return compatibleServers[(index + 1) % compatibleServers.length].label;
  })();

  const nextServer = () => {
    if (compatibleServers.length < 2) {
      retry();
      return;
    }
    const index = Math.max(0, compatibleServers.findIndex((server) => server.id === serverId));
    selectServer(compatibleServers[(index + 1) % compatibleServers.length].id);
  };

  const selectEpisode = (nextSeason: number, nextEpisode: number) => {
    /* The episode being left is the one whose position is about to be
       overwritten in the refs, so it is sent before they move. */
    record(true);

    const saved = savedFor(nextSeason, nextEpisode);
    const savedServer = compatibleServers.find((server) => server.id === saved?.providerId);
    const canResumeSaved = canResumePlaybackServer(savedServer, item.mediaType);
    const resumePoint = canResumeSaved ? saved?.positionSeconds ?? 0 : 0;
    setSeason(nextSeason);
    setEpisode(nextEpisode);
    setNextEpisode(null);
    const nextServerId = canResumeSaved
      ? savedServer!.id
      : getDefaultPlaybackServerId(compatibleServers, item.mediaType);
    serverIdRef.current = nextServerId;
    setServerId(nextServerId);
    setResumeAt(resumePoint);
    setResumedFrom(resumePoint);
    progressPosition.current = resumePoint;
    progressDuration.current = canResumeSaved ? saved?.durationSeconds : undefined;
    setPlayerRevision((revision) => revision + 1);
  };

  useEffect(() => {
    const saved = savedFor(season, episode);
    const savedServer = compatibleServers.find((server) => server.id === saved?.providerId);
    const canResumeSaved = canResumePlaybackServer(savedServer, item.mediaType);
    const resumePoint = canResumeSaved ? saved?.positionSeconds ?? 0 : 0;
    const nextServerId = canResumeSaved
      ? savedServer!.id
      : getDefaultPlaybackServerId(compatibleServers, item.mediaType);
    serverIdRef.current = nextServerId;
    setServerId(nextServerId);
    setResumeAt(resumePoint);
    setResumedFrom(resumePoint);
    progressPosition.current = resumePoint;
    progressDuration.current = canResumeSaved ? saved?.durationSeconds : undefined;
    attemptedServers.current = new Set();
    /* A new episode is a fresh load: which server the viewer picked for the
       last one says nothing about this one. */
    userPickedServer.current = false;
    playerReady.current = false;
    // savedFor is intentionally excluded: it changes identity on every recorded
    // position, and re-running this mid-playback would reset the player.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compatibleServers, episode, item.id, item.mediaType, season]);

  useEffect(() => { serverIdRef.current = serverId; }, [serverId]);

  /*
   * Every new frame - a retry, a server switch, a new episode - starts unmuted
   * again, so the autostart has to be allowed to happen again for it. This is
   * also what keeps "once" meaning once per frame rather than once ever.
   */
  useEffect(() => {
    autostartSent.current = false;
    providerStartedItself.current = false;
    setStartedMuted(false);
    setUnmuteTried(false);
  }, [playbackUrl, playerRevision]);

  /* The follow-up line is advice, not state, so it may go away on its own. */
  useEffect(() => {
    if (!unmuteTried) return;
    const timer = window.setTimeout(() => setUnmuteTried(false), RESUME_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [unmuteTried]);

  /*
   * The inverse of the autostart mute, addressed the same way: to CineSrc's
   * origin only, never '*', so a frame navigated elsewhere receives nothing.
   */
  const turnSoundOn = () => {
    iframe.current?.contentWindow?.postMessage(unmuteCommand(), CINESRC_ORIGIN);
    setStartedMuted(false);
    setUnmuteTried(true);
  };

  const homeScreenApp = isHomeScreenApp();
  /* A real anchor through the `x-safari-` scheme — the one reliable way for a
     standalone iOS web app to hand a URL to real Safari (iOS 17+). The URL
     already carries this title, season and episode (?watch=...), so Safari
     lands on the same playback; the position is flushed on tap so Safari
     resumes where the viewer left off. */

  /* Say it, then get out of the way. Clearing the notice does not touch
     resumeAt, so the playback offset itself is unaffected. */
  useEffect(() => {
    if (resumedFrom <= 0) return;
    const timer = window.setTimeout(() => setResumedFrom(0), RESUME_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [resumedFrom, playerRevision]);

  useEffect(() => {
    if (!compatibleServers.length) return;
    if (compatibleServers.some((server) => server.id === serverId)) return;
    setServerId(getDefaultPlaybackServerId(compatibleServers, item.mediaType));
    setResumeAt(0);
  }, [compatibleServers, item.mediaType, serverId]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframe.current?.contentWindow) return;
      if (activeServer?.commandMode === 'cinesrc' && event.origin !== 'https://cinesrc.st') return;
      /* Anything the provider's own page says proves the server answered. */
      providerPageAlive.current = true;

      if (activeServer?.commandMode === 'cinesrc') {
        const name = cineSrcEventName(event.data);
        /* Started by itself - autoplay worked, or the viewer pressed play.
           Either way there is nothing to rescue, and muting now would only
           take their sound away. */
        if (name === 'play') providerStartedItself.current = true;
        /* Ready starts the clock on "is anything actually playing?". */
        if (name === 'ready' && stallTimer.current === null && !playbackAdvanced.current) {
          stallTimer.current = window.setTimeout(() => {
            if (!playbackAdvanced.current) setStalled(true);
          }, PLAYBACK_STALL_MS);
        }
        /* A pause is the viewer (or the player) in control: not a stall. */
        if (name === 'pause') {
          if (stallTimer.current !== null) window.clearTimeout(stallTimer.current);
          stallTimer.current = null;
          playbackAdvanced.current = true;
          setStalled(false);
        }
        if (
          name === 'ready'
          && !autostartSent.current
          && !providerStartedItself.current
          && needsMutedAutostart(typeof navigator === 'undefined' ? null : navigator)
        ) {
          autostartSent.current = true;
          const receiver = iframe.current?.contentWindow;
          /* Addressed to CineSrc's origin, never '*': if the frame has been
             navigated somewhere else, the command is simply not delivered. */
          for (const command of mutedAutostartCommands()) {
            receiver?.postMessage(command, CINESRC_ORIGIN);
          }
          setStartedMuted(true);
        }
      }
      if (isProviderPlaybackSignal(event.data)) {
        playerReady.current = true;
        setPlayerState('loaded');
      }
      const observed = parsePlaybackProgressEvent(event.data);
      if (!observed) return;
      if (observed.currentTime !== null) {
        progressPosition.current = observed.currentTime;
        /* Playing means the position moves, not merely that one was reported -
           a stuck player can report the same second over and over. */
        if (firstObservedTime.current === null) {
          firstObservedTime.current = observed.currentTime;
        } else if (!playbackAdvanced.current && Math.abs(observed.currentTime - firstObservedTime.current) >= 1) {
          playbackAdvanced.current = true;
          if (stallTimer.current !== null) window.clearTimeout(stallTimer.current);
          stallTimer.current = null;
          setStalled(false);
        }
      }
      if (observed.duration) progressDuration.current = observed.duration;

      /*
       * An explicit ended is the provider telling us the title is over, which
       * counts as finished whatever the numbers say - some players stop
       * reporting a few seconds short of their own duration.
       */
      const finished = observed.event === 'ended'
        || isProgressComplete(progressPosition.current, progressDuration.current);
      if (observed.event === 'ended' && progressDuration.current) {
        progressPosition.current = progressDuration.current;
      }

      /* Pausing and finishing are the two positions worth not losing. */
      recordRef.current(observed.event === 'pause' || finished);
      if (finished) setFinishedRevision((value) => value + 1);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [activeServer?.commandMode]);

  /*
   * Offer the next episode, but only one that actually exists.
   *
   * The season guide is the same real TMDB data the episode browser lists, so
   * an offer is never made for an episode number this series does not have -
   * no arithmetic on an assumed episode count, and nothing offered at all for
   * a client that cannot answer. It is an offer rather than an auto-advance:
   * these are third-party iframes, and quietly loading the next episode over
   * somebody who has stopped watching is worse than a button.
   */
  useEffect(() => {
    if (item.mediaType !== 'tv' || !finishedRevision || !client.getTvSeason) {
      return;
    }
    let cancelled = false;
    const wantedSeason = season;
    const wantedEpisode = episode + 1;

    client.getTvSeason(item.id, wantedSeason)
      .then((episodes) => {
        if (cancelled) return;
        const exists = episodes.some((candidate) => candidate.episodeNumber === wantedEpisode);
        if (exists) setNextEpisode({ season: wantedSeason, episode: wantedEpisode });
      })
      .catch(() => undefined);

    return () => { cancelled = true; };
  }, [client, episode, finishedRevision, item.id, item.mediaType, season]);

  /* Whatever is still queued when the player closes is the last thing observed,
     so it is the position most worth keeping. */
  useEffect(() => () => { void progress.flushProgress(); }, [progress.flushProgress]);

  useEffect(() => {
    let cancelled = false;
    setContext(null);
    client.getTitleContext(item)
      .then((result) => { if (!cancelled) setContext(result); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [client, item.id, item.mediaType]);

  useEffect(() => {
    if (!playbackUrl) return;

    playerReady.current = false;
    providerPageAlive.current = false;
    setPlayerState('loading');
    setStalled(false);
    playbackAdvanced.current = false;
    firstObservedTime.current = null;
    if (stallTimer.current !== null) window.clearTimeout(stallTimer.current);
    stallTimer.current = null;

    /*
     * The warning is about a server that has not answered at all. Once its page
     * has loaded, the provider's own player is on screen and it is that player
     * which shows its loading state - a provider that never posts playback
     * events must not leave the warning up over a film that is playing.
     */
    const slowTimer = window.setTimeout(() => {
      if (playerReady.current || providerPageAlive.current) return;
      setPlayerState((current) => current === 'unavailable' ? current : 'slow');
    }, PLAYBACK_SLOW_MS);

    /*
     * Automatic failover is only for a server that never answered at all: the
     * frame has not loaded, it has said nothing, and the viewer has not picked
     * it. A page that has loaded puts the player on screen in front of them,
     * and moving them off it on a timer is how a stream that was finally about
     * to start got swapped out from under them. From there the slow notice
     * offers "Next server" and the decision stays theirs.
     */
    const fallbackTimer = window.setTimeout(() => {
      if (playerReady.current || providerPageAlive.current || userPickedServer.current) return;
      if (!providerAllowsAutomaticFailover(activeServer)) {
        setPlayerState((current) => current === 'unavailable' ? current : 'slow');
        return;
      }
      attemptedServers.current.add(serverId);
      const nextId = nextPlaybackServerId(compatibleServers, item.mediaType, serverId, attemptedServers.current);
      if (!nextId) {
        setPlayerState('unavailable');
        return;
      }
      const nextServerConfig = compatibleServers.find((server) => server.id === nextId);
      if (!nextServerConfig) {
        setPlayerState('unavailable');
        return;
      }
      const canResumeNext = canResumePlaybackServer(nextServerConfig, item.mediaType);
      setResumeAt(canResumeNext ? progressPosition.current : 0);
      setServerId(nextId);
      setPlayerRevision((revision) => revision + 1);
    }, PLAYBACK_FALLBACK_MS);

    return () => {
      window.clearTimeout(slowTimer);
      window.clearTimeout(fallbackTimer);
      if (stallTimer.current !== null) window.clearTimeout(stallTimer.current);
      stallTimer.current = null;
    };
  }, [activeServer, compatibleServers, item.mediaType, playbackUrl, playerRevision, serverId]);

  useEffect(() => {
    const root = document.documentElement;
    const body = document.body;
    root.classList.add('playback-open');
    body.classList.add('playback-open');
    return () => {
      root.classList.remove('playback-open');
      body.classList.remove('playback-open');
    };
  }, []);

  /*
   * Escape peels the server menu first and the player second, as it always
   * has. Focus entry, focus restoration and Tab containment now come from the
   * shared dialog contract rather than a private copy of it.
   */
  const dialog = useDialogBehavior<HTMLElement>({
    onClose: () => {
      if (serverOpen) {
        setServerOpen(false);
        return;
      }
      onClose();
    },
    initialFocus: closeButton,
  });

  const recommendations = context?.recommendations ?? [];

  return <motion.div className="overlay playback-overlay" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
    <motion.section ref={dialog} className="playback-modal" role="dialog" aria-label={playerName} aria-modal="true" initial={{ y: 26, scale: .985 }} animate={{ y: 0, scale: 1 }} exit={{ y: 18, scale: .99 }}>
      <header className="playback-modal__header">
        <div className="playback-brand"><span>{site.name} player</span><small>{item.mediaType === 'movie' ? 'Feature' : `S${season} / E${episode}`} - {item.title}</small></div>
        <div className="playback-modal__actions">
          {compatibleServers.length > 0 && <div className="server-picker">
            <button type="button" className="server-picker__trigger" aria-label="Open server list" aria-expanded={serverOpen} onClick={() => setServerOpen((open) => !open)}><ShieldCheck /><span><small>Server</small>{activeServer?.label}</span><ChevronDown /></button>
            {serverOpen && <div className="server-picker__menu" role="menu">{compatibleServers.map((server) => <button type="button" role="menuitem" key={server.id} className={server.id === serverId ? 'active' : ''} onClick={() => selectServer(server.id)}><span><strong>{server.label}</strong><small>{server.description}</small></span>{server.id === serverId && <Check />}</button>)}</div>}
          </div>}
          {homeScreenApp && playbackUrl && (
            <a
              className="playback-retry"
              href={safariHandOffUrl()}
              aria-label="Open this title in Safari for Picture-in-Picture"
              title="Picture-in-Picture lives in Safari: one tap hands this title over and Safari's own PiP takes over"
              onClick={() => record(true)}
            >
              <PictureInPicture2 />
              <span>PiP</span>
            </a>
          )}
          <button type="button" className="playback-retry" aria-label="Retry player" onClick={retry}><RotateCw /><span>Retry</span></button>
          <button ref={closeButton} type="button" aria-label="Close player" onClick={onClose}><X /></button>
        </div>
      </header>
      {playbackUrl ? <div className="playback-frame" aria-busy={playerState !== 'loaded'}>
        {/* The frame's load event is not playback - the player inside may still
            be booting - but it does prove the server answered, which stands the
            automatic failover down. */}
        <iframe
          ref={iframe}
          key={`${playbackUrl}-${playerRevision}`}
          title={`${item.title} playback`}
          src={playbackUrl}
          allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
          allowFullScreen
          sandbox="allow-scripts allow-same-origin allow-forms allow-presentation"
          referrerPolicy="strict-origin-when-cross-origin"
          onLoad={() => {
            providerPageAlive.current = true;
            /* The server has answered - its page is up - which is all the
               connecting notice was waiting to hear. */
            setPlayerState((current) => current === 'unavailable' ? current : 'loaded');
          }}
          onError={() => setPlayerState((current) => current === 'loaded' ? current : 'slow')}
        />
        {/*
          * Resuming is the right default - it is what somebody who left partway
          * through almost always wants - but it should not happen silently. This
          * says where they were put and offers the other answer, so the choice is
          * theirs without costing a click in the common case.
          */}
        {resumedFrom > 0 && playerState !== 'unavailable' && <div className="playback-resumed" role="status">
          <span>Resumed from {formatProgressPosition(resumedFrom)}</span>
          <button type="button" onClick={startOver}>Start from the beginning</button>
        </div>}
        {nextEpisode && <div className="playback-next-episode" role="status">
          <span>Finished S{season} / E{episode}</span>
          <button type="button" onClick={() => selectEpisode(nextEpisode.season, nextEpisode.episode)}>
            Play S{nextEpisode.season} / E{nextEpisode.episode}
          </button>
          <button type="button" className="playback-next-episode__dismiss" aria-label="Dismiss next episode" onClick={() => setNextEpisode(null)}><X /></button>
        </div>}
        {playerState === 'loading' && <div className="playback-status playback-status--loading" role="status">
          <LoaderCircle className="spin" />
          <span>{`Connecting to ${activeServer?.label ?? 'server'}...`}</span>
        </div>}
      </div> : <div className="playback-unconfigured"><Film /><strong>Playback source not connected</strong><p>Add your authorized {item.mediaType === 'movie' ? 'movie' : 'TV'} embed URL template to the {site.name} environment configuration.</p></div>}
      {/*
        * A slow or failed server is reported BELOW the frame, never over it.
        * The provider's own controls live inside that frame, and this bar used
        * to sit on top of them exactly while the viewer waited to press play.
        */}
      {playbackUrl && (playerState === 'slow' || playerState === 'unavailable') && <div className={`playback-status playback-status--below playback-status--${playerState}`} role="status">
        {playerState !== 'unavailable' && <LoaderCircle className="spin" />}
        <span>{playerState === 'unavailable'
          ? 'Provider unavailable. Try another server or retry.'
          : 'This server is taking too long.'}</span>
        <div className="playback-status__actions">
          <button type="button" onClick={retry}>Retry</button>
          {compatibleServers.length > 1 && <button type="button" onClick={nextServer}>Next server</button>}
        </div>
      </div>}
      {/*
        * Drawn BELOW the frame, never over it: the speaker this points at is
        * the provider's own control, inside their frame, and anything painted
        * over the frame risks covering exactly that control.
        */}
      {stalled && playbackUrl && <div className="playback-stalled" role="status">
        <LoaderCircle aria-hidden="true" />
        <span>Still loading? {activeServer?.label ?? 'This server'} may not have this title.</span>
        {nextServerLabel
          ? <button type="button" onClick={nextServer}>Try {nextServerLabel}</button>
          : <button type="button" onClick={retry}>Retry</button>}
      </div>}
      {startedMuted && <div className="playback-muted-start" role="status">
        <VolumeX aria-hidden="true" />
        <span>Started muted so it could load right away.</span>
        <button type="button" onClick={turnSoundOn}>Turn sound on</button>
      </div>}
      {!startedMuted && unmuteTried && <p className="playback-muted-start playback-muted-start--hint" role="status">
        Still no sound? Go full screen and tap the speaker there.
      </p>}
      <footer className="playback-modal__footer">
        <div><span>{item.mediaType === 'movie' ? 'Feature presentation' : 'Episode playback'}</span><h2>{item.title}</h2><strong>{item.year} - {item.genres.slice(0, 2).join(' - ') || (item.mediaType === 'movie' ? 'Movie' : 'Series')}</strong>{item.overview?.trim() && <p className="playback-overview">{item.overview.trim()}</p>}</div>
        <small><ShieldCheck /> Plays in the provider's own player. The ads shown there are set by the provider, not by {site.name}.</small>
      </footer>
      {item.mediaType === 'tv' && <EpisodeBrowser client={client} seriesId={item.id} activeSeason={season} activeEpisode={episode} onSelect={selectEpisode} />}
      {!!recommendations.length && <section className="playback-recommendations" aria-label="More like this"><header><h3>More like this</h3></header><div>{recommendations.slice(0, 6).map((recommendation) => <button type="button" key={`${recommendation.mediaType}-${recommendation.id}`} onClick={() => onSelect?.(recommendation)}>{imageUrl(recommendation.backdropPath ?? recommendation.posterPath, 'w500') ? <img loading="lazy" decoding="async" src={imageUrl(recommendation.backdropPath ?? recommendation.posterPath, 'w500')!} alt="" /> : <span className="playback-recommendations__fallback"><Film /></span>}<strong>{recommendation.title}</strong><small>{recommendation.year} - Rating {recommendation.rating.toFixed(1)}</small></button>)}</div></section>}
    </motion.section>
  </motion.div>;
}
