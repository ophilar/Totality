import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { getLoggingService } from '../../src/main/services/LoggingService'

it('redacts synthetic credential patterns from actual captured logs and text export', async () => {
  const service = getLoggingService()
  const directory = await mkdtemp(join(tmpdir(), 'totality-log-redaction-'))
  // Deliberately synthetic credential-shaped test values; no actual credentials or provider access.
  const plex = 'TESTONLYPLEXTOKEN0123456789'
  const api = 'TESTONLYAPIKEY0123456789012'
  const bearer = 'TESTONLYBEARERTOKEN987654321'
  const query = 'TESTONLYQUERYTOKEN987654321'
  const encrypted = 'VEVTVE9OTFlFTkNSWVBURUQ='
  const password = 'TESTONLYDBPASSWORD123456'
  const source = '[LogRedactionRegression]'
  const expectedMessage = 'X-Plex-Token=*** api_key=*** Bearer ***'
  const expectedDetails = 'https://example.invalid/media?token=*** ENC:*** mysql://***:***@example.invalid/db'
  try {
    service.clearLogs()
    service.info(source,
      `X-Plex-Token=${plex} api_key=${api} Bearer ${bearer}`,
      `https://example.invalid/media?token=${query} ENC:${encrypted} mysql://test-user:${password}@example.invalid/db`)

    const logs = service.getLogs()
    const matching = logs.filter(log => log.source === source)
    // A negative assertion on an empty buffer is not evidence of redaction.
    expect(matching).toHaveLength(1)
    expect(matching[0]).toMatchObject({
      level: 'info', source, message: expectedMessage, details: expectedDetails,
    })
    for (const log of logs) {
      expect(log.message).not.toMatch(/X-Plex-Token=[a-zA-Z0-9]{10,}/)
      expect(log.message).not.toMatch(/api_key=[a-zA-Z0-9]{10,}/)
    }
    const captured = JSON.stringify(matching[0])

    const filename = join(directory, 'export.txt')
    await service.exportLogsAsText(filename)
    const exported = await readFile(filename, 'utf8')
    expect(exported).toContain(source)
    expect(exported).toContain(expectedMessage)
    expect(exported).toContain(expectedDetails)
    for (const raw of [plex, api, bearer, query, encrypted, password]) {
      expect(captured).not.toContain(raw)
      expect(exported).not.toContain(raw)
    }
  } finally {
    service.clearLogs()
    // Remove only this exact disposable directory returned by mkdtemp.
    await rm(directory, { recursive: true, force: true })
  }
})
