import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { useProviderAddModalState } from "../src/pages/use-provider-add-modal-state";

const globals = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"] as const;
const previous = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  win = new Window({ url: "http://localhost/" });
  for (const key of globals) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value:
        key === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : key === "window"
            ? win
            : Reflect.get(win, key),
    });
  }
  host = document.createElement("div");
  document.body.append(host);
  root = (await import("react-dom/client")).createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  win.close();
  for (const key of globals) {
    const descriptor = previous.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("demotion clears hidden add-modal state and re-promotion does not reopen it", async () => {
  const exposed: {
    current: ReturnType<typeof useProviderAddModalState> | null;
  } = { current: null };
  function Probe({ canManage }: { canManage: boolean }) {
    exposed.current = useProviderAddModalState(canManage);
    return null;
  }

  function KeyedProbe({ canManage }: { canManage: boolean }) {
    return (
      <Probe key={canManage ? "manage" : "read-only"} canManage={canManage} />
    );
  }

  await act(async () => {
    root.render(<KeyedProbe canManage={true} />);
  });
  await act(async () => {
    exposed.current?.openAddModal();
  });
  expect(exposed.current?.adding).toBe(true);

  await act(async () => {
    root.render(<KeyedProbe canManage={false} />);
  });
  expect(exposed.current?.adding).toBe(false);
  expect(exposed.current?.addIntent).toBeNull();

  await act(async () => {
    exposed.current?.openAddModal();
  });
  expect(exposed.current?.adding).toBe(false);

  await act(async () => {
    root.render(<KeyedProbe canManage={true} />);
  });
  expect(exposed.current?.adding).toBe(false);

  await act(async () => {
    exposed.current?.openAddModal();
  });
  expect(exposed.current?.adding).toBe(true);
});
