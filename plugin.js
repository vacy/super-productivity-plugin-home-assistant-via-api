// Home Assistant plugin — host side. Runs once when the plugin is enabled.
// Publishes the focus-mode session as a HA entity, reacting to state changes,
// and answers the settings view (index.html) over the plugin message channel.
//
// Full API: packages/plugin-api/src/types.ts (source of truth).
//
// Two focus sources, feature-detected:
//   1. FOCUS_MODE_CHANGE hook + getFocusModeState() — precise, exact
//      transitions. Present in SP builds with the focus-mode plugin API.
//   2. ACTION hook fallback — reconstructs focus state from dispatched
//      '[FocusMode] ...' actions (they exist since ~v20.3 releases; verified
//      at v20.3.2). Ticks carry no payload, so elapsed time is wall-clock
//      derived: attribute values can drift by a couple of seconds, and mode
//      is only known once a session action arrives.
//
// Privacy: the HA token lives in the plugin's local-only secret store
// (setSecret) — it is never written to synced plugin data or the on-disk app
// config. Settings sync as plain plugin data (non-secret); the current-task
// attribute is off unless the user turns it on.

const CFG_SYNC_KEY = 'cfg';
const TOKEN_SECRET_KEY = 'haToken';
// Coalesces rapid state flips (pause/resume bursts) into one HA write.
const PUSH_DEBOUNCE_MS = 300;
const PUSH_TIMEOUT_MS = 10000;
const CONNECTION_TEST_TIMEOUT_MS = 5000;

const DEFAULT_CONFIG = {
  haUrl: 'http://homeassistant.local:8123',
  entityId: 'sensor.super_productivity',
  includeCurrentTask: false,
  includeSessionDetails: false,
};

/** The five automation-friendly values that become the HA entity's state. */
const toStateValue = (focus) => {
  const timer = focus?.timer;
  if (!timer) {
    return 'idle';
  }
  if (timer.purpose === 'work') {
    return timer.status === 'running' ? 'focus' : 'paused';
  }
  if (timer.status === 'done') {
    return 'break_up';
  }
  return timer.status === 'running' ? 'break' : 'paused';
};

const buildAttributes = (focus, currentTask, cfg, projectTitleById) => {
  const timer = focus?.timer;
  const attributes = { friendly_name: 'Super Productivity' };
  if (!timer) {
    return attributes;
  }
  attributes.timer_status = timer.status;
  attributes.elapsed_seconds = Math.round(timer.elapsedMs / 1000);
  if (cfg.includeSessionDetails) {
    attributes.mode = focus.mode;
    attributes.cycle = focus.cycle;
    attributes.purpose = timer.purpose;
    if (timer.isLongBreak === true) {
      attributes.is_long_break = true;
    }
    if (timer.isOvertime === true) {
      attributes.is_overtime = true;
    }
    if (typeof timer.remainingMs === 'number') {
      attributes.remaining_seconds = Math.round(timer.remainingMs / 1000);
    }
    if (typeof timer.durationMs === 'number') {
      attributes.duration_seconds = Math.round(timer.durationMs / 1000);
    }
  }
  if (cfg.includeCurrentTask && currentTask?.title) {
    attributes.task_title = currentTask.title;
    if (projectTitleById?.[currentTask.projectId]) {
      attributes.task_project = projectTitleById[currentTask.projectId];
    }
  }
  return attributes;
};

// ── plugin state ───────────────────────────────────────────────────────

let cfg = { ...DEFAULT_CONFIG };
let lastFocus = null; // latest focus payload between source emissions
let lastTask = null; // latest CURRENT_TASK_CHANGE current
let pushTimer = null;
let hasSnackedError = false;

const schedulePush = () => {
  if (pushTimer === null) {
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void doPush();
    }, PUSH_DEBOUNCE_MS);
  }
};

