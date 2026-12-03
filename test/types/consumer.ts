import { PassThrough } from 'node:stream'

import MessageStream, { ChunkEmitter } from '@haraka/message-stream'
import type { PipeOptions } from '@haraka/message-stream'

const ms = new MessageStream(
  { main: { spool_after: -1, spool_dir: '/tmp' } },
  'uuid',
  ['Subject: hi\r\n'],
)
ms.add_line('Subject: hi\r\n')
ms.add_line(Buffer.from('\r\n'))
await ms.add_line_end()

const opts: PipeOptions = {
  line_endings: '\n',
  dot_stuffed: false,
  ending_dot: true,
}
const data: Buffer = await ms.get_data(opts)
const dest: PassThrough = ms.pipe(new PassThrough(), { skip_headers: true })
ms.unpipe()
ms.pipe(new PassThrough(), null)
ms.unpipe()
const viaNull: Promise<Buffer> = ms.get_data(null)
for await (const chunk of ms) {
  const b: Buffer = chunk
  void b
}
for await (const chunk of ms[Symbol.asyncIterator]({ line_endings: '\n' })) {
  const b: Buffer = chunk
  void b
}
const bodyStart: number = ms.idx.body.start
ms.destroy()

const ce = new ChunkEmitter(1024)
ce.fill('line\r\n')
const emitted: boolean = ce.end()
const viaClass: typeof ChunkEmitter = MessageStream.ChunkEmitter

// @ts-expect-error add_line_end takes no callback
ms.add_line_end(() => {})
// @ts-expect-error get_data takes no callback
ms.get_data(() => {})
// @ts-expect-error line_endings is '\r\n' or '\n'
ms.get_data({ line_endings: '\r' })
// @ts-expect-error the message id is required
new MessageStream({})

export type Unused = [
  typeof viaNull,
  typeof data,
  typeof dest,
  typeof bodyStart,
  typeof emitted,
  typeof viaClass,
]
