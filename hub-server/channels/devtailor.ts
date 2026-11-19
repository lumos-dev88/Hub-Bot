/**
 * DevTailor 通道入口——Hub loader 只加载 channels/*.ts 顶层文件，实现在 channels/devtailor/。
 * 默认监听 127.0.0.1:34781（可用 DEVTAILOR_PORT 覆盖，仅测试/调试）。设计与守卫规则见 DEVTAILOR.md。
 */
import { createDevTailorPlugin } from "./devtailor/plugin.js";

export default createDevTailorPlugin();
