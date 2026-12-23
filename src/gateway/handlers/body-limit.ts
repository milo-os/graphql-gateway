import type { IncomingMessage, ServerResponse } from 'node:http'
import { sendJson } from '@/gateway/utils'
import { log } from '@/shared/utils'

/** Sent instead of a GraphQL response when a request body is over the limit. */
export const bodyTooLarge = (maxBytes: number) => ({
  errors: [
    {
      message: `Request body is larger than the ${maxBytes}-byte limit`,
      extensions: { code: 'PAYLOAD_TOO_LARGE', http: { status: 413 } },
    },
  ],
})

const reject = (req: IncomingMessage, res: ServerResponse, maxBytes: number, seen: number) => {
  log.warn('GraphQL request body over limit', { maxBytes, seen })
  // Stop reading the rest of an oversized body: close the connection once
  // the 413 is written instead of draining whatever the client still sends.
  res.setHeader('Connection', 'close')
  res.once('finish', () => req.destroy())
  sendJson(res, 413, bodyTooLarge(maxBytes))
}

/**
 * Reads the request body, refusing anything over maxBytes with a 413. A
 * declared Content-Length over the limit is refused before reading; a chunked
 * body is counted as it arrives and refused at the first byte over.
 *
 * On success the bytes are stored on `req.body`, which the Hive Gateway's
 * Node adapter uses in place of the already-consumed stream. Returns false
 * when a response has already been sent, or when the client went away
 * before the body ended and there is nobody left to answer.
 */
export const readBodyWithin = async (
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
  maxBytes: number
): Promise<boolean> => {
  if (req.method === 'GET' || req.method === 'HEAD') return true

  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    reject(req, res, maxBytes, declared)
    return false
  }

  const chunks: Buffer[] = []
  let seen = 0
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      seen += chunk.length
      if (seen > maxBytes) {
        reject(req, res, maxBytes, seen)
        return false
      }
      chunks.push(chunk)
    }
  } catch (error) {
    // The client closed the connection mid-body. That is routine, not a
    // gateway fault, so it is logged quietly rather than thrown.
    log.debug('GraphQL request body aborted', {
      error: error instanceof Error ? error.message : String(error),
      seen,
    })
    res.destroy()
    return false
  }
  req.body = Buffer.concat(chunks, seen)
  return true
}
