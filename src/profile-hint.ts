import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

// Pi recreates the extension on a session switch and can reload the module in another directory.
// Remember only dismissed session IDs for this Pi process, without writing to the transcript.
const dismissed = Symbol.for('pi-optchat.profile-hint.dismissed');

export function profileHint({ ui, sessionManager }: ExtensionContext) {
  let unlisten: (() => void) | undefined;
  const dispose = () => { unlisten?.(); unlisten = undefined; };

  const sessions = (globalThis as { [dismissed]?: Set<string> })[dismissed] ??= new Set<string>();
  const session = sessionManager.getSessionId();
  if (ui.getEditorText()) sessions.add(session); // A draft already in the editor suppresses the hint on resume too.
  // Check the main editor at redraw, after Pi has routed input to the editor or a dialog.
  // Also check before the next key in case a paste and its submit arrive before a redraw.
  const visible = () => {
    if (unlisten && ui.getEditorText()) { sessions.add(session); dispose(); }
    return !!unlisten;
  };
  if (!sessions.has(session)) unlisten = ui.onTerminalInput(() => { visible(); });
  return { visible, dispose };
}
