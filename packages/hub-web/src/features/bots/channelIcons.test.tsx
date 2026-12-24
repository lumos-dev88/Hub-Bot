import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CHANNEL_ICON, IconChannel, getChannelIcon } from "./channelIcons";

describe("channelIcons", () => {
  test("exposes strictly the four supported channel icons", () => {
    expect(Object.keys(CHANNEL_ICON).sort()).toEqual(
      ["devtailor", "dingtalk", "feishu", "wechat"],
    );
  });

  test("returns and renders dedicated SVG icons for wechat, dingtalk, feishu, and devtailor", () => {
    for (const type of ["wechat", "dingtalk", "feishu", "devtailor"] as const) {
      const Icon = getChannelIcon(`  ${type.toUpperCase()} `);
      expect(Icon).toBe(CHANNEL_ICON[type]);
      expect(Icon).not.toBe(IconChannel);
      const html = renderToStaticMarkup(<Icon size={18} />);
      expect(html).toContain("<svg");
      expect(html).toContain("<path");
    }
  });

  test("falls back to IconChannel for removed legacy channels and unknown keys", () => {
    for (const legacy of ["homeland", "telegram", "imessage", "unknown", "", undefined, null]) {
      const Fallback = getChannelIcon(legacy);
      expect(Fallback).toBe(IconChannel);
    }
    expect(renderToStaticMarkup(<IconChannel size={18} />)).toContain("<svg");
  });
});
