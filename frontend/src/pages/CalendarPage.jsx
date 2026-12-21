import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
    CalendarDays,
    ChevronLeft,
    ChevronRight,
    Plus,
    Truck,
    RefreshCw,
    X,
    Users,
    MapPin,
    Clock,
    Repeat,
    Trash2,
    Edit,
    ExternalLink,
    AlertTriangle,
    CheckCircle2,
    Bell,
} from 'lucide-react';
import api from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import { useSSE } from '../hooks/useSSE';
import { cn } from '../lib/utils';
import CalendarEventModal from '../components/CalendarEventModal';
import DeliveryScheduleModal from '../components/DeliveryScheduleModal';

const LAYER_STORAGE_KEY = 'mes_calendar_layers_v1';

const LAYERS = [
    { key: 'EVENT', label: '일반/정기 일정', color: '#3b82f6' },
    { key: 'LEAVE', label: '휴가·조퇴·외출', color: '#ef4444' },
    { key: 'DUTY', label: '공용 당번', color: '#10b981' },
    { key: 'DELIVERY_PLAN', label: '영업 납품계획', color: '#0ea5e9' },
    { key: 'INBOUND', label: '자재·외주 입고예정', color: '#f59e0b' },
    { key: 'PRODUCTION_DUE', label: '생산 완료예정', color: '#8b5cf6' },
];

const DEFAULT_LAYER_STATE = {
    EVENT: true,
    LEAVE: true,
    DUTY: true,
    DELIVERY_PLAN: true,
    INBOUND: true,
    PRODUCTION_DUE: true,
};

const WEEKDAY_HEADERS = ['일', '월', '화', '수', '목', '금', '토'];

const parseLocalDate = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d);
};

const formatLocalDate = (dt) => {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
};

const RECURRENCE_LABELS = {
    NONE: '반복 없음',
    WEEKLY: '매주 반복',
    MONTHLY: '매월 반복',
    YEARLY: '매년 반복',
};

const NOTIFY_MODE_LABELS = {
    NONE: '알림 없음',
    ON_DAY: '당일만 알림',
    DAILY_UNTIL: '등록일부터 당일까지 매일',
};

