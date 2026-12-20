#!/usr/bin/env node
/**
 * Upload a video (and its poster) to Cloudflare R2 and register it in src/videos.json.
 *
 *   npm run video:upload "--" ./clip.mp4 my-video --title "My video"
 *
 * Note: quote the "--" in Windows PowerShell, otherwise PowerShell drops it and
 * npm eats the flags. Calling node directly also works:
 *   node --env-file-if-exists=.env scripts/upload-video.mjs ./clip.mp4 my-video --title "My video"
 *
 * The video never enters git history. It is stored in R2, and the repo only
 * stores the public URLs (a few bytes) in src/videos.json. R2 has zero egress
 * fees, so playback does not get expensive.
 *
 * Required environment (can live in a .env file next to package.json):
 *   R2_ACCOUNT_ID         Cloudflare account id
 *   R2_ACCESS_KEY_ID      R2 API token access key id
 *   R2_SECRET_ACCESS_KEY  R2 API token secret
 *   R2_BUCKET             bucket name, e.g. matumaka-videos
 *   R2_PUBLIC_URL         public base URL, e.g. https://media.matumaka.com
 *
 * Setup:
 *   1. Cloudflare dashboard -> R2 -> create a bucket.
 *   2. Bucket -> Settings -> Public access -> enable r2.dev or connect a custom
 *      domain, and copy that URL into R2_PUBLIC_URL.
 *   3. R2 -> Manage API tokens -> create a token with Object Read & Write.
 */
import { createReadStream, existsSync, statSync, rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash, createHmac } from 'node:crypto'
import { basename, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'
import { parseArgs } from 'node:util'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ACCOUNT_ID = process.env.R2_ACCOUNT_ID
const ACCESS_KEY = process.env.R2_ACCESS_KEY_ID
const SECRET_KEY = process.env.R2_SECRET_ACCESS_KEY
const BUCKET = process.env.R2_BUCKET
const PUBLIC_URL = (process.env.R2_PUBLIC_URL || '').replace(/\/+$/, '')
// R2_ENDPOINT is only needed for non-standard/S3-compatible endpoints.
const ENDPOINT = (process.env.R2_ENDPOINT || (ACCOUNT_ID ? `https://${ACCOUNT_ID}.r2.cloudflarestorage.com` : '')).replace(/\/+$/, '')
const ENDPOINT_URL = ENDPOINT ? new URL(ENDPOINT) : null
// `host` includes the port (used in the signature); the request needs them separately.
const HOST = ENDPOINT_URL ? ENDPOINT_URL.host : null
const HOSTNAME = ENDPOINT_URL ? ENDPOINT_URL.hostname : null
const PORT = ENDPOINT_URL?.port || undefined
const sendRequest = ENDPOINT_URL?.protocol === 'http:' ? httpRequest : httpsRequest
const REGION = 'auto'

const MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mkv': 'video/x-matroska',
}
const POSTER_MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }

const help = `
Usage: npm run video:upload "--" <file> <video-id> [options]
   or: node --env-file-if-exists=.env scripts/upload-video.mjs <file> <video-id> [options]

  <video-id>       Used in the URL: https://www.matumaka.com/video/<video-id>
                   Letters, numbers, dashes and underscores only.

Options:
  --title <text>        Title shown on the video page (default: from the id)
  --description <text>  Short description shown under the title
  --poster <file>       Custom poster image (default: frame grabbed with ffmpeg)
  --skip-poster         Do not generate/upload a poster image
  --skip-optimize       Upload the file as-is (default: MP4 remux with faststart)
  -h, --help            Show this help

  (Quote "--" in Windows PowerShell, otherwise it is stripped and npm eats the flags.)

Environment (put these in .env, or export them):
  R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_PUBLIC_URL
`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    title: { type: 'string' },
    description: { type: 'string' },
    poster: { type: 'string' },
    'skip-poster': { type: 'boolean' },
    'skip-optimize': { type: 'boolean' },
    // Accepted only when calling the script directly with node:
    'no-poster': { type: 'boolean' },
    'no-optimize': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
})

if (values.help) {
  console.log(help.trim())
  process.exit(0)
}

const [fileArg, id] = positionals
if (!fileArg || !id) fail(help.trim())
if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) {
  fail(`Invalid video id "${id}". Use letters, numbers, dashes and underscores.`)
}

const missing = [
  ['R2_ACCOUNT_ID', ACCOUNT_ID || process.env.R2_ENDPOINT],
  ['R2_ACCESS_KEY_ID', ACCESS_KEY],
  ['R2_SECRET_ACCESS_KEY', SECRET_KEY],
  ['R2_BUCKET', BUCKET],
  ['R2_PUBLIC_URL', PUBLIC_URL],
].filter(([, value]) => !value).map(([name]) => name)

