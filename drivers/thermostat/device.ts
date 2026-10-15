import { Device } from 'homey';
import _ from 'lodash';
import TydomController from '../../tydom/controller';
import { localized } from '../../tydom/i18n';
import DeviceLink from '../../tydom/device-link';
import { TydomDataElement } from '../../tydom/typings';
import {
  ThermostatControl,
  thermostatControl,
  thermostatModes,
} from '../../tydom/mappings';

// Max derogation duration (minutes). 65535 ≈ 45 days — effectively "no auto-off"
// for a manually-toggled boost.
const BOOST_DURATION_MINUTES = 65535;
const BOOST_SETPOINT_HEATING = 30;
const BOOST_SETPOINT_COOLING = 10;

// "Use as on/off switch": the thermostat only drives a valve. On = always ask
// for cooling (lowest setpoint) or heating (highest setpoint); off = STOP.
//
// Two kinds of thermostat, told apart by the gateway's metadata:
// - stand-alone Tybox: on/off is `hvacMode` (NORMAL/STOP), heat/cool is `authorization`;
// - zone thermostat of a multizone system (e.g. Delta 8000): `authorization` is read-only
//   (the system or a heat-pump input decides heat/cool, /home/hvac), there is no `hvacMode`,
//   and on/off is `thermicLevel`: STOP turns the zone off (it then reports ANTI_FROST and
//   clears its setpoint); writing a setpoint turns it back on. Writes to `hvacMode` or
//   `authorization` are silently ignored there (seen on a Tydom Home, 2026-10-14).
//   So onoff = this zone. thermostat_mode = the system's mode via `comfortMode` (write-only,
//   STOP/HEATING/COOLING), on any zone: the written zone takes it at once, the other zones
//   of the system within ~1–2 min — the same as a Master thermostat's long press on MODE
//   (OFF on every zone's display). It doesn't clear a zone stop (`thermicLevel`), so heat or
//   cool also turns this zone back on. Thermostats outside the system aren't touched.
//   A heat-pump change-over input (Delta 8000 SW6) can fix heat/cool: a mode against it
//   stops the whole system within ~2 s (every zone ANTI_FROST, 7 °C), and only the mode
//   that matches it brings the zones back, each with its own setpoint. So a mode is
//   confirmed on the written zone, whose `authorization` follows at once (the other zones
//   report theirs ~1–2 min late), and a refused one is undone and reported.
//   A zone the Tydom app (or the thermostat) stopped through `localMode` comes back only
//   with `localMode` NORMAL; a zone of a stopped system only through the system's mode.
//   (`PUT /home/hvac/data` is the gateway-wide general stop: it also stops stand-alone
//   thermostats, which then can't be turned back on — not used.)
//   Which thermostats form the system comes from /configs/file: the Tydom app sets
//   zones up with widget_behavior.tutorial_id "6b_Delta8000"; a stand-alone Tybox 5000 is
//   "5_Tybox_serie5000". Which zone is the Master (thermostat setting CF05) isn't visible.
//   Without `comfortMode`, a thermostat with these registers can only stop and resume.
const ZONE_RESUME_FALLBACK_SETPOINT = 20;
const RECONCILE_DELAY_MS = 10_000;
// A written zone reports a command within ~2 s (seen on a Tydom Home with Delta 8000). The
// gateway echoes a written mode at once (~0.7 s); the thermostat's own answer — STOP when it
// refuses — follows ~1.5 s after the write, so a mode is only checked after the settle time.
const CONFIRM_SETTLE_MS = 3_000;
const CONFIRM_TIMEOUT_MS = 8_000;
const CONFIRM_POLL_MS = 1_000;
const OTHER_ZONES_REREAD_MS = [10_000, 90_000];
// After a confirmed mode, reports of another mode are taken as late for this long (a zone's
// authorization can lag ~1 min).
const MODE_HOLD_MS = 90_000;
type SwitchMode = 'no' | 'cool' | 'heat';
const THERMOSTAT_ONLY_CAPABILITIES = [
  'target_temperature',
  'thermostat_mode',
  'onoff.boost',
];

class Thermostat extends Device {
  link!: DeviceLink;
  private lastAuthorization = 'AUTO';
  private lastHvacMode = 'NORMAL';
  private hasHvacMode = false;
  private lastThermicLevel: string | null = null;
  private lastActiveThermicLevel: string | null = null;
  private describedSystem = false;
  // Modes offered in Homey (empty: Homey's own list).
  private offeredModes: string[] = [];
  // Last comfortMode write: the gateway first echoes the written mode (~0.7 s), before the
  // thermostat answers — not a mode to show or to remember.
  private modeWrittenAt = 0;
  // The system's mode as last confirmed here, held against late reports until heldUntil.
  private heldMode: string | null = null;
  private heldUntil = 0;
  // When the user last switched this zone off (a late "running" report doesn't undo it).
  private zoneOffAt = 0;
  // One system-mode change at a time per gateway: zones share the system.
  private static systemLocks = new Map<string, Promise<unknown>>();
  private sensorFaults: {
    defect: boolean;
    shortCut: boolean;
    openCirc: boolean;
  } = {
    defect: false,
    shortCut: false,
    openCirc: false,
  };
  private lastMeasured: number | null = null;
  private lastSetpoint: number | null = null;
  private registeredListeners = new Set<string>();