const doPush = async (opts = {}) => {
  if (!cfg.haUrl || !lastFocus) {
    return { ok: false, error: 'Nothing to push yet' };
  }
  const token = await PluginAPI.getSecret(TOKEN_SECRET_KEY);
  if (!token) {
    return { ok: false, error: 'No token stored yet' };
  }
  let projectTitleById;
  if (cfg.includeCurrentTask && lastTask?.projectId && lastTask?.title) {
    // one read per push; only when task attributes are wanted
    try {
      projectTitleById = Object.fromEntries(
        (await PluginAPI.getAllProjects()).map((project) => [project.id, project.title]),
      );
    } catch {
      projectTitleById = undefined;
    }
  }
  const base = cfg.haUrl.replace(/\/+$/, '');
  const entityId = cfg.entityId || DEFAULT_CONFIG.entityId;
  try {
    await PluginAPI.request(`${base}/api/states/${entityId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: {
        state: toStateValue(lastFocus),
        attributes: buildAttributes(lastFocus, lastTask, cfg, projectTitleById),
      },
      timeout: PUSH_TIMEOUT_MS,
    });
    hasSnackedError = false;
    return { ok: true, entityId };
  } catch (error) {
    // The bridge's rejection message names the exact cause (allowedHosts,
    // network, response status); surface it once per failure streak.
    console.warn('[home-assistant] push failed:', error.message);
    if (!opts.quiet && !hasSnackedError) {
      hasSnackedError = true;
      PluginAPI.showSnack({ msg: `Home Assistant: ${error.message}`, type: 'ERROR' });
    }
    return { ok: false, error: error.message };
  }
};

/** Discrete-view equality: timer ticks never produce an HA push. */
const isSameDiscrete = (a, b) =>
  a.mode === b.mode &&
  a.cycle === b.cycle &&
  a.timer?.purpose === b.timer?.purpose &&
  a.timer?.status === b.timer?.status &&
  !!a.timer?.isLongBreak === !!b.timer?.isLongBreak &&
  !!a.timer?.isOvertime === !!b.timer?.isOvertime;

const updateFocus = (payload) => {
  const changed = lastFocus === null || !isSameDiscrete(lastFocus, payload);
  lastFocus = payload;
  if (changed) {
    schedulePush();
  }
};

// ── source 1: the focus-mode plugin API (precise) ──────────────────────

const wireApiSource = async () => {
  try {
    updateFocus(await PluginAPI.getFocusModeState());
  } catch (error) {
    console.warn('[home-assistant] initial state read failed:', error.message);
  }
  PluginAPI.registerHook(PluginAPI.Hooks.FOCUS_MODE_CHANGE, (payload) => {
    updateFocus(payload);
  });
};

// ── source 2: reconstruct focus state from the app's action stream ─────
//
// Ticks carry no payload, so running elapsed time is wall-clock derived
// (accumulated + now - anchor). Values may drift by seconds from the app's
// display; the state VALUES (idle/focus/paused/break/break_up) are exact as
// long as these public action names stay stable.

const wireActionSource = () => {
  const T = {
    SET_MODE: '[FocusMode] Set Mode',
    TICK: '[FocusMode] Timer Tick',
    START_SESSION: '[FocusMode] Start Session',
    PAUSE: '[FocusMode] Pause Session',
    RESUME: '[FocusMode] Resume Session',
    COMPLETE_SESSION: '[FocusMode] Complete Session',
    CANCEL_SESSION: '[FocusMode] Cancel Session',
    END_FLOWTIME: '[FocusMode] End Flowtime Session',
    START_BREAK: '[FocusMode] Start Break',
    SKIP_BREAK: '[FocusMode] Skip Break',
    COMPLETE_BREAK: '[FocusMode] Complete Break',
    NEXT_CYCLE: '[FocusMode] Next Cycle',
    RESET_CYCLES: '[FocusMode] Reset Cycles',
    SET_OVERTIME: '[FocusMode] Set Overtime Enabled',
    ADJUST_REMAINING: '[FocusMode] Adjust Remaining Time',
    RESTORE: '[FocusMode] Restore Session',
    RESTORE_NATIVE: '[FocusMode] Restore Session From Native',
  };

  let mode = 'Pomodoro';
  let cycle = 1;
  let isOvertimeEnabled = false;
  // The tracked timer: `anchorMs` set while running (wall-clock measurement
  // start), removed while paused. `durationMs` only for fixed-duration
  // sessions (Pomodoro/Countdown) and breaks.
  let timer = null;

  const startTimer = (purpose, durationMs, extra) => {
    timer = { purpose, elapsedMs: 0, anchorMs: Date.now(), ...(extra ?? {}) };
    if (typeof durationMs === 'number' && durationMs > 0) {
      timer.durationMs = durationMs;
    }
  };

  /** Freeze the running wall-clock measurement into elapsedMs. */
  const freeze = () => {
    if (timer && timer.anchorMs !== undefined) {
      timer.elapsedMs += Date.now() - timer.anchorMs;
      delete timer.anchorMs;
    }
  };

  /** Build the published payload from the current tracker state. */
  const emit = () => {
    let t = null;
    if (timer) {
      t = { purpose: timer.purpose, status: 'paused', elapsedMs: timer.elapsedMs };
      if (timer.anchorMs !== undefined) {
        t.elapsedMs += Date.now() - timer.anchorMs;
        t.status = 'running';
      }
      if (typeof timer.durationMs === 'number') {
        t.durationMs = timer.durationMs;
        t.remainingMs = Math.max(0, timer.durationMs - t.elapsedMs);
        if (t.elapsedMs >= timer.durationMs) {
          if (timer.purpose === 'break') {
            t.status = 'done'; // break past its end, waiting for the user
          } else if (isOvertimeEnabled) {
            t.isOvertime = true;
          }
        }
      }
      if (timer.isLongBreak === true) {
        t.isLongBreak = true;
      }
    }
    updateFocus({ mode, cycle, timer: t });
  };

  PluginAPI.registerHook(PluginAPI.Hooks.ACTION, (payload) => {
    const { type } = payload.action ?? {};
    if (typeof type !== 'string' || type.indexOf('[FocusMode]') !== 0) {
      return; // cheap early exit: the app dispatches far more than focus actions
    }
    const action = payload.action;
    switch (type) {
      case T.TICK:
        // Ticks fire only while a session is running, and carry no payload
        // fields. If we have no tracker timer at a tick, the plugin was
        // enabled (or the app restored state) mid-session: adopt it as a
        // running work session — a purpose guess; the next real transition
        // corrects purpose/elapsed. Breaks tick too, so a break can show as
        // 'focus' until its end arrives via actions.
        if (!timer) {
          startTimer('work', undefined);
        }
        // No payload: just refresh the wall-clock elapsed in lastFocus. The
        // discrete comparison keeps this from ever scheduling a push.
        emit();
        break;
      case T.START_SESSION:
        startTimer('work', action.duration);
        emit();
        break;
      case T.START_BREAK:
        startTimer('break', action.duration, {
          ...(action.isLongBreak === true ? { isLongBreak: true } : {}),
        });
        emit();
        break;
      case T.PAUSE:
        freeze();
        emit();
        break;
      case T.RESUME:
        if (timer && timer.anchorMs === undefined) {
          timer.anchorMs = Date.now();
        }
        emit();
        break;
      case T.COMPLETE_SESSION:
      case T.END_FLOWTIME:
      case T.CANCEL_SESSION:
      case T.SKIP_BREAK:
      case T.COMPLETE_BREAK:
        timer = null;
        emit();
        break;
      case T.NEXT_CYCLE:
        cycle += 1;
        emit();
        break;
      case T.RESET_CYCLES:
        cycle = 1;
        emit();
        break;
      case T.SET_MODE:
        mode = action.mode;
        emit();
        break;
      case T.SET_OVERTIME:
        isOvertimeEnabled = action.enabled === true;
        emit();
        break;
      case T.ADJUST_REMAINING: {
        // +/- amount against the remaining time. With a running anchor,
        // shifting the anchor is the same arithmetic as shifting elapsed.
        const amount = Number(action.amountMs ?? 0);
        if (timer && timer.anchorMs !== undefined) {
          timer.anchorMs += amount;
        } else if (timer) {
          timer.elapsedMs = Math.max(0, timer.elapsedMs - amount);
        }
        emit();
        break;
      }
      case T.RESTORE: {
        const src = action.timer;
        mode = action.mode;
        cycle = action.currentCycle;
        if (!src || src.purpose === null) {
          timer = null;
        } else {
          timer = { purpose: src.purpose, elapsedMs: 0 };
          if (src.isRunning) {
            timer.anchorMs = src.startedAt ?? Date.now(); // absolute: wall math catches up
          } else {
            timer.elapsedMs = src.elapsed;
          }
          if (src.duration > 0) {
            timer.durationMs = src.duration;
          }
          if (src.isLongBreak === true) {
            timer.isLongBreak = true;
          }
        }
        emit();
        break;
      }
      case T.RESTORE_NATIVE: {
        // durationMs === 0 means Flowtime: remainingMs carries the elapsed
        // time instead (per the action's contract from #7855).
        const { durationMs, remainingMs, isBreak, isPaused } = action;
        timer = {
          purpose: isBreak ? 'break' : 'work',
          elapsedMs: durationMs > 0 ? Math.max(0, durationMs - remainingMs) : remainingMs,
          ...(durationMs > 0 ? { durationMs } : {}),
          ...(isPaused ? {} : { anchorMs: Date.now() }),
        };
        emit();
        break;
      }
      default:
        // Loaded/overlay/navigation actions: no observable state change here.
        break;
    }
  });

  // Baseline: without it, a plugin whose first focus action has not arrived
  // yet (enabled before any session) never pushes at all and HA shows no
  // entity. The fallback's first push is therefore always 'idle'.
  emit();
};

// ── setup ──────────────────────────────────────────────────────────────

PluginAPI.onReady(async () => {
  try {
    const raw = await PluginAPI.loadSyncedData(CFG_SYNC_KEY);
    cfg = raw ? { ...DEFAULT_CONFIG, ...JSON.parse(raw) } : { ...DEFAULT_CONFIG };
    await PluginAPI.persistDataSynced(JSON.stringify(cfg), CFG_SYNC_KEY);
  } catch {
    cfg = { ...DEFAULT_CONFIG };
  }

  const hasFocusApi = typeof PluginAPI.getFocusModeState === 'function';
  if (hasFocusApi) {
    await wireApiSource();
  } else {
    wireActionSource();
    PluginAPI.showSnack({
      msg: 'Home Assistant plugin: focus status is approximate on this app version (action-stream fallback)',
      type: 'INFO',
      ico: 'info',
    });
  }

  PluginAPI.registerHook(PluginAPI.Hooks.CURRENT_TASK_CHANGE, ({ current }) => {
    lastTask = current;
    if (cfg.includeCurrentTask) {
      schedulePush();
    }
  });
  schedulePush();

  // Host stops plain setTimeout/setInterval timers itself, but our debounce
  // handle lives in a closure — clear it explicitly to be sure.
  PluginAPI.onUnload(() => {
    if (pushTimer !== null) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
  });

  PluginAPI.onMessage(handleIframeMessage);
});

// ── settings view (index.html) protocol ────────────────────────────────

const handleIframeMessage = async (message) => {
  switch (message?.type) {
    case 'getStatus':
      return {
        state: toStateValue(lastFocus),
        hasToken: !!(await PluginAPI.getSecret(TOKEN_SECRET_KEY)),
        cfg: {
          haUrl: cfg.haUrl,
          entityId: cfg.entityId,
          includeCurrentTask: !!cfg.includeCurrentTask,
          includeSessionDetails: !!cfg.includeSessionDetails,
        },
        hasFocusApi: typeof PluginAPI.getFocusModeState === 'function',
      };

    case 'saveConfig': {
      // Presence-checked merge: the connection card and the toggles card save
      // independently and must not wipe each other's values.
      const changes = message.cfg ?? {};
      if (typeof changes.haUrl === 'string' && changes.haUrl.trim()) {
        cfg.haUrl = changes.haUrl.trim().replace(/\/+$/, '');
      }
      if (typeof changes.entityId === 'string' && changes.entityId.trim()) {
        cfg.entityId = changes.entityId.trim();
      }
      if (typeof changes.includeCurrentTask === 'boolean') {
        cfg.includeCurrentTask = changes.includeCurrentTask;
      }
      if (typeof changes.includeSessionDetails === 'boolean') {
        cfg.includeSessionDetails = changes.includeSessionDetails;
      }
      await PluginAPI.persistDataSynced(JSON.stringify(cfg), CFG_SYNC_KEY);
      schedulePush();
      return { ok: true };
    }

    // The token never touches synced storage or app data: it goes from the
    // iframe's memory through one message into the local-only secret store.
    case 'setToken': {
      const token = String(message.token ?? '').trim();
      if (!token) {
        return { ok: false, error: 'Token is empty' };
      }
      await PluginAPI.setSecret(TOKEN_SECRET_KEY, token);
      schedulePush();
      return { ok: true };
    }

    case 'clearToken': {
      await PluginAPI.deleteSecret(TOKEN_SECRET_KEY);
      return { ok: true };
    }

    case 'testConnection': {
      const token = await PluginAPI.getSecret(TOKEN_SECRET_KEY);
      if (!token) {
        return { ok: false, error: 'Save a token first' };
      }
      const base = cfg.haUrl.replace(/\/+$/, '');
      try {
        await PluginAPI.request(`${base}/api/`, {
          headers: { authorization: `Bearer ${token}` },
          timeout: CONNECTION_TEST_TIMEOUT_MS,
        });
        hasSnackedError = false;
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    }

    // Forces one real states POST NOW and reports HA's answer — the
    // deterministic "does the entity exist after this?" check.
    case 'testPush': {
      return await doPush();
    }

    default:
      return { ok: false, error: 'Unknown message' };
  }
};