if (missing.length) {
  fail(
    `Missing R2 configuration: ${missing.join(', ')}\n\n` +
    'Create a .env file next to package.json with:\n\n' +
    '  R2_ACCOUNT_ID=...\n' +
    '  R2_ACCESS_KEY_ID=...\n' +
    '  R2_SECRET_ACCESS_KEY=...\n' +
    '  R2_BUCKET=...\n' +
    '  R2_PUBLIC_URL=https://media.matumaka.com\n\n' +
    'API tokens: Cloudflare dashboard -> R2 -> Manage API tokens -> Object Read & Write.'
  )
}

if (!process.env.R2_ENDPOINT && !/^[0-9a-f]{32}$/i.test(ACCOUNT_ID || '')) {
  fail(
    'R2_ACCOUNT_ID does not look like a Cloudflare account ID.\n\n' +
    'It is the 32-character hex string on the R2 overview page (right sidebar),\n' +
    'not an API token like "cfat_..." (tokens are secrets, never put one in this variable).\n\n' +
    'The R2 access key and secret (from R2 -> Manage API Tokens) go in\n' +
    'R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY.'
  )
}

const sourcePath = resolve(process.cwd(), fileArg)
if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
  fail(`File not found: ${sourcePath}`)
}
let uploadPath = sourcePath
const sourceSize = statSync(sourcePath).size
let posterPath = null
const tempFiles = []

function fail(message) {
  console.error(`\n✖ ${message}\n`)
  process.exit(1)
}

function mb(bytes) {
  return bytes < 1048576 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / 1048576).toFixed(1)} MB`
}

function hasFfmpeg() {
  return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0
}

function titleFromId(value) {
  return value.replace(/[-_]+/g, ' ').replace(/^\w/, c => c.toUpperCase())
}

// Local calendar date, so late-evening uploads don't show yesterday's date.
function localDate() {
  const now = new Date()
  const pad = n => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    let size = 0
    const stream = createReadStream(file)
    stream.on('data', chunk => { hash.update(chunk); size += chunk.length })
    stream.on('error', reject)
    stream.on('end', () => resolve({ sha256: hash.digest('hex'), size }))
  })
}

const sha256 = data => createHash('sha256').update(data).digest('hex')
const hmac = (key, data) => createHmac('sha256', key).update(data).digest()
const encodeSegment = segment => encodeURIComponent(segment).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

function sign({ method, path, amzDate, payloadHash }) {
  const dateStamp = amzDate.slice(0, 8)
  const scope = `${dateStamp}/${REGION}/s3/aws4_request`
  const canonicalHeaders =
    `host:${HOST}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = [
    method,
    path,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256(canonicalRequest),
  ].join('\n')
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${SECRET_KEY}`, dateStamp), REGION), 's3'), 'aws4_request')
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
  return `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
}

function putObject({ key, file, size, contentType, payloadHash }) {
  const path = '/' + [BUCKET, ...key.split('/')].map(encodeSegment).join('/')
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
  const authorization = sign({ method: 'PUT', path, amzDate, payloadHash })

  return new Promise((resolve, reject) => {
    const req = sendRequest(
      {
        host: HOSTNAME,
        port: PORT,
        path,
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'x-amz-content-sha256': payloadHash,
          'x-amz-date': amzDate,
          'Content-Length': String(size),
          'Content-Type': contentType,
          'Cache-Control': 'public, max-age=31536000, immutable',
          'Content-Disposition': 'inline',
        },
      },
      res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve()
          else reject(new Error(`R2 upload failed (${res.statusCode}): ${body.slice(0, 600)}`))
        })
      }
    )
    req.on('error', reject)

    let sent = 0
    let lastPrint = 0
    const stream = createReadStream(file)
    stream.on('error', reject)
    stream.on('data', chunk => {
      sent += chunk.length
      const now = Date.now()
      if (now - lastPrint > 400 && sent < size) {
        lastPrint = now
        process.stdout.write(`\r  ${mb(sent)} / ${mb(size)} (${Math.round(sent / size * 100)}%)   `)
      }
    })
    stream.on('end', () => {
      process.stdout.write(`\r  ${mb(size)} / ${mb(size)} (100%)   \n`)
    })
    stream.pipe(req)
  })
}

async function verifyPublic(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(10000) })
    if (!res.ok) return `returned HTTP ${res.status}`
    if (!String(res.headers.get('content-type') || '').startsWith('video/')) {
      return `returned content-type "${res.headers.get('content-type')}"`
    }
    return null
  } catch (error) {
    return error.message
  }
}

console.log(`\nVideo: ${basename(sourcePath)} (${mb(sourceSize)}) -> id "${id}"`)

