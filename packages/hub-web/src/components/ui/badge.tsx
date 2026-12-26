import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium leading-none tracking-normal",
  {
    variants: {
      variant: {
        default: "bg-[#1D1D1F] text-white",
        secondary: "bg-[#F5F5F7] text-[#6E6E73]",
        info: "bg-[#EEF5FE] text-[#0066CC]",
        warning: "bg-[#FFF4E5] text-[#B64400]",
        destructive: "bg-[#FFF0F1] text-[#D70015]",
        outline: "border border-[#E8E8ED] bg-white text-[#424245]",
      },
    },
    defaultVariants: {
      variant: "secondary",
    },
  },
);

export interface BadgeProps
  extends React.ComponentProps<"span">,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <span
      data-slot="badge"
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  );
}

export { Badge, badgeVariants };
