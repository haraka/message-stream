import fs from 'node:fs'
import path from 'node:path'
import { Stream, PassThrough, Writable } from 'node:stream'

import ChunkEmitter from './lib/chunk-emitter.js'
import HeaderSkipper from './lib/header-skipper.js'
import LineTransformer from './lib/line-transformer.js'

/**
 * @typedef {object} MessageStreamConfig
 * @property {{ spool_after?: number | string | null, spool_dir?: string }} [main]
 *   spool_after: bytes to buffer before spooling to disk; -1 never spools; default 25 MiB.
 *   spool_dir: default /tmp
 */

/**
 * @typedef {object} PipeOptions
 * @property {'\r\n' | '\n'} [line_endings] default '\r\n'
 * @property {boolean} [dot_stuffed] default true: remove SMTP dot-stuffing
 * @property {boolean} [dot_stuffing] legacy inverse of dot_stuffed
 * @property {boolean} [ending_dot] append the SMTP terminating dot; keeps dot-stuffing
 * @property {boolean} [clamd_style] ClamAV INSTREAM length framing
 * @property {boolean} [skip_headers] emit the body only
 * @property {boolean} [end] end the destination when done; default true
 */

const STATE = { HEADERS: 1, BODY: 2 }
const MAX_IDX_KEYS = 1000

const SPOOL_AFTER_DEFAULT = 25 * 1024 * 1024

/** @param {string} what */
const cancelled = (what) =>
  Object.assign(new Error(`${what} cancelled by unpipe()`), {
    code: 'ABORT_ERR',
  })

/** @param {unknown} raw */
function resolveSpoolAfter(raw) {
  if (raw === undefined || raw === null) return SPOOL_AFTER_DEFAULT
  const n = typeof raw === 'number' ? raw : Number(raw)
  // `-1` is the documented "never spool" sentinel (see Haraka connection.ini).
  if (n === -1) return Infinity
  if (!Number.isFinite(n) || n < 0) {
    console.warn(
      `message-stream: invalid spool_after=${JSON.stringify(raw)}; using default ${SPOOL_AFTER_DEFAULT}`,
    )
    return SPOOL_AFTER_DEFAULT
  }
  return n
}

/**
 * An SMTP message buffer: takes lines as they arrive, spools to disk past a
 * size threshold, and replays the message to one consumer at a time.
 */
class MessageStream extends Stream {
  /** @type {string} */
  uuid
  bytes_read = 0
  state = STATE.HEADERS
  // null-prototype so attacker-controlled boundary names like `__proto__` or
  // `constructor` can't mutate Object.prototype via `idx[boundary] = ...`.
  /** @type {Record<string, { start: number, end?: number }>} */
  idx = Object.create(null)
  spooling = false
  buffered = 0
  total_buffered = 0
  max_data_inflight = 0
  /** @type {string[]} */
  headers

  // Private write-side state
  #queue = []
  #writeCe = null
  #fd = null
  #ws = null
  #openPending = false
  #writePending = false
  #writeComplete = false
  /** @type {Error | null} */
  #writeError = null
  #wsEnded = false
  #endCalled = false
  #idxCount = 0
  #destroyed = false

  // Private read-side state
  #inPipe = false
  #currentSource = null
  #activeCleanup = null
  // get_data() and the iterator settle their own promise on cancellation
  #activeForwardsErrors = false

  // Config
  #bufferMax
  #spoolDir
  #filename

  /**
   * @param {MessageStreamConfig | null | undefined} cfg
   * @param {string} id spool file name base: <spool_dir>/<id>.eml
   * @param {string[]} [headers] emitted in place of the stored header block
   */
  constructor(cfg = {}, id, headers) {
    super()
    if (!id) throw new Error('id required')
    this.uuid = id
    this.headers = headers ?? []
    this.#bufferMax = resolveSpoolAfter(cfg?.main?.spool_after)
    this.#spoolDir = cfg?.main?.spool_dir ?? '/tmp'
    this.#filename = path.join(this.#spoolDir, `${path.basename(id)}.eml`)
  }

  // ── Write side ────────────────────────────────────────────────────────────