  private get api(): TydomController {
    return this.link.connected;
  }

  private switchMode: SwitchMode = 'no';

  private static toSwitchMode(value: unknown): SwitchMode {
    return value === 'cool' || value === 'heat' ? value : 'no';
  }

  async onInit() {
    this.switchMode = Thermostat.toSwitchMode(this.getSetting('switch_mode'));
    await this.applySwitchMode();
    if (!this.hasCapability('alarm_battery'))
      await this.addCapability('alarm_battery');

    if (!this.hasCapability('alarm_generic.production'))
      await this.addCapability('alarm_generic.production');

    if (!this.hasCapability('alarm_generic.sensor'))
      await this.addCapability('alarm_generic.sensor');

    this.registerListeners();

    // Receive out-of-band level changes, e.g. performed with physical controls.
    this.link = new DeviceLink(
      this,
      async (update: TydomDataElement) => {
        super.log(`update: ${JSON.stringify(update)}`);
        await this.onTydomStateChange(update);
      },
      () => this.seedInitialState(),
    );
    this.link.attach();

    this.log('Thermostat has been initialized');
  }

  // Switch mode hides setpoint/mode/boost; otherwise they're (re-)added.
  private async applySwitchMode() {
    // Capability changes one at a time: Homey applies them in order.
    /* eslint-disable no-await-in-loop */
    for (const capability of THERMOSTAT_ONLY_CAPABILITIES) {
      if (this.switchMode === 'no' && !this.hasCapability(capability))
        await this.addCapability(capability);
      if (this.switchMode !== 'no' && this.hasCapability(capability))
        await this.removeCapability(capability);
    }
    /* eslint-enable no-await-in-loop */
  }

  // Listeners only for present capabilities, once each; re-run after the
  // switch-mode setting changes.
  private registerListeners() {
    const listen = (capability: string, fn: (value: any) => Promise<void>) => {
      if (
        !this.hasCapability(capability) ||
        this.registeredListeners.has(capability)
      )
        return;
      this.registerCapabilityListener(capability, fn);
      this.registeredListeners.add(capability);
    };
    listen('target_temperature', (value: number) =>
      this.setTargetTemperature(value),
    );
    listen('onoff', (value: boolean) =>
      this.switchMode === 'no'
        ? this.setThermostatState(value)
        : this.setSwitch(value),
    );
    listen('thermostat_mode', (value: string) => this.setThermostatMode(value));
    listen('onoff.boost', (value: boolean) => this.setThermostatBoost(value));
  }

  private async setSwitch(on: boolean) {
    const { endpointId, deviceId } = this.getData();
    if (this.usesThermicLevel()) {
      // Heat/cool is the system's: only the setpoint and the zone's on/off are ours.
      await this.setZoneOn(on, this.switchMode === 'cool' ? 10 : 30);
      return;
    }
    if (on) {
      const cooling = this.switchMode === 'cool';
      await this.api.updateThermostatMode(
        deviceId,
        endpointId,
        cooling ? 'COOLING' : 'HEATING',
      );
      await this.api.updateThermostatTemperature(
        deviceId,
        endpointId,
        cooling ? 10 : 30,
      );
    } else {
      await this.api.updateThermostatMode(deviceId, endpointId, 'STOP');
    }
    await this.setCapabilityValue('onoff', on);
  }

  /**
   * Only the modes the thermostat has, from the gateway's metadata (a zone: heat/cool, its
   * on/off is onoff). On a zone of a system, on/off and mode act on different things (the
   * zone, the whole system): say so in their titles.
   */
  private async labelControls() {
    if (this.switchMode !== 'no') return;
    const { deviceId, endpointId } = this.getData();
    this.offeredModes = thermostatModes(
      this.api.getEndpointMeta(deviceId, endpointId),
    );
    const system = this.isSystemZone();
    if (this.hasCapability('thermostat_mode') && this.offeredModes.length) {
      await this.setCapabilityOptions('thermostat_mode', {
        values: this.offeredModes.map((id) => ({
          id,
          title: localized(`thermostat.mode_${id}`),
        })),
        ...(system && this.usesComfortMode()
          ? { title: localized('thermostat.system_mode_title') }
          : {}),
      });
    }
    if (system && this.hasCapability('onoff')) {
      await this.setCapabilityOptions('onoff', {
        title: localized('thermostat.zone_onoff_title'),
      });
    }
  }

  /** How this thermostat is driven, from the gateway's metadata (mappings.ts). */
  private control(): ThermostatControl {
    const { deviceId, endpointId } = this.getData();
    return thermostatControl(this.api.getEndpointMeta(deviceId, endpointId));
  }

  private usesComfortMode(): boolean {
    return this.control().comfortMode;
  }

  private usesThermicLevel(): boolean {
    return this.control().zone;
  }

