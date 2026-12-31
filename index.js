/* EchoMusic -> 小雅 Home 音箱输出插件 (xiaoya-web) */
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

function volumeIconFor(vol) {
  if (vol <= 0) return "tabler:volume-off";
  if (vol < 50) return "tabler:volume-2";
  return "tabler:volume";
}

function clampVolume(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function activate(ctx) {
  const { defineAsyncComponent, defineComponent, h, ref, reactive } = ctx.vue;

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

  const popoverOpen = ref(false);
  const popoverPos = reactive({ left: null, right: 28, bottom: 92 });
  const isDraggingVolume = ref(false);
  let lastNonZeroSpeakerVolume = state.speakerVolume > 0 ? state.speakerVolume : 35;

  let lastTrackKey = "";
  let lastTrackUrl = "";
  let lastTrackSnapshot = null;
  let lastPushedKey = "";
  let lastPushTime = 0;
  let myTrackSeq = -1;
  let ownsSpeaker = false;

  let lastVolumeSendAt = 0;
  let pendingVolumeTimer = null;
  let pendingVolumeValue = null;
  let lastRegisteredVolumeIcon = "";
  let lastPointerDown = null;
  let popoverOpenedAt = 0;
  let mountedPopoverDispose = null;

  function clearPendingVolumeTimer() {
    if (pendingVolumeTimer) {
      clearTimeout(pendingVolumeTimer);
      pendingVolumeTimer = null;
    }
    pendingVolumeValue = null;
  }

  function updateVolumeIconIfNeeded() {
    const nextIcon = volumeIconFor(state.speakerVolume);
    if (nextIcon === lastRegisteredVolumeIcon) return;
    lastRegisteredVolumeIcon = nextIcon;
    registerVolumeButton(nextIcon);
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
      if (
        typeof data.status.volume === "number" &&
        !isDraggingVolume.value &&
        pendingVolumeTimer === null
      ) {
        const synced = clampVolume(data.status.volume);
        state.speakerVolume = synced;
        if (synced > 0) lastNonZeroSpeakerVolume = synced;
        updateVolumeIconIfNeeded();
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
        setTimeout(() => {
          requestSpeaker("/api/control", "POST", { action: "seek", value: seekSec }).catch(() => {});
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
    if (v > 0) lastNonZeroSpeakerVolume = v;
    updateVolumeIconIfNeeded();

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
    if (elapsed >= 70 && !pendingVolumeTimer) {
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
      }, Math.max(20, 70 - elapsed));
    }
  }

  function toggleSpeakerMute() {
    if (state.speakerVolume > 0) {
      lastNonZeroSpeakerVolume = state.speakerVolume;
      applySpeakerVolume(0, { immediate: true, persist: true });
    } else {
      const restore = lastNonZeroSpeakerVolume > 0 ? lastNonZeroSpeakerVolume : 35;
      applySpeakerVolume(restore, { immediate: true, persist: true });
    }
  }

  function mutePcForSpeaker() {
    try {
      const curVol = Number(ctx.player.volume?.value ?? 100);
      if (state.savedPcVolume === null && curVol > 0) {
        state.savedPcVolume = curVol;
      }
      ctx.player.setVolume(0);
    } catch (_) {}
  }

  function restorePcVolume() {
    try {
      const target = state.savedPcVolume !== null ? state.savedPcVolume : 80;
      ctx.player.setVolume(target);
      state.savedPcVolume = null;
    } catch (_) {}
  }

  function closePopover() {
    popoverOpen.value = false;
    isDraggingVolume.value = false;
  }

  function updatePopoverPosition() {
    const popoverWidth = 256;
    let rect = null;
    if (lastPointerDown && Date.now() - lastPointerDown.time < 500 && lastPointerDown.rect) {
      rect = lastPointerDown.rect;
    }
    if (!rect) {
      const btn = document.querySelector(
        'button[aria-label*="小雅音量"], button[title*="小雅音量"], [data-playerbar-id*="xiaoya-volume"]',
      );
      if (btn && typeof btn.getBoundingClientRect === "function") {
        rect = btn.getBoundingClientRect();
      }
    }
    if (rect && rect.width > 0 && rect.height > 0) {
      const centerX = rect.left + rect.width / 2;
      const clampedLeft = Math.max(
        12,
        Math.min(window.innerWidth - popoverWidth - 12, Math.round(centerX - popoverWidth / 2)),
      );
      const bottom = Math.max(
        76,
        Math.min(window.innerHeight - 150, Math.round(window.innerHeight - rect.top + 12)),
      );
      popoverPos.left = clampedLeft;
      popoverPos.right = null;
      popoverPos.bottom = bottom;
    } else {
      popoverPos.left = null;
      popoverPos.right = 28;
      popoverPos.bottom = 92;
    }
  }

  function toggleVolumePopover() {
    if (!state.enabled) {
      closePopover();
      return;
    }
    if (popoverOpen.value) {
      closePopover();
      return;
    }
    updatePopoverPosition();
    popoverOpenedAt = Date.now();
    popoverOpen.value = true;
    // Refresh live speaker volume in case it was changed via voice / phone / hardware keys.
    void testConnection(false);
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
      state.enabled = true;
      mutePcForSpeaker();
      await saveSettings();
      ctx.toast.success("已切换至小雅 Home 音箱播放");
      const curTrack = ctx.player.currentTrack?.value || lastTrackSnapshot;
      const curPos = Number(ctx.player.currentTime?.value || 0);
      if (lastTrackUrl && curTrack) {
        await pushToSpeaker(curTrack, lastTrackUrl, curPos);
        if (!ctx.player.isPlaying?.value) {
          await sendControl("pause");
        }
      }
    } else {
      closePopover();
      state.enabled = false;
      await sendControl("stop");
      restorePcVolume();
      await saveSettings();
      ctx.toast.info("已切回电脑扬声器播放");
    }
  }

  // Restore persisted settings
  ctx.storage.get(STORAGE_KEY).then(async (saved) => {
    if (saved && typeof saved === "object") {
      if (typeof saved.baseUrl === "string") state.baseUrl = normalizeBaseUrl(saved.baseUrl);
      if (typeof saved.speakerVolume === "number") {
        const v = clampVolume(saved.speakerVolume);
        state.speakerVolume = v;
        if (v > 0) lastNonZeroSpeakerVolume = v;
        updateVolumeIconIfNeeded();
      }
      if (typeof saved.savedPcVolume === "number") state.savedPcVolume = saved.savedPcVolume;
      if (saved.enabled === true) {
        const ok = await testConnection(false);
        if (ok) {
          state.enabled = true;
          mutePcForSpeaker();
        }
      }
    }
  });

  // Capture resolved audio URL from EchoMusic (catalog / cloud / fallback)
  ctx.player.audioSource.register({
    id: "xiaoya-speaker-tap",
    order: 900,
    transformStages: ["catalog", "cloud"],
    match() {
      return true;
    },
    async transform({ track, source }) {
      const url = String(source?.url || "");
      if (url) {
        lastTrackUrl = url;
        lastTrackKey = trackKey(track);
        lastTrackSnapshot = track;
        if (state.enabled) {
          mutePcForSpeaker();
          void pushToSpeaker(track, url, 0);
        }
      }
      // Never alter EchoMusic's own source so lyrics/timeline/queue stay 100% intact
      return null;
    },
  });

  // Mirror transport events to Xiaoya speaker when enabled
  ctx.events.onPlay((payload) => {
    if (!state.enabled) return;
    mutePcForSpeaker();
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
    if (!state.enabled || !ownsSpeaker) return;
    void sendControl("pause", undefined, { requireOwner: true });
  });

  ctx.events.onSeek((payload) => {
    if (!state.enabled || !ownsSpeaker) return;
    const sec = Number(payload?.currentTime || 0);
    if (Number.isFinite(sec) && sec >= 0) {
      void sendControl("seek", sec, { requireOwner: true });
    }
  });

  // Register playerbar quick-toggle button (native EchoMusic layout)
  ctx.ui.playerbar.register({
    id: "toggle-xiaoya-speaker",
    title: "小雅音箱",
    icon: "tabler:device-speaker",
    tooltip: "一键切换 电脑扬声器 / 小雅 Home 音箱",
    defaultPlacement: "right",
    order: 50,
    badge: () => (state.enabled ? "雅" : null),
    badgeTitle: "小雅音箱输出状态",
    badgeDefaultVisible: true,
    onClick: async () => {
      await setEnabled(!state.enabled);
    },
  });

  // Register quick playerbar speaker volume control next to the toggle button
  function registerVolumeButton(iconName) {
    ctx.ui.playerbar.register({
      id: "xiaoya-volume",
      title: "小雅音量",
      icon: iconName,
      tooltip: "快速调节小雅 Home 音箱音量（点击打开滑块）",
      defaultPlacement: "right",
      order: 51,
      badge: () => (state.enabled ? (state.speakerVolume <= 0 ? "静音" : `${state.speakerVolume}%`) : null),
      badgeTitle: "小雅音量百分比",
      badgeDefaultVisible: true,
      visible: () => state.enabled,
      onClick: () => {
        toggleVolumePopover();
      },
    });
  }
  lastRegisteredVolumeIcon = volumeIconFor(state.speakerVolume);
  registerVolumeButton(lastRegisteredVolumeIcon);

  // Inject styles for floating volume popover (theme-adaptive)
  ctx.css.inject(
    `
    .xiaoya-vol-popover {
      position: fixed;
      width: 256px;
      padding: 12px 14px;
      border-radius: 14px;
      background: var(--color-elevated, var(--color-bg-elevated, rgba(30, 32, 36, 0.94)));
      color: var(--color-text-main, var(--color-text, #f3f4f6));
      border: 1px solid rgba(128, 128, 128, 0.24);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.34);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      z-index: 9999;
      user-select: none;
      display: grid;
      gap: 10px;
      font-size: 13px;
    }
    .xiaoya-vol-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .xiaoya-vol-title {
      font-weight: 600;
      font-size: 13px;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .xiaoya-vol-pct {
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: var(--color-primary, #1ed760);
      font-size: 13px;
    }
    .xiaoya-vol-slider-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 2px 0;
    }
    .xiaoya-vol-range {
      -webkit-appearance: none;
      appearance: none;
      width: 100%;
      height: 6px;
      border-radius: 999px;
      outline: none;
      cursor: pointer;
    }
    .xiaoya-vol-range::-webkit-slider-thumb {
      -webkit-appearance: none;
      appearance: none;
      width: 14px;
      height: 14px;
      border-radius: 50%;
      background: #ffffff;
      border: 2px solid var(--color-primary, #1ed760);
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
      cursor: pointer;
      transition: transform 0.12s ease;
    }
    .xiaoya-vol-range::-webkit-slider-thumb:hover {
      transform: scale(1.12);
    }
    .xiaoya-vol-actions {
      display: grid;
      grid-template-columns: 1fr 1.2fr 1fr;
      gap: 6px;
    }
    .xiaoya-vol-btn {
      height: 28px;
      border-radius: 8px;
      border: 1px solid rgba(128, 128, 128, 0.24);
      background: rgba(128, 128, 128, 0.12);
      color: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    .xiaoya-vol-btn:hover {
      background: rgba(128, 128, 128, 0.24);
      border-color: rgba(128, 128, 128, 0.42);
    }
    .xiaoya-vol-btn.is-active {
      color: var(--color-primary, #1ed760);
      border-color: var(--color-primary, #1ed760);
    }
    .xiaoya-vol-hint {
      font-size: 11px;
      opacity: 0.68;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .xiaoya-vol-hint-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    `,
    { id: "xiaoya-volume-popover-style" },
  );

  // Floating quick volume popover mounted at document body so playerbar clipping never affects it
  const VolumePopover = defineComponent({
    setup() {
      const onWheel = (e) => {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 2 : -2;
        applySpeakerVolume(state.speakerVolume + delta, { immediate: false, persist: true });
      };

      return () => {
        if (!popoverOpen.value || !state.enabled) return null;
        const pct = clampVolume(state.speakerVolume);
        const posStyle =
          popoverPos.left !== null
            ? `left:${popoverPos.left}px;bottom:${popoverPos.bottom}px;`
            : `right:${popoverPos.right}px;bottom:${popoverPos.bottom}px;`;
        const trackBg = `background:linear-gradient(to right, var(--color-primary, #1ed760) 0%, var(--color-primary, #1ed760) ${pct}%, rgba(128,128,128,0.28) ${pct}%, rgba(128,128,128,0.28) 100%);`;

        return h(
          "div",
          {
            id: "xiaoya-volume-popover-root",
            class: "xiaoya-vol-popover no-drag",
            style: posStyle,
            onWheel,
            onPointerdown: (e) => e.stopPropagation(),
            onClick: (e) => e.stopPropagation(),
          },
          [
            h("div", { class: "xiaoya-vol-header" }, [
              h("span", { class: "xiaoya-vol-title" }, "小雅 Home 音量"),
              h("span", { class: "xiaoya-vol-pct" }, pct <= 0 ? "静音" : `${pct}%`),
            ]),
            h("div", { class: "xiaoya-vol-slider-wrap" }, [
              h("input", {
                type: "range",
                class: "xiaoya-vol-range",
                min: 0,
                max: 100,
                step: 1,
                value: pct,
                style: trackBg,
                onPointerdown: () => {
                  isDraggingVolume.value = true;
                },
                onPointerup: () => {
                  isDraggingVolume.value = false;
                },
                onPointercancel: () => {
                  isDraggingVolume.value = false;
                },
                onInput: (e) => {
                  isDraggingVolume.value = true;
                  applySpeakerVolume(e.target.value, { immediate: false, persist: false });
                },
                onChange: (e) => {
                  isDraggingVolume.value = false;
                  applySpeakerVolume(e.target.value, { immediate: true, persist: true });
                },
              }),
            ]),
            h("div", { class: "xiaoya-vol-actions" }, [
              h(
                "button",
                {
                  type: "button",
                  class: "xiaoya-vol-btn",
                  onClick: () => applySpeakerVolume(pct - 5, { immediate: true, persist: true }),
                },
                "-5%",
              ),
              h(
                "button",
                {
                  type: "button",
                  class: "xiaoya-vol-btn" + (pct <= 0 ? " is-active" : ""),
                  onClick: () => toggleSpeakerMute(),
                },
                pct <= 0 ? "恢复音量" : "静音",
              ),
              h(
                "button",
                {
                  type: "button",
                  class: "xiaoya-vol-btn",
                  onClick: () => applySpeakerVolume(pct + 5, { immediate: true, persist: true }),
                },
                "+5%",
              ),
            ]),
            h("div", { class: "xiaoya-vol-hint" }, [
              h(
                "span",
                { class: "xiaoya-vol-hint-text" },
                state.connected ? "支持滚轮微调 · 电脑已自动静音" : "未连接：" + (state.lastError || "请检查网络"),
              ),
            ]),
          ],
        );
      };
    },
  });

  if (typeof ctx.ui.mount === "function") {
    mountedPopoverDispose = ctx.ui.mount("body", VolumePopover, {
      id: "xiaoya-volume-popover",
      position: "append",
    });
  }

  const onDocumentPointerDown = (e) => {
    const btn = e.target?.closest?.("button");
    if (btn && typeof btn.getBoundingClientRect === "function") {
      lastPointerDown = {
        time: Date.now(),
        rect: btn.getBoundingClientRect(),
      };
    }
    if (!popoverOpen.value) return;
    if (Date.now() - popoverOpenedAt < 180) return;
    const root = document.getElementById("xiaoya-volume-popover-root");
    if (root && root.contains(e.target)) return;
    closePopover();
  };

  const onDocumentKeyDown = (e) => {
    if (e.key === "Escape" && popoverOpen.value) {
      closePopover();
    }
  };

  const onWindowResize = () => {
    if (popoverOpen.value) updatePopoverPosition();
  };

  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  document.addEventListener("keydown", onDocumentKeyDown, true);
  window.addEventListener("resize", onWindowResize);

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
        isDraggingVolume.value = true;
        applySpeakerVolume(e.target.value, { immediate: false, persist: false });
      };

      const onVolumeCommit = (e) => {
        isDraggingVolume.value = false;
        applySpeakerVolume(e.target.value, { immediate: true, persist: true });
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
                      ? "已连接 · 电脑已自动静音，可点播放栏音量图标快调"
                      : "未连接：" + (state.lastError || "请检查网络")
                    : "当前使用电脑扬声器播放",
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
                  placeholder: DEFAULT_SETTINGS.baseUrl,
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
                    onClick: () => toggleSpeakerMute(),
                  },
                  { default: () => (state.speakerVolume <= 0 ? "恢复音量" : "静音音箱") },
                ),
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

  // Restore PC volume and clean up DOM listeners/mounts on deactivate
  ctx.dispose(() => {
    clearPendingVolumeTimer();
    closePopover();
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    document.removeEventListener("keydown", onDocumentKeyDown, true);
    window.removeEventListener("resize", onWindowResize);
    if (typeof mountedPopoverDispose === "function") {
      try {
        mountedPopoverDispose();
      } catch (_) {}
      mountedPopoverDispose = null;
    }
    if (state.enabled) {
      void sendControl("stop");
      restorePcVolume();
    }
  });
}
