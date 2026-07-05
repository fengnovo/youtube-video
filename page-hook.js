// 页面主世界(MAIN world)注入脚本，document_start 运行。
// 职责：
// 1. hook XHR/fetch，截获 YouTube 播放器自己发出的 /api/timedtext 字幕请求
//    （播放器的请求带有合法的 pot 令牌；插件直接请求会被返回空内容）。
// 2. 响应 content script 的命令，通过播放器 API 强制加载指定字幕轨，
//    触发上述请求，从而拿到字幕数据。
(() => {
  if (window.__ytAiDubHook) return;
  window.__ytAiDubHook = true;

  const post = (msg) => {
    try {
      window.postMessage({ __ytAiDub: "fromPage", ...msg }, location.origin);
    } catch (e) {}
  };

  // ---- 截获播放器的字幕请求（播放器用 XHR；fetch 一并 hook 作保险） ----

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) {
    this.__ytAiDubUrl = String(u);
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const u = this.__ytAiDubUrl;
    if (u && u.includes("/api/timedtext")) {
      this.addEventListener("load", () => {
        try {
          post({ kind: "timedtext", url: u, status: this.status, body: this.responseText });
        } catch (e) {}
      });
    }
    return origSend.apply(this, arguments);
  };

  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    const u = typeof input === "string" ? input : (input && input.url) || "";
    const resp = await origFetch.apply(this, arguments);
    if (u.includes("/api/timedtext")) {
      resp
        .clone()
        .text()
        .then((t) => post({ kind: "timedtext", url: u, status: resp.status, body: t }))
        .catch(() => {});
    }
    return resp;
  };

  // ---- 播放器控制 ----

  const getPlayer = () => document.getElementById("movie_player");
  let savedTrack = null;
  let hadCaptionsOn = false;
  let hideStyle = null;

  function hideCaptions() {
    if (!hideStyle) {
      hideStyle = document.createElement("style");
      hideStyle.textContent =
        ".ytp-caption-window-container, .caption-window { display: none !important; }";
    }
    if (!hideStyle.parentNode) document.documentElement.appendChild(hideStyle);
  }

  function showCaptions() {
    if (hideStyle && hideStyle.parentNode) hideStyle.remove();
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__ytAiDub !== "toPage") return;
    const d = ev.data;
    const p = getPlayer();

    if (d.cmd === "getTracks") {
      if (!p) return post({ kind: "tracks", tracks: null, error: "播放器未就绪" });
      try {
        p.loadModule && p.loadModule("captions");
      } catch (e) {}
      // loadModule 后 tracklist 需要一点时间才可读
      setTimeout(() => {
        let tracks = null,
          error = null;
        try {
          tracks = (p.getOption("captions", "tracklist") || []).map((t) => ({
            languageCode: t.languageCode,
            kind: t.kind || "",
            name: t.displayName || "",
          }));
        } catch (e) {
          error = String(e);
        }
        post({ kind: "tracks", tracks, error });
      }, 350);
      return;
    }

    if (d.cmd === "loadTrack") {
      if (!p) return post({ kind: "loadTrackError", error: "播放器未就绪" });
      try {
        savedTrack = p.getOption("captions", "track");
      } catch (e) {
        savedTrack = null;
      }
      hadCaptionsOn = !!(savedTrack && savedTrack.languageCode);
      hideCaptions(); // 避免采集期间字幕闪现
      try {
        p.loadModule && p.loadModule("captions");
      } catch (e) {}
      try {
        p.setOption("captions", "track", {}); // 先关再开，强制重新请求
      } catch (e) {}
      setTimeout(() => {
        try {
          const spec = { languageCode: d.languageCode };
          if (d.trackKind) spec.kind = d.trackKind;
          p.setOption("captions", "track", spec);
        } catch (e) {
          post({ kind: "loadTrackError", error: String(e) });
        }
      }, 200);
      return;
    }

    if (d.cmd === "restoreTrack") {
      if (p) {
        try {
          if (hadCaptionsOn && savedTrack && savedTrack.languageCode) {
            const spec = { languageCode: savedTrack.languageCode };
            if (savedTrack.kind) spec.kind = savedTrack.kind;
            p.setOption("captions", "track", spec);
          } else {
            p.setOption("captions", "track", {});
            p.unloadModule && p.unloadModule("captions");
          }
        } catch (e) {}
      }
      showCaptions();
      return;
    }
  });
})();
