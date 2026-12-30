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

  let lastTrackKey = "";
  let lastTrackUrl = "";
  let lastTrackSnapshot = null;
  let lastPushedKey = "";
  let lastPushTime = 0;
  let myTrackSeq = -1;
  let ownsSpeaker = false;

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
      if (typeof data.status.volume === "number") {
        state.speakerVolume = Math.max(0, Math.min(100, Math.round(data.status.volume)));
      }
      if (ownsSpeaker && myTrackSeq > 0 && typeof data.status.trackSeq === "number" && data.status.trackSeq !== myTrackSeq) {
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
        if (!ownsSpeaker || (myTrackSeq > 0 && st?.status?.trackSeq !== myTrackSeq)) {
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
      if (typeof saved.speakerVolume === "number") state.speakerVolume = saved.speakerVolume;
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
        const v = Math.max(0, Math.min(100, Number(e.target.value) || 0));
        state.speakerVolume = v;
      };

      const onVolumeCommit = async (e) => {
        const v = Math.max(0, Math.min(100, Number(e.target.value) || 0));
        state.speakerVolume = v;
        await sendControl("volume", v);
        await saveSettings();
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
                      ? "已连接 · 电脑已自动静音，歌词与进度同步"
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
                h("span", {}, `${state.speakerVolume}%`),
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
              h("div", { style: "display:flex;gap:8px;" }, [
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

  // Restore PC volume on deactivate
  ctx.dispose(() => {
    if (state.enabled) {
      void sendControl("stop");
      restorePcVolume();
    }
  });
}
