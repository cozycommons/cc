import React from 'react';
import {
  Activity,
  Droplets,
  Lightbulb,
  Minus,
  Pause,
  Play,
  Plug,
  Plus,
  Thermometer,
  Volume2,
  Wind,
} from 'lucide-react';
import { Button } from '../components/ui/button.jsx';
import { SegmentedControl, SegmentedControlItem } from '../components/ui/segmented-control.jsx';
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from '../components/ui/slider.jsx';
import { Switch } from '../components/ui/switch.jsx';

const WARMTH_PRESETS = [
  { kelvin: 2400, label: 'Warm' },
  { kelvin: 3400, label: 'Neutral' },
  { kelvin: 4200, label: 'Daylight' },
];

function isLightDevice(device) {
  return device.category === 'light'
    || (device.category === 'plug' && /\b(light|lamp)\b/i.test(device.name));
}

function ControlSlider({ value, min = 0, max = 100, step = 1, label, onChange }) {
  return (
    <Slider
      className="sh-slider"
      value={value}
      min={min}
      max={max}
      step={step}
      onValueChange={onChange}
    >
      <SliderControl className="sh-slider-control">
        <SliderTrack className="sh-slider-track">
          <SliderIndicator className="sh-slider-indicator" />
          <SliderThumb className="sh-slider-thumb" aria-label={label} />
        </SliderTrack>
      </SliderControl>
    </Slider>
  );
}

function climateStatusLabel(device) {
  if (device.state === 'off') return 'Off';
  if (device.state === 'paused_window') return 'Paused, window open';
  if (device.state === 'heating') return 'Heating';
  return 'Idle';
}

function closestWarmth(kelvin) {
  if (kelvin <= 2800) return 2400;
  if (kelvin >= 3800) return 4200;
  return 3400;
}

