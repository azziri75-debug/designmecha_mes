import * as React from "react"
import { cn } from "../../lib/utils"

const Button = React.forwardRef(({ className, variant = "default", size = "default", ...props }, ref) => {
  const variants = {
    default: "bg-[var(--color-primary)] text-white hover:bg-[var(--color-primary-hover)]",
    primary: "bg-[var(--color-primary)] text-white hover:bg-[var(--color-primary-hover)]",
    outline: "border border-[var(--border-default)] bg-transparent hover:bg-[var(--bg-hover)] text-[var(--text-primary)]",
    ghost: "bg-transparent hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)]",
    secondary: "border border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]",
    success: "border border-[var(--color-success-border)] bg-[var(--color-success-soft)] text-[var(--color-success-text)] hover:opacity-90",
    danger: "bg-[var(--color-danger)] text-white hover:opacity-90",
  }

  const sizes = {
    default: "h-[38px] px-4 py-2",
    sm: "h-8 px-3 text-xs",
    lg: "h-[42px] px-6",
    icon: "h-8 w-8",
  }

  return (
    <button
      className={cn(
        "inline-flex items-center justify-center gap-1.5 rounded-lg text-sm font-semibold transition-all focus-visible:outline-2 focus-visible:outline-[#0071e3] focus-visible:outline-offset-2 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50",
        variants[variant] || variants.default,
        sizes[size] || sizes.default,
        className
      )}
      ref={ref}
      {...props}
    />
  )
})
Button.displayName = "Button"

export { Button }
