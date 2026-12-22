import * as React from "react"
import { cn } from "../../lib/utils"

function Badge({ className, variant = "default", ...props }) {
  const variants = {
    default: "border-[var(--color-primary-border)] bg-[var(--color-primary-soft)] text-[var(--color-primary-text)]",
    solid: "border-transparent bg-[var(--color-primary)] text-white",
    secondary: "border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]",
    success: "border-[var(--color-success-border)] bg-[var(--color-success-soft)] text-[var(--color-success-text)]",
    warning: "border-[var(--color-warning-border)] bg-[var(--color-warning-soft)] text-[var(--color-warning-text)]",
    destructive: "border-[var(--color-danger-border)] bg-[var(--color-danger-soft)] text-[var(--color-danger-text)]",
    accent: "border-[var(--color-accent-border)] bg-[var(--color-accent-soft)] text-[var(--color-accent-text)]",
    outline: "text-[var(--text-muted)] border-[var(--border-default)] bg-transparent",
  }

  return (
    <div
      className={cn(
        "inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap transition-colors",
        variants[variant] || variants.default,
        className
      )}
      {...props}
    />
  )
}

export { Badge }
