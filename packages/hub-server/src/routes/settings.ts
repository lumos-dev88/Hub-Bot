/**
 * Hub-Bot — Global Settings HTTP Routes (`/api/settings/quiet-hours`)
 */

import {
  apiError,
  apiErrorFromUnknown,
  apiOk,
  resolveRequestId,
} from "../core/http.js";
import {
  nullishToUndefined,
  parseBodyWithSchema,
  z,
} from "../core/schema.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";

const PutQuietHoursBodySchema = z.object({
  enabled: z.boolean({ error: "字段 enabled 必须是布尔值" }),
  startHour: z
    .number({ error: "字段 startHour 必须是 0..23 的整数" })
    .int("字段 startHour 必须是 0..23 的整数")
    .min(0, "字段 startHour 不能小于 0")
    .max(23, "字段 startHour 不能大于 23"),
  endHour: z
    .number({ error: "字段 endHour 必须是 0..23 的整数" })
    .int("字段 endHour 必须是 0..23 的整数")
    .min(0, "字段 endHour 不能小于 0")
    .max(23, "字段 endHour 不能大于 23"),
  timezoneOffsetMinutes: nullishToUndefined(
    z
      .number({ error: "字段 timezoneOffsetMinutes 必须是整数分钟偏移量" })
      .int("字段 timezoneOffsetMinutes 必须是整数")
      .min(-720, "timezoneOffsetMinutes 不能小于 -720")
      .max(840, "timezoneOffsetMinutes 不能大于 840"),
  ),
});

export async function handleSettingsRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (routePath !== "/settings" && !routePath.startsWith("/settings/")) {
    return null;
  }

  try {
    if (routePath === "/settings/quiet-hours") {
      if (req.method === "GET") {
        return apiOk(requestId, { quietHours: manager.quietHours.getConfig() });
      }
      if (req.method === "PUT") {
        const body = await parseBodyWithSchema(req, PutQuietHoursBodySchema);
        const quietHours = manager.quietHours.saveConfig(body);
        return apiOk(requestId, { quietHours });
      }
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
