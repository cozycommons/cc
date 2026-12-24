/*
 * Vendored from padenot/ringbuf.js (src/ringbuf.ts + src/audioqueue.ts)
 * Source: https://github.com/padenot/ringbuf.js/tree/7996bf20b3e6872d7a15da551c4e990c7f4dff94
 * Commit: 7996bf20b3e6872d7a15da551c4e990c7f4dff94 (2025-04-16)
 *
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright (c) Paul Adenot and ringbuf.js contributors.
 * Stripped of TypeScript type annotations only; runtime logic is verbatim upstream.
 */

/**
 * The base RingBuffer class.
 *
 * A Single Producer - Single Consumer thread-safe wait-free ring buffer.
 * The producer and the consumer can be on separate threads, but cannot change
 * roles except with external synchronization.
 */
export class RingBuffer {
  /**
   * Allocate the SharedArrayBuffer for a RingBuffer, based on the type and
   * capacity required.
   */
  static getStorageForCapacity(capacity, type) {
    if (!type.BYTES_PER_ELEMENT) {
      throw TypeError('Pass in an ArrayBuffer subclass');
    }
    const bytes = 8 + (capacity + 1) * type.BYTES_PER_ELEMENT;
    return new SharedArrayBuffer(bytes);
  }

  constructor(sab, type) {
    if (type.BYTES_PER_ELEMENT === undefined) {
      throw TypeError('Pass a concrete typed array class as second argument');
    }

    // -4 for the write ptr (uint32_t offsets)
    // -4 for the read ptr (uint32_t offsets)
    // capacity counts the empty slot to distinguish between full and empty.
    this._type = type;
    this._capacity = (sab.byteLength - 8) / type.BYTES_PER_ELEMENT;
    this.buf = sab;
    this.write_ptr = new Uint32Array(this.buf, 0, 1);
    this.read_ptr = new Uint32Array(this.buf, 4, 1);
    this.storage = new type(this.buf, 8, this._capacity);
  }

  type() {
    return this._type.name;
  }

  push(elements, length, offset = 0) {
    const rd = Atomics.load(this.read_ptr, 0);
    const wr = Atomics.load(this.write_ptr, 0);

    if ((wr + 1) % this._storage_capacity() === rd) {
      return 0;
    }

    const len = length !== undefined ? length : elements.length;

    const to_write = Math.min(this._available_write(rd, wr), len);
    const first_part = Math.min(this._storage_capacity() - wr, to_write);
    const second_part = to_write - first_part;

    this._copy(elements, offset, this.storage, wr, first_part);
    this._copy(elements, offset + first_part, this.storage, 0, second_part);

    Atomics.store(
      this.write_ptr,
      0,
      (wr + to_write) % this._storage_capacity(),
    );

    return to_write;
  }

  writeCallback(amount, cb) {
    const rd = Atomics.load(this.read_ptr, 0);
    const wr = Atomics.load(this.write_ptr, 0);

    if ((wr + 1) % this._storage_capacity() === rd) {
      return 0;
    }

    const to_write = Math.min(this._available_write(rd, wr), amount);
    const first_part = Math.min(this._storage_capacity() - wr, to_write);
    const second_part = to_write - first_part;

    const first_part_buf = new this._type(
      this.storage.buffer,
      8 + wr * this.storage.BYTES_PER_ELEMENT,
      first_part,
    );
    const second_part_buf = new this._type(
      this.storage.buffer,
      8,
      second_part,
    );

    const written = cb(first_part_buf, second_part_buf) || to_write;

    Atomics.store(this.write_ptr, 0, (wr + written) % this._storage_capacity());

    return written;
  }

  writeCallbackWithOffset(amount, cb) {
    const rd = Atomics.load(this.read_ptr, 0);
    const wr = Atomics.load(this.write_ptr, 0);

    if ((wr + 1) % this._storage_capacity() === rd) {
      return 0;
    }

    const to_write = Math.min(this._available_write(rd, wr), amount);
    const first_part = Math.min(this._storage_capacity() - wr, to_write);
    const second_part = to_write - first_part;

    const written = cb(this.storage, wr, first_part, 0, second_part) || to_write;

    Atomics.store(this.write_ptr, 0, (wr + written) % this._storage_capacity());

    return written;
  }

  pop(elements, length, offset = 0) {
    const rd = Atomics.load(this.read_ptr, 0);
    const wr = Atomics.load(this.write_ptr, 0);

    if (wr === rd) {
      return 0;
    }

    const len = length !== undefined ? length : elements.length;
    const to_read = Math.min(this._available_read(rd, wr), len);

    const first_part = Math.min(this._storage_capacity() - rd, to_read);
    const second_part = to_read - first_part;

    this._copy(this.storage, rd, elements, offset, first_part);
    this._copy(this.storage, 0, elements, offset + first_part, second_part);

    Atomics.store(this.read_ptr, 0, (rd + to_read) % this._storage_capacity());

    return to_read;
  }

