// ==UserScript==
// @name        Resume Drive Video
// @description A userscript that remembers the playback position for Google Drive videos and asks if you want to resume from where you left off.
// @version     1.1.1
// @icon        https://repository-images.githubusercontent.com/700134394/f0dedbe2-036b-4993-b4f9-1c9e60c597f7
// @updateURL   https://raw.githubusercontent.com/RobinLiuMr/Resume-Drive-Video/main/Resume-Drive-Video.user.js
// @downloadURL https://raw.githubusercontent.com/RobinLiuMr/Resume-Drive-Video/main/Resume-Drive-Video.user.js
// @namespace   Robin Liu
// @author      Robin Liu (based on Max Forst)
// @license     MIT
// @match       https://drive.google.com/*
// @match       https://youtube.googleapis.com/embed/*
// @grant       none
// @run-at      document-end
// ==/UserScript==
// Copyright (c) 2023 Max Forst
// Copyright (c) 2026 Robin Liu

(function () {
  'use strict';

  const DRIVE_ORIGIN = 'https://drive.google.com';
  const YT_ORIGIN = 'https://youtube.googleapis.com';
  const MSG_PREFIX = '__RDV__:';
  const STORAGE_PREFIX = 'resume_drive_video_';
  const SAVE_INTERVAL_MS = 5000;
  const MIN_RESUME_SECONDS = 1;
  const SEEK_TOLERANCE_SECONDS = 3;
  const MAX_SEEK_ATTEMPTS = 10;
  const SEEK_RETRY_DELAYS_MS = [250, 600, 1100, 1800, 2800, 4000];
  const SEEK_HARD_DEADLINE_MS = 5500;
  const SNAP_BACK_CHECK_MS = 600;
  const FILE_ID_PATTERN = /^[a-zA-Z0-9_-]{10,}$/;

  function encodeMessage(payload) {
    return MSG_PREFIX + JSON.stringify(payload);
  }

  function decodeMessage(data) {
    if (typeof data !== 'string' || !data.startsWith(MSG_PREFIX)) {
      return null;
    }
    try {
      const parsed = JSON.parse(data.slice(MSG_PREFIX.length));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function formatTime(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
      return 'Invalid input';
    }

    const totalSeconds = Math.floor(seconds);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const secs = totalSeconds % 60;
    const pad2 = (n) => String(n).padStart(2, '0');

    if (hours > 0) {
      return `${hours}h ${pad2(minutes)}m ${pad2(secs)}s`;
    }
    if (minutes > 0) {
      return `${minutes}m ${pad2(secs)}s`;
    }
    return `${secs}s`;
  }

  function getCookieValue(name) {
    const prefix = `${name}=`;
    const parts = document.cookie.split(';');
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        return decodeURIComponent(trimmed.slice(prefix.length));
      }
    }
    return null;
  }

  function expireCookie(name, includeRootPath) {
    document.cookie = `${name}=; max-age=0`;
    if (includeRootPath) {
      document.cookie = `${name}=; max-age=0; path=/; SameSite=Lax`;
    }
  }

  function seekToPosition(initialVideo, targetTime, onComplete) {
    if (typeof targetTime !== 'number' || !Number.isFinite(targetTime) || targetTime <= 0) {
      if (typeof onComplete === 'function') onComplete();
      return;
    }

    let finished = false;
    let reachedTarget = false;
    let attempts = 0;
    let watchedVideo = null;
    const timers = [];

    function getActiveVideo() {
      return document.querySelector('video') || initialVideo;
    }

    function getYouTubePlayer() {
      const el =
        document.getElementById('movie_player') ||
        document.querySelector('.html5-video-player');
      return el && typeof el.seekTo === 'function' ? el : null;
    }

    function getClampedTarget(vid, player) {
      let duration = NaN;
      if (vid && Number.isFinite(vid.duration) && vid.duration > 0) {
        duration = vid.duration;
      } else if (player && typeof player.getDuration === 'function') {
        try {
          const playerDuration = player.getDuration();
          if (Number.isFinite(playerDuration) && playerDuration > 0) {
            duration = playerDuration;
          }
        } catch (_) {}
      }
      if (Number.isFinite(duration) && duration > 2) {
        return Math.min(targetTime, duration - 1);
      }
      return targetTime;
    }

    const onVideoEvent = () => {
      applySeek(false);
    };

    function detachVideoListeners() {
      if (!watchedVideo) return;
      watchedVideo.removeEventListener('loadedmetadata', onVideoEvent);
      watchedVideo.removeEventListener('canplay', onVideoEvent);
      watchedVideo.removeEventListener('playing', onVideoEvent);
      watchedVideo.removeEventListener('seeked', onVideoEvent);
      watchedVideo = null;
    }

    function attachVideoListeners(vid) {
      if (!vid || watchedVideo === vid) return;
      detachVideoListeners();
      watchedVideo = vid;
      vid.addEventListener('loadedmetadata', onVideoEvent);
      vid.addEventListener('canplay', onVideoEvent);
      vid.addEventListener('playing', onVideoEvent);
      vid.addEventListener('seeked', onVideoEvent);
    }

    function schedule(fn, ms) {
      const id = setTimeout(fn, ms);
      timers.push(id);
      return id;
    }

    function finish() {
      if (finished) return;
      finished = true;
      while (timers.length > 0) {
        clearTimeout(timers.pop());
      }
      detachVideoListeners();
      if (typeof onComplete === 'function') {
        onComplete();
      }
    }

    function resumePlaybackIfPaused(vid, player) {
      if (!vid.paused || vid.ended) return;
      if (player && typeof player.playVideo === 'function') {
        try {
          player.playVideo();
          return;
        } catch (_) {}
      }
      try {
        const playResult = vid.play();
        if (playResult && typeof playResult.catch === 'function') {
          playResult.catch(() => {});
        }
      } catch (_) {}
    }

    function applySeek(forceDirect) {
      if (finished) return;

      const vid = getActiveVideo();
      if (!vid) return;
      attachVideoListeners(vid);

      const player = getYouTubePlayer();
      const clamped = getClampedTarget(vid, player);
      const snapBackThreshold = Math.min(5, clamped - SEEK_TOLERANCE_SECONDS);
      let useForceDirect = forceDirect;

      if (Math.abs(vid.currentTime - clamped) <= SEEK_TOLERANCE_SECONDS) {
        if (vid.seeking) {
          // Wait for the in-flight MSE seek to settle without canceling it.
          return;
        }
        if (!reachedTarget) {
          reachedTarget = true;
          schedule(() => {
            if (finished) return;
            const currentVid = getActiveVideo();
            if (
              currentVid &&
              !currentVid.seeking &&
              currentVid.currentTime < snapBackThreshold
            ) {
              reachedTarget = false;
              applySeek(true);
            } else {
              finish();
            }
          }, SNAP_BACK_CHECK_MS);
        }
        return;
      }

      if (reachedTarget) {
        if (!vid.seeking && vid.currentTime < snapBackThreshold) {
          reachedTarget = false;
          useForceDirect = true;
        } else {
          // User moved playback manually after we reached the target.
          finish();
          return;
        }
      }

      if (vid.readyState < 1) {
        if (player) {
          try {
            player.seekTo(clamped, true);
          } catch (_) {}
        }
        return;
      }

      if (attempts >= MAX_SEEK_ATTEMPTS) {
        finish();
        return;
      }

      attempts += 1;

      if (player && !useForceDirect && attempts === 1) {
        try {
          player.seekTo(clamped, true);
        } catch (_) {}
      } else {
        if (player) {
          try {
            player.seekTo(clamped, true);
          } catch (_) {}
        }
        if (
          !(vid.seeking && Math.abs(vid.currentTime - clamped) <= SEEK_TOLERANCE_SECONDS) &&
          Math.abs(vid.currentTime - clamped) > SEEK_TOLERANCE_SECONDS
        ) {
          try {
            vid.currentTime = clamped;
          } catch (_) {}
        }
      }

      resumePlaybackIfPaused(vid, player);
    }

    applySeek(false);
    for (const delayMs of SEEK_RETRY_DELAYS_MS) {
      schedule(() => applySeek(attempts >= 2), delayMs);
    }
    schedule(finish, SEEK_HARD_DEADLINE_MS);
  }

  function topPage() {
    function resolveFileId(docIdHint) {
      const pathMatch = window.location.pathname.match(/\/file\/d\/([^/]+)/);
      if (pathMatch && pathMatch[1]) {
        return pathMatch[1];
      }
      if (typeof docIdHint === 'string' && FILE_ID_PATTERN.test(docIdHint)) {
        return docIdHint;
      }
      const docEl = document.querySelector('[data-doc-id]');
      const domDocId = docEl ? docEl.getAttribute('data-doc-id') : null;
      if (typeof domDocId === 'string' && FILE_ID_PATTERN.test(domDocId)) {
        return domDocId;
      }
      return null;
    }

    function getSavedPosition(fileId) {
      if (!fileId) return 0;
      const key = STORAGE_PREFIX + fileId;

      try {
        const stored = localStorage.getItem(key);
        if (stored !== null) {
          const parsed = parseFloat(stored);
          return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
        }
      } catch (_) {}

      const cookieValue = getCookieValue(`rdv_${fileId}`);
      if (cookieValue !== null) {
        const parsed = parseFloat(cookieValue);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
      }

      if (window.location.pathname.includes('/file/d/')) {
        const legacyValue = getCookieValue('playbackPosition');
        if (legacyValue !== null) {
          const parsed = parseFloat(legacyValue);
          if (Number.isFinite(parsed) && parsed > 0) {
            // Migrate legacy cookie into per-file storage immediately so SPA navigation stays isolated.
            setSavedPosition(fileId, parsed);
            return parsed;
          }
        }
      }

      return 0;
    }

    function setSavedPosition(fileId, seconds) {
      if (!fileId || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
        return;
      }
      const key = STORAGE_PREFIX + fileId;
      const value = String(seconds);
      try {
        localStorage.setItem(key, value);
      } catch (_) {
        document.cookie = `rdv_${fileId}=${encodeURIComponent(value)}; path=/; max-age=31536000; SameSite=Lax`;
      }
      expireCookie('playbackPosition', true);
    }

    function clearSavedPosition(fileId) {
      if (fileId) {
        try {
          localStorage.removeItem(STORAGE_PREFIX + fileId);
        } catch (_) {}
        expireCookie(`rdv_${fileId}`, true);
      }
      expireCookie('playbackPosition', true);
    }

    // 1. Cross-origin youtube.googleapis.com/embed iframe flow.
    const promptedSources = new WeakSet();

    window.addEventListener('message', (event) => {
      if (event.origin !== YT_ORIGIN) return;
      const msg = decodeMessage(event.data);
      if (!msg) return;

      const fileId = resolveFileId(msg.docId);

      if (msg.action === 'save') {
        if (fileId && typeof msg.time === 'number' && Number.isFinite(msg.time) && msg.time > 0) {
          setSavedPosition(fileId, msg.time);
        }
      } else if (msg.action === 'ended') {
        if (fileId) {
          clearSavedPosition(fileId);
        }
      } else if (msg.action === 'check') {
        const source = event.source;
        const origin = event.origin;
        if (!source || typeof source.postMessage !== 'function' || promptedSources.has(source)) {
          return;
        }
        promptedSources.add(source);

        const reply = (payload) => {
          try {
            if (!source.closed) {
              source.postMessage(encodeMessage(payload), origin);
            }
          } catch (_) {}
        };

        if (!fileId) {
          reply({ action: 'startOver' });
          return;
        }

        const saved = getSavedPosition(fileId);
        if (saved > MIN_RESUME_SECONDS) {
          if (window.confirm(`Resume from where you left off?\n\n${formatTime(saved)}`)) {
            reply({ action: 'seek', time: saved });
          } else {
            clearSavedPosition(fileId);
            reply({ action: 'startOver' });
          }
        } else {
          reply({ action: 'startOver' });
        }
      }
    });

    // 2. Direct <video> playback on drive.google.com (without an embed iframe).
    const promptedVideos = new WeakSet();
    const savingAllowedVideos = new WeakSet();
    const lastSavedAtByVideo = new WeakMap();
    let activeDirectVideo = null;

    function saveDirectVideoPosition(vid, force) {
      if (!vid || !savingAllowedVideos.has(vid) || vid.ended) return;
      const pos = vid.currentTime;
      if (typeof pos !== 'number' || !Number.isFinite(pos) || pos <= 0) return;

      const now = Date.now();
      const lastSavedAt = lastSavedAtByVideo.get(vid) || 0;
      if (!force && now - lastSavedAt < SAVE_INTERVAL_MS) return;

      const fileId = resolveFileId(null);
      if (!fileId) return;

      lastSavedAtByVideo.set(vid, now);
      setSavedPosition(fileId, pos);
    }

    document.addEventListener(
      'play',
      (event) => {
        const vid = event.target;
        if (!(vid instanceof HTMLVideoElement)) return;
        activeDirectVideo = vid;
        if (promptedVideos.has(vid)) return;
        promptedVideos.add(vid);

        const fileId = resolveFileId(null);
        if (!fileId) {
          savingAllowedVideos.add(vid);
          return;
        }

        const saved = getSavedPosition(fileId);
        if (saved > MIN_RESUME_SECONDS) {
          if (window.confirm(`Resume from where you left off?\n\n${formatTime(saved)}`)) {
            seekToPosition(vid, saved, () => {
              savingAllowedVideos.add(vid);
            });
          } else {
            clearSavedPosition(fileId);
            savingAllowedVideos.add(vid);
          }
        } else {
          savingAllowedVideos.add(vid);
        }
      },
      true
    );

    document.addEventListener(
      'timeupdate',
      (event) => {
        const vid = event.target;
        if (!(vid instanceof HTMLVideoElement)) return;
        activeDirectVideo = vid;
        saveDirectVideoPosition(vid, false);
      },
      true
    );

    document.addEventListener(
      'pause',
      (event) => {
        const vid = event.target;
        if (!(vid instanceof HTMLVideoElement)) return;
        activeDirectVideo = vid;
        saveDirectVideoPosition(vid, true);
      },
      true
    );

    document.addEventListener(
      'ended',
      (event) => {
        const vid = event.target;
        if (!(vid instanceof HTMLVideoElement)) return;
        if (!savingAllowedVideos.has(vid)) return;
        const fileId = resolveFileId(null);
        if (fileId) clearSavedPosition(fileId);
      },
      true
    );

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && activeDirectVideo) {
        saveDirectVideoPosition(activeDirectVideo, true);
      }
    });

    window.addEventListener('pagehide', () => {
      if (activeDirectVideo) {
        saveDirectVideoPosition(activeDirectVideo, true);
      }
    });
  }

  function embeddedPage() {
    if (window === window.top) return;

    function extractEmbedDocId() {
      try {
        const url = new URL(window.location.href);
        const queryDocId = url.searchParams.get('docid');
        if (queryDocId) return queryDocId;
        const pathMatch = url.pathname.match(/^\/embed\/([^/?#]+)/);
        if (pathMatch && pathMatch[1]) return pathMatch[1];
      } catch (_) {}
      return null;
    }

    function postToDrive(payload) {
      const encoded = encodeMessage(payload);
      try {
        window.parent.postMessage(encoded, DRIVE_ORIGIN);
      } catch (_) {}
      if (window.top && window.top !== window.parent) {
        try {
          window.top.postMessage(encoded, DRIVE_ORIGIN);
        } catch (_) {}
      }
    }

    let hasRequestedCheck = false;
    let savingAllowed = false;
    let lastSavedAt = 0;
    let activeVideo = null;
    let pendingSeekTime = null;

    function requestResumeCheck(vid) {
      activeVideo = vid;
      if (hasRequestedCheck) return;
      hasRequestedCheck = true;
      savingAllowed = false;
      postToDrive({ action: 'check', docId: extractEmbedDocId() });
    }

    function saveCurrentPosition(vid, force) {
      if (!savingAllowed || !vid || vid.ended) return;
      const pos = vid.currentTime;
      if (typeof pos !== 'number' || !Number.isFinite(pos) || pos <= 0) return;

      const now = Date.now();
      if (!force && now - lastSavedAt < SAVE_INTERVAL_MS) return;

      lastSavedAt = now;
      postToDrive({ action: 'save', time: pos, docId: extractEmbedDocId() });
    }

    function consumePendingSeek(vid) {
      if (pendingSeekTime === null) return false;
      const time = pendingSeekTime;
      pendingSeekTime = null;
      seekToPosition(vid, time, () => {
        savingAllowed = true;
      });
      return true;
    }

    document.addEventListener(
      'play',
      (event) => {
        const vid = event.target;
        if (!(vid instanceof HTMLVideoElement)) return;
        activeVideo = vid;
        if (consumePendingSeek(vid)) return;
        requestResumeCheck(vid);
      },
      true
    );

    document.addEventListener(
      'loadedmetadata',
      (event) => {
        const vid = event.target;
        if (!(vid instanceof HTMLVideoElement)) return;
        activeVideo = vid;
        consumePendingSeek(vid);
      },
      true
    );

    document.addEventListener(
      'timeupdate',
      (event) => {
        const vid = event.target;
        if (!(vid instanceof HTMLVideoElement)) return;
        activeVideo = vid;
        if (!hasRequestedCheck && !vid.paused && !vid.ended) {
          requestResumeCheck(vid);
        }
        saveCurrentPosition(vid, false);
      },
      true
    );

    document.addEventListener(
      'pause',
      (event) => {
        const vid = event.target;
        if (!(vid instanceof HTMLVideoElement)) return;
        activeVideo = vid;
        saveCurrentPosition(vid, true);
      },
      true
    );

    document.addEventListener(
      'ended',
      (event) => {
        const vid = event.target;
        if (!(vid instanceof HTMLVideoElement)) return;
        if (!savingAllowed) return;
        postToDrive({ action: 'ended', docId: extractEmbedDocId() });
      },
      true
    );

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && activeVideo) {
        saveCurrentPosition(activeVideo, true);
      }
    });

    window.addEventListener('pagehide', () => {
      if (activeVideo) {
        saveCurrentPosition(activeVideo, true);
      }
    });

    const existingVideo = document.querySelector('video');
    if (existingVideo && !existingVideo.paused && !existingVideo.ended) {
      requestResumeCheck(existingVideo);
    }

    window.addEventListener('message', (event) => {
      if (event.origin !== DRIVE_ORIGIN) return;
      const msg = decodeMessage(event.data);
      if (!msg) return;

      if (msg.action === 'seek' && typeof msg.time === 'number' && Number.isFinite(msg.time) && msg.time > 0) {
        const vid = activeVideo || document.querySelector('video');
        if (vid) {
          seekToPosition(vid, msg.time, () => {
            savingAllowed = true;
          });
        } else {
          pendingSeekTime = msg.time;
        }
      } else if (msg.action === 'startOver') {
        savingAllowed = true;
      }
    });
  }

  function main() {
    if (window.location.hostname === 'drive.google.com') {
      topPage();
    } else if (window.location.hostname === 'youtube.googleapis.com') {
      embeddedPage();
    }
  }

  main();
})();
