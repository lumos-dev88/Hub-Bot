export { DEFAULT_DEVTAILOR_PORT, resolveDevTailorPort } from "../../core/env.js";

export {
  DevTailorGateway,
  createDevTailorGateway,
  getActiveDevTailorGateway,
  setActiveDevTailorGateway,
} from "./gateway.js";
export type { DevTailorGatewayOptions, DevTailorGatewayStartResult } from "./gateway.js";

export {
  DevTailorServer,
  DEVTAILOR_PROTOCOL_VERSION,
  ACTIVE_CLIENT_GRACE_MS,
  DEVTAILOR_PROJECT_HEADER,
  WS_CLOSE_REPLACED,
} from "./server.js";
export type {
  DevTailorServerOptions,
  DevTailorRouteContext,
  DevTailorRouteHandler,
  DeviceViewport,
  ToolStatusValue,
  ExchangedPairResult,
  PairedBotIdentity,
  BotHistoryMessage,
  BotHistorySnapshot,
  BotReviewInput,
} from "./server.js";

export { createBrowserTools, listBrowserTools, NO_ACTIVE_TAB_HINT } from "./browser-tools.js";
export type { BrowserToolRunner, BrowserToolDescriptor, BrowserToolCallResult } from "./browser-tools.js";

export { createBrowserToolDefinitions, isBrowserToolName } from "./browser-tool-definitions.js";
export type { BrowserToolDefinition } from "./browser-tool-definitions.js";

export { BrowserActionRouter } from "./browser-action-router.js";
export type {
  BrowserActionName,
  BrowserActionEvent,
  BrowserActionResult,
  BrowserContextState,
} from "./browser-action-types.js";

export { DesignDocs, DesignDocsError, designProjectSegment } from "./design-docs.js";
export { mountDesignDocs } from "./design-docs-mount.js";
export type { DesignDocsMountOptions } from "./design-docs-mount.js";

export { mountElementRoutes } from "./element-mount.js";
export { handleElementTargets, publicElementTarget } from "./element-routes.js";
export type { ElementTargetStore } from "./element-routes.js";
export { isLocalElementAction, runLocalElementAction } from "./element-local.js";

export {
  guardRequest,
  validateExtensionOrigin,
  validateExtensionClientHeader,
  formatDenyLog,
  DEVTAILOR_TOKEN_HEADER,
  EXTENSION_CLIENT_HEADER,
  EXTENSION_ID_ENV,
} from "./guard.js";
export type { GuardResult } from "./guard.js";

export { imagesDir, saveDataImage, pruneOldImages } from "./images.js";
export { saveInboundImage, saveInboundImages, projectImagesDir } from "./inbound-images.js";
export { buildPrompt } from "./prompt-builder.js";
export type { ReviewPromptPayload, ReviewItem, ReviewReference } from "./prompt-builder.js";
export { buildReviewContent } from "./review-content.js";
export type { ReviewContent, BuildReviewContentOptions } from "./review-content.js";

export { SessionStore } from "./store/session-store.js";
export type { StoredSession, StoredMessage, StoredElementTarget, LogFn } from "./store/types.js";