  /** @param {Buffer | string} line one line, with its line ending */
  add_line(line) {
    if (typeof line === 'string') line = Buffer.from(line)

    if (!this.#writeCe) {
      this.#writeCe = new ChunkEmitter()
      this.#writeCe.on('data', (chunk) => this.#write(chunk))
    }

    this.bytes_read += line.length

    // Build up an index of 'interesting' data on the fly
    if (this.state === STATE.HEADERS) {
      // Look for end of headers line
      if (line.length === 2 && line[0] === 0x0d && line[1] === 0x0a) {
        this.idx.headers = { start: 0, end: this.bytes_read - line.length }
        this.#idxCount++
        this.state = STATE.BODY
        this.idx.body = { start: this.bytes_read }
        this.#idxCount++
      }
    }

    if (this.state === STATE.BODY) {
      // Look for MIME boundaries
      if (line.length > 4 && line[0] === 0x2d && line[1] === 0x2d) {
        let boundary = line.slice(2).toString().trimEnd()
        if (/--\s*$/.test(line)) {
          boundary = boundary.slice(0, -2)
          if (this.idx[boundary]) this.idx[boundary].end = this.bytes_read
        } else {
          if (!this.idx[boundary] && this.#idxCount < MAX_IDX_KEYS) {
            this.idx[boundary] = { start: this.bytes_read - line.length }
            this.#idxCount++
          }
        }
      }
    }

    this.#writeCe.fill(line)
  }

  /**
   * @returns {Promise<void>} resolves once all data is in memory or on disk;
   *   rejects if spooling to disk fails (also emitted as 'error', when listened for)
   * @throws {TypeError} when passed a callback
   */
  add_line_end() {
    // a callback would never be called, so fail loudly for callback-style callers
    if (arguments.length)
      throw new TypeError('add_line_end() takes no callback; await it')
    if (this.idx.body) this.idx.body.end = this.bytes_read
    this.#endCalled = true
    const written = this.#writeSettled()
    // an un-awaited call mustn't crash the process with an unhandled
    // rejection: the failure is also emitted as 'error' when listened for,
    // and the next pipe(), get_data() or for await throws it
    written.catch(() => {})
    // Call _write() only if no new data was emitted
    if (!this.#writeCe?.end()) this.#write()
    return written
  }

  /** @param {Error} err */
  #failWrite(err) {
    this.#writeError ??= err
    this.emit('_write_failed', err)
  }