  /** Zone of the Delta 8000 multizone system: its mode is the whole system's (see the note at the top). */
  private isSystemZone(): boolean {
    const { deviceId, endpointId } = this.getData();
    const zones = this.api.getSystemZones();
    return (
      this.usesThermicLevel() &&
      zones.some(
        (z) =>
          z.id_device === Number(deviceId) &&
          z.id_endpoint === Number(endpointId),
      )
    );
  }

  /** This endpoint's registers, fresh from the gateway (and applied to the device). */
  private async readState(): Promise<Record<string, unknown>> {
    const { deviceId, endpointId } = this.getData();
    const data = await this.api.getDeviceState(deviceId, endpointId);
    // eslint-disable-next-line no-await-in-loop -- apply in the gateway's order
    for (const element of data) await this.onTydomStateChange(element);
    return Object.fromEntries(data.map((e) => [e.name, e.value]));
  }

  private pause(ms: number) {
    return new Promise((resolve) => {
      this.homey.setTimeout(resolve, ms);
    });
  }

  /** Re-reads the gateway until `done` holds or CONFIRM_TIMEOUT_MS passes; the last state. */
  private async waitFor(done: (state: Record<string, unknown>) => boolean) {
    let state = await this.readState();
    for (
      let waited = 0;
      !done(state) && waited < CONFIRM_TIMEOUT_MS;
      waited += CONFIRM_POLL_MS
    ) {
      // eslint-disable-next-line no-await-in-loop -- polling
      await this.pause(CONFIRM_POLL_MS);
      // eslint-disable-next-line no-await-in-loop -- polling
      state = await this.readState();
    }
    return state;
  }

  /**
   * The other zones follow a system mode within ~2 s to ~1 min (slower when it isn't
   * written on the Master), and the gateway may report that to us up to a minute later:
   * read them again after a while.
   */
  private refreshOtherThermostats() {
    for (const delay of OTHER_ZONES_REREAD_MS) {
      this.homey.setTimeout(() => {
        for (const device of this.driver?.getDevices() ?? []) {
          if (device !== this && device instanceof Thermostat)
            device.seedInitialState().catch((err) => this.error(err));
        }
      }, delay);
    }
  }

  private static stopped(thermicLevel: unknown) {
    return thermicLevel === 'STOP' || thermicLevel === 'ANTI_FROST';
  }

  /** A mode confirmed here: later reports of another one are taken as late for a while. */
  private holdMode(mode: string) {
    this.heldMode = mode;
    this.heldUntil = Date.now() + MODE_HOLD_MS;
  }

  /** Runs `fn` after any system-mode change on this gateway that is still going on. */
  private withSystemLock<T>(fn: () => Promise<T>): Promise<T> {
    const key = String(this.getData().mac ?? '');
    const before = Thermostat.systemLocks.get(key) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(fn);
    Thermostat.systemLocks.set(
      key,
      run.catch(() => undefined),
    );
    return run;
  }

  /** The system's modes to try, the last one it had first. */
  private systemModeOrder(): string[] {
    return this.getStoreValue('systemMode') === 'HEATING'
      ? ['HEATING', 'COOLING']
      : ['COOLING', 'HEATING'];
  }

  /** The zones of this thermostat's system on the same gateway (this one first). */
  private systemZones(): Thermostat[] {
    const { mac } = this.getData();
    const safely = (fn: () => boolean) => {
      try {
        return fn();
      } catch {
        return false; // e.g. its gateway is down
      }
    };
    return [this, ...(this.driver?.getDevices() ?? [])].filter(
      (d, i, all): d is Thermostat =>
        d instanceof Thermostat &&
        all.indexOf(d) === i &&
        d.getData().mac === mac &&
        safely(() => d.usesComfortMode() && (d === this || d.isSystemZone())),
    );
  }

  /**
   * Writes the setpoint (or, without a writable setpoint, the level) a stopped zone comes
   * back with: the last one it had, since the gateway clears it on stop.
   */
  private async resumeZone(setpoint?: number) {
    const { deviceId, endpointId } = this.getData();
    const control = this.control();
    if (control.resumeBySetpoint) {
      const target =
        setpoint ??
        (this.getStoreValue('resumeSetpoint') as number | null) ??
        this.lastSetpoint ??
        ZONE_RESUME_FALLBACK_SETPOINT;
      this.log(`Zone on: setpoint ${target}`);
      await this.api.updateThermostatTemperature(deviceId, endpointId, target);
      return;
    }
    // No writable setpoint (e.g. a programmer): back to the level it had, else comfort.
    const levels = control.resumeLevels;
    const level =
      (this.lastActiveThermicLevel &&
        levels.includes(this.lastActiveThermicLevel) &&
        this.lastActiveThermicLevel) ||
      (levels.includes('COMFORT') ? 'COMFORT' : levels[0]);
    if (!level) {
      this.log('Zone on: no setpoint or level to resume with');
      return;
    }
    this.log(`Zone on: thermicLevel ${level}`);
    await this.api.putData(deviceId, endpointId, 'thermicLevel', level);
  }

