// Startup intro (full-screen video splash).
//
// Ported from the DSH `deepseek-splash-animation` plugin: cover-fit video, 320 ms
// fade in, 300 ms fade out once `ended` fires, skip button, and a rescue timer so
// a video that never reports a length still releases the startup gate.
//
// Every exit path funnels through `finish()` and reports to the main process
// (`src/main/intro-window.ts`), which is the side that actually closes the
// window — the renderer only says "I'm done".

(function () {
  var FADE_OUT_MS = 300;
  var SKIP_AFTER_MS = 1200;
  /** Headroom over the known length before the rescue timer may fire: firing late
   *  costs nothing, firing early truncates playback. */
  var FALLBACK_SLACK_MS = 5000;
  /** No metadata at all within this window: assume the video is unplayable. */
  var META_TIMEOUT_MS = 8000;
  /** Rescue timeout when a video never reports a length. */
  var UNKNOWN_LENGTH_TIMEOUT_MS = 120000;

  var params = new URLSearchParams(window.location.search);
  var lang = params.get("lang") || "zh-CN";

  var stage = document.getElementById("stage");
  var video = document.getElementById("video");
  var cover = document.getElementById("cover");
  var skip = document.getElementById("skip");
  var bridge = window.lajiIntro;

  var finished = false;
  var timers = [];
  var metaTimer = 0;

  if (lang === "en") {
    document.documentElement.lang = "en";
    skip.textContent = "Skip";
  }

  function later(fn, ms) {
    timers.push(window.setTimeout(fn, ms));
  }

  function finish(reason) {
    if (finished) return;
    finished = true;
    window.clearTimeout(metaTimer);
    for (var i = 0; i < timers.length; i++) window.clearTimeout(timers[i]);
    timers.length = 0;
    skip.hidden = true;
    try {
      video.pause();
    } catch (err) {
      /* already torn down */
    }
    stage.classList.remove("in");
    stage.classList.add("out");
    window.setTimeout(function () {
      if (bridge && typeof bridge.finish === "function") bridge.finish(reason);
    }, FADE_OUT_MS);
  }

  function armRescue(seconds) {
    var known = typeof seconds === "number" && isFinite(seconds) && seconds > 0;
    later(function () {
      finish("rescue");
    }, (known ? seconds * 1000 + FALLBACK_SLACK_MS : UNKNOWN_LENGTH_TIMEOUT_MS));
  }

  video.addEventListener("loadedmetadata", function () {
    window.clearTimeout(metaTimer);
    if (bridge && typeof bridge.reportDuration === "function") bridge.reportDuration(video.duration);
    armRescue(video.duration);
  });

  // The opaque cover dies only once there is a frame to paint; before that a
  // <video> is mounted but blank, and the window behind shows through.
  video.addEventListener("loadeddata", function () {
    cover.hidden = true;
  });

  video.addEventListener("ended", function () {
    finish("ended");
  });

  video.addEventListener("error", function () {
    finish("error");
  });

  skip.addEventListener("click", function (event) {
    event.stopPropagation();
    finish("skip");
  });

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" || event.key === "Enter" || event.key === " ") finish("skip");
  });

  // Two frames with opacity 0 so the fade-in transition actually runs.
  window.requestAnimationFrame(function () {
    window.requestAnimationFrame(function () {
      stage.classList.add("in");
    });
  });

  later(function () {
    skip.hidden = false;
  }, SKIP_AFTER_MS);

  metaTimer = window.setTimeout(function () {
    finish("stalled");
  }, META_TIMEOUT_MS);

  var playing = video.play();
  if (playing && typeof playing.catch === "function") {
    playing.catch(function () {
      finish("blocked");
    });
  }
})();
