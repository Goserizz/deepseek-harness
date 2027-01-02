// Restore the official signed macOS helper into an unsigned fork build after npm signature and source-digest checks.
import assert from 'node:assert/strict'
import { createHash, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const root = resolve(process.argv[2] ?? process.cwd())
const pkg = JSON.parse(readFileSync(join(root,'package.json'),'utf8'))
const provider = '@deepseek-ai/dsh-cua-macos'
const version = pkg.version
const source = join(root,'packages/computer-use/cua-macos')
const mods = join(root,'scripts/cua-helper')
const { cuaHelperSourceDigest } = await import(pathToFileURL(join(mods,'build-inputs.ts')).href)
const { verifyCuaHelperTarball } = await import(pathToFileURL(join(mods,'verify-tarball.ts')).href)
const { CUA_ARCHITECTURES, stageCuaHelperPayload, verifyCuaHelperPayload, readCuaApplication } = await import(pathToFileURL(join(mods,'payload.ts')).href)
const { verifyMacOSNotarizedApplication, verifyMacOSRuntimeCode } = await import(pathToFileURL(join(root,'apps/desktop/scripts/verify-macos-signature.mjs')).href)
const expected = { sourceDigest: cuaHelperSourceDigest(root), architectures: CUA_ARCHITECTURES }
const identity = { signingIdentity: 'Hangzhou DeepSeek Artificial Intelligence Co., Ltd (NAN929V4UM)', teamId: 'NAN929V4UM' }
const keyId = 'SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U'
const cache = join(process.env.RUNNER_TEMP ?? tmpdir(),'dsh-fork-cua',version)
const registry = 'https://registry.npmjs.org/'
mkdirSync(cache,{recursive:true})
function cached(name,url) {
  const file = join(cache,name)
  if (!existsSync(file)) {
    let lastError
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        rmSync(file,{force:true})
        execFileSync('/usr/bin/curl',['-q','--proto','=https','-fsSL','--remove-on-error','--retry','3','--retry-connrefused','--max-time','120',url,'-o',file])
        lastError = undefined
        break
      } catch (error) {
        lastError = error
        rmSync(file,{force:true})
        if (attempt < 5) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1500*attempt)
      }
    }
    if (lastError) throw lastError
  }
  return file
}
const manifest = JSON.parse(readFileSync(cached('manifest.json',registry+'@deepseek-ai%2Fdsh-cua-macos/'+encodeURIComponent(version)),'utf8'))
const keys = JSON.parse(readFileSync(cached('keys.json',registry+'-/npm/v1/keys'),'utf8')).keys
assert.equal(manifest.name,provider)
assert.equal(manifest.version,version)
const integrity = manifest.dist.integrity
const key = Buffer.from(keys.find(k=>k.keyid===keyId).key,'base64')
assert.equal(createHash('sha256').update(key).digest('base64'),'+xkKRiEjRDUAy822UZYj5xeenzjYStTpNity0raLYsE=')
assert.ok(manifest.dist.signatures.some(s=>s.keyid===keyId && verify('sha256',Buffer.from(`${provider}@${version}:${integrity}`),{key,format:'der',type:'spki'},Buffer.from(s.sig,'base64'))),'npm registry signature')
const archive = cached('provider.tgz',manifest.dist.tarball)
assert.equal('sha512-'+createHash('sha512').update(readFileSync(archive)).digest('base64'),integrity)
await verifyCuaHelperTarball(archive,expected)
const scratch = mkdtempSync('/private/tmp/dsh-fork-cua-')
try {
  execFileSync('tar',['-xzf',archive,'-C',scratch,'--strip-components=1','package/native/bin','package/cua-helper.json'])
  const metadata = verifyCuaHelperPayload(scratch,expected)
  assert.equal(metadata.version,version)
  assert.equal(metadata.teamId,identity.teamId)
  for(const {architecture,bundle} of metadata.applications) {
    const app = join(scratch,'native/bin','darwin-'+architecture,bundle,'DSH Computer Use.app')
    verifyMacOSNotarizedApplication(app,identity)
    for(const file of ['Contents/MacOS/dsh-cua-native','Contents/Helpers/dsh-app-cast-helper']) {
      verifyMacOSRuntimeCode(join(app,file),identity)
      assert.equal(execFileSync('lipo',['-archs',join(app,file)],{encoding:'utf8'}).trim(),architecture==='arm64'?'arm64':'x86_64')
    }
    console.log('Verified official notarized CUA helper',identity.teamId,architecture,bundle)
  }
  console.log('CUA source digest',expected.sourceDigest,'and npm integrity verified; staging source payload')
  stageCuaHelperPayload(scratch,source,expected)
  assert.deepEqual(verifyCuaHelperPayload(source,expected),metadata)
  for(const {architecture,bundle} of metadata.applications) assert.equal(readCuaApplication(join(source,'native/bin','darwin-'+architecture)).bundle,bundle)
} finally {
  if (realpathSync(scratch)===scratch && scratch.startsWith('/private/tmp/dsh-fork-cua-')) rmSync(scratch,{recursive:true})
}
console.log('Official CUA helper staged in',source)
