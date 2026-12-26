import { describe, expect, it } from 'vitest';
import { createStubHomeController } from './homeController.js';

function findDevice(state, entityId) {
  return state.snapshot.devices.find((device) => device.entity_id === entityId);
}

describe('createStubHomeController', () => {
  it('supports Home Assistant light, area, switch, climate, media, vacuum, fan, and scene calls', async () => {
    const controller = createStubHomeController();

    await controller.callService('light', 'turn_on', {
      entity_id: 'light.bedroom_overhead',
      brightness_pct: 45,
      color_temp_kelvin: 2400,
    });
    const bedLight = findDevice(controller.getState(), 'light.bedroom_overhead');
    expect(bedLight.state).toBe('on');
    expect(bedLight.attributes.brightness).toBe(45);
    expect(bedLight.attributes.kelvin).toBe(2400);

    await controller.callService('light', 'turn_off', { area_id: 'living_room' });
    expect(findDevice(controller.getState(), 'light.living_overhead_1').state).toBe('off');
    expect(findDevice(controller.getState(), 'switch.office_light').state).toBe('off');

    await controller.callService('climate', 'set_temperature', {
      entity_id: 'climate.bedroom_ptac',
      temperature: 72,
    });
    expect(findDevice(controller.getState(), 'climate.bedroom_ptac').attributes.target_f).toBe(72);

    await controller.callService('climate', 'set_hvac_mode', {
      entity_id: 'climate.bedroom_ptac',
      hvac_mode: 'off',
    });
    expect(findDevice(controller.getState(), 'climate.bedroom_ptac').state).toBe('off');

    await controller.callService('media_player', 'media_play_pause', { entity_id: 'media_player.living_room' });
    await controller.callService('media_player', 'volume_set', {
      entity_id: 'media_player.living_room',
      volume_level: 0.62,
    });
    const sonos = findDevice(controller.getState(), 'media_player.living_room');
    expect(sonos.state).toBe('playing');
    expect(sonos.attributes.volume).toBe(62);

    await controller.callService('fan', 'set_preset_mode', {
      entity_id: 'fan.air_purifier',
      preset_mode: 'turbo',
    });
    expect(findDevice(controller.getState(), 'fan.air_purifier').state).toBe('turbo');

    await controller.callService('vacuum', 'start', { entity_id: 'vacuum.apartment_bot' });
    expect(findDevice(controller.getState(), 'vacuum.apartment_bot').state).toBe('cleaning');
    await controller.callService('vacuum', 'return_to_base', { entity_id: 'vacuum.apartment_bot' });
    expect(findDevice(controller.getState(), 'vacuum.apartment_bot').state).toBe('docked');

    await controller.callService('scene', 'turn_on', { entity_id: 'scene.movie' });
    expect(controller.getState().snapshot.summary.home_mode).toBe('Movie');
    expect(findDevice(controller.getState(), 'light.living_overhead_1').attributes.brightness).toBe(18);
  });

  it('preserves custom layout across simulated resets', () => {
    const custom = { rooms: [{ id: 'studio', name: 'Studio', x: 0, y: 0, w: 100, h: 100 }] };
    const controller = createStubHomeController(custom);
    controller.simulate.stepHour();
    controller.simulate.reset();
    expect(controller.getState().profile.layout.rooms).toEqual(custom.rooms);
  });
});