  empty() {
    const rd = Atomics.load(this.read_ptr, 0);
    const wr = Atomics.load(this.write_ptr, 0);

    return wr === rd;
  }

  full() {
    const rd = Atomics.load(this.read_ptr, 0);
    const wr = Atomics.load(this.write_ptr, 0);

    return (wr + 1) % this._storage_capacity() === rd;
  }

  capacity() {
    return this._capacity - 1;
  }

  availableRead() {
    const rd = Atomics.load(this.read_ptr, 0);
    const wr = Atomics.load(this.write_ptr, 0);
    return this._available_read(rd, wr);
  }

  available_read() {
    return this.availableRead();
  }

  availableWrite() {
    const rd = Atomics.load(this.read_ptr, 0);
    const wr = Atomics.load(this.write_ptr, 0);
    return this._available_write(rd, wr);
  }

  available_write() {
    return this.availableWrite();
  }

  _available_read(rd, wr) {
    return (wr + this._storage_capacity() - rd) % this._storage_capacity();
  }

  _available_write(rd, wr) {
    return this.capacity() - this._available_read(rd, wr);
  }

  _storage_capacity() {
    return this._capacity;
  }

  _copy(input, offset_input, output, offset_output, size) {
    if (!size) {
      return;
    }
    if (
      offset_input === 0
      && offset_output + input.length <= this._storage_capacity()
      && input.length === size
    ) {
      output.set(input, offset_output);
      return;
    }

    let i = 0;
    const unrollFactor = 16;

    // Best unroll factor in 2025 across engines: padenot/ringbuf.js#22
    for (; i <= size - unrollFactor; i += unrollFactor) {
      output[offset_output + i] = input[offset_input + i];
      output[offset_output + i + 1] = input[offset_input + i + 1];
      output[offset_output + i + 2] = input[offset_input + i + 2];
      output[offset_output + i + 3] = input[offset_input + i + 3];
      output[offset_output + i + 4] = input[offset_input + i + 4];
      output[offset_output + i + 5] = input[offset_input + i + 5];
      output[offset_output + i + 6] = input[offset_input + i + 6];
      output[offset_output + i + 7] = input[offset_input + i + 7];
      output[offset_output + i + 8] = input[offset_input + i + 8];
      output[offset_output + i + 9] = input[offset_input + i + 9];
      output[offset_output + i + 10] = input[offset_input + i + 10];
      output[offset_output + i + 11] = input[offset_input + i + 11];
      output[offset_output + i + 12] = input[offset_input + i + 12];
      output[offset_output + i + 13] = input[offset_input + i + 13];
      output[offset_output + i + 14] = input[offset_input + i + 14];
      output[offset_output + i + 15] = input[offset_input + i + 15];
    }

    for (; i < size; i += 1) {
      output[offset_output + i] = input[offset_input + i];
    }
  }
}

/**
 * Interleaved -> Planar audio buffer conversion (128-frame Web Audio quantum).
 */
export function deinterleave(input, output) {
  const channel_count = input.length / 128;
  if (output.length !== channel_count) {
    throw new RangeError(
      `not enough space in output arrays ${output.length} != ${channel_count}`,
    );
  }

  for (let i = 0; i < channel_count; i += 1) {
    const out_channel = output[i];
    let interleaved_idx = i;

    for (let j = 0; j < 128; j += 4) {
      out_channel[j] = input[interleaved_idx];
      out_channel[j + 1] = input[interleaved_idx + channel_count];
      out_channel[j + 2] = input[interleaved_idx + 2 * channel_count];
      out_channel[j + 3] = input[interleaved_idx + 3 * channel_count];
      interleaved_idx += 4 * channel_count;
    }
  }
}

/**
 * Planar -> Interleaved audio buffer conversion (128-frame Web Audio quantum).
 */
export function interleave(input, output) {
  if (input.length * 128 !== output.length) {
    throw new RangeError('input and output of incompatible sizes');
  }

  let out_idx = 0;
  for (let i = 0; i < 128; i += 1) {
    for (let channel = 0; channel < input.length; channel += 1) {
      output[out_idx] = input[channel][i];
      out_idx += 1;
    }
  }
}

export class AudioWriter {
  constructor(ringbuf) {
    if (ringbuf.type() !== 'Float32Array') {
      throw new TypeError('This class requires a ring buffer of Float32Array');
    }
    this.ringbuf = ringbuf;
  }

  enqueue(buf) {
    return this.ringbuf.push(buf);
  }

  available_write() {
    return this.availableWrite();
  }

  availableWrite() {
    return this.ringbuf.availableWrite();
  }
}

export class AudioReader {
  constructor(ringbuf) {
    if (ringbuf.type() !== 'Float32Array') {
      throw new TypeError('This class requires a ring buffer of Float32Array');
    }
    this.ringbuf = ringbuf;
  }

  dequeue(buf) {
    if (this.ringbuf.empty()) {
      return 0;
    }
    return this.ringbuf.pop(buf);
  }

  available_read() {
    return this.availableRead();
  }

  availableRead() {
    return this.ringbuf.availableRead();
  }
}
