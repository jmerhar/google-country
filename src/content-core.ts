/**
 * Content-script logic: the in-page country dropdown plus the sticky-override fallback.
 *
 * Split out from the `content.ts` entry so the whole module can be imported and exercised in tests
 * without triggering the browser bootstrap. Everything here is written to accept its DOM/`location`
 * dependencies as arguments (defaulting to the live globals) so jsdom tests can drive it directly.
 *
 * Applying a selection always navigates the page (a full reload with the new params), so the pill is
 * rebuilt fresh on each load and simply reflects the current URL/state — there is no long-lived UI
 * state to keep in sync beyond the in-place favourite/filter updates while the panel is open.
 */
import {
  applyToUrl,
  defaultState,
  desiredParams,
  detectLang,
  needsUpdate,
  type Override,
  type State,
} from "./shared";
import { COUNTRIES, countryByCode, flagEmoji } from "./countries";

export const ROOT_ID = "gco-root";

/* --------------------------------- state --------------------------------- */

async function getState(): Promise<State> {
  return (await chrome.storage.sync.get(defaultState())) as State;
}

async function patchState(patch: Partial<State>): Promise<void> {
  await chrome.storage.sync.set(patch);
}

/**
 * Per-device presentation preferences for the pill. Kept in `chrome.storage.local` rather than in the
 * synced {@link State}: whether the pill gets in the way depends on the screen it's shown on, so
 * collapsing it on a phone shouldn't collapse it on the desktop too.
 */
export interface UiPrefs {
  /** The pill is tucked into a slim tab at the screen edge instead of shown in full. */
  collapsed: boolean;
}

/** Defaults for {@link UiPrefs}, used before anything is stored and to fill partial reads. */
export function defaultUiPrefs(): UiPrefs {
  return { collapsed: false };
}

async function getUiPrefs(): Promise<UiPrefs> {
  return (await chrome.storage.local.get(defaultUiPrefs())) as UiPrefs;
}

async function patchUiPrefs(patch: Partial<UiPrefs>): Promise<void> {
  await chrome.storage.local.set(patch);
}

/* ------------------------------- behaviour ------------------------------- */

/**
 * Sticky fallback: if an override is active and the current URL doesn't already satisfy it, replace
 * the location with the corrected URL. A no-op when the network-layer DNR rule already fixed the URL
 * (so the two enforcement layers never fight). Returns whether a redirect was issued.
 */
export async function enforceSticky(loc: Location = location): Promise<boolean> {
  const state = await getState();
  if (!state.override) return false;
  const params = desiredParams(state.override, state.lang);
  if (!needsUpdate(loc.href, params)) return false;
  loc.replace(applyToUrl(loc.href, params));
  return true;
}

/** Detect and persist the interface language once, so `hl` can be pinned on every override. */
export async function ensureLang(
  loc: Location = location,
  doc: Document = document,
  nav: Navigator = navigator,
): Promise<string> {
  const state = await getState();
  if (state.lang) return state.lang;
  const lang = detectLang(loc.href, doc.documentElement.lang, nav.language);
  await patchState({ lang });
  return lang;
}

/** Persist a selection (or `null` for Auto) and navigate the current page to apply it immediately. */
export async function applyOverride(
  override: Override | null,
  loc: Location = location,
  doc: Document = document,
  nav: Navigator = navigator,
): Promise<void> {
  const lang = await ensureLang(loc, doc, nav);
  await patchState({ override });
  // Have the service worker rebuild/remove its DNR rule before navigating, so clearing to Auto isn't
  // immediately re-redirected by a still-active rule. Best-effort: the SW may be unavailable (Kiwi),
  // where there's no DNR rule to race anyway.
  try {
    await chrome.runtime?.sendMessage?.({ type: "syncRule" });
  } catch {
    /* no receiver / service worker unavailable — the content-script fallback covers stickiness */
  }
  loc.assign(applyToUrl(loc.href, desiredParams(override, lang)));
}

