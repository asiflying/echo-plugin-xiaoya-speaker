/* EchoMusic -> 小雅 Home 音箱输出插件 (xiaoya-web)
 * v1.2.0: 小雅模式下通过本地静音 WAV 流保持电脑无声，
 *         直接复用 EchoMusic 原生音量滑块调节小雅硬件音量。
 */
const STORAGE_KEY = "settings";
const DEFAULT_SETTINGS = {
  enabled: false,
  baseUrl: "http://192.168.1.100:8080",
  speakerVolume: 50,
  savedPcVolume: null,
};

function normalizeBaseUrl(raw) {
  let s = String(raw || "").trim();
  if (!s) return DEFAULT_SETTINGS.baseUrl;
  if (!/^https?:\/\//i.test(s)) s = "http://" + s;
  s = s.replace(/\/+$/, "");
  if (!/:\d+$/.test(s)) s = s + ":8080";
  return s;
}

function trackKey(track) {
  if (!track) return "";
  return String(
    track.hash ||
      track.originalHash ||
      track.mixSongId ||
      track.id ||
      track.title ||
      "",
  );
}

function extractArtist(track) {
  if (!track) return "";
  if (typeof track.artist === "string") return track.artist;
  if (Array.isArray(track.artists)) {
    return track.artists
      .map((a) => (typeof a === "string" ? a : a?.name || ""))
      .filter(Boolean)
      .join(", ");
  }
  return String(track.singerName || track.author || "");
}

function extractCover(track) {
  if (!track) return "";
  return String(track.cover || track.coverUrl || track.pic || track.image || "");
}

function extractDurationSec(track, fallbackSec) {
  const raw = Number(track?.duration || fallbackSec || 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw > 10000 ? Math.round(raw / 1000) : Math.round(raw);
}

function clampVolume(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function pickSilentSpec(durationSec) {
  const dur = Math.max(10, Math.min(7200, Math.round(Number(durationSec) || 240)));
  let sampleRate = 8000;
  if (dur > 2400) sampleRate = 1000;
  else if (dur > 1200) sampleRate = 2000;
  else if (dur > 600) sampleRate = 4000;
  const dataBytes = dur * sampleRate;
  const totalBytes = 44 + dataBytes;
  return { dur, sampleRate, dataBytes, totalBytes };
}

function buildSilentWavHeader(sampleRate, dataBytes) {
  const buf = new ArrayBuffer(44);
  const view = new DataView(buf);
  const writeAscii = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true); // byte rate (mono * 8bit)
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  return new Uint8Array(buf);
}

function buildSilentWavResponse(method, durationSec, rangeHeaderRaw) {
  const { sampleRate, dataBytes, totalBytes } = pickSilentSpec(durationSec);
  const header = buildSilentWavHeader(sampleRate, dataBytes);
  const baseHeaders = {
    "content-type": "audio/wav",
    "accept-ranges": "bytes",
    "cache-control": "no-store",
  };

  if (String(method || "GET").toUpperCase() === "HEAD") {
    return {
      status: 200,
      headers: {
        ...baseHeaders,
        "content-length": String(totalBytes),
      },
      body: new Uint8Array(0),
    };
  }

  const rangeHeader = String(rangeHeaderRaw || "").trim();
  const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
  if (match) {
    let start = match[1] ? Number(match[1]) : 0;
    let end = match[2] ? Number(match[2]) : totalBytes - 1;
    if (!Number.isFinite(start) || start < 0) start = 0;
    if (!match[1] && match[2]) {
      // suffix range bytes=-N
      const suffix = Number(match[2]);
      start = Math.max(0, totalBytes - (Number.isFinite(suffix) ? suffix : 0));
      end = totalBytes - 1;
    }
    if (!Number.isFinite(end) || end >= totalBytes) end = totalBytes - 1;
    // Cap each ranged chunk to 512 KiB so seeking stays instant & low-memory
    const maxChunk = 512 * 1024;
    if (end - start + 1 > maxChunk) end = start + maxChunk - 1;
    if (start >= totalBytes || start > end) {
      return {
        status: 416,
        headers: {
          ...baseHeaders,
          "content-range": `bytes */${totalBytes}`,
        },
        body: new Uint8Array(0),
      };
    }
    const len = end - start + 1;
    const body = new Uint8Array(len);
    body.fill(0x80); // unsigned 8-bit PCM silence
    if (start < 44) {
      const headerEnd = Math.min(44, end + 1);
      body.set(header.subarray(start, headerEnd), 0);
    }
    return {
      status: 206,
      headers: {
        ...baseHeaders,
        "content-range": `bytes ${start}-${end}/${totalBytes}`,
        "content-length": String(len),
      },
      body,
    };
  }

  const body = new Uint8Array(totalBytes);
  body.fill(0x80);
  body.set(header, 0);
  return {
    status: 200,
    headers: {
      ...baseHeaders,
      "content-length": String(totalBytes),
    },
    body,
  };
}

export function activate(ctx) {
  const { defineAsyncComponent, defineComponent, h, ref, reactive, watch } = ctx.vue;

  const state = reactive({
    enabled: DEFAULT_SETTINGS.enabled,
    baseUrl: DEFAULT_SETTINGS.baseUrl,
    speakerVolume: DEFAULT_SETTINGS.speakerVolume,
    savedPcVolume: null,
    connected: false,
    lastError: "",
    remoteTitle: "",
    remoteState: "stopped",
  });

  let silentOrigin = "";
  let silentForTrackKey = "";
  let lastTrackUrl = "";
  let lastTrackSnapshot = null;
  let lastPushedKey = "";
  let lastPushTime = 0;
  let myTrackSeq = -1;
  let ownsSpeaker = false;

  let isSyncingVolumeToHost = false;
  let lastHostVolumeSet = -1;
  let isReloadingLocalTrack = false;
  let skipNextTransformPushKey = "";
  let pendingReloadSeekSec = 0;
  let pendingReloadPause = false;
  let reloadRestoreTimer = null;

  let lastVolumeSendAt = 0;
  let pendingVolumeTimer = null;
  let pendingVolumeValue = null;

  function clearPendingVolumeTimer() {
    if (pendingVolumeTimer) {
      clearTimeout(pendingVolumeTimer);
      pendingVolumeTimer = null;
    }
    pendingVolumeValue = null;
  }

  function clearReloadRestoreTimer() {
    if (reloadRestoreTimer) {
      clearTimeout(reloadRestoreTimer);
      reloadRestoreTimer = null;
    }
  }

  function isCurrentLocalAudioSilent() {
    if (!silentOrigin) return false;
    const curTrack = ctx.player.currentTrack?.value;
    if (!curTrack) return true; // nothing playing -> safe to show speaker volume on native slider
    const key = trackKey(curTrack);
    return Boolean(key && silentForTrackKey === key);
  }

  function setHostVolumeSafe(vol) {
    const v = clampVolume(vol);
    isSyncingVolumeToHost = true;
    lastHostVolumeSet = v;
    try {
      ctx.player.setVolume(v);
    } catch (_) {}
    setTimeout(() => {
      isSyncingVolumeToHost = false;
    }, 150);
  }

  function mutePcWhileFallback() {
    try {
      const curVol = Number(ctx.player.volume?.value ?? 100);
      if (state.savedPcVolume === null && curVol > 0) {
        state.savedPcVolume = curVol;
      }
      setHostVolumeSafe(0);
    } catch (_) {}
  }

  function restorePcVolume() {
    try {
      const target = state.savedPcVolume !== null ? state.savedPcVolume : 80;
      setHostVolumeSafe(target);
      state.savedPcVolume = null;
    } catch (_) {}
  }

  async function ensureSilentServer() {
    if (silentOrigin) return silentOrigin;
    if (typeof ctx.webServer?.listen !== "function") {
      return "";
    }
    try {
      const result = await ctx.webServer.listen(async (request) => {
        if (request.path === "/silent.wav") {
          const rangeHeader =
            request.headers?.range ||
            request.headers?.Range ||
            "";
          const d = Number(request.query?.d || 240);
          return buildSilentWavResponse(request.method, d, rangeHeader);
        }
        return { status: 404, body: "not found" };
      });
      if (result && result.ok && result.origin) {
        silentOrigin = String(result.origin).replace(/\/+$/, "");
        return silentOrigin;
      }
    } catch (_) {}
    return "";
  }

  function makeSilentUrl(track) {
    if (!silentOrigin) return "";
    const dur = Math.max(10, extractDurationSec(track, ctx.player.duration?.value) || 240);
    const key = encodeURIComponent(trackKey(track) || "track");
    return `${silentOrigin}/silent.wav?d=${dur}&k=${key}&t=${Date.now()}`;
  }

  async function saveSettings() {
    await ctx.storage.set(STORAGE_KEY, {
      enabled: state.enabled,
      baseUrl: state.baseUrl,
      speakerVolume: state.speakerVolume,
      savedPcVolume: state.savedPcVolume,
    });
  }

  async function requestSpeaker(path, method = "GET", body = undefined, timeoutMs = 5000) {
    const url = normalizeBaseUrl(state.baseUrl) + path;
    const opts = {
      url,
      method,
      headers: { "Content-Type": "application/json" },
      responseType: "json",
      timeoutMs,
    };
    if (body !== undefined) opts.body = body;
    const resp = await ctx.net.request(opts);
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const data = resp.data;
    if (!data || data.ok !== true) {
      throw new Error(data?.error || "小雅音箱返回错误");
    }
    state.connected = true;
    state.lastError = "";
    if (data.status) {
      state.remoteState = String(data.status.state || "stopped");
      state.remoteTitle = String(data.status.track?.title || "");
      const volumeIdle = pendingVolumeTimer === null && Date.now() - lastVolumeSendAt > 450;
      if (typeof data.status.volume === "number" && volumeIdle) {
        const synced = clampVolume(data.status.volume);
        state.speakerVolume = synced;
        if (state.enabled && isCurrentLocalAudioSilent() && !isReloadingLocalTrack) {
          if (clampVolume(ctx.player.volume?.value) !== synced) {
            setHostVolumeSafe(synced);
          }
        }
      }
      if (
        ownsSpeaker &&
        myTrackSeq > 0 &&
        typeof data.status.trackSeq === "number" &&
        data.status.trackSeq !== myTrackSeq
      ) {
        ownsSpeaker = false;
      }
    }
    return data;
  }

  async function testConnection(showToast = true) {
    try {
      await requestSpeaker("/api/status", "GET", undefined, 3500);
      if (showToast) ctx.toast.success("已连接到小雅音箱");
      return true;
    } catch (err) {
      state.connected = false;
      state.lastError = err instanceof Error ? err.message : String(err);
      if (showToast) ctx.toast.error("连接小雅失败：" + state.lastError);
      return false;
    }
  }

  async function pushToSpeaker(track, url, seekSec = 0) {
    if (!url || (!url.startsWith("http://") && !url.startsWith("https://"))) {
      ctx.toast.warning("小雅音箱仅支持播放 HTTP/HTTPS 在线音频流");
      return false;
    }
    if (silentOrigin && url.startsWith(silentOrigin)) {
      return false;
    }
    const key = trackKey(track);
    const now = Date.now();
    if (key && key === lastPushedKey && now - lastPushTime < 1200 && seekSec <= 0) {
      return true;
    }
    lastPushedKey = key;
    lastPushTime = now;
    try {
      const data = await requestSpeaker(
        "/api/play",
        "POST",
        {
          track: {
            id: "echomusic:" + (key || now),
            title: String(track?.title || track?.name || "未知曲目"),
            artist: extractArtist(track),
            album: String(track?.album || track?.albumName || ""),
            cover: extractCover(track),
            duration: extractDurationSec(track, ctx.player.duration?.value),
            source: "url",
            url,
          },
        },
        10000,
      );
      if (typeof data?.status?.trackSeq === "number") {
        myTrackSeq = data.status.trackSeq;
        ownsSpeaker = true;
      }
      if (seekSec >= 2) {
        const pushedSeq = myTrackSeq;
        setTimeout(() => {
          if (ownsSpeaker && myTrackSeq === pushedSeq) {
            requestSpeaker("/api/control", "POST", { action: "seek", value: seekSec }).catch(() => {});
          }
        }, 900);
      }
      return true;
    } catch (err) {
      state.connected = false;
      state.lastError = err instanceof Error ? err.message : String(err);
      ctx.toast.error("推送到小雅失败：" + state.lastError);
      return false;
    }
  }

  async function sendControl(action, value = undefined, { requireOwner = false } = {}) {
    if (requireOwner) {
      try {
        const st = await requestSpeaker("/api/status", "GET", undefined, 3000);
        const remoteState = String(st?.status?.state || "stopped");
        if (
          !ownsSpeaker ||
          remoteState === "stopped" ||
          remoteState === "error" ||
          (myTrackSeq > 0 && st?.status?.trackSeq !== myTrackSeq)
        ) {
          ownsSpeaker = false;
          return false;
        }
      } catch (_) {
        return false;
      }
    }
    try {
      const body = value === undefined ? { action } : { action, value };
      await requestSpeaker("/api/control", "POST", body, 4000);
      if (action === "stop") ownsSpeaker = false;
      return true;
    } catch (err) {
      state.connected = false;
      state.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  function applySpeakerVolume(nextVol, { immediate = false, persist = false } = {}) {
    const v = clampVolume(nextVol);
    state.speakerVolume = v;

    const dispatch = async (targetVal) => {
      lastVolumeSendAt = Date.now();
      await sendControl("volume", targetVal);
      if (persist) {
        await saveSettings();
      }
    };

    if (immediate) {
      clearPendingVolumeTimer();
      void dispatch(v);
      return;
    }

    pendingVolumeValue = v;
    const elapsed = Date.now() - lastVolumeSendAt;
    if (elapsed >= 60 && !pendingVolumeTimer) {
      pendingVolumeValue = null;
      void dispatch(v);
      return;
    }
    if (!pendingVolumeTimer) {
      pendingVolumeTimer = setTimeout(() => {
        const toSend = pendingVolumeValue;
        pendingVolumeTimer = null;
        pendingVolumeValue = null;
        if (toSend !== null) {
          void dispatch(toSend);
        }
      }, Math.max(20, 60 - elapsed));
    }
  }

  async function reloadLocalTrack(track, seekSec, shouldPause, forSilentMode) {
    if (!track || typeof ctx.player.playTrack !== "function") return false;
    clearReloadRestoreTimer();
    isReloadingLocalTrack = true;
    pendingReloadSeekSec = Math.max(0, Number(seekSec) || 0);
    pendingReloadPause = Boolean(shouldPause);
    if (forSilentMode) {
      skipNextTransformPushKey = trackKey(track);
      silentForTrackKey = "";
    }
    try {
      if (typeof ctx.player.stop === "function") {
        await ctx.player.stop();
        await new Promise((r) => setTimeout(r, 90));
      }
      await ctx.player.playTrack(track);
    } catch (_) {
      isReloadingLocalTrack = false;
      skipNextTransformPushKey = "";
      return false;
    }

    // Fallback safety timer in case EchoMusic didn't re-run transform for the track
    reloadRestoreTimer = setTimeout(() => {
      const targetKey = trackKey(track);
      if (forSilentMode && state.enabled && silentForTrackKey !== targetKey) {
        // Keep PC safely muted so user never gets double audio
        setHostVolumeSafe(0);
        ctx.toast.info("切到下一首后，默认音量条将自动控制小雅音量");
      }
      isReloadingLocalTrack = false;
      skipNextTransformPushKey = "";
    }, 1800);
    return true;
  }

  async function setEnabled(next) {
    const enable = Boolean(next);
    if (enable === state.enabled) return;
    if (enable) {
      const ok = await testConnection(false);
      if (!ok) {
        ctx.toast.error("无法连接小雅音箱：" + (state.lastError || state.baseUrl));
        return;
      }
      const curVol = clampVolume(ctx.player.volume?.value ?? 80);
      if (state.savedPcVolume === null && curVol > 0) {
        state.savedPcVolume = curVol;
      }
      const curTrack = ctx.player.currentTrack?.value || lastTrackSnapshot;
      const curPos = Number(ctx.player.currentTime?.value || 0);
      const wasPlaying = Boolean(ctx.player.isPlaying?.value);

      // Start local silent WAV server BEFORE flipping enabled so transform can swap immediately
      const origin = await ensureSilentServer();
      state.enabled = true;
      silentForTrackKey = "";
      await saveSettings();

      if (curTrack && lastTrackUrl) {
        // Keep PC muted during the brief swap from real URL -> silent WAV
        setHostVolumeSafe(0);
        await pushToSpeaker(curTrack, lastTrackUrl, curPos);
        if (!wasPlaying) {
          await sendControl("pause");
        }
        if (origin) {
          ctx.toast.success("已切换至小雅 Home 音箱 · 原生音量条已接管音箱音量");
          await reloadLocalTrack(curTrack, curPos, !wasPlaying, true);
        } else {
          ctx.toast.warning("当前 EchoMusic 版本不支持静音流，已自动静音电脑");
        }
      } else {
        // Nothing playing locally -> safe to show speaker volume right away!
        if (origin) {
          setHostVolumeSafe(state.speakerVolume);
          ctx.toast.success("已切换至小雅 Home 音箱 · 原生音量条已接管音箱音量");
        } else {
          setHostVolumeSafe(0);
          ctx.toast.warning("当前 EchoMusic 版本不支持静音流，已自动静音电脑");
        }
      }
    } else {
      clearReloadRestoreTimer();
      isReloadingLocalTrack = false;
      skipNextTransformPushKey = "";
      const curTrack = ctx.player.currentTrack?.value || lastTrackSnapshot;
      const curPos = Number(ctx.player.currentTime?.value || 0);
      const wasPlaying = Boolean(ctx.player.isPlaying?.value);
      const hadSilentTrack = Boolean(silentForTrackKey);

      state.enabled = false;
      silentForTrackKey = "";
      await sendControl("stop");
      restorePcVolume();
      await saveSettings();

      if (hadSilentTrack && curTrack) {
        await reloadLocalTrack(curTrack, curPos, !wasPlaying, false);
      }
      ctx.toast.info("已切回电脑扬声器播放");
    }
  }

  // Watch EchoMusic's NATIVE volume slider so it directly controls Xiaoya speaker volume
  watch(
    () => ctx.player.volume?.value,
    (newVal) => {
      if (!state.enabled) return;
      if (isSyncingVolumeToHost || isReloadingLocalTrack) return;
      const v = clampVolume(newVal);
      if (v === lastHostVolumeSet && v === state.speakerVolume) return;
      // Never mirror volume changes if local real audio is playing (fallback mute guard)
      if (!isCurrentLocalAudioSilent()) return;
      lastHostVolumeSet = v;
      applySpeakerVolume(v, { immediate: false, persist: true });
    },
  );

  // Restore persisted settings & start silent server
  void ensureSilentServer().then(() => {
    ctx.storage.get(STORAGE_KEY).then(async (saved) => {
      if (saved && typeof saved === "object") {
        if (typeof saved.baseUrl === "string") state.baseUrl = normalizeBaseUrl(saved.baseUrl);
        if (typeof saved.speakerVolume === "number") {
          state.speakerVolume = clampVolume(saved.speakerVolume);
        }
        if (typeof saved.savedPcVolume === "number") {
          state.savedPcVolume = clampVolume(saved.savedPcVolume);
        }
        if (saved.enabled === true) {
          const ok = await testConnection(false);
          if (ok) {
            state.enabled = true;
            if (silentOrigin && !ctx.player.isPlaying?.value) {
              setHostVolumeSafe(state.speakerVolume);
            } else if (!silentOrigin) {
              mutePcWhileFallback();
            }
          }
        }
      }
    });
  });

  // Intercept audio source: push real URL to Xiaoya & return local silent WAV so native volume slider controls Xiaoya!
  ctx.player.audioSource.register({
    id: "xiaoya-speaker-tap",
    order: 900,
    match() {
      return true;
    },
    async transform({ track, source }) {
      const url = String(source?.url || "");
      if (!url) return null;
      // Ignore our own silent WAV URL
      if (silentOrigin && url.startsWith(silentOrigin)) {
        return null;
      }
      if (!/^https?:\/\//i.test(url)) {
        return null;
      }

      const key = trackKey(track);
      lastTrackUrl = url;
      lastTrackSnapshot = track;

      if (!state.enabled) {
        return null;
      }

      const skipPush = Boolean(skipNextTransformPushKey && skipNextTransformPushKey === key);
      if (skipPush) {
        skipNextTransformPushKey = "";
      } else {
        void pushToSpeaker(track, url, 0);
      }

      const origin = await ensureSilentServer();
      if (origin) {
        silentForTrackKey = key;
        const silentUrl = makeSilentUrl(track);
        // After real -> silent swap settles, show Xiaoya's volume on EchoMusic's native slider
        const targetSeek = isReloadingLocalTrack ? pendingReloadSeekSec : 0;
        const targetPause = isReloadingLocalTrack ? pendingReloadPause : false;
        setTimeout(() => {
          if (!state.enabled || silentForTrackKey !== key) return;
          if (targetSeek >= 1) {
            try {
              ctx.player.seek(targetSeek);
            } catch (_) {}
          }
          if (targetPause && ctx.player.isPlaying?.value) {
            try {
              ctx.player.toggle();
            } catch (_) {}
          }
          setHostVolumeSafe(state.speakerVolume);
          clearReloadRestoreTimer();
          isReloadingLocalTrack = false;
        }, 220);
        return silentUrl;
      }

      // Fallback if webServer is unavailable on older EchoMusic versions
      mutePcWhileFallback();
      return null;
    },
  });

  // Mirror transport events to Xiaoya speaker when enabled
  ctx.events.onPlay((payload) => {
    if (!state.enabled || isReloadingLocalTrack) return;
    if (!isCurrentLocalAudioSilent()) {
      setHostVolumeSafe(0);
    }
    const key = trackKey(payload?.track);
    if (ownsSpeaker && key && key === lastPushedKey) {
      void sendControl("resume", undefined, { requireOwner: true }).then((ok) => {
        if (!ok && lastTrackUrl && (payload?.track || lastTrackSnapshot)) {
          void pushToSpeaker(payload?.track || lastTrackSnapshot, lastTrackUrl, Number(payload?.currentTime || 0));
        }
      });
    } else if (lastTrackUrl && (payload?.track || lastTrackSnapshot)) {
      void pushToSpeaker(payload?.track || lastTrackSnapshot, lastTrackUrl, Number(payload?.currentTime || 0));
    }
  });

  ctx.events.onPause(() => {
    if (!state.enabled || !ownsSpeaker || isReloadingLocalTrack) return;
    void sendControl("pause", undefined, { requireOwner: true });
  });

  ctx.events.onSeek((payload) => {
    if (!state.enabled || !ownsSpeaker || isReloadingLocalTrack) return;
    const sec = Number(payload?.currentTime || 0);
    if (Number.isFinite(sec) && sec >= 0) {
      void sendControl("seek", sec, { requireOwner: true });
    }
  });

  // Single native-looking playerbar toggle button (no duplicate volume icon!)
  ctx.ui.playerbar.register({
    id: "toggle-xiaoya-speaker",
    title: "小雅音箱",
    icon: "tabler:device-speaker",
    tooltip: "一键切换 电脑扬声器 / 小雅 Home 音箱（原生音量条自动对应当前设备）",
    defaultPlacement: "right",
    order: 50,
    badge: () => (state.enabled ? "雅" : null),
    badgeTitle: "小雅音箱输出状态",
    badgeDefaultVisible: true,
    onClick: async () => {
      await setEnabled(!state.enabled);
    },
  });

  // Shared Vue control panel for both Settings & Sidebar Page
  const Button = defineAsyncComponent(ctx.ui.components.Button);
  const Switch = defineAsyncComponent(ctx.ui.components.Switch);

  const ControlPanel = defineComponent({
    setup() {
      const urlDraft = ref(state.baseUrl);
      const testing = ref(false);

      const saveUrlAndTest = async () => {
        testing.value = true;
        try {
          state.baseUrl = normalizeBaseUrl(urlDraft.value);
          urlDraft.value = state.baseUrl;
          await saveSettings();
          await testConnection(true);
        } finally {
          testing.value = false;
        }
      };

      const onVolumeChange = (e) => {
        const v = clampVolume(e.target.value);
        applySpeakerVolume(v, { immediate: false, persist: false });
        if (state.enabled && isCurrentLocalAudioSilent()) {
          setHostVolumeSafe(v);
        }
      };

      const onVolumeCommit = (e) => {
        const v = clampVolume(e.target.value);
        applySpeakerVolume(v, { immediate: true, persist: true });
        if (state.enabled && isCurrentLocalAudioSilent()) {
          setHostVolumeSafe(v);
        }
      };

      return () =>
        h("div", { style: "display:grid;gap:14px;max-width:520px;padding:6px 0;" }, [
          h(
            "div",
            {
              style:
                "display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-radius:12px;border:1px solid rgba(128,128,128,.22);",
            },
            [
              h("div", {}, [
                h("div", { style: "font-weight:700;font-size:14px;" }, "输出到小雅 Home 音箱"),
                h(
                  "div",
                  { style: "font-size:12px;opacity:.7;margin-top:2px;" },
                  state.enabled
                    ? state.connected
                      ? "已连接 · 原生音量条直接控制小雅音量，本机静音流输出"
                      : "未连接：" + (state.lastError || "请检查网络")
                    : "当前使用电脑扬声器播放，原生音量条控制本机音量",
                ),
              ]),
              h(Switch, {
                modelValue: state.enabled,
                "onUpdate:modelValue": (val) => {
                  void setEnabled(Boolean(val));
                },
              }),
            ],
          ),
          h(
            "div",
            {
              style:
                "display:grid;gap:8px;padding:12px 14px;border-radius:12px;border:1px solid rgba(128,128,128,.22);",
            },
            [
              h("div", { style: "font-weight:600;font-size:13px;" }, "小雅音箱地址（局域网 IP:端口）"),
              h("div", { style: "display:flex;gap:8px;" }, [
                h("input", {
                  type: "text",
                  value: urlDraft.value,
                  placeholder: "http://192.168.1.100:8080",
                  onInput: (e) => {
                    urlDraft.value = e.target.value;
                  },
                  style:
                    "flex:1;padding:7px 10px;border-radius:8px;border:1px solid rgba(128,128,128,.3);background:transparent;color:inherit;font-size:13px;",
                }),
                h(
                  Button,
                  { size: "xs", disabled: testing.value, onClick: saveUrlAndTest },
                  { default: () => (testing.value ? "测试中..." : "保存并测试") },
                ),
              ]),
              state.remoteTitle
                ? h(
                    "div",
                    { style: "font-size:12px;opacity:.75;" },
                    `音箱当前曲目：${state.remoteTitle}（${state.remoteState}）`,
                  )
                : null,
            ],
          ),
          h(
            "div",
            {
              style:
                "display:grid;gap:8px;padding:12px 14px;border-radius:12px;border:1px solid rgba(128,128,128,.22);",
            },
            [
              h("div", { style: "display:flex;justify-content:space-between;font-size:13px;" }, [
                h("span", { style: "font-weight:600;" }, "小雅硬件音量"),
                h("span", {}, state.speakerVolume <= 0 ? "静音" : `${state.speakerVolume}%`),
              ]),
              h("input", {
                type: "range",
                min: 0,
                max: 100,
                value: state.speakerVolume,
                onInput: onVolumeChange,
                onChange: onVolumeCommit,
                style: "width:100%;",
              }),
              h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;" }, [
                h(
                  Button,
                  {
                    size: "xs",
                    onClick: () => sendControl(state.remoteState === "playing" ? "pause" : "resume"),
                  },
                  { default: () => (state.remoteState === "playing" ? "暂停音箱" : "继续音箱") },
                ),
                h(
                  Button,
                  { size: "xs", onClick: () => sendControl("stop") },
                  { default: () => "停止音箱" },
                ),
              ]),
            ],
          ),
        ]);
    },
  });

  ctx.ui.settings.define({
    title: "小雅 Home 音箱",
    component: ControlPanel,
  });

  ctx.ui.addPage({
    id: "xiaoya-speaker",
    title: "小雅音箱",
    icon: "tabler:device-speaker",
    component: ControlPanel,
    sidebar: true,
  });

  // Restore PC volume and close local silent WAV server on deactivate
  ctx.dispose(() => {
    clearPendingVolumeTimer();
    clearReloadRestoreTimer();
    if (typeof ctx.webServer?.close === "function") {
      try {
        void ctx.webServer.close();
      } catch (_) {}
    }
    if (state.enabled) {
      void sendControl("stop");
      restorePcVolume();
    }
  });
}
