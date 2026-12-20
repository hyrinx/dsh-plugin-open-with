import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { IconCache } from '../src/icons.ts'

const PNG_1 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('icon-v1')])
const PNG_2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('icon-v2')])

function recordingLogger() {
  const lines: string[] = []
  return {
    lines,
    logger: {
      info: (message: string, extra?: unknown) => { lines.push(`${message} ${JSON.stringify(extra)}`) },
      warn: (message: string, extra?: unknown) => { lines.push(`${message} ${JSON.stringify(extra)}`) },
    },
  }
}

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-open-with-icons-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const executable = join(root, 'app.exe')
  await writeFile(executable, 'version-one')
  return { root, executable, cacheDir: join(root, 'profile', 'open-with', 'icons') }
}

test('extracts once, then serves later requests and a fresh process from disk', async (t) => {
  const { executable, cacheDir } = await fixture(t)
  let extracted = 0
  const firstLog = recordingLogger()
  const first = new IconCache({
    cacheDir,
    extract: async () => { extracted += 1; return PNG_1 },
    logger: firstLog.logger,
  })

  assert.deepEqual(await first.get(executable), PNG_1)
  assert.deepEqual(await first.get(executable.toUpperCase()), PNG_1, 'path casing shares the in-process entry')
  assert.equal(extracted, 1)
  assert.equal((await readdir(cacheDir)).filter(name => name.endsWith('.png')).length, 1)
  assert.ok(firstLog.lines.some(line => line.startsWith('icon cache miss')))
  assert.ok(firstLog.lines.some(line => line.startsWith('icon cached')))

  let extractedAfterRestart = 0
  const secondLog = recordingLogger()
  const afterRestart = new IconCache({
    cacheDir,
    extract: async () => { extractedAfterRestart += 1; return PNG_2 },
    logger: secondLog.logger,
  })
  assert.deepEqual(await afterRestart.get(executable), PNG_1)
  assert.equal(extractedAfterRestart, 0)
  assert.ok(secondLog.lines.some(line => line.startsWith('icon cache hit')))
})

test('an updated executable selects and stores a new version, then prunes the old one', async (t) => {
  const { executable, cacheDir } = await fixture(t)
  const first = new IconCache({ cacheDir, extract: async () => PNG_1 })
  assert.deepEqual(await first.get(executable), PNG_1)
  const before = (await readdir(cacheDir)).filter(name => name.endsWith('.png'))
  assert.equal(before.length, 1)

  await writeFile(executable, 'version-two-is-different')
  const future = new Date(Date.now() + 5_000)
  await utimes(executable, future, future)

  let extracted = 0
  const afterUpdate = new IconCache({
    cacheDir,
    extract: async () => { extracted += 1; return PNG_2 },
  })
  assert.deepEqual(await afterUpdate.get(executable), PNG_2)
  assert.equal(extracted, 1)
  const after = (await readdir(cacheDir)).filter(name => name.endsWith('.png'))
  assert.equal(after.length, 1)
  assert.notEqual(after[0], before[0])
  assert.deepEqual(await new IconCache({ cacheDir, extract: async () => PNG_1 }).get(executable), PNG_2)
})

test('a corrupt entry is discarded and repaired by extraction', async (t) => {
  const { executable, cacheDir } = await fixture(t)
  await new IconCache({ cacheDir, extract: async () => PNG_1 }).get(executable)
  const [entry] = (await readdir(cacheDir)).filter(name => name.endsWith('.png'))
  const cachePath = join(cacheDir, entry)
  await writeFile(cachePath, 'not a PNG')

  let extracted = 0
  const log = recordingLogger()
  const cache = new IconCache({
    cacheDir,
    extract: async () => { extracted += 1; return PNG_2 },
    logger: log.logger,
  })
  assert.deepEqual(await cache.get(executable), PNG_2)
  assert.equal(extracted, 1)
  assert.deepEqual(await readFile(cachePath), PNG_2)
  assert.ok(log.lines.some(line => line.startsWith('icon cache entry invalid')))
})

test('concurrent requests share one extraction and a null result is not persisted', async (t) => {
  const { root, executable, cacheDir } = await fixture(t)
  let extracted = 0
  const cache = new IconCache({
    cacheDir,
    extract: async () => {
      extracted += 1
      await new Promise(resolve => setTimeout(resolve, 20))
      return PNG_1
    },
  })
  const results = await Promise.all([cache.get(executable), cache.get(executable)])
  assert.equal(extracted, 1)
  assert.deepEqual(results, [PNG_1, PNG_1])

  const missing = join(root, 'no-icon.exe')
  await writeFile(missing, 'exists but has no extractable icon')
  let failedExtractions = 0
  const failedCache = new IconCache({
    cacheDir,
    extract: async () => { failedExtractions += 1; return null },
  })
  assert.equal(await failedCache.get(missing), null)
  assert.equal(await failedCache.get(missing), null)
  assert.equal(failedExtractions, 1)
  assert.equal((await readdir(cacheDir)).filter(name => name.endsWith('.png')).length, 1)

  // A new process retries a prior extraction failure, because null was never written.
  const restarted = new IconCache({
    cacheDir,
    extract: async () => { failedExtractions += 1; return PNG_2 },
  })
  assert.deepEqual(await restarted.get(missing), PNG_2)
  assert.equal(failedExtractions, 2)
})

test('a cache write failure is logged but does not lose the freshly extracted icon', async (t) => {
  const { root, executable } = await fixture(t)
  const unwritableCacheDir = join(root, 'cache-is-a-file')
  await writeFile(unwritableCacheDir, 'not a directory')
  let extracted = 0
  const log = recordingLogger()
  const cache = new IconCache({
    cacheDir: unwritableCacheDir,
    extract: async () => { extracted += 1; return PNG_1 },
    logger: log.logger,
  })
  assert.deepEqual(await cache.get(executable), PNG_1)
  assert.deepEqual(await cache.get(executable), PNG_1)
  assert.equal(extracted, 1)
  assert.ok(log.lines.some(line => line.startsWith('icon cache write failed')))
})

test('a non-PNG extraction result is returned but never written to the cache', async (t) => {
  const { executable, cacheDir } = await fixture(t)
  const raw = Buffer.from('not png bytes')
  let extracted = 0
  const cache = new IconCache({
    cacheDir,
    extract: async () => { extracted += 1; return raw },
  })
  assert.deepEqual(await cache.get(executable), raw)
  assert.equal(extracted, 1)
  await assert.rejects(readdir(cacheDir), { code: 'ENOENT' }, 'no cache directory should be created for non-PNG output')
})
