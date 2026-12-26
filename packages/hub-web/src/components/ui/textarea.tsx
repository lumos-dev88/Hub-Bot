import * as React from "react";

import { cn } from "@/lib/utils";

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex min-h-[72px] w-full rounded-lg border border-[#D2D2D7] bg-white px-3 py-2 text-[13px] leading-relaxed text-[#1D1D1F] outline-none transition-colors placeholder:text-[#86868B] focus-visible:border-[#0071E3] focus-visible:ring-2 focus-visible:ring-[#0071E3]/20 aria-invalid:border-[#FF3B30] aria-invalid:ring-[#FF3B30]/20 disabled:cursor-not-allowed disabled:bg-[#F5F5F7] disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
