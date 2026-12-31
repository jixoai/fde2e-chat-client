/**
 * 抗量子 E2EE 原语独立自测（Node 内置 test runner）：
 *   node --test scripts/e2ee-crypto.test.mjs
 *
 * 先把 src/services/e2ee 用 tsc 编译到临时目录再导入。
 * 覆盖：
 * 1) 与 Hive golden 逐字节交叉（ML-KEM-768 pub / ML-DSA-65 pub / fingerprint / 确认签名）；
 * 2) 密码派生确定性 + golden 向量；信封固定 msg+iv golden、往返、改密失败不泄露明文；
 * 3) 篡改 ct/kemCt/iv/alg/v、非法信封、公钥校验；
 * 4) 日志哈希链：合法链通过；每类篡改/乱序/未知 signer 拒绝；
 * 5) 性能基准（仅打印）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { sha3_256 } from '@noble/hashes/sha3.js'
import { PASSWORD_DERIVED_GOLDEN as GOLDEN } from './__e2ee-golden-vectors.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'e2ee-crypto-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

execFileSync(
  path.join(root, 'node_modules', '.bin', 'tsc'),
  [
    '--ignoreConfig',
    path.join(root, 'src/services/e2ee/index.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(root, 'src/services/e2ee'),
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

const mod = await import(pathToFileURL(path.join(outDir, 'index.js')).href)
process.on('exit', () => {
  rmSync(outDir, { recursive: true, force: true })
})

const ACCOUNT_ID = GOLDEN.accountId
const PASSWORD = GOLDEN.password
/** 由 e2ee/index 编译产物取 local vault KEK 派生（验证 PBKDF2 盐/迭代） */
const deriveVaultKek = (accountId, password) => mod.deriveLocalVaultKek(accountId, password)

// ---------------------------------------------------------------------------
// Hive golden constants（hive-contacts-e2ee/server/internal/httpapi/trade_test.go）
// ---------------------------------------------------------------------------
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

const utf8 = (value) => new TextEncoder().encode(value)
const b64u = (bytes) => Buffer.from(bytes).toString('base64url')
const sha3Raw = (text) => new Uint8Array(sha3_256(utf8(text)))

// ---------------------------------------------------------------------------
// 1. 与 Hive golden 逐字节交叉
// ---------------------------------------------------------------------------
test('ML-KEM-768 / ML-DSA-65 keygen 与 Hive golden 逐字节一致（noble 0.8.1 交叉验证）', () => {
  const kemSeed = Uint8Array.from({ length: 64 }, (_, i) => i + 1)
  const kem = ml_kem768.keygen(kemSeed)
  assert.equal(kem.publicKey.length, 1184, 'ML-KEM-768 publicKey = 1184B')
  assert.equal(kem.secretKey.length, 2400, 'ML-KEM-768 secretKey = 2400B')
  assert.equal(b64u(kem.publicKey), HIVE_GOLDEN.pubEnc, 'kem publicKey must match Hive goldenPubEnc byte-for-byte')
  assert.equal(b64u(ml_kem768.getPublicKey(kem.secretKey)), HIVE_GOLDEN.pubEnc, 'getPublicKey(secret) roundtrip')

  const signSeed = Uint8Array.from({ length: 32 }, (_, i) => i + 100)
  const sign = ml_dsa65.keygen(signSeed)
  assert.equal(sign.publicKey.length, 1952, 'ML-DSA-65 publicKey = 1952B')
  assert.equal(sign.secretKey.length, 4032, 'ML-DSA-65 secretKey = 4032B')
  assert.equal(b64u(sign.publicKey), HIVE_GOLDEN.pubSign, 'sign publicKey must match Hive goldenPubSign')

  const fp = b64u(sha3_256(new Uint8Array([...kem.publicKey, ...sign.publicKey])).slice(0, 16))
  assert.equal(fp, HIVE_GOLDEN.fingerprint, 'keyFingerprint must match Hive goldenFingerprint')
  assert.equal(fp.length, 22, 'fingerprint is 22 chars')
})