  /** Writes the zone's resume value and waits for it to run; whether it runs. */
  private async resumeAndConfirm(setpoint?: number): Promise<boolean> {
    await this.resumeZone(setpoint);
    const state = await this.waitFor(
      (s) => !Thermostat.stopped(s.thermicLevel),
    );
    return !Thermostat.stopped(state.thermicLevel);
  }

  /**
   * Writes the system's mode on this zone (and, unless `resumeZone` is false, turns this
   * zone back on if it was stopped on its own). Judged by the zone itself, not by
   * `authorization` (a zone may report that late, even the written one): a refused mode
   * (e.g. against the heat pump's change-over input) stops the system, an accepted one runs
   * it — this zone too, resumed if it was stopped on its own. Whether it was accepted.
   */
  private async writeSystemMode(
    mode: string,
    setpoint?: number,
    resumeZone = true,
  ): Promise<boolean> {
    const { deviceId, endpointId } = this.getData();
    // A zone already stopped on its own can't show a system stop: then its authorization.
    const wasRunning = !Thermostat.stopped(
      (await this.readState()).thermicLevel,
    );
    this.log(`Mode ${mode} (comfortMode, the whole system)`);
    this.modeWrittenAt = Date.now();
    await this.api.putData(deviceId, endpointId, 'comfortMode', mode);
    await this.pause(CONFIRM_SETTLE_MS);
    this.refreshOtherThermostats();
    if (mode === 'STOP') {
      const stopped = (s: Record<string, unknown>) =>
        s.authorization === 'STOP' ||
        (wasRunning && Thermostat.stopped(s.thermicLevel));
      const state = await this.waitFor(stopped);
      if (stopped(state)) this.holdMode('STOP');
      return stopped(state);
    }
    const state = resumeZone
      ? await this.readState()
      : await this.waitFor((s) => !Thermostat.stopped(s.thermicLevel));
    // A zone switched off on its own can't show it: then its (possibly late) authorization.
    const accepted =
      !Thermostat.stopped(state.thermicLevel) ||
      (resumeZone
        ? await this.resumeAndConfirm(setpoint)
        : state.authorization === mode);
    if (accepted) {
      this.holdMode(mode);
      await this.setStoreValue('systemMode', mode);
      const shown = tydomAuthorizationToHomeyMode(mode);
      if (shown && this.offeredModes.includes(shown))
        await this.setCapabilityValue('thermostat_mode', shown);
    } else {
      this.log(`Mode ${mode} refused: the zone stays stopped`);
    }
    return accepted;
  }

  /**
   * The whole system off or back on (flow cards): what a long press on MODE on the Master
   * does (OFF on every display, pumps stop). Back on in the mode the system accepts, the
   * last one first, written through a zone the user didn't switch off (judged by that zone
   * running); zones switched off on their own stay off. Nothing is written when it runs.
   */
  public async setSystemOn(on: boolean) {
    if (!this.usesComfortMode())
      // eslint-disable-next-line no-underscore-dangle -- Homey's i18n
      throw new Error(this.homey.__('thermostat.no_system'));
    await this.withSystemLock(async () => {
      const zones = this.systemZones();
      if (!on) {
        // Written through a running zone, so the stop shows on it.
        const zone =
          zones.find((d) => !Thermostat.stopped(d.lastThermicLevel)) ?? this;
        if (!(await zone.writeSystemMode('STOP')))
          // eslint-disable-next-line no-underscore-dangle -- Homey's i18n
          throw new Error(this.homey.__('thermostat.mode_refused_off'));
        return;
      }
      const zone = zones.find((d) => !d.getStoreValue('zoneOff')) ?? this;
      // Already running (e.g. the heat pump switched heat/cool while on): its change-over
      // input sets the mode; writing one could be refused mid-switch.
      const now = await zone.readState();
      if (now.authorization !== 'STOP' && !Thermostat.stopped(now.thermicLevel))
        return;
      const resumeZone = zone.getStoreValue('zoneOff') !== true;
      for (const mode of this.systemModeOrder()) {
        // eslint-disable-next-line no-await-in-loop -- one after the other
        if (await zone.writeSystemMode(mode, undefined, resumeZone)) return;
      }
      // eslint-disable-next-line no-underscore-dangle -- Homey's i18n
      throw new Error(this.homey.__('thermostat.system_refused'));
    });
  }

