import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import { decodeKittyPrintable, isKeyRelease, parseKey, visibleWidth } from '@earendil-works/pi-tui';

type HintUI = Pick<ExtensionUIContext, 'getEditorText' | 'onTerminalInput' | 'setWidget'>;
const command = '/optchat profile';
const widget = 'optchat-profile-hint';

// Pi recreates the extension on a session switch and can reload the module in another directory.
// Remember only dismissed session IDs for this Pi process, without writing to the transcript.
const dismissed = Symbol.for('pi-optchat.profile-hint.dismissed');
function dismissedSessions() {
  return (globalThis as { [dismissed]?: Set<string> })[dismissed] ??= new Set<string>();
}

function editsInput(data: string): boolean {
  if (isKeyRelease(data)) return false;
  if (data.startsWith('\x1b[200~') || /^[^\x00-\x1f\x7f]+$/u.test(data)) return true;
  // Pi 1.6's editor accepts xterm modifyOtherKeys too, but only exports the Kitty decoder.
  if (decodeKittyPrintable(data.replace(/^\x1b\[27;(\d+);(\d+)~$/, '\x1b[$2;$1u'))) return true;
  const parsed = parseKey(data);
  if (parsed === 'enter') return false; // Down, Enter opens the inspector without editing.
  const key = parsed?.replace(/^shift\+/, '');
  return !!key && ([...key].length === 1 || ['space', 'enter', 'ctrl+v', 'ctrl+y'].includes(key));
}

/** Observe the main editor after the startup picker closes, without consuming or rewriting input. */
export class ProfileHint {
  private active?: { ui: HintUI; unsubscribe: () => void; separate: boolean };

  // Pi truncates the footer to one line. Keep the counts and any import warning intact.
  format(label: string, details: string, width = process.stdout.columns ?? Infinity) {
    if (!this.active) return label + details;
    const inline = `${label} · to switch: ${command}${details}`;
    const separate = visibleWidth(inline) > width;
    if (separate !== this.active.separate) {
      this.active.ui.setWidget(widget, separate ? [`Switch profiles with ${command}`] : undefined, { placement: 'belowEditor' });
      this.active.separate = separate;
    }
    return separate ? label + details : inline;
  }

  start(ui: HintUI, session: string, redraw: () => void) {
    if (this.active || ui.getEditorText() || dismissedSessions().has(session)) return;
    const unlisten = ui.onTerminalInput(data => {
      if (!editsInput(data)) return;
      dismissedSessions().add(session);
      this.dispose();
      redraw();
    });
    process.stdout.on('resize', redraw);
    this.active = { ui, separate: false, unsubscribe: () => { unlisten(); process.stdout.off('resize', redraw); } };
  }

  dispose() {
    if (!this.active) return;
    this.active.unsubscribe();
    if (this.active.separate) this.active.ui.setWidget(widget, undefined);
    this.active = undefined;
  }
}
