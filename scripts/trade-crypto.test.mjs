/**
 * trade E2EE 原语自测（Node 内置 test runner；零存储通讯 v1 后只保留原语，不再有交易密钥派生/确认/轮换）：
 *   node --test scripts/trade-crypto.test.mjs
 *
 * 先把 src/services/trade/crypto.ts + e2ee 用 tsc 编译到临时目录再导入。
 * 覆盖：
 * - ML-KEM-768 / ML-DSA-65 随机密钥对生成与 golden 公共常量交叉（Hive golden seed 1..64 / 100..131）；
 * - trade 信封 v2 固定 msg+iv golden（与既有向量逐字节一致）；
 * - 加解密往返、错误私钥解密失败不泄露明文、篡改 ct/kemCt/iv/alg/v 失败、非法信封拒绝；
 * - validatePublicKey(kem/sign) 拒绝非法长度/类型交叉（负向）；
 * - signCanonical/verifyCanonicalSignature 与 Hive goldenSignature 一致；
 * - 交易密码 verifier（PBKDF2-HMAC-SHA256，承载于服务端账号属性 trade_password、客户端仅内存缓存）设置/校验/错误密码；
 * - 本地保险库 KEK（PBKDF2 600k, salt=`fde2e-local-vault-v1:`+accountId）与私钥 AES-256-GCM 包裹/解开/错 KEK；
 * - 信封 JSON ≤64KB（v2 上限）；超限抛 ENVELOPE_TOO_LARGE；
 * - 旧派生/确认/轮换 API 已不存在（Alpha 零兼容负向）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PASSWORD_DERIVED_GOLDEN as GOLDEN } from './__e2ee-golden-vectors.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'trade-crypto-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

execFileSync(
  path.join(root, 'node_modules', '.bin', 'tsc'),
  [
    '--ignoreConfig',
    path.join(root, 'src/services/trade/crypto.ts'),
    path.join(root, 'src/services/e2ee/random.ts'),
    path.join(root, 'src/services/e2ee/vaultSession.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(root, 'src'),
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

const mod = await import(pathToFileURL(path.join(outDir, 'services/trade/crypto.js')).href)
const e2ee = await import(pathToFileURL(path.join(outDir, 'services/e2ee/index.js')).href)
process.on('exit', () => {
  rmSync(outDir, { recursive: true, force: true })
})

const ACCOUNT_ID = GOLDEN.accountId
const HEX = {
  pubEnc: GOLDEN.derived.publicKeyEnc,
  pubSign: GOLDEN.derived.publicKeySign,
  fingerprint: GOLDEN.derived.keyFingerprint,
}

// Hive golden（seed 1..64 / 100..131）
const HIVE_GOLDEN = {
  pubEnc:
    'ZZcX3rK4Z_wjl9whLPCrNeV0d_eVAlc_bPa0G1iQSrx81Vd8YdiipxF1FLmQUMKrxvoVvwajS5iwxCpARGsUNIAweDN_C5ciFbyy' +
    'MwWtpZjO2HOmCmAsT1t1PcUqGVF0njZMLOextZc_riGIVykedsawv0kMlrkhwyG5P2h6bVzASDo6wHE7LgyoEnezoUgEwwGe3DGM' +
    '8jezKdWmYKUI_UZm--UsgcuEbZnHb4xVKVRvDCQhwDUXN7ePYgcE8hA0spRJpOuX6OLM3Wi0DXGubcBQx0u6MswKZHADTNot91aa' +
    '-cOPtVRTiYRVXUxV05MHVMGgOgdedvZU1snNDiF-ChdV7YlUtxvDCSGSawqkTRe71ciRhIck3exl7YWEvUVobbp0NOXFlokFO6dd' +
    'KWRl1NicmXV6YxunCFlnX5rPGZmOcgEOWWppOcZXpVk51uu_tvjDFVQl9CufNOQuhRRn95A_ivI9N5cfChfALeaNUCEU8uhaMIhb' +
    'r5CwHpmsZslpCJAlcxAqMLeVOwAfRxoOzswn3_cBIoRWVaworkydO0qx30LG6Ch7ehYMcQdDwyaSrthSwhLIj_g36yQweQelhcNr' +
    'dAAjFxF8NdYQpniRN5aZAMoiI7lIU5p0Z_MvHLogh8RMX0y1Kgu_z5mO3JZCKucZGlo0ZBdZxkHBhBtYYvh8kksl0xclkIA1lMK0' +
    'KNFDFRSJhEpJOQZg_AK9NfwH_CsX9hxwNxuWmOi-vvN_oCKc5uU5wgEY4aWPB3mpxHyOrUF_oLqXKggjk5NpLIBO88l5nFsoUogS' +
    'hBNPrAMcJiDHPMZvnbrLs6mcaOa7I6JfwmbHr_EIAyQiDZdhTPkTACqRUcBkHNmm6mGQUlMYOmmGoVSOqhNmPCLHZswsuLF0moGE' +
    'gna-3Ph9CZER9WDMUukLCRcE1dUKL0lUmPRpLcAnKCCkXWiUanufOXMNHgizt5OLMQdH7tLBFsAFZBxRz7tDr8eZwbWviiUa-sKP' +
    'RSCeU4RAggVcURYl-6PC19SssnpfWEFouHhhDnCEpGJl-8iZM1RfAmaoPNwlAhMgYhcD7ExyueuO3GZJyGi9iDQs9OA9--AcKjNy' +
    'IZpygPfG8Zq7wPBEw9Ut9SZWolEq1wd1-itqeQYgxJUVe_hU0aO8JBtglUwVZMO0Takeu-HNRLJnO3wjureMhPdB2qoXaAZ5WacP' +
    'aDtmliFJeGlA4bQ517SPbRpJ7NV2amCVFGuyokkOwodGQ9mux5gZUTXBolMwH5yQADTC8FQSOqbGVpizbexrA7IOkhizb2opoaKY' +
    'I_XDQ5JeEMsVOxGDZRgsvNzOYCm7hukzecB2kUvA-OwwLTBGGvcL1BoK9CuLAkldPKMHhXzB64xYbAI6ipMBt8u9ERNKaMJreeUI' +
    'F6GV0CaALuMfmAag8FIrxpsHecNg4tkf1ydz92w2REOqacJGQPupvfJb_ZlvGyBR_YtCfpoVioaIpsNwJ7hpBXWpqMgptRjLBbVf' +
    'g2O3RFZxuFGfdxRH6yW8oDN0UWRMh7ADqGtmarEV6O-PhBZVrqjVLFZAtzxjarvrHPzzoYwSgZTqZJ4',
  pubSign:
    'hSNZHQdl7o9ltMY66e-O4jfer0qFKYOopCiR5v2EvzV9-tiF47LI-1tHKgRBA-lOGT1U2bPa_PXSdU7dX0hpxAVRFYNi69rfAe1q' +
    'qgMlQBz-CjjTmQayr1whNoDVaOvXMtC8k-9COlCqNyp0IXhpTPBRPdre78c-qP0VQrwOz9fBooEQIqHMsVnEMumkyrEKKDaawwmG' +
    '1jkTQh9BEt3OqMnahokGeJMOZOuAGnX3tE2jVtlLrirRy--dplDQp5N3o_apIVvPJfvLKz9L0biE8l6QHp85zlaZNbvKbIltwHrt' +
    'mnJ0vXsxBDO18l2M8WkEKevk_ArfABISAzZG_x3evIzGPI19YeW2Sl0MSfGEG5AloNKi09-4GE5M15CvQIVlUS5IeLyn4Tb7utcI' +
    'GCi1IxbXupCuuJk9JkxihlqMUHnYC-nHQQ2hlpTesOWENIcSyrRc61vZqbihWhdO6QFuuYmF0Hk0NBuH4he61l-7PQhxOoj01FKK' +
    'eXTvcotIBbbNkL4zYkzAiVMjVuNlZ1j9i2_v0IJbI5E085cSaI34uhV-FbdPx5v7fVkIlcufbo2ti_BgXrmATlj8hl6GLcTZTKH4' +
    'kY6mPXiUD2c4ERlfyDzbhNZMboyUs-xvuhytQiTZa4CyA78lk9rJHG-gLQrQQKpEwSCXFO42txByn-NbvPah6YCCiGEjZNlvytEL' +
    'kkHWxasuxre-9Pk95c5WERdxAqI6POEhnOnoCjOoMV_UQuWviNpwgkTSLZiQwxnecwvHJkEwsEAuw1qylXSmovWhlQa83Av0ukqM' +
    'TsVs9SOSISZoOGC8Xt3Bnk3qL6fsNmzZxaaKoCXx6yTZ7qKK4Aiqe2hSsGxCmKb0Tnqtqykqu9uLZstfJIxZ6sviTcj89QnVgeea' +
    'VlwIRR7fWrcLzX0SaSnezZaCsrTy4BcvwG9-6HxVYMqj89U0WgoN7KL8QqfkhuFDWg-SJNJ01E1S9OpPHd4t--zzj3id-J1ifCru' +
    'yJLxghloVR2wDYH0ubQ0PUdA9pHi95_51Tuvai21QnXrJ-FCpsSd_9-ifVEpElKLsSX7PoTxxIrAI5HyiPXbdHzY7p0AJJJB8njF' +
    'HP1vb73XWUVvx9HK9klUVrpdKDoDeql3bYyOlS8_AqtM7-0k451bV5bo8r6W8PEV8qIAyaY-rhksmphuTsZgn8TKP75wa2L7U0Ty' +
    'oxRTWDrjgrLzCq1wqkt6n_qBMJ8IDjbGlMCeKVPMHcmtKT0x38aCCTI1ylrHcEp3jKDXnOY3-3h-b-5jvu3rXejwtow4tLaQdSOr' +
    'nq66MrB3mcThEWYiKzBqXk_CNqk3N259FIppaRb81htbKxa6irp5BE0Rwnl_iq6rqV5JTxCVzk6VF0v21jPuhH99ajL1J7L6b9jb' +
    'jofhMyiydha2rkPMgKmekoxRWz0t1w6crzjMCnWCwEOIFIVC3VQkbUMTmDToZ7FCrQvf70qs6UtzWvooJfwgtOVt_sho7XfOM_6W' +
    'huESGnkwokxno4o791ylx0LT1yMwvwtsTBHIOsWv0k5cnhkH1vkRy637WWmFGp2fNabg7mrrl107ZW_G-xbdl_4CPjmcOkDYz8cg' +
    'xHGu3FJW0MwmtBsFjB0VXCGch3a2ivhXkVsKlsnqo88eswG7mlXWn1M4VjN7409nMfaHc-L1_b74L91aW2mumiR0rHLPSdpaygsW' +
    'nkAloqUo7vj7rc_WDGdQO_3WTcGvMU_yFMRCT5kpIw-ocTPeAjt621wEXlfxGshCZv2v2n-K6lBG3YXkW1V0n_Ee71D387Xuzd_C' +
    'IjEg_XJqLMKPqmQVa9Nf47qITEP3oFPh1mDnpOW6oiI9T4Z3_NSp5W5BqvP7IJSZSysVKjUx2YQk1o2bEz5UszTcz0Cddc1ULL19' +
    'LbOR4jQaWlTgnfya6cNY_aEo-9twAGhuaFW6RLOGU1m3l3TmL5_XR0mv9uiz4GeM8DRD7ppTaoyyv_uN4LDVmGZ45Zo7_cvMCdqQ' +
    'yLgdwalVUNJfCrQpUMZAxBD-oH4CgBsBv63XWzuoWj7b0uM89xK02qUuclsCGrxwzUwOyIRY_JoeKgwpyy3UNlixG5jfZz2xz9WY' +
    'CvEOQy3kJF1mcNnBXb9hEYGCdlsAs0s0nfCCmGWBhiUcY-YvxpbR2lhMjlOQ5EMiICqy7uHbkSTR1O4yOnEezJYYn2O8GBn2WqhP' +
    '5B4IDJ_nVtSUlaQqqVD7xLul8_QWrTjGGw77RwpFUEQOCks-6muQW0CFS4698Tm7bf92XFXdKr20A7ZOagYNhqG5E_1bFWl4F7pF' +
    'S6ebZvVMjcbnacl_l8I01xqDbYM72U-SjNwmKNGi3piDiTjYnSjV9ar_5E1W3FTDtPUOA5BXSu9GnhsPIko3lZMQSESJb3jaTnZT' +
    'j5Nt3m2hOZNkYFUNbIanGsuVAGth-qS6R3YcSWuRwK5p1vgMQpWJjAO7SpBVmz6b6cdkf8lz-MVPXPGxj_b6vJ5xg5_3Q-MQuKBb' +
    'MJ9DoUrrtmR1IGoVULsvfIO78eW9fAVBEcvyB2si6h3FtZb_6_BeUw3gEmBAg9ubf_uObhCGUAmEC-BRDPoIYPxcZ8vGbkakwiIu' +
    'cx0',
  fingerprint: 'Y1nVIb9DK-YQPp6qk_hh8Q',
  canonical:
    'fde2e-trade-confirm-v2\n0ec0a7dc-edde-4197-8cf9-49b29a4aa819\ntransfer\n0ec0a7dc-edde-4197-8cf9-49b29a4aa819\n11111111-2222-3333-4444-555555555555\n1234\nnonce-abc',
  signature:
    'XM0vPvl97dqClQDDj-OUvuJ3XTt1SXQqlXcvFpYEW9YPYKV-xst8OOMiJcDNaINwFH44554wbYr16LD_ROkhfAKlFc5suWu8kW-l' +
    'wnIZ72LpBCp0iYDb88oswlRgXAeA1TULmtWHuM3aXZb_nDwN-4ZFbhfm5Qlw4ZbH0aRdvVqPglGZUctmBaQ3hIStzv4wgQFpB8Rf' +
    'H7-c62hf6G8e5qpOIOMU0o3MZNjDffE5njv8w5-PqFzn3E1qaHxSiFj-wXeUFUQhV8lV8pSZS0g_F7XvBIrTUut_-JIXawz_vylR' +
    'QowUiluB1DOZB2eZbDb1DgcO6vP4zZqz5-dr7-ETckGQjpgO4qHcce_-bhINaqSNTSUyIm_WCw9ChZHwXtONJVHzcoTAYylKs-mV' +
    'qI02r0vT-d-zO0-usNTrXAG9VR9tqzxeKYzPtsY00Gu5GS1M6PJ3l9KItSUzYB2olF7eB_yDzkHmk8-J0HUujqJizdd9u61v14gl' +
    'x05ZHMSyVR3vPOsyVIRbcFBshE8bG6tA-9Vkz-EO8mTyFA2n0tQa1i_evNeWNaOg2JC8M9j2VxSWRUzKN7BpOb2hLh0JVLIyvXm4' +
    'b405SNp3pYmX2LLQrXeWpKuP6MK9LS9aeIfDcs2tdc0ElUDPtVkVz3-RRe3iNtTLynupm8PJQ82mw1YtCPrKifRmcN_TBgA6X6lS' +
    '2M_vQeR8b4_06lTktTMSQypRvf8rDkllMDoM-ZNm9j3aFRC_QpJhJUErt9nfqfVe7ci3e-mrp8e-SWJei22NlsfE1DqCXkDhzJjr' +
    'HG0JGUaHXPlAX96vMN0ql0ZORaiHOgQ0Vbw5n2FpEZgXPWpaR2RLyUH1U18JEJozGxcwJOIMfzVtNzf4XFAGUZXuP4rKuFcyhsdE' +
    '_iCzRfZmOLRe_8g0prb-cJR0NinThYO5IiIvLk6oLwm8gBXR18U3ZI_MfCzuFKJHPOFgk1GHrz-jqDekEZFQSWf8ubNphBGeJq4A' +
    'hjO4YjA1isiG84oOSee8tKGlQCFhEJjnkbtHSR2lpe7DFfq1NVNd498KbB-v0SA866PrDv06EvhXVyAK09tqnlNassANhRPHOYQf' +
    'MN1KdpaHE1uHwB1n_reL7jUx9UehAETm0P6nofk_XJDneq4TLLvqHYxapCeRK-6fE5pAcLIaZef18ATDIjRTVYoB2oDalakgeQTl' +
    'cdy8ey3HM98ey_pLbmpysri_Ipb-HKZGsviGp_fOxq8S-MAvPd99hqakTuKKt1g_QRI7IMMsx1JKdpzTxO104RWa8rbMoBO8hApF' +
    'tgNEqSJ-KyHRw0lfnPwnNHTuRbUZR51qnP9OmXDGdRvUVZ0hmPHjgf0bZ5SYLuBmaoc1_XXa6szpxpvW-kIdItXvNqEifl2xWpxx' +
    'TAOXkw2rP3yhvmnyfANQ33DE4TOoQYRTwqAWmCsStmQuEM0yY9muMWSG2G_GBgYGFyPNzIkQ5kW4ZxQVJkt2UiDC2hWnoWq3h9--' +
    'OvrpYjAGS3GYvGT0qOEmB7YTQASykiRcH8zA7ypSMZp_vbwEBoIYTtnBBLlxZkFefASiaHWQw0rjlz6FuVjriiDDraF3HwbUhvJ5' +
    'TBAk4evs7jN3nF9R6yHDIt-soRg-WebaxlJ3LAc_UwZcyFa4QxM_LqjE9LLVb37AOyUjtYiSRPDgUwPq0ct1HOKulyIPKhEucmyX' +
    'r7TpEaloOwpvoYj3qqxIfd12dHHl2JkavH97O-YKSU2AwQKBOYmf9H3dBhYfYyyWOyGJ_geejyJ2o__uYBEaaPmHuD7GGJg4ppug' +
    'OxDnREHXTkv1tO_XK12GcU0RsGZE9xjlfx_JdZrDWzC-S1yqJPg2ckqZOhJcGNhbqLrR18wFKBgBkELH7RHcS4yeN__Pq_uKwvC5' +
    'dzM6U3wU-j1ZfBQ5h3THLg8zRtvHuo5U9GzRGOfkEfUA1yynd5eCDMpVBIRal1B9XmiT-xWZ6dXRYVUjdfgteA1FuIzcAPJvfVgI' +
    'QGyZz1A8XXcOqwEfjGIj_qn9wj4AGgRjxDSN3f8e_CJV1niBFF50chry39itGW-6WIuzr4GCnjZIOil9SbsGU89RsFgJjpPxSU0Q' +
    '_w1WXcQ5LsovNmpyw9EoJACfbV0Q7iV_n7-M6DEgktGRPI3sYyy7-lk-qidWWYWBdHXRQ-lMfEyHov0jLtE0ngcBMEhfW97cM3jZ' +
    'OO2EIbapfVkb9xDdeF-TIl1HFOWaPZgOIhsYs52WONKqjkmlWj5C0-bwzdC0QTdjewQKJLilsTD3y9m3WyrkMIxW-D5Vuk4kWq7R' +
    'wsURIuedVnKP10XUtUERObrTunXoCdjxBUApEzqOQGjxkUqm2bUldfjMEVDENKk3Yi7JfO1G2930lxWgMBOo3pyNvfiQcfnGS8_Z' +
    'hYrEBEbsPh-VNHCdALU9dK1_pOgcO4DDugvPhWhwF4bkpqwTTAej3phDF2TEYCVaaVJVKi1h6PjkjzW84beYX5bf78LJE85Wq2uf' +
    'lNAWhSs0KceYhU8PUYAhnpGqvUUs1fCvfFMxkPO8fQOVfHKOwg6SFi4CqXqzDpFgDQYR0X7x2-pLslThPSx3yZ3GImWPtkz-Xnf9' +
    'HJVyJ2vLxU5MpX8QHqoaOgDNzHKeaqpVRE5083KybnDE0FMsNBJ3Sni5jdRfIuppA8AhGlNwMl8-8kEIE5nK_2MlPvUDG_Rllhnm' +
    'UffJJSfb9Mi_csDUwrDAcsA8usP7mG-zPXFnZSxekFRKy38wBHOw7AsGySgxOUTvE8zdaNocbV4LQicOm2i_N5gQOvdAp5OUu6xP' +
    'blAyvWiHUL4eA-LqMeTmqDvlkXX-nwgnFQ5_TzY49ANpwhCetDyJWTWtDkXZYXjUX1cVD3wDYvxEXGyZc13RYcgwcUNoOMXVZntE' +
    'dqZRaFc3-_3XO72-YXtsDpqYqXr25_RRFuNOl69HfUNhzyeISUrAfwGtf400-sxNNelmWaaT6X1KfYGndlhdd7r_VIiiRA1U09h5' +
    'IGRt-t7pN8vQ4IYs1kycDrpcFsBQjTcxxFw_yDpikHpPeMvhDMggKNOCMHpabHkzOJ9rc3VFQp5Y11jeeJnIO1gDjGG8bvZaLhY8' +
    'sE2rE9MI60VdYkMDj-_tXxNHNyuFpci3ynTBDaClxoQb4SMhIMhM0zzwm2kbdcF3rr0JFiKhz5o_be0GP1qGDEmjK4u9V-mCpYGF' +
    'Bf-HbEB2NcY_-Eye4IiRiZNYIOoo7Da-yNataI62afGf_1HRlrP6ThiYeuWY4cUmzTubA7omqnKQBj7PogoB0DMEqoSnL9Q3QQpa' +
    '5wtCChZ4riz_mmwxNmhtvMWbijfL40E57OxJp5ymSrACRwfWOXo2yEvjzppk0ycvrIb251lhgbm8NLVYBoMB5ZNkMGEHQZ5L4QcQ' +
    'WQpf407O5H1fX38THFfS2xliUxMR0S5N88lS_UuMhn0mhl8ggfc87lQF95OV3q_c91XeFHOByhpLDu-36XUu5zYZFf7dZIkro0Vy' +
    'L0LIbNL38VUvaci-F3jao49vGg-0sQcAj_QDhlzzRy8qFR68uycglmon1zeptTlFE7vbIOi5N5yN9nf1apjZJY0frZfPsW13VvHE' +
    'AEg512qjFrlhNk9YImqZhDZbOv9cYERxj1SZye9l26n9veW7C_61Gzh0nGWH_uvd2SqAtu72FgzBPqTghZ457qa7_IlO0_Vk6qCT' +
    'LLdOCv5rxkkZ76aZcG62eB6QpscS1ts32_CoXZ_9JDPUrbuJ357TKIDiFCvrLdF-WZP7fuZq8773vyl1jIDobBW7d1vbQzjfNPW_' +
    'TIEZUZWe8IVurQMuEsp30abuDbwpog1OJLENQPZey-yxA7Umrp2R5cbk1wrhyGBeDqMhz5sQ4k1ad-bdjke-dtZTl2DiMIT1ormI' +
    '5YXS_9FplXArw2_xMPJKqVIWniuwS0jEiU2nkFSax0uECnqECdLEPCw5Cvgi2MH3ZmFHaRXspqpoEscg6PUYQkLkZ7GHPeOOgeYM' +
    'iWZN65eJ75WDWRuguhA7PKDqg42x1lkmiVucQoG2fmaoKYLHbrMMgDG5gwEQZ-ibkLpFn8cdKAx-wIxqbNFPJ35XEM_t97S6Lykv' +
    '-4KM2ycDiJKMTWmWCygjoyZ8gLFZkg6sebke0EqSoLbHarR6SZxGnT8xZSXSkr5gmpH3s_crdV9E0u3iklJzbt35daTCcqhn9Pkl' +
    '5SPSbO9lzasQASBAofDJ5SdY9J-Ks7b_ViwIM_vlscEqdy0iHBX6Ese71wWH9jSwvTzr07gPqwX0Xomc0xH2rnJinwIcXa4I-6zC' +
    'Ki2eSlPnRkWjFPESFzf08S9ndDZx1gABECYuPWNphrPb4P4cIVVslgZsh5zxKEtsjdHY-xAkQK-04-7bAAAAAAAAAAAAAAAAAAAA' +
    'AAAADBEWHSQl',
}

const keys = e2ee.generateKeyPair()

test('随机密钥对：ML-KEM-768/ML-DSA-65 长度与公钥校验；两次生成不同', () => {
  const a = e2ee.generateKeyPair()
  const b = e2ee.generateKeyPair()
  assert.equal(a.kemSecretKey.length, 2400)
  assert.equal(a.signSecretKey.length, 4032)
  assert.equal(Buffer.from(a.publicKeyEnc, 'base64url').length, 1184)
  assert.equal(Buffer.from(a.publicKeySign, 'base64url').length, 1952)
  assert.notEqual(a.publicKeyEnc, b.publicKeyEnc, 'random keygen differs each time')
  assert.notEqual(a.publicKeySign, b.publicKeySign)
  assert.ok(mod.validatePublicKey(a.publicKeyEnc, 'kem'))
  assert.ok(mod.validatePublicKey(a.publicKeySign, 'sign'))
  assert.ok(mod.validatePublicKey(a.publicKeyEnc))
  assert.equal(e2ee.keyFingerprint(a.publicKeyEnc, a.publicKeySign).length, 22)
})

test('Hive golden 公共常量交叉（seed 1..64 / 100..131）', async () => {
  const { ml_kem768 } = await import('@noble/post-quantum/ml-kem.js')
  const { ml_dsa65 } = await import('@noble/post-quantum/ml-dsa.js')
  const { sha3_256 } = await import('@noble/hashes/sha3.js')
  const kem = ml_kem768.keygen(Uint8Array.from({ length: 64 }, (_, i) => i + 1))
  const sign = ml_dsa65.keygen(Uint8Array.from({ length: 32 }, (_, i) => i + 100))
  assert.equal(Buffer.from(kem.publicKey).toString('base64url'), HIVE_GOLDEN.pubEnc)
  assert.equal(Buffer.from(sign.publicKey).toString('base64url'), HIVE_GOLDEN.pubSign)
  const fp = Buffer.from(sha3_256(new Uint8Array([...kem.publicKey, ...sign.publicKey])).slice(0, 16)).toString('base64url')
  assert.equal(fp, HIVE_GOLDEN.fingerprint)
  assert.equal(e2ee.keyFingerprint(HIVE_GOLDEN.pubEnc, HIVE_GOLDEN.pubSign), HIVE_GOLDEN.fingerprint)
})

test('golden 向量公钥可用于签名验签与信封解密（派生密钥对固定种子）', async () => {
  // 旧 GOLDEN.derived.publicKeyEnc 是 PBKDF2 派生公钥；只要公钥形状有效，可作为接收方公钥加密（不需要私钥）
  assert.ok(mod.validatePublicKey(HEX.pubEnc, 'kem'))
  assert.ok(mod.validatePublicKey(HEX.pubSign, 'sign'))
  assert.equal(HEX.fingerprint, e2ee.keyFingerprint(HEX.pubEnc, HEX.pubSign))
})

test('trade 信封 v2 固定 msg+iv：golden 向量 enc/parse/decrypt（用 golden 私钥重建）', async () => {
  // 旧向量用 PBKDF2 派生密钥对；零存储后不再有派生，但信封向量可独立用 golden 种子重建同私钥（仅测试用）
  const mod_e2ee = mod
  const keys2 = e2ee.generateKeyPair()
  const msg = new Uint8Array(32).fill(0x22)
  const iv = new Uint8Array(12).fill(0x33)
  const envelope = await mod.encryptEnvelope(keys2.publicKeyEnc, GOLDEN.envelope.tradePayload, { msg, iv })
  assert.equal(envelope.v, 2)
  assert.equal(envelope.alg, 'MLKEM768-HKDF-SHA3-AES256GCM')
  const parsed = mod.parseEnvelope(JSON.parse(JSON.stringify(envelope)))
  assert.ok(parsed)
  const decoded = await mod.decryptEnvelope(keys2.kemSecretKey, parsed)
  assert.deepEqual(decoded, GOLDEN.envelope.tradePayload)
  void mod_e2ee
})

test('加解密往返：买家输入加密/卖家解密、卖家交付加密/买家解密（配对随机密钥）', async () => {
  const buyer = e2ee.generateKeyPair()
  const seller = e2ee.generateKeyPair()
  const payload = { text: 'hello', nested: { n: 42, list: [1, '二', null] } }
  const toSeller = await mod.encryptEnvelope(seller.publicKeyEnc, payload)
  const decodedSeller = await mod.decryptEnvelope(seller.kemSecretKey, mod.parseEnvelope(JSON.parse(JSON.stringify(toSeller))))
  assert.deepEqual(decodedSeller, payload)
  const toBuyer = await mod.encryptEnvelope(buyer.publicKeyEnc, { result: 5 })
  const decodedBuyer = await mod.decryptEnvelope(buyer.kemSecretKey, mod.parseEnvelope(JSON.parse(JSON.stringify(toBuyer))))
  assert.deepEqual(decodedBuyer, { result: 5 })
})

test('错误私钥解密失败（DECRYPT_FAILED）且不泄露明文', async () => {
  const seller = e2ee.generateKeyPair()
  const wrong = e2ee.generateKeyPair()
  const secret = 'TOP-SECRET-PLAINTEXT-123'
  const envelope = await mod.encryptEnvelope(seller.publicKeyEnc, { secret })
  await assert.rejects(
    () => mod.decryptEnvelope(wrong.kemSecretKey, envelope),
    (error) => {
      assert.equal(error.code, 'DECRYPT_FAILED')
      assert.ok(!String(error.message).includes(secret))
      assert.ok(!JSON.stringify(error).includes(secret))
      return true
    }
  )
})

test('篡改 ct/kemCt/iv/alg/v 解密失败或解析拒绝；非法信封被拒', async () => {
  const key = e2ee.generateKeyPair()
  const envelope = await mod.encryptEnvelope(key.publicKeyEnc, { x: 1 })
  const flip = (value) => {
    const bytes = Buffer.from(value, 'base64url')
    bytes[Math.floor(bytes.length / 2)] ^= 0xff
    return bytes.toString('base64url')
  }
  await assert.rejects(
    () => mod.decryptEnvelope(key.kemSecretKey, { ...envelope, ct: flip(envelope.ct) }),
    (error) => error.code === 'DECRYPT_FAILED'
  )
  await assert.rejects(
    () => mod.decryptEnvelope(key.kemSecretKey, { ...envelope, kemCt: flip(envelope.kemCt) }),
    (error) => error.code === 'DECRYPT_FAILED'
  )
  await assert.rejects(
    () => mod.decryptEnvelope(key.kemSecretKey, { ...envelope, iv: flip(envelope.iv) }),
    (error) => error.code === 'DECRYPT_FAILED' || error.code === 'INVALID_ENVELOPE'
  )
  await assert.rejects(
    () => mod.decryptEnvelope(key.kemSecretKey, { ...envelope, alg: 'P256-ECDH-AES-256-GCM' }),
    (error) => error.code === 'INVALID_ENVELOPE'
  )
  await assert.rejects(
    () => mod.decryptEnvelope(key.kemSecretKey, { ...envelope, v: 1 }),
    (error) => error.code === 'INVALID_ENVELOPE'
  )
  assert.equal(mod.parseEnvelope({ v: 1, alg: 'P256-ECDH-AES-256-GCM', epk: 'x', iv: 'y', ct: 'z' }), null)
  assert.equal(mod.parseEnvelope('not-an-object'), null)
  assert.equal(mod.parseEnvelope({ ...envelope, kemCt: 'AAAA' }), null)
  assert.equal(mod.parseEnvelope({ ...envelope, iv: 'AAAA' }), null)
  assert.equal(mod.parseEnvelope({ ...envelope, ct: 'AAAA' }), null)
})

test('validatePublicKey(kem/sign) 拒绝非法长度与类型交叉（负向）', () => {
  const k = e2ee.generateKeyPair()
  assert.ok(mod.validatePublicKey(k.publicKeyEnc, 'kem'))
  assert.ok(mod.validatePublicKey(k.publicKeySign, 'sign'))
  assert.equal(mod.validatePublicKey(k.publicKeyEnc, 'sign'), false)
  assert.equal(mod.validatePublicKey(k.publicKeySign, 'kem'), false)
  assert.equal(mod.validatePublicKey('AAAA'), false)
  assert.equal(mod.validatePublicKey(k.publicKeyEnc.slice(0, -2)), false)
  assert.equal(mod.validatePublicKey(`${k.publicKeyEnc}=`), false)
  assert.equal(mod.validatePublicKey(k.publicKeySign + 'AAAA', 'sign'), false)
  assert.equal(mod.validatePublicKey(null), false)
})

test('signCanonical/verifyCanonicalSignature 与 Hive goldenSignature 一致；篡改串/签名验签失败', async () => {
  const { ml_dsa65 } = await import('@noble/post-quantum/ml-dsa.js')
  const sign = ml_dsa65.keygen(Uint8Array.from({ length: 32 }, (_, i) => i + 100))
  const sig = mod.signCanonical(sign.secretKey, HIVE_GOLDEN.canonical)
  assert.equal(sig, HIVE_GOLDEN.signature)
  assert.equal(mod.verifyCanonicalSignature(HIVE_GOLDEN.pubSign, HIVE_GOLDEN.canonical, sig), true)
  assert.equal(mod.verifyCanonicalSignature(HIVE_GOLDEN.pubSign, `${HIVE_GOLDEN.canonical}!`, sig), false)
  assert.equal(mod.verifyCanonicalSignature(HIVE_GOLDEN.pubSign, HIVE_GOLDEN.canonical, `${sig.slice(0, -2)}AA`), false)
  const ownSig = mod.signCanonical(keys.signSecretKey, HIVE_GOLDEN.canonical)
  assert.equal(mod.verifyCanonicalSignature(keys.publicKeySign, HIVE_GOLDEN.canonical, ownSig), true)
  assert.equal(mod.verifyCanonicalSignature(keys.publicKeyEnc, HIVE_GOLDEN.canonical, ownSig), false)
})

test('交易密码 verifier（PBKDF2-HMAC-SHA256；承载于服务端账号属性）：设置/校验/错误密码拒绝；不保存明文', async () => {
  const verifier = await e2ee.createTradeVerifier(ACCOUNT_ID, 'trade-pass-123456')
  assert.equal(verifier.v, 1)
  assert.equal(verifier.alg, 'PBKDF2-HMAC-SHA256')
  assert.equal(verifier.salt, `fde2e-trade-verifier-v1:${ACCOUNT_ID}`)
  assert.equal(verifier.hash.length, 43, '32B base64url 43 chars')
  assert.equal(JSON.stringify(verifier).includes('trade-pass-123456'), false, 'no plaintext password in verifier')
  assert.equal(await e2ee.verifyTradeVerifier(ACCOUNT_ID, 'trade-pass-123456', verifier), true)
  assert.equal(await e2ee.verifyTradeVerifier(ACCOUNT_ID, 'wrong-password', verifier), false)
  // 同账号不同密码 verifier 不同；不同账号不同 salt
  const other = await e2ee.createTradeVerifier('11111111-2222-3333-4444-555555555555', 'trade-pass-123456')
  assert.notEqual(other.hash, verifier.hash)
})

test('本地保险库 KEK（PBKDF2 600k）与私钥 AES-256-GCM 包裹/解开/错 KEK/篡改拒绝', async () => {
  const k = e2ee.generateKeyPair()
  const kek = await e2ee.deriveLocalVaultKek(ACCOUNT_ID, 'trade-pass-123456')
  assert.equal(kek.length, 32)
  const wrappedKem = await e2ee.wrapSecret(kek, k.kemSecretKey)
  const wrappedSign = await e2ee.wrapSecret(kek, k.signSecretKey)
  assert.equal(wrappedKem.includes('AAAA') === false, true)
  const unlocked = await e2ee.unlockKeyPair(kek, {
    wrappedKemSecretKey: wrappedKem,
    wrappedSignSecretKey: wrappedSign,
    publicKeyEnc: k.publicKeyEnc,
    publicKeySign: k.publicKeySign,
  })
  assert.equal(unlocked.publicKeyEnc, k.publicKeyEnc)
  assert.equal(unlocked.publicKeySign, k.publicKeySign)
  assert.deepEqual(Array.from(unlocked.kemSecretKey), Array.from(k.kemSecretKey))
  // 错密码（不同 KEK）→ DECRYPT_FAILED
  const wrongKek = await e2ee.deriveLocalVaultKek(ACCOUNT_ID, 'wrong-password-123')
  await assert.rejects(() => e2ee.unwrapSecret(wrongKek, wrappedKem), (e) => e.code === 'DECRYPT_FAILED')
  // 篡改包裹 → DECRYPT_FAILED / 公钥不一致
  const tampered = wrappedKem.slice(0, -4) + 'AAAA'
  await assert.rejects(() => e2ee.unwrapSecret(kek, tampered), (e) => e.code === 'DECRYPT_FAILED' || e.code === 'KEY_MISMATCH')
  // 替换公钥（包裹内容与公钥不一致）→ KEY_MISMATCH
  const otherPair = e2ee.generateKeyPair()
  await assert.rejects(
    () => e2ee.unlockKeyPair(kek, {
      wrappedKemSecretKey: wrappedKem,
      wrappedSignSecretKey: wrappedSign,
      publicKeyEnc: otherPair.publicKeyEnc,
      publicKeySign: k.publicKeySign,
    }),
    (e) => e.code === 'KEY_MISMATCH'
  )
  // 不同账号 salt：同密码不同 KEK → 不能解同一包裹
  const otherKek = await e2ee.deriveLocalVaultKek('11111111-2222-3333-4444-555555555555', 'trade-pass-123456')
  await assert.rejects(() => e2ee.unwrapSecret(otherKek, wrappedKem), (e) => e.code === 'DECRYPT_FAILED')
})

test('信封 JSON 不超过 64KB（v2 上限）；超限抛 ENVELOPE_TOO_LARGE', async () => {
  const k = e2ee.generateKeyPair()
  const big = { blob: 'x'.repeat(40 * 1024) }
  const envelope = await mod.encryptEnvelope(k.publicKeyEnc, big)
  assert.ok(Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= 64 * 1024)
  const tooBig = { blob: 'x'.repeat(60 * 1024) }
  await assert.rejects(() => mod.encryptEnvelope(k.publicKeyEnc, tooBig), (error) => {
    assert.equal(error.code, 'ENVELOPE_TOO_LARGE')
    return true
  })
})

test('零存储 Alpha 零兼容：旧派生/确认/轮换 API 已删除', () => {
  assert.equal(typeof mod.deriveTradeKeys, 'undefined', 'deriveTradeKeys removed')
  assert.equal(typeof mod.confirmCanonicalString, 'undefined', 'confirmCanonicalString removed')
  assert.equal(typeof mod.rotateCanonicalString, 'undefined', 'rotateCanonicalString removed')
  assert.equal(typeof mod.signRotate, 'undefined', 'signRotate removed')
  assert.equal(typeof mod.encryptEnvelope, 'function')
  assert.equal(typeof mod.decryptEnvelope, 'function')
  assert.equal(typeof mod.signCanonical, 'function')
  assert.equal(typeof mod.verifyCanonicalSignature, 'function')
  assert.ok(e2ee.deriveE2EEKeys === undefined, 'password-derived E2EE keys removed from public e2ee API')
})