  /**
   * Turns a zone off (`thermicLevel` STOP) or back on: `localMode` back to NORMAL, then its
   * setpoint; if it still doesn't run, the system is stopped: the system's mode, the one it
   * last had first. Homey's state follows the gateway's report, re-read after
   * RECONCILE_DELAY_MS so a command the thermostat ignored doesn't stick.
   */
  private async setZoneOn(on: boolean, setpoint?: number) {
    const { deviceId, endpointId } = this.getData();
    const control = this.control();
    this.homey.setTimeout(() => this.seedInitialState(), RECONCILE_DELAY_MS);
    // Switched off by the user: stays off when the whole system comes back on.
    await this.setStoreValue('zoneOff', !on);
    if (!on) {
      this.zoneOffAt = Date.now();
      this.log('Zone off: thermicLevel STOP');
      await this.api.putData(deviceId, endpointId, 'thermicLevel', 'STOP');
      return;
    }
    let state = await this.readState();
    if (
      control.localMode &&
      state.localMode != null &&
      state.localMode !== 'NORMAL'
    ) {
      this.log(`Zone on: localMode ${state.localMode} → NORMAL`);
      await this.api.putData(deviceId, endpointId, 'localMode', 'NORMAL');
      state = await this.waitFor(
        (s) => s.localMode === 'NORMAL' && !Thermostat.stopped(s.thermicLevel),
      );
    }
    if (!Thermostat.stopped(state.thermicLevel)) {
      // Already on: only a given setpoint (switch mode) left to write.
      if (setpoint !== undefined) await this.resumeZone(setpoint);
      return;
    }
    if (
      state.authorization !== 'STOP' &&
      (await this.resumeAndConfirm(setpoint))
    )
      return;
    if (!control.comfortMode) return;
    await this.withSystemLock(async () => {
      // Another zone may have brought the system back meanwhile.
      const now = await this.readState();
      if (!Thermostat.stopped(now.thermicLevel)) return;
      if (
        now.authorization !== 'STOP' &&
        (await this.resumeAndConfirm(setpoint))
      )
        return;
      for (const mode of this.systemModeOrder()) {
        // eslint-disable-next-line no-await-in-loop -- one after the other
        if (await this.writeSystemMode(mode, setpoint)) return;
      }
      // eslint-disable-next-line no-underscore-dangle -- Homey's i18n
      throw new Error(this.homey.__('thermostat.system_refused'));
    });
  }

  /**
   * A mode Homey shows that this thermostat doesn't offer (e.g. "off" on a zone, from a
   * system stop or an older version): the system's last mode instead.
   */
  private async showSystemMode() {
    const mode = tydomAuthorizationToHomeyMode(
      (this.getStoreValue('systemMode') as string | null) ?? '',
    );
    const shown = this.getCapabilityValue('thermostat_mode');
    if (
      mode &&
      this.offeredModes.includes(mode) &&
      !this.offeredModes.includes(shown) &&
      this.hasCapability('thermostat_mode')
    )
      await this.setCapabilityValue('thermostat_mode', mode);
  }

  private zoneIsOn(): boolean {
    // A zone reports a system stop in thermicLevel too, at once, while the authorization
    // of a zone other than the written one follows ~1–2 min late.
    if (this.usesThermicLevel())
      return !Thermostat.stopped(this.lastThermicLevel);
    return (
      this.lastAuthorization !== 'STOP' &&
      this.lastThermicLevel !== 'STOP' &&
      this.lastThermicLevel !== 'ANTI_FROST'
    );
  }

  /** Lowest regular setpoint from the gateway's metadata (10 °C on Tybox / Delta 8000). */
  private minSetpoint(): number {
    try {
      const { deviceId, endpointId } = this.getData();
      return (
        this.api
          .getEndpointMeta(deviceId, endpointId)
          .find((m) => m.name === 'setpoint')?.min ?? 10
      );
    } catch {
      return 10;
    }
  }

  /** onoff from the gateway's state: hvacMode where it exists, else thermicLevel and authorization. */
  private async refreshOnOff() {
    if (!this.hasCapability('onoff')) return;
    // Off is a mode STOP too (the mode list has no off when there is an on/off).
    const on =
      this.switchMode === 'no' && this.hasHvacMode
        ? this.lastHvacMode !== 'STOP' && this.lastAuthorization !== 'STOP'
        : this.zoneIsOn();
    await this.setCapabilityValue('onoff', on);
  }

  private async evaluateDeltaTriggers() {
    if (this.lastMeasured === null || this.lastSetpoint === null) return;
    const measured = this.lastMeasured;
    const setpoint = this.lastSetpoint;
    const difference = measured - setpoint;
    const absoluteTokens = {
      measured,
      setpoint,
      difference: roundToOneDecimal(Math.abs(difference)),
    };

    // Absolute direction triggers (not mode-aware).
    try {
      if (difference > 0) {
        await (
          this.homey.flow.getDeviceTriggerCard('temp_above_setpoint') as any
        ).trigger(this, absoluteTokens, { difference });
      } else if (difference < 0) {
        await (
          this.homey.flow.getDeviceTriggerCard('temp_below_setpoint') as any
        ).trigger(this, absoluteTokens, { difference: -difference });
      }
    } catch (err) {
      this.error('Failed to fire absolute delta trigger:', err);
    }

    // Mode-aware triggers. Only fire for HEATING / COOLING (well-defined
    // "wrong direction"). In AUTO or STOP the semantic is ambiguous, so skip.
    const auth = this.lastAuthorization;
    if (auth !== 'HEATING' && auth !== 'COOLING') return;

    // shortfall is positive when HVAC is under-performing:
    //   HEATING: room colder than setpoint (setpoint - measured)
    //   COOLING: room warmer than setpoint (measured - setpoint)
    const shortfall =
      auth === 'HEATING' ? setpoint - measured : measured - setpoint;
    const modeTokens = {
      measured,
      setpoint,
      shortfall: roundToOneDecimal(shortfall),
      mode: auth,
    };

    try {
      await (
        this.homey.flow.getDeviceTriggerCard('setpoint_unmet') as any
      ).trigger(this, modeTokens, { shortfall });

      // "reached" fires when shortfall ≤ tolerance (i.e. target hit or passed).
      // Runlistener compares tolerance arg to -state.shortfall sign.
      await (
        this.homey.flow.getDeviceTriggerCard('setpoint_reached') as any
      ).trigger(this, { measured, setpoint, mode: auth }, { shortfall });
    } catch (err) {
      this.error('Failed to fire mode-aware trigger:', err);
    }
  }