/** Toggle a country's favourite status and return the new ordered favourites list. */
export async function toggleFavourite(code: string): Promise<string[]> {
  const { favourites } = await getState();
  const cc = code.toUpperCase();
  const next = favourites.includes(cc)
    ? favourites.filter((c) => c !== cc)
    : [...favourites, cc];
  await patchState({ favourites: next });
  return next;
}

/* ----------------------------------- ads --------------------------------- */

/**
 * Selectors for Google's sponsored blocks — text ads and shopping/PLA units, desktop and mobile.
 *
 * Google's result markup is unstable, so this is a deliberately curated, best-effort list: it targets
 * only containers that are unambiguously ads and avoids `#rhs` and generic result wrappers, so it can
 * never hide organic results or the knowledge panel. It may need updating as Google renames things.
 */
export const AD_SELECTORS: readonly string[] = [
  "#tads", // top text-ads block
  "#tadsb", // bottom text-ads block (legacy id)
  "#bottomads", // bottom text-ads block
  "[data-text-ad]", // individual text-ad units
  ".commercial-unit-desktop-top", // top shopping (PLA) unit
  ".commercial-unit-desktop-rhs", // right-hand shopping unit
  ".commercial-unit-mobile-top", // mobile shopping units
  ".commercial-unit-mobile-bottom",
];

/** Marker class our stylesheet collapses; toggled on ad blocks so hiding never clobbers Google's styles. */
const AD_HIDDEN_CLASS = "gco-ad-hidden";

/** Whether ads should be hidden right now: only while an override is active and the option is on. */
export function shouldHideAds(state: State): boolean {
  return state.hideAds && state.override != null;
}

/**
 * Collapse (`hide`) or reveal Google's sponsored blocks by toggling {@link AD_HIDDEN_CLASS} on them,
 * returning the number of ad blocks matched when hiding. Reversible and idempotent, so it's safe to
 * re-run on every DOM mutation as Google lazily injects ads after the initial page load.
 */
export function applyAdHiding(hide: boolean, doc: Document = document): number {
  if (!hide) {
    doc.querySelectorAll(`.${AD_HIDDEN_CLASS}`).forEach((el) => el.classList.remove(AD_HIDDEN_CLASS));
    return 0;
  }
  const ads = doc.querySelectorAll(AD_SELECTORS.join(","));
  ads.forEach((el) => el.classList.add(AD_HIDDEN_CLASS));
  return ads.length;
}

/* --------------------------------- typing -------------------------------- */

/** Class that hides the whole widget while the user is typing into one of the page's text fields. */
const TYPING_CLASS = "gco-typing";

/** `<input>` types that take no typed text, so focusing them never brings up a keyboard. */
const NON_TEXT_INPUT_TYPES = new Set([
  "button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit",
]);

/** Whether `el` accepts typed text: a textarea, a text-like input, or an editable element. */
export function isTextEntry(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return !NON_TEXT_INPUT_TYPES.has(el.type);
  return el.closest('[contenteditable]:not([contenteditable="false"])') != null;
}

