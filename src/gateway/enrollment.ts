import { createHash, createHmac, randomBytes } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { failure, isRecord, jsonReply, readJsonBody } from '../center/http.ts'
import { readPrivateOrigin, reportAddress } from '../options.ts'
import { protectedSubdirectory } from '../state/retention.ts'
import { readStateJson, writeStateJson } from '../state/store.ts'
import { ingestPaths, readDigest, readRevision } from '../sync/protocol.ts'
import { requestDirect } from './direct.ts'

function digest(value: string): string {
  return createHash('sha256').update(value, 'ascii').digest('hex')
}

export function createSourceEnrollment(hostDirectory: string, connect = requestDirect) {
  let active = false
  return async function enroll(request: Request, preview = false): Promise<Response> {
    const body = await readJsonBody(request, 2048)
    if (body instanceof Response) return body
    const code = isRecord(body.value) ? body.value.code : undefined
    if (typeof code !== 'string' || code.length > 1024 || !/^muh1\.[\w-]+$/u.test(code)) {
      return failure(400, 'enrollment_invalid')
    }
    let payload: unknown
    try {
      const encoded = code.slice(5)
      const decoded = Buffer.from(encoded, 'base64url')
      if (decoded.toString('base64url') !== encoded) return failure(400, 'enrollment_invalid')
      payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded))
    } catch {
      return failure(400, 'enrollment_invalid')
    }
    const data = isRecord(payload) ? payload : {}
    const centerId = readRevision(data.centerId)
    const sourceId = readRevision(data.sourceId)
    const invitation = readDigest(data.invitation)
    const origin = readPrivateOrigin(data.centerUrl)
    if (!centerId || !sourceId || !invitation || !origin) return failure(400, 'enrollment_invalid')
    if (preview) return jsonReply({ centerAddress: reportAddress(origin) })
    if (active) return failure(409, 'enrollment_busy')
    active = true
    try {
      const state = (await protectedSubdirectory(await realpath(hostDirectory), 'magpie-usage-hub'))!
      const directory = (await protectedSubdirectory(state, 'credentials'))!
      const saved = await readStateJson(directory, 'pairing-seed.json')
      const seed = saved === undefined ? randomBytes(32).toString('hex') : isRecord(saved) && readDigest(saved.seed)
      if (!seed) return failure(503, 'enrollment_storage_unavailable')
      if (saved === undefined) await writeStateJson(directory, 'pairing-seed.json', { seed })
      // Reconstruct the same credential after an interrupted pairing or save.
      const token = createHmac('sha256', Buffer.from(seed, 'hex')).update(code, 'ascii').digest('hex')
      const enrollmentFile = `${digest(code)}.json`
      let response: Response
      try {
        response = await connect(new URL(ingestPaths.enrollment, origin), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ centerId, sourceId, invitation, reportDigest: digest(token) }),
        }, AbortSignal.timeout(8000))
      } catch {
        return failure(502, 'enrollment_center_unreachable')
      }
      void response.body?.cancel().catch(() => {})
      if (response.status === 401) return failure(400, 'enrollment_expired')
      if (response.status === 403) return failure(403, 'enrollment_forbidden')
      if (response.status !== 204) return failure(502, 'enrollment_center_unreachable')
      await writeStateJson(directory, enrollmentFile, { version: 1, centerUrl: origin.href, centerId, sourceId, token })
      return jsonReply({ enrollmentFile })
    } catch {
      return failure(503, 'enrollment_storage_unavailable')
    } finally {
      active = false
    }
  }
}
