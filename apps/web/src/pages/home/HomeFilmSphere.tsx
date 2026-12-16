import { useEffect, useRef, useState, type PointerEvent } from "react";
import { useLocale, localeText } from "../../i18n/locale";
import { createFilmSphereRenderer, sphereRadius } from "./filmSphereRenderer";
import "./film-sphere.css";

const posterUrl = "/film-wall/films.webp";
const movieUrl = "/film-wall/films.mp4";
const step = Math.PI / 10;
const fullTurn = 2 * Math.PI;
const turnPeriodMs = 120_000;
const wavePeriodMs = 18_000;
const waveAmplitude = Math.PI / 40;

function PosterSphere() {
  // Tangent cards keep drag browsing available when a GPU context is unavailable.
  const tiles = [];
  for (let row = -7; row <= 7; row++) {
    const latitude = Math.atan(Math.sinh(row * step * 9 / 16));
    for (let col = -10; col < 10; col++) {
      const slot = ((col + row * 5) % 16 + 16) % 16;
      tiles.push(<i key={`${row}/${col}`} style={{
        width: `calc(var(--radius) * ${0.31 * Math.cos(latitude)})`,
        transform: `translate(-50%,-50%) rotateY(${col * step}rad) rotateX(${-latitude}rad) translateZ(var(--radius))`,
        backgroundPosition: `${(slot % 4) * 100 / 3}% ${Math.floor(slot / 4) * 100 / 3}%`,
      }} />);
    }
  }
  return <div className="film-sphere__perspective" aria-hidden="true"><div className="film-sphere__globe">{tiles}</div></div>;
}

