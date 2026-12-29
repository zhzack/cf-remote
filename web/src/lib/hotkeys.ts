export interface ReleaseHotkey {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  code: string;
  label: string;
}

const STORAGE_KEY = 'cf_remote_release_hotkey_v1';

export const DEFAULT_RELEASE_HOTKEY: ReleaseHotkey = {
  ctrl: true,
  alt: true,
  shift: false,
  meta: false,
  code: 'KeyQ',
  label: 'Ctrl + Alt + Q',
};

export const PRESET_RELEASE_HOTKEYS: ReleaseHotkey[] = [
  DEFAULT_RELEASE_HOTKEY,
  { ctrl: true, alt: true, shift: true, meta: false, code: 'KeyX', label: 'Ctrl + Shift + Alt + X' },
  { ctrl: true, alt: true, shift: false, meta: false, code: 'Pause', label: 'Ctrl + Alt + Pause' },
  { ctrl: false, alt: true, shift: true, meta: false, code: 'F12', label: 'Alt + Shift + F12' },
  { ctrl: false, alt: false, shift: false, meta: false, code: 'ScrollLock', label: 'ScrollLock' },
];

export function formatCodeName(code: string): string {
  if (!code) return '';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code === 'Backquote') return '`';
  if (code === 'BracketLeft') return '[';
  if (code === 'BracketRight') return ']';
  return code;
}

export function buildHotkeyLabel(hk: Omit<ReleaseHotkey, 'label'>): string {
  const parts: string[] = [];
  if (hk.ctrl) parts.push('Ctrl');
  if (hk.shift) parts.push('Shift');
  if (hk.alt) parts.push('Alt');
  if (hk.meta) parts.push('Win/Cmd');
  parts.push(formatCodeName(hk.code));
  return parts.join(' + ');
}

export function loadReleaseHotkey(): ReleaseHotkey {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (p && typeof p.code === 'string' && p.code) {
        const hk = {
          ctrl: Boolean(p.ctrl),
          alt: Boolean(p.alt),
          shift: Boolean(p.shift),
          meta: Boolean(p.meta),
          code: p.code,
        };
        return { ...hk, label: p.label || buildHotkeyLabel(hk) };
      }
    }
  } catch {}
  return DEFAULT_RELEASE_HOTKEY;
}

export function saveReleaseHotkey(hk: ReleaseHotkey) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(hk));
  } catch {}
}

export function matchesReleaseHotkey(e: KeyboardEvent, hk: ReleaseHotkey): boolean {
  if (e.ctrlKey !== hk.ctrl) return false;
  if (e.altKey !== hk.alt) return false;
  if (e.shiftKey !== hk.shift) return false;
  if (e.metaKey !== hk.meta) return false;
  return e.code === hk.code;
}

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight',
]);

/**
 * Converts a user's recorded keydown into a ReleaseHotkey.
 * Ignores bare modifier keys and bare Escape (which would conflict with remote Esc).
 */
export function recordHotkeyFromEvent(e: KeyboardEvent): ReleaseHotkey | null {
  if (!e.code || MODIFIER_CODES.has(e.code)) return null;
  // Require at least one modifier unless it's a dedicated rare key (ScrollLock / Pause / F11-F12)
  const rareStandalone = e.code === 'ScrollLock' || e.code === 'Pause' || e.code === 'F12';
  if (!rareStandalone && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
    return null;
  }
  const base = {
    ctrl: e.ctrlKey,
    alt: e.altKey,
    shift: e.shiftKey,
    meta: e.metaKey,
    code: e.code,
  };
  return { ...base, label: buildHotkeyLabel(base) };
}

export async function lockBrowserKeyboard(): Promise<boolean> {
  try {
    const kb = (navigator as any)?.keyboard;
    if (kb && typeof kb.lock === 'function') {
      await kb.lock([
        'Escape',
        'Tab',
        'AltLeft',
        'AltRight',
        'MetaLeft',
        'MetaRight',
        'F11',
      ]);
      return true;
    }
  } catch {}
  return false;
}

export function unlockBrowserKeyboard() {
  try {
    const kb = (navigator as any)?.keyboard;
    if (kb && typeof kb.unlock === 'function') {
      kb.unlock();
    }
  } catch {}
}
