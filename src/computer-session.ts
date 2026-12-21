import { setTimeout as delay } from 'node:timers/promises';
import * as sdk from '@earendil-works/pi-coding-agent';
import { result } from './core/tools.ts';
import { startChild, taskSchema, type ChildContext, type Task } from './child-session.ts';
import { shrinkToolImages } from './images.ts';
import { lockDesktop, probeComputer } from './computer.ts';
import type { ProfileConfig } from './profiles.ts';
import { COMPUTER, COMPUTER_HINT } from './prompts.ts';

/** One background check per profile owner, shared by all its delegating sessions. */
export function computerAvailability(probe = probeComputer) {
  let nextCheck = 0, ready = false, checking = false;
  return () => {
    if (typeof sdk.createMcpExtension !== 'function') return false;
    if (!checking && Date.now() >= nextCheck) {
      checking = true;
      // A cold driver can take seconds. Never hold up a turn; use the result on the next one.
      void probe().then(status => { ready = status.ready; }, () => { ready = false; }).finally(() => {
        nextCheck = Date.now() + (ready ? 60_000 : 0);
        checking = false;
      });
    }
    return ready;
  };
}

/** Don't register a desktop tool at all in sessions without a ready local desktop. */
export function computerTool(pi: Pick<sdk.ExtensionAPI, 'registerTool' | 'getActiveTools' | 'setActiveTools'>,
  launch: (task: Task, cwd: string, signal?: AbortSignal) => Promise<string>) {
  let registered = false;
  return (ready: boolean) => {
    const active = ready && pi.getActiveTools().includes('spawn');
    if (active && !registered) {
      pi.registerTool({ name: 'computer', label: 'Computer use', parameters: taskSchema('computer'), defaultActive: false,
        description: 'Delegate one local task to a subagent with desktop, browser, file and shell tools. Returns its ID immediately; tell steers or resumes it, zoom(id) reads its chat, and its report arrives automatically.',
        execute: async (_id, args, signal, _update, ctx) => result(`Started: ${await launch(args, ctx.cwd, signal)}. Its report will arrive automatically.`),
      });
      registered = true;
    }
    if (!registered) return '';
    const tools = pi.getActiveTools();
    if (tools.includes('computer') !== active) pi.setActiveTools(active ? [...tools, 'computer'] : tools.filter(name => name !== 'computer'));
    return active && pi.getActiveTools().includes('computer') ? COMPUTER_HINT : '';
  };
}

const exposure = { apps: 'direct', computer: 'direct', browser: 'direct' } as const;
const CUA = Object.keys(exposure).map(name => `mcp__cua__${name}`);

export function requireComputer(enabled: boolean | undefined, builtins?: Iterable<string>) {
  if (!enabled) throw new Error('Local computer use is disabled.');
  if (typeof sdk.createMcpExtension !== 'function') throw new Error('Computer use needs a Pi version with built-in MCP support.');
  if (!new Set(builtins).has('mcp')) throw new Error('Computer use requires Pi’s MCP extension. Check --no-mcp and your builtin settings.');
}

/** Add Cua to Pi’s existing MCP extension. Only this session owns the desktop. */
export async function openComputerSession(o: ChildContext, profile: string, mode: ProfileConfig['computerPermissionMode'], probe = probeComputer) {
  const release = await lockDesktop(profile, o.id);
  try {
    const status = await probe(undefined, o.signal);
    o.signal?.throwIfAborted();
    if (!status.ready || !status.binary) throw new Error(status.issue ?? 'Cua Driver is not ready.');
    const command = status.binary;
    return await startChild(o, {
      autoResize: false,
      excludeTools: ['spawn', 'computer', 'tell', 'models', 'peers'],
      setup(pi) {
        // Shutdown handlers run in order: disconnect the driver before another task can claim the desktop.
        pi.on('session_shutdown', release);
        pi.registerMcpServer('cua', { command, args: ['mcp'], exposure: 'hidden', toolExposure: exposure,
          // macOS uses the shared app daemon; its policy is fixed at daemon startup.
          env: mode && process.platform !== 'darwin' ? { CUA_DRIVER_PERMISSION_MODE: mode } : undefined,
        });
        // Only Cua screenshots need native click coordinates; keep the normal limits on other tools.
        pi.on('tool_result', (event, ctx) => CUA.includes(event.toolName) ? undefined : shrinkToolImages(event, ctx));
        return () => COMPUTER;
      },
      ready: session => awaitDesktop(session, o.signal),
    });
  } catch (error) { await release(); throw error; }
}

/** bindExtensions starts the stdio handshake in the background. Don't let the first request race it. */
async function awaitDesktop(session: sdk.AgentSession, signal?: AbortSignal) {
  signal?.throwIfAborted();
  session.agent.toolExecution = 'sequential';
  const deadline = Date.now() + 10_000;
  while (!CUA.every(name => session.agent.state.tools.some(tool => tool.name === name))) {
    if (Date.now() >= deadline) throw new Error('Cua Driver did not register apps, computer and browser within 10 seconds. Check cua-driver doctor.');
    await delay(25, undefined, { signal });
  }
}