export default function RoomControls({ room, canControl, callService, onToggleSensor }) {
  if (!room) return null;

  const climates = room.devices.filter((device) => device.category === 'climate');
  const lights = room.devices.filter(isLightDevice);
  const plugs = room.devices.filter((device) => device.category === 'plug' && !isLightDevice(device));
  const media = room.devices.filter((device) => device.category === 'media');
  const airSensor = room.devices.find((device) => device.entity_id === 'sensor.air_quality');
  const purifier = room.devices.find((device) => device.entity_id === 'fan.air_purifier');
  const vacuums = room.devices.filter((device) => device.category === 'vacuum');
  const sensors = room.devices.filter((device) => device.category === 'window' || device.category === 'leak');

  const hasControllable = climates.length + lights.length + plugs.length + media.length + vacuums.length + (purifier ? 1 : 0) > 0;

  return (
    <section className="sh-panel" aria-label="Selected room" aria-live="polite">
      <div className="sh-panel-head">
        <div>
          <h2>{room.name}</h2>
          {!canControl && <p className="sh-panel-sub">{room.detail}</p>}
        </div>
        <div className="sh-panel-head-right">
          {room.temperature !== null && (
            <strong className="sh-panel-temp commons-tabular">{room.temperature}°</strong>
          )}
          {canControl && room.lightsCount > 1 && (
            <label className="sh-master-switch">
              <span>Lights</span>
              <Switch
                aria-label={`All lights in ${room.name}`}
                checked={room.lightsOnCount > 0}
                onCheckedChange={(checked) => {
                  callService('light', checked ? 'turn_on' : 'turn_off', { area_id: room.id });
                }}
              />
            </label>
          )}
        </div>
      </div>

      {!canControl && (
        <ul className="sh-readonly-list">
          {room.devices.map((device) => (
            <li key={device.entity_id} className="sh-readonly-row">
              <span>{device.name}</span>
              <strong className="commons-tabular">{device.state.replaceAll('_', ' ')}</strong>
            </li>
          ))}
        </ul>
      )}

      {canControl && (
        <div className="sh-control-groups">
          {climates.map((device) => {
            const current = device.attributes?.current_f ?? room.temperature;
            const target = device.attributes?.target_f ?? 68;
            const isOff = device.state === 'off';
            const paused = device.state === 'paused_window';
            return (
              <div key={device.entity_id} className={`sh-control-block ${device.state === 'heating' ? 'is-heating' : ''}`}>
                <div className="sh-block-row">
                  <div className="sh-device-label">
                    <span className="sh-icon-badge" aria-hidden="true">
                      <Thermometer size={16} />
                    </span>
                    <div>
                      <strong>{device.name}</strong>
                      <span className={`sh-state-text ${paused ? 'is-warn' : ''}`}>
                        {climateStatusLabel(device)}
                      </span>
                    </div>
                  </div>
                  <Switch
                    aria-label={device.name}
                    checked={!isOff}
                    onCheckedChange={(checked) => {
                      callService('climate', 'set_hvac_mode', {
                        entity_id: device.entity_id,
                        hvac_mode: checked ? 'heat' : 'off',
                      });
                    }}
                  />
                </div>

                {!isOff && (
                  <div className="sh-thermostat-row">
                    <div className="sh-thermostat-readout commons-tabular">
                      <span>Target</span>
                      <strong>{Math.round(target)}°</strong>
                      {typeof current === 'number' && (
                        <span className="sh-current-temp">Now {Math.round(current)}°</span>
                      )}
                    </div>
                    <div className="sh-stepper">
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        aria-label={`Decrease ${device.name} target`}
                        onClick={() => callService('climate', 'set_temperature', {
                          entity_id: device.entity_id,
                          temperature: target - 1,
                        })}
                      >
                        <Minus size={16} aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        aria-label={`Increase ${device.name} target`}
                        onClick={() => callService('climate', 'set_temperature', {
                          entity_id: device.entity_id,
                          temperature: target + 1,
                        })}
                      >
                        <Plus size={16} aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {(lights.length > 0 || plugs.length > 0) && (
            <div className="sh-device-stack">
              {[...lights, ...plugs].map((device) => {
                const on = device.state === 'on';
                const dimmable = device.category === 'light';
                const domain = dimmable ? 'light' : 'switch';
                const brightness = device.attributes?.brightness ?? 85;
                const kelvin = device.attributes?.kelvin ?? 3200;
                const activeWarmth = closestWarmth(kelvin);

                return (
                  <div key={device.entity_id} className={`sh-control-block ${on ? 'is-lit' : ''}`}>
                    <div className="sh-block-row">
                      <div className="sh-device-label">
                        <span className={`sh-icon-badge ${on ? 'is-active' : ''}`} aria-hidden="true">
                          {dimmable || isLightDevice(device) ? <Lightbulb size={16} /> : <Plug size={16} />}
                        </span>
                        <div>
                          <strong>{device.name}</strong>
                          <span className="sh-state-text commons-tabular">
                            {on ? (dimmable ? `${brightness}%` : 'On') : 'Off'}
                          </span>
                        </div>
                      </div>
                      <Switch
                        aria-label={device.name}
                        checked={on}
                        onCheckedChange={(checked) => {
                          callService(domain, checked ? 'turn_on' : 'turn_off', { entity_id: device.entity_id });
                        }}
                      />
                    </div>

                    {dimmable && on && (
                      <div className="sh-dimmer-area">
                        <ControlSlider
                          value={brightness}
                          min={5}
                          max={100}
                          step={1}
                          label={`${device.name} brightness`}
                          onChange={(nextValue) => {
                            callService('light', 'turn_on', {
                              entity_id: device.entity_id,
                              brightness_pct: nextValue,
                            });
                          }}
                        />
                        <div className="sh-warmth-row" role="group" aria-label={`${device.name} warmth`}>
                          {WARMTH_PRESETS.map((preset) => (
                            <button
                              key={preset.kelvin}
                              type="button"
                              className={`sh-warmth-btn ${activeWarmth === preset.kelvin ? 'is-active' : ''}`}
                              onClick={() => callService('light', 'turn_on', {
                                entity_id: device.entity_id,
                                color_temp_kelvin: preset.kelvin,
                              })}
                            >
                              <span className={`sh-warmth-swatch is-${preset.label.toLowerCase()}`} aria-hidden="true" />
                              {preset.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {media.map((device) => {
            const playing = device.state === 'playing';
            const volume = device.attributes?.volume ?? 35;
            return (
              <div key={device.entity_id} className={`sh-control-block ${playing ? 'is-active-soft' : ''}`}>
                <div className="sh-block-row">
                  <div className="sh-device-label">
                    <span className={`sh-icon-badge ${playing ? 'is-active' : ''}`} aria-hidden="true">
                      <Volume2 size={16} />
                    </span>
                    <div>
                      <strong>{device.name}</strong>
                      <span className="sh-state-text commons-tabular">
                        {playing ? `Playing ${volume}%` : `Paused ${volume}%`}
                      </span>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => callService('media_player', 'media_play_pause', { entity_id: device.entity_id })}
                  >
                    {playing ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                    {playing ? 'Pause' : 'Play'}
                  </Button>
                </div>
                <ControlSlider
                  value={volume}
                  min={0}
                  max={100}
                  step={1}
                  label={`${device.name} volume`}
                  onChange={(nextVolume) => {
                    callService('media_player', 'volume_set', {
                      entity_id: device.entity_id,
                      volume_level: nextVolume / 100,
                    });
                  }}
                />
              </div>
            );
          })}

          {(purifier || airSensor) && (
            <div className="sh-control-block">
              <div className="sh-block-row">
                <div className="sh-device-label">
                  <span className="sh-icon-badge" aria-hidden="true">
                    <Wind size={16} />
                  </span>
                  <div>
                    <strong>{purifier ? purifier.name : 'Air quality'}</strong>
                    {airSensor && (
                      <span className={`sh-state-text commons-tabular ${airSensor.state === 'alert' ? 'is-alert' : ''}`}>
                        {`CO₂ ${airSensor.attributes?.co2_ppm ?? 0} ppm`}
                        {' '}
                        {`PM2.5 ${airSensor.attributes?.pm25 ?? 0}`}
                      </span>
                    )}
                  </div>
                </div>
              </div>
              {purifier && (
                <SegmentedControl
                  aria-label="Air purifier speed"
                  value={purifier.state}
                  onValueChange={(nextSpeed) => {
                    callService('fan', 'set_preset_mode', {
                      entity_id: purifier.entity_id,
                      preset_mode: nextSpeed,
                    });
                  }}
                >
                  <SegmentedControlItem value="low">Low</SegmentedControlItem>
                  <SegmentedControlItem value="medium">Medium</SegmentedControlItem>
                  <SegmentedControlItem value="turbo">Turbo</SegmentedControlItem>
                </SegmentedControl>
              )}
            </div>
          )}

          {vacuums.map((device) => {
            const cleaning = device.state === 'cleaning';
            return (
              <div key={device.entity_id} className={`sh-control-block ${cleaning ? 'is-active-soft' : ''}`}>
                <div className="sh-block-row">
                  <div className="sh-device-label">
                    <span className={`sh-icon-badge ${cleaning ? 'is-active' : ''}`} aria-hidden="true">
                      <Activity size={16} />
                    </span>
                    <div>
                      <strong>{device.name}</strong>
                      <span className="sh-state-text commons-tabular">
                        {cleaning ? 'Cleaning' : 'Docked'}
                        {typeof device.attributes?.battery === 'number' ? ` ${device.attributes.battery}%` : ''}
                      </span>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => callService('vacuum', cleaning ? 'return_to_base' : 'start', { entity_id: device.entity_id })}
                  >
                    {cleaning ? 'Return to dock' : 'Start cleaning'}
                  </Button>
                </div>
              </div>
            );
          })}

          {sensors.length > 0 && (
            <div className="sh-sensor-strip" aria-label="Room sensors">
              {sensors.map((device) => {
                const isLeak = device.category === 'leak';
                const triggered = isLeak ? device.state === 'wet' : device.state === 'open';
                const statusWord = isLeak
                  ? (triggered ? 'Water detected' : 'Dry')
                  : (triggered ? 'Open' : 'Closed');

                return (
                  <div key={device.entity_id} className={`sh-sensor-row ${triggered ? (isLeak ? 'is-alert' : 'is-warn') : ''}`}>
                    <div className="sh-sensor-info">
                      {isLeak && <Droplets size={14} aria-hidden="true" />}
                      <span>{device.name}</span>
                      <strong className="sh-sensor-state">{statusWord}</strong>
                    </div>
                    {onToggleSensor && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => onToggleSensor(device.entity_id)}
                      >
                        {isLeak
                          ? (triggered ? 'Clear leak' : 'Test leak')
                          : (triggered ? 'Close' : 'Open')}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {!hasControllable && sensors.length === 0 && (
            <p className="sh-panel-empty">No devices in this room yet.</p>
          )}
        </div>
      )}
    </section>
  );
}