export function HomeFilmSphere({ reducedMotion }: { reducedMotion: boolean }) {
  const { locale } = useLocale();
  const labels = locale === "zh-CN" ? localeText.zh.homePage : localeText.en.homePage;
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const pose = useRef({ yaw: 0, pitch: -0.035 });
  const wavePhase = useRef(0);
  const redraw = useRef<() => void>(() => {});
  const drag = useRef<{ id: number; x: number; y: number; yaw: number; pitch: number; locked: boolean } | null>(null);
  const [fallback, setFallback] = useState(false);
  const [ready, setReady] = useState(false);
  const [contextVersion, setContextVersion] = useState(0);

  useEffect(() => {
    const surface = stage.current!;
    const screen = canvas.current!;
    const player = video.current!;
    const renderer = typeof WebGLRenderingContext === "undefined" ? null : createFilmSphereRenderer(screen);
    let alive = true;
    let inView = typeof IntersectionObserver === "undefined";
    let hasTexture = false;
    let frameId: number | undefined;
    let lastFrameTime: number | undefined;
    let videoFrameId: number | undefined;
    let videoFramePending = true;
    let videoFailed = false;
    let drawnTime = -1;
    setFallback(!renderer);
    setReady(false);

    function draw() {
      const { yaw } = pose.current;
      const degrees = String((Math.round(yaw * 360 / fullTurn) + 360) % 360);
      if (surface.getAttribute("aria-valuenow") !== degrees) {
        surface.setAttribute("aria-valuenow", degrees);
        surface.setAttribute("aria-valuetext", degrees + "°");
      }
      const pitch = pose.current.pitch + waveAmplitude * Math.sin(wavePhase.current);
      if (renderer && hasTexture) renderer.draw(yaw, pitch);
      else {
        surface.style.setProperty("--yaw", `${yaw}rad`);
        surface.style.setProperty("--pitch", `${pitch}rad`);
      }
    }
    redraw.current = draw;
    function resize() {
      const { width, height } = surface.getBoundingClientRect();
      renderer?.resize(width, height);
      surface.style.setProperty("--radius", `${sphereRadius(width, height) * 0.94}px`);
      draw();
    }
    resize();
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    sizes?.observe(surface);
    window.addEventListener("resize", resize);

    const hasVideoCallback = typeof player.requestVideoFrameCallback === "function";
    function markVideoFrame() {
      videoFramePending = true;
      videoFrameId = player.requestVideoFrameCallback(markVideoFrame);
    }
    function animate(now: number) {
      const elapsed = Math.min(now - (lastFrameTime ?? now), 100);
      lastFrameTime = now;
      if (!drag.current && document.activeElement !== surface) {
        // Negative yaw turns clockwise as viewed from above.
        pose.current.yaw = (pose.current.yaw - fullTurn * elapsed / turnPeriodMs) % fullTurn;
        wavePhase.current = (wavePhase.current + fullTurn * elapsed / wavePeriodMs) % fullTurn;
      }
      const newVideoFrame = !videoFailed && !player.paused && player.readyState >= 2
        && (hasVideoCallback ? videoFramePending : player.currentTime !== drawnTime);
      if (renderer && newVideoFrame) {
        renderer.upload(player);
        if (!hasTexture) setReady(true);
        hasTexture = true;
        drawnTime = player.currentTime;
        videoFramePending = false;
      }
      if (!drag.current || newVideoFrame) draw();
      frameId = requestAnimationFrame(animate);
    }
    function stopFrames() {
      if (frameId !== undefined) cancelAnimationFrame(frameId);
      frameId = undefined;
      lastFrameTime = undefined;
      if (videoFrameId !== undefined) player.cancelVideoFrameCallback(videoFrameId);
      videoFrameId = undefined;
    }
    function syncPlayback() {
      if (reducedMotion || !inView || document.hidden) {
        if (!player.paused) player.pause();
        stopFrames();
        return;
      }
      if (frameId === undefined) frameId = requestAnimationFrame(animate);
      if (!renderer || videoFailed) return;
      if (hasVideoCallback && videoFrameId === undefined) videoFrameId = player.requestVideoFrameCallback(markVideoFrame);
      if (!player.hasAttribute("src")) player.src = movieUrl;
      void player.play().catch(() => { /* The still atlas remains draggable. */ });
    }
    function onError() { videoFailed = true; syncPlayback(); }
    const visibility = reducedMotion || typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      syncPlayback();
    });
    visibility?.observe(surface);
    const poster = new Image();
    if (renderer) {
      poster.onload = () => {
        if (!alive || hasTexture) return;
        renderer.upload(poster);
        hasTexture = true;
        draw();
        setReady(true);
      };
      poster.onerror = () => { if (alive && !hasTexture) setFallback(true); };
      poster.src = posterUrl;
    }
    function onLost(event: Event) {
      event.preventDefault();
      setContextVersion((version) => version + 1);
    }
    function onRestored() { setContextVersion((version) => version + 1); }
    screen.addEventListener("webglcontextlost", onLost);
    screen.addEventListener("webglcontextrestored", onRestored);
    player.addEventListener("error", onError);
    document.addEventListener("visibilitychange", syncPlayback);
    syncPlayback();
    return () => {
      alive = false;
      redraw.current = () => {};
      stopFrames();
      player.removeEventListener("error", onError);
      if (player.hasAttribute("src")) {
        player.pause();
        player.removeAttribute("src");
        player.load();
      }
      poster.onload = null;
      poster.onerror = null;
      renderer?.dispose();
      visibility?.disconnect();
      sizes?.disconnect();
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", syncPlayback);
      screen.removeEventListener("webglcontextlost", onLost);
      screen.removeEventListener("webglcontextrestored", onRestored);
    };
  }, [reducedMotion, contextVersion]);

  function rotate(yaw: number, pitch: number) {
    pose.current = { yaw: yaw % fullTurn, pitch: Math.max(-0.65, Math.min(0.65, pitch)) };
    redraw.current();
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, ...pose.current, locked: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const held = drag.current;
    if (!held || held.id !== event.pointerId) return;
    const dx = event.clientX - held.x, dy = event.clientY - held.y;
    if (!held.locked) {
      if (Math.hypot(dx, dy) < 5) return;
      if (event.pointerType === "touch" && Math.abs(dy) > Math.abs(dx)) { finish(event); return; }
      held.locked = true;
      event.currentTarget.dataset.dragging = "true";
    }
    const speed = 1.05 / Math.max(1, sphereRadius(event.currentTarget.clientWidth, event.currentTarget.clientHeight));
    rotate(held.yaw + dx * speed, held.pitch - (event.pointerType === "touch" ? 0 : dy * speed));
  }
  function finish(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  return (
    <div ref={stage} className="film-sphere" role="slider" aria-label={labels.filmWall}
      tabIndex={0} aria-valuemin={0} aria-valuemax={359} aria-valuenow={0}
      onKeyDown={event => {
        let yaw = pose.current.yaw;
        switch (event.key) {
          case "ArrowLeft": case "ArrowDown": yaw -= step; break;
          case "ArrowRight": case "ArrowUp": yaw += step; break;
          case "Home": yaw = 0; break;
          case "End": yaw = 359 * fullTurn / 360; break;
          default: return;
        }
        event.preventDefault();
        rotate(yaw, pose.current.pitch);
      }}
      onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
      <canvas ref={canvas} aria-hidden="true" style={{ opacity: ready ? 1 : 0 }} />
      {fallback && !ready && <PosterSphere />}
      <video ref={video} className="film-sphere__source" aria-hidden="true" muted loop playsInline preload="none" />
    </div>
  );
}
