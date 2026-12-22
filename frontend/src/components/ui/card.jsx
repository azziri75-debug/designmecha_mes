import React from 'react';
import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs) {
    return twMerge(clsx(inputs));
}

export const Card = ({ children, className }) => (
    <div className={cn("bg-[var(--bg-surface)] rounded-xl border border-[var(--border-default)] overflow-hidden", className)}>
        {children}
    </div>
);

export const CardHeader = ({ children, className }) => (
    <div className={cn("p-5 pb-3.5 border-b border-[var(--border-subtle)]", className)}>
        {children}
    </div>
);

export const CardTitle = ({ children, className }) => (
    <h3 className={cn("text-base font-semibold tracking-[-0.22px] text-[var(--text-primary)]", className)}>
        {children}
    </h3>
);

export const CardDescription = ({ children, className }) => (
    <p className={cn("text-sm text-[var(--text-muted)]", className)}>
        {children}
    </p>
);

export const CardContent = ({ children, className }) => (
    <div className={cn("p-5", className)}>
        {children}
    </div>
);

export const CardFooter = ({ children, className }) => (
    <div className={cn("p-5 pt-3 border-t border-[var(--border-subtle)] flex items-center", className)}>
        {children}
    </div>
);

export default Card;
