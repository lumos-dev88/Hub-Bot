import { createContext, useContext, useState, type HTMLAttributes, type ButtonHTMLAttributes } from "react";
const Ctx = createContext({ open: false, toggle: () => {} });
export function Collapsible({ defaultOpen = false, children, ...props }: HTMLAttributes<HTMLDivElement> & { defaultOpen?: boolean }) { const [open, setOpen] = useState(defaultOpen); return <Ctx.Provider value={{ open, toggle: () => setOpen(v => !v) }}><div {...props}>{children}</div></Ctx.Provider>; }
export function CollapsibleTrigger(props: ButtonHTMLAttributes<HTMLButtonElement>) { const { toggle } = useContext(Ctx); return <button type="button" {...props} onClick={(event) => { props.onClick?.(event); toggle(); }} />; }
export function CollapsibleContent(props: HTMLAttributes<HTMLDivElement>) { const { open } = useContext(Ctx); return open ? <div {...props} /> : null; }
