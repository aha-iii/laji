import { useEffect, useRef } from "react";

export function WallpaperVideo({ src, onError }: { src: string; onError(): void }) {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const syncPlayback = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) {
        void video.play().catch(() => {});
      } else {
        video.pause();
      }
    };
    window.addEventListener("focus", syncPlayback);
    window.addEventListener("blur", syncPlayback);
    document.addEventListener("visibilitychange", syncPlayback);
    syncPlayback();
    return () => {
      window.removeEventListener("focus", syncPlayback);
      window.removeEventListener("blur", syncPlayback);
      document.removeEventListener("visibilitychange", syncPlayback);
      video.pause();
    };
  }, [src]);

  return <video ref={ref} className="nd-wallpaper-video" src={src} muted loop playsInline aria-hidden="true" onError={onError} />;
}