  // add_line_end() rejects with write failures, so with no listener an
  // emitted 'error' would only crash a caller that handled the rejection
  /** @param {Error} err */
  #emitWriteError(err) {
    if (this.listenerCount('error')) this.emit('error', err)
  }

  /** @returns {Promise<void>} */
  #writeSettled() {
    // a failure is terminal, even if the write later finishes
    if (this.#writeError) return Promise.reject(this.#writeError)
    if (this.#writeComplete) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const onComplete = () => {
        this.removeListener('_write_failed', onFailed)
        resolve()
      }
      const onFailed = (/** @type {Error} */ err) => {
        this.removeListener('_write_complete', onComplete)
        reject(err)
      }
      this.once('_write_complete', onComplete)
      this.once('_write_failed', onFailed)
    })
  }

  #write(data) {
    if (data) {
      this.buffered += data.length
      this.total_buffered += data.length
      this.#queue.push(data)
    }
    if (this.buffered > this.max_data_inflight)
      this.max_data_inflight = this.buffered

    if (this.#openPending || this.#writePending) return false

    if (this.total_buffered > this.#bufferMax) this.spooling = true

    if (this.#endCalled && (!this.spooling || !this.#queue.length)) {
      if (this.spooling && this.#ws && !this.#wsEnded) {
        this.#wsEnded = true
        this.#ws.end((/** @type {Error | null | undefined} */ err) => {
          // the 'error' handler records the failure and rejects add_line_end()
          if (err) return
          if (!this.#writeComplete) {
            this.#writeComplete = true
            this.emit('_write_complete')
          }
        })
      } else if (!this.#wsEnded) {
        if (!this.#writeComplete) {
          this.#writeComplete = true
          this.emit('_write_complete')
        }
      }
      return true
    }

    if (this.buffered < this.#bufferMax && !this.spooling) {
      return true
    }

    if (!this.#queue.length) return false

    // A drain or open callback queued before destroy() can still get here
    if (this.#destroyed) return false

    // Open spool file if needed
    if (!this.#fd && !this.#openPending) {
      this.#openPending = true
      this.#ws = fs.createWriteStream(this.#filename, {
        flags: 'wx+',
        autoClose: false,
      })
      this.#ws.on('open', (fd) => {
        this.#openPending = false
        if (this.#destroyed) {
          // destroy() ran while open was pending; clean up the fd it just
          // handed us, and remove the spool file we asked to be created.
          fs.close(fd, () => fs.unlink(this.#filename, () => {}))
          return
        }
        this.#fd = fd
        setImmediate(() => this.#write())
      })
      this.#ws.on('error', (/** @type {NodeJS.ErrnoException} */ err) => {
        // destroy() fails an in-flight write with this, and has already
        // failed the pending write for anything after it
        if (err.code === 'ERR_STREAM_DESTROYED' || this.#destroyed) return
        this.#failWrite(err)
        this.#emitWriteError(err)
      })
    }

    if (!this.#fd) return false

    const toSend = this.#queue.shift()
    this.buffered -= toSend.length

    if (!this.#ws.write(toSend)) {
      this.#writePending = true
      this.#ws.once('drain', () => {
        this.#writePending = false
        setImmediate(() => this.#write())
      })
      return false
    }

    if (this.#endCalled && (!this.spooling || !this.#queue.length))
      return this.#write()
    return true
  }

  // ── Read side ─────────────────────────────────────────────────────────────

  /**
   * Replay the message to destination. One pipe at a time.
   * @template {NodeJS.WritableStream} T
   * @param {T} destination
   * @param {PipeOptions | null} [options]
   * @returns {T} destination
   * @throws {Error} while another pipe is active
   */
  pipe(destination, options = {}) {
    options ??= {}
    if (this.#inPipe) throw new Error('Cannot pipe while currently piping')
    if (this.#writeError) throw this.#writeError

    const lineEndings = options?.line_endings ?? '\r\n'
    const skipHeaders = !!options?.skip_headers

    this.#inPipe = true

    // dot_stuffing is the legacy option name used by Haraka < 3.1 (inverse of dot_stuffed):
    //   dot_stuffing: true  → dot_stuffed: false (preserve stored dot-stuffing for SMTP)
    //   dot_stuffing: false → dot_stuffed: true  (unstuff for local delivery/scanning)
    const endingDot = options?.ending_dot ?? false
    const dotStuffed = endingDot
      ? false
      : (options?.dot_stuffed ??
        (options?.dot_stuffing !== undefined ? !options.dot_stuffing : true))

    // Constructor headers are unstuffed; give them the stored lines' wire form,
    // which the transformer unstuffs again when dotStuffed.
    const dotStuff = (str) => str.replace(/(^|\n)\./g, '$1..')

    const transformer = new LineTransformer({
      lineEndings,
      dotStuffed,
      endingDot,
      clamdStyle: !!options?.clamd_style,
    })
    const source = new PassThrough()
    this.#currentSource = source

    // Idempotent teardown — resets #inPipe so the next pipe() can proceed
    // and removes all listeners we registered. See haraka/message-stream#22.
    let cleanedUp = false
    let doRead
    let rs
    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      this.#inPipe = false
      this.#activeCleanup = null
      this.#activeForwardsErrors = false
      if (doRead) this.removeListener('_write_complete', doRead)
      this.removeListener('_write_failed', cleanup)
      destination.removeListener('error', cleanup)
      destination.removeListener('close', cleanup)
      // Destroy without an error to avoid spurious 'error' emissions.
      if (!source.destroyed) source.destroy()
      if (!transformer.destroyed) transformer.destroy()
      // an abandoned read never reaches EOF to close its fd
      rs?.destroy()
    }
    this.#activeCleanup = cleanup

    // Register before pipe() so these fire before the pipe's own 'end' handler,
    // which calls destination.end() — potentially triggering a synchronous next()
    // that would attempt a new pipe() while #inPipe is still true.
    transformer.once('end', cleanup)
    transformer.once('error', (err) => {
      cleanup()
      this.emit('error', err)
    })
    source.once('error', (err) => {
      cleanup()
      this.emit('error', err)
    })

    // Prepended so cleanup runs before any consumer error handler that calls
    // next() synchronously. See haraka/message-stream#22.
    destination.prependOnceListener('error', cleanup)
    destination.prependOnceListener('close', cleanup)

    source.pipe(transformer).pipe(destination, { end: options.end !== false })

    // Constructor headers suppress raw-data headers; skip_headers also suppresses ctor headers
    const emitCtorHeaders = this.headers.length > 0 && !skipHeaders
    const skipRawHeaders = this.headers.length > 0 || skipHeaders

    doRead = () => {
      // If unpipe()/cleanup ran while we were queued on _write_complete,
      // skip the (now invalid) read.
      if (cleanedUp) return
      if (emitCtorHeaders) {
        for (const h of this.headers) {
          source.write(Buffer.from(dotStuff(h.replace(/\r?\n/g, lineEndings))))
        }
        source.write(Buffer.from(lineEndings)) // EOH marker
      }

      if (this.#queue.length > 0) {
        // In-memory path
        if (skipRawHeaders) {
          const skipper = new HeaderSkipper()
          skipper.on('error', (err) => source.destroy(err))
          skipper.pipe(source)
          for (const chunk of this.#queue) skipper.write(chunk.slice(0))
          skipper.end()
        } else {
          for (const chunk of this.#queue) source.write(chunk.slice(0))
          source.end()
        }
      } else if (!this.#fd && !this.spooling) {
        // Nothing was queued or spooled: an empty message.
        source.end()
      } else {
        // Disk path, on an fd of its own: destroy() may close the spool fd mid-read
        rs = fs.createReadStream(this.#filename, { start: 0 })
        rs.once('error', (err) => source.destroy(err))
        if (skipRawHeaders) {
          const skipper = new HeaderSkipper()
          skipper.on('error', (err) => source.destroy(err))
          rs.pipe(skipper).pipe(source)
        } else {
          rs.pipe(source)
        }
      }
    }

    if (this.#writeComplete) {
      doRead()
    } else {
      this.once('_write_complete', doRead)
      // the failure is emitted as 'error' next; release the pipe first
      this.once('_write_failed', cleanup)
    }

    return destination
  }

  /**
   * Synchronously tear down the active pipe. Call it in error/timeout handlers
   * before destroying the destination, since destination.destroy() emits
   * 'close' on a later tick. No-op if idle. See haraka/message-stream#22.
   */
  unpipe() {
    if (this.#activeCleanup) this.#activeCleanup()
  }

  pause() {
    this.#currentSource?.pause()
  }

  resume() {
    this.#currentSource?.resume()
  }

  /** Removes the spool file. */
  destroy() {
    this.#destroyed = true
    if (!this.#writeComplete && !this.#writeError) {
      // the message is discarded, so its write can never complete
      const err = Object.assign(
        new Error('MessageStream destroyed before the write completed'),
        {
          code: 'ERR_STREAM_DESTROYED',
        },
      )
      const cancel = this.#activeCleanup
      const forwards = this.#activeForwardsErrors
      cancel?.(err)
      this.#failWrite(err)
      // a plain pipe's destination is the caller's, so report it here instead
      if (cancel && !forwards) this.#emitWriteError(err)
    }
    if (this.#openPending || !this.#fd) return
    this.#fd = null
    // unlike fs.close(), the WriteStream waits for an in-flight write to finish
    this.#ws.once('close', () => fs.unlink(this.#filename, () => {}))
    this.#ws.destroy()
  }

  /**
   * @param {PipeOptions | null} [options]
   * @returns {Promise<Buffer>} rejects on a read error, when unpipe() cancels it, or while another pipe is active
   * @throws {TypeError} when passed a callback
   */
  get_data(options = {}) {
    if (typeof options === 'function' || arguments.length > 1) {
      throw new TypeError('get_data() takes no callback; await it')
    }
    return new Promise((resolve, reject) => {
      /** @type {Buffer[]} */
      const chunks = []
      const onError = (/** @type {Error} */ err) => {
        this.removeListener('error', onError)
        reject(err)
      }
      const collector = new Writable({
        write(chunk, _enc, done) {
          chunks.push(chunk)
          done()
        },
        final: (done) => {
          this.removeListener('error', onError)
          resolve(Buffer.concat(chunks))
          done()
        },
      })
      // the collector is ours, so it always ends
      this.pipe(collector, { ...options, end: true })
      this.once('error', onError)
      // unpipe() tears the pipe down without ending the collector
      const teardown = this.#activeCleanup
      this.#activeCleanup = (/** @type {Error} */ err) => {
        teardown?.()
        onError(err ?? cancelled('get_data()'))
      }
      this.#activeForwardsErrors = true
    })
  }

  /**
   * @param {PipeOptions | null} [options]
   * @returns {AsyncIterableIterator<Buffer>}
   */
  [Symbol.asyncIterator](options = {}) {
    const pass = new PassThrough()
    // the iterator only listens from its first next(); until then an error
    // would be unhandled. It still sees the error through pass.errored.
    pass.on('error', () => {})
    this.pipe(pass, { ...options, end: true })
    // the iterator is the only consumer, so it gets read errors and cancellation
    const onError = (/** @type {Error} */ err) => pass.destroy(err)
    this.once('error', onError)
    // once its pipe has written everything, later pipes' errors aren't this iterator's
    const release = () => this.removeListener('error', onError)
    pass.once('finish', release)
    pass.once('close', release)
    const teardown = this.#activeCleanup
    this.#activeCleanup = (/** @type {Error} */ err) => {
      teardown?.()
      pass.destroy(err ?? cancelled('iteration'))
    }
    this.#activeForwardsErrors = true
    return pass[Symbol.asyncIterator]()
  }
}

// CommonJS callers get the class itself, and read ChunkEmitter off it as in 2.x
MessageStream.ChunkEmitter = ChunkEmitter

export default MessageStream
export { MessageStream as 'module.exports', ChunkEmitter }
