/** @vitest-environment happy-dom */
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { lazyWithPreload, useIdlePreload } from "./lazy-with-preload";

const Page = ({ name }: { name: string }) => <p>Page {name}</p>;

const mount = () => {
  const container = document.createElement("div");
  return { container, root: createRoot(container) };
};

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("lazyWithPreload", () => {
  it("shows the fallback until the code has loaded, then the component", async () => {
    let finish: (component: typeof Page) => void = () => undefined;
    const LazyPage = lazyWithPreload(() => new Promise<typeof Page>((resolve) => { finish = resolve; }));
    const { container, root } = mount();
    await act(async () => root.render(<Suspense fallback="Loading"><LazyPage name="a" /></Suspense>));
    expect(container.textContent).toBe("Loading");
    await act(async () => finish(Page));
    expect(container.textContent).toBe("Page a");
    act(() => root.unmount());
  });

  it("renders without a fallback once preloaded and loads only once", async () => {
    const load = vi.fn(() => Promise.resolve(Page));
    const LazyPage = lazyWithPreload(load);
    await Promise.all([LazyPage.preload(), LazyPage.preload()]);
    const { container, root } = mount();
    // A synchronous act leaves no time for a suspended load to finish.
    act(() => root.render(<Suspense fallback="Loading"><LazyPage name="b" /></Suspense>));
    expect(container.textContent).toBe("Page b");
    expect(load).toHaveBeenCalledOnce();
    act(() => root.unmount());
  });

  it("tries again on first use after a failed preload", async () => {
    const load = vi.fn<() => Promise<typeof Page>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(Page);
    const LazyPage = lazyWithPreload(load);
    await expect(LazyPage.preload()).rejects.toThrow("offline");
    const { container, root } = mount();
    await act(async () => root.render(<Suspense fallback="Loading"><LazyPage name="c" /></Suspense>));
    expect(container.textContent).toBe("Page c");
    act(() => root.unmount());
  });
});

describe("useIdlePreload", () => {
  const stubIdleCallbacks = () => {
    const callbacks: (() => void)[] = [];
    vi.stubGlobal("requestIdleCallback", (callback: () => void) => callbacks.push(callback));
    vi.stubGlobal("cancelIdleCallback", (handle: number) => { callbacks[handle - 1] = () => undefined; });
    return { callbacks, runNext: (index: number) => act(async () => callbacks[index]?.()) };
  };
  const Preloader = ({ components, enabled }: { components: { preload: () => Promise<unknown> }[]; enabled: boolean }) => {
    useIdlePreload(components, enabled);
    return null;
  };

  it("loads one component per idle period and continues after a failure", async () => {
    const { callbacks, runNext } = stubIdleCallbacks();
    const components = [{ preload: vi.fn(() => Promise.reject(new Error("offline"))) }, { preload: vi.fn(() => Promise.resolve()) }];
    const { root } = mount();
    await act(async () => root.render(<Preloader components={components} enabled={false} />));
    expect(callbacks).toHaveLength(0);

    await act(async () => root.render(<Preloader components={components} enabled />));
    expect(callbacks).toHaveLength(1);
    await runNext(0);
    expect(components[1]!.preload).not.toHaveBeenCalled();
    await runNext(1);
    expect(components[1]!.preload).toHaveBeenCalledOnce();
    act(() => root.unmount());
  });

  it("stops when the component goes away", async () => {
    const { runNext } = stubIdleCallbacks();
    const components = [{ preload: vi.fn(() => Promise.resolve()) }];
    const { root } = mount();
    await act(async () => root.render(<Preloader components={components} enabled />));
    act(() => root.unmount());
    await runNext(0);
    expect(components[0]!.preload).not.toHaveBeenCalled();
  });
});
