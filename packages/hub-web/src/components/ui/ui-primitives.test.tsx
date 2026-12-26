import { describe, expect, it } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Alert, AlertDescription, AlertTitle, alertVariants } from "./alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  ConfirmDialog,
} from "./alert-dialog";
import { Avatar, AvatarFallback, AvatarImage } from "./avatar";
import { Badge, badgeVariants } from "./badge";
import { Button, buttonVariants } from "./button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "./card";
import { Checkbox } from "./checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./collapsible";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./dropdown-menu";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyMedia,
  EmptyTitle,
} from "./empty";
import { Input } from "./input";
import {
  Popover,
  PopoverAnchor,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
} from "./popover";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "./select";
import { Separator } from "./separator";
import { Skeleton } from "./skeleton";
import { Switch } from "./switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs";
import { Textarea } from "./textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip";
import { BotContextMenu } from "@/features/bots/BotContextMenu";
import {
  RemoteChangesDiffSplit,
  VirtualizedDiffViewer,
} from "@/features/nodes/RemoteChangesDiffSidebar";
import { RemoteChangesPrMergeBar } from "@/features/nodes/RemoteChangesPrMergeBar";
import { RemoteChangesWorktreesStrip } from "@/features/nodes/RemoteChangesWorktreesStrip";

const UI_DIR = path.resolve(import.meta.dir);
const SRC_DIR = path.resolve(UI_DIR, "..", "..");
const FEATURES_DIR = path.join(SRC_DIR, "features");

function collectTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectTsxFiles(full));
    } else if (entry.endsWith(".tsx") && !entry.endsWith(".test.tsx")) {
      results.push(full);
    }
  }
  return results;
}

const WAVE2_BUSINESS_FILES = [
  "features/nodes/EdgeNodesView.tsx",
  "features/nodes/PairNodeModal.tsx",
  "features/nodes/RemoteBotModal.tsx",
  "features/nodes/SystemDoctorModal.tsx",
  "features/nodes/RemoteChangesModal.tsx",
  "features/nodes/RemoteChangesDiffSidebar.tsx",
  "features/nodes/RemoteChangesPrMergeBar.tsx",
  "features/nodes/RemoteChangesWorktreesStrip.tsx",
  "features/bots/BotModal.tsx",
  "features/bots/ChannelBindModal.tsx",
  "features/native-chat/BotMemoryTab.tsx",
  "features/desktop/ProjectRowModal.tsx",
  "features/desktop/TableSchemaModal.tsx",
  "features/desktop/CommandPaletteModal.tsx",
  "features/mcp/McpServerModal.tsx",
  "features/mcp/McpGatewayView.tsx",
];

const WAVE1_BUSINESS_FILES = [
  "features/bots/BotContextMenu.tsx",
  "features/bots/WorkspaceSwitcher.tsx",
  "features/bots/BlackboardModal.tsx",
  "features/bots/FolderPickerModal.tsx",
  "features/native-chat/BotContextDrawer.tsx",
  "features/native-chat/TranscriptMessageRow.tsx",
  "features/native-chat/NativeComposer.tsx",
  "features/native-chat/TtsSettingsModal.tsx",
];

