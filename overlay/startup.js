(() => {
  const startup = window.__xtworkStartup;
  const shell = document.getElementById("boot-shell");
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  status.setAttribute("aria-label", navigator.language.startsWith("zh") ? "正在启动" : "Starting");
  shell.append(status);
  if (!startup) return;
  const root = document.getElementById("root");
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  document.body.append(shell);

  let poster;
  let video;
  let playbackTimer = 0;
  function showMedia() {
    if (poster) return;
    poster = new Image();
    poster.alt = "";
    poster.src = "/xtwork-startup.webp";
    shell.append(poster);
    if (startup.early) {
      syncPlayback();
    } else {
      playbackTimer = window.setTimeout(() => {
        playbackTimer = 0;
        syncPlayback();
      }, 200);
    }
  }

  function onboarding(event) {
    if (event.detail === false && root.querySelector("[data-xtwork-startup-pending]")) {
      showMedia();
    }
  }

  function stop() {
    if (playbackTimer) {
      clearTimeout(playbackTimer);
      playbackTimer = 0;
    }
    if (!video) return;
    poster.hidden = false;
    const player = video;
    video = null;
    player.pause();
    player.removeAttribute("src");
    player.load();
    player.remove();
  }

  function syncPlayback() {
    if (document.hidden || motion.matches) {
      stop();
      return;
    }
    if (!poster || video) return;
    const player = document.createElement("video");
    video = player;
    player.muted = true;
    player.loop = true;
    player.playsInline = true;
    player.disablePictureInPicture = true;
    player.setAttribute("aria-hidden", "true");
    player.style.opacity = "0";
    const reveal = () => {
      if (video !== player) return;
      player.style.opacity = "1";
      poster.hidden = true;
    };
    const failed = () => {
      if (video === player) stop();
    };
    player.addEventListener("loadedmetadata", () => {
      if (video !== player) return;
      if (Number.isFinite(player.duration) && player.duration > 0) {
        player.currentTime = (Math.max(0, Date.now() - startup.startedAt) / 1000) % player.duration;
      }
      if (player.requestVideoFrameCallback) player.requestVideoFrameCallback(reveal);
      else player.addEventListener("playing", () => requestAnimationFrame(reveal), { once: true });
    }, { once: true });
    player.addEventListener("error", failed, { once: true });
    shell.append(player);
    player.src = "/xtwork-startup.mp4";
    player.play().catch(failed);
  }

  function finish() {
    observer.disconnect();
    scheme.removeEventListener("change", window.applyBootTheme);
    motion.removeEventListener("change", syncPlayback);
    document.removeEventListener("visibilitychange", syncPlayback);
    window.removeEventListener("xtwork:onboarding", onboarding);
    window.removeEventListener("pagehide", finish);
    stop();
    if (!shell.querySelector("#boot-error")) shell.remove();
  }
  const observer = new MutationObserver(() => {
    if (shell.querySelector("#boot-error") || (root.childElementCount && !root.querySelector("[data-xtwork-startup-pending]"))) {
      finish();
    }
  });
  observer.observe(root, { childList: true, subtree: true });
  observer.observe(shell, { childList: true });
  scheme.addEventListener("change", window.applyBootTheme);
  motion.addEventListener("change", syncPlayback);
  document.addEventListener("visibilitychange", syncPlayback);
  window.addEventListener("xtwork:onboarding", onboarding);
  window.addEventListener("pagehide", finish);
  if (startup.returning) showMedia();
})();
