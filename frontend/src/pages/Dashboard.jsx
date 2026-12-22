import React, { useEffect, useState, useMemo, useCallback } from 'react';
import {
    BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
    PieChart, Pie, Cell, Legend
} from 'recharts';
import {
    ShoppingCart, Factory, Truck, Package, TrendingUp,
    Clock, CheckCircle2, AlertTriangle, FileText,
    Activity, DollarSign, Users, ClipboardList, XCircle, PackageCheck,
    CalendarDays, MapPin, ChevronRight
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import api from '../lib/api';
import ResizableTh from '../components/ResizableTh';
import { formatCurrency } from '../utils/currency';
import { useSSE } from '../hooks/useSSE';

/* ─── Utility ───────────────────────────────────────────────── */
const fmt = (n) => Math.round(n ?? 0).toLocaleString('ko-KR');
const fmtWon = (n) => `₩${fmt(n)}`;
const pct = (a, b) => (b === 0 ? 0 : Math.round((a / b) * 100));
const todayStr = () => new Date().toLocaleDateString('ko-KR', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'long'
});
const fmtShortDate = (iso) => {
    if (!iso || typeof iso !== 'string') return '';
    const parts = iso.split('-');
    return parts.length === 3 ? `${Number(parts[1])}/${Number(parts[2])}` : iso;
};

const STATUS_LABELS = {
    PENDING: '대기',
    CONFIRMED: '확정',
    PRODUCTION_COMPLETED: '생산완료',
    PARTIALLY_DELIVERED: '부분납품',
    DELIVERED: '납품완료',
    DELIVERY_COMPLETED: '납품완료',
    PLANNED: '계획',
    IN_PROGRESS: '진행중',
    COMPLETED: '완료',
    CANCELED: '취소',
    CANCELLED: '취소',
    ORDERED: '발주',
};

const PIE_COLORS = ['#ff453a', '#30d158', '#0071e3', '#ff9f0a', '#af52de'];
const DIV_COLORS = ['#0071e3', '#30d158', '#ff9f0a', '#af52de', '#ff453a', '#32ade6'];

const COLOR_MAP = {
    blue: { dot: 'var(--color-primary-text)', soft: 'var(--color-primary-soft)', icon: 'var(--color-primary-text)' },
    green: { dot: 'var(--color-success-text)', soft: 'var(--color-success-soft)', icon: 'var(--color-success-text)' },
    amber: { dot: 'var(--color-warning-text)', soft: 'var(--color-warning-soft)', icon: 'var(--color-warning-text)' },
    red: { dot: 'var(--color-danger-text)', soft: 'var(--color-danger-soft)', icon: 'var(--color-danger-text)' },
    purple: { dot: 'var(--color-accent-text)', soft: 'var(--color-accent-soft)', icon: 'var(--color-accent-text)' },
    cyan: { dot: 'var(--color-info-text)', soft: 'var(--color-info-soft)', icon: 'var(--color-info-text)' },
    gray: { dot: 'var(--text-muted)', soft: 'var(--bg-subtle)', icon: 'var(--text-muted)' },
};

/* ─── Sub-components ────────────────────────────────────────── */

const SOURCE_BADGES = {
    ACCOUNTING: { label: '회계자료 기준', style: { background: 'var(--color-warning-soft)', color: 'var(--color-warning-text)', borderColor: 'var(--color-warning-border)' } },
    MIXED: { label: '회계+시스템', style: { background: 'var(--color-info-soft)', color: 'var(--color-info-text)', borderColor: 'var(--color-info-border)' } },
    SYSTEM: { label: '시스템 기준', style: { background: 'var(--bg-subtle)', color: 'var(--text-secondary)', borderColor: 'var(--border-default)' } },
};

