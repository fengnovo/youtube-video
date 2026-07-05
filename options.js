const DEFAULTS = {
  translator: "google",
  tts: "browser",
  apiKey: "",
  qwenModel: "qwen-plus",
  ttsVoice: "Cherry",
  rate: 1.0,
};

const $ = (id) => document.getElementById(id);

function load() {
  chrome.storage.sync.get(DEFAULTS, (v) => {
    $("translator").value = v.translator;
    $("tts").value = v.tts;
    $("apiKey").value = v.apiKey;
    $("qwenModel").value = v.qwenModel;
    $("ttsVoice").value = v.ttsVoice;
    $("rate").value = v.rate;
    $("rateVal").textContent = Number(v.rate).toFixed(2).replace(/0$/, "");
  });
}

function showMsg(text, ok) {
  const el = $("msg");
  el.textContent = text;
  el.className = ok ? "ok" : "err";
}

$("rate").addEventListener("input", () => {
  $("rateVal").textContent = Number($("rate").value).toFixed(2).replace(/0$/, "");
});

$("save").addEventListener("click", () => {
  const data = {
    translator: $("translator").value,
    tts: $("tts").value,
    apiKey: $("apiKey").value.trim(),
    qwenModel: $("qwenModel").value.trim() || "qwen-plus",
    ttsVoice: $("ttsVoice").value,
    rate: Number($("rate").value) || 1.0,
  };
  if ((data.translator === "qwen" || data.tts === "qwen") && !data.apiKey) {
    showMsg("选择了千问引擎但未填写 API Key", false);
    return;
  }
  chrome.storage.sync.set(data, () => showMsg("已保存 ✓", true));
});

$("test").addEventListener("click", async () => {
  showMsg("测试中…", true);
  try {
    const res = await chrome.runtime.sendMessage({
      type: "translate",
      lines: ["Hello, this is a connection test."],
      engine: $("translator").value,
      apiKey: $("apiKey").value.trim(),
      model: $("qwenModel").value.trim() || "qwen-plus",
    });
    if (!res || !res.ok) throw new Error((res && res.error) || "无响应");
    showMsg("翻译正常：" + res.data[0], true);
  } catch (e) {
    showMsg("测试失败：" + (e.message || e), false);
  }
});

load();
