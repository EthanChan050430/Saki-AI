import React, { useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  Download,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  PictureInPicture2,
  Play,
  Repeat,
  RotateCcw,
  Sparkles,
  Video,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { localizeWith } from '../utils/localize';
import {
  formatVideoResolution,
  formatVideoTime,
  nextPlaybackRate,
  resolveInlineVideoUrl,
} from '../utils/videoPlayer';

export default function VideoPlayerCard({
  file,
  src = '',
  backendUrl = '',
  onDownload,
  compact = false,
}) {
  const { i18n } = useTranslation();
  const getLocalText = (zhText, enText, jaText) =>
    localizeWith(i18n.resolvedLanguage || i18n.language, zhText, enText, jaText);

  const inlineUrl = resolveInlineVideoUrl(src || file?.downloadUrl || '', backendUrl);
  const inlineVideoRef = useRef(null);
  const modalVideoRef = useRef(null);
  const progressBarRef = useRef(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedPercent, setBufferedPercent] = useState(0);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(0.9);
  const [isLooping, setIsLooping] = useState(true);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [resolutionLabel, setResolutionLabel] = useState('');
  const [aspectRatio, setAspectRatio] = useState(null);
  const [controlsHover, setControlsHover] = useState(false);
  const [hoverSeek, setHoverSeek] = useState(null);
  const [cinemaOpen, setCinemaOpen] = useState(false);
  const [pipSupported] = useState(
    () => typeof document !== 'undefined' && Boolean(document.pictureInPictureEnabled)
  );

  const activeVideo = cinemaOpen ? modalVideoRef.current : inlineVideoRef.current;

  useEffect(() => {
    setIsPlaying(false);
    setIsBuffering(false);
    setHasError(false);
    setCurrentTime(0);
    setDuration(0);
    setBufferedPercent(0);
  }, [inlineUrl]);

  useEffect(() => {
    if (!cinemaOpen) return undefined;
    const inlineEl = inlineVideoRef.current;
    const modalEl = modalVideoRef.current;
    const resumeAt = inlineEl?.currentTime || 0;
    const wasPlaying = Boolean(inlineEl && !inlineEl.paused);
    if (inlineEl && !inlineEl.paused) inlineEl.pause();

    if (modalEl) {
      modalEl.muted = isMuted;
      modalEl.volume = volume;
      modalEl.playbackRate = playbackRate;
      modalEl.loop = isLooping;
      const syncStart = () => {
        if (resumeAt > 0 && Number.isFinite(modalEl.duration)) {
          modalEl.currentTime = Math.min(resumeAt, modalEl.duration);
        }
        if (wasPlaying) modalEl.play?.().catch(() => {});
      };
      if (modalEl.readyState >= 1) syncStart();
      else modalEl.addEventListener('loadedmetadata', syncStart, { once: true });
    }

    const onKeyDown = (event) => {
      if (event.key === 'Escape') setCinemaOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (modalEl && inlineEl) {
        const current = modalEl.currentTime || 0;
        const keepPlaying = !modalEl.paused;
        modalEl.pause();
        if (current > 0 && Number.isFinite(inlineEl.duration)) {
          inlineEl.currentTime = Math.min(current, inlineEl.duration);
        }
        if (keepPlaying) inlineEl.play?.().catch(() => {});
      }
    };
  }, [cinemaOpen]);

  const togglePlay = async (videoEl = activeVideo) => {
    if (!videoEl || hasError) return;
    if (videoEl.paused || videoEl.ended) {
      try {
        await videoEl.play();
      } catch {
        setIsPlaying(false);
      }
    } else {
      videoEl.pause();
    }
  };

  const toggleMute = () => {
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    [inlineVideoRef.current, modalVideoRef.current].forEach((el) => {
      if (el) el.muted = nextMuted;
    });
  };

  const handleVolumeChange = (nextVal) => {
    const clamped = Math.max(0, Math.min(1, Number(nextVal)));
    setVolume(clamped);
    const muted = clamped === 0;
    setIsMuted(muted);
    [inlineVideoRef.current, modalVideoRef.current].forEach((el) => {
      if (!el) return;
      el.volume = clamped;
      el.muted = muted;
    });
  };

  const toggleLoop = () => {
    const nextLoop = !isLooping;
    setIsLooping(nextLoop);
    [inlineVideoRef.current, modalVideoRef.current].forEach((el) => {
      if (el) el.loop = nextLoop;
    });
  };

  const cycleRate = () => {
    const nextRate = nextPlaybackRate(playbackRate);
    setPlaybackRate(nextRate);
    [inlineVideoRef.current, modalVideoRef.current].forEach((el) => {
      if (el) el.playbackRate = nextRate;
    });
  };

  const seekByRatio = (clientX, barEl = progressBarRef.current, videoEl = activeVideo) => {
    if (!barEl || !videoEl || !duration) return;
    const rect = barEl.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const targetTime = ratio * duration;
    videoEl.currentTime = targetTime;
    setCurrentTime(targetTime);
  };

  const handleProgressHover = (event) => {
    const barEl = event.currentTarget;
    if (!duration) return;
    const rect = barEl.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
    setHoverSeek({ ratio, time: ratio * duration });
  };

  const handlePip = async () => {
    const el = activeVideo;
    if (!el || !pipSupported) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await el.requestPictureInPicture();
      }
    } catch {
      // Browser may block PiP before metadata is ready.
    }
  };

  const handleDownloadClick = (event) => {
    event?.stopPropagation();
    if (typeof onDownload === 'function' && file) {
      onDownload(file);
      return;
    }
    if (!inlineUrl) return;
    const link = document.createElement('a');
    link.href = inlineUrl.replace(/[?&]inline=1(?=&|$)/, '');
    link.download = file?.name || `saki-video-${Date.now()}.mp4`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const bindVideoHandlers = () => ({
    onLoadedMetadata: (event) => {
      const el = event.currentTarget;
      el.volume = volume;
      el.muted = isMuted;
      el.playbackRate = playbackRate;
      el.loop = isLooping;
      setDuration(Number.isFinite(el.duration) ? el.duration : 0);
      setResolutionLabel(formatVideoResolution(el.videoWidth, el.videoHeight));
      if (el.videoWidth > 0 && el.videoHeight > 0) {
        setAspectRatio(el.videoWidth / el.videoHeight);
      }
      setIsBuffering(false);
    },
    onTimeUpdate: (event) => {
      const el = event.currentTarget;
      setCurrentTime(el.currentTime || 0);
      if (el.buffered?.length > 0 && el.duration > 0) {
        const end = el.buffered.end(el.buffered.length - 1);
        setBufferedPercent(Math.min(100, Math.round((end / el.duration) * 100)));
      }
    },
    onPlay: () => {
      setIsPlaying(true);
      setIsBuffering(false);
    },
    onPause: () => setIsPlaying(false),
    onWaiting: () => setIsBuffering(true),
    onCanPlay: () => setIsBuffering(false),
    onEnded: () => setIsPlaying(false),
    onError: () => {
      setIsPlaying(false);
      setIsBuffering(false);
      setHasError(true);
    },
  });

  const handleKeyDown = (event) => {
    if (event.target.tagName === 'INPUT') return;
    if (event.key === ' ' || event.key.toLowerCase() === 'k') {
      event.preventDefault();
      togglePlay();
    } else if (event.key.toLowerCase() === 'm') {
      event.preventDefault();
      toggleMute();
    } else if (event.key.toLowerCase() === 'f') {
      event.preventDefault();
      setCinemaOpen((open) => !open);
    } else if (event.key === 'ArrowLeft' && activeVideo) {
      event.preventDefault();
      activeVideo.currentTime = Math.max(0, (activeVideo.currentTime || 0) - 2);
    } else if (event.key === 'ArrowRight' && activeVideo) {
      event.preventDefault();
      activeVideo.currentTime = Math.min(duration || 0, (activeVideo.currentTime || 0) + 2);
    }
  };

  if (!inlineUrl) return null;

  const progressPercent = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const showOverlay = !isPlaying || controlsHover || hasError;
  const titleText = file?.prompt || file?.name || getLocalText('AI 生成视频', 'AI Generated Video', 'AI 生成動画');
  const isPortrait = aspectRatio !== null && aspectRatio < 0.9;

  return (
    <>
      <div
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onMouseEnter={() => setControlsHover(true)}
        onMouseLeave={() => {
          setControlsHover(false);
          setHoverSeek(null);
        }}
        className={`group relative w-full overflow-hidden rounded-2xl border border-black/10 dark:border-white/12 bg-[var(--glass-bg)] backdrop-blur-xl shadow-[0_12px_32px_rgba(15,23,42,0.08)] dark:shadow-[0_14px_36px_rgba(0,0,0,0.4)] transition-all focus:outline-none focus:ring-2 focus:ring-[#ff75ac]/60 ${
          compact ? 'max-w-lg' : ''
        }`}
      >
        {/* Cinema Stage */}
        <div
          className={`relative w-full overflow-hidden bg-gradient-to-br from-[#0b0d14] via-[#121420] to-[#1a1324] flex items-center justify-center ${
            compact ? 'max-h-72' : isPortrait ? 'max-h-[460px]' : 'max-h-[420px]'
          }`}
        >
          <video
            ref={inlineVideoRef}
            src={inlineUrl}
            playsInline
            preload="metadata"
            onClick={() => togglePlay(inlineVideoRef.current)}
            className={`w-full cursor-pointer object-contain ${
              compact ? 'max-h-72' : isPortrait ? 'max-h-[460px]' : 'max-h-[420px]'
            }`}
            {...bindVideoHandlers()}
          />

          {/* Top Floating Glass Badges */}
          <div
            className={`pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-2 bg-gradient-to-b from-black/70 via-black/30 to-transparent px-3 pt-3 pb-6 transition-opacity duration-200 ${
              showOverlay ? 'opacity-100' : 'opacity-0'
            }`}
          >
            <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 min-w-0">
              <span className="inline-flex items-center gap-1 rounded-full bg-black/45 px-2.5 py-1 text-[10px] font-semibold text-white/95 backdrop-blur-md border border-white/15">
                <Sparkles size={10} className="text-[#ff75ac]" />
                <span>{file?.model || getLocalText('AI 视频', 'AI Video', 'AI 動画')}</span>
              </span>
              {resolutionLabel && (
                <span className="rounded-full bg-white/15 px-2 py-0.5 text-[10px] font-semibold text-white/90 backdrop-blur-md border border-white/10">
                  {resolutionLabel}
                </span>
              )}
              {duration > 0 && (
                <span className="rounded-full bg-white/15 px-2 py-0.5 text-[10px] font-medium tabular-nums text-white/90 backdrop-blur-md border border-white/10">
                  {formatVideoTime(duration)}
                </span>
              )}
            </div>

            <div className="pointer-events-auto flex items-center gap-1.5 shrink-0">
              {!compact && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setCinemaOpen(true);
                  }}
                  aria-label={getLocalText('影院模式', 'Cinema view', 'シアターモード')}
                  title={getLocalText('影院模式 (F)', 'Cinema view (F)', 'シアターモード (F)')}
                  className="flex h-7 w-7 items-center justify-center rounded-full bg-black/45 text-white/90 backdrop-blur-md border border-white/15 hover:bg-white/20 hover:text-white transition-all"
                >
                  <Maximize2 size={13} />
                </button>
              )}
              <button
                type="button"
                onClick={handleDownloadClick}
                aria-label={getLocalText('下载视频', 'Download video', '動画をダウンロード')}
                title={getLocalText('下载视频', 'Download video', '動画をダウンロード')}
                className="flex h-7 w-7 items-center justify-center rounded-full bg-black/45 text-white/90 backdrop-blur-md border border-white/15 hover:bg-[#ff75ac] hover:border-[#ff75ac] hover:text-white transition-all"
              >
                <Download size={13} />
              </button>
            </div>
          </div>

          {/* Center Play / Buffering / Error Overlay */}
          {hasError ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-black/75 px-4 text-center backdrop-blur-sm">
              <Video size={26} className="text-rose-400" />
              <p className="text-xs font-medium text-white/90">
                {getLocalText('视频加载失败，可重试或直接下载查看', 'Could not play this video inline. Retry or download it.', '動画を再生できませんでした。再試行またはダウンロードしてください。')}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setHasError(false);
                    inlineVideoRef.current?.load();
                  }}
                  className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/25 transition-colors"
                >
                  <RotateCcw size={12} />
                  {getLocalText('重试', 'Retry', '再試行')}
                </button>
                <button
                  type="button"
                  onClick={handleDownloadClick}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#ff75ac] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#ff5b9a] transition-colors"
                >
                  <Download size={12} />
                  {getLocalText('下载', 'Download', 'ダウンロード')}
                </button>
              </div>
            </div>
          ) : isBuffering ? (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/20">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-md border border-white/20">
                <Loader2 size={22} className="animate-spin text-[#ff75ac]" />
              </div>
            </div>
          ) : !isPlaying && (
            <button
              type="button"
              onClick={() => togglePlay(inlineVideoRef.current)}
              aria-label={getLocalText('播放视频', 'Play video', '動画を再生')}
              className="absolute flex h-14 w-14 items-center justify-center rounded-full bg-white/20 hover:bg-[#ff75ac]/90 text-white backdrop-blur-md border border-white/35 shadow-[0_8px_28px_rgba(0,0,0,0.45)] transition-all duration-200 hover:scale-105 active:scale-95"
            >
              <Play size={22} className="ml-0.5 fill-current" />
            </button>
          )}

          {/* Bottom Floating Control Bar */}
          {!hasError && (
            <div
              onClick={(e) => e.stopPropagation()}
              className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-3 pt-7 pb-2.5 transition-opacity duration-200 ${
                showOverlay ? 'opacity-100' : 'opacity-0'
              }`}
            >
              {/* Seek Track */}
              <div
                ref={progressBarRef}
                role="slider"
                aria-label={getLocalText('播放进度', 'Seek timeline', '再生位置')}
                aria-valuemin={0}
                aria-valuemax={Math.round(duration || 0)}
                aria-valuenow={Math.round(currentTime || 0)}
                onClick={(e) => seekByRatio(e.clientX, progressBarRef.current, inlineVideoRef.current)}
                onMouseMove={handleProgressHover}
                onMouseLeave={() => setHoverSeek(null)}
                className="group/bar relative mb-2 flex h-3.5 cursor-pointer items-center"
              >
                {hoverSeek && (
                  <div
                    className="pointer-events-none absolute -top-6 -translate-x-1/2 rounded-md bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-white shadow"
                    style={{ left: `${hoverSeek.ratio * 100}%` }}
                  >
                    {formatVideoTime(hoverSeek.time)}
                  </div>
                )}
                <div className="relative h-1 w-full overflow-hidden rounded-full bg-white/25 transition-all group-hover/bar:h-1.5">
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-white/35"
                    style={{ width: `${bufferedPercent}%` }}
                  />
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-[#ff75ac] via-[#fb7185] to-[#a855f7]"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
                <div
                  className="pointer-events-none absolute h-3 w-3 -translate-x-1/2 rounded-full bg-white shadow-md ring-2 ring-[#ff75ac] opacity-0 group-hover/bar:opacity-100 transition-opacity"
                  style={{ left: `${progressPercent}%` }}
                />
              </div>

              {/* Control Row */}
              <div className="flex items-center justify-between gap-2 text-white">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => togglePlay(inlineVideoRef.current)}
                    aria-label={isPlaying ? getLocalText('暂停', 'Pause', '一時停止') : getLocalText('播放', 'Play', '再生')}
                    className="flex h-7 w-7 items-center justify-center rounded-full hover:bg-white/15 transition-colors"
                  >
                    {isPlaying ? <Pause size={15} className="fill-current" /> : <Play size={15} className="ml-0.5 fill-current" />}
                  </button>
                  <span className="text-[11px] font-medium tabular-nums text-white/85">
                    {formatVideoTime(currentTime)} <span className="text-white/45">/</span> {formatVideoTime(duration)}
                  </span>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={cycleRate}
                    title={getLocalText('倍速播放', 'Playback speed', '再生速度')}
                    className="rounded-md px-1.5 py-0.5 text-[10px] font-bold tabular-nums text-white/85 hover:bg-white/15 hover:text-white transition-colors"
                  >
                    {playbackRate}x
                  </button>
                  <button
                    type="button"
                    onClick={toggleLoop}
                    aria-pressed={isLooping}
                    title={getLocalText('循环播放', 'Loop playback', 'ループ再生')}
                    className={`flex h-7 w-7 items-center justify-center rounded-full transition-colors ${
                      isLooping ? 'text-[#ff75ac] bg-[#ff75ac]/15' : 'text-white/75 hover:bg-white/15 hover:text-white'
                    }`}
                  >
                    <Repeat size={13} />
                  </button>
                  <div className="group/vol flex items-center gap-1">
                    <button
                      type="button"
                      onClick={toggleMute}
                      aria-label={isMuted ? getLocalText('取消静音', 'Unmute', 'ミュート解除') : getLocalText('静音', 'Mute', 'ミュート')}
                      className="flex h-7 w-7 items-center justify-center rounded-full text-white/85 hover:bg-white/15 hover:text-white transition-colors"
                    >
                      {isMuted || volume === 0 ? <VolumeX size={14} /> : <Volume2 size={14} />}
                    </button>
                    <input
                      type="range"
                      min="0"
                      max="1"
                      step="0.05"
                      value={isMuted ? 0 : volume}
                      onChange={(e) => handleVolumeChange(e.target.value)}
                      aria-label={getLocalText('音量', 'Volume', '音量')}
                      className="hidden sm:block w-0 group-hover/vol:w-14 focus:w-14 opacity-0 group-hover/vol:opacity-100 focus:opacity-100 transition-all duration-200 accent-[#ff75ac] cursor-pointer h-1"
                    />
                  </div>
                  {pipSupported && (
                    <button
                      type="button"
                      onClick={handlePip}
                      title={getLocalText('画中画', 'Picture in Picture', 'ピクチャインピクチャ')}
                      className="hidden sm:flex h-7 w-7 items-center justify-center rounded-full text-white/80 hover:bg-white/15 hover:text-white transition-colors"
                    >
                      <PictureInPicture2 size={13} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Sleek Footer Metadata Bar */}
        {!compact && (
          <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 bg-white/70 dark:bg-white/[0.04] border-t border-black/5 dark:border-white/8">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-[#ff75ac]/18 to-violet-500/18 text-[#ff5b9a] dark:text-[#ff8dc0] shrink-0">
                <Video size={14} />
              </div>
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold text-[var(--text-dark)]" title={titleText}>
                  {titleText}
                </div>
                <div className="truncate text-[10px] text-[var(--text-secondary)]">
                  {[file?.name, file?.sizeLabel].filter(Boolean).join(' · ') || getLocalText('已保存本地副本', 'Saved locally', 'ローカル保存済み')}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={handleDownloadClick}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--surface-bg-strong)] hover:bg-[#ff75ac] hover:text-white px-3 py-1.5 text-[11px] font-semibold text-[var(--text-dark)] border border-black/8 dark:border-white/10 shadow-sm transition-all shrink-0"
            >
              <Download size={12} />
              <span>{getLocalText('保存视频', 'Save MP4', '保存')}</span>
            </button>
          </div>
        )}
      </div>

      {/* Cinema Lightbox Portal */}
      {cinemaOpen && ReactDOM.createPortal(
        <div
          className="fixed inset-0 z-[200] flex flex-col items-center justify-center p-4 sm:p-8 bg-black/92 backdrop-blur-xl animate-in fade-in duration-200 pointer-events-auto"
          onClick={() => setCinemaOpen(false)}
        >
          <div
            className="flex w-full max-w-5xl items-center justify-between gap-3 pb-3 text-white/90"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 min-w-0">
              <Sparkles size={15} className="text-[#ff75ac] shrink-0" />
              <span className="truncate text-sm font-semibold">{titleText}</span>
              {file?.model && (
                <span className="hidden sm:inline-block rounded-full bg-white/10 px-2.5 py-0.5 text-[11px] text-white/75">
                  {file.model}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleDownloadClick}
                className="inline-flex items-center gap-1.5 rounded-full bg-white/12 hover:bg-[#ff75ac] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors"
              >
                <Download size={14} />
                {getLocalText('下载视频', 'Download', 'ダウンロード')}
              </button>
              <button
                type="button"
                onClick={() => setCinemaOpen(false)}
                aria-label={getLocalText('退出影院模式', 'Close cinema view', '閉じる')}
                className="rounded-full bg-white/10 hover:bg-white/20 p-2 text-white transition-colors"
              >
                <X size={18} />
              </button>
            </div>
          </div>

          <div
            className="relative flex max-h-[82vh] w-full max-w-5xl items-center justify-center overflow-hidden rounded-2xl bg-black border border-white/10 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <video
              ref={modalVideoRef}
              src={inlineUrl}
              controls
              playsInline
              loop={isLooping}
              className="max-h-[82vh] w-full object-contain"
              {...bindVideoHandlers()}
            />
            <button
              type="button"
              onClick={() => setCinemaOpen(false)}
              aria-label={getLocalText('还原', 'Restore', '元に戻す')}
              className="absolute top-3 right-3 rounded-full bg-black/55 hover:bg-black/80 p-2 text-white/80 hover:text-white backdrop-blur-md border border-white/15 transition-colors"
            >
              <Minimize2 size={14} />
            </button>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