test('金标准确认串签名与 Hive goldenSignature 逐字节一致且可验签', async () => {
  const signSeed = Uint8Array.from({ length: 32 }, (_, i) => i + 100)
  const sign = ml_dsa65.keygen(signSeed)
  const sigBytes = ml_dsa65.sign(utf8(HIVE_GOLDEN.canonical), sign.secretKey, { extraEntropy: false })
  assert.equal(sigBytes.length, 3309, 'ML-DSA-65 signature = 3309B')
  assert.equal(b64u(sigBytes), HIVE_GOLDEN.signature, 'deterministic signature must equal Hive goldenSignature')
  assert.equal(ml_dsa65.verify(sigBytes, utf8(HIVE_GOLDEN.canonical), sign.publicKey), true)
  // 篡改规范串必须验签失败
  assert.equal(ml_dsa65.verify(sigBytes, utf8(`${HIVE_GOLDEN.canonical}!`), sign.publicKey), false)

  // 本模块 API：signCanonical/verifyCanonicalSignature 使用同一确定性签名
  assert.equal(mod.signCanonical(sign.secretKey, HIVE_GOLDEN.canonical), HIVE_GOLDEN.signature)
  assert.equal(mod.verifyCanonicalSignature(HIVE_GOLDEN.pubSign, HIVE_GOLDEN.canonical, HIVE_GOLDEN.signature), true)
  // 篡改签名 / 篡改串 / 非 1952B 公钥 / 非 3309B 签名一律 false（负向）
  assert.equal(mod.verifyCanonicalSignature(HIVE_GOLDEN.pubSign, `${HIVE_GOLDEN.canonical}!`, HIVE_GOLDEN.signature), false)
  const flipped = Buffer.from(HIVE_GOLDEN.signature, 'base64url')
  flipped[10] ^= 0xff
  assert.equal(mod.verifyCanonicalSignature(HIVE_GOLDEN.pubSign, HIVE_GOLDEN.canonical, flipped.toString('base64url')), false)
  assert.equal(mod.verifyCanonicalSignature(HIVE_GOLDEN.pubEnc, HIVE_GOLDEN.canonical, HIVE_GOLDEN.signature), false)
  assert.equal(mod.verifyCanonicalSignature(HIVE_GOLDEN.pubSign, HIVE_GOLDEN.canonical, 'AAAA'), false)
  assert.equal(mod.verifyCanonicalSignature('not-base64!', HIVE_GOLDEN.canonical, HIVE_GOLDEN.signature), false)
})

// ---------------------------------------------------------------------------
// 2. 随机配对密钥 + 交易密码 verifier/KEK（零存储 v1；verifier 承载于服务端账号属性 trade_password）
// ---------------------------------------------------------------------------
test('随机配对密钥：每次生成不同、长度/公钥/指纹校验通过', () => {
  const a = mod.generateKeyPair()
  const b = mod.generateKeyPair()
  assert.equal(a.kemSecretKey.length, 2400)
  assert.equal(a.signSecretKey.length, 4032)
  assert.equal(Buffer.from(a.publicKeyEnc, 'base64url').length, 1184)
  assert.equal(Buffer.from(a.publicKeySign, 'base64url').length, 1952)
  assert.notEqual(a.publicKeyEnc, b.publicKeyEnc)
  assert.notEqual(a.publicKeySign, b.publicKeySign)
  assert.notEqual(a.keyFingerprint, b.keyFingerprint)
  assert.equal(a.keyFingerprint.length, 22)
  assert.equal(mod.keyFingerprint(a.publicKeyEnc, a.publicKeySign), a.keyFingerprint)
  assert.equal(mod.computeFingerprintSafe(a.publicKeyEnc, a.publicKeySign), a.keyFingerprint)
  assert.ok(mod.validateKemPublicKey(a.publicKeyEnc))
  assert.ok(mod.validateSignPublicKey(a.publicKeySign))
  assert.ok(mod.validateKeyPair(a.publicKeyEnc, a.publicKeySign, a.keyFingerprint))
  assert.equal(mod.validateKeyPair(a.publicKeyEnc, a.publicKeySign, 'Y1nVIb9DK-YQPp6qk_hh8X'), false)
  // 旧密码派生 API 已删除（Alpha 零兼容）
  assert.equal(typeof mod.deriveE2EEKeys, 'undefined', 'deriveE2EEKeys removed')
})

test('交易密码 verifier（PBKDF2-HMAC-SHA256，承载于服务端账号属性）：校验正确/错误密码、不回显明文；不同账号 salt 不同', async () => {
  const verifier = await mod.createTradeVerifier(ACCOUNT_ID, PASSWORD)
  assert.equal(verifier.v, 1)
  assert.equal(verifier.alg, 'PBKDF2-HMAC-SHA256')
  assert.equal(verifier.salt, `fde2e-trade-verifier-v1:${ACCOUNT_ID}`)
  assert.equal(verifier.hash.length, 43)
  assert.equal(JSON.stringify(verifier).includes(PASSWORD), false, 'verifier does not contain password')
  assert.equal(await mod.verifyTradeVerifier(ACCOUNT_ID, PASSWORD, verifier), true)
  assert.equal(await mod.verifyTradeVerifier(ACCOUNT_ID, 'wrong-password-123', verifier), false)
  const other = await mod.createTradeVerifier('11111111-2222-3333-4444-555555555555', PASSWORD)
  assert.notEqual(other.hash, verifier.hash)
  await assert.rejects(() => mod.createTradeVerifier('', PASSWORD), (error) => error.code === 'ACCOUNT_REQUIRED')
  await assert.rejects(() => mod.createTradeVerifier(ACCOUNT_ID, ''), (error) => error.code === 'PASSWORD_REQUIRED')
})