const CalendarPage = () => {
    const navigate = useNavigate();
    const { user } = useAuth();
    const isAdmin = user?.user_type === 'ADMIN' || Boolean(user?.is_sysadmin);

    const now = new Date();
    const [year, setYear] = useState(now.getFullYear());
    const [month, setMonth] = useState(now.getMonth() + 1);
    const [loading, setLoading] = useState(true);
    const [calData, setCalData] = useState(null);

    const [activeLayers, setActiveLayers] = useState(() => {
        try {
            const raw = localStorage.getItem(LAYER_STORAGE_KEY);
            if (raw) {
                return { ...DEFAULT_LAYER_STATE, ...JSON.parse(raw) };
            }
        } catch {
            // ignore
        }
        return DEFAULT_LAYER_STATE;
    });

    // Modals
    const [eventModalOpen, setEventModalOpen] = useState(false);
    const [eventModalDate, setEventModalDate] = useState('');
    const [editingEvent, setEditingEvent] = useState(null);

    const [deliveryModalOpen, setDeliveryModalOpen] = useState(false);
    const [deliveryModalDate, setDeliveryModalDate] = useState('');

    const [selectedDay, setSelectedDay] = useState(null); // "YYYY-MM-DD"
    const [selectedItem, setSelectedItem] = useState(null);
    const [editDeliveryForm, setEditDeliveryForm] = useState(null);
    const [savingDeliveryEdit, setSavingDeliveryEdit] = useState(false);

    const fetchMonth = useCallback(async () => {
        setLoading(true);
        try {
            const res = await api.get('/calendar/month', { params: { year, month } });
            setCalData(res.data || null);
        } catch (err) {
            console.error('Failed to fetch calendar month', err);
            setCalData(null);
        } finally {
            setLoading(false);
        }
    }, [year, month]);

    useEffect(() => {
        fetchMonth();
    }, [fetchMonth]);

    useSSE((eventName) => {
        if (eventName === 'calendar_updated' || eventName === 'approval_updated' || eventName === 'production_updated') {
            fetchMonth();
        }
    });

    const toggleLayer = (key) => {
        setActiveLayers((prev) => {
            const next = { ...prev, [key]: !prev[key] };
            try {
                localStorage.setItem(LAYER_STORAGE_KEY, JSON.stringify(next));
            } catch {
                // ignore
            }
            return next;
        });
    };

    const handlePrevMonth = () => {
        if (month === 1) {
            setYear((y) => y - 1);
            setMonth(12);
        } else {
            setMonth((m) => m - 1);
        }
    };

    const handleNextMonth = () => {
        if (month === 12) {
            setYear((y) => y + 1);
            setMonth(1);
        } else {
            setMonth((m) => m + 1);
        }
    };

    const handleToday = () => {
        const d = new Date();
        setYear(d.getFullYear());
        setMonth(d.getMonth() + 1);
    };

    const layerCounts = useMemo(() => {
        const counts = {};
        LAYERS.forEach((l) => { counts[l.key] = 0; });
        (calData?.items || []).forEach((it) => {
            counts[it.layer] = (counts[it.layer] || 0) + 1;
        });
        return counts;
    }, [calData]);

    const itemsByDate = useMemo(() => {
        const map = {};
        (calData?.items || []).forEach((it) => {
            if (!activeLayers[it.layer]) return;
            if (!map[it.date]) map[it.date] = [];
            map[it.date].push(it);
        });
        return map;
    }, [calData, activeLayers]);

    const gridDays = useMemo(() => {
        if (!calData?.grid_start || !calData?.grid_end) {
            const first = new Date(year, month - 1, 1);
            const last = new Date(year, month, 0);
            const startOffset = first.getDay();
            const endOffset = 6 - last.getDay();
            const cur = new Date(first);
            cur.setDate(cur.getDate() - startOffset);
            const end = new Date(last);
            end.setDate(end.getDate() + endOffset);
            const arr = [];
            while (cur <= end) {
                arr.push(formatLocalDate(cur));
                cur.setDate(cur.getDate() + 1);
            }
            return arr;
        }
        const cur = parseLocalDate(calData.grid_start);
        const end = parseLocalDate(calData.grid_end);
        const arr = [];
        while (cur <= end) {
            arr.push(formatLocalDate(cur));
            cur.setDate(cur.getDate() + 1);
        }
        return arr;
    }, [calData, year, month]);

    const holidaysMap = calData?.holidays || {};
    const todayStr = calData?.today || formatLocalDate(new Date());

    const openAddEvent = (dateStr) => {
        if (!isAdmin) return;
        setEditingEvent(null);
        setEventModalDate(dateStr || todayStr);
        setEventModalOpen(true);
    };

    const openAddDelivery = (dateStr) => {
        if (!isAdmin) return;
        setDeliveryModalDate(dateStr || todayStr);
        setDeliveryModalOpen(true);
    };

    const handleDeleteEvent = async (item, onlyThisDate = false) => {
        const evId = item?.meta?.event_id;
        if (!evId) return;
        const msg = onlyThisDate
            ? `${item.meta.occurrence_date} 일정만 제외하시겠습니까?`
            : '이 일정을 완전히 삭제하시겠습니까? (정기 일정인 경우 전체 반복이 삭제됩니다)';
        if (!window.confirm(msg)) return;

        try {
            const params = onlyThisDate ? { exclude_date: item.meta.occurrence_date } : {};
            await api.delete(`/calendar/events/${evId}`, { params });
            setSelectedItem(null);
            fetchMonth();
        } catch (err) {
            alert(err?.response?.data?.detail || '일정 삭제에 실패했습니다.');
        }
    };

    const handleSaveDeliveryScheduleEdit = async (e) => {
        e.preventDefault();
        if (!editDeliveryForm) return;
        setSavingDeliveryEdit(true);
        try {
            await api.put(`/calendar/delivery-schedules/${editDeliveryForm.schedule_id}`, {
                planned_date: editDeliveryForm.planned_date,
                planned_quantity: Math.max(0, Number(editDeliveryForm.planned_quantity) || 0),
                note: editDeliveryForm.note,
            });
            setEditDeliveryForm(null);
            setSelectedItem(null);
            fetchMonth();
        } catch (err) {
            alert(err?.response?.data?.detail || '납품계획 수정에 실패했습니다.');
        } finally {
            setSavingDeliveryEdit(false);
        }
    };

    const handleDeleteDeliverySchedule = async (scheduleId) => {
        if (!window.confirm('이 납품계획 일정을 삭제하시겠습니까?')) return;
        try {
            await api.delete(`/calendar/delivery-schedules/${scheduleId}`);
            setSelectedItem(null);
            setEditDeliveryForm(null);
            fetchMonth();
        } catch (err) {
            alert(err?.response?.data?.detail || '납품계획 삭제에 실패했습니다.');
        }
    };

    const openItemDetail = (item) => {
        setSelectedItem(item);
        if (item.layer === 'DELIVERY_PLAN' && isAdmin) {
            setEditDeliveryForm({
                schedule_id: item.meta.schedule_id,
                planned_date: item.meta.planned_date,
                planned_quantity: item.meta.planned_quantity,
                note: item.meta.note || '',
            });
        } else {
            setEditDeliveryForm(null);
        }
    };

    return (
        <div className="space-y-4">
            {/* 상단 컨트롤 바 */}
            <div className="bg-gray-900 border border-gray-800 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-4 shadow-lg">
                <div className="flex items-center gap-3">
                    <div className="p-2 bg-blue-500/20 rounded-xl">
                        <CalendarDays className="w-6 h-6 text-blue-400" />
                    </div>
                    <div>
                        <h1 className="text-xl font-extrabold text-white">공유 캘린더</h1>
                        <p className="text-xs text-gray-400">
                            근태·당번·회의 일정·영업 납품계획·자재/외주 입고·생산 완료예정 통합 일정표
                            {!isAdmin && <span className="ml-2 text-amber-300">(열람 전용 · 등록/수정은 관리자만 가능)</span>}
                        </p>
                    </div>
                </div>

                {/* 월 이동 */}
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={handlePrevMonth}
                        className="p-2 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded-lg text-gray-200 transition-colors"
                        title="이전 달"
                    >
                        <ChevronLeft className="w-4 h-4" />
                    </button>
                    <div className="min-w-[130px] text-center text-lg font-extrabold text-white tabular-nums">
                        {year}년 {month}월
                    </div>
                    <button
                        type="button"
                        onClick={handleNextMonth}
                        className="p-2 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded-lg text-gray-200 transition-colors"
                        title="다음 달"
                    >
                        <ChevronRight className="w-4 h-4" />
                    </button>
                    <button
                        type="button"
                        onClick={handleToday}
                        className="px-3 py-1.5 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded-lg text-xs font-bold text-blue-300 transition-colors"
                    >
                        오늘
                    </button>
                    <button
                        type="button"
                        onClick={fetchMonth}
                        disabled={loading}
                        className="p-2 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded-lg text-gray-300 transition-colors"
                        title="새로고침"
                    >
                        <RefreshCw className={cn("w-4 h-4", loading && "animate-spin")} />
                    </button>
                </div>

                {/* 관리자 전용 등록 버튼 */}
                {isAdmin && (
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={() => openAddEvent(todayStr)}
                            className="flex items-center gap-1.5 px-3.5 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-bold shadow-lg shadow-blue-500/20 transition-colors"
                        >
                            <Plus className="w-4 h-4" />
                            <span>일정 추가</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => openAddDelivery(todayStr)}
                            className="flex items-center gap-1.5 px-3.5 py-2 bg-sky-600 hover:bg-sky-500 text-white rounded-xl text-xs font-bold shadow-lg shadow-sky-500/20 transition-colors"
                        >
                            <Truck className="w-4 h-4" />
                            <span>납품계획 추가</span>
                        </button>
                    </div>
                )}
            </div>

            {/* 6개 레이어 토글 필터 (초기 모두 ON) */}
            <div className="flex flex-wrap items-center gap-2 bg-gray-900/70 border border-gray-800 rounded-xl px-4 py-2.5">
                <span className="text-xs font-bold text-gray-400 mr-1">표시 항목:</span>
                {LAYERS.map((layer) => {
                    const active = !!activeLayers[layer.key];
                    const count = layerCounts[layer.key] || 0;
                    return (
                        <button
                            key={layer.key}
                            type="button"
                            onClick={() => toggleLayer(layer.key)}
                            className={cn(
                                "flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border transition-all",
                                active
                                    ? "bg-gray-800 border-gray-600 text-white shadow-sm"
                                    : "bg-gray-900/40 border-gray-800 text-gray-500 opacity-55 hover:opacity-80"
                            )}
                        >
                            <span
                                className="w-2.5 h-2.5 rounded-full inline-block shrink-0"
                                style={{ backgroundColor: layer.color }}
                            />
                            <span>{layer.label}</span>
                            <span className="text-[11px] font-mono text-gray-400">({count})</span>
                        </button>
                    );
                })}
            </div>

            {/* 월간 달력 그리드 */}
            <div className="bg-gray-900 border border-gray-800 rounded-2xl overflow-hidden shadow-xl">
                {/* 요일 헤더 */}
                <div className="grid grid-cols-7 border-b border-gray-800 bg-gray-800/70">
                    {WEEKDAY_HEADERS.map((wd, idx) => (
                        <div
                            key={wd}
                            className={cn(
                                "py-2.5 text-center text-xs font-bold border-r last:border-r-0 border-gray-800",
                                idx === 0 ? "text-red-400" : idx === 6 ? "text-blue-400" : "text-gray-300"
                            )}
                        >
                            {wd}
                        </div>
                    ))}
                </div>

                {/* 날짜 셀 */}
                <div className="grid grid-cols-7 auto-rows-fr">
                    {gridDays.map((dateStr, idx) => {
                        const dt = parseLocalDate(dateStr);
                        const isCurrentMonth = dt.getMonth() + 1 === month;
                        const dayOfWeek = idx % 7;
                        const isSunday = dayOfWeek === 0;
                        const isSaturday = dayOfWeek === 6;
                        const holidayName = holidaysMap[dateStr];
                        const isToday = dateStr === todayStr;
                        const dayItems = itemsByDate[dateStr] || [];
                        const visibleItems = dayItems.slice(0, 4);
                        const hiddenCount = dayItems.length - visibleItems.length;

                        return (
                            <div
                                key={dateStr}
                                onClick={() => setSelectedDay(dateStr)}
                                className={cn(
                                    "mes-cal-cell min-h-[132px] border-b border-r border-gray-800/90 p-1.5 flex flex-col gap-1 cursor-pointer transition-all",
                                    !isCurrentMonth && "mes-cal-cell-outside bg-gray-950/55 opacity-60",
                                    isToday && "ring-2 ring-inset ring-blue-500/80 bg-blue-950/15",
                                    selectedDay === dateStr && "mes-cal-cell-active"
                                )}
                            >
                                {/* 날짜 상단 */}
                                <div className="flex items-center justify-between gap-1 px-0.5">
                                    <div className="flex items-center gap-1 min-w-0">
                                        <span
                                            className={cn(
                                                "text-xs font-bold w-6 h-6 rounded-full flex items-center justify-center shrink-0 tabular-nums",
                                                isToday
                                                    ? "bg-blue-600 text-white"
                                                    : (isSunday || holidayName)
                                                    ? "text-red-400"
                                                    : isSaturday
                                                    ? "text-blue-400"
                                                    : "text-gray-200"
                                            )}
                                        >
                                            {dt.getDate()}
                                        </span>
                                        {holidayName && (
                                            <span className="text-[10px] font-semibold text-red-400 truncate" title={holidayName}>
                                                {holidayName}
                                            </span>
                                        )}
                                    </div>
                                    {dayItems.length > 0 && (
                                        <span className="text-[10px] text-gray-500 font-mono">{dayItems.length}</span>
                                    )}
                                </div>

                                {/* 일정 칩 목록 */}
                                <div className="flex flex-col gap-1 flex-1">
                                    {visibleItems.map((it) => (
                                        <button
                                            key={it.uid}
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                openItemDetail(it);
                                            }}
                                            title={`${it.title}${it.subtitle ? `\n${it.subtitle}` : ''}`}
                                            className={cn(
                                                "mes-cal-chip w-full text-left px-1.5 py-0.5 rounded text-[11px] font-medium truncate flex items-center gap-1 border transition-all",
                                                it.is_overdue
                                                    ? "bg-red-500/20 border-red-500/50 text-red-200"
                                                    : "bg-gray-800/80 border-gray-700/70 text-gray-100"
                                            )}
                                            style={{ borderLeftWidth: 3, borderLeftColor: it.color }}
                                        >
                                            {it.is_overdue && <AlertTriangle className="w-3 h-3 text-red-400 shrink-0" />}
                                            <span className="truncate">{it.title}</span>
                                        </button>
                                    ))}
                                    {hiddenCount > 0 && (
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                setSelectedDay(dateStr);
                                            }}
                                            className="text-[11px] text-blue-400 hover:text-blue-300 font-semibold text-left px-1"
                                        >
                                            +{hiddenCount}건 더보기
                                        </button>
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>

            {/* 날짜별 전체 일정 모달 */}
            {selectedDay && (
                <div className="fixed inset-0 z-40 bg-black/70 flex items-center justify-center p-4" onClick={() => setSelectedDay(null)}>
                    <div
                        className="bg-gray-900 border border-gray-700 rounded-2xl w-full max-w-xl max-h-[85vh] flex flex-col shadow-2xl overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="px-5 py-3.5 border-b border-gray-800 flex items-center justify-between bg-gray-800/60">
                            <div>
                                <div className="flex items-center gap-2">
                                    <h3 className="text-base font-bold text-white">{selectedDay} 일정 목록</h3>
                                    {holidaysMap[selectedDay] && (
                                        <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-red-500/20 text-red-300 border border-red-500/40">
                                            {holidaysMap[selectedDay]}
                                        </span>
                                    )}
                                </div>
                                <p className="text-xs text-gray-400 mt-0.5">
                                    총 {(itemsByDate[selectedDay] || []).length}건 표시 중
                                </p>
                            </div>
                            <button onClick={() => setSelectedDay(null)} className="text-gray-400 hover:text-white p-1">
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="p-4 overflow-y-auto space-y-2 flex-1">
                            {(itemsByDate[selectedDay] || []).length === 0 ? (
                                <div className="py-12 text-center text-gray-500 text-sm">
                                    선택한 표시 항목에 해당하는 일정이 없습니다.
                                </div>
                            ) : (
                                (itemsByDate[selectedDay] || []).map((it) => (
                                    <div
                                        key={it.uid}
                                        onClick={() => openItemDetail(it)}
                                        className="mes-cal-detail-item p-3 rounded-xl bg-gray-800/50 hover:bg-gray-800 border border-gray-700/80 cursor-pointer transition-all flex items-start justify-between gap-3"
                                        style={{ borderLeftWidth: 4, borderLeftColor: it.color }}
                                    >
                                        <div className="min-w-0">
                                            <div className="text-sm font-bold text-white flex items-center gap-1.5">
                                                {it.is_overdue && <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />}
                                                <span className="truncate">{it.title}</span>
                                            </div>
                                            {it.subtitle && (
                                                <div className="text-xs text-gray-400 mt-0.5">{it.subtitle}</div>
                                            )}
                                        </div>
                                        <span className="text-[11px] px-2 py-0.5 rounded bg-gray-900 text-gray-300 border border-gray-700 shrink-0">
                                            {it.sub_label}
                                        </span>
                                    </div>
                                ))
                            )}
                        </div>

                        {isAdmin && (
                            <div className="px-5 py-3 border-t border-gray-800 bg-gray-800/40 flex justify-end gap-2">
                                <button
                                    type="button"
                                    onClick={() => {
                                        const d = selectedDay;
                                        setSelectedDay(null);
                                        openAddEvent(d);
                                    }}
                                    className="flex items-center gap-1 px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-bold"
                                >
                                    <Plus className="w-3.5 h-3.5" /> 이 날짜에 일정 추가
                                </button>
                                <button
                                    type="button"
                                    onClick={() => {
                                        const d = selectedDay;
                                        setSelectedDay(null);
                                        openAddDelivery(d);
                                    }}
                                    className="flex items-center gap-1 px-3 py-1.5 bg-sky-600 hover:bg-sky-500 text-white rounded-lg text-xs font-bold"
                                >
                                    <Truck className="w-3.5 h-3.5" /> 이 날짜에 납품계획 추가
                                </button>
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* 개별 일정 상세 모달 */}
            {selectedItem && (
                <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4" onClick={() => setSelectedItem(null)}>
                    <div
                        className="bg-gray-900 border border-gray-700 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="px-5 py-3.5 border-b border-gray-800 flex items-center justify-between bg-gray-800/60">
                            <div className="flex items-center gap-2 min-w-0">
                                <span
                                    className="w-3 h-3 rounded-full shrink-0"
                                    style={{ backgroundColor: selectedItem.color }}
                                />
                                <h3 className="text-base font-bold text-white truncate">{selectedItem.title}</h3>
                            </div>
                            <button onClick={() => setSelectedItem(null)} className="text-gray-400 hover:text-white p-1">
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="p-5 space-y-3 text-sm text-gray-200">
                            {selectedItem.layer === 'EVENT' && (
                                <>
                                    <div className="grid grid-cols-2 gap-2 text-xs bg-gray-800/40 p-3 rounded-xl border border-gray-800">
                                        <div className="flex items-center gap-1.5 text-gray-300">
                                            <Clock className="w-4 h-4 text-blue-400" />
                                            <span>
                                                {selectedItem.meta.start_date === selectedItem.meta.end_date
                                                    ? selectedItem.meta.start_date
                                                    : `${selectedItem.meta.start_date} ~ ${selectedItem.meta.end_date}`}
                                                {!selectedItem.meta.is_all_day && selectedItem.meta.start_time
                                                    ? ` (${selectedItem.meta.start_time}~${selectedItem.meta.end_time || ''})`
                                                    : ' (종일)'}
                                            </span>
                                        </div>
                                        <div className="flex items-center gap-1.5 text-gray-300">
                                            <Repeat className="w-4 h-4 text-purple-400" />
                                            <span>{RECURRENCE_LABELS[selectedItem.meta.recurrence_type] || '반복 없음'}</span>
                                        </div>
                                        {selectedItem.meta.location && (
                                            <div className="col-span-2 flex items-center gap-1.5 text-gray-300">
                                                <MapPin className="w-4 h-4 text-pink-400" />
                                                <span>{selectedItem.meta.location}</span>
                                            </div>
                                        )}
                                        <div className="col-span-2 flex items-center gap-1.5 text-gray-300">
                                            <Bell className="w-4 h-4 text-amber-400" />
                                            <span>
                                                {NOTIFY_MODE_LABELS[selectedItem.meta.notify_mode || 'NONE'] || '알림 없음'}
                                                {(selectedItem.meta.notify_mode && selectedItem.meta.notify_mode !== 'NONE')
                                                    ? ` (${selectedItem.meta.notify_time || '08:30'})`
                                                    : ''}
                                            </span>
                                        </div>
                                    </div>

                                    <div>
                                        <div className="text-xs font-bold text-gray-400 mb-1 flex items-center gap-1">
                                            <Users className="w-3.5 h-3.5" /> 참여 인원
                                        </div>
                                        <div className="flex flex-wrap gap-1.5">
                                            {(selectedItem.meta.participant_names || []).length > 0 ? (
                                                selectedItem.meta.participant_names.map((name, i) => (
                                                    <span key={i} className="px-2 py-0.5 rounded-full text-xs bg-blue-500/15 text-blue-300 border border-blue-500/30">
                                                        {name}
                                                    </span>
                                                ))
                                            ) : (
                                                <span className="text-xs text-gray-500">지정된 인원 없음</span>
                                            )}
                                        </div>
                                    </div>

                                    {selectedItem.meta.description && (
                                        <div>
                                            <div className="text-xs font-bold text-gray-400 mb-1">내용</div>
                                            <div className="bg-gray-800/40 border border-gray-800 rounded-xl p-3 text-xs whitespace-pre-wrap text-gray-200">
                                                {selectedItem.meta.description}
                                            </div>
                                        </div>
                                    )}

                                    {isAdmin && (
                                        <div className="pt-3 border-t border-gray-800 flex flex-wrap justify-end gap-2">
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    const evMeta = { ...selectedItem.meta, raw_title: selectedItem.raw_title };
                                                    setSelectedItem(null);
                                                    setEditingEvent(evMeta);
                                                    setEventModalDate(evMeta.start_date);
                                                    setEventModalOpen(true);
                                                }}
                                                className="flex items-center gap-1 px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-bold"
                                            >
                                                <Edit className="w-3.5 h-3.5" /> 수정
                                            </button>
                                            {selectedItem.meta.recurrence_type !== 'NONE' && (
                                                <button
                                                    type="button"
                                                    onClick={() => handleDeleteEvent(selectedItem, true)}
                                                    className="px-3 py-1.5 bg-amber-600/80 hover:bg-amber-600 text-white rounded-lg text-xs font-bold"
                                                >
                                                    이 날짜만 제외
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                onClick={() => handleDeleteEvent(selectedItem, false)}
                                                className="flex items-center gap-1 px-3 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded-lg text-xs font-bold"
                                            >
                                                <Trash2 className="w-3.5 h-3.5" /> {selectedItem.meta.recurrence_type !== 'NONE' ? '전체 삭제' : '삭제'}
                                            </button>
                                        </div>
                                    )}
                                </>
                            )}

                            {selectedItem.layer === 'DELIVERY_PLAN' && (
                                <>
                                    <div className="bg-gray-800/40 border border-gray-800 rounded-xl p-3 space-y-1.5 text-xs">
                                        <div className="flex justify-between">
                                            <span className="text-gray-400">업체명</span>
                                            <span className="font-bold text-white">{selectedItem.meta.partner_name}</span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-gray-400">품명 / 규격</span>
                                            <span className="font-semibold text-white">
                                                {selectedItem.meta.product_name}
                                                {selectedItem.meta.specification ? ` (${selectedItem.meta.specification})` : ''}
                                            </span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-gray-400">수주번호 / 납기요청일</span>
                                            <span className="font-mono text-blue-300">
                                                {selectedItem.meta.order_no} / {selectedItem.meta.due_date || '-'}
                                            </span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-gray-400">현재 미납잔량</span>
                                            <span className="font-mono font-bold text-amber-300">
                                                {selectedItem.meta.is_completed ? (
                                                    <span className="text-emerald-400 inline-flex items-center gap-1">
                                                        <CheckCircle2 className="w-3.5 h-3.5" /> 납품완료
                                                    </span>
                                                ) : (
                                                    `${(selectedItem.meta.remaining_quantity || 0).toLocaleString()} EA`
                                                )}
                                            </span>
                                        </div>
                                    </div>

                                    {isAdmin && editDeliveryForm ? (
                                        <form onSubmit={handleSaveDeliveryScheduleEdit} className="space-y-2.5 text-xs">
                                            <div className="grid grid-cols-2 gap-2.5">
                                                <div>
                                                    <label className="block text-gray-400 mb-1">납품계획일</label>
                                                    <input
                                                        type="date"
                                                        required
                                                        value={editDeliveryForm.planned_date}
                                                        onChange={(e) => setEditDeliveryForm({ ...editDeliveryForm, planned_date: e.target.value })}
                                                        className="w-full bg-gray-800 border border-gray-700 rounded-lg px-2.5 py-1.5 text-white"
                                                    />
                                                </div>
                                                <div>
                                                    <label className="block text-gray-400 mb-1">계획수량</label>
                                                    <input
                                                        type="number"
                                                        min={0}
                                                        value={editDeliveryForm.planned_quantity}
                                                        onChange={(e) => setEditDeliveryForm({ ...editDeliveryForm, planned_quantity: e.target.value })}
                                                        className="w-full bg-gray-800 border border-gray-700 rounded-lg px-2.5 py-1.5 text-white text-right font-mono"
                                                    />
                                                </div>
                                            </div>
                                            <div>
                                                <label className="block text-gray-400 mb-1">비고</label>
                                                <input
                                                    type="text"
                                                    value={editDeliveryForm.note}
                                                    onChange={(e) => setEditDeliveryForm({ ...editDeliveryForm, note: e.target.value })}
                                                    className="w-full bg-gray-800 border border-gray-700 rounded-lg px-2.5 py-1.5 text-white"
                                                />
                                            </div>
                                            <div className="pt-2 border-t border-gray-800 flex justify-between items-center">
                                                <button
                                                    type="button"
                                                    onClick={() => navigate('/sales?tab=delivery_list')}
                                                    className="flex items-center gap-1 text-sky-400 hover:text-sky-300 font-semibold"
                                                >
                                                    <ExternalLink className="w-3.5 h-3.5" /> 납품관리 이동
                                                </button>
                                                <div className="flex gap-2">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleDeleteDeliverySchedule(editDeliveryForm.schedule_id)}
                                                        className="flex items-center gap-1 px-3 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded-lg font-bold"
                                                    >
                                                        <Trash2 className="w-3.5 h-3.5" /> 삭제
                                                    </button>
                                                    <button
                                                        type="submit"
                                                        disabled={savingDeliveryEdit}
                                                        className="px-3.5 py-1.5 bg-sky-600 hover:bg-sky-500 text-white rounded-lg font-bold"
                                                    >
                                                        {savingDeliveryEdit ? '저장중...' : '계획 수정'}
                                                    </button>
                                                </div>
                                            </div>
                                        </form>
                                    ) : (
                                        <div className="flex justify-end pt-2 border-t border-gray-800">
                                            <button
                                                type="button"
                                                onClick={() => navigate('/sales?tab=delivery_list')}
                                                className="flex items-center gap-1 px-3 py-1.5 bg-gray-800 hover:bg-gray-700 text-sky-300 rounded-lg text-xs font-semibold"
                                            >
                                                <ExternalLink className="w-3.5 h-3.5" /> 납품관리 이동
                                            </button>
                                        </div>
                                    )}
                                </>
                            )}

                            {selectedItem.layer === 'INBOUND' && (
                                <>
                                    <div className="bg-gray-800/40 border border-gray-800 rounded-xl p-3 space-y-1.5 text-xs">
                                        <div className="flex justify-between">
                                            <span className="text-gray-400">발주번호 / 거래처</span>
                                            <span className="font-bold text-white">
                                                {selectedItem.meta.order_no} ({selectedItem.meta.partner_name})
                                            </span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-gray-400">발주일 / 입고예정일</span>
                                            <span className={cn("font-mono font-bold", selectedItem.is_overdue ? "text-red-400" : "text-amber-300")}>
                                                {selectedItem.meta.order_date || '-'} → {selectedItem.meta.delivery_date}
                                            </span>
                                        </div>
                                    </div>
                                    <div className="max-h-40 overflow-y-auto border border-gray-800 rounded-xl">
                                        <table className="w-full text-xs">
                                            <thead className="bg-gray-800/80 text-gray-400">
                                                <tr>
                                                    <th className="px-3 py-1.5 text-left">품명</th>
                                                    <th className="px-3 py-1.5 text-right">발주</th>
                                                    <th className="px-3 py-1.5 text-right">기입고</th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-gray-800">
                                                {(selectedItem.meta.items || []).map((it, i) => (
                                                    <tr key={i}>
                                                        <td className="px-3 py-1.5">
                                                            {it.product_name}
                                                            {it.specification && <span className="text-gray-400 ml-1">({it.specification})</span>}
                                                        </td>
                                                        <td className="px-3 py-1.5 text-right font-mono">{it.quantity}</td>
                                                        <td className="px-3 py-1.5 text-right font-mono text-emerald-400">{it.received_quantity}</td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                    <div className="flex justify-end pt-2 border-t border-gray-800">
                                        <button
                                            type="button"
                                            onClick={() => navigate(
                                                selectedItem.meta.kind === 'OUTSOURCING'
                                                    ? '/outsourcing'
                                                    : selectedItem.meta.is_consumable
                                                    ? '/purchasing/consumables'
                                                    : '/purchasing/materials'
                                            )}
                                            className="flex items-center gap-1 px-3 py-1.5 bg-gray-800 hover:bg-gray-700 text-amber-300 rounded-lg text-xs font-semibold"
                                        >
                                            <ExternalLink className="w-3.5 h-3.5" /> 발주관리 이동
                                        </button>
                                    </div>
                                </>
                            )}

                            {selectedItem.layer === 'PRODUCTION_DUE' && (
                                <>
                                    <div className="bg-gray-800/40 border border-gray-800 rounded-xl p-3 space-y-1.5 text-xs">
                                        <div className="flex justify-between">
                                            <span className="text-gray-400">수주/생산번호 · 고객사</span>
                                            <span className="font-bold text-white">
                                                {selectedItem.meta.ref_no} ({selectedItem.meta.partner_name})
                                            </span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-gray-400">품목</span>
                                            <span className="font-semibold text-white">{selectedItem.meta.product_summary}</span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-gray-400">완료예정일 ({selectedItem.meta.due_source})</span>
                                            <span className={cn("font-mono font-bold", selectedItem.is_overdue ? "text-red-400" : "text-purple-300")}>
                                                {selectedItem.meta.due_date}
                                            </span>
                                        </div>
                                        <div className="flex justify-between">
                                            <span className="text-gray-400">공정 진행현황</span>
                                            <span className="font-mono font-bold text-emerald-400">
                                                {selectedItem.meta.progress_pct}% ({selectedItem.meta.completed_steps}/{selectedItem.meta.total_steps} 공정)
                                            </span>
                                        </div>
                                    </div>
                                    <div className="flex justify-end pt-2 border-t border-gray-800">
                                        <button
                                            type="button"
                                            onClick={() => navigate('/production')}
                                            className="flex items-center gap-1 px-3 py-1.5 bg-gray-800 hover:bg-gray-700 text-purple-300 rounded-lg text-xs font-semibold"
                                        >
                                            <ExternalLink className="w-3.5 h-3.5" /> 생산관리 이동
                                        </button>
                                    </div>
                                </>
                            )}

                            {(selectedItem.layer === 'LEAVE' || selectedItem.layer === 'DUTY') && (
                                <div className="bg-gray-800/40 border border-gray-800 rounded-xl p-3 space-y-1.5 text-xs">
                                    <div className="flex justify-between">
                                        <span className="text-gray-400">일자</span>
                                        <span className="font-mono font-bold text-white">{selectedItem.date}</span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-gray-400">대상 직원</span>
                                        <span className="font-bold text-white">{selectedItem.meta.staff_name}</span>
                                    </div>
                                    <div className="flex justify-between">
                                        <span className="text-gray-400">구분</span>
                                        <span className="font-semibold text-white">
                                            {selectedItem.meta.category_label || selectedItem.meta.duty_name}
                                        </span>
                                    </div>
                                    {(selectedItem.meta.content || selectedItem.meta.note) && (
                                        <div className="pt-1 border-t border-gray-700/60 text-gray-300">
                                            {selectedItem.meta.content || selectedItem.meta.note}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* 일정 등록/수정 모달 (관리자 전용) */}
            <CalendarEventModal
                open={eventModalOpen}
                onClose={() => {
                    setEventModalOpen(false);
                    setEditingEvent(null);
                }}
                initialDate={eventModalDate}
                editEvent={editingEvent}
                onSaved={fetchMonth}
            />

            {/* 영업 납품계획 추가 모달 (관리자 전용) */}
            <DeliveryScheduleModal
                open={deliveryModalOpen}
                onClose={() => setDeliveryModalOpen(false)}
                initialDate={deliveryModalDate}
                onSaved={fetchMonth}
            />
        </div>
    );
};

export default CalendarPage;
