import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { CHANNEL_ICON, getChannelIcon } from "./src/channel_icons";

describe("getChannelIcon", () => {
  test("returns and renders the dedicated devtailor icon", () => {
    const DevtailorIcon = getChannelIcon("devtailor");

    expect(DevtailorIcon).toBe(CHANNEL_ICON.devtailor);
    expect(renderToStaticMarkup(<DevtailorIcon size={18} />)).toContain("<svg");
  });

  test("returns a renderable fallback for unknown and missing channels", () => {
    const UnknownIcon = getChannelIcon("agy-unregistered-channel");
    const MissingIcon = getChannelIcon(undefined);

    expect(UnknownIcon).toBe(MissingIcon);
    expect(UnknownIcon).not.toBe(CHANNEL_ICON.devtailor);
    expect(renderToStaticMarkup(<UnknownIcon size={18} />)).toContain("<svg");
  });
});