/** The focused element, following focus into open shadow roots rather than stopping at their host. */
function deepActiveElement(doc: Document): Element | null {
  let el = doc.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

/**
 * Hide the widget while a text field on the page has focus, and show it again otherwise. On mobile
 * the fixed pill sits where Google places controls next to its input (AI Mode's submit button, for
 * one), and those only matter while typing. Focus inside the widget itself (its country filter)
 * never hides it.
 */
export function syncTyping(doc: Document = document): void {
  const root = doc.getElementById(ROOT_ID);
  if (root) root.classList.toggle(TYPING_CLASS, isTyping(doc, root));
}

/** Whether a page text field outside the widget `root` has focus. */
function isTyping(doc: Document, root: HTMLElement): boolean {
  const el = deepActiveElement(doc);
  return isTextEntry(el) && !root.contains(el);
}

/**
 * Keep {@link syncTyping} current as focus moves. Installed once per page against the document, and
 * it looks the root up by id, so it keeps working across re-mounts. Returns a function that removes
 * the listeners.
 *
 * Hiding is immediate, but showing waits until any tap or click in progress has finished. Tapping a
 * control under the hidden pill moves focus out of the text field during `mousedown`; if the pill
 * came back then, Chrome's re-hit-test would send the `mouseup` to the pill and the click would never
 * reach the control. A touch tap dispatches `mousedown`, `mouseup` and `click` in one task, so a
 * zero-delay timer runs after it; a mouse button can be held across tasks, so the reveal also waits
 * for the pointer to be released.
 */
export function watchTyping(doc: Document = document): () => void {
  let pointerDown = false;
  let revealPending = false;
  // The pointer state is checked again when the timer fires: a press can begin after the reveal was
  // scheduled, and showing the widget then would put it under that press.
  const reveal = () =>
    setTimeout(() => {
      if (pointerDown) revealPending = true;
      else syncTyping(doc);
    }, 0);
  const onFocusChange = () => {
    const root = doc.getElementById(ROOT_ID);
    if (!root) return;
    if (isTyping(doc, root)) syncTyping(doc);
    else reveal();
  };
  const onPointerDown = () => {
    pointerDown = true;
  };
  const onPointerUp = () => {
    pointerDown = false;
    if (revealPending) {
      revealPending = false;
      reveal();
    }
  };
  const listeners: [string, () => void][] = [
    ["focusin", onFocusChange],
    ["focusout", onFocusChange],
    ["pointerdown", onPointerDown],
    ["pointerup", onPointerUp],
    ["pointercancel", onPointerUp],
  ];
  for (const [type, fn] of listeners) doc.addEventListener(type, fn, { capture: true });
  return () => {
    for (const [type, fn] of listeners) doc.removeEventListener(type, fn, { capture: true });
  };
}

/* --------------------------------- view ---------------------------------- */

type Attrs = Record<string, string>;

function h(tag: string, attrs: Attrs = {}, ...children: (Node | string)[]): HTMLElement {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  for (const child of children) node.append(child);
  return node;
}

function countryRow(country: { name: string; code: string }, isFav: boolean): HTMLElement {
  const row = h("div", { class: "gco-item", "data-code": country.code });
  const choose = h(
    "button",
    { class: "gco-choose", type: "button" },
    h("span", { class: "gco-flag" }, flagEmoji(country.code)),
    h("span", { class: "gco-name" }, country.name),
    h("span", { class: "gco-code" }, country.code),
  );
  const star = h(
    "button",
    {
      class: `gco-star${isFav ? " gco-fav" : ""}`,
      type: "button",
      "data-star": country.code,
      "aria-label": isFav ? `Unfavourite ${country.name}` : `Favourite ${country.name}`,
      title: isFav ? "Remove from favourites" : "Add to favourites",
    },
    isFav ? "★" : "☆",
  );
  row.append(choose, star);
  return row;
}

/** Render the (filtered) favourites-first list into `list`. */
export function renderList(list: HTMLElement, state: State, filter = ""): void {
  const q = filter.trim().toLowerCase();
  const match = (c: { name: string; code: string }) =>
    !q || c.name.toLowerCase().includes(q) || c.code.toLowerCase().includes(q);

  list.textContent = "";
  list.append(
    h("button", { class: "gco-item gco-auto", type: "button", "data-code": "" },
      h("span", { class: "gco-flag" }, "🌐"),
      h("span", { class: "gco-name" }, "Auto (my location)")),
  );

  const favs = state.favourites
    .map((code) => countryByCode(code))
    .filter((c): c is { name: string; code: string } => Boolean(c))
    .filter(match);
  if (favs.length) {
    list.append(h("div", { class: "gco-section" }, "Favourites"));
    for (const c of favs) list.append(countryRow(c, true));
  }

  const favSet = new Set(state.favourites);
  list.append(h("div", { class: "gco-section" }, "All countries"));
  for (const c of COUNTRIES) if (match(c)) list.append(countryRow(c, favSet.has(c.code)));
}

/** The current selection's label + flag for the pill. */
function pillFace(state: State): { flag: string; label: string } {
  if (!state.override) return { flag: "🌐", label: "Auto" };
  const country = countryByCode(state.override.code);
  return {
    flag: flagEmoji(state.override.code),
    label: country ? country.name : state.override.code.toUpperCase(),
  };
}

/**
 * Build the pill + panel and wire all interactions. The returned element is the self-contained root
 * that gets injected into the page.
 *
 * Beside the pill sits a collapse button that tucks the widget into a slim tab at the screen edge,
 * for when the pill covers part of the page; tapping the tab restores it. `prefs` is updated in
 * place and persisted, so a re-mount after a Google re-render keeps the current choice.
 */
export function buildWidget(state: State, prefs: UiPrefs = defaultUiPrefs()): HTMLElement {
  const root = h("div", { id: ROOT_ID, class: "gco-root" });

  const face = pillFace(state);
  const pill = h(
    "button",
    { class: "gco-pill", type: "button", "aria-haspopup": "true", "aria-expanded": "false" },
    h("span", { class: "gco-flag" }, face.flag),
    h("span", { class: "gco-label" }, face.label),
    h("span", { class: "gco-caret" }, "▾"),
  );

  const panel = h("div", { class: "gco-panel", role: "dialog", hidden: "" });
  const filter = h("input", {
    class: "gco-filter",
    type: "search",
    placeholder: "Search countries…",
    "aria-label": "Search countries",
  }) as HTMLInputElement;
  const list = h("div", { class: "gco-list", role: "listbox" });
  const strictWrap = h("label", { class: "gco-toggle gco-strict" });
  const strict = h("input", { type: "checkbox" }) as HTMLInputElement;
  strict.checked = Boolean(state.override?.strict);
  strictWrap.append(strict, document.createTextNode(" Strict — only pages from this country"));

  const adsWrap = h("label", { class: "gco-toggle gco-ads" });
  const hideAds = h("input", { type: "checkbox" }) as HTMLInputElement;
  hideAds.checked = state.hideAds;
  adsWrap.append(hideAds, document.createTextNode(" Hide sponsored results while overriding"));
  // Ads ignore the override, so this reflects immediately on the current page — no navigation needed.
  // Persist the choice and re-apply against the live DOM (a no-op when in Auto, per shouldHideAds).
  hideAds.addEventListener("change", () => {
    state.hideAds = hideAds.checked;
    void patchState({ hideAds: hideAds.checked });
    applyAdHiding(shouldHideAds(state));
  });

  panel.append(filter, list, h("div", { class: "gco-toggles" }, strictWrap, adsWrap));

  const collapseBtn = h(
    "button",
    {
      class: "gco-collapse",
      type: "button",
      "aria-label": "Hide the country button",
      title: "Hide (tap the tab at the edge to bring it back)",
    },
    "›",
  );
  const tab = h(
    "button",
    {
      class: "gco-tab",
      type: "button",
      "aria-label": `Show the country button (${face.label})`,
      title: `Country: ${face.label}`,
    },
    h("span", { class: "gco-caret" }, "‹"),
    h("span", { class: "gco-flag" }, face.flag),
  );
  root.append(pill, collapseBtn, tab, panel);
  root.classList.toggle("gco-collapsed", prefs.collapsed);

  renderList(list, state, "");

  // Dismiss on any click outside the widget. Added/removed inside open() so every close path (pill
  // toggle, Escape, outside-click) tears the listener down — no leak across opens or re-mounts.
  const onDocClick = (e: Event) => {
    if (!root.contains(e.target as Node)) open(false);
  };
  const open = (isOpen: boolean) => {
    panel.toggleAttribute("hidden", !isOpen);
    pill.setAttribute("aria-expanded", String(isOpen));
    if (isOpen) {
      filter.focus();
      document.addEventListener("click", onDocClick, { capture: true });
    } else {
      document.removeEventListener("click", onDocClick, { capture: true });
    }
  };

  pill.addEventListener("click", () => open(panel.hasAttribute("hidden")));

  const setCollapsed = (collapsed: boolean) => {
    if (collapsed) open(false);
    prefs.collapsed = collapsed;
    root.classList.toggle("gco-collapsed", collapsed);
    void patchUiPrefs({ collapsed });
  };
  collapseBtn.addEventListener("click", () => setCollapsed(true));
  tab.addEventListener("click", () => setCollapsed(false));
  panel.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Escape") open(false);
  });
  filter.addEventListener("input", () => renderList(list, state, filter.value));

  // One delegated handler for both choosing a country and toggling a favourite.
  list.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const starBtn = target.closest<HTMLElement>("[data-star]");
    if (starBtn) {
      void toggleFavourite(starBtn.dataset.star!).then((favourites) => {
        state.favourites = favourites;
        renderList(list, state, filter.value);
      });
      return;
    }
    const item = target.closest<HTMLElement>("[data-code]");
    if (!item) return;
    const code = item.getAttribute("data-code") ?? "";
    void applyOverride(code ? { code, strict: strict.checked } : null);
  });

  return root;
}

