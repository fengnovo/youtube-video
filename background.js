// 后台 Service Worker：代理所有跨域 AI 请求（翻译 / TTS），
// content script 受页面 CORS 限制，必须经由这里转发。

const DASHSCOPE = "https://dashscope.aliyuncs.com";

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "openOptions") {
    chrome.runtime.openOptionsPage();
    return;
  }
  const handlers = {
    translate: handleTranslate,
    tts: handleTts,
  };
  const fn = handlers[msg && msg.type];
  if (!fn) return;
  fn(msg)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true; // 异步响应
});

// ---------------- 翻译 ----------------

async function handleTranslate({ lines, engine, apiKey, model }) {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  if (engine === "qwen" && apiKey) {
    try {
      return await qwenTranslateLines(lines, apiKey, model);
    } catch (e) {
      // 大模型失败时降级到免费引擎，保证功能可用
      console.warn("Qwen 翻译失败，降级 Google:", e);
      return await googleTranslateLines(lines);
    }
  }
  return await googleTranslateLines(lines);
}

async function googleTranslateLines(lines) {
  const joined = await googleTranslateText(lines.join("\n"));
  let out = joined.split("\n");
  if (out.length !== lines.length) {
    // 换行没有被保留，退化为逐行翻译
    out = [];
    for (const line of lines) {
      out.push(await googleTranslateText(line));
    }
  }
  return out.map((s) => s.trim());
}

async function googleTranslateText(text) {
  const res = await fetch(
    "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: "q=" + encodeURIComponent(text),
    }
  );
  if (!res.ok) throw new Error("Google 翻译请求失败: HTTP " + res.status);
  const data = await res.json();
  return (data[0] || []).map((p) => (p && p[0]) || "").join("");
}

async function qwenTranslateLines(lines, apiKey, model) {
  const res = await fetch(DASHSCOPE + "/compatible-mode/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + apiKey,
    },
    body: JSON.stringify({
      model: model || "qwen-plus",
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content:
            "你是专业的视频字幕翻译引擎。用户会给你一个 JSON 字符串数组（按时间顺序的英文字幕片段）。" +
            "把每个元素翻译成简洁自然、适合朗读的中文普通话口语，结合上下文保持连贯。" +
            "输出必须是与输入长度、顺序完全一致的 JSON 字符串数组，不要输出任何其他内容。",
        },
        { role: "user", content: JSON.stringify(lines) },
      ],
    }),
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || "Qwen API 错误");
  let content = (data.choices && data.choices[0] && data.choices[0].message.content) || "";
  content = content.trim().replace(/^```json?\s*/i, "").replace(/```\s*$/, "").trim();
  const arr = JSON.parse(content);
  if (!Array.isArray(arr) || arr.length !== lines.length) {
    throw new Error("翻译结果行数不匹配");
  }
  return arr.map((s) => String(s).trim());
}

// ---------------- 语音合成（qwen-tts）----------------

async function handleTts({ text, voice, apiKey }) {
  if (!apiKey) throw new Error("未配置 API Key");
  const res = await fetch(
    DASHSCOPE + "/api/v1/services/aigc/multimodal-generation/generation",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + apiKey,
      },
      body: JSON.stringify({
        model: "qwen-tts",
        input: { text, voice: voice || "Cherry" },
      }),
    }
  );
  const data = await res.json();
  const url = data && data.output && data.output.audio && data.output.audio.url;
  if (!url) throw new Error((data && data.message) || "语音合成失败");
  return url; // 音频 wav 地址（阿里云 OSS，24 小时有效）
}