test('本地保险库 KEK（PBKDF2 600k, salt=fde2e-local-vault-v1:<account>）包裹/解开/错 KEK/替换公钥拒绝', async () => {
  const pair = mod.generateKeyPair()
  const kek = await deriveVaultKek(ACCOUNT_ID, PASSWORD)
  assert.equal(kek.length, 32)
  const wrappedKem = await mod.wrapSecret(kek, pair.kemSecretKey)
  const wrappedSign = await mod.wrapSecret(kek, pair.signSecretKey)
  const unlocked = await mod.unlockKeyPair(kek, {
    wrappedKemSecretKey: wrappedKem,
    wrappedSignSecretKey: wrappedSign,
    publicKeyEnc: pair.publicKeyEnc,
    publicKeySign: pair.publicKeySign,
  })
  assert.equal(unlocked.publicKeyEnc, pair.publicKeyEnc)
  assert.equal(unlocked.publicKeySign, pair.publicKeySign)
  assert.deepEqual(Array.from(unlocked.kemSecretKey), Array.from(pair.kemSecretKey))
  // 同密码同账号 KEK 确定；不同账号/不同密码不同
  const kek2 = await deriveVaultKek(ACCOUNT_ID, PASSWORD)
  assert.deepEqual(Array.from(kek2), Array.from(kek))
  const wrongKek = await deriveVaultKek(ACCOUNT_ID, 'wrong-password-123')
  const otherKek = await deriveVaultKek('11111111-2222-3333-4444-555555555555', PASSWORD)
  assert.notDeepEqual(Array.from(wrongKek), Array.from(kek))
  assert.notDeepEqual(Array.from(otherKek), Array.from(kek))
  await assert.rejects(() => mod.unwrapSecret(wrongKek, wrappedKem), (e) => e.code === 'DECRYPT_FAILED')
  await assert.rejects(() => mod.unwrapSecret(otherKek, wrappedKem), (e) => e.code === 'DECRYPT_FAILED')
  // 篡改包裹 → DECRYPT_FAILED
  const tampered = wrappedKem.slice(0, -4) + 'AAAA'
  await assert.rejects(() => mod.unwrapSecret(kek, tampered), (e) => e.code === 'DECRYPT_FAILED' || e.code === 'KEY_MISMATCH')
  // 公钥被替换（包裹内容与公钥不一致）→ KEY_MISMATCH
  const other = mod.generateKeyPair()
  await assert.rejects(
    () => mod.unlockKeyPair(kek, {
      wrappedKemSecretKey: wrappedKem,
      wrappedSignSecretKey: wrappedSign,
      publicKeyEnc: other.publicKeyEnc,
      publicKeySign: pair.publicKeySign,
    }),
    (e) => e.code === 'KEY_MISMATCH'
  )
})

// ---------------------------------------------------------------------------
// 3. 信封
// ---------------------------------------------------------------------------
test('trade 信封固定 msg+iv 与 golden 向量逐字节一致（v=2, info=fde2e-trade-envelope-v2；golden 公钥为固定测试向量）', async () => {
  const msg = new Uint8Array(32).fill(0x22)
  const iv = new Uint8Array(12).fill(0x33)
  const envelope = await mod.encryptEnvelope('trade', GOLDEN.derived.publicKeyEnc, GOLDEN.envelope.tradePayload, { msg, iv })
  assert.deepEqual(envelope, GOLDEN.envelope.trade)
  assert.equal(envelope.v, 2)
  assert.equal(envelope.alg, 'MLKEM768-HKDF-SHA3-AES256GCM')
  assert.equal(Buffer.from(envelope.kemCt, 'base64url').length, 1088)
  assert.equal(Buffer.from(envelope.iv, 'base64url').length, 12)
  assert.ok(Buffer.from(envelope.ct, 'base64url').length >= 17)
  assert.ok(mod.parseEnvelope(envelope, { purpose: 'trade' }))
  // golden 向量解密：用固定 golden 种子重建旧派生私钥（仅测试向量校验；生产无此派生）
  const { hkdf } = await import('@noble/hashes/hkdf.js')
  const { sha256 } = await import('@noble/hashes/sha2.js')
  const { sha3_256 } = await import('@noble/hashes/sha3.js')
  const { pbkdf2Async } = await import('@noble/hashes/pbkdf2.js')
  const seed = await pbkdf2Async(sha256, PASSWORD, new TextEncoder().encode(`fde2e-e2ee-v2:${ACCOUNT_ID}`), { c: 600_000, dkLen: 32 })
  const kemSeed = hkdf(sha3_256, seed, new TextEncoder().encode(ACCOUNT_ID), new TextEncoder().encode('fde2e-e2ee-kem-seed-v2'), 64)
  const goldenKem = ml_kem768.keygen(kemSeed)
  const decoded = await mod.decryptEnvelope('trade', goldenKem.secretKey, JSON.parse(JSON.stringify(envelope)))
  assert.deepEqual(decoded, GOLDEN.envelope.tradePayload)
})

