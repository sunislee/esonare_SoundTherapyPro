/**
 * 【D3 · 2026-12-26】bytesToBase64 分块重构一致性回归锁。
 *
 * 背景：旧实现对整个 buffer 全程 string +=（7MB 文件在 Hermes 上 ~240 万次 +=，秒级 CPU + 字符串扩容抖动）。
 * 重构为 8KB 分块编码 + 余数 carry + 数组 join。base64 是写盘唯一编码通道（RNFS.writeFile/appendFile 'base64'），
 * 输出若有任何偏差 = 所有下载文件损坏，故以旧实现为基准逐字节对拍锁死。
 *
 * 覆盖：空数组 / 1-3 字节（padding 边界）/ 8191-8193（跨 8KB 块边界，驱动 carry 逻辑）/
 *       24578（多块连续 carry）/ ~1MB 随机（LCG 确定性伪随机，可复现）/ Buffer 标准 base64 交叉验证。
 */
import { bytesToBase64 } from '../DownloaderService';

// tsconfig 未含 @types/node（项目基线态，与 ghostCall.test.ts 同款处理）——Buffer 仅在测试运行时交叉验证用。
declare const Buffer: any;

// 与 DownloaderService.ghostCall.test.ts 同款最小 mock：让真实 DownloaderService 可在 node/jest 加载。
jest.mock('@dr.pogodin/react-native-fs', () => ({
  DocumentDirectoryPath: '/data/test/files',
  CachesDirectoryPath: '/data/test/caches',
  exists: jest.fn(), stat: jest.fn(), mkdir: jest.fn(),
  writeFile: jest.fn(), appendFile: jest.fn(), moveFile: jest.fn(), unlink: jest.fn(),
}));

jest.mock('../../config/ResourceConfig', () => ({
  NOISE_REDUCTION_RESOURCES: [],
  SORTED_RESOURCES: [],
  RESOURCE_MAP: {},
  SCENE_BACKGROUND_RESOURCES: [],
}));

jest.mock('../../constants/audioAssets', () => ({
  AUDIO_MANIFEST: [], ASSET_LIST: [], getAssetUrls: () => [],
  getLocalPath: (_c: string, fn: string) => `/data/test/files/audio_resources/${fn}`,
  IS_GOOGLE_PLAY_VERSION: false,
  BUILTIN_SCENE_IDS: [],
}));

/** 旧实现（2026-12-26 重构前原样）——一致性对拍基准，勿"优化"本函数。 */
const legacyBytesToBase64 = (bytes: Uint8Array): string => {
    const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i];
        const hasB1 = i + 1 < bytes.length;
        const hasB2 = i + 2 < bytes.length;
        const b1 = hasB1 ? bytes[i + 1] : 0;
        const b2 = hasB2 ? bytes[i + 2] : 0;
        out += CHARS[b0 >> 2];
        out += CHARS[((b0 & 0x3) << 4) | (b1 >> 4)];
        out += hasB1 ? CHARS[((b1 & 0xF) << 2) | (b2 >> 6)] : '=';
        out += hasB2 ? CHARS[b2 & 0x3F] : '=';
    }
    return out;
};

/** 确定性伪随机（LCG），保证测试可复现。 */
const makeRandom = (n: number): Uint8Array => {
    const arr = new Uint8Array(n);
    let seed = 123456789;
    for (let i = 0; i < n; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        arr[i] = seed & 0xff;
    }
    return arr;
};

describe('bytesToBase64 分块重构一致性（D3 · 2026-12-26）', () => {
    const sizes = [
        0,                  // 空数组
        1, 2,               // 单字节余数 padding（= / ==）
        3,                  // 恰好一组，无 padding
        8191,               // 块边界-1（8191 = 3*2730 + 1，块尾余 1）
        8192,               // 恰好一块（8192 = 3*2730 + 2，块尾余 2 → carry）
        8193,               // 跨块（第二块只有 1 字节 + carry 2 = 3 → 一组）
        8192 * 3 + 2,       // 多块连续 carry
        1024 * 1024 + 777,  // ~1MB 随机（多块 + padding 组合）
    ];

    it.each(sizes)('%i 字节：新旧实现输出逐字节一致', (size) => {
        const input = makeRandom(size);
        expect(bytesToBase64(input)).toBe(legacyBytesToBase64(input));
    });

    it('与 Node Buffer 标准 base64 交叉验证（300 字节随机）', () => {
        const input = makeRandom(300);
        expect(bytesToBase64(input)).toBe(Buffer.from(input).toString('base64'));
    });

    it('padding 语义：余 1 字节以 == 结尾、余 2 字节以 = 结尾、整除无 padding', () => {
        const one = new Uint8Array([0xfb, 0xff, 0xff, 0xfb]);           // 4 字节 → 余 1
        const two = new Uint8Array([0xfb, 0xff, 0xff, 0xfb, 0x00]);      // 5 字节 → 余 2
        const three = new Uint8Array([0xfb, 0xff, 0xff]);                 // 3 字节 → 整除
        expect(bytesToBase64(one)).toMatch(/==$/);
        expect(bytesToBase64(two)).toMatch(/=$/);
        expect(bytesToBase64(three)).not.toMatch(/=/);
        // 与旧实现同基准再对拍一次（防正则误判）
        expect(bytesToBase64(one)).toBe(legacyBytesToBase64(one));
        expect(bytesToBase64(two)).toBe(legacyBytesToBase64(two));
        expect(bytesToBase64(three)).toBe(legacyBytesToBase64(three));
    });

    it('全 0x00 / 全 0xFF 极值输入一致', () => {
        const zeros = new Uint8Array(9000);                                // 全 0，跨块
        const ones = new Uint8Array(9000).fill(0xff);                      // 全 1（////+/ 极值字符）
        expect(bytesToBase64(zeros)).toBe(legacyBytesToBase64(zeros));
        expect(bytesToBase64(ones)).toBe(legacyBytesToBase64(ones));
        expect(bytesToBase64(ones)).toBe(Buffer.from(ones).toString('base64'));
    });
});