  private async refreshSensorAlarm() {
    const any =
      this.sensorFaults.defect ||
      this.sensorFaults.shortCut ||
      this.sensorFaults.openCirc;
    await this.setCapabilityValue('alarm_generic.sensor', any);
  }

  private async seedInitialState() {
    const { deviceId, endpointId } = this.getData();
    try {
      if (!this.describedSystem) {
        this.describedSystem = true;
        const product =
          this.api.getEndpointConfig(deviceId, endpointId)?.widget_behavior
            ?.tutorial_id ?? 'unknown';
        const zones = this.api.getSystemZones().map((z) => z.name);
        this.log(
          `Product ${product}; ${
            this.usesThermicLevel()
              ? 'zone registers (thermicLevel)'
              : 'hvacMode/authorization'
          }; ${
            this.isSystemZone()
              ? `system zones: ${zones.join(', ')}`
              : 'not in a multizone system'
          }`,
        );
        await this.labelControls();
        await this.showSystemMode();
      }
      const data = await this.api.getDeviceState(deviceId, endpointId);
      // eslint-disable-next-line no-await-in-loop -- apply in the gateway's order
      for (const element of data) await this.onTydomStateChange(element);
    } catch (err) {
      this.error('Failed to seed initial state:', err);
    }
  }

  // Clean up OOB level changes.
  async onUninit() {
    this.link.detach();
  }

  private async setTargetTemperature(value: number) {
    const { endpointId, deviceId } = this.getData();
    await this.api
      .updateThermostatTemperature(deviceId, endpointId, value)
      .then(async () => {
        await this.updateTargetTemperatureUiValue(value);
      });
  }

  private async setThermostatState(value: boolean) {
    const { endpointId, deviceId } = this.getData();
    if (this.usesThermicLevel()) {
      await this.setZoneOn(value);
      return;
    }
    await this.api.updateThermostatState(deviceId, endpointId, value);
    // Its mode stopped too (e.g. on the thermostat): back to the one it last had.
    if (value && this.lastAuthorization === 'STOP') {
      const mode =
        (this.getStoreValue('systemMode') as string | null) ??
        homeyModeToTydomAuthorization(this.offeredModes[0] ?? 'heat') ??
        'HEATING';
      this.log(`On: authorization STOP → ${mode}`);
      await this.api.updateThermostatMode(
        deviceId,
        endpointId,
        mode as 'HEATING' | 'COOLING' | 'AUTO',
      );
    }
    await this.setCapabilityValue('onoff', value);
  }

  private async setThermostatMode(value: string) {
    const { endpointId, deviceId } = this.getData();
    const tydomValue = homeyModeToTydomAuthorization(value);
    if (!tydomValue) return;
    if (this.usesThermicLevel()) {
      const settable =
        tydomValue === 'STOP' ||
        tydomValue === 'HEATING' ||
        tydomValue === 'COOLING';
      if (settable && this.usesComfortMode()) {
        await this.withSystemLock(async () => {
          const was = await this.readState();
          if (await this.writeSystemMode(tydomValue)) return;
          // Refused heat/cool: the system stopped. If it ran, bring it back in the mode it
          // accepts (the other one: authorization may lag or echo the refused one). A refused
          // stop changes nothing: no other mode is written.
          const ran =
            tydomValue !== 'STOP' &&
            (was.authorization !== 'STOP' ||
              !Thermostat.stopped(was.thermicLevel));
          const others = this.offeredModes
            .map((id) => homeyModeToTydomAuthorization(id))
            .filter((m) => m && m !== tydomValue && m !== 'STOP');
          for (const other of ran ? others : []) {
            // eslint-disable-next-line no-await-in-loop -- one after the other
            if (await this.writeSystemMode(other as string)) break;
          }
          // eslint-disable-next-line no-underscore-dangle -- Homey's i18n
          throw new Error(this.homey.__(`thermostat.mode_refused_${value}`));
        });
      } else if (tydomValue === 'STOP') {
        await this.setZoneOn(false);
      } else if (settable) {
        // No writable mode: heat/cool comes from elsewhere (e.g. a receiver's input).
        this.log(`Mode ${tydomValue} can't be set here; only turning on`);
        await this.setZoneOn(true);
      } else {
        // AUTO isn't a mode of these thermostats: put back what the gateway reports.
        this.log('Mode auto not supported on a zone thermostat');
        this.homey.setTimeout(
          () => this.seedInitialState(),
          RECONCILE_DELAY_MS,
        );
      }
      return;
    }
    await this.api
      .updateThermostatMode(deviceId, endpointId, tydomValue)
      .then(async () => {
        await this.setCapabilityValue('thermostat_mode', value);
      });
  }

