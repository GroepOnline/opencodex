/* Application preferences; destructive actions remain in System. */
import { useEffect, useRef, useState, type RefObject } from "react";
import {
  applyContrast,
  readStoredContrast,
  subscribeContrast,
  type Contrast,
} from "../app/contrast";
import { IconGithub, IconMonitor, IconMoon, IconSun, IconX } from "../icons";
import { useI18n, useT, LOCALES, type Locale, type TKey } from "../i18n/shared";
import { Select } from "../ui";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "./primitives/sheet";
import { Button } from "./primitives/button";
import { ToggleGroup, ToggleGroupItem } from "./primitives/toggle-group";

type Theme = "light" | "dark" | "system";
type Skin = "devin" | "strak";
const THEME_OPTIONS: { id: Theme; tkey: TKey; Icon: typeof IconSun }[] = [
  { id: "light", tkey: "theme.light", Icon: IconSun },
  { id: "dark", tkey: "theme.dark", Icon: IconMoon },
  { id: "system", tkey: "theme.system", Icon: IconMonitor },
];
const SKIN_OPTIONS: { id: Skin; tkey: TKey }[] = [
  { id: "devin", tkey: "skin.devin" },
  { id: "strak", tkey: "skin.strak" },
];
const CONTRAST_OPTIONS: { id: Contrast; tkey: TKey }[] = [
  { id: "system", tkey: "contrast.system" },
  { id: "standard", tkey: "contrast.standard" },
  { id: "high", tkey: "contrast.high" },
];

function readStoredSkin(): Skin {
  try {
    const stored = localStorage.getItem("ocx-style");
    if (stored === "strak" || stored === "devin") return stored;
  } catch {
    /* ignore */
  }
  const attr = document.documentElement.getAttribute("data-style");
  return attr === "strak" ? "strak" : "devin";
}

function applySkin(next: Skin) {
  document.documentElement.setAttribute("data-style", next);
  try {
    localStorage.setItem("ocx-style", next);
  } catch {
    /* ignore */
  }
}

export default function SettingsSheet({
  open,
  returnFocusRef,
  instant,
  theme,
  onTheme,
  onClose,
}: {
  open: boolean;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  instant: boolean;
  theme: Theme;
  onTheme: (next: Theme) => void;
  onClose: () => void;
}) {
  const t = useT();
  const { locale, setLocale } = useI18n();
  const closeRef = useRef<HTMLButtonElement>(null);
  const [skin, setSkin] = useState<Skin>(readStoredSkin);
  const [contrast, setContrast] = useState<Contrast>(readStoredContrast);
  const [contrastPersistFailed, setContrastPersistFailed] = useState(false);

  useEffect(
    () =>
      subscribeContrast((next) => {
        setContrast(next);
        setContrastPersistFailed(false);
      }),
    [],
  );

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <SheetContent
        initialFocus={closeRef}
        finalFocus={returnFocusRef}
        showCloseButton={false}
        data-instant={instant || undefined}
        aria-describedby={undefined}
      >
        <SheetHeader className="flex-row items-center justify-between">
          <SheetTitle>{t("settings.title")}</SheetTitle>
          <SheetClose
            render={<Button variant="ghost" size="icon-lg" />}
            ref={closeRef}
            type="button"
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            <IconX aria-hidden />
          </SheetClose>
        </SheetHeader>
        <div className="settings-sheet-body">
          <div className="sheet-section">
            <div className="sheet-label">{t("lang.label")}</div>
            <Select
              value={locale}
              options={LOCALES.map((l) => ({ value: l.code, label: l.name }))}
              onChange={(v) => setLocale(v as Locale)}
              label={t("lang.label")}
              portal={false}
              style={{ width: "100%" }}
            />
          </div>

          <div className="sheet-section">
            <div className="sheet-label">{t("theme.label")}</div>
            <ToggleGroup
              value={[theme]}
              variant="outline"
              aria-label={t("theme.label")}
              onValueChange={(values) => {
                const next = values[0];
                if (next === "light" || next === "dark" || next === "system")
                  onTheme(next);
              }}
            >
              {THEME_OPTIONS.map(({ id, tkey, Icon }) => (
                <ToggleGroupItem key={id} value={id}>
                  <Icon aria-hidden /> {t(tkey)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          <div className="sheet-section">
            <div className="sheet-label">{t("settings.skin")}</div>
            <ToggleGroup
              value={[skin]}
              variant="outline"
              aria-label={t("settings.skin")}
              onValueChange={(values) => {
                const next = values[0];
                if (next === "devin" || next === "strak") {
                  setSkin(next);
                  applySkin(next);
                }
              }}
            >
              {SKIN_OPTIONS.map(({ id, tkey }) => (
                <ToggleGroupItem key={id} value={id}>
                  {t(tkey)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          <div className="sheet-section">
            <div className="sheet-label">{t("settings.contrast")}</div>
            <ToggleGroup
              value={[contrast]}
              variant="outline"
              aria-label={t("settings.contrast")}
              onValueChange={(values) => {
                const next = values[0];
                if (
                  next === "system" ||
                  next === "standard" ||
                  next === "high"
                ) {
                  if (applyContrast(next)) {
                    setContrast(next);
                    setContrastPersistFailed(false);
                  } else {
                    setContrastPersistFailed(true);
                  }
                }
              }}
            >
              {CONTRAST_OPTIONS.map(({ id, tkey }) => (
                <ToggleGroupItem key={id} value={id}>
                  {t(tkey)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            {contrastPersistFailed && (
              <p className="muted" role="status">
                {t("settings.contrastPersistFailed")}
              </p>
            )}
          </div>

          <div className="sheet-foot">
            <a
              className="sidebar-link"
              href="https://github.com/GroepOnline/opencodex"
              target="_blank"
              rel="noreferrer"
            >
              <IconGithub /> {t("common.github")}
            </a>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
