import assert from 'node:assert'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'

import { ChunkEmitter } from '../index.js'

describe('chunk-emitter', function () {
  it('end(cb) throws a TypeError', () => {
    assert.throws(() => new ChunkEmitter().end(() => {}), TypeError)
  })

  it('emits all unbuffered bytes', async () => {
    const msgPath = path.join(
      import.meta.dirname,
      'fixtures',
      'haraka-icon-attach.eml',
    )
    const eml = fs.readFileSync(msgPath, 'utf8')

    let written = 0

    const ce = new ChunkEmitter()

    const dataPromise = new Promise((resolve) => {
      ce.on('data', (chunk) => {
        written += chunk.length
        if (written === eml.length) {
          resolve(written)
        }
      })
    })

    ce.fill(eml)
    ce.end()

    const total = await dataPromise
    assert.equal(total, eml.length)
  })

  it('emits all bigger than buffer bytes', async () => {
    const msgPath = path.join(
      import.meta.dirname,
      'fixtures',
      'haraka-tarball-attach.eml',
    )
    const eml = fs.readFileSync(msgPath, 'utf8')

    let written = 0

    const ce = new ChunkEmitter()

    const dataPromise = new Promise((resolve) => {
      ce.on('data', (chunk) => {
        written += chunk.length
        if (written === eml.length) {
          resolve(written)
        }
      })
    })

    ce.fill(eml)
    ce.end()

    const total = await dataPromise
    assert.equal(total, eml.length)
  })
})
