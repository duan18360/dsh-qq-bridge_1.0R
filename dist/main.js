#!/usr/bin/env node
import { runCli } from './cli/index.js';
void runCli(process.argv.slice(2)).catch((err) => {
    // 未预期异常可能含路径/账号/凭据：顶层只输出固定安全文案。
    console.error('[dsh-qq-bridge] cli failed (details suppressed)');
    process.exitCode = 1;
});
