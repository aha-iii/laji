(function () {
  var params = new URLSearchParams(window.location.search);
  var lang = params.get("lang") || "zh-CN";
  if (lang === "en") {
    document.documentElement.lang = "en";
    document.getElementById("title").textContent = "Starting…";
    document.querySelector(".spinner").setAttribute("aria-label", "Starting");
  }
})();
