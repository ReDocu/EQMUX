// 전역 이벤트 피드 쪽 넘기기 (FR-G-43) — 전체를 램에 올리지 않는다. 첫 쪽(head)은 이벤트 로그가 바뀔 때마다
// 다시 읽고, 아래로 내려 더 읽은 쪽(tail)은 따로 든다. 둘을 합쳐 보인다.
// head를 다시 읽었는데 앞 head와 겹치지 않으면(한 번에 한 쪽보다 많이 쌓였다) 사이가 비므로 tail을 버린다.
import { createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { Accessor } from "solid-js";
import { mergeFeed, queryGlobalEvents } from "./events";
import type { FeedEvent } from "./events";
import { onEventLog } from "./mock";
import { isTauri } from "./pty";

/** 메모리에 드는 행 상한 — 더 오래된 것은 로그 탭 검색(FTS)이 맡는다 */
export const FEED_CAP = 2000;

/** 새로 읽은 head가 앞 head와 이어지나 (순수 함수) — 한 쪽을 다 못 채웠으면 전부 읽은 것이라 늘 이어진다 */
export function headContinues(prev: FeedEvent[], next: FeedEvent[], pageSize: number): boolean {
  if (prev.length === 0 || next.length < pageSize) return true;
  return next[next.length - 1].ts <= prev[0].ts;
}

export interface FeedPager {
  items: Accessor<FeedEvent[]>;
  /** 다음(더 오래된) 쪽을 읽는다 — 읽는 중·끝·상한이면 아무것도 하지 않는다 */
  more: () => Promise<void>;
  loading: Accessor<boolean>;
  done: Accessor<boolean>;
  capped: Accessor<boolean>;
}

export function createGlobalFeed(pageSize: number, cap = FEED_CAP): FeedPager {
  const [head, setHead] = createSignal<FeedEvent[]>([]);
  const [tail, setTail] = createSignal<FeedEvent[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [done, setDone] = createSignal(false);
  const [ready, setReady] = createSignal(false);
  const items = createMemo(() => mergeFeed(head(), tail()));
  const capped = () => items().length >= cap;

  onMount(() => {
    if (!isTauri()) return;
    const load = () =>
      void queryGlobalEvents(pageSize).then((next) => {
        if (!headContinues(head(), next, pageSize)) {
          setTail([]);
          setDone(false);
        }
        if (next.length < pageSize) setDone(true); // 첫 쪽이 다다 — 더 읽을 것이 없다
        setHead(next);
        setReady(true);
      });
    load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = onEventLog(() => {
      clearTimeout(timer);
      timer = setTimeout(load, 500);
    });
    onCleanup(() => {
      clearTimeout(timer);
      unsub();
    });
  });

  const more = async () => {
    if (!ready() || loading() || done() || capped()) return;
    setLoading(true);
    try {
      const older = await queryGlobalEvents(pageSize, items());
      if (older.length === 0) setDone(true);
      else setTail((t) => mergeFeed(t, older));
      if (older.length < pageSize) setDone(true);
    } finally {
      setLoading(false);
    }
  };

  return { items, more, loading, done, capped };
}