if (hasFfmpeg()) {
  const ext = extname(sourcePath).toLowerCase()
  if (!values['skip-optimize'] && !values['no-optimize'] && ['.mp4', '.mov', '.m4v'].includes(ext)) {
    // "faststart" moves the MP4 index to the beginning so browsers can stream
    // immediately instead of downloading the whole file first. Streams are copied.
    const optimized = join(tmpdir(), `matumaka-${id}-${Date.now()}.mp4`)
    tempFiles.push(optimized)
    console.log('Optimizing for web playback (faststart)...')
    const result = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', sourcePath,
      '-map', '0:v:0', '-map', '0:a?',
      '-c', 'copy', '-movflags', '+faststart',
      optimized,
    ], { stdio: ['ignore', 'ignore', 'inherit'] })
    if (result.status === 0 && existsSync(optimized) && statSync(optimized).size > 0) {
      uploadPath = optimized
      console.log(`  ${mb(sourceSize)} -> ${mb(statSync(optimized).size)} (no quality change)`)
    } else {
      console.warn('  ffmpeg could not remux this file, uploading the original.')
    }
  }

  if (!values['skip-poster'] && !values['no-poster'] && !values.poster) {
    const generated = join(tmpdir(), `matumaka-poster-${id}-${Date.now()}.jpg`)
    tempFiles.push(generated)
    console.log('Generating poster image...')
    const posterArgs = extra => [
      '-hide_banner', '-loglevel', 'error', '-y', ...extra,
      '-i', uploadPath, '-frames:v', '1',
      '-vf', "scale='min(1280,iw)':-2", '-q:v', '3', generated,
    ]
    let ok = spawnSync('ffmpeg', posterArgs(['-ss', '3']), { stdio: ['ignore', 'ignore', 'ignore'] }).status === 0
    if (!ok) ok = spawnSync('ffmpeg', posterArgs(['-ss', '0']), { stdio: ['ignore', 'ignore', 'ignore'] }).status === 0
    if (ok && existsSync(generated)) posterPath = generated
    else console.warn('  Could not generate a poster, continuing without one.')
  }
} else {
  console.warn('ffmpeg not found: uploading as-is without faststart/poster.')
}

if (values.poster) {
  const custom = resolve(process.cwd(), values.poster)
  if (!existsSync(custom)) fail(`Poster not found: ${custom}`)
  if (!POSTER_MIME[extname(custom).toLowerCase()]) fail('Poster must be .jpg, .png or .webp.')
  posterPath = custom
}

const ext = extname(uploadPath).toLowerCase()
const mime = MIME[ext]
if (!mime) fail(`Unsupported video extension "${ext}". Use mp4, webm, mov or m4v.`)

try {
  console.log('\nHashing...')
  const videoHash = await sha256File(uploadPath)
  const videoKey = `videos/${id}-${videoHash.sha256.slice(0, 10)}${ext}`
  const videoUrl = `${PUBLIC_URL}/${videoKey}`

  console.log(`Uploading ${videoKey} to R2...`)
  await putObject({
    key: videoKey,
    file: uploadPath,
    size: videoHash.size,
    contentType: mime,
    payloadHash: videoHash.sha256,
  })

  let posterUrl
  if (posterPath) {
    const posterExt = extname(posterPath).toLowerCase()
    const posterHash = await sha256File(posterPath)
    const posterKey = `videos/${id}-${posterHash.sha256.slice(0, 10)}${posterExt}`
    console.log(`Uploading ${posterKey} to R2...`)
    await putObject({
      key: posterKey,
      file: posterPath,
      size: posterHash.size,
      contentType: POSTER_MIME[posterExt],
      payloadHash: posterHash.sha256,
    })
    posterUrl = `${PUBLIC_URL}/${posterKey}`
  }

  const jsonPath = join(ROOT, 'src', 'videos.json')
  const videos = JSON.parse(await readFile(jsonPath, 'utf8'))
  const entry = {
    id,
    title: values.title || titleFromId(id),
    description: values.description,
    src: videoUrl,
    mime,
    size: videoHash.size,
    poster: posterUrl,
    uploadedAt: localDate(),
  }
  for (const key of Object.keys(entry)) if (entry[key] === undefined) delete entry[key]

  const index = videos.findIndex(v => v.id === id)
  if (index >= 0) videos[index] = { ...videos[index], ...entry }
  else videos.push(entry)

  await writeFile(jsonPath, JSON.stringify(videos, null, 2) + '\n')

  console.log(`\n✔ Uploaded ${mb(videoHash.size)}`)
  console.log(`  ${videoUrl}`)
  console.log(`  https://www.matumaka.com/video/${id}`)

  const problem = await verifyPublic(videoUrl)
  if (problem) {
    console.warn(
      `\n⚠ The public URL is not serving the video yet (${problem}).\n` +
      '  Enable public access for the bucket in Cloudflare (r2.dev or a custom domain)\n' +
      '  and make sure R2_PUBLIC_URL points at it.'
    )
  }

  console.log('\nNext: commit and push the mapping (the video itself is not in git):')
  console.log('  git add src/videos.json')
  console.log(`  git commit -m "Add video: ${id}"`)
  console.log('  git push\n')
} catch (error) {
  fail(error.message)
} finally {
  for (const file of tempFiles) {
    try { rmSync(file, { force: true }) } catch {}
  }
}
