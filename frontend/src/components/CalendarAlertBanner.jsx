import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { CalendarDays, Clock, MapPin, X } from 'lucide-react';
import api from '../lib/api';
import { useSSE } from '../hooks/useSSE';

const getTodayKey = () => {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `dismissed_calendar_alerts_${y}-${m}-${day}`;
};

const readDismissedUids = () => {
    try {
        const raw = sessionStorage.getItem(getTodayKey());
        const arr = raw ? JSON.parse(raw) : [];
        return Array.isArray(arr) ? arr : [];
    } catch {
        return [];
    }
};

const CalendarAlertBanner = ({ userId, variant = 'desktop' }) => {
    const navigate = useNavigate();
    const [alerts, setAlerts] = useState([]);
    const [dismissedUids, setDismissedUids] = useState(readDismissedUids);

    const fetchAlerts = useCallback(async () => {
        if (!userId) return;
        try {
            const res = await api.get('/calendar/my-alerts');
            setAlerts(Array.isArray(res.data?.items) ? res.data.items : []);
        } catch {
            // 조용히 무시
        }
    }, [userId]);

    useEffect(() => {
        if (!userId) return;
        fetchAlerts();
        const timer = setInterval(fetchAlerts, 5 * 60 * 1000);
        return () => clearInterval(timer);
    }, [userId, fetchAlerts]);

    useSSE((eventName) => {
        if (eventName === 'calendar_updated') {
            fetchAlerts();
        }
    });

    const visibleAlerts = useMemo(() => {
        const hiddenSet = new Set(dismissedUids);
        return alerts.filter((a) => !hiddenSet.has(a.uid));
    }, [alerts, dismissedUids]);

    const handleDismissAll = () => {
        const next = Array.from(new Set([...dismissedUids, ...alerts.map((a) => a.uid)]));
        setDismissedUids(next);
        try {
            sessionStorage.setItem(getTodayKey(), JSON.stringify(next));
        } catch {
            // ignore
        }
    };

    const handleNavigate = () => {
        if (variant === 'mobile') {
            navigate('/mobile/calendar');
        } else {
            navigate('/calendar');
        }
    };

    if (!userId || visibleAlerts.length === 0) return null;

    if (variant === 'mobile') {
        return (
            <div className="mx-3 mt-2 mb-1 rounded-xl border border-blue-300 bg-blue-50 px-3.5 py-2.5 shadow-sm text-slate-900">
                <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-blue-800 font-bold text-xs">
                        <CalendarDays className="w-4 h-4 text-blue-600 shrink-0" />
                        <span>공유 일정 알림 ({visibleAlerts.length}건)</span>
                    </div>
                    <button
                        type="button"
                        onClick={handleDismissAll}
                        className="text-slate-400 hover:text-slate-600 p-0.5"
                        aria-label="오늘 일정 배너 닫기"
                    >
                        <X className="w-4 h-4" />
                    </button>
                </div>
                <div className="mt-2 space-y-1.5">
                    {visibleAlerts.map((item) => (
                        <button
                            key={item.uid}
                            type="button"
                            onClick={handleNavigate}
                            className="w-full text-left flex items-center justify-between gap-2 bg-white border border-blue-200 rounded-lg px-2.5 py-1.5 hover:bg-blue-50/70 transition-colors"
                        >
                            <div className="flex items-center gap-2 min-w-0">
                                <span
                                    className="w-2.5 h-2.5 rounded-full shrink-0"
                                    style={{ backgroundColor: item.color || '#3b82f6' }}
                                />
                                <div className="min-w-0">
                                    <div className="flex items-center gap-1.5">
                                        <span className="text-[10px] font-bold text-slate-500 shrink-0">
                                            [{item.category_label}]
                                        </span>
                                        <span className="text-xs font-bold text-slate-800 truncate">
                                            {item.title}
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-2 text-[10px] text-slate-500 mt-0.5">
                                        <span>{item.occurrence_date.slice(5).replace('-', '/')}</span>
                                        <span>{item.time_text}</span>
                                        {item.location && <span className="truncate">{item.location}</span>}
                                    </div>
                                </div>
                            </div>
                            <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold shrink-0 ${
                                    item.d_day === 0
                                        ? 'bg-blue-600 text-white'
                                        : 'bg-indigo-100 text-indigo-700'
                                }`}
                            >
                                {item.d_day === 0 ? '오늘' : `D-${item.d_day}`}
                            </span>
                        </button>
                    ))}
                </div>
            </div>
        );
    }

    return (
        <div
            className="mb-4 rounded-xl border px-4 py-3 flex flex-wrap items-center justify-between gap-3"
            style={{ background: 'var(--color-primary-soft)', borderColor: 'var(--color-primary-border)' }}
        >
            <div className="flex flex-wrap items-center gap-2.5 min-w-0">
                <div
                    className="flex items-center gap-2 font-semibold text-sm shrink-0"
                    style={{ color: 'var(--color-primary-text)' }}
                >
                    <CalendarDays className="w-4 h-4 shrink-0" />
                    <span>일정 알림:</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {visibleAlerts.map((item) => (
                        <button
                            key={item.uid}
                            type="button"
                            onClick={handleNavigate}
                            className="inline-flex items-center gap-2 rounded-lg border px-2.5 py-1 text-left transition-colors"
                            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)', color: 'var(--text-primary)' }}
                        >
                            <span
                                className="w-2 h-2 rounded-full shrink-0"
                                style={{ backgroundColor: item.color || '#0071e3' }}
                            />
                            <span
                                className="px-1.5 py-0.5 rounded-[5px] text-[10px] font-semibold shrink-0"
                                style={item.d_day === 0
                                    ? { background: 'var(--color-primary)', color: '#ffffff' }
                                    : { background: 'var(--color-primary-soft)', color: 'var(--color-primary-text)', border: '1px solid var(--color-primary-border)' }
                                }
                            >
                                {item.d_day === 0 ? '오늘' : `D-${item.d_day}`}
                            </span>
                            <span className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                                [{item.category_label}] {item.title}
                            </span>
                            <span className="inline-flex items-center gap-1 text-[11px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                                <Clock className="w-3 h-3" style={{ color: 'var(--text-muted)' }} />
                                {item.occurrence_date.slice(5).replace('-', '/')} {item.time_text}
                            </span>
                            {item.location && (
                                <span className="inline-flex items-center gap-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                    <MapPin className="w-3 h-3" />
                                    {item.location}
                                </span>
                            )}
                        </button>
                    ))}
                </div>
            </div>
            <button
                type="button"
                onClick={handleDismissAll}
                className="p-1 shrink-0 rounded-md transition-colors"
                style={{ color: 'var(--text-muted)' }}
                title="오늘 일정 알림 닫기"
            >
                <X className="w-4 h-4" />
            </button>
        </div>
    );
};

export default CalendarAlertBanner;
