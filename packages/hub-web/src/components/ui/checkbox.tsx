import * as React from "react";
import { Checkbox as CheckboxPrimitive } from "radix-ui";
import { Check, Minus } from "lucide-react";

import { cn } from "@/lib/utils";

const Checkbox = React.forwardRef<
  React.ElementRef<typeof CheckboxPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>
>(({ className, checked, ...props }, ref) => (
  <CheckboxPrimitive.Root
    ref={ref}
    checked={checked}
    className={cn(
      "peer inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[5px] border border-[#D2D2D7] bg-white text-white transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]/40 disabled:cursor-not-allowed disabled:opacity-45 data-[state=checked]:border-[#0071E3] data-[state=checked]:bg-[#0071E3] data-[state=indeterminate]:border-[#0071E3] data-[state=indeterminate]:bg-[#0071E3]",
      className,
    )}
    {...props}
  >
    <CheckboxPrimitive.Indicator className="flex items-center justify-center text-current">
      {checked === "indeterminate" ? (
        <Minus className="size-3 stroke-[2.5]" />
      ) : (
        <Check className="size-3 stroke-[2.5]" />
      )}
    </CheckboxPrimitive.Indicator>
  </CheckboxPrimitive.Root>
));
Checkbox.displayName = CheckboxPrimitive.Root.displayName;

export { Checkbox };