test('dm 信封固定 msg+iv 与 golden 向量逐字节一致（v=1, info=fde2e-dm-v1；golden 公钥为固定测试向量）', async () => {
  const msg = new Uint8Array(32).fill(0x22)
  const iv = new Uint8Array(12).fill(0x33)
  const envelope = await mod.encryptEnvelope('dm', GOLDEN.derived.publicKeyEnc, GOLDEN.envelope.dmPayload, { msg, iv })
  assert.deepEqual(envelope, GOLDEN.envelope.dm)
  assert.equal(envelope.v, 1)
  const { hkdf } = await import('@noble/hashes/hkdf.js')
  const { sha256 } = await import('@noble/hashes/sha2.js')
  const { sha3_256 } = await import('@noble/hashes/sha3.js')
  const { pbkdf2Async } = await import('@noble/hashes/pbkdf2.js')
  const seed = await pbkdf2Async(sha256, PASSWORD, new TextEncoder().encode(`fde2e-e2ee-v2:${ACCOUNT_ID}`), { c: 600_000, dkLen: 32 })
  const kemSeed = hkdf(sha3_256, seed, new TextEncoder().encode(ACCOUNT_ID), new TextEncoder().encode('fde2e-e2ee-kem-seed-v2'), 64)
  const goldenKem = ml_kem768.keygen(kemSeed)
  const decoded = await mod.decryptEnvelope('dm', goldenKem.secretKey, envelope)
  assert.deepEqual(decoded, GOLDEN.envelope.dmPayload)
})

test('信封用途严格匹配：trade 信封不能按 dm 解/解析，反之亦然（负向）', async () => {
  const keys = mod.generateKeyPair()
  const tradeEnv = await mod.encryptEnvelope('trade', keys.publicKeyEnc, { text: 'trade' })
  const dmEnv = await mod.encryptEnvelope('dm', keys.publicKeyEnc, { text: 'dm' })
  assert.equal(mod.parseEnvelope(tradeEnv, { purpose: 'dm' }), null)
  assert.equal(mod.parseEnvelope(dmEnv, { purpose: 'trade' }), null)
  await assert.rejects(
    () => mod.decryptEnvelope('dm', keys.kemSecretKey, tradeEnv),
    (error) => error.code === 'INVALID_ENVELOPE'
  )
  await assert.rejects(
    () => mod.decryptEnvelope('trade', keys.kemSecretKey, dmEnv),
    (error) => error.code === 'INVALID_ENVELOPE'
  )
})

test('加解密往返：中文/嵌套/数组/null/空串', async () => {
  const keys = mod.generateKeyPair()
  const payload = { text: '你好世界 🚀', nested: { n: 42, list: [1, '二', null, { deep: true }] }, empty: '', nil: null }
  const envelope = await mod.encryptEnvelope('dm', keys.publicKeyEnc, payload)
  assert.deepEqual(await mod.decryptEnvelope('dm', keys.kemSecretKey, envelope), payload)
  const tradeEnvelope = await mod.encryptEnvelope('trade', keys.publicKeyEnc, payload)
  assert.deepEqual(await mod.decryptEnvelope('trade', keys.kemSecretKey, tradeEnvelope), payload)
})

test('错误私钥解密失败（DECRYPT_FAILED）且不泄露明文', async () => {
  const keys = mod.generateKeyPair()
  const wrong = mod.generateKeyPair()
  const secret = 'TOP-SECRET-CONTENT-XYZ'
  const envelope = await mod.encryptEnvelope('dm', keys.publicKeyEnc, { text: secret })
  await assert.rejects(
    () => mod.decryptEnvelope('dm', wrong.kemSecretKey, envelope),
    (error) => {
      assert.equal(error.code, 'DECRYPT_FAILED')
      assert.ok(!String(error.message).includes(secret), 'error message must not leak plaintext')
      assert.ok(!JSON.stringify(error).includes(secret), 'error object must not leak plaintext')
      return true
    }
  )
})

