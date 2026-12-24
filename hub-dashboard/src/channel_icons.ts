import type { FC } from "react";

import {
  IconChannel,
  IconDevtailor,
  IconFeishu,
  IconHomeland,
  IconIMessage,
  IconTelegram,
  IconWechat,
} from "./icons";

export type ChannelIcon = FC<{ size?: number; [k: string]: unknown }>;

export const CHANNEL_ICON = {
  wechat: IconWechat,
  telegram: IconTelegram,
  feishu: IconFeishu,
  imessage: IconIMessage,
  homeland: IconHomeland,
  devtailor: IconDevtailor,
} satisfies Record<string, ChannelIcon>;

export function getChannelIcon(key: string | null | undefined): ChannelIcon {
  const normalizedKey = key?.trim().toLowerCase();
  if (normalizedKey && Object.hasOwn(CHANNEL_ICON, normalizedKey)) {
    return CHANNEL_ICON[normalizedKey as keyof typeof CHANNEL_ICON];
  }
  return IconChannel;
}
