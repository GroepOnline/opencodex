import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useRef, useState, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { useT } from "../src/i18n/shared";
import { Modal, ModalCard } from "../src/components/primitives/modal";
import { ModelsModals } from "../src/pages/models-modals";
import { QuarantineTrashPanel } from "../src/components/storage-workspace/quarantine-trash-panel";
import { ArchivedCleanupPanel } from "../src/components/storage-workspace/archived-cleanup-panel";
import DangerZone from "../src/features/system/components/DangerZone";
import { ManagementRoleContext } from "../src/management-role";
import { seedDicts } from "./helpers/locales";

await seedDicts();

const GLOBALS = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "HTMLElement",
  "KeyboardEvent",
  "IS_REACT_ACT_ENVIRONMENT",
  "fetch",
  "alert",
] as const;

let descriptors: Map<string, PropertyDescriptor | undefined>;
let win: Window;
let host: HTMLDivElement;
let opener: HTMLButtonElement;
let background: HTMLButtonElement;
let root: Root | undefined;

const noop = () => {
  // Intentionally inert test callback.
};

beforeEach(() => {
  descriptors = new Map(
    GLOBALS.map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  win = new Window({ url: "http://localhost/" });
  win.localStorage.setItem("ocx-lang", "en");
  for (const key of GLOBALS) {
    const value =
      key === "window"
        ? win
        : key === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : key === "fetch"
            ? async () => Response.json({})
            : key === "alert"
              ? noop
              : Reflect.get(win, key);
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
  host = document.createElement("div");
  opener = document.createElement("button");
  opener.type = "button";
  opener.textContent = "Open dialog";
  background = document.createElement("button");
  background.type = "button";
  background.textContent = "Background control";
  document.body.append(opener, background, host);
  root = undefined;
});

afterEach(async () => {
  await unmount();
  await win.happyDOM.close();
  for (const key of GLOBALS) {
    const descriptor = descriptors.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function mount(node: ReactElement) {
  opener.focus();
  root = (await import("react-dom/client")).createRoot(host);
  await act(async () => {
    root!.render(<LanguageProvider>{node}</LanguageProvider>);
  });
}

async function unmount() {
  if (!root) return;
  await act(async () => {
    root!.unmount();
  });
  root = undefined;
}

async function pressKey(
  target: Element | Document,
  name: string,
  shiftKey = false,
) {
  const event = new KeyboardEvent("keydown", {
    key: name,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await act(async () => {
      await new Promise<void>((resolve) => win.setTimeout(resolve, 10));
    });
  }
}

test("Modal primitive traps Tab/Shift+Tab, honors initialFocusRef, contains focusin, dismisses on Escape, and restores focus", async () => {
  let dismissed = 0;

  function Harness() {
    const [open, setOpen] = useState(true);
    const secondRef = useRef<HTMLButtonElement>(null);
    return open ? (
      <Modal
        aria-label="Test dialog"
        initialFocusRef={secondRef}
        onDismiss={() => {
          dismissed++;
          setOpen(false);
        }}
      >
        <ModalCard>
          <button type="button" id="first-btn">
            First
          </button>
          <button ref={secondRef} type="button" id="second-btn">
            Second
          </button>
        </ModalCard>
      </Modal>
    ) : null;
  }

  await mount(<Harness />);
  const first = host.querySelector<HTMLButtonElement>("#first-btn")!;
  const second = host.querySelector<HTMLButtonElement>("#second-btn")!;

  expect(document.activeElement).toBe(second);

  // Tab from last wraps to first
  expect((await pressKey(second, "Tab")).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(first);

  // Shift+Tab from first wraps to last
  expect((await pressKey(first, "Tab", true)).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(second);

  // Stray focusin outside the modal is pulled back inside
  background.focus();
  expect(
    host.querySelector(".modal-overlay")!.contains(document.activeElement),
  ).toBe(true);

  // Escape invokes onDismiss and restores focus to opener
  expect((await pressKey(second, "Escape")).defaultPrevented).toBe(true);
  expect(dismissed).toBe(1);
  expect(host.querySelector(".modal-overlay")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

test("Modal falls back to first focusable element when initialFocusRef is disabled", async () => {
  function Harness() {
    const disabledRef = useRef<HTMLButtonElement>(null);
    return (
      <Modal aria-label="Fallback dialog" initialFocusRef={disabledRef}>
        <ModalCard>
          <button type="button" id="enabled-btn">
            Enabled
          </button>
          <button ref={disabledRef} type="button" disabled>
            Disabled
          </button>
        </ModalCard>
      </Modal>
    );
  }

  await mount(<Harness />);
  const enabled = host.querySelector<HTMLButtonElement>("#enabled-btn")!;
  expect(document.activeElement).toBe(enabled);
});

test("Modal suspends focus trapping while suspended and resumes focus ownership when unsuspended", async () => {
  let dismissed = 0;
  let setSuspendedExternal!: (value: boolean) => void;

  function Harness() {
    const [suspended, setSuspended] = useState(false);
    setSuspendedExternal = setSuspended;
    return (
      <Modal
        aria-label="Suspendable dialog"
        isSuspended={suspended}
        onDismiss={() => {
          dismissed++;
        }}
      >
        <ModalCard>
          <button type="button" id="modal-btn">
            Inside
          </button>
        </ModalCard>
      </Modal>
    );
  }

  await mount(<Harness />);
  const inside = host.querySelector<HTMLButtonElement>("#modal-btn")!;
  expect(document.activeElement).toBe(inside);

  await act(async () => {
    setSuspendedExternal(true);
  });

  // While suspended, focus can leave and Escape does not dismiss
  background.focus();
  expect(document.activeElement).toBe(background);
  await pressKey(background, "Escape");
  expect(dismissed).toBe(0);

  // When unsuspended, focus returns inside the modal and Escape works again
  await act(async () => {
    setSuspendedExternal(false);
  });
  expect(document.activeElement).toBe(inside);
  await pressKey(inside, "Escape");
  expect(dismissed).toBe(1);
});

test("Modal ignores an open non-modal native dialog that does not own focus", async () => {
  await mount(
    <Modal aria-label="Dialog above non-modal native dialog">
      <ModalCard>
        <button type="button" id="inside-modal">
          Inside
        </button>
      </ModalCard>
    </Modal>,
  );
  const inside = host.querySelector<HTMLButtonElement>("#inside-modal")!;
  expect(document.activeElement).toBe(inside);

  const native = document.createElement("dialog");
  native.setAttribute("open", "");
  const nativeButton = document.createElement("button");
  nativeButton.type = "button";
  native.append(nativeButton);
  const originalMatches = native.matches.bind(native);
  Object.defineProperty(native, "matches", {
    configurable: true,
    value: (selector: string) =>
      selector === ":modal" ? false : originalMatches(selector),
  });
  document.body.append(native);
  try {
    background.focus();
    expect(
      host.querySelector(".modal-overlay")!.contains(document.activeElement),
    ).toBe(true);
  } finally {
    native.remove();
  }
});

test("Modal resuming preserves focus inside a controlled popup", async () => {
  let setSuspendedExternal!: (value: boolean) => void;

  function Harness() {
    const [suspended, setSuspended] = useState(false);
    setSuspendedExternal = setSuspended;
    return (
      <>
        <Modal aria-label="Popup controlling dialog" isSuspended={suspended}>
          <ModalCard>
            <button
              type="button"
              aria-expanded="true"
              aria-controls="controlled-popup"
            >
              Options
            </button>
            <button type="button" id="inside-modal">
              Inside
            </button>
          </ModalCard>
        </Modal>
        <div id="controlled-popup">
          <button type="button" id="popup-option">
            Popup option
          </button>
        </div>
      </>
    );
  }

  await mount(<Harness />);
  const popupOption = host.querySelector<HTMLButtonElement>("#popup-option")!;
  const trigger = host.querySelector<HTMLButtonElement>(
    '[aria-controls="controlled-popup"]',
  )!;
  expect(document.activeElement).toBe(trigger);

  popupOption.focus();
  expect(document.activeElement).toBe(popupOption);

  await act(async () => {
    setSuspendedExternal(true);
  });
  expect(document.activeElement).toBe(popupOption);

  await act(async () => {
    setSuspendedExternal(false);
  });
  expect(document.activeElement).toBe(popupOption);
});

test("ModelsModals v2 help dialog focuses inside, dismisses on Escape, and restores focus", async () => {
  function Harness() {
    const [v2HelpOpen, setV2HelpOpen] = useState(true);
    return (
      <ModelsModals
        v2HelpOpen={v2HelpOpen}
        setV2HelpOpen={setV2HelpOpen}
        customModalOpen={false}
        setCustomModalOpen={noop}
        customSaving={false}
        customModalMode="add"
        customModalProvider="openai"
        customError=""
        customFormModelId=""
        setCustomFormModelId={noop}
        customFormDisplayName=""
        setCustomFormDisplayName={noop}
        customFormShowCustomCtx={false}
        setCustomFormShowCustomCtx={noop}
        customFormContextWindow=""
        setCustomFormContextWindow={noop}
        customFormModalities={["text"]}
        setCustomFormModalities={noop}
        customFormReasoningEfforts={[]}
        setCustomFormReasoningEfforts={noop}
        onSaveCustom={noop}
      />
    );
  }

  await mount(<Harness />);
  const overlay = host.querySelector<HTMLElement>(".modal-overlay")!;
  expect(overlay).not.toBeNull();
  expect(overlay.contains(document.activeElement)).toBe(true);

  await pressKey(document.activeElement!, "Escape");
  expect(host.querySelector(".modal-overlay")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

test("ModelsModals custom model dialog focuses Model ID input, traps Tab, blocks Escape while saving, and restores focus", async () => {
  let setSavingExternal!: (saving: boolean) => void;

  function Harness() {
    const [open, setOpen] = useState(true);
    const [saving, setSaving] = useState(false);
    const [modelId, setModelId] = useState("gpt-custom");
    setSavingExternal = setSaving;
    return (
      <ModelsModals
        v2HelpOpen={false}
        setV2HelpOpen={noop}
        customModalOpen={open}
        setCustomModalOpen={setOpen}
        customSaving={saving}
        customModalMode="add"
        customModalProvider="openai"
        customError=""
        customFormModelId={modelId}
        setCustomFormModelId={setModelId}
        customFormDisplayName=""
        setCustomFormDisplayName={noop}
        customFormShowCustomCtx={false}
        setCustomFormShowCustomCtx={noop}
        customFormContextWindow=""
        setCustomFormContextWindow={noop}
        customFormModalities={["text"]}
        setCustomFormModalities={noop}
        customFormReasoningEfforts={[]}
        setCustomFormReasoningEfforts={noop}
        onSaveCustom={noop}
      />
    );
  }

  await mount(<Harness />);
  const overlay = host.querySelector<HTMLElement>(".modal-overlay")!;
  const modelIdInput = overlay.querySelector<HTMLInputElement>("input.input")!;
  const closeBtn = overlay.querySelector<HTMLButtonElement>(
    'button[aria-label="Close"]',
  )!;

  // Initial focus lands on Model ID input, not Close button
  expect(document.activeElement).toBe(modelIdInput);

  // Shift+Tab from Close button wraps to the last focusable button inside the modal
  closeBtn.focus();
  expect((await pressKey(closeBtn, "Tab", true)).defaultPrevented).toBe(true);
  expect(overlay.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).not.toBe(background);

  // Escape is blocked while customSaving is true
  await act(async () => {
    setSavingExternal(true);
  });
  await pressKey(overlay, "Escape");
  expect(host.querySelector(".modal-overlay")).not.toBeNull();

  // Escape closes once customSaving is false and restores focus
  await act(async () => {
    setSavingExternal(false);
  });
  await pressKey(overlay, "Escape");
  expect(host.querySelector(".modal-overlay")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

test("ModelsModals custom model dialog preserves controlled Select popup focus without stealing it", async () => {
  function Harness() {
    const [ctx, setCtx] = useState("");
    return (
      <ModelsModals
        v2HelpOpen={false}
        setV2HelpOpen={noop}
        customModalOpen={true}
        setCustomModalOpen={noop}
        customSaving={false}
        customModalMode="add"
        customModalProvider="openai"
        customError=""
        customFormModelId="gpt-custom"
        setCustomFormModelId={noop}
        customFormDisplayName=""
        setCustomFormDisplayName={noop}
        customFormShowCustomCtx={false}
        setCustomFormShowCustomCtx={noop}
        customFormContextWindow={ctx}
        setCustomFormContextWindow={setCtx}
        customFormModalities={["text"]}
        setCustomFormModalities={noop}
        customFormReasoningEfforts={[]}
        setCustomFormReasoningEfforts={noop}
        onSaveCustom={noop}
      />
    );
  }

  await mount(<Harness />);
  const selectTrigger = host.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="listbox"]',
  )!;
  expect(selectTrigger).not.toBeNull();

  await act(async () => {
    selectTrigger.click();
  });

  const popupId = selectTrigger.getAttribute("aria-controls");
  expect(selectTrigger.getAttribute("aria-expanded")).toBe("true");
  expect(popupId).toBeTruthy();

  const popup = document.getElementById(popupId!);
  expect(popup).not.toBeNull();
  const option = popup!.querySelector<HTMLElement>('[role="option"]')!;
  option.focus();
  // Modal focusin containment must allow focus inside the controlled Select popup
  expect(popup!.contains(document.activeElement)).toBe(true);
});

test("QuarantineTrashPanel StorageConfirmDialog focuses Cancel, traps Tab, blocks Escape while busy, and restores focus", async () => {
  let resolveRestore!: (res: Response) => void;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/storage/trash")) {
      return Response.json({
        entries: [
          {
            id: "trash-1",
            epoch: "1700000000000-1",
            fileCount: 3,
            bytes: 1024,
            mode: "quarantine",
          },
        ],
      });
    }
    if (init?.method === "POST" && url.endsWith("/api/storage/trash/restore")) {
      return await new Promise<Response>((resolve) => {
        resolveRestore = resolve;
      });
    }
    return Response.json({});
  }) as typeof fetch;

  function Harness() {
    const t = useT();
    return (
      <QuarantineTrashPanel
        apiBase=""
        locale="en"
        t={t}
        onDone={noop}
        reloadToken={0}
      />
    );
  }

  await mount(<Harness />);
  await waitFor(() => host.querySelector("tbody button") !== null);

  const restoreTrigger = host.querySelector<HTMLButtonElement>("tbody button")!;
  restoreTrigger.focus();
  await act(async () => {
    restoreTrigger.click();
  });

  const overlay = host.querySelector<HTMLElement>(".modal-overlay")!;
  expect(overlay).not.toBeNull();
  const [cancelBtn, confirmBtn] =
    overlay.querySelectorAll<HTMLButtonElement>("button");

  // Initial focus lands on Cancel
  expect(document.activeElement).toBe(cancelBtn);

  // Tab wraps between Cancel and Restore
  await pressKey(cancelBtn!, "Tab");
  expect(document.activeElement).toBe(confirmBtn);
  await pressKey(confirmBtn!, "Tab");
  expect(document.activeElement).toBe(cancelBtn);

  // Start restore -> busy=true -> Escape must not close
  await act(async () => {
    confirmBtn!.click();
  });
  await pressKey(overlay, "Escape");
  expect(host.querySelector(".modal-overlay")).not.toBeNull();

  // Fail restore so dialog stays open and busy=false, then Escape closes and restores focus
  await act(async () => {
    resolveRestore(
      Response.json({ ok: false, error: "restore_failed" }, { status: 500 }),
    );
  });
  await waitFor(() => !cancelBtn!.disabled);

  await pressKey(cancelBtn!, "Escape");
  expect(host.querySelector(".modal-overlay")).toBeNull();
  expect(document.activeElement).toBe(restoreTrigger);
});

test("ArchivedCleanupPanel StorageConfirmDialog focuses Cancel, traps Tab, blocks Escape while busy, and restores focus", async () => {
  let resolveCleanup!: (res: Response) => void;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (
      init?.method === "POST" &&
      url.endsWith("/api/storage/cleanup/preview")
    ) {
      return Response.json({
        percent: 25,
        count: 2,
        bytes: 2048,
        digest: "abc123",
        candidates: [{ relPath: "a.jsonl" }, { relPath: "b.jsonl" }],
      });
    }
    if (init?.method === "POST" && url.endsWith("/api/storage/cleanup")) {
      return await new Promise<Response>((resolve) => {
        resolveCleanup = resolve;
      });
    }
    return Response.json({});
  }) as typeof fetch;

  function Harness() {
    const t = useT();
    return <ArchivedCleanupPanel apiBase="" locale="en" t={t} onDone={noop} />;
  }

  await mount(<Harness />);
  const buttons = [...host.querySelectorAll<HTMLButtonElement>("button")];
  const previewBtn = buttons.at(-1)!;
  previewBtn.focus();
  await act(async () => {
    previewBtn.click();
  });
  await waitFor(() => host.querySelector(".modal-overlay") !== null);

  const overlay = host.querySelector<HTMLElement>(".modal-overlay")!;
  const checkbox = overlay.querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  )!;
  const [cancelBtn, confirmBtn] =
    overlay.querySelectorAll<HTMLButtonElement>("button");

  // Initial focus lands on Cancel, not the checkbox
  expect(document.activeElement).toBe(cancelBtn);

  // Tab wraps around Cancel -> Confirm -> Checkbox -> Cancel
  await pressKey(cancelBtn!, "Tab");
  expect(document.activeElement).toBe(confirmBtn);
  await pressKey(confirmBtn!, "Tab");
  expect(document.activeElement).toBe(checkbox);

  // Start cleanup -> busy=true -> Escape must not close
  await act(async () => {
    confirmBtn!.click();
  });
  await pressKey(overlay, "Escape");
  expect(host.querySelector(".modal-overlay")).not.toBeNull();

  // Fail cleanup so dialog stays open and busy=false, then Escape closes and restores focus
  await act(async () => {
    resolveCleanup(
      Response.json({ ok: false, error: "cleanup_failed" }, { status: 500 }),
    );
  });
  await waitFor(() => !cancelBtn!.disabled);

  await pressKey(cancelBtn!, "Escape");
  expect(host.querySelector(".modal-overlay")).toBeNull();
  expect(document.activeElement).toBe(previewBtn);
});

test("DangerZone StopProxyDialog focuses Cancel, traps Tab, blocks Escape while stopping, and restores focus", async () => {
  let resolveStop!: (res: Response) => void;
  globalThis.fetch = (async () =>
    await new Promise<Response>((resolve) => {
      resolveStop = resolve;
    })) as typeof fetch;

  await mount(
    <ManagementRoleContext value={{ role: "owner", source: "oidc" }}>
      <DangerZone />
    </ManagementRoleContext>,
  );
  const stopTrigger =
    host.querySelector<HTMLButtonElement>("button.btn-danger")!;
  stopTrigger.focus();
  await act(async () => {
    stopTrigger.click();
  });

  const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
  expect(dialog).not.toBeNull();
  const [cancelBtn, confirmBtn] =
    dialog.querySelectorAll<HTMLButtonElement>("button");

  // Initial focus lands on Cancel
  expect(document.activeElement).toBe(cancelBtn);

  // Tab and Shift+Tab wrap strictly inside alertdialog
  await pressKey(cancelBtn!, "Tab");
  expect(document.activeElement).toBe(confirmBtn);
  await pressKey(confirmBtn!, "Tab");
  expect(document.activeElement).toBe(cancelBtn);
  await pressKey(cancelBtn!, "Tab", true);
  expect(document.activeElement).toBe(confirmBtn);

  // Escape closes when not stopping and restores focus
  await pressKey(confirmBtn!, "Escape");
  expect(host.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.activeElement).toBe(stopTrigger);

  // Reopen, trigger stop -> stopping=true -> Escape must not close
  await act(async () => {
    stopTrigger.click();
  });
  const dialog2 = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
  const confirmBtn2 = dialog2.querySelectorAll<HTMLButtonElement>("button")[1]!;
  await act(async () => {
    confirmBtn2.click();
  });
  await pressKey(dialog2, "Escape");
  expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();

  // Clean up pending fetch
  await act(async () => {
    resolveStop(new Response("busy", { status: 409 }));
  });
});
