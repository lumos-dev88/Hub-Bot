/* eslint-disable react-refresh/only-export-components */
import type { FC } from "react";
import type { BotChannelType } from "./catalog";

export type ChannelIcon = FC<{ size?: number; [k: string]: unknown }>;

export const IconWechat: ChannelIcon = ({ size = 16, ...p }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" {...p}>
    <path
      d="M8.5 4C4.9 4 2 6.5 2 9.6c0 1.7.9 3.2 2.4 4.2l-.6 2 2.3-1.2c.8.2 1.6.3 2.4.3h.5a5.2 5.2 0 0 1-.2-1.3c0-3.1 2.9-5.6 6.5-5.6h.7C15.5 5.5 12.3 4 8.5 4zM6.5 8.5a.9.9 0 1 1 0-1.8.9.9 0 0 1 0 1.8zm4 0a.9.9 0 1 1 0-1.8.9.9 0 0 1 0 1.8z"
      fill="currentColor"
    />
    <path
      d="M22 13.8c0-2.7-2.6-4.9-5.9-4.9-3.4 0-6 2.2-6 4.9s2.6 4.9 6 4.9c.7 0 1.4-.1 2-.3l1.9 1-.5-1.7c1.5-.9 2.5-2.3 2.5-3.9zm-8 .8a.8.8 0 1 1 0-1.6.8.8 0 0 1 0 1.6zm4 0a.8.8 0 1 1 0-1.6.8.8 0 0 1 0 1.6z"
      fill="currentColor"
    />
  </svg>
);

export const IconDingTalk: ChannelIcon = ({ size = 16, ...p }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" {...p}>
    <path
      d="M4.3 4.2c-.5-.1-.8.4-.4.8l4.7 4.7c.3.3.2.8-.2.9l-3.1.9c-.5.1-.6.7-.1 1l4.8 2.8c.3.2.4.6.2.9L8.3 19c-.3.4.2.9.6.7l11-5.8c.5-.3.5-1 0-1.3l-4.5-2.4 2.7-1.5c.5-.3.4-.9-.1-1.1L4.3 4.2z"
      fill="currentColor"
    />
    <path
      d="M14.2 15.2 11.4 21l5.5-4.3-2.3-.3.9-1.2h-1.3z"
      fill="currentColor"
      opacity=".72"
    />
  </svg>
);

export const IconFeishu: ChannelIcon = ({ size = 16, ...p }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" {...p}>
    <path
      d="M3 6.5C3 5.1 4.1 4 5.5 4h7c1.4 0 2.5 1.1 2.5 2.5V10H3V6.5z"
      fill="currentColor"
      opacity=".5"
    />
    <path
      d="M3 11h14.5c1.9 0 3.5 1.6 3.5 3.5 0 2.5-2 4.5-4.5 4.5H8c-2.8 0-5-2.2-5-5V11z"
      fill="currentColor"
    />
  </svg>
);

export const IconDevtailor: ChannelIcon = ({ size = 16, ...p }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" {...p}>
    <path
      d="M5 4h6.5a8 8 0 0 1 0 16H5V4zm4 4v8h2.5a4 4 0 0 0 0-8H9z"
      fill="currentColor"
    />
    <path
      d="m16.5 3 1 2 2 1-2 1-1 2-1-2-2-1 2-1 1-2z"
      fill="currentColor"
      opacity=".65"
    />
  </svg>
);

export const IconChannel: ChannelIcon = ({ size = 16, ...p }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinecap="round"
    strokeLinejoin="round"
    {...p}
  >
    <circle cx="12" cy="12" r="3" />
    <circle cx="5" cy="6" r="2" />
    <circle cx="19" cy="6" r="2" />
    <circle cx="12" cy="20" r="2" />
    <path d="m6.7 7.2 3 2.8m7.6-2.8-3 2.8M12 15v3" />
  </svg>
);

export const CHANNEL_ICON: Record<BotChannelType, ChannelIcon> = {
  wechat: IconWechat,
  dingtalk: IconDingTalk,
  feishu: IconFeishu,
  devtailor: IconDevtailor,
};

export function getChannelIcon(key: string | null | undefined): ChannelIcon {
  const normalizedKey = key?.trim().toLowerCase();
  if (normalizedKey && Object.hasOwn(CHANNEL_ICON, normalizedKey)) {
    return CHANNEL_ICON[normalizedKey as BotChannelType];
  }
  return IconChannel;
}
