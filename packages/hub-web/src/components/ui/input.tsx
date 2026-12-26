import * as React from "react";

import { cn } from "@/lib/utils";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex h-9 w-full min-w-0 rounded-lg border border-[#D2D2D7] bg-white px-3 py-1.5 text-[13px] text-[#1D1D1F] outline-none transition-colors placeholder:text-[#86868B] focus-visible:border-[#0071E3] focus-visible:ring-2 focus-visible:ring-[#0071E3]/20 aria-invalid:border-[#FF3B30] aria-invalid:ring-[#FF3B30]/20 disabled:cursor-not-allowed disabled:bg-[#F5F5F7] disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
