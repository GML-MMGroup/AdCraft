import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeFilmSphere } from "./home/HomeFilmSphere";
import * as filmWall from "./home/filmSphereRenderer";
import { HomeShowcase } from "./HomeShowcase";

describe("HomeShowcase", () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders the Home composition without functional controls in static mode", () => {
    const view = render(<HomeShowcase mode="static" />);

    expect(view.container.querySelector("video")).toBeNull();
    expect(view.container.querySelector(".home-product-hero__poster")?.getAttribute("src")).toBe("/assets/home-hero-poster.webp");
    expect(screen.queryByRole("button", { name: "Unmute" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "One Sentence Becomes an Ad film." })).toBeTruthy();
    expect(screen.getByTestId("home-hero-accent").textContent).toBe("Ad film.");
    expect(screen.getByTestId("home-hero-accent").querySelector("svg")).toBeNull();
    expect(screen.queryByRole("button", { name: /create your project/i })).toBeNull();
    expect(screen.queryByText("Preview Case")).toBeNull();
    expect(screen.queryByText("All")).toBeNull();
    expect(screen.queryByText("Pick up the latest creative thread.")).toBeNull();
    expect(screen.getByRole("heading", { name: "Recent Projects" }).parentElement?.querySelector("p")).toBeNull();
    expect(screen.queryByText("References, templates, and generated video ideas.")).toBeNull();
    expect(screen.getByRole("heading", { name: "Discover" }).parentElement?.querySelector("p")).toBeNull();
  });

  it("renders two linked Discover tracks and supports keyboard navigation", async () => {
    const openPreview = vi.fn();
    const view = render(
      <HomeShowcase
        mode="interactive"
        interactions={{
          createProject: vi.fn(),
          openPreview,
          closePreview: vi.fn(),
        }}
      />,
    );

    const orbit = await within(view.container).findByLabelText("Discover inspiration gallery");
    const upperTrack = orbit.querySelector("[data-discover-track=upper]");
    const lowerTrack = orbit.querySelector("[data-discover-track=lower]");
    const card = within(upperTrack as HTMLElement).getByRole("button", { name: "upper Scene Extension" });

    expect(orbit.getAttribute("aria-roledescription")).toBe("carousel");
    expect(screen.queryByRole("button", { name: "All" })).toBeNull();
    expect(upperTrack).toBeTruthy();
    expect(lowerTrack).toBeTruthy();
    expect(orbit.dataset.activeIndex).toContain("upper:3");
    expect(orbit.dataset.activeIndex).toContain("lower:2");
    expect(card.getAttribute("aria-current")).toBe("true");
    expect(card.classList.contains("is-selected")).toBe(false);
    expect(within(lowerTrack as HTMLElement).getByRole("button", { name: "lower Poster Motion" }).getAttribute("aria-current")).toBe("true");

    fireEvent.keyDown(card, { key: "ArrowRight" });
    expect(orbit.dataset.activeIndex).not.toContain("upper:3");
    expect(card.getAttribute("aria-current")).toBe("false");

    fireEvent.keyDown(card, { key: "ArrowLeft" });
    expect(orbit.dataset.activeIndex).toContain("upper:3");

    const lowerCard = within(lowerTrack as HTMLElement).getByRole("button", { name: "lower Product Aura" });
    fireEvent.click(lowerCard);
    expect(card.getAttribute("aria-current")).toBe("true");
    expect(card.classList.contains("is-selected")).toBe(false);
    expect(lowerCard.getAttribute("aria-current")).toBe("true");
    expect(lowerCard.classList.contains("is-selected")).toBe(true);
    expect(orbit.dataset.activeIndex).toContain("upper:3");
    expect(orbit.dataset.activeIndex).toContain("lower:4");

    fireEvent.click(card);
    expect(openPreview).toHaveBeenCalledTimes(1);
  });

  it("loads one muted film reel in view and releases it for reduced motion", () => {
    const renderer = { draw: vi.fn(), resize: vi.fn(), upload: vi.fn(), dispose: vi.fn() };
    vi.spyOn(filmWall, "createFilmSphereRenderer").mockReturnValue(renderer);
    vi.stubGlobal("WebGLRenderingContext", class {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
    let report!: IntersectionObserverCallback;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: IntersectionObserverCallback) { report = callback; }
      observe() {}
      disconnect() {}
    });

    const view = render(<HomeFilmSphere reducedMotion={false} />);
    const player = view.container.querySelector("video")!;
    expect(player.hasAttribute("src")).toBe(false);
    const intersect = (isIntersecting: boolean) => act(() =>
      report([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver));
    intersect(true);
    expect(player.getAttribute("src")).toBe("/film-wall/films.mp4");
    expect(player.muted && player.loop && player.playsInline).toBe(true);
    expect(player.play).toHaveBeenCalledOnce();
    vi.spyOn(player, "paused", "get").mockReturnValue(false);
    intersect(false);
    expect(player.pause).toHaveBeenCalledOnce();
    view.rerender(<HomeFilmSphere reducedMotion />);
    expect(player.hasAttribute("src")).toBe(false);
    expect(renderer.dispose).toHaveBeenCalledOnce();
  });

  it("turns the poster sphere clockwise while its pitch rises and falls", () => {
    let frame!: FrameRequestCallback;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frame = callback; return 1; });
    const cancel = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", cancel);
    const view = render(<HomeFilmSphere reducedMotion={false} />);
    const surface = screen.getByRole("slider", { name: "Film gallery" });
    const angle = (name: string) => parseFloat(surface.style.getPropertyValue(name));

    frame(0);
    const initialPitch = angle("--pitch");
    let previousYaw = angle("--yaw");
    const pitches = [];
    for (let now = 100; now <= 20_000; now += 100) {
      frame(now);
      const yaw = angle("--yaw");
      expect(yaw).toBeLessThan(previousYaw);
      previousYaw = yaw;
      pitches.push(angle("--pitch"));
    }
    expect(Math.max(...pitches)).toBeGreaterThan(initialPitch + 0.05);
    expect(Math.min(...pitches)).toBeLessThan(initialPitch - 0.05);
    view.rerender(<HomeFilmSphere reducedMotion />);
    expect(cancel).toHaveBeenCalledWith(1);
  });

  it("lets users rotate the poster sphere without opening a film preview", () => {
    const openPreview = vi.fn();
    render(<HomeShowcase mode="interactive" interactions={{ createProject: vi.fn(), openPreview, closePreview: vi.fn() }} />);
    const surface = screen.getByRole("slider", { name: "Film gallery" });
    const yaw = surface.style.getPropertyValue("--yaw");
    expect(screen.queryByText("Drag to rotate")).toBeNull();
    surface.focus();
    expect(document.activeElement).toBe(surface);
    fireEvent.keyDown(surface, { key: "ArrowRight" });
    expect(surface.style.getPropertyValue("--yaw")).not.toBe(yaw);
    fireEvent.keyDown(surface, { key: "ArrowLeft" });
    expect(surface.style.getPropertyValue("--yaw")).toBe(yaw);
    expect(surface.getAttribute("aria-valuenow")).toBe("0");
    fireEvent.keyDown(surface, { key: "End" });
    expect(surface.getAttribute("aria-valuetext")).toBe("359°");
    fireEvent.keyDown(surface, { key: "Home" });
    expect(surface.getAttribute("aria-valuetext")).toBe("0°");
    fireEvent.click(surface);
    fireEvent.doubleClick(surface);
    expect(openPreview).not.toHaveBeenCalled();
    expect(document.querySelector(".video-modal.is-open")).toBeNull();
  });
});
