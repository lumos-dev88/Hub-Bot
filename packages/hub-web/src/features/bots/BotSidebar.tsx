import { useMemo, useState } from "react";
import { Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getFrameworkMeta, type BotConfig } from "./catalog";
import { getChannelIcon } from "./channelIcons";

interface Props {
  bots: BotConfig[];
  selectedBotId: string | null;
  hubVersion: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
}

export function BotSidebar({ bots, selectedBotId, hubVersion, onSelect, onCreate }: Props) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q
      ? bots.filter((bot) =>
          `${bot.name} ${bot.description} ${getFrameworkMeta(bot.framework).name}`
            .toLowerCase()
            .includes(q),
        )
      : bots;
  }, [bots, query]);

  return (
    <aside className="flex h-full w-[272px] shrink-0 flex-col border-r border-white/[.05] bg-[rgba(11,11,16,.62)]">
      <div className="space-y-3 p-3.5">
        <div className="flex items-center gap-2.5">
          <div className="grid size-8 place-items-center rounded-lg bg-gradient-to-br from-indigo-400 to-indigo-700 font-bold text-white">
            B
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-semibold">我的 Bots</div>
            <div className="font-mono text-[10px] text-[var(--text-4)]">
              Hub-Bot v{hubVersion} · {bots.length} 个
            </div>
          </div>
          <Button size="sm" onClick={onCreate}>
            <Plus className="size-3" />
            创建
          </Button>
        </div>
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--text-4)]" />
          <Input
            className="pl-8"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索 Bot 或框架…"
          />
        </div>
      </div>
      <div className="flex-1 space-y-1.5 overflow-y-auto px-2.5 pb-3">
        {filtered.map((bot) => {
          const fw = getFrameworkMeta(bot.framework);
          return (
            <button
              key={bot.id}
              type="button"
              onClick={() => onSelect(bot.id)}
              className={`w-full rounded-lg border p-3 text-left transition ${
                bot.id === selectedBotId
                  ? "border-indigo-500/30 bg-indigo-500/10"
                  : "border-transparent hover:bg-white/[.035]"
              }`}
            >
              <div className="flex items-center gap-2">
                <span className="grid size-8 place-items-center rounded-lg bg-white/[.055] font-mono text-[10px] text-indigo-300">
                  {fw.badge}
                </span>
                <span className="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--text-0)]">
                  {bot.name}
                </span>
                <span
                  className={`size-1.5 rounded-full ${
                    bot.status === "running"
                      ? "bg-emerald-400 shadow-[0_0_7px_rgba(74,222,128,.5)]"
                      : bot.status === "error"
                        ? "bg-red-400 shadow-[0_0_7px_rgba(248,113,113,.5)]"
                        : "bg-[var(--text-4)]"
                  }`}
                />
              </div>
              <div className="mt-2 flex gap-1.5">
                {bot.channels.slice(0, 4).map((channel) => {
                  const Icon = getChannelIcon(channel);
                  return (
                    <span key={channel} title={channel} className="text-[var(--text-3)]">
                      <Icon size={12} />
                    </span>
                  );
                })}
              </div>
            </button>
          );
        })}
      </div>
    </aside>
  );
}