/* -------------------------------- mounting ------------------------------- */

/**
 * Whether to render the dark palette. Google's dark mode is a site setting independent of the OS
 * `prefers-color-scheme`, so we can't rely on a media query — we sample the page's actual background
 * luminance instead, falling back to the OS preference only when the background is transparent.
 */
export function detectDark(doc: Document = document): boolean {
  const bg = getComputedStyle(doc.body ?? doc.documentElement).backgroundColor;
  const channels = bg.match(/rgba?\(([^)]+)\)/)?.[1];
  if (!channels) return false;
  const [r = 255, g = 255, b = 255, a = 1] = channels.split(",").map((n) => parseFloat(n));
  if (a === 0) return globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.5;
}

/**
 * Inject the widget once as a fixed-position pill. Idempotent by `ROOT_ID`. A fixed overlay is used
 * rather than splicing into Google's results header: the header's markup is unstable and injecting
 * into it reflows/breaks the layout, whereas a fixed pill is reliable across desktop and mobile.
 */
export function mount(
  state: State,
  doc: Document = document,
  prefs: UiPrefs = defaultUiPrefs(),
): HTMLElement {
  const existing = doc.getElementById(ROOT_ID);
  if (existing) return existing;
  const root = buildWidget(state, prefs);
  root.classList.add("gco-fixed", detectDark(doc) ? "gco-dark" : "gco-light");
  (doc.body ?? doc.documentElement).appendChild(root);
  syncTyping(doc); // a page field may already have focus (autofocus) before the widget appears
  return root;
}