test('篡改 ct/kemCt/iv/alg/v 解密失败或解析拒绝', async () => {
  const keys = mod.generateKeyPair()
  const envelope = await mod.encryptEnvelope('dm', keys.publicKeyEnc, { text: 'secret', x: 1 })
  const flip = (value) => {
    const bytes = Buffer.from(value, 'base64url')
    bytes[Math.floor(bytes.length / 2)] ^= 0xff
    return bytes.toString('base64url')
  }
  // 篡改 ct（同长度）→ GCM 认证失败 DECRYPT_FAILED
  await assert.rejects(
    () => mod.decryptEnvelope('dm', keys.kemSecretKey, { ...envelope, ct: flip(envelope.ct) }),
    (error) => error.code === 'DECRYPT_FAILED'
  )
  // 篡改 kemCt（同长度）→ 共享秘密不同 → 认证失败 DECRYPT_FAILED（不会泄露明文）
  await assert.rejects(
    () => mod.decryptEnvelope('dm', keys.kemSecretKey, { ...envelope, kemCt: flip(envelope.kemCt) }),
    (error) => error.code === 'DECRYPT_FAILED'
  )
  // 篡改 iv → 认证失败
  await assert.rejects(
    () => mod.decryptEnvelope('dm', keys.kemSecretKey, { ...envelope, iv: flip(envelope.iv) }),
    (error) => {
      assert.ok(error.code === 'DECRYPT_FAILED' || error.code === 'INVALID_ENVELOPE')
      return true
    }
  )
  // 篡改 alg / v → 解析拒绝（不抛 DECRYPT_FAILED，直接 INVALID_ENVELOPE）
  await assert.rejects(
    () => mod.decryptEnvelope('dm', keys.kemSecretKey, { ...envelope, alg: 'P256-ECDH-AES-256-GCM' }),
    (error) => error.code === 'INVALID_ENVELOPE'
  )
  await assert.rejects(
    () => mod.decryptEnvelope('dm', keys.kemSecretKey, { ...envelope, v: 2 }),
    (error) => error.code === 'INVALID_ENVELOPE'
  )
})

test('非法信封被 parseEnvelope 拒绝（形状/长度/padding/上限/非对象）', async () => {
  const keys = mod.generateKeyPair()
  const envelope = await mod.encryptEnvelope('trade', keys.publicKeyEnc, { a: 1 })
  const p = mod.parseEnvelope
  assert.equal(p(null), null)
  assert.equal(p('not-an-object'), null)
  assert.equal(p([]), null)
  assert.equal(p({ ...envelope, v: 1 }, { purpose: 'trade' }), null, 'trade 信封 v 必须为 2')
  assert.equal(p({ ...envelope, alg: 'x' }), null)
  assert.equal(p({ ...envelope, kemCt: 'AAAA' }), null, 'kemCt 必须 1088B')
  assert.equal(p({ ...envelope, kemCt: envelope.kemCt.slice(0, -2) }), null)
  assert.equal(p({ ...envelope, iv: envelope.iv + '=' }), null, 'padding 拒绝')
  assert.equal(p({ ...envelope, iv: 'AAAA' }), null, 'iv 必须 12B')
  assert.equal(p({ ...envelope, ct: 'AAAA' }), null, 'ct 必须 ≥17B')
  assert.equal(p({ ...envelope, extra: 1 })?.ct, envelope.ct, '额外字段被忽略，返回规范形状')
  assert.equal(p({ ...envelope, extra: 'x'.repeat(70 * 1024) })?.ct, envelope.ct, '额外字段不计入信封大小')
  // ct 超过 64KB 上限
  const hugeCt = Buffer.alloc(65 * 1024).toString('base64url')
  assert.equal(p({ ...envelope, ct: hugeCt }, { purpose: 'trade' }), null, 'ct 超过信封上限拒绝')
  // 未给 purpose 时按 v 推断：v=1 视为 dm 信封（上限 5.5MB），v=2 视为 trade
  assert.equal(p({ ...envelope, v: 1 })?.v, 1)
  assert.equal(p({ ...envelope, v: 3 }), null, '未知 v 拒绝')
})

test('加密超限抛 ENVELOPE_TOO_LARGE（trade 64KB / dm 5.5MB）', async () => {
  const keys = mod.generateKeyPair()
  const tooBigTrade = { blob: 'x'.repeat(70 * 1024) }
  await assert.rejects(
    () => mod.encryptEnvelope('trade', keys.publicKeyEnc, tooBigTrade),
    (error) => error.code === 'ENVELOPE_TOO_LARGE'
  )
  await assert.rejects(
    () => mod.encryptEnvelope('dm', keys.publicKeyEnc, { blob: 'x'.repeat(5.6 * 1024 * 1024) }),
    (error) => error.code === 'ENVELOPE_TOO_LARGE'
  )
  // trade 信封 JSON 不超过 64KB（40KB 明文安全落在上限内；60KB 明文 base64 后超 64KB → 拒绝）
  const near = await mod.encryptEnvelope('trade', keys.publicKeyEnc, { blob: 'x'.repeat(40 * 1024) })
  assert.ok(Buffer.byteLength(JSON.stringify(near), 'utf8') <= 64 * 1024)
  await assert.rejects(
    () => mod.encryptEnvelope('trade', keys.publicKeyEnc, { blob: 'x'.repeat(60 * 1024) }),
    (error) => error.code === 'ENVELOPE_TOO_LARGE'
  )
  // 接收方公钥非法 → INVALID_PUBLIC_KEY
  await assert.rejects(
    () => mod.encryptEnvelope('trade', 'AAAA', { a: 1 }),
    (error) => error.code === 'INVALID_PUBLIC_KEY'
  )
})

