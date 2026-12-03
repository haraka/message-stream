import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)

describe('package entry', () => {
  it('import() default-exports MessageStream, with ChunkEmitter named', async () => {
    const { default: MessageStream, ChunkEmitter } =
      await import('@haraka/message-stream')
    const ms = new MessageStream({ main: {} }, 'pkg-test')
    ms.add_line('Subject: hi\r\n')
    await ms.add_line_end()
    assert.equal((await ms.get_data()).toString(), 'Subject: hi\r\n')
    assert.equal(typeof ChunkEmitter, 'function')
  })

  it('require() returns the class, with ChunkEmitter on it', async () => {
    const MessageStream = require('@haraka/message-stream')
    const esm = await import('@haraka/message-stream')
    assert.equal(MessageStream, esm.default)
    assert.equal(MessageStream.ChunkEmitter, esm.ChunkEmitter)
  })

  it('rejects deep imports', async () => {
    await assert.rejects(
      import('@haraka/message-stream/lib/chunk-emitter.js'),
      {
        code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
      },
    )
    assert.throws(
      () => require('@haraka/message-stream/lib/chunk-emitter.js'),
      {
        code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
      },
    )
  })
})
