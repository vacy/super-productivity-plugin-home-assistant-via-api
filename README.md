# Home Assistant plugin (Super Productivity → Home Assistant)

Publishes Super Productivity's **focus-mode status** as a Home Assistant
entity, so HA automations can react — e.g. turn devices into Do Not Disturb
when a focus session starts.

- Entity: `sensor.super_productivity` (state values below)
- Direction: Super Productivity **pushes** to HA's REST API on each state
  change; HA never needs to reach the machine SP runs on (SP's own REST API is
  loopback-only).
- Optional, off by default: tracked task title/project and session details
  (mode, cycle, remaining time). Nothing else about your tasks ever leaves
  this device.

## HA-side state values

| State      | Meaning                                             |
| ---------- | --------------------------------------------------- |
| `idle`     | no session running                                  |
| `focus`    | focus session running (Pomodoro/Countdown/Flowtime) |
| `paused`   | session or break is paused                          |
| `break`    | break timer running                                 |
| `break_up` | break ran past its end (waiting for the user)       |

Attributes (always): `friendly_name`, `timer_status`, `elapsed_seconds`.
With "session details" on: `mode`, `cycle`, `purpose`, `remaining_seconds`,
`duration_seconds`, `is_long_break`, `is_overtime`.
With "task" on: `task_title`, `task_project`.

## Setup

1. **Allow your HA host** — plugins can only call hosts declared in
   `manifest.json` (`allowedHosts`, exact match):

   ```bash
   node scripts/configure.mjs http://homeassistant.local:8123
   ```

2. **Token in HA**: Profile → Security → Long-Lived Access Tokens → create
   one, copy it.

3. **Pack and install**:

   ```bash
   npm run pack            # writes plugin.zip + prints SHA-256
   ```

   Install `plugin.zip` in Super Productivity via Settings → Plugins →
   "Install from file". Re-packing with the same id replaces the installed
   plugin.

4. In SP, open the plugin's menu entry ("Home Assistant"), enter the HA URL
   and the token, press **Save URL & token**, then **Test connection**.

The token is stored in SP's local-only secret store — it is never synced, not
exported, and purged on uninstall. Settings (URL, toggles) sync as plain
plugin data. Test on the test instance first:
https://test-app.super-productivity.com

## DND automation example

```yaml
automation:
  - alias: 'Focus → DND on'
    triggers:
      - trigger: state
        entity_id: sensor.super_productivity
        to: 'focus'
    actions:
      - action: notify.mobile_app_pixel # your device
        data:
          message: 'command_dnd_on'
  - alias: 'Focus ended → DND off'
    triggers:
      - trigger: state
        entity_id: sensor.super_productivity
        to: 'idle'
        from: 'focus'
    actions:
      - action: notify.mobile_app_pixel
        data:
          message: 'command_dnd_off'
```

## Requires

- Super Productivity for the **focus sources**, in order of preference:
  1. **Precise**: any SP build with the focus-mode plugin API
     (`FOCUS_MODE_CHANGE` / `getFocusModeState()` — in-repo addition; not in
     stock releases yet). Exact state, no drift.
  2. **Fallback (stock installs, zero SP changes)**: reconstructs focus state
     from the app's public `[FocusMode] ...` action stream. Verified against
     upstream release **v20.3.2**; `minSupVersion` 20.3.2. Ticks carry no
     payload, so elapsed/remaining attribute values are wall-clock derived and
     can drift a couple of seconds, and the mode is only known after the first
     session action. The five state VALUES (`idle / focus / paused / break /
break_up`) are exact — which is all automations need.
- HA REST API reachable from the machine SP runs on.

The plugin feature-detects at enable time: on a build without the focus API it
registers the `ACTION` hook fallback instead (declared in the manifest's
`hooks` for install-time transparency) and shows a one-off info snack.

## How the fallback works

`PluginAPI.Hooks.ACTION` streams every dispatched app action to the plugin.
The plugin keeps only `[FocusMode] ...` ones and runs a small state machine:

| Action                                   | Entity state after                               |
| ---------------------------------------- | ------------------------------------------------ |
| Start Session                            | `focus`                                          |
| Pause Session                            | `paused`                                         |
| Resume Session                           | `focus`                                          |
| Complete Session / End Flowtime / Cancel | `idle` until the next Start Break, if any        |
| Start Break                              | `break` (or `break_up` once its duration passes) |
| Skip Break / Complete Break              | `idle`                                           |
| Restore Session (boot)                   | adopts the surviving session                     |
| Next Cycle / Reset Cycles                | cycle attribute only                             |

`Timer Tick` (once a second while running) carries no fields; the plugin only
uses it to refresh the elapsed/remaining attributes, and its discrete-state
comparison guarantees ticks never trigger HA pushes.

## Alternative: HA polls SP directly

When HA can reach SP's machine (same host or host-networked container), the
plugin is not even needed — SP ships a local REST API (Settings → Misc, token
in Settings → Misc → Access Token) with `GET /focus` and `GET /status`:

```yaml
sensor:
  - platform: rest
    name: super_productivity_focus
    resource: http://127.0.0.1:3876/focus
    headers:
      Authorization: Bearer <token from SP settings>
    value_template: >-
      {{ 'idle' if value_json.timer is none else
         ('break' if value_json.timer.purpose == 'break' else 'focus') }}
    scan_interval: 5
```

This only works where `127.0.0.1:3876` is reachable — SP binds the REST API to
loopback on purpose. The plugin is the general path.
