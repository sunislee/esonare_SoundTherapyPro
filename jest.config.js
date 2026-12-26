module.exports = {
  preset: 'react-native',
  // gesture-handler 自带 jestSetup（副作用式注册 jest.mock，须在测试框架初始化期执行）。
  //   App.test.tsx 渲染整棵 App 树会触达 RNGestureHandlerModule TurboModule，无原生实现即崩。
  setupFiles: ['react-native-gesture-handler/jestSetup'],
  // 原生模块 mock 注入（netinfo / reanimated 等），详见 jest.setup.js
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  // 图片/字体等二进制资源 stub 成字符串，避免 node_modules 内包的 .png 被当 JS 解析而 SyntaxError。
  moduleNameMapper: {
    '\\.(png|jpg|jpeg|gif|webp|psd|mp4)$': '<rootDir>/__mocks__/fileMock.js',
  },
  // 【pnpm 兼容 · 2026-12-26】RN preset 默认的 transformIgnorePatterns
  //   node_modules/(?!((jest-)?react-native|@react-native(-community)?)/)
  // 在 pnpm 的 .pnpm 目录结构下失效：外层 node_modules/.pnpm 命中 ignore 规则，
  // 导致 react-native 内部 ESM 文件（jest/setup.js 等）不被 Babel 转换，
  // 所有测试套件在加载期即抛 "Cannot use import statement outside a module"。
  // 修复：外层放行 .pnpm 段；内层 node_modules/<pkg> 段仍按白名单过滤，
  // 非白名单包（lodash 等 CJS 依赖）维持"不转换"的原有行为不变。
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?|\\.pnpm)/)',
  ],
};
