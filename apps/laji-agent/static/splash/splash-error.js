(function () {
  var params = new URLSearchParams(window.location.search);
  var lang = params.get("lang") || "zh-CN";
  var code = params.get("code") || "not_ready";
  var MESSAGES = {
    "zh-CN": {
      missing_binary: "无法启动，请重试。",
      missing_runtime_dll: "无法启动，请重试。",
      start_timeout: "启动超时，请重试。",
      token_rejected: "请关闭其它 Laji 窗口后重试。",
      unreachable: "无法连接，请重试。",
      open_agent: "请先打开 Laji Agent。",
      not_ready: "启动未完成，请重试。",
    },
    en: {
      missing_binary: "Could not start. Please retry.",
      missing_runtime_dll: "Could not start. Please retry.",
      start_timeout: "Startup timed out. Please retry.",
      token_rejected: "Close other Laji windows and retry.",
      unreachable: "Could not connect. Please retry.",
      open_agent: "Open Laji Agent first.",
      not_ready: "Startup did not finish. Please retry.",
    },
  };
  var catalog = MESSAGES[lang] || MESSAGES["zh-CN"];
  var msg = catalog[code] || catalog.not_ready;
  if (lang === "en") {
    document.documentElement.lang = "en";
    document.getElementById("err-title").textContent = "Startup failed";
    document.getElementById("btn-retry").textContent = "Retry";
    document.getElementById("btn-quit").textContent = "Quit";
  }
  document.getElementById("err-detail").textContent = msg;
  document.getElementById("btn-retry").addEventListener("click", function () {
    if (window.lajiSplash) window.lajiSplash.retry();
  });
  document.getElementById("btn-quit").addEventListener("click", function () {
    if (window.lajiSplash) window.lajiSplash.quit();
  });
})();
