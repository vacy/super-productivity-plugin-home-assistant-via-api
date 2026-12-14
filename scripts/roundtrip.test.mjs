// End-to-end check of the plugin's host logic, without the app:
//   - message protocol (token → secret store, config merge)
//   - source 1: precise focus API (FOCUS_MODE_CHANGE + getFocusModeState)
//   - source 2: fallback reconstruction from '[FocusMode] ...' actions
//   - debounced pushes to HA with the right state/attributes
//
// Run: npm test  (node >= 20.15, no dependencies)

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_JS = readFileSync(join(ROOT, 'plugin.js'), 'utf8');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The iframe helper's exact message shape: flat fields + type. */
const compose = (type, payload) => ({ type, ...(payload ?? {}) });

const makeHost = ({
  hasFocusApi = true,
  focusState = { mode: 'Pomodoro', cycle: 1, timer: null },
} = {}) => {
  const state = {
    secrets: {},
    data: {},
    hooks: {},
    requests: [],
    messageHandler: null,
    onReadyCb: null,
    onUnloadCb: null,
    snack: null,
  };
  const PluginAPI = {
    onReady: (fn) => (state.onReadyCb = fn),
    onUnload: (fn) => (state.onUnloadCb = fn),
    onMessage: (h) => (state.messageHandler = h),
    registerHook: (name, fn) => (state.hooks[name] = fn),
    loadSyncedData: async (key) => state.data[key] ?? null,
    persistDataSynced: async (value, key) => (state.data[key ?? ''] = value),
    getSecret: async (key) => state.secrets[key] ?? null,
    setSecret: async (key, value) => (state.secrets[key] = value),
    deleteSecret: async (key) => delete state.secrets[key],
    getAllProjects: async () => [{ id: 'p1', title: 'Work' }],
    getCurrentContextTasks: async () => [],
    getFocusModeState: hasFocusApi
      ? async () => JSON.parse(JSON.stringify(focusState))
      : undefined,
    showSnack: (snack) => (state.snack = snack),
    request: async (url, opts) => {
      state.requests.push({ url, opts });
      return {};
    },
    Hooks: {
      FOCUS_MODE_CHANGE: 'focusModeChange',
      CURRENT_TASK_CHANGE: 'currentTaskChange',
      ACTION: 'action',
    },
  };
  globalThis.PluginAPI = PluginAPI;
  // plugin.js is not a module; run it exactly as the host would.
  new Function('PluginAPI', PLUGIN_JS)(PluginAPI);
  return {
    state,
    async start() {
      await state.onReadyCb({});
    },
    handle: (message) => state.messageHandler(message),
    unload() {
      state.onUnloadCb?.();
    },
  };
};

const lastPush = (host) => host.state.requests.at(-1);
const pushCount = (host) => host.state.requests.length;

const assert = (cond, msg) => {
  if (!cond) {
    throw new Error(`FAIL: ${msg}`);
  }
};

// ── scenario 1: message protocol (same on both sources) ────────────────

const testProtocol = async (host, hasFocusApi) => {
  await host.start();
  assert(host.state.messageHandler, 'onMessage registered');

  let r = await host.handle(compose('setToken', { token: '  ha-token-123  ' }));
  assert(r.ok && host.state.secrets.haToken === 'ha-token-123', 'token stored');

  r = await host.handle(compose('getStatus'));
  assert(r.hasToken, 'token reported');
  assert(r.cfg.entityId === 'sensor.super_productivity', 'default entity id');

  r = await host.handle(compose('setToken', { token: '   ' }));
  assert(!r.ok && /empty/i.test(r.error), 'empty token rejected');

  // testPush performs the real states POST and reports it
  r = await host.handle(compose('testPush'));
  assert(
    r.ok === true && r.entityId === 'sensor.super_productivity',
    `testPush reports the pushed entity: ${JSON.stringify(r)}`,
  );

  r = await host.handle(
    compose('saveConfig', { cfg: { haUrl: 'http://192.168.1.5:8123/' } }),
  );
  assert(r.ok, 'save url');
  r = await host.handle(compose('saveConfig', { cfg: { includeCurrentTask: true } }));
  assert(r.ok, 'save toggle');
  r = await host.handle(compose('getStatus'));
  assert(
    r.cfg.haUrl === 'http://192.168.1.5:8123' &&
      r.cfg.includeCurrentTask === true &&
      r.cfg.includeSessionDetails === false,
    `config merge kept independent values: ${JSON.stringify(r.cfg)}`,
  );

  const r2 = await host.handle(compose('getStatus'));
  assert(r2.hasFocusApi === hasFocusApi, 'status reports which focus source is active');
};

