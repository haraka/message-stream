import { EventEmitter } from 'node:events'

/** Batches small writes into buffer_size chunks, emitted as 'data'. */
export default class ChunkEmitter extends EventEmitter {
  /** @param {number | string} [buffer_size] default 64 KiB */
  constructor(buffer_size) {
    super()
    this.buffer_size = parseInt(String(buffer_size)) || 64 * 1024
    /** @type {Buffer | null} */
    this.buf = null
    this.pos = 0
    /** @type {Buffer[]} */
    this.bufs = []
    this.bufs_size = 0
  }

  /** @param {Buffer | string} input */
  fill(input) {
    if (typeof input === 'string') input = Buffer.from(input)

    if (!this.buf) {
      this.bufs.push(input)
      this.bufs_size += input.length
      if (input.length + this.bufs_size > this.buffer_size) {
        this.buf = Buffer.alloc(this.buffer_size)
        const in_new = Buffer.concat(this.bufs, this.bufs_size)
        input = in_new
        this.bufs = []
        this.bufs_size = 0
      } else {
        return
      }
    }

    while (input.length > 0) {
      let remaining = this.buffer_size - this.pos
      if (remaining === 0) {
        this.emit('data', this.buf)
        this.buf = Buffer.alloc(this.buffer_size)
        this.pos = 0
        remaining = this.buffer_size
      }
      const to_write = remaining > input.length ? input.length : remaining
      input.copy(this.buf, this.pos, 0, to_write)
      this.pos += to_write
      input = input.slice(to_write)
    }
  }

  /**
   * @returns {boolean} whether a 'data' event was emitted
   * @throws {TypeError} when passed a callback
   */
  end() {
    // a callback would never be called, so fail loudly for callback-style callers
    if (arguments.length)
      throw new TypeError('ChunkEmitter.end() takes no callback')
    let emitted = false
    if (this.bufs_size > 0) {
      this.emit('data', Buffer.concat(this.bufs, this.bufs_size))
      emitted = true
    } else if (this.pos > 0) {
      this.emit('data', this.buf.slice(0, this.pos))
      emitted = true
    }
    this.buf = null
    this.pos = 0
    this.bufs = []
    this.bufs_size = 0
    return emitted
  }
}