test('validateKemPublicKey/validateSignPublicKey 拒绝非法长度与篡改（负向）', async () => {
  const keys = mod.generateKeyPair()
  // 合法
  assert.equal(mod.validateKemPublicKey(keys.publicKeyEnc), true)
  assert.equal(mod.validateSignPublicKey(keys.publicKeySign), true)
  // 非字符串 / 空 / padding / 非规范字符
  assert.equal(mod.validateKemPublicKey(null), false)
  assert.equal(mod.validateKemPublicKey(''), false)
  assert.equal(mod.validateKemPublicKey(`${keys.publicKeyEnc}=`), false)
  assert.equal(mod.validateKemPublicKey(keys.publicKeyEnc.replace(/-/g, '+') + '+'), false)
  // 截断/加长
  assert.equal(mod.validateKemPublicKey(keys.publicKeyEnc.slice(0, -4)), false)
  assert.equal(mod.validateKemPublicKey(keys.publicKeyEnc + 'AAAA'), false)
  assert.equal(mod.validateSignPublicKey(keys.publicKeySign.slice(0, -4)), false)
  assert.equal(mod.validateSignPublicKey(keys.publicKeySign + 'AAAA'), false)
  // 1184B 但 ML-KEM 模数不合法（0xff 填充）→ encapsulate 解析失败
  assert.equal(mod.validateKemPublicKey(b64u(new Uint8Array(1184).fill(0xff))), false)
  // 类型交叉：enc 公钥不能当 sign 公钥，反之亦然
  assert.equal(mod.validateSignPublicKey(keys.publicKeyEnc), false)
  assert.equal(mod.validateKemPublicKey(keys.publicKeySign), false)
  // 篡改一个字符（同长度）→ ML-KEM 模数校验在多数位置会失败；至少确保不再等于原公钥且
  // 若仍解析通过则指纹与签名公钥不再匹配（validateKeyPair 拒绝）
  const tampered = keys.publicKeyEnc.slice(0, 100) + (keys.publicKeyEnc[100] === 'A' ? 'B' : 'A') + keys.publicKeyEnc.slice(101)
  assert.notEqual(tampered, keys.publicKeyEnc)
  if (mod.validateKemPublicKey(tampered)) {
    assert.equal(mod.validateKeyPair(tampered, keys.publicKeySign, keys.keyFingerprint), false)
  }
})

// ---------------------------------------------------------------------------
// 4. 日志哈希链
// ---------------------------------------------------------------------------
const makeChain = async () => {
  const sender = mod.generateKeyPair()
  const senderAccountId = ACCOUNT_ID
  const receiver = mod.generateKeyPair()
  const receiverAccountId = '11111111-2222-3333-4444-555555555555'
  const keysByAccount = {
    [senderAccountId]: sender.publicKeySign,
    [receiverAccountId]: receiver.publicKeySign,
  }
  const resolve = (accountId) => keysByAccount[accountId] ?? null
  const messageId = 'msg-1'
  const envelope = { v: 1, alg: 'MLKEM768-HKDF-SHA3-AES256GCM', kemCt: 'x', iv: 'y', ct: 'z' }
  const envelopeHash = mod.computeEnvelopeHash(envelope)
  const anchor = mod.createSignedLogRecord(sender.signSecretKey, {
    messageId,
    seq: 0,
    type: 'anchor',
    payload: {
      messageId,
      fromAccountId: senderAccountId,
      toAccountId: receiverAccountId,
      messageType: 'text',
      createdAt: '2026-12-30T00:00:00.000Z',
      envelopeHash,
    },
    prevHash: '',
    signerAccountId: senderAccountId,
  })
  const sent = mod.createSignedLogRecord(receiver.signSecretKey, {
    messageId,
    seq: 1,
    type: 'sent',
    payload: { at: '2026-12-30T00:00:01.000Z' },
    prevHash: anchor.hash,
    signerAccountId: receiverAccountId,
  })
  const read = mod.createSignedLogRecord(receiver.signSecretKey, {
    messageId,
    seq: 2,
    type: 'read',
    payload: { at: '2026-12-30T00:00:02.000Z' },
    prevHash: sent.hash,
    signerAccountId: receiverAccountId,
  })
  const edit = mod.createSignedLogRecord(sender.signSecretKey, {
    messageId,
    seq: 3,
    type: 'edit',
    payload: { envelope, envelopeHash, at: '2026-12-30T00:00:03.000Z' },
    prevHash: read.hash,
    signerAccountId: senderAccountId,
  })
  const del = mod.createSignedLogRecord(sender.signSecretKey, {
    messageId,
    seq: 4,
    type: 'delete',
    payload: { at: '2026-12-30T00:00:04.000Z' },
    prevHash: edit.hash,
    signerAccountId: senderAccountId,
  })
  const recall = mod.createSignedLogRecord(sender.signSecretKey, {
    messageId,
    seq: 5,
    type: 'recall',
    payload: { at: '2026-12-30T00:00:05.000Z' },
    prevHash: del.hash,
    signerAccountId: senderAccountId,
  })
  return {
    sender,
    receiver,
    resolve,
    keysByAccount,
    messageId,
    envelope,
    envelopeHash,
    anchor,
    sent,
    read,
    edit,
    del,
    recall,
    records: [anchor, sent, read, edit, del, recall],
  }
}