const FinancialCard = ({ title, block, icon: Icon, color = 'blue', onClick }) => {
    const c = COLOR_MAP[color] || COLOR_MAP.blue;
    const total = block?.total || 0;
    const byGroup = block?.by_group || [];
    const srcBadge = block?.source ? SOURCE_BADGES[block.source] : null;

    return (
        <div
            onClick={onClick}
            className={`rounded-[18px] p-5 border flex flex-col justify-between transition-colors ${onClick ? 'cursor-pointer' : ''}`}
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}
        >
            <div>
                <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: c.dot }} />
                            <p className="text-xs font-semibold tracking-wide" style={{ color: 'var(--text-muted)' }}>{title}</p>
                            {srcBadge && (
                                <span className="px-1.5 py-0.5 rounded-[5px] text-[10px] font-semibold border" style={srcBadge.style}>
                                    {srcBadge.label}
                                </span>
                            )}
                        </div>
                        <p className="text-xl lg:text-2xl font-semibold tracking-[-0.32px] mt-2 tabular-nums whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>
                            {fmtWon(total)}
                        </p>
                    </div>
                    <div className="p-2.5 rounded-xl shrink-0" style={{ background: c.soft, color: c.icon }}>
                        <Icon className="w-5 h-5" />
                    </div>
                </div>
            </div>

            {byGroup.length > 0 && (
                <div className="mt-4 pt-3 space-y-1.5" style={{ borderTop: '1px solid var(--border-subtle)' }}>
                    {byGroup.map((g, idx) => {
                        const share = pct(g.amount, total);
                        return (
                            <div key={g.id ?? `etc-${idx}`} className="flex items-center justify-between text-xs gap-2">
                                <span className="truncate" style={{ color: 'var(--text-secondary)' }}>{g.name}</span>
                                <span className="font-semibold tabular-nums shrink-0" style={{ color: 'var(--text-primary)' }}>
                                    {fmtWon(g.amount)}
                                    <span className="font-normal ml-1" style={{ color: 'var(--text-muted)' }}>({share}%)</span>
                                </span>
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
};

const StatCard = ({ title, value, unit = '건', sub, icon: Icon, color = 'blue', onClick, children }) => {
    const c = COLOR_MAP[color] || COLOR_MAP.blue;

    return (
        <div
            onClick={onClick}
            className={`rounded-[18px] p-5 border flex flex-col justify-between transition-colors ${onClick ? 'cursor-pointer' : ''}`}
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}
        >
            <div className="flex items-start justify-between">
                <div className="space-y-1.5">
                    <div className="flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full shrink-0" style={{ background: c.dot }} />
                        <p className="text-xs font-semibold tracking-wide" style={{ color: 'var(--text-muted)' }}>{title}</p>
                    </div>
                    <p className="text-3xl font-semibold tracking-[-0.36px] tabular-nums" style={{ color: 'var(--text-primary)' }}>
                        {value}
                        {unit && <span className="text-base font-normal ml-1" style={{ color: 'var(--text-muted)' }}>{unit}</span>}
                    </p>
                    {sub && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{sub}</p>}
                </div>
                <div className="p-2.5 rounded-xl shrink-0" style={{ background: c.soft, color: c.icon }}>
                    <Icon className="w-5 h-5" />
                </div>
            </div>
            {children && (
                <div className="mt-3 pt-3" style={{ borderTop: '1px solid var(--border-subtle)' }}>
                    {children}
                </div>
            )}
        </div>
    );
};

const SectionTitle = ({ icon: Icon, title, action }) => (
    <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <h3 className="text-base font-semibold tracking-[-0.24px] flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
            <Icon className="w-5 h-5 shrink-0" style={{ color: 'var(--color-primary-text)' }} />
            {title}
        </h3>
        {action}
    </div>
);

const ChartCard = ({ children, title, icon: Icon = Activity, action, className = '' }) => (
    <div
        className={`rounded-[18px] border p-5 min-h-0 min-w-0 flex flex-col ${className}`}
        style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}
    >
        <SectionTitle icon={Icon} title={title} action={action} />
        <div className="flex-1 min-h-0">
            {children}
        </div>
    </div>
);

const StatusBadge = ({ status }) => {
    const styles = {
        PENDING: 'bg-gray-700 text-gray-300',
        CONFIRMED: 'bg-blue-900/60 text-blue-300',
        PRODUCTION_COMPLETED: 'bg-cyan-900/60 text-cyan-300',
        PARTIALLY_DELIVERED: 'bg-indigo-900/60 text-indigo-300',
        DELIVERY_COMPLETED: 'bg-emerald-900/60 text-emerald-300',
        DELIVERED: 'bg-emerald-900/60 text-emerald-300',
        PLANNED: 'bg-indigo-900/60 text-indigo-300',
        IN_PROGRESS: 'bg-amber-900/60 text-amber-300',
        COMPLETED: 'bg-emerald-900/60 text-emerald-300',
        CANCELED: 'bg-red-900/60 text-red-300',
        CANCELLED: 'bg-red-900/60 text-red-300',
        ORDERED: 'bg-purple-900/60 text-purple-300',
    };
    return (
        <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${styles[status] || styles.PENDING}`}>
            {STATUS_LABELS[status] || status}
        </span>
    );
};

const CurrencyTooltip = ({ active, payload, label }) => {
    if (!active || !payload?.length) return null;
    return (
        <div className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 shadow-xl text-xs space-y-1">
            <p className="text-gray-300 font-semibold border-b border-gray-800 pb-1">{label}</p>
            {payload.map((p, i) => (
                <p key={i} style={{ color: p.color }} className="font-semibold tabular-nums">
                    {p.name}: {fmtWon(p.value)}
                </p>
            ))}
        </div>
    );
};

const CountTooltip = ({ active, payload, label }) => {
    if (!active || !payload?.length) return null;
    return (
        <div className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 shadow-xl text-xs">
            {label && <p className="text-gray-400 mb-1">{label}</p>}
            {payload.map((p, i) => (
                <p key={i} style={{ color: p.color }} className="font-semibold">
                    {p.name}: {fmt(p.value)}건
                </p>
            ))}
        </div>
    );
};

/* ─── Dashboard ─────────────────────────────────────────────── */

const Dashboard = () => {
    const navigate = useNavigate();
    const currentYear = new Date().getFullYear();
    const [selectedYear, setSelectedYear] = useState(currentYear);
    const [exchangeRate, setExchangeRate] = useState(1350);
    const [loading, setLoading] = useState(true);
    const [summary, setSummary] = useState(null);
    const [mySchedule, setMySchedule] = useState(null);
    const [scheduleLoading, setScheduleLoading] = useState(true);
    const [mounted, setMounted] = useState(false);

    const yearOptions = useMemo(() => {
        if (summary?.available_years?.length > 0) return summary.available_years;
        return [currentYear, currentYear - 1, currentYear - 2];
    }, [summary, currentYear]);

    // Chart Controls: 'ALL' | 'COMPARE' | String(majorGroupId)
    const [chartGroupFilter, setChartGroupFilter] = useState('ALL');
    // Compare metric when 'COMPARE': 'BOTH' | 'ORDER' | 'SALES'
    const [compareMetric, setCompareMetric] = useState('BOTH');
    // Period toggle: 'YEAR' (1~12월) | 'RECENT_6' (최근 6개월)
    const [chartPeriod, setChartPeriod] = useState('YEAR');

    useEffect(() => {
        setMounted(true);
        fetch('https://open.er-api.com/v6/latest/USD')
            .then(r => r.json())
            .then(j => {
                if (j?.result === 'success' && j?.rates?.KRW) {
                    setExchangeRate(Math.round(j.rates.KRW));
                }
            })
            .catch(() => {});
    }, []);

    const fetchSummary = useCallback(async (yr = selectedYear, rate = exchangeRate) => {
        setLoading(true);
        try {
            const res = await api.get('/dashboard/summary', { params: { year: yr, exchange_rate: rate } });
            setSummary(res.data);
        } catch (err) {
            console.error('Failed to fetch dashboard summary:', err);
        } finally {
            setLoading(false);
        }
    }, [selectedYear, exchangeRate]);

    const fetchMySchedule = useCallback(async () => {
        setScheduleLoading(true);
        try {
            const res = await api.get('/calendar/my-upcoming');
            setMySchedule(res.data);
        } catch (err) {
            console.error('Failed to fetch my upcoming schedule:', err);
        } finally {
            setScheduleLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchSummary(selectedYear, exchangeRate);
    }, [fetchSummary, selectedYear, exchangeRate]);

    useEffect(() => {
        fetchMySchedule();
    }, [fetchMySchedule]);

    useSSE((eventName) => {
        if (eventName === 'approval_updated') {
            api.get('/approval/stats').then(res => {
                if (res.data) {
                    setSummary(prev => prev ? {
                        ...prev,
                        my_approval: {
                            my_pending_count: res.data.my_pending_count ?? 0,
                            my_rejected_count: res.data.my_rejected_count ?? 0,
                            waiting_for_me_count: res.data.waiting_for_me_count ?? 0,
                        }
                    } : prev);
                }
            }).catch(() => {});
            fetchMySchedule();
        } else if (eventName === 'production_updated') {
            fetchSummary(selectedYear);
        }
    });

    const majorGroups = summary?.major_groups || [];

    const chartSeries = useMemo(() => {
        const trends = summary?.monthly_trends || [];
        const sliced = chartPeriod === 'RECENT_6'
            ? (() => {
                const refMonth = summary?.year === currentYear ? (summary?.month || new Date().getMonth() + 1) : 12;
                const startIdx = Math.max(0, refMonth - 6);
                return trends.slice(startIdx, refMonth);
            })()
            : trends;

        if (chartGroupFilter === 'COMPARE') {
            return sliced.map(row => {
                const item = { name: row.label };
                majorGroups.forEach((mg) => {
                    const gData = row.groups?.[String(mg.id)] || { order: 0, sales: 0 };
                    item[`${mg.name}_order`] = gData.order || 0;
                    item[`${mg.name}_sales`] = gData.sales || 0;
                });
                return item;
            });
        }

        return sliced.map(row => {
            if (chartGroupFilter === 'ALL') {
                return { name: row.label, 수주액: row.total_order || 0, 매출액: row.total_sales || 0 };
            }
            const gData = row.groups?.[String(chartGroupFilter)] || { order: 0, sales: 0 };
            return { name: row.label, 수주액: gData.order || 0, 매출액: gData.sales || 0 };
        });
    }, [summary, majorGroups, chartGroupFilter, chartPeriod, currentYear]);

    if (loading && !summary) {
        return (
            <div className="flex items-center justify-center h-96">
                <div className="text-center space-y-4">
                    <div className="w-12 h-12 border-4 border-blue-500 border-t-transparent rounded-full animate-spin mx-auto" />
                    <p className="text-gray-400 text-sm">대시보드 데이터를 불러오는 중...</p>
                </div>
            </div>
        );
    }

    const fin = summary?.financial || {};
    const ops = summary?.operations || {};
    const myApp = summary?.my_approval || {};
    const delivWait = ops.delivery_waiting || {};
    const unord = ops.unordered || {};
    const recWait = ops.receiving_waiting || {};
    const defectSummary = summary?.defect_summary || { unresolved_count: 0, status_counts: [] };
    const recentOrders = summary?.recent_orders || [];
    const urgentDeliveries = summary?.urgent_deliveries || [];
    const topCustomers = summary?.top_customers || [];
    const recentDefects = summary?.recent_defects || [];
    const displayMonth = summary?.month || (new Date().getMonth() + 1);

    return (
        <div className="space-y-6 pb-8">
            {/* ── Header ── */}
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                <p className="text-sm text-gray-500">{todayStr()}</p>
                <div className="flex flex-wrap items-center gap-2.5">
                    <span
                        className="px-2.5 py-1.5 rounded-[5px] border text-xs font-semibold tabular-nums"
                        style={{ background: 'var(--bg-subtle)', borderColor: 'var(--border-default)', color: 'var(--text-secondary)' }}
                        title="수출(USD) 수주·매출 원화 환산 적용 환율"
                    >
                        1 USD = {exchangeRate.toLocaleString('ko-KR')}원
                    </span>
                    <select
                        value={selectedYear}
                        onChange={(e) => setSelectedYear(Number(e.target.value))}
                        className="bg-gray-900 border border-gray-700 text-white text-sm rounded-lg px-3 py-1.5 focus:outline-none focus:border-blue-500"
                    >
                        {yearOptions.map(y => (
                            <option key={y} value={y}>{y}년</option>
                        ))}
                    </select>
                    <button
                        onClick={() => {
                            fetchSummary(selectedYear);
                            fetchMySchedule();
                        }}
                        disabled={loading}
                        className="px-3 py-1.5 bg-gray-800 hover:bg-gray-700 disabled:opacity-50 text-gray-200 text-xs rounded-lg border border-gray-700 transition-colors"
                    >
                        {loading ? '갱신 중...' : '↻ 새로고침'}
                    </button>
                </div>
            </div>

            {/* ── Row 1: 당해연도/당월 수주금액 & 매출액 (전체 + 사업부별) ── */}
            <div className="grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-4 gap-4">
                <FinancialCard
                    title={`당해연도 수주금액 (${selectedYear}년)`}
                    block={fin.year_order}
                    icon={ShoppingCart}
                    color="blue"
                    onClick={() => navigate('/sales')}
                />
                <FinancialCard
                    title={`당월 수주금액 (${displayMonth}월)`}
                    block={fin.month_order}
                    icon={FileText}
                    color="cyan"
                    onClick={() => navigate('/sales')}
                />
                <FinancialCard
                    title={`당해연도 매출액 (${selectedYear}년)`}
                    block={fin.year_sales}
                    icon={DollarSign}
                    color="green"
                    onClick={() => navigate('/settlement')}
                />
                <FinancialCard
                    title={`당월 매출액 (${displayMonth}월)`}
                    block={fin.month_sales}
                    icon={TrendingUp}
                    color="purple"
                    onClick={() => navigate('/settlement')}
                />
            </div>

            {/* ── Row 2: 생산진행 · 납품대기 · 미발주 · 입고대기 ── */}
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
                <StatCard
                    title="생산 진행"
                    value={fmt(ops.production_in_progress)}
                    sub="진행 중인 생산 계획"
                    icon={Factory}
                    color="amber"
                    onClick={() => navigate('/production')}
                />
                <StatCard
                    title="납품 대기"
                    value={fmt(delivWait.total)}
                    sub={`생산완료 ${fmt(delivWait.production_completed)}건 · 부분납품 ${fmt(delivWait.partially_delivered)}건`}
                    icon={Truck}
                    color="purple"
                    onClick={() => navigate('/sales?tab=delivery_list')}
                />
                <StatCard
                    title="미발주 건수"
                    value={fmt(unord.total)}
                    icon={Package}
                    color={(unord.total || 0) > 0 ? 'red' : 'green'}
                >
                    <div className="grid grid-cols-4 gap-1.5 text-center">
                        <button
                            type="button"
                            onClick={() => navigate('/outsourcing')}
                            className="bg-gray-900/50 hover:bg-gray-900/90 rounded-lg py-1.5 px-1 border border-white/5 transition-colors"
                        >
                            <div className="text-[10px] text-gray-400">외주</div>
                            <div className="text-xs font-bold text-white tabular-nums">{fmt(unord.outsourcing)}</div>
                        </button>
                        <button
                            type="button"
                            onClick={() => navigate('/purchasing/materials')}
                            className="bg-gray-900/50 hover:bg-gray-900/90 rounded-lg py-1.5 px-1 border border-white/5 transition-colors"
                        >
                            <div className="text-[10px] text-gray-400">자재</div>
                            <div className="text-xs font-bold text-white tabular-nums">{fmt(unord.material)}</div>
                        </button>
                        <button
                            type="button"
                            onClick={() => navigate('/purchasing/materials')}
                            className="bg-gray-900/50 hover:bg-gray-900/90 rounded-lg py-1.5 px-1 border border-white/5 transition-colors"
                        >
                            <div className="text-[10px] text-gray-400">MRP</div>
                            <div className="text-xs font-bold text-white tabular-nums">{fmt(unord.mrp)}</div>
                        </button>
                        <button
                            type="button"
                            onClick={() => navigate('/purchasing/consumables')}
                            className="bg-gray-900/50 hover:bg-gray-900/90 rounded-lg py-1.5 px-1 border border-white/5 transition-colors"
                        >
                            <div className="text-[10px] text-gray-400">소모품</div>
                            <div className="text-xs font-bold text-white tabular-nums">{fmt(unord.consumable)}</div>
                        </button>
                    </div>
                </StatCard>
                <StatCard
                    title="입고 대기 건수"
                    value={fmt(recWait.total)}
                    icon={PackageCheck}
                    color={(recWait.total || 0) > 0 ? 'cyan' : 'green'}
                >
                    <div className="grid grid-cols-3 gap-1.5 text-center">
                        <button
                            type="button"
                            onClick={() => navigate('/purchasing/materials')}
                            className="bg-gray-900/50 hover:bg-gray-900/90 rounded-lg py-1.5 px-1 border border-white/5 transition-colors"
                        >
                            <div className="text-[10px] text-gray-400">자재구매</div>
                            <div className="text-xs font-bold text-white tabular-nums">{fmt(recWait.material)}</div>
                        </button>
                        <button
                            type="button"
                            onClick={() => navigate('/purchasing/consumables')}
                            className="bg-gray-900/50 hover:bg-gray-900/90 rounded-lg py-1.5 px-1 border border-white/5 transition-colors"
                        >
                            <div className="text-[10px] text-gray-400">소모품</div>
                            <div className="text-xs font-bold text-white tabular-nums">{fmt(recWait.consumable)}</div>
                        </button>
                        <button
                            type="button"
                            onClick={() => navigate('/outsourcing')}
                            className="bg-gray-900/50 hover:bg-gray-900/90 rounded-lg py-1.5 px-1 border border-white/5 transition-colors"
                        >
                            <div className="text-[10px] text-gray-400">외주</div>
                            <div className="text-xs font-bold text-white tabular-nums">{fmt(recWait.outsourcing)}</div>
                        </button>
                    </div>
                </StatCard>
            </div>

            {/* ── Row 3: 나의 기안대기 · 나의 반려 · 나의 결재대기 ── */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <StatCard
                    title="나의 기안 대기"
                    value={fmt(myApp.my_pending_count)}
                    sub="내가 기안한 결재 진행 문서"
                    icon={FileText}
                    color="blue"
                    onClick={() => navigate('/approval?mode=MY_WAITING')}
                />
                <StatCard
                    title="나의 반려 건수"
                    value={fmt(myApp.my_rejected_count)}
                    sub="내가 기안한 반려 문서"
                    icon={XCircle}
                    color={(myApp.my_rejected_count || 0) > 0 ? 'red' : 'gray'}
                    onClick={() => navigate('/approval?mode=MY_REJECTED')}
                />
                <StatCard
                    title="나의 결재 대기"
                    value={fmt(myApp.waiting_for_me_count)}
                    sub="내 검토 및 승인이 필요한 문서"
                    icon={Clock}
                    color={(myApp.waiting_for_me_count || 0) > 0 ? 'amber' : 'blue'}
                    onClick={() => navigate('/approval?mode=WAITING_FOR_ME')}
                />
            </div>

            {/* ── Row 3.5: 나의 주간 일정 (이번 주 / 다음 주) ── */}
            <ChartCard
                title={mySchedule?.user_name ? `나의 주간 일정 (${mySchedule.user_name})` : '나의 주간 일정'}
                icon={CalendarDays}
                action={
                    <button
                        type="button"
                        onClick={() => navigate('/calendar')}
                        className="inline-flex items-center gap-1 text-xs font-medium text-blue-400 hover:text-blue-300 transition-colors"
                    >
                        <span>공유 캘린더</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                }
            >
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {[
                        {
                            key: 'this_week',
                            label: '이번 주',
                            data: mySchedule?.this_week,
                            badgeClass: 'bg-blue-500/20 text-blue-300 border-blue-500/30',
                        },
                        {
                            key: 'next_week',
                            label: '다음 주',
                            data: mySchedule?.next_week,
                            badgeClass: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30',
                        },
                    ].map((weekCol) => {
                        const weekStart = weekCol.data?.start;
                        const weekEnd = weekCol.data?.end;
                        const items = weekCol.data?.items || [];
                        const weekHolidays = Object.entries(mySchedule?.holidays || {})
                            .filter(([dt]) => weekStart && weekEnd && dt >= weekStart && dt <= weekEnd)
                            .sort(([a], [b]) => a.localeCompare(b));

                        return (
                            <div
                                key={weekCol.key}
                                className="bg-gray-900/50 border border-gray-700/60 rounded-xl p-3.5 flex flex-col min-w-0"
                            >
                                <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 mb-2.5 border-b border-gray-700/60">
                                    <div className="flex items-center gap-2 min-w-0">
                                        <span className="text-sm font-bold text-white">{weekCol.label}</span>
                                        {weekStart && weekEnd && (
                                            <span className="text-xs text-gray-400 tabular-nums">
                                                {fmtShortDate(weekStart)}(월) ~ {fmtShortDate(weekEnd)}(일)
                                            </span>
                                        )}
                                    </div>
                                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border tabular-nums ${weekCol.badgeClass}`}>
                                        {items.length}건
                                    </span>
                                </div>

                                {weekHolidays.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5 mb-2.5">
                                        {weekHolidays.map(([hDate, hName]) => (
                                            <span
                                                key={hDate}
                                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-rose-500/15 text-rose-300 border border-rose-500/30"
                                            >
                                                <span>공휴일</span>
                                                <span className="tabular-nums">{fmtShortDate(hDate)}</span>
                                                <span>{hName}</span>
                                            </span>
                                        ))}
                                    </div>
                                )}

                                <div className="max-h-64 overflow-y-auto space-y-2 pr-1">
                                    {scheduleLoading && !mySchedule ? (
                                        <p className="text-xs text-gray-400 py-6 text-center">일정을 불러오는 중...</p>
                                    ) : items.length === 0 ? (
                                        <p className="text-xs text-gray-500 py-6 text-center">등록된 일정이 없습니다.</p>
                                    ) : (
                                        items.map((item) => {
                                            const dateTextClass = (item.weekday === 6 || item.holiday_name)
                                                ? 'text-rose-400'
                                                : item.weekday === 5
                                                    ? 'text-blue-400'
                                                    : 'text-gray-300';

                                            return (
                                                <button
                                                    key={item.uid}
                                                    type="button"
                                                    onClick={() => navigate('/calendar')}
                                                    className={`w-full text-left flex items-stretch gap-2.5 p-2.5 rounded-lg border transition-colors ${
                                                        item.is_today
                                                            ? 'border-blue-500/50 bg-blue-950/25 hover:bg-blue-950/40'
                                                            : 'border-gray-700/50 bg-gray-800/50 hover:bg-gray-800/80'
                                                    } ${item.is_past ? 'opacity-65' : ''}`}
                                                >
                                                    <div className="w-16 shrink-0 flex flex-col justify-center">
                                                        <div className={`text-xs font-bold tabular-nums ${dateTextClass}`}>
                                                            {fmtShortDate(item.date)}({item.weekday_label})
                                                        </div>
                                                        {item.is_today && (
                                                            <span className="mt-0.5 inline-block w-fit px-1.5 py-0.2 rounded text-[10px] font-bold bg-blue-600 text-white">
                                                                오늘
                                                            </span>
                                                        )}
                                                    </div>

                                                    <div
                                                        className="w-1 shrink-0 rounded-full my-0.5"
                                                        style={{ backgroundColor: item.color || '#3b82f6' }}
                                                    />

                                                    <div className="flex-1 min-w-0">
                                                        <div className="flex flex-wrap items-center gap-1.5">
                                                            <span
                                                                className="px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0"
                                                                style={{
                                                                    backgroundColor: `${item.color || '#3b82f6'}26`,
                                                                    color: item.color || '#93c5fd',
                                                                }}
                                                            >
                                                                {item.sub_label}
                                                            </span>
                                                            <span className="text-xs font-semibold text-gray-100 truncate">
                                                                {item.title}
                                                            </span>
                                                        </div>

                                                        {(item.time_text || item.location || item.subtitle) && (
                                                            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-gray-400">
                                                                {item.time_text && (
                                                                    <span className="inline-flex items-center gap-1 shrink-0 tabular-nums">
                                                                        <Clock className="w-3 h-3 text-gray-500" />
                                                                        {item.time_text}
                                                                    </span>
                                                                )}
                                                                {item.location && (
                                                                    <span className="inline-flex items-center gap-1 truncate max-w-[160px]">
                                                                        <MapPin className="w-3 h-3 text-gray-500 shrink-0" />
                                                                        <span className="truncate">{item.location}</span>
                                                                    </span>
                                                                )}
                                                                {item.subtitle && (
                                                                    <span className="truncate text-gray-400">{item.subtitle}</span>
                                                                )}
                                                            </div>
                                                        )}
                                                    </div>
                                                </button>
                                            );
                                        })
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            </ChartCard>

            {/* ── Row 4: 월별 수주 · 매출 추이 (사업부별 비교) ── */}
            <ChartCard
                title={`월별 수주 · 매출 추이 (${selectedYear}년)`}
                icon={TrendingUp}
                action={
                    <div className="flex flex-wrap items-center gap-2">
                        <div className="flex flex-wrap gap-1 bg-gray-900/70 p-1 rounded-lg border border-gray-700/60">
                            <button
                                type="button"
                                onClick={() => setChartGroupFilter('ALL')}
                                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${chartGroupFilter === 'ALL' ? 'bg-blue-600 text-white' : 'text-gray-400 hover:text-gray-200'}`}
                            >
                                전체
                            </button>
                            <button
                                type="button"
                                onClick={() => setChartGroupFilter('COMPARE')}
                                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${chartGroupFilter === 'COMPARE' ? 'bg-purple-600 text-white' : 'text-gray-400 hover:text-gray-200'}`}
                            >
                                사업부 비교
                            </button>
                            {majorGroups.map(mg => (
                                <button
                                    key={mg.id}
                                    type="button"
                                    onClick={() => setChartGroupFilter(String(mg.id))}
                                    className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${chartGroupFilter === String(mg.id) ? 'bg-cyan-600 text-white' : 'text-gray-400 hover:text-gray-200'}`}
                                >
                                    {mg.name}
                                </button>
                            ))}
                        </div>

                        {chartGroupFilter === 'COMPARE' && (
                            <div className="flex gap-1 bg-gray-900/70 p-1 rounded-lg border border-gray-700/60">
                                {[
                                    { key: 'BOTH', label: '수주·매출' },
                                    { key: 'ORDER', label: '수주 비교' },
                                    { key: 'SALES', label: '매출 비교' },
                                ].map(opt => (
                                    <button
                                        key={opt.key}
                                        type="button"
                                        onClick={() => setCompareMetric(opt.key)}
                                        className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors ${compareMetric === opt.key ? 'bg-emerald-600 text-white' : 'text-gray-400 hover:text-gray-200'}`}
                                    >
                                        {opt.label}
                                    </button>
                                ))}
                            </div>
                        )}

                        <div className="flex gap-1 bg-gray-900/70 p-1 rounded-lg border border-gray-700/60">
                            <button
                                type="button"
                                onClick={() => setChartPeriod('YEAR')}
                                className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors ${chartPeriod === 'YEAR' ? 'bg-gray-700 text-white' : 'text-gray-400 hover:text-gray-200'}`}
                            >
                                연간 12개월
                            </button>
                            <button
                                type="button"
                                onClick={() => setChartPeriod('RECENT_6')}
                                className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors ${chartPeriod === 'RECENT_6' ? 'bg-gray-700 text-white' : 'text-gray-400 hover:text-gray-200'}`}
                            >
                                최근 6개월
                            </button>
                        </div>
                    </div>
                }
            >
                <div className="h-80">
                    {mounted && chartSeries.length > 0 ? (
                        <ResponsiveContainer width="100%" height="100%">
                            <BarChart data={chartSeries} margin={{ top: 20, right: 12, left: 10, bottom: 0 }}>
                                <CartesianGrid strokeDasharray="3 3" stroke="#1F2937" vertical={false} />
                                <XAxis dataKey="name" stroke="#9CA3AF" tick={{ fontSize: 12 }} />
                                <YAxis
                                    stroke="#9CA3AF"
                                    tick={{ fontSize: 11 }}
                                    tickFormatter={v => v >= 100000000 ? `${(v / 100000000).toFixed(1)}억` : `${(v / 10000).toFixed(0)}만`}
                                />
                                <Tooltip content={<CurrencyTooltip />} cursor={{ fill: 'rgba(148, 163, 184, 0.10)' }} />
                                <Legend wrapperStyle={{ fontSize: '12px' }} />
                                {chartGroupFilter === 'COMPARE' ? (
                                    majorGroups.flatMap((mg, idx) => {
                                        const baseColor = DIV_COLORS[idx % DIV_COLORS.length];
                                        const bars = [];
                                        if (compareMetric === 'BOTH' || compareMetric === 'ORDER') {
                                            bars.push(
                                                <Bar
                                                    key={`${mg.id}_order`}
                                                    dataKey={`${mg.name}_order`}
                                                    name={`${mg.name} 수주`}
                                                    fill={baseColor}
                                                    fillOpacity={0.65}
                                                    radius={[3, 3, 0, 0]}
                                                    maxBarSize={24}
                                                />
                                            );
                                        }
                                        if (compareMetric === 'BOTH' || compareMetric === 'SALES') {
                                            bars.push(
                                                <Bar
                                                    key={`${mg.id}_sales`}
                                                    dataKey={`${mg.name}_sales`}
                                                    name={`${mg.name} 매출`}
                                                    fill={baseColor}
                                                    radius={[3, 3, 0, 0]}
                                                    maxBarSize={24}
                                                />
                                            );
                                        }
                                        return bars;
                                    })
                                ) : (
                                    <>
                                        <Bar dataKey="수주액" name="수주 금액" fill="#3B82F6" radius={[4, 4, 0, 0]} maxBarSize={28} />
                                        <Bar dataKey="매출액" name="매출액 (납품/계산서)" fill="#10B981" radius={[4, 4, 0, 0]} maxBarSize={28} />
                                    </>
                                )}
                            </BarChart>
                        </ResponsiveContainer>
                    ) : (
                        <div className="h-full flex items-center justify-center text-gray-500 text-sm">데이터 없음</div>
                    )}
                </div>
            </ChartCard>

            {/* ── Row 5: 최근 수주 + 납기 임박/지연 + 발주 TOP 5 거래처 ── */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
                <ChartCard title="최근 수주" icon={FileText} className="lg:col-span-2">
                    <div className="overflow-x-auto -mx-1">
                        <table className="w-full text-xs text-left text-gray-400">
                            <thead className="bg-gray-800/80 text-gray-400 font-semibold text-[10px] uppercase tracking-wider border-b border-gray-700">
                                <tr>
                                    <ResizableTh className="py-3 px-3" width="110px">수주번호</ResizableTh>
                                    <ResizableTh className="py-3 px-3" width="160px">거래처</ResizableTh>
                                    <ResizableTh className="py-3 px-3 text-right" width="130px">금액</ResizableTh>
                                    <ResizableTh className="py-3 px-3 text-center" width="100px">상태</ResizableTh>
                                    <ResizableTh className="py-3 px-3">수주일</ResizableTh>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-800">
                                {recentOrders.map(o => (
                                    <tr
                                        key={o.id}
                                        className="hover:bg-gray-800/40 transition-colors cursor-pointer border-b border-gray-800 text-gray-300"
                                        onClick={() => navigate('/sales')}
                                    >
                                        <td className="py-2.5 px-3 font-mono text-[11px] text-blue-400">{o.order_no}</td>
                                        <td className="py-2.5 px-3 font-medium text-white">{o.partner_name || '-'}</td>
                                        <td className="py-2.5 px-3 text-right text-emerald-400 tabular-nums">
                                            {formatCurrency(o.total_amount, o.currency || 'KRW')}
                                        </td>
                                        <td className="py-2.5 px-3 text-center"><StatusBadge status={o.status} /></td>
                                        <td className="py-2.5 px-3 text-gray-500">{o.order_date || '-'}</td>
                                    </tr>
                                ))}
                                {recentOrders.length === 0 && (
                                    <tr><td colSpan="5" className="py-6 text-center text-gray-600">수주 데이터 없음</td></tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                </ChartCard>

                <div className="space-y-5">
                    <ChartCard title="납기 임박 / 지연" icon={AlertTriangle}>
                        <div className="space-y-2">
                            {urgentDeliveries.length > 0 ? urgentDeliveries.map(o => {
                                const isOverdue = o.diff_days < 0;
                                return (
                                    <div
                                        key={o.id}
                                        className={`flex items-center justify-between p-2.5 rounded-lg border text-xs cursor-pointer hover:scale-[1.01] transition-transform
                                                    ${isOverdue ? 'bg-red-900/20 border-red-800/50' : 'bg-amber-900/15 border-amber-800/40'}`}
                                        onClick={() => navigate('/sales?tab=delivery_list')}
                                    >
                                        <div>
                                            <p className="font-medium text-white">{o.order_no}</p>
                                            <p className="text-gray-500">{o.partner_name}</p>
                                        </div>
                                        <div className="text-right">
                                            <p className={`font-bold ${isOverdue ? 'text-red-400' : 'text-amber-400'}`}>
                                                {isOverdue ? `${Math.abs(o.diff_days)}일 지연` : `D-${o.diff_days}`}
                                            </p>
                                            <p className="text-gray-500">{o.delivery_date}</p>
                                        </div>
                                    </div>
                                );
                            }) : (
                                <div className="py-8 text-center text-gray-600 text-sm">
                                    <CheckCircle2 className="w-8 h-8 mx-auto mb-2 opacity-30" />
                                    납기 임박 건 없음
                                </div>
                            )}
                        </div>
                    </ChartCard>

                    <ChartCard title={`발주 TOP 5 거래처 (${selectedYear}년)`} icon={Users}>
                        <div className="space-y-2.5">
                            {topCustomers.map((c, i) => {
                                const maxRev = topCustomers[0]?.revenue || 1;
                                return (
                                    <div key={i} className="space-y-1">
                                        <div className="flex justify-between text-xs">
                                            <span className="text-gray-300 font-medium truncate">{i + 1}. {c.name}</span>
                                            <span className="text-emerald-400 tabular-nums">{fmtWon(c.revenue)}</span>
                                        </div>
                                        <div className="w-full bg-gray-700/30 rounded-full h-1.5">
                                            <div
                                                className="h-full rounded-full bg-gradient-to-r from-blue-500 to-emerald-500 transition-all duration-700"
                                                style={{ width: `${pct(c.revenue, maxRev)}%` }}
                                            />
                                        </div>
                                    </div>
                                );
                            })}
                            {topCustomers.length === 0 && (
                                <p className="py-4 text-center text-gray-600 text-sm">데이터 없음</p>
                            )}
                        </div>
                    </ChartCard>
                </div>
            </div>

            {/* ── Row 6: 품질 결함 현황 & 최근 발생 품질 결함 ── */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
                <ChartCard
                    title="품질 결함 현황"
                    icon={AlertTriangle}
                    action={
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${defectSummary.unresolved_count > 0 ? 'bg-red-900/50 text-red-300 border border-red-700/50' : 'bg-emerald-900/40 text-emerald-300'}`}>
                            미해결 {fmt(defectSummary.unresolved_count)}건
                        </span>
                    }
                >
                    <div className="h-56 flex items-center justify-center">
                        {mounted && defectSummary.status_counts?.length > 0 ? (
                            <ResponsiveContainer width="100%" height="100%">
                                <PieChart>
                                    <Pie
                                        data={defectSummary.status_counts}
                                        cx="50%"
                                        cy="50%"
                                        innerRadius={45}
                                        outerRadius={70}
                                        paddingAngle={3}
                                        dataKey="value"
                                        nameKey="name"
                                        stroke="none"
                                    >
                                        {defectSummary.status_counts.map((entry, i) => (
                                            <Cell
                                                key={i}
                                                fill={entry.status === 'RESOLVED' ? '#10B981' : PIE_COLORS[i % PIE_COLORS.length]}
                                            />
                                        ))}
                                    </Pie>
                                    <Tooltip content={<CountTooltip />} />
                                    <Legend formatter={(v) => <span className="text-gray-400 text-[11px]">{v}</span>} />
                                </PieChart>
                            </ResponsiveContainer>
                        ) : (
                            <p className="text-gray-500 text-sm">결함 데이터 없음</p>
                        )}
                    </div>
                </ChartCard>

                <ChartCard title="최근 발생 품질 결함" icon={ClipboardList} className="lg:col-span-2">
                    <div className="overflow-x-auto">
                        <table className="w-full text-[11px] text-left text-gray-400">
                            <thead className="bg-gray-800/80 text-gray-400 font-semibold text-[10px] uppercase tracking-wider border-b border-gray-700">
                                <tr>
                                    <ResizableTh className="py-3 px-2" width="100px">발생일</ResizableTh>
                                    <ResizableTh className="py-3 px-2" width="180px">품목 / 공정</ResizableTh>
                                    <ResizableTh className="py-3 px-2" width="200px">결함 사유</ResizableTh>
                                    <ResizableTh className="py-3 px-2 text-center">상태</ResizableTh>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-800">
                                {recentDefects.map(d => (
                                    <tr
                                        key={d.id}
                                        className="hover:bg-gray-800/40 transition-colors cursor-pointer border-b border-gray-800 text-gray-300"
                                        onClick={() => navigate('/quality')}
                                    >
                                        <td className="py-2 px-2 text-gray-500">{d.defect_date ? new Date(d.defect_date).toLocaleDateString() : '-'}</td>
                                        <td className="py-2 px-2">
                                            <div className="font-medium text-white">{d.product_name || '-'}</div>
                                            <div className="text-[10px] text-gray-500">{d.process_name || '-'}</div>
                                        </td>
                                        <td className="py-2 px-2 text-gray-400 truncate max-w-[200px]">{d.defect_reason}</td>
                                        <td className="py-2 px-2 text-center">
                                            <span className={`px-2 py-0.5 rounded-full text-[9px] font-bold ${d.status === 'RESOLVED' ? 'bg-emerald-900/40 text-emerald-400' : 'bg-red-900/40 text-red-400'}`}>
                                                {d.status === 'RESOLVED' ? '해결' : '미해결'}
                                            </span>
                                        </td>
                                    </tr>
                                ))}
                                {recentDefects.length === 0 && (
                                    <tr><td colSpan="4" className="py-8 text-center text-gray-600">결함 내역 없음</td></tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                </ChartCard>
            </div>
        </div>
    );
};

export default Dashboard;