  private async setThermostatBoost(value: boolean) {
    await this.applyBoost(value);
  }

  /**
   * Public boost control — used by both the onoff.boost capability and the
   * flow action cards. When `minutes` is omitted the derogation runs for the
   * max (~45 days), which is effectively "no auto-off".
   */
  public async applyBoost(on: boolean, minutes?: number) {
    const { endpointId, deviceId } = this.getData();

    if (on) {
      // Re-fetch live state before deciding. We can't trust cached
      // lastHvacMode/lastAuthorization — push updates can be missed, and for
      // boost specifically we want to be certain we're not arming a derogation
      // on a stopped thermostat (which the Tybox firmware will auto-wake).
      let hvacMode = this.lastHvacMode;
      let authorization = this.lastAuthorization;
      try {
        const data = await this.api.getDeviceState(deviceId, endpointId);
        for (const element of data) {
          if (element.name === 'hvacMode' && element.value !== null) {
            hvacMode = <string>element.value;
            this.lastHvacMode = hvacMode;
          }
          if (element.name === 'authorization' && element.value !== null) {
            authorization = <string>element.value;
            this.lastAuthorization = authorization;
          }
          if (element.name === 'thermicLevel') {
            this.lastThermicLevel =
              element.value === null ? null : <string>element.value;
          }
        }
      } catch (err) {
        this.error('applyBoost: failed to refresh state, using cached:', err);
      }

      const zoneStopped = Thermostat.stopped(this.lastThermicLevel);
      if (hvacMode !== 'NORMAL' || authorization === 'STOP' || zoneStopped) {
        this.log(
          `Refusing boost: thermostat is not active (hvacMode=${hvacMode} authorization=${authorization} thermicLevel=${this.lastThermicLevel}). Turn the thermostat on first.`,
        );
        await this.setCapabilityValue('onoff.boost', false);
        return;
      }

      const target =
        authorization === 'COOLING'
          ? BOOST_SETPOINT_COOLING
          : BOOST_SETPOINT_HEATING;
      const duration = minutes ?? BOOST_DURATION_MINUTES;
      this.log(
        `Starting boost: setpoint=${target} for ${duration} min (auth=${authorization})`,
      );
      await this.api.startThermostatDerogation(
        deviceId,
        endpointId,
        target,
        duration,
      );
      await this.setCapabilityValue('onoff.boost', true);
      return;
    }

    // Turning boost OFF is always safe — cancel any stale derogation.
    this.log('Cancelling boost derogation');
    await this.api.cancelThermostatDerogation(deviceId, endpointId);
    await this.setCapabilityValue('onoff.boost', false);
  }

  private async updateTargetTemperatureUiValue(newValue: number) {
    // TODO: Determine if on
    await this.setCapabilityValue(
      'target_temperature',
      roundToOneDecimal(newValue),
    ).catch((err) => this.error(err));
  }

