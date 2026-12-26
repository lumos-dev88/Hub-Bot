import * as React from "react";
import { Slot } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap font-medium transition-[background-color,color,box-shadow,transform] duration-150 ease-out active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:shrink-0 cursor-pointer",
  {
    variants: {
      variant: {
        primary:
          "rounded-full bg-[#007AFF] text-white hover:bg-[#0071E3]",
        secondary:
          "rounded-full bg-[#E8E8ED] text-[#1D1D1F] hover:bg-[#DDDDE3]",
        outline:
          "rounded-full bg-white text-[#1D1D1F] shadow-[inset_0_0_0_1px_#D2D2D7] hover:bg-[#F5F5F7]",
        ghost:
          "rounded-[10px] bg-transparent text-[#6E6E73] hover:bg-[#EBEBF0] hover:text-[#1D1D1F]",
        destructive:
          "rounded-full bg-[#D70015] text-white hover:bg-[#BC0012]",
        destructiveSoft:
          "rounded-full bg-[#FFF0F1] text-[#D70015] hover:bg-[#FFE1E4]",
        ink:
          "rounded-[10px] bg-[#1F1E1D] text-[#FAF9F5] hover:bg-black",
      },
      size: {
        default: "h-9 px-4 text-[13px]",
        sm: "h-8 px-3 text-[12.5px]",
        xs: "h-7 px-2.5 text-[12px]",
        lg: "h-11 px-5 text-[14px]",
        icon: "h-8 w-8 rounded-[10px] p-0",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, type = "button", ...props }, ref) => {
    const Comp = asChild ? Slot.Root : "button";
    return (
      <Comp
        ref={ref}
        type={asChild ? undefined : type}
        className={cn(buttonVariants({ variant, size, className }))}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";

export { Button, buttonVariants };
