import type { HTMLAttributes, ButtonHTMLAttributes } from "react";
import { cn } from "@/lib/utils";
export function Tabs({ className, ...props }: HTMLAttributes<HTMLDivElement>) { return <div className={cn("flex", className)} {...props} />; }
export function TabsList({ className, ...props }: HTMLAttributes<HTMLDivElement>) { return <div className={cn("inline-flex rounded-lg border border-border bg-black/20 p-1", className)} {...props} />; }
export function TabsTrigger({ active, className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) { return <button className={cn("rounded-md px-3 py-1.5 text-xs text-[var(--text-3)]", active && "bg-white/[.07] text-[var(--text-0)]", className)} {...props} />; }
