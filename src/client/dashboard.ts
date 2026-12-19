import { byId } from './dom.ts';

export interface Dashboard {
  isOpen(): boolean;
  close(): void;
}

const HASH = '#dashboard';

function rememberInUrl(open: boolean): void {
  try {
    history.replaceState(null, '', open ? HASH : `${location.pathname}${location.search}`);
  } catch {
    // Some browsers refuse to rewrite a file:// URL; the hash is only a convenience.
  }
}

/**
 * The rest of the Morning Ledger as a full-screen panel that slides over the city: the Dashboard button opens it,
 * its close button and Escape close it, and #dashboard in the URL opens it straight away.
 */
export function setupDashboard(onToggle?: (open: boolean) => void): Dashboard | undefined {
  const panel = byId('dashboard');
  const openButton = byId<HTMLButtonElement>('open-dashboard');
  const closeButton = byId<HTMLButtonElement>('close-dashboard');
  if (!panel || !openButton || !closeButton) {
    return undefined;
  }
  closeButton.hidden = false;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', 'Dashboard');
  panel.inert = true;

  const isOpen = () => panel.classList.contains('open');
  const set = (open: boolean) => {
    if (isOpen() === open) {
      return;
    }
    panel.classList.toggle('open', open);
    panel.inert = !open;
    openButton.setAttribute('aria-expanded', String(open));
    rememberInUrl(open);
    onToggle?.(open);
    if (open) {
      panel.scrollTop = 0;
      closeButton.focus({ preventScroll: true });
    } else {
      openButton.focus({ preventScroll: true });
    }
  };

  openButton.addEventListener('click', () => set(true));
  closeButton.addEventListener('click', () => set(false));
  globalThis.addEventListener('hashchange', () => set(location.hash === HASH));
  set(location.hash === HASH);
  return { isOpen, close: () => set(false) };
}
