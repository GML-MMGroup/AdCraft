import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type UIEventHandler,
} from "react";

const BOTTOM_THRESHOLD_PX = 24;

function maxScrollTop(element: HTMLElement) {
  return Math.max(0, element.scrollHeight - element.clientHeight);
}

function isNearTimelineBottom(element: HTMLElement) {
  return maxScrollTop(element) - element.scrollTop <= BOTTOM_THRESHOLD_PX;
}

export function useChatTimelineScroll({
  contentVersion,
  resetKey,
  visible = true,
}: {
  contentVersion: string;
  resetKey: string;
  visible?: boolean;
}) {
  const timelineRef = useRef<HTMLDivElement>(null);
  const timelineContentRef = useRef<HTMLDivElement>(null);
  const followingLatestRef = useRef(true);
  const lastFollowedTop = useRef(0);
  const [hasUnseenContent, setHasUnseenContent] = useState(false);

  const scrollToLatest = useCallback(() => {
    const element = timelineRef.current;
    if (!element) return;
    element.scrollTop = maxScrollTop(element);
    lastFollowedTop.current = element.scrollTop;
  }, []);

  const followLatest = useCallback(() => {
    followingLatestRef.current = true;
    timelineRef.current?.toggleAttribute("data-following-latest", true);
    setHasUnseenContent(false);
    scrollToLatest();
  }, [scrollToLatest]);

  const onTimelineScroll = useCallback<UIEventHandler<HTMLDivElement>>((event) => {
    const element = event.currentTarget;
    const followingLatest = isNearTimelineBottom(element);
    // A queued scroll event can arrive after historical cards grow. Only an
    // upward move away from our last position means the reader left the tail.
    if (followingLatestRef.current && !followingLatest && element.scrollTop >= lastFollowedTop.current - 1) {
      scrollToLatest();
      return;
    }
    followingLatestRef.current = followingLatest;
    element.toggleAttribute("data-following-latest", followingLatest);
    if (followingLatest) {
      lastFollowedTop.current = element.scrollTop;
      setHasUnseenContent(false);
    }
  }, [scrollToLatest]);

  useLayoutEffect(() => {
    if (visible) followLatest();
  }, [followLatest, resetKey, visible]);

  useLayoutEffect(() => {
    if (followingLatestRef.current) {
      scrollToLatest();
      return;
    }
    setHasUnseenContent(true);
  }, [contentVersion, scrollToLatest]);

  useLayoutEffect(() => {
    if (!visible || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      if (followingLatestRef.current) scrollToLatest();
    });
    if (timelineRef.current) observer.observe(timelineRef.current);
    if (timelineContentRef.current) observer.observe(timelineContentRef.current);
    return () => observer.disconnect();
  }, [resetKey, scrollToLatest, visible]);

  return {
    timelineRef,
    timelineContentRef,
    onTimelineScroll,
    hasUnseenContent,
    followLatest,
  };
}