  // Receive out-of-band level changes, e.g. performed with physical controls.
  private async onTydomStateChange(newRemoteState: TydomDataElement) {
    if (newRemoteState.validity === 'expired') return Promise.resolve();

    switch (newRemoteState.name) {
      // Actual temperature reading
      case 'temperature':
        // The gateway reports null while refreshing (e.g. after /refresh/all);
        // keep the last reading instead of blanking it until the next one.
        if (typeof newRemoteState.value !== 'number') break;
        await this.setCapabilityValue(
          'measure_temperature',
          <number>newRemoteState.value,
        );
        this.lastMeasured = <number>newRemoteState.value;
        await this.evaluateDeltaTriggers();
        break;
      // Desired temperature
      case 'setpoint':
        if (newRemoteState.value !== null) {
          const sp = roundToOneDecimal(<number>newRemoteState.value);
          if (this.hasCapability('target_temperature'))
            await this.setCapabilityValue('target_temperature', sp);

          this.lastSetpoint = sp;
          // Remembered to turn a zone back on: the gateway clears the setpoint on stop. Not
          // while stopped, not below the setpoint range (a system stop reports 7 °C), and not
          // a boost's or the valve switch's extreme setpoint.
          const boosting =
            this.hasCapability('onoff.boost') &&
            this.getCapabilityValue('onoff.boost') === true;
          if (
            this.switchMode === 'no' &&
            !boosting &&
            this.zoneIsOn() &&
            sp >= this.minSetpoint() &&
            sp !== this.getStoreValue('resumeSetpoint')
          )
            await this.setStoreValue('resumeSetpoint', sp);
          await this.evaluateDeltaTriggers();
        }
        break;
      case 'hvacMode':
        if (newRemoteState.value !== null) {
          const stringValue = <string>newRemoteState.value;
          this.lastHvacMode = stringValue;
          this.hasHvacMode = true;
          await this.refreshOnOff();
        }
        break;
      // Zone on/off of a multizone system: STOP (or ANTI_FROST, as it reports itself) = off.
      case 'thermicLevel':
        this.lastThermicLevel =
          newRemoteState.value === null ? null : <string>newRemoteState.value;
        if (this.lastThermicLevel && !Thermostat.stopped(this.lastThermicLevel))
          this.lastActiveThermicLevel = this.lastThermicLevel;
        // Running again (turned on elsewhere, e.g. on the thermostat): no longer "off by the
        // user" — unless it's a late report right after switching it off here.
        if (
          !Thermostat.stopped(this.lastThermicLevel) &&
          this.getStoreValue('zoneOff') === true &&
          Date.now() - this.zoneOffAt > RECONCILE_DELAY_MS
        )
          await this.setStoreValue('zoneOff', false);
        await this.refreshOnOff();
        await this.showSystemMode();
        break;
      case 'authorization':
        if (newRemoteState.value !== null) {
          this.lastAuthorization = <string>newRemoteState.value;
          const mode = tydomAuthorizationToHomeyMode(
            <string>newRemoteState.value,
          );
          // The gateway's echo of a write, or a late report against a confirmed mode.
          const echo =
            Date.now() - this.modeWrittenAt < CONFIRM_SETTLE_MS ||
            (Date.now() < this.heldUntil &&
              this.lastAuthorization !== this.heldMode);
          // The mode to bring a stopped system (or thermostat) back with.
          if (
            !echo &&
            (this.lastAuthorization === 'HEATING' ||
              this.lastAuthorization === 'COOLING' ||
              this.lastAuthorization === 'AUTO') &&
            this.getStoreValue('systemMode') !== this.lastAuthorization
          )
            await this.setStoreValue('systemMode', this.lastAuthorization);
          // A zone's authorization can lag the system by ~1–2 min: no "off" while it runs.
          const stale =
            mode === 'off' && this.usesThermicLevel() && this.zoneIsOn();
          const offered =
            !this.offeredModes.length || this.offeredModes.includes(mode ?? '');
          if (
            mode &&
            offered &&
            !stale &&
            !echo &&
            this.hasCapability('thermostat_mode')
          )
            await this.setCapabilityValue('thermostat_mode', mode);

          await this.refreshOnOff();
        }
        break;
      // On this Tybox model the `boostOn` flag is read-only / inert. We instead
      // implement "boost" via a setpoint derogation, whose active state shows
      // up as `tempoOn=true`. Mirror tempoOn into the onoff.boost capability
      // so Homey reflects derogations triggered from anywhere (this app or
      // the Tydom mobile app).
      case 'tempoOn':
        if (
          newRemoteState.value !== null &&
          this.hasCapability('onoff.boost')
        ) {
          await this.setCapabilityValue(
            'onoff.boost',
            <boolean>newRemoteState.value,
          );
        }
        break;
      case 'batteryCmdDefect':
        await this.setCapabilityValue('alarm_battery', !!newRemoteState.value);
        break;
      case 'productionDefect':
        await this.setCapabilityValue(
          'alarm_generic.production',
          !!newRemoteState.value,
        );
        break;
      case 'tempSensorDefect':
        this.sensorFaults.defect = !!newRemoteState.value;
        await this.refreshSensorAlarm();
        break;
      case 'tempSensorShortCut':
        this.sensorFaults.shortCut = !!newRemoteState.value;
        await this.refreshSensorAlarm();
        break;
      case 'tempSensorOpenCirc':
        this.sensorFaults.openCirc = !!newRemoteState.value;
        await this.refreshSensorAlarm();
        break;
      default:
        return Promise.resolve();
    }

    return Promise.resolve();
  }

  async onAdded() {
    this.log('Thermostat has been added');
  }

  async onSettings({
    newSettings,
    changedKeys,
  }: {
    newSettings: Record<string, unknown>;
    changedKeys: string[];
  }): Promise<void> {
    if (!changedKeys.includes('switch_mode')) return;
    this.switchMode = Thermostat.toSwitchMode(newSettings.switch_mode);
    await this.applySwitchMode();
    this.registerListeners();
    await this.refreshOnOff();
    // A re-added mode capability has Homey's default list again.
    try {
      await this.labelControls();
      await this.showSystemMode();
    } catch (err) {
      this.error('Failed to label the controls:', err);
    }
  }

  async onRenamed(name: string) {
    this.log(`Thermostat was renamed to ${name}`);
  }

  async onDeleted() {
    this.log('Thermostat has been deleted');
  }
}

function roundToOneDecimal(n: number) {
  return _.round(n, 1);
}

function tydomAuthorizationToHomeyMode(value: string): string | null {
  switch (value) {
    case 'HEATING':
      return 'heat';
    case 'COOLING':
      return 'cool';
    case 'AUTO':
      return 'auto';
    case 'STOP':
      return 'off';
    default:
      return null;
  }
}

function homeyModeToTydomAuthorization(
  value: string,
): 'HEATING' | 'COOLING' | 'AUTO' | 'STOP' | null {
  switch (value) {
    case 'heat':
      return 'HEATING';
    case 'cool':
      return 'COOLING';
    case 'auto':
      return 'AUTO';
    case 'off':
      return 'STOP';
    default:
      return null;
  }
}

module.exports = Thermostat;