/**
 * Bootstrap for the live content script: enforce the sticky override immediately, then mount the
 * widget as soon as the DOM allows and re-mount if Google re-renders the results and drops it.
 * Returns the re-injection observer (undefined when a redirect is underway) so callers/tests can
 * disconnect it.
 *
 * The observer watches `document.documentElement`, which exists at `document_start` even before
 * `<body>`. That makes it do double duty: it fires when `<body>`/results first appear (initial
 * mount) and again whenever Google's dynamic re-render drops our root — so re-injection works
 * regardless of exactly when this async bootstrap resolves relative to page parsing.
 */
export async function runContentScript(): Promise<MutationObserver | undefined> {
  // Detect+persist the language before enforcing, so an override whose language was never resolved
  // (e.g. state synced from another device) still pins hl on the very first enforced navigation
  // rather than briefly letting Google infer the language from the country.
  await ensureLang();
  if (await enforceSticky()) return undefined; // a redirect is underway; the reloaded page will mount.

  const state = await getState();
  const prefs = await getUiPrefs();
  watchTyping();
  // Read ad-hiding from `state` live (never snapshot it): the panel toggle mutates state.hideAds in
  // place without a reload, and both the initial pass and the observer must honour the current value
  // so late-loaded ads track the toggle both ways — stop hiding once it's turned off, start once on.
  const tryMount = () => {
    if (document.body) {
      mount(state, document, prefs);
      applyAdHiding(shouldHideAds(state)); // reconcile ads already present in the initial markup
    }
  };

  tryMount(); // in case the body already exists by the time storage resolved
  const observer = new MutationObserver(() => {
    // Re-mount if Google dropped our root; otherwise re-hide, since ads are injected after load.
    if (!document.getElementById(ROOT_ID)) tryMount();
    else if (shouldHideAds(state)) applyAdHiding(true);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  return observer;
}