// ── scenario 2: precise API source ─────────────────────────────────────

const testApiSource = async () => {
  const host = makeHost();
  await host.start();
  assert(host.state.hooks.focusModeChange, 'FOCUS_MODE_CHANGE registered');

  const before = pushCount(host);
  host.state.hooks.currentTaskChange({
    current: { id: 't1', title: 'Deep work', projectId: 'p1' },
  });
  // includeCurrentTask is still off → no new push from the task hook
  assert(pushCount(host) === before, 'task hook does not push while toggles off');

  console.log('✓ precise API source');
};

// ── scenario 3: action-stream fallback ─────────────────────────────────

const dispatch = (host, type, props = {}) => {
  host.state.hooks.action({ action: { type, ...props } });
};

const F = {
  START_SESSION: '[FocusMode] Start Session',
  TICK: '[FocusMode] Timer Tick',
  PAUSE: '[FocusMode] Pause Session',
  RESUME: '[FocusMode] Resume Session',
  COMPLETE_SESSION: '[FocusMode] Complete Session',
  CANCEL_SESSION: '[FocusMode] Cancel Session',
  END_FLOWTIME: '[FocusMode] End Flowtime Session',
  START_BREAK: '[FocusMode] Start Break',
  SKIP_BREAK: '[FocusMode] Skip Break',
  COMPLETE_BREAK: '[FocusMode] Complete Break',
  NEXT_CYCLE: '[FocusMode] Next Cycle',
  SET_MODE: '[FocusMode] Set Mode',
  SET_OVERTIME: '[FocusMode] Set Overtime Enabled',
  ADJUST: '[FocusMode] Adjust Remaining Time',
  RESTORE: '[FocusMode] Restore Session',
  RESTORE_NATIVE: '[FocusMode] Restore Session From Native',
};

const expectState = async (host, expected, msg) => {
  await sleep(PUSH_SETTLE_MS);
  const push = lastPush(host);
  assert(push, `a push happened: ${msg}`);
  assert(push.url.includes('/api/states/sensor.super_productivity'), `entity: ${msg}`);
  assert(
    push.opts.body.state === expected,
    `${msg}: expected ${expected}, got ${push.opts.body.state}`,
  );
};

const PUSH_SETTLE_MS = 350;

