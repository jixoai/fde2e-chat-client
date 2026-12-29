/**
 * trade E2EE 独立自测（Node 内置 test runner）：
 *   node --test scripts/trade-*.test.mjs
 *
 * 先把 src/services/trade/crypto.ts 用 tsc 编译到临时目录再导入，避免与 rspack 耦合。
 * 验证：派生确定性（与 golden vectors 逐字节一致）、加解密往返、错误密码失败、
 * 签名可由独立实现（Node crypto.verify + Go 同款 DER 语义）验签、轮换签名。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 编译到仓库内 tmp/（.gitignore 忽略），确保能解析 node_modules 里的 @noble/*
const outDir = path.join(root, 'tmp', 'trade-crypto-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const compile = () => {
  execFileSync(
    path.join(root, 'node_modules', '.bin', 'tsc'),
    [
      '--ignoreConfig',
      path.join(root, 'src/services/trade/crypto.ts'),
      '--outDir',
      outDir,
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      '--target',
      'ESNext',
      '--skipLibCheck',
      '--lib',
      'DOM,DOM.Iterable,ESNext',
    ],
    { cwd: root, stdio: 'inherit' }
  )
}

compile()
const mod = await import(pathToFileURL(path.join(outDir, 'crypto.js')).href)
process.on('exit', () => {
  rmSync(outDir, { recursive: true, force: true })
})

const ACCOUNT_ID = '0ec0a7dc-edde-4197-8cf9-49b29a4aa819'
const PASSWORD = 'trade-pass-123456'

// golden vectors（/private/tmp/trade-e2e/golden-vectors.md，与契约 §6 一致）
const GOLDEN = {
  seed: 'f8cde5f982cd9ff4eab0be61ca3a496ae1c2f87460602d2f720f57dc141f89bc',
  pubEnc: 'BGCTaif76BPi0R_C8Xl3t0bSgloDNfsLYXEfj8hLH4rNT164LXCLmJqwMKRYEi3VtVXVx_SK6VHdSUTqVL4HFWk',
  pubSign: 'BOChMfK8Ax6D5tjQy6UFaDHDdSJIn4J36mOv8b25xuPaCgoF0fnuP28nS8_GzhxTvXPYjLJ0LzXq2MrVPS6xDu8',
  fingerprint: 'Am7z7Be6kD464STaOmwVQA',
  canonical:
    'fde2e-trade-confirm-v1\nintent-1\ntransfer\n0ec0a7dc-edde-4197-8cf9-49b29a4aa819\n11111111-2222-3333-4444-555555555555\n1234\nnonce-abc',
  signature:
    'MEUCIQCw_NTS4yjCCgPOvzY1MDTHWMzNTrzWgNIVjrYWguMttAIgOwqYbCX5_xSJZD6qJhgUXmsMyGzhVh4pfh1LVWnlqfM',
  epk: 'BNZak5d8qj0bCBhS_1ennkZfFmBXcwS66tUF3TpIWJzzUBheiVNy32Ih6joTdVfkc_3bZ1XwW9UHw8Uz_OnJEoU',
  iv: 'MzMzMzMzMzMzMzMz',
  ct: '2POS_dhvaNmowdGmE0O97-P7BoREQvy_hQgskg1wcca44HM',
}

const hex = (bytes) => Buffer.from(bytes).toString('hex')

test('deriveTradeKeys 与 golden vectors 完全一致', async () => {
  const keys = await mod.deriveTradeKeys(ACCOUNT_ID, PASSWORD)
  assert.equal(hex(keys.seed), GOLDEN.seed)
  assert.equal(keys.publicKeyEnc, GOLDEN.pubEnc)
  assert.equal(keys.publicKeySign, GOLDEN.pubSign)
  assert.equal(keys.keyFingerprint, GOLDEN.fingerprint)
  assert.ok(mod.validatePublicKey(keys.publicKeyEnc))
  assert.ok(mod.validatePublicKey(keys.publicKeySign))
})

test('同密码同账号两次派生完全相同；不同密码派生不同公钥', async () => {
  const a = await mod.deriveTradeKeys(ACCOUNT_ID, PASSWORD)
  const b = await mod.deriveTradeKeys(ACCOUNT_ID, PASSWORD)
  assert.equal(a.publicKeyEnc, b.publicKeyEnc)
  assert.equal(a.publicKeySign, b.publicKeySign)
  assert.equal(a.keyFingerprint, b.keyFingerprint)
  const wrong = await mod.deriveTradeKeys(ACCOUNT_ID, 'wrong-password-123')
  assert.notEqual(wrong.publicKeyEnc, a.publicKeyEnc)
  assert.notEqual(wrong.publicKeySign, a.publicKeySign)
})

test('信封加密与 golden vector 一致（固定 ephemeral/iv）', async () => {
  const ephemeralScalar = new Uint8Array(32).fill(0x22)
  const iv = new Uint8Array(12).fill(0x33)
  const envelope = await mod.encryptEnvelope(GOLDEN.pubEnc, { a: 1, note: 'hi' }, { ephemeralScalar, iv })
  assert.equal(envelope.v, 1)
  assert.equal(envelope.alg, 'P256-ECDH-AES-256-GCM')
  assert.equal(envelope.epk, GOLDEN.epk)
  assert.equal(envelope.iv, GOLDEN.iv)
  assert.equal(envelope.ct, GOLDEN.ct)
  assert.ok(mod.parseEnvelope(envelope))
})

test('加解密往返：买家输入与卖家发货', async () => {
  const seller = await mod.deriveTradeKeys(ACCOUNT_ID, PASSWORD)
  const payload = { text: 'hello', nested: { n: 42, list: [1, '二', null] } }
  const envelope = await mod.encryptEnvelope(seller.publicKeyEnc, payload)
  const parsed = mod.parseEnvelope(JSON.parse(JSON.stringify(envelope)))
  const decoded = await mod.decryptEnvelope(seller.encScalar, parsed)
  assert.deepEqual(decoded, payload)
})

test('错误密码解密失败且不泄露明文', async () => {
  const seller = await mod.deriveTradeKeys(ACCOUNT_ID, PASSWORD)
  const wrong = await mod.deriveTradeKeys(ACCOUNT_ID, 'wrong-password-123')
  const envelope = await mod.encryptEnvelope(seller.publicKeyEnc, { secret: 'top' })
  await assert.rejects(
    () => mod.decryptEnvelope(wrong.encScalar, envelope),
    (error) => {
      assert.equal(error.code, 'DECRYPT_FAILED')
      assert.ok(!String(error.message).includes('top'))
      return true
    }
  )
})

test('篡改密文/iv/epk 解密失败；非法信封被拒', async () => {
  const keys = await mod.deriveTradeKeys(ACCOUNT_ID, PASSWORD)
  const envelope = await mod.encryptEnvelope(keys.publicKeyEnc, { x: 1 })
  const ctBytes = Buffer.from(envelope.ct, 'base64url')
  ctBytes[0] ^= 0xff
  await assert.rejects(
    () => mod.decryptEnvelope(keys.encScalar, { ...envelope, ct: ctBytes.toString('base64url') }),
    /交易密码不正确/
  )
  assert.equal(mod.parseEnvelope({ ...envelope, v: 2 }), null)
  assert.equal(mod.parseEnvelope({ ...envelope, epk: 'AAAA' }), null)
  assert.equal(mod.parseEnvelope({ ...envelope, iv: 'AAAA' }), null)
  assert.equal(mod.parseEnvelope('not-an-object'), null)
  assert.equal(mod.validatePublicKey('AAAA'), false)
  assert.equal(mod.validatePublicKey(envelope.epk.slice(0, -2)), false)
})

test('签名与 golden vector 一致；Node crypto.verify 独立验签通过（DER）', async () => {
  const keys = await mod.deriveTradeKeys(ACCOUNT_ID, PASSWORD)
  const signature = mod.signCanonical(keys.signScalar, GOLDEN.canonical)
  assert.equal(signature, GOLDEN.signature)
  // 独立实现：Node 内置 crypto 从原始未压缩点构造 SPKI 公钥并验证 ASN.1 DER 签名
  const pubBytes = Buffer.from(keys.publicKeySign, 'base64url')
  // SPKI: SEQUENCE { AlgorithmIdentifier(ecPublicKey, prime256v1), BIT STRING 04||X||Y }
  const prefix = Buffer.from(
    '3059301306072a8648ce3d020106082a8648ce3d030107034200',
    'hex'
  )
  const spki = Buffer.concat([prefix, pubBytes])
  const publicKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' })
  const ok = crypto.verify(
    'sha256',
    Buffer.from(GOLDEN.canonical, 'utf8'),
    { key: publicKey, dsaEncoding: 'der' },
    Buffer.from(signature, 'base64url')
  )
  assert.equal(ok, true)
  // 篡改规范串验签失败
  const bad = crypto.verify(
    'sha256',
    Buffer.from(`${GOLDEN.canonical}!`, 'utf8'),
    { key: publicKey, dsaEncoding: 'der' },
    Buffer.from(signature, 'base64url')
  )
  assert.equal(bad, false)
  assert.ok(mod.verifyCanonicalSignature(keys.publicKeySign, GOLDEN.canonical, signature))
  assert.equal(mod.verifyCanonicalSignature(keys.publicKeySign, GOLDEN.canonical, GOLDEN.signature).toString(), 'true')
})

test('WebCrypto 交叉验证：DER → raw r||s 后 subtle.verify 通过', async () => {
  const keys = await mod.deriveTradeKeys(ACCOUNT_ID, PASSWORD)
  const signature = mod.signCanonical(keys.signScalar, GOLDEN.canonical)
  // 解析 DER 得到 r,s（简单 ASN.1 INTEGER 解析）
  const der = Buffer.from(signature, 'base64url')
  assert.equal(der[0], 0x30)
  let offset = 2
  assert.equal(der[offset], 0x02)
  const rLen = der[offset + 1]
  const r = der.subarray(offset + 2, offset + 2 + rLen)
  offset += 2 + rLen
  assert.equal(der[offset], 0x02)
  const sLen = der[offset + 1]
  const s = der.subarray(offset + 2, offset + 2 + sLen)
  const fixed = (value, len) => {
    const stripped = value[0] === 0 ? value.subarray(1) : value
    assert.ok(stripped.length <= len)
    const out = new Uint8Array(len)
    out.set(stripped, len - stripped.length)
    return out
  }
  const raw = Buffer.concat([fixed(r, 32), fixed(s, 32)])
  const pub = Buffer.from(keys.publicKeySign, 'base64url')
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: pub.subarray(1, 33).toString('base64url'),
    y: pub.subarray(33, 65).toString('base64url'),
  }
  const cryptoKey = await crypto.webcrypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  )
  // WebCrypto ECDSA 签名输入是 raw r||s（IEEE P1363），不是 DER
  const verified = await crypto.webcrypto.subtle.verify(
    { name: 'ECDSA', hash: { name: 'SHA-256' } },
    cryptoKey,
    raw,
    Buffer.from(GOLDEN.canonical, 'utf8')
  )
  assert.equal(verified, true)
})

test('signRotate 规范串与签名可验证', async () => {
  const oldKeys = await mod.deriveTradeKeys(ACCOUNT_ID, PASSWORD)
  const newKeys = await mod.deriveTradeKeys(ACCOUNT_ID, 'new-password-123')
  const canonical = mod.rotateCanonicalString(
    ACCOUNT_ID,
    newKeys.publicKeyEnc,
    newKeys.publicKeySign
  )
  assert.equal(
    canonical,
    `fde2e-trade-rotate-v1\n${ACCOUNT_ID}\n${newKeys.publicKeyEnc}\n${newKeys.publicKeySign}`
  )
  const signature = mod.signRotate(oldKeys.signScalar, {
    accountId: ACCOUNT_ID,
    newPublicKeyEnc: newKeys.publicKeyEnc,
    newPublicKeySign: newKeys.publicKeySign,
  })
  assert.ok(mod.verifyCanonicalSignature(oldKeys.publicKeySign, canonical, signature))
  assert.equal(
    mod.verifyCanonicalSignature(newKeys.publicKeySign, canonical, signature),
    false
  )
})

test('confirmCanonicalString 生成与契约完全一致', () => {
  const canonical = mod.confirmCanonicalString({
    intentId: 'intent-1',
    intentKind: 'transfer',
    fromAccountId: ACCOUNT_ID,
    toAccountId: '11111111-2222-3333-4444-555555555555',
    amountCents: 1234,
    confirmNonce: 'nonce-abc',
  })
  assert.equal(canonical, GOLDEN.canonical)
})

test('信封 JSON 不超过 32KB', async () => {
  const keys = await mod.deriveTradeKeys(ACCOUNT_ID, PASSWORD)
  const big = { blob: 'x'.repeat(16 * 1024) }
  const envelope = await mod.encryptEnvelope(keys.publicKeyEnc, big)
  assert.ok(Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= 32 * 1024)
  const tooBig = { blob: 'x'.repeat(40 * 1024) }
  await assert.rejects(() => mod.encryptEnvelope(keys.publicKeyEnc, tooBig), (error) => {
    assert.equal(error.code, 'ENVELOPE_TOO_LARGE')
    return true
  })
})
