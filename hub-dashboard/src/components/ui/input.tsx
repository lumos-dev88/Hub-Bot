import * as React from "react";
import { cn } from "@/lib/utils";
export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn("h-9 w-full rounded-md border border-border bg-[var(--bg-2)] px-3 text-xs text-foreground outline-none placeholder:text-[var(--text-4)] focus:border-indigo-500/60 focus:ring-2 focus:ring-indigo-500/10", className)} {...props} />;
}