test('日志链：anchor 形状/哈希/签名规范串符合契约', async () => {
  const chain = await makeChain()
  assert.equal(chain.anchor.seq, 0)
  assert.equal(chain.anchor.type, 'anchor')
  assert.equal(chain.anchor.prevHash, '')
  assert.equal(chain.anchor.signerAccountId, ACCOUNT_ID)
  // 手工重算 anchor 的 payloadHash/canonical/hash，确保规范串与契约逐字符一致
  const stable = mod.stableJson(chain.anchor.payload)
  const payloadHash = b64u(sha3_256(utf8(stable)))
  assert.equal(chain.anchor.payloadHash, payloadHash)
  const canonical = [
    'fde2e-dm-log-v1',
    chain.messageId,
    '0',
    'anchor',
    payloadHash,
    '',
  ].join('\n')
  assert.equal(mod.logCanonicalString(chain.anchor), canonical)
  assert.equal(
    chain.anchor.hash,
    b64u(sha3_256(utf8(`${canonical}\n${chain.anchor.signature}`))),
    'hash = base64url(sha3_256(utf8(canonical + "\n" + signature)))'
  )
  // stableJson 递归键排序
  assert.equal(mod.stableJson({ b: 1, a: { d: 2, c: [1, { z: 1, y: 2 }] } }), '{"a":{"c":[1,{"y":2,"z":1}],"d":2},"b":1}')
  // envelopeHash 使用稳定 JSON
  assert.equal(chain.envelopeHash, b64u(sha3_256(utf8(mod.stableJson(chain.envelope)))))
})

test('日志链：合法链（anchor + sent + read + edit + delete + recall）验证通过', async () => {
  const chain = await makeChain()
  const verified = mod.verifyLogChain(chain.records, chain.resolve)
  assert.equal(verified.ok, true, JSON.stringify(verified))
  assert.equal(verified.records.length, 6)
  // JSON 往返（IndexedDB 存储）后仍通过
  const roundtrip = JSON.parse(JSON.stringify(chain.records))
  const verified2 = mod.verifyLogChain(roundtrip, chain.resolve)
  assert.equal(verified2.ok, true, JSON.stringify(verified2))
})

test('日志链：每类篡改（payload/payloadHash/type/seq/prevHash/hash/签名/signer/messageId）拒绝', async () => {
  const chain = await makeChain()
  const clone = () => JSON.parse(JSON.stringify(chain.records))
  const bad = (records, expectedReason) => {
    const res = mod.verifyLogChain(records, chain.resolve)
    assert.equal(res.ok, false, `must reject (${expectedReason})`)
    assert.equal(res.reason, expectedReason, `reason=${res.reason} expected=${expectedReason}`)
    return res
  }
  // payload 篡改 → payloadHash 不再匹配
  {
    const records = clone()
    records[2].payload.at = 'TAMPERED'
    bad(records, 'SHAPE')
  }
  // payloadHash 篡改
  {
    const records = clone()
    records[1].payloadHash = chain.sent.payloadHash.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))
    bad(records, 'SHAPE')
  }
  // type 篡改（sent → read）→ canonical 变了，hash 不匹配
  {
    const records = clone()
    records[1].type = 'read'
    bad(records, 'HASH')
  }
  // seq 篡改（跳号）
  {
    const records = clone()
    records[2].seq = 5
    bad(records, 'SEQ')
  }
  // prevHash 篡改（第一处：sent 的 prevHash 不是 anchor.hash）
  {
    const records = clone()
    records[1].prevHash = records[0].prevHash // ''
    bad(records, 'PREV_HASH')
  }
  // hash 篡改
  {
    const records = clone()
    records[3].hash = chain.edit.hash.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))
    bad(records, 'HASH')
  }
  // 签名篡改（同长度改一位）→ 签名校验失败
  {
    const records = clone()
    const sig = Buffer.from(chain.read.signature, 'base64url')
    sig[100] ^= 0xff
    records[2].signature = sig.toString('base64url')
    const res = bad(records, 'HASH')
    void res
  }
  // 签名篡改但把 hash 一并改成与错误签名一致 → 必须靠签名校验拒绝（SIGNATURE）
  {
    const records = clone()
    const sig = Buffer.from(chain.read.signature, 'base64url')
    sig[100] ^= 0xff
    const forged = sig.toString('base64url')
    records[2].signature = forged
    const canonical = mod.logCanonicalString(records[2])
    records[2].hash = mod.computeLogHash(canonical, forged)
    bad(records, 'SIGNATURE')
  }
  // 用错误签名者（sender 代签 sent 记录：把 signerAccountId 改成 sender 但签名仍是 receiver 的）
  {
    const records = clone()
    records[1].signerAccountId = ACCOUNT_ID
    const canonical = mod.logCanonicalString(records[1])
    records[1].hash = mod.computeLogHash(canonical, records[1].signature)
    bad(records, 'SIGNATURE')
  }
  // 未知 signer（resolve 返回 null）
  {
    const records = clone()
    records[1].signerAccountId = 'unknown-account'
    const res = bad(records, 'SIGNER')
    assert.equal(res.code, 'LOG_UNKNOWN_SIGNER')
    assert.equal(res.index, 1)
  }
  // 不同 messageId 混链
  {
    const records = clone()
    const other = mod.createSignedLogRecord(chain.sender.signSecretKey, {
      messageId: 'other-msg',
      seq: 1,
      type: 'sent',
      payload: { at: 'x' },
      prevHash: records[0].hash,
      signerAccountId: ACCOUNT_ID,
    })
    records[1] = other
    const res = mod.verifyLogChain(records, chain.resolve)
    assert.equal(res.ok, false)
  }
})

