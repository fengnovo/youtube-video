// YouTube AI 中文配音 — content script
// 流程：抓取英文字幕(带时间轴) → AI 翻译成中文 → 按时间轴 TTS 同步播放，静音原声。
(() => {
  if (window.__ytAiDubLoaded) return;
  window.__ytAiDubLoaded = true;

  // ---------------- 设置 ----------------

  const DEFAULT_SETTINGS = {
    translator: "google", // google | qwen
    tts: "browser", // browser | qwen
    apiKey: "",
    qwenModel: "qwen-plus",
    ttsVoice: "Cherry",
    rate: 1.0,
  };
  let settings = { ...DEFAULT_SETTINGS };
  chrome.storage.sync.get(DEFAULT_SETTINGS, (v) => (settings = { ...DEFAULT_SETTINGS, ...v }));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    for (const k of Object.keys(changes)) settings[k] = changes[k].newValue;
  });

  // ---------------- 全局状态 ----------------

  const app = {
    enabled: false,
    videoId: null,
    chunks: [], // {idx,start,end,text,zh,audioUrl}
    loading: false,
    translatedCount: 0,
    ptr: 0, // 下一个待播放的块索引（顺序推进）
    speaking: false,
    lastRate: 1.0, // 上一句语速，用于平滑过渡
    currentUtterance: null,
    speakToken: 0, // 防止过期的异步 TTS 回来后还播放
    prevMuted: false,
    audioEl: null, // qwen-tts 播放器
    btn: null,
    statusEl: null,
    tickTimer: null,
  };

  // ---------------- 工具 ----------------

  const $ = (sel, root) => (root || document).querySelector(sel);

  function getVideoId() {
    try {
      return new URL(location.href).searchParams.get("v");
    } catch (e) {
      return null;
    }
  }

  function getVideo() {
    return $("#movie_player video") || $("video.html5-main-video");
  }

  function setStatus(text, kind) {
    if (!app.statusEl) return;
    app.statusEl.textContent = text || "";
    app.statusEl.dataset.kind = kind || "info";
  }

  function sendBg(msg) {
    return chrome.runtime.sendMessage(msg).then((res) => {
      if (!res) throw new Error("后台无响应");
      if (!res.ok) throw new Error(res.error || "未知错误");
      return res.data;
    });
  }

  // ---------------- UI 注入 ----------------

  function mountUi() {
    if (!getVideoId()) return; // 不在观看页
    if (document.getElementById("yt-ai-dub-bar")) return;
    const below = $("#below"); // 播放器正下方的信息栏容器
    if (!below) return;

    const bar = document.createElement("div");
    bar.id = "yt-ai-dub-bar";

    const btn = document.createElement("button");
    btn.id = "yt-ai-dub-btn";
    btn.innerHTML = "🎙️ <span>AI 中文配音</span>";
    btn.addEventListener("click", onToggle);

    const status = document.createElement("span");
    status.id = "yt-ai-dub-status";

    const gear = document.createElement("button");
    gear.id = "yt-ai-dub-gear";
    gear.title = "配音设置";
    gear.textContent = "⚙️";
    gear.addEventListener("click", () => chrome.runtime.sendMessage({ type: "openOptions" }));

    bar.append(btn, status, gear);
    below.prepend(bar);
    app.btn = btn;
    app.statusEl = status;
    refreshBtn();
  }

  function refreshBtn() {
    if (!app.btn) return;
    app.btn.classList.toggle("on", app.enabled);
    app.btn.querySelector("span").textContent = app.enabled ? "关闭中文配音" : "AI 中文配音";
  }

  // ---------------- 与页面主世界(page-hook.js)的通信桥 ----------------
  // YouTube 2024 起对 /api/timedtext 加了 pot 令牌校验，插件直接请求会返回空。
  // 播放器自己的请求带合法令牌，所以由 page-hook.js 截获播放器的字幕数据转发过来。

  const bridge = {
    captured: [], // {url, status, body}
    waiters: [], // {match, resolve, timer}
    tracksWaiter: null,
  };

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__ytAiDub !== "fromPage") return;
    const d = ev.data;
    if (d.kind === "timedtext" && d.status === 200 && d.body) {
      bridge.captured.push(d);
      if (bridge.captured.length > 20) bridge.captured.shift();
      bridge.waiters = bridge.waiters.filter((w) => {
        if (!w.match(d.url)) return true;
        clearTimeout(w.timer);
        w.resolve(d);
        return false;
      });
    } else if (d.kind === "tracks" && bridge.tracksWaiter) {
      const w = bridge.tracksWaiter;
      bridge.tracksWaiter = null;
      clearTimeout(w.timer);
      d.error && !d.tracks ? w.reject(new Error(d.error)) : w.resolve(d.tracks || []);
    }
  });

  function pageCmd(cmd, payload) {
    window.postMessage({ __ytAiDub: "toPage", cmd, ...(payload || {}) }, location.origin);
  }

  function getPlayerTracks(timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        bridge.tracksWaiter = null;
        reject(new Error("读取字幕轨道超时"));
      }, timeoutMs);
      bridge.tracksWaiter = { resolve, reject, timer };
      pageCmd("getTracks");
    });
  }

  function timedtextMatches(url, videoId) {
    try {
      const u = new URL(url, location.origin);
      return (
        u.searchParams.get("v") === videoId &&
        (u.searchParams.get("lang") || "").toLowerCase().startsWith("en")
      );
    } catch (e) {
      return false;
    }
  }

  function waitForTimedtext(videoId, timeoutMs) {
    return new Promise((resolve, reject) => {
      const match = (url) => timedtextMatches(url, videoId);
      const timer = setTimeout(() => {
        bridge.waiters = bridge.waiters.filter((w) => w.timer !== timer);
        reject(new Error("未能截获字幕数据，请确认视频正在播放后重试"));
      }, timeoutMs);
      bridge.waiters.push({ match, resolve, timer });
    });
  }

  function parseTimedtext(body) {
    const data = JSON.parse(body);
    if (!data.events || !data.events.length) throw new Error("字幕内容为空");
    return data.events;
  }

  // 主策略：让播放器加载英文字幕轨，截获它自己的请求
  async function loadEventsViaPlayer(videoId) {
    const hit = bridge.captured.find((c) => timedtextMatches(c.url, videoId));
    if (hit) return parseTimedtext(hit.body);

    const tracks = await getPlayerTracks(4000);
    if (!tracks.length) {
      const e = new Error("该视频没有可用字幕");
      e.fatal = true;
      throw e;
    }
    const isEn = (t) => (t.languageCode || "").toLowerCase().startsWith("en");
    const en = tracks.find((t) => isEn(t) && t.kind !== "asr") || tracks.find(isEn);
    if (!en) {
      const e = new Error("该视频没有英文字幕（本插件仅对英文视频生效）");
      e.fatal = true;
      throw e;
    }

    // 字幕请求通常在播放状态下才发出
    const v = getVideo();
    if (v && v.paused) v.play().catch(() => {});

    const capture = waitForTimedtext(videoId, 9000);
    pageCmd("loadTrack", {
      languageCode: en.languageCode,
      trackKind: en.kind === "asr" ? "asr" : "",
    });
    try {
      const cap = await capture;
      return parseTimedtext(cap.body);
    } finally {
      pageCmd("restoreTrack"); // 恢复用户原先的字幕开关状态
    }
  }

  // ---------------- 字幕获取 ----------------

  async function fetchWatchHtml(videoId) {
    const res = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
      credentials: "same-origin",
    });
    if (!res.ok) throw new Error("获取视频页面失败: " + res.status);
    return res.text();
  }

  // 在 HTML 里定位 ytInitialPlayerResponse 并做括号配平提取 JSON
  function extractPlayerResponse(html) {
    const marker = "ytInitialPlayerResponse";
    let i = html.indexOf(marker);
    while (i !== -1) {
      const braceStart = html.indexOf("{", i);
      if (braceStart === -1) return null;
      const jsonStr = readBalancedJson(html, braceStart);
      if (jsonStr) {
        try {
          const obj = JSON.parse(jsonStr);
          if (obj.videoDetails || obj.captions) return obj;
        } catch (e) {}
      }
      i = html.indexOf(marker, i + marker.length);
    }
    return null;
  }

  function readBalancedJson(s, start) {
    let depth = 0,
      inStr = false,
      esc = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) return s.slice(start, i + 1);
        }
      }
    }
    return null;
  }

  // 备用：innertube player 接口（同源，无需 key）
  async function fetchPlayerResponseApi(videoId) {
    const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        videoId,
        context: { client: { clientName: "WEB", clientVersion: "2.20250101.00.00", hl: "en" } },
      }),
    });
    if (!res.ok) throw new Error("player API 失败: " + res.status);
    return res.json();
  }

  function pickEnglishTrack(playerResponse) {
    const tracks =
      (playerResponse &&
        playerResponse.captions &&
        playerResponse.captions.playerCaptionsTracklistRenderer &&
        playerResponse.captions.playerCaptionsTracklistRenderer.captionTracks) ||
    [];
    const isEn = (t) => (t.languageCode || "").toLowerCase().startsWith("en");
    // 优先人工字幕，其次自动生成(asr)
    return tracks.find((t) => isEn(t) && t.kind !== "asr") || tracks.find(isEn) || null;
  }

  async function fetchSubtitleEvents(track) {
    const url = track.baseUrl + (track.baseUrl.includes("?") ? "&" : "?") + "fmt=json3";
    const res = await fetch(url, { credentials: "same-origin" });
    if (!res.ok) throw new Error("字幕下载失败: " + res.status);
    const text = await res.text();
    if (!text) throw new Error("字幕内容为空");
    return JSON.parse(text).events || [];
  }

  // 把逐条字幕合并成句子级"配音块"，便于自然朗读
  function buildChunks(events) {
    const items = [];
    for (const ev of events) {
      if (!ev.segs) continue;
      const text = ev.segs
        .map((s) => s.utf8 || "")
        .join("")
        .replace(/\n+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (!text) continue;
      items.push({
        start: ev.tStartMs,
        end: ev.tStartMs + (ev.dDurationMs || 2000),
        text,
      });
    }
    // 自动字幕的显示时长常与下一条重叠，裁齐
    for (let i = 0; i < items.length - 1; i++) {
      items[i].end = Math.min(items[i].end, items[i + 1].start);
      if (items[i].end <= items[i].start) items[i].end = items[i].start + 100;
    }

    const chunks = [];
    let cur = null;
    for (const it of items) {
      if (!cur) {
        cur = { ...it };
        continue;
      }
      const gap = it.start - cur.end;
      const dur = cur.end - cur.start;
      const sentenceEnd = /[.!?]["')\]]?$/.test(cur.text);
      // 尽量按完整句子切块：优先在句号/明显停顿处断开；
      // 时长上限放宽到 12s，避免把一句话从中间劈开造成翻译和朗读割裂
      if (gap > 1500 || dur >= 12000 || (sentenceEnd && dur >= 1200) || cur.text.length + it.text.length > 320) {
        chunks.push(cur);
        cur = { ...it };
      } else {
        cur.text += " " + it.text;
        cur.end = it.end;
      }
    }
    if (cur) chunks.push(cur);
    return chunks.map((c, i) => ({ ...c, idx: i, zh: null, audioUrl: null }));
  }

  // 备用策略：直接抓取 baseUrl（旧方法，多数情况下会被 pot 校验拦下返回空，保留兜底）
  async function loadEventsDirect(videoId) {
    let pr = null;
    try {
      pr = extractPlayerResponse(await fetchWatchHtml(videoId));
    } catch (e) {}
    let track = pickEnglishTrack(pr);
    if (!track) {
      try {
        pr = await fetchPlayerResponseApi(videoId);
        track = pickEnglishTrack(pr);
      } catch (e) {}
    }
    if (!track) throw new Error("该视频没有英文字幕（本插件仅对英文视频生效）");
    return await fetchSubtitleEvents(track);
  }

  async function loadSubtitles(videoId) {
    setStatus("正在获取英文字幕…");
    let events = null;
    let lastErr = null;
    try {
      events = await loadEventsViaPlayer(videoId);
    } catch (e) {
      if (e && e.fatal) throw e; // 明确无英文字幕，直接报告
      console.warn("[AI配音] 播放器桥获取字幕失败，尝试直接抓取:", e);
      lastErr = e;
    }
    if (!events) {
      try {
        events = await loadEventsDirect(videoId);
      } catch (e) {
        console.warn("[AI配音] 直接抓取字幕失败:", e);
        throw lastErr || e;
      }
    }
    const chunks = buildChunks(events);
    if (!chunks.length) throw new Error("字幕解析为空");
    return chunks;
  }

  // ---------------- 翻译流水线 ----------------

  async function translateAll(videoId) {
    if (app.translating) return;
    app.translating = true;
    try {
      await translateAllInner(videoId);
    } finally {
      app.translating = false;
    }
  }

  async function translateAllInner(videoId) {
    const BATCH_CHARS = 1600;
    const BATCH_LINES = 30;
    let batch = [];
    let batchChars = 0;
    const flush = async () => {
      if (!batch.length) return;
      const current = batch;
      batch = [];
      batchChars = 0;
      const lines = current.map((c) => c.text);
      let out;
      try {
        out = await sendBg({
          type: "translate",
          lines,
          engine: settings.translator,
          apiKey: settings.apiKey,
          model: settings.qwenModel,
        });
      } catch (e) {
        // 单批失败不致命：标记原文兜底，继续后面的批次
        console.warn("[AI配音] 翻译批次失败:", e);
        out = lines;
      }
      if (app.videoId !== videoId) return; // 已切换视频，丢弃
      current.forEach((c, i) => {
        c.zh = (out[i] || c.text).trim();
      });
      app.translatedCount += current.length;
      if (app.translatedCount < app.chunks.length) {
        setStatus(`翻译中 ${app.translatedCount}/${app.chunks.length}…`);
      } else {
        setStatus("配音就绪 ✓", "ok");
      }
    };

    for (const c of app.chunks) {
      if (c.zh) continue; // 断点续翻：跳过已翻译片段
      batch.push(c);
      batchChars += c.text.length;
      if (batch.length >= BATCH_LINES || batchChars >= BATCH_CHARS) await flush();
      if (app.videoId !== videoId || !app.enabled) return;
    }
    await flush();
  }

  // ---------------- 语音播放 ----------------

  let voicesCache = [];
  function loadVoices() {
    voicesCache = speechSynthesis.getVoices();
  }
  loadVoices();
  if (typeof speechSynthesis !== "undefined") {
    speechSynthesis.addEventListener("voiceschanged", loadVoices);
  }

  function pickZhVoice() {
    const list = voicesCache.length ? voicesCache : speechSynthesis.getVoices();
    return (
      list.find((v) => /^zh[-_]CN/i.test(v.lang) && /普通话|Mandarin|Tingting|Xiaoxiao/i.test(v.name)) ||
      list.find((v) => /^zh[-_]CN/i.test(v.lang)) ||
      list.find((v) => /^zh/i.test(v.lang)) ||
      null
    );
  }

  function stopSpeech() {
    app.speakToken++;
    app.speaking = false;
    try {
      speechSynthesis.cancel();
    } catch (e) {}
    if (app.audioEl) {
      app.audioEl.onended = null;
      app.audioEl.onerror = null;
      app.audioEl.pause();
      app.audioEl.removeAttribute("src");
    }
  }

  function pauseSpeech() {
    try {
      speechSynthesis.pause();
    } catch (e) {}
    if (app.audioEl) app.audioEl.pause();
  }

  function resumeSpeech() {
    try {
      speechSynthesis.resume();
    } catch (e) {}
    if (app.audioEl && app.audioEl.src && app.audioEl.paused) {
      app.audioEl.play().catch(() => {});
    }
  }

  // 计算本句语速：匀速缓追，不做单句冲刺。
  // fit —— 中文念完所需时长与原句时长的比值（只压不到 1.3 倍）；
  // lag —— 当前落后秒数，分摊到后续 ~12 秒逐渐追回（每落后 1 秒仅加速约 8%）；
  // 再与上一句语速做平滑，避免忽快忽慢。
  function calcRate(naturalSec, slotSec, lagSec) {
    const fit = naturalSec / Math.max(slotSec, 0.5);
    const target = clamp(Math.max(fit, 1.0) + Math.min(lagSec / 12, 0.25), 0.95, 1.3);
    const smoothed = target * 0.6 + app.lastRate * 0.4;
    app.lastRate = smoothed;
    return clamp(settings.rate * smoothed, 0.8, 1.45);
  }

  // 播放一句。原则：说完才接下一句（绝不中途掐断），落后靠温和加速+原声间隙慢慢追回。
  async function speakChunk(chunk, tNowMs) {
    stopSpeech();
    const token = app.speakToken;
    app.speaking = true;
    const slotSec = (chunk.end - chunk.start) / 1000;
    const lagSec = Math.max(0, (tNowMs - chunk.start) / 1000);

    const finish = () => {
      if (token !== app.speakToken) return; // 已被新的播放/停止取代
      app.speaking = false;
      scheduleNext(); // 念完立刻接下一句，消除空档
    };

    if (settings.tts === "qwen" && settings.apiKey) {
      try {
        const url = chunk.audioUrl || (await requestTtsUrl(chunk));
        if (token !== app.speakToken || !app.enabled) return;
        if (!app.audioEl) app.audioEl = new Audio();
        const a = app.audioEl;
        a.onended = finish;
        a.onerror = finish;
        a.src = url;
        a.addEventListener(
          "loadedmetadata",
          () => {
            if (token !== app.speakToken) return;
            const naturalSec =
              a.duration && isFinite(a.duration) ? a.duration : chunk.zh.length / 4.3;
            a.playbackRate = calcRate(naturalSec, slotSec, lagSec);
          },
          { once: true }
        );
        await a.play();
        prefetchAhead(chunk.idx);
        return;
      } catch (e) {
        console.warn("[AI配音] qwen-tts 失败，改用浏览器语音:", e);
        if (token !== app.speakToken || !app.enabled) return;
      }
    }

    // 浏览器内置 TTS。cancel() 后立刻 speak() 在 Chrome 上偶发被忽略，
    // 稍作延迟规避（并用 token 确认没有被更新的播放请求取代）。
    setTimeout(() => {
      if (token !== app.speakToken || !app.enabled) {
        if (token === app.speakToken) app.speaking = false;
        return;
      }
      const u = new SpeechSynthesisUtterance(chunk.zh);
      app.currentUtterance = u; // 持有引用，防 GC 导致 onend 不触发
      u.lang = "zh-CN";
      const voice = pickZhVoice();
      if (voice) u.voice = voice;
      // 中文朗读速度按 ~4.3 字/秒(rate=1)估算
      u.rate = calcRate(chunk.zh.length / 4.3, slotSec, lagSec);
      u.onend = finish;
      u.onerror = finish;
      speechSynthesis.speak(u);
    }, 40);
  }

  async function requestTtsUrl(chunk) {
    const url = await sendBg({
      type: "tts",
      text: chunk.zh,
      voice: settings.ttsVoice,
      apiKey: settings.apiKey,
    });
    chunk.audioUrl = url;
    return url;
  }

  // 滚动预取后面 3 句的 AI 语音，消除切换延迟（顺序请求，避免并发限流）
  async function prefetchAhead(idx) {
    for (let i = idx + 1; i <= idx + 3 && i < app.chunks.length; i++) {
      const c = app.chunks[i];
      if (!c.zh || c.audioUrl || c._prefetching) continue;
      c._prefetching = true;
      try {
        await requestTtsUrl(c);
      } catch (e) {
        // 失败不致命：播放到该句时会降级到浏览器 TTS
      } finally {
        c._prefetching = false;
      }
    }
  }

  // 备料阶段：预合成从当前位置起的前几句语音，保证开播即有 AI 声音
  async function pregenAudio(fromIdx, count) {
    const end = Math.min(app.chunks.length, fromIdx + count);
    for (let i = fromIdx; i < end; i++) {
      if (!app.enabled) return;
      const c = app.chunks[i];
      if (!c.zh || c.audioUrl) continue;
      setStatus(`正在合成语音 ${i - fromIdx + 1}/${end - fromIdx}…`);
      try {
        await requestTtsUrl(c);
      } catch (e) {
        console.warn("[AI配音] 预合成失败，播放时将降级浏览器语音:", e);
        return;
      }
    }
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  // ---------------- 同步调度器 ----------------

  const MAX_LAG_MS = 6000; // 允许的最大追赶延迟，落后超过则丢弃该句止损
  // 追赶策略是"匀速缓追"：语速最多温和上浮，落后主要靠原声的句间停顿自然吸收，
  // 所以容忍窗口放宽到 6 秒，尽量不丢句。
  const PREROLL_MS = 250; // 提前量，抵消 TTS 启动延迟

  // 第一个"原声还没结束"的块索引
  function findPtr(tMs) {
    const arr = app.chunks;
    let lo = 0,
      hi = arr.length - 1,
      ans = arr.length;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (arr[m].end > tMs) {
        ans = m;
        hi = m - 1;
      } else lo = m + 1;
    }
    return ans;
  }

  function scheduleNext() {
    if (!app.enabled || app.speaking) return;
    const v = getVideo();
    if (!v || v.paused || v.seeking) return;
    const tMs = v.currentTime * 1000;
    // 只丢弃已彻底过期的句子（落后超过 MAX_LAG），轻微落后靠加速追回
    while (app.ptr < app.chunks.length && app.chunks[app.ptr].end < tMs - MAX_LAG_MS) {
      app.ptr++;
    }
    const chunk = app.chunks[app.ptr];
    if (!chunk || chunk.start > tMs + PREROLL_MS) return; // 还没到下一句
    if (!chunk.zh) {
      setStatus("等待翻译该片段…");
      return;
    }
    app.ptr++;
    speakChunk(chunk, tMs);
  }

  function tick() {
    if (!app.enabled) return;
    const v = getVideo();
    if (!v) return;
    if (!v.muted) v.muted = true; // 持续压制原声（防止 YouTube 播放器自己恢复）
    if (v.paused || v.seeking) return;
    if (speechSynthesis.paused) speechSynthesis.resume();
    scheduleNext();
  }

  function attachVideoEvents() {
    const v = getVideo();
    if (!v || v.__ytAiDubHooked) return;
    v.__ytAiDubHooked = true;
    v.addEventListener("pause", () => app.enabled && pauseSpeech());
    v.addEventListener("play", () => app.enabled && resumeSpeech());
    v.addEventListener("seeking", () => {
      if (!app.enabled) return;
      stopSpeech();
      app.ptr = findPtr(v.currentTime * 1000); // 拖动进度条后从新位置重新对齐
      app.lastRate = 1.0; // 新位置从自然语速起步
    });
  }

  // ---------------- 开关 ----------------

  async function onToggle() {
    if (app.enabled) {
      disableDubbing();
      return;
    }
    if (app.loading) return;
    const videoId = getVideoId();
    if (!videoId) return;

    app.enabled = true;
    refreshBtn();
    const v = getVideo();
    if (v) {
      app.prevMuted = v.muted;
      v.muted = true;
    }
    attachVideoEvents();

    if (app.videoId !== videoId || !app.chunks.length) {
      app.videoId = videoId;
      app.chunks = [];
      app.translatedCount = 0;
      app.ptr = 0;
      app.loading = true;
      try {
        app.chunks = await loadSubtitles(videoId);
        if (!app.enabled || app.videoId !== videoId) return;

        // 备料阶段：暂停视频，把全部字幕一次性翻译完，
        // （AI 语音模式再预合成开头几句），完成后自动恢复播放。
        const vPrep = getVideo();
        if (vPrep && !vPrep.paused) vPrep.pause();
        setStatus(`已解析 ${app.chunks.length} 段字幕，暂停翻译中…`);
        await translateAll(videoId);
        if (!app.enabled || app.videoId !== videoId) return;

        if (settings.tts === "qwen" && settings.apiKey) {
          const startIdx = findPtr(vPrep ? vPrep.currentTime * 1000 : 0);
          await pregenAudio(startIdx, 6);
          if (!app.enabled || app.videoId !== videoId) return;
        }

        const vNow = getVideo();
        app.ptr = findPtr(vNow ? vNow.currentTime * 1000 : 0); // 从当前播放位置开始
        app.lastRate = 1.0;
        setStatus("配音就绪，继续播放 ✓", "ok");
        if (vNow) vNow.play().catch(() => {}); // 视频已静音，程序恢复播放不受自动播放策略限制
      } catch (e) {
        setStatus(String(e.message || e), "err");
        disableDubbing(true);
        return;
      } finally {
        app.loading = false;
      }
    } else {
      const vNow = getVideo();
      app.ptr = findPtr(vNow ? vNow.currentTime * 1000 : 0); // 重新开启时从当前位置对齐
      setStatus("配音已开启", "ok");
      if (app.translatedCount < app.chunks.length) translateAll(videoId); // 续翻剩余片段
    }

    if (!app.tickTimer) app.tickTimer = setInterval(tick, 250);
  }

  function disableDubbing(keepStatus) {
    app.enabled = false;
    stopSpeech();
    if (app.tickTimer) {
      clearInterval(app.tickTimer);
      app.tickTimer = null;
    }
    const v = getVideo();
    if (v) v.muted = app.prevMuted;
    if (!keepStatus) setStatus("");
    refreshBtn();
  }

  // ---------------- SPA 导航处理 ----------------

  function onNavigate() {
    const bar = document.getElementById("yt-ai-dub-bar");
    if (bar && !getVideoId()) bar.remove();
    const newId = getVideoId();
    if (newId && newId !== app.videoId && app.videoId) {
      // 切换到新视频：停止旧配音
      const wasEnabled = app.enabled;
      disableDubbing();
      app.videoId = null;
      app.chunks = [];
      if (wasEnabled) {
        // 自动为新视频继续开启配音
        setTimeout(() => onToggle(), 800);
      }
    }
    mountUi();
  }

  window.addEventListener("yt-navigate-finish", onNavigate);
  // 首次加载 & DOM 变化兜底
  const mountTimer = setInterval(() => {
    mountUi();
    if (app.enabled) attachVideoEvents();
  }, 1500);
  mountUi();
})();