describe("HUB-41 — shadcn/Radix UI primitives & Wave 1 standards", () => {
  it("exports all required unified Radix primitives and compound subcomponents", () => {
    const exportsToVerify = [
      Dialog,
      DialogTrigger,
      DialogContent,
      DialogHeader,
      DialogBody,
      DialogFooter,
      DialogTitle,
      DialogDescription,
      DialogClose,
      AlertDialog,
      AlertDialogTrigger,
      AlertDialogContent,
      AlertDialogHeader,
      AlertDialogFooter,
      AlertDialogTitle,
      AlertDialogDescription,
      AlertDialogAction,
      AlertDialogCancel,
      ConfirmDialog,
      DropdownMenu,
      DropdownMenuTrigger,
      DropdownMenuContent,
      DropdownMenuItem,
      DropdownMenuLabel,
      DropdownMenuSeparator,
      DropdownMenuShortcut,
      DropdownMenuSub,
      DropdownMenuSubTrigger,
      DropdownMenuSubContent,
      DropdownMenuRadioGroup,
      DropdownMenuRadioItem,
      Collapsible,
      CollapsibleTrigger,
      CollapsibleContent,
      Popover,
      PopoverTrigger,
      PopoverAnchor,
      PopoverClose,
      PopoverContent,
      Select,
      SelectGroup,
      SelectValue,
      SelectTrigger,
      SelectContent,
      SelectLabel,
      SelectItem,
      SelectSeparator,
      TooltipProvider,
      Tooltip,
      TooltipTrigger,
      TooltipContent,
      Avatar,
      AvatarImage,
      AvatarFallback,
      Checkbox,
      Input,
      Textarea,
      Skeleton,
      Switch,
      Separator,
      Tabs,
      TabsList,
      TabsTrigger,
      TabsContent,
      Alert,
      AlertTitle,
      AlertDescription,
      Empty,
      EmptyMedia,
      EmptyTitle,
      EmptyDescription,
      EmptyContent,
      Card,
      CardHeader,
      CardTitle,
      CardDescription,
      CardContent,
      CardFooter,
      Button,
      Badge,
    ];
    for (const item of exportsToVerify) {
      expect(item).toBeDefined();
    }
  });

  it("renders Button (including asChild via Slot.Root), Badge, Alert, Empty, Card, Switch, Tabs, Separator", () => {
    const asChildHtml = renderToStaticMarkup(
      <Button asChild variant="default" size="sm">
        <a href="#go">立即前往</a>
      </Button>,
    );
    expect(asChildHtml).toContain("<a ");
    expect(asChildHtml).toContain('data-slot="button"');
    expect(asChildHtml).toContain("bg-[#0071E3]");
    expect(asChildHtml).toContain("立即前往");

    expect(buttonVariants({ variant: "destructive", size: "xs" })).toContain("bg-[#FF3B30]");
    expect(badgeVariants({ variant: "warning" })).toContain("text-[#B64400]");
    expect(alertVariants({ variant: "destructive" })).toContain("text-[#D70015]");

    const badgeHtml = renderToStaticMarkup(<Badge variant="info">待验收</Badge>);
    expect(badgeHtml).toContain('data-slot="badge"');
    expect(badgeHtml).toContain("待验收");

    const alertHtml = renderToStaticMarkup(
      <Alert variant="destructive">
        <AlertTitle>操作失败</AlertTitle>
        <AlertDescription>网络超时</AlertDescription>
      </Alert>,
    );
    expect(alertHtml).toContain('role="alert"');
    expect(alertHtml).toContain("操作失败");
    expect(alertHtml).toContain("网络超时");

    const emptyHtml = renderToStaticMarkup(
      <Empty>
        <EmptyTitle>暂无条目</EmptyTitle>
        <EmptyDescription>稍后再来</EmptyDescription>
      </Empty>,
    );
    expect(emptyHtml).toContain('data-slot="empty"');
    expect(emptyHtml).toContain("暂无条目");

    const cardHtml = renderToStaticMarkup(
      <Card>
        <CardHeader>
          <CardTitle>标题</CardTitle>
          <CardDescription>描述</CardDescription>
        </CardHeader>
        <CardContent>正文</CardContent>
        <CardFooter>页脚</CardFooter>
      </Card>,
    );
    expect(cardHtml).toContain('data-slot="card-title"');
    expect(cardHtml).toContain('data-slot="card-footer"');

    const switchHtml = renderToStaticMarkup(
      <Switch checked={true} aria-label="启用语音" />,
    );
    expect(switchHtml).toContain('role="switch"');
    expect(switchHtml).toContain('aria-checked="true"');

    const tabsHtml = renderToStaticMarkup(
      <Tabs defaultValue="needs-you">
        <TabsList>
          <TabsTrigger value="needs-you">待处理</TabsTrigger>
          <TabsTrigger value="roadmap">规划</TabsTrigger>
        </TabsList>
        <TabsContent value="needs-you">待处理列表</TabsContent>
      </Tabs>,
    );
    expect(tabsHtml).toContain('role="tablist"');
    expect(tabsHtml).toContain('role="tab"');
    expect(tabsHtml).toContain("待处理列表");

    const sepHtml = renderToStaticMarkup(<Separator />);
    expect(sepHtml).toContain('data-slot="separator"');
  });

  it("renders closed ConfirmDialog and null-target BotContextMenu without error", () => {
    const closedConfirm = renderToStaticMarkup(
      <ConfirmDialog
        open={false}
        title="删除 Agent"
        description="删除后不可恢复"
        variant="destructive"
        onOpenChange={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(closedConfirm).toBe("");

    const nullMenu = renderToStaticMarkup(
      <BotContextMenu
        target={null}
        allBots={[]}
        channels={[]}
        onClose={() => {}}
        onRenameOrIdentity={() => {}}
        onEditFramework={() => {}}
        onOpenChannelBind={() => {}}
        onOpenFullDetails={() => {}}
        onMoveTierOrManager={() => {}}
        onToggleStatus={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(nullMenu).toBe("");
  });

  it("enforces React 19 zero-forwardRef, unified radix-ui, and zero space-y/x across src/components/ui", () => {
    const uiFiles = readdirSync(UI_DIR).filter(
      (f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"),
    );
    expect(uiFiles.length).toBeGreaterThanOrEqual(20);

    for (const file of uiFiles) {
      const source = readFileSync(path.join(UI_DIR, file), "utf8");
      expect(source).not.toMatch(/\bforwardRef\b/);
      expect(source).not.toContain("@radix-ui/react-");
      expect(source).not.toMatch(/\bspace-[xy]-/);
      expect(source).not.toContain('"use client"');
    }
  });

  it("enforces zero hand-rolled outside-click/backdrop/space-y patterns across Wave 1 business files", () => {
    for (const relPath of WAVE1_BUSINESS_FILES) {
      const source = readFileSync(path.join(SRC_DIR, relPath), "utf8");
      expect(source).not.toMatch(/\bspace-[xy]-/);
      expect(source).not.toContain("@radix-ui/react-");
      expect(source).not.toMatch(/(?:window|document)\.addEventListener\s*\(\s*["']mousedown["']/);
      expect(source).not.toMatch(/role=["']dialog["']/);
      expect(source).not.toMatch(/role=["']switch["']/);
      expect(source).not.toContain("createPortal");
    }
  });

  it("HUB-42 — enforces zero direct DialogPrimitive imports across all src/features/**/*.tsx and clean Wave 2 subcomponents", () => {
    expect(RemoteChangesDiffSplit).toBeDefined();
    expect(VirtualizedDiffViewer).toBeDefined();
    expect(RemoteChangesPrMergeBar).toBeDefined();
    expect(RemoteChangesWorktreesStrip).toBeDefined();

    const featureFiles = collectTsxFiles(FEATURES_DIR);
    expect(featureFiles.length).toBeGreaterThan(20);

    for (const fullPath of featureFiles) {
      const source = readFileSync(fullPath, "utf8");
      expect(source).not.toContain("DialogPrimitive");
      expect(source).not.toContain("@radix-ui/react-");
      expect(source).not.toMatch(/from\s+["']radix-ui["']/);
    }

    for (const relPath of WAVE2_BUSINESS_FILES) {
      const source = readFileSync(path.join(SRC_DIR, relPath), "utf8");
      expect(source).not.toMatch(/\bspace-[xy]-/);
      expect(source).not.toMatch(/\bforwardRef\b/);
      expect(source).not.toContain("z-[60]");
    }
  });
});