test('日志链：乱序/缺 anchor/空链/anchor 位置错误拒绝', async () => {
  const chain = await makeChain()
  const clone = () => JSON.parse(JSON.stringify(chain.records))
  // 乱序（交换 1、2）
  {
    const records = clone()
    const tmp = records[1]
    records[1] = records[2]
    records[2] = tmp
    const res = mod.verifyLogChain(records, chain.resolve)
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'SEQ')
  }
  // 缺 anchor（从 seq=1 开始）
  {
    const records = clone().slice(1)
    const res = mod.verifyLogChain(records, chain.resolve)
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'SEQ')
  }
  // 空链
  assert.equal(mod.verifyLogChain([], chain.resolve).ok, false)
  assert.equal(mod.verifyLogChain(null, chain.resolve).ok, false)
  assert.equal(mod.verifyLogChain('x', chain.resolve).ok, false)
  // seq=0 不是 anchor（合法签名但 type=sent 占据 seq=0）
  {
    const records = clone()
    records[0] = mod.createSignedLogRecord(chain.sender.signSecretKey, {
      messageId: chain.messageId,
      seq: 0,
      type: 'sent',
      payload: { at: 'x' },
      prevHash: '',
      signerAccountId: ACCOUNT_ID,
    })
    const res = mod.verifyLogChain(records, chain.resolve)
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'ANCHOR')
  }
  // 第二条 anchor
  {
    const records = clone()
    const secondAnchor = mod.createSignedLogRecord(chain.sender.signSecretKey, {
      messageId: chain.messageId,
      seq: 1,
      type: 'anchor',
      payload: { ...chain.anchor.payload },
      prevHash: records[0].hash,
      signerAccountId: ACCOUNT_ID,
    })
    records[1] = secondAnchor
    const res = mod.verifyLogChain(records, chain.resolve)
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'TYPE')
  }
})

// ---------------------------------------------------------------------------
// 5. 性能基准（仅打印）
// ---------------------------------------------------------------------------
test('性能基准（派生/加解密/签名/验签/日志链耗时 ms，仅打印）', async () => {
  const t0 = performance.now()
  const keys = mod.generateKeyPair()
  const deriveMs = performance.now() - t0
  const t1 = performance.now()
  const env = await mod.encryptEnvelope('dm', keys.publicKeyEnc, { kind: 'text', text: 'benchmark payload '.repeat(20) })
  const encryptMs = performance.now() - t1
  const t2 = performance.now()
  await mod.decryptEnvelope('dm', keys.kemSecretKey, env)
  const decryptMs = performance.now() - t2
  const t3 = performance.now()
  const sig = mod.signCanonical(keys.signSecretKey, 'benchmark-canonic-string')
  const signMs = performance.now() - t3
  const t4 = performance.now()
  const ok = mod.verifyCanonicalSignature(keys.publicKeySign, 'benchmark-canonic-string', sig)
  const verifyMs = performance.now() - t4
  assert.equal(ok, true)
  const t5 = performance.now()
  const record = mod.createSignedLogRecord(keys.signSecretKey, {
    messageId: 'm',
    seq: 0,
    type: 'anchor',
    payload: { a: 1 },
    prevHash: '',
    signerAccountId: ACCOUNT_ID,
  })
  const chain = [record]
  const chainOk = mod.verifyLogChain(chain, () => keys.publicKeySign)
  const chainMs = performance.now() - t5
  assert.equal(chainOk.ok, true)
  console.log(
    `[e2ee benchmark] derive=${deriveMs.toFixed(1)}ms encrypt=${encryptMs.toFixed(1)}ms decrypt=${decryptMs.toFixed(1)}ms sign=${signMs.toFixed(2)}ms verify=${verifyMs.toFixed(2)}ms chain(1 rec)=${chainMs.toFixed(2)}ms`
  )
})
