import assert from 'node:assert/strict';
import test from 'node:test';
import { Input, inputEvent, shortcutRecordEncoder } from '../web/proto.js';
import { MAC_KEYCODES as K } from '../web/keymap.js';

test('only command-modified letter presses carry a one-based layout hint', () => {
  const encoder = shortcutRecordEncoder([K.ControlLeft, K.ControlRight, K.MetaLeft, K.MetaRight]);
  const positions = Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', letter => K['Key' + letter]);
  const packet = (kind, keycode) => {
    const bytes = inputEvent(kind, { keycode });
    encoder.annotate(bytes, kind, keycode);
    assert.equal(new DataView(bytes.buffer).getUint16(2, true), keycode);
    return bytes[1];
  };
  const down = k => packet(Input.KEY_DOWN, k);
  const up = k => packet(Input.KEY_UP, k);
  encoder.update(positions);
  assert.equal(down(K.KeyA), 0);
  assert.equal(down(K.ControlRight), 0);
  assert.equal(down(K.MetaLeft), 0);
  assert.equal(down(K.KeyA), 1);
  assert.equal(up(K.KeyA), 0);
  assert.equal(down(K.KeyZ), 26);
  assert.equal(up(K.ControlRight), 0);
  assert.equal(down(K.ArrowLeft), 0);
  [positions[0], positions[16]] = [positions[16], positions[0]];
  encoder.update(positions);
  assert.equal(down(K.KeyA), 17);
  assert.equal(up(K.MetaLeft), 0);
  assert.equal(down(K.KeyQ), 0);
  down(K.MetaRight);
  encoder.update(undefined);
  assert.equal(down(K.KeyZ), 0);
  encoder.reset();
  encoder.update(positions);
  assert.equal(down(K.KeyQ), 0);
});
