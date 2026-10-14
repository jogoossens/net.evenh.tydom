// Tydom data → Homey capability values for the shutter, sensor and heater drivers. Pure
// functions over an endpoint's latest data values, so they can be checked
// against recorded gateway traffic (tydom-test/replay-traces.js). Semantics
// follow the Home Assistant Tydom integration.

export type EndpointValues = Record<string, unknown>;

const bool = (value: unknown) =>
  typeof value === 'boolean' ? value : undefined;

// Shutter position: 0 = closed, 100 = open → Homey 0..1.
export const shutterPosition = (v: EndpointValues) =>
  typeof v.position === 'number'
    ? Math.max(0, Math.min(100, v.position)) / 100
    : undefined;

// Door/window contacts: openState (LOCKED = closed) wins over intrusionDetect.
export const contactOpen = (v: EndpointValues) => {
  if (typeof v.openState === 'string') return v.openState !== 'LOCKED';
  return bool(v.intrusionDetect);
};

export const smokeDetected = (v: EndpointValues) => bool(v.techSmokeDefect);

export const batteryAlarm = (v: EndpointValues) => bool(v.battDefect);

export const outdoorTemperature = (v: EndpointValues) =>
  typeof v.outTemperature === 'number' ? v.outTemperature : undefined;

// Pilot-wire order (thermicLevel) ↔ Homey pilot_wire_mode values.
export const PILOT_WIRE_MODES: Record<string, string> = {
  COMFORT: 'comfort',
  MODERATO: 'comfort_1',
  MEDIO: 'comfort_2',
  ECO: 'eco',
  ANTI_FROST: 'frost',
  STOP: 'off',
  AUTO: 'auto',
};

export const pilotWireMode = (v: EndpointValues) =>
  typeof v.thermicLevel === 'string'
    ? PILOT_WIRE_MODES[v.thermicLevel]
    : undefined;

export const thermicLevelFor = (mode: string) =>
  Object.keys(PILOT_WIRE_MODES).find((k) => PILOT_WIRE_MODES[k] === mode);

// Thermostat control path, from the gateway's metadata for the endpoint (see the note in
// drivers/thermostat/device.ts):
// - zone: on/off is thermicLevel (STOP), because neither hvacMode nor authorization can be
//   written — zones of a multizone system such as Delta 8000;
// - comfortMode: the mode can be written through comfortMode (a zone passes it on to the
//   other zones of its system);
// - a stopped zone comes back by writing its setpoint, or — without a writable setpoint,
//   e.g. a programmer — by writing one of resumeLevels to thermicLevel;
// - localMode: a zone stopped through localMode (the Tydom app's off, or frost protection
//   set on the thermostat) comes back by writing localMode NORMAL.
export type MetaElement = {
  name: string;
  permission: string;
  enum_values?: string[];
};
export type ThermostatControl = {
  zone: boolean;
  comfortMode: boolean;
  resumeBySetpoint: boolean;
  resumeLevels: string[];
  localMode: boolean;
};
export const thermostatControl = (meta: MetaElement[]): ThermostatControl => {
  const find = (name: string) => meta.find((m) => m.name === name);
  const writable = (name: string) => !!find(name)?.permission.includes('w');
  const values = (name: string) => find(name)?.enum_values ?? [];
  const zone =
    writable('thermicLevel') &&
    values('thermicLevel').includes('STOP') &&
    !writable('hvacMode') &&
    !writable('authorization');
  return {
    zone,
    comfortMode:
      zone && writable('comfortMode') && values('comfortMode').includes('STOP'),
    resumeBySetpoint: writable('setpoint'),
    resumeLevels: values('thermicLevel').filter(
      (level) => level !== 'STOP' && level !== 'ANTI_FROST',
    ),
    localMode: writable('localMode') && values('localMode').includes('NORMAL'),
  };
};

// Homey thermostat modes, in Homey's order, from what the endpoint can be set to. Off is
// never a mode where the thermostat has its own on/off (onoff): a zone (thermicLevel) or
// a Tybox (hvacMode NORMAL/STOP). A zone offers heat/cool only: the system's modes
// (comfortMode) where it has them, else what its authorization lists — those only turn it
// on. Other thermostats: their writable authorization. Empty: nothing known, keep Homey's
// list.
const HOMEY_MODES: Record<string, string> = {
  HEATING: 'heat',
  COOLING: 'cool',
  AUTO: 'auto',
  STOP: 'off',
};
export const thermostatModes = (meta: MetaElement[]): string[] => {
  const control = thermostatControl(meta);
  const find = (name: string) => meta.find((m) => m.name === name);
  const values = (name: string) => find(name)?.enum_values ?? [];
  let modes: string[] = [];
  if (control.comfortMode) modes = values('comfortMode');
  else if (control.zone) modes = values('authorization');
  else if (find('authorization')?.permission.includes('w'))
    modes = values('authorization');
  if (control.zone)
    modes = modes.filter((m) => m === 'HEATING' || m === 'COOLING');
  const ownOnOff =
    control.zone ||
    (!!find('hvacMode')?.permission.includes('w') &&
      values('hvacMode').includes('STOP'));
  if (ownOnOff) modes = modes.filter((m) => m !== 'STOP');
  return ['heat', 'cool', 'auto', 'off'].filter((id) =>
    modes.some((m) => HOMEY_MODES[m] === id),
  );
};