const testActionFallback = async () => {
  const host = makeHost({ hasFocusApi: false });
  await host.start();
  assert(host.state.hooks.action, 'ACTION hook registered');
  assert(host.state.snack, 'fallback snack shown on app without focus API');

  // unrelated actions are ignored and never push
  const before = pushCount(host);
  dispatch(host, '[Task Shared] addTask', { task: {} });
  assert(pushCount(host) === before, 'non-focus action does nothing');

  await host.handle(compose('setToken', { token: 'tok' }));
  // Baseline: the fallback pushes 'idle' right after enable — that is what
  // creates the entity in HA before the first session action ever arrives.
  await expectState(host, 'idle', 'baseline after enable');

  // detail attributes are toggled on before the session starts so the
  // remaining/cycle/mode assertions below can check them
  await host.handle(
    compose('saveConfig', {
      cfg: { includeSessionDetails: true, haUrl: 'http://192.168.1.5:8123' },
    }),
  );
  dispatch(host, F.START_SESSION, { duration: 25 * 60 * 1000 });
  await expectState(host, 'focus', 'start session');
  const started = lastPush(host);
  const startedElapsed = started.opts.body.attributes.elapsed_seconds;
  assert(startedElapsed <= 1, `elapsed starts at 0 (was ${startedElapsed})`);
  assert(
    started.opts.body.attributes.remaining_seconds > 24 * 60,
    'remaining tracks duration',
  );

  // ticks keep elapsed fresh but must not push
  const countAfterStart = pushCount(host);
  dispatch(host, F.TICK);
  dispatch(host, F.TICK);
  await sleep(PUSH_SETTLE_MS);
  assert(pushCount(host) === countAfterStart, 'ticks do not push');

  dispatch(host, F.PAUSE);
  await expectState(host, 'paused', 'pause');

  dispatch(host, F.RESUME);
  await expectState(host, 'focus', 'resume');

  // focus → break in one burst: coalesced into a single final push
  const countBeforeBurst = pushCount(host);
  dispatch(host, F.COMPLETE_SESSION);
  dispatch(host, F.START_BREAK, { duration: 5 * 60 * 1000, isLongBreak: true });
  await expectState(host, 'break', 'break started');
  assert(pushCount(host) === countBeforeBurst + 1, 'burst coalesced into one push');
  assert(lastPush(host).opts.body.attributes.is_long_break === true, 'long break flag');

  dispatch(host, F.SKIP_BREAK);
  await expectState(host, 'idle', 'skip break');

  // break past its end reports break_up (wall clock crosses the duration)
  dispatch(host, F.START_BREAK, { duration: 30 });
  await sleep(PUSH_SETTLE_MS); // let the 300 ms debounce land on running break
  await sleep(60);
  dispatch(host, F.TICK); // refreshes elapsed past 30 ms
  await expectState(host, 'break_up', 'break timed out');

  // desktop restore adopts a running session with wall-clock catch-up
  const now = Date.now();
  dispatch(host, F.RESTORE, {
    timer: {
      purpose: 'work',
      isRunning: true,
      startedAt: now - 10 * 60 * 1000,
      elapsed: 10 * 60 * 1000,
      duration: 25 * 60 * 1000,
    },
    mode: 'Countdown',
    currentCycle: 3,
  });
  await expectState(host, 'focus', 'restored running session');
  const restored = lastPush(host);
  const attrs = restored.opts.body.attributes;
  assert(
    Math.abs(attrs.elapsed_seconds - 600) <= 5,
    `restored elapsed reflects startedAt (${attrs.elapsed_seconds})`,
  );

  // with session details enabled, mode arrives on the push (cycle asserted below)
  dispatch(host, F.NEXT_CYCLE);
  await expectState(host, 'focus', 'cycle increment');
  assert(lastPush(host).opts.body.attributes.cycle === 4, 'cycle attribute');
  assert(lastPush(host).opts.body.attributes.mode === 'Countdown', 'mode attribute');

  // plugin enabled mid-session: a tick with no tracked timer adopts the
  // running session as 'focus' (purpose guess) instead of waiting forever
  const host2 = makeHost({ hasFocusApi: false });
  await host2.start();
  await host2.handle(compose('setToken', { token: 'tok' }));
  await sleep(PUSH_SETTLE_MS); // land the idle baseline from host2's own enable
  dispatch(host2, F.TICK);
  await expectState(host2, 'focus', 'mid-session adoption');
  assert(
    lastPush(host2).opts.body.attributes.elapsed_seconds <= 2,
    'adopted session starts measuring from adoption time',
  );
  dispatch(host2, F.PAUSE);
  await expectState(host2, 'paused', 'pause after adoption');

  // task attributes once turned on
  await host.handle(compose('saveConfig', { cfg: { includeCurrentTask: true } }));
  host.state.hooks.currentTaskChange({
    current: { id: 't1', title: 'Deep work', projectId: 'p1' },
  });
  await sleep(PUSH_SETTLE_MS);
  const taskPush = lastPush(host);
  assert(
    taskPush.opts.body.attributes.task_title === 'Deep work' &&
      taskPush.opts.body.attributes.task_project === 'Work',
    'task attributes with project title',
  );

  console.log('✓ action-stream fallback');
};

// ── run ────────────────────────────────────────────────────────────────

const protocolHosts = [];
for (const hasFocusApi of [true, false]) {
  const host = makeHost({
    hasFocusApi,
    focusState: { mode: 'Pomodoro', cycle: 1, timer: null },
  });
  await testProtocol(host, hasFocusApi);
  protocolHosts.push(host);
}
await testApiSource();
// precise source pushes on payload change
const apiHost = makeHost();
await apiHost.start();
await apiHost.handle(compose('setToken', { token: 'tok' }));
apiHost.state.hooks.focusModeChange({
  mode: 'Pomodoro',
  cycle: 1,
  timer: { purpose: 'work', status: 'running', elapsedMs: 0 },
});
await expectState(apiHost, 'focus', 'hook payload push');
// hook fires for paused etc., never for same-shape ticks
const apiCount = pushCount(apiHost);
apiHost.state.hooks.focusModeChange({
  mode: 'Pomodoro',
  cycle: 1,
  timer: { purpose: 'work', status: 'running', elapsedMs: 60000 },
});
await sleep(PUSH_SETTLE_MS);
assert(pushCount(apiHost) === apiCount, 'precise source ignores elapsed-only changes');
console.log('✓ precise API source push');

await testActionFallback();

console.log('\nALL CHECKS PASSED');
