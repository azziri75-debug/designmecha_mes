import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
    BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend
} from 'recharts';
import { RefreshCw, TrendingUp, TrendingDown, BarChart3 } from 'lucide-react';
import * as XLSX from 'xlsx';
import { format } from 'date-fns';
import api from '../lib/api';
import { applyNumberFormatToSheet } from '../lib/excelUtils';

const YEAR_COLORS = ['#64748b', '#a78bfa', '#34d399', '#3b82f6'];

const fmtWon = (val) => `${new Intl.NumberFormat('ko-KR').format(Math.round(val || 0))}원`;
const fmtNum = (val) => new Intl.NumberFormat('ko-KR').format(Math.round(val || 0));

const fmtAxis = (v) => {
    const abs = Math.abs(v || 0);
    if (abs >= 1_0000_0000) return `${(v / 1_0000_0000).toFixed(1)}억`;
    if (abs >= 1_0000) return `${(v / 1_0000).toFixed(0)}만`;
    return `${v}`;
};

const formatYoY = (pct) => {
    if (pct === null || pct === undefined || Number.isNaN(pct)) return '-';
    const sign = pct > 0 ? '+' : '';
    return `${sign}${pct.toFixed(1)}%`;
};

const calcYoYPct = (curr, prev) => {
    if (!prev || prev === 0) return null;
    return ((curr - prev) / Math.abs(prev)) * 100;
};

const getYoYColor = (pct, mode = 'sales') => {
    if (pct === null || pct === undefined || pct === 0) return 'text-gray-400';
    if (mode === 'purchase') {
        return pct > 0 ? 'text-amber-300' : 'text-emerald-400';
    }
    return pct > 0 ? 'text-emerald-400' : 'text-red-400';
};

const SourceBadge = ({ source }) => {
    if (source === 'accounting') {
        return (
            <span className="inline-block px-1 py-0.5 rounded text-[9px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40 leading-none">
                회계
            </span>
        );
    }
    if (source === 'system') {
        return (
            <span className="inline-block px-1 py-0.5 rounded text-[9px] font-semibold bg-blue-500/20 text-blue-300 border border-blue-500/40 leading-none">
                시스템
            </span>
        );
    }
    return (
        <span className="inline-block px-1 py-0.5 rounded text-[9px] text-gray-500 border border-gray-700 leading-none">
            -
        </span>
    );
};

const sourceLabel = (src) => (src === 'accounting' ? '회계' : src === 'system' ? '시스템' : '없음');

const DivisionMonthlyTable = ({ title, accentClass, tableData, year, prevYear, mode = 'sales' }) => {
    const months = Array.from({ length: 12 }, (_, i) => i + 1);
    const rows = tableData?.rows || [];
    const totals = tableData?.totals || {
        monthly: Array(12).fill(0),
        prev_monthly: Array(12).fill(0),
        monthly_yoy_pct: Array(12).fill(null),
        total: 0,
        prev_total: 0,
        yoy_pct: null,
    };
    const monthSources = tableData?.month_sources || Array(12).fill('none');

    return (
        <div className="bg-gray-900 rounded-xl border border-gray-800 shadow-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-800 flex flex-wrap items-center justify-between gap-2 bg-gray-800/40">
                <div className="flex items-center gap-2">
                    <span className={`w-1.5 h-5 rounded-full ${accentClass}`} />
                    <h3 className="text-sm font-bold text-white">{title}</h3>
                    <span className="text-xs text-gray-400">(단위: 원, 전년대비 = {prevYear}년 대비 증감률)</span>
                </div>
                <div className="flex items-center gap-2 text-[11px] text-gray-400">
                    <SourceBadge source="accounting" /> <span>회계자료 우선</span>
                    <SourceBadge source="system" /> <span>미입력 시 시스템자료</span>
                </div>
            </div>

            <div className="overflow-x-auto">
                <table className="w-full text-xs border-collapse">
                    <thead className="bg-gray-800/80 text-gray-300 border-b border-gray-700">
                        <tr>
                            <th className="px-3 py-2.5 text-left border-r border-gray-700 min-w-[130px]">사업부</th>
                            {months.map((m, idx) => (
                                <th key={m} className="px-2 py-2 text-center border-r border-gray-700/60 min-w-[82px]">
                                    <div className="font-semibold">{m}월</div>
                                    <div className="mt-1">
                                        <SourceBadge source={monthSources[idx]} />
                                    </div>
                                </th>
                            ))}
                            <th className="px-3 py-2.5 text-right border-l border-gray-700 min-w-[110px] text-blue-300">
                                {year}년 합계
                            </th>
                            <th className="px-3 py-2.5 text-right border-l border-gray-700/60 min-w-[105px] text-gray-400">
                                {prevYear}년 합계
                            </th>
                            <th className="px-3 py-2.5 text-right border-l border-gray-700 min-w-[82px]">
                                전년대비
                            </th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-800 text-gray-200">
                        {rows.length === 0 ? (
                            <tr>
                                <td colSpan={16} className="px-4 py-10 text-center text-gray-500">
                                    표시할 사업부 데이터가 없습니다.
                                </td>
                            </tr>
                        ) : (
                            rows.map((row) => (
                                <tr key={row.key} className="hover:bg-gray-800/40 transition-colors">
                                    <td className="px-3 py-2.5 font-semibold border-r border-gray-800 whitespace-nowrap">
                                        <span>{row.name}</span>
                                        {row.rnd_merged_note && (
                                            <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-gray-800 text-gray-400 border border-gray-700 font-normal">
                                                베어링 통합
                                            </span>
                                        )}
                                    </td>
                                    {row.monthly.map((val, idx) => (
                                        <td
                                            key={idx}
                                            className="px-2 py-2.5 text-right font-mono tabular-nums border-r border-gray-800/60"
                                            title={`${mLabel(idx)} 전년(${prevYear}년): ${fmtWon(row.prev_monthly?.[idx] || 0)}`}
                                        >
                                            {val === 0 ? <span className="text-gray-600">-</span> : fmtNum(val)}
                                        </td>
                                    ))}
                                    <td className="px-3 py-2.5 text-right font-mono tabular-nums font-bold text-blue-400 border-l border-gray-700 bg-blue-500/5">
                                        {row.total === 0 ? '-' : fmtNum(row.total)}
                                    </td>
                                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-gray-400 border-l border-gray-800">
                                        {row.prev_total === 0 ? '-' : fmtNum(row.prev_total)}
                                    </td>
                                    <td className={`px-3 py-2.5 text-right font-mono tabular-nums font-bold border-l border-gray-700 ${getYoYColor(row.yoy_pct, mode)}`}>
                                        {formatYoY(row.yoy_pct)}
                                    </td>
                                </tr>
                            ))
                        )}
                    </tbody>
                    <tfoot className="border-t-2 border-gray-700 bg-gray-800/50 font-semibold">
                        <tr className="text-white">
                            <td className="px-3 py-2.5 border-r border-gray-700 text-blue-300 font-bold">
                                전체 합계 ({year}년)
                            </td>
                            {totals.monthly.map((val, idx) => (
                                <td key={idx} className="px-2 py-2.5 text-right font-mono tabular-nums border-r border-gray-700/60">
                                    {val === 0 ? <span className="text-gray-600">-</span> : fmtNum(val)}
                                </td>
                            ))}
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums font-extrabold text-blue-400 border-l border-gray-700">
                                {fmtNum(totals.total)}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums text-gray-300 border-l border-gray-700/60">
                                {fmtNum(totals.prev_total)}
                            </td>
                            <td className={`px-3 py-2.5 text-right font-mono tabular-nums font-extrabold border-l border-gray-700 ${getYoYColor(totals.yoy_pct, mode)}`}>
                                {formatYoY(totals.yoy_pct)}
                            </td>
                        </tr>
                        <tr className="text-gray-400 bg-gray-900/60">
                            <td className="px-3 py-2 border-r border-gray-800">
                                전년 동월 ({prevYear}년)
                            </td>
                            {totals.prev_monthly.map((val, idx) => (
                                <td key={idx} className="px-2 py-2 text-right font-mono tabular-nums border-r border-gray-800/60">
                                    {val === 0 ? <span className="text-gray-600">-</span> : fmtNum(val)}
                                </td>
                            ))}
                            <td className="px-3 py-2 text-right font-mono tabular-nums border-l border-gray-700" colSpan={3}>
                                기준연도 비교
                            </td>
                        </tr>
                        <tr className="bg-gray-900/90 border-t border-gray-800">
                            <td className="px-3 py-2 border-r border-gray-800 text-gray-300">
                                전년대비 (%)
                            </td>
                            {totals.monthly_yoy_pct.map((pct, idx) => (
                                <td
                                    key={idx}
                                    className={`px-2 py-2 text-right font-mono tabular-nums font-bold border-r border-gray-800/60 ${getYoYColor(pct, mode)}`}
                                >
                                    {formatYoY(pct)}
                                </td>
                            ))}
                            <td className="px-3 py-2 text-right font-mono tabular-nums border-l border-gray-700" colSpan={2}>
                                연간 증감률
                            </td>
                            <td className={`px-3 py-2 text-right font-mono tabular-nums font-bold border-l border-gray-700 ${getYoYColor(totals.yoy_pct, mode)}`}>
                                {formatYoY(totals.yoy_pct)}
                            </td>
                        </tr>
                    </tfoot>
                </table>
            </div>
        </div>
    );
};

const mLabel = (idx) => `${idx + 1}월`;

const MultiYearChartTooltip = ({ active, payload, label, years }) => {
    if (!active || !payload || !payload.length) return null;
    const row = payload[0]?.payload || {};

    return (
        <div className="bg-gray-900 border border-gray-700 rounded-lg p-3 shadow-2xl text-xs min-w-[230px]">
            <div className="font-bold text-white mb-2 pb-1 border-b border-gray-800">{label} 매출 비교</div>
            <div className="space-y-1.5">
                {years.map((y, idx) => {
                    const yKey = String(y);
                    const val = Number(row[yKey] || 0);
                    const src = row[`_src_${yKey}`];
                    const prevVal = idx > 0 ? Number(row[String(years[idx - 1])] || 0) : null;
                    const yoy = idx > 0 ? calcYoYPct(val, prevVal) : null;
                    const color = YEAR_COLORS[idx % YEAR_COLORS.length];
                    return (
                        <div key={y} className="flex items-center justify-between gap-3">
                            <div className="flex items-center gap-1.5">
                                <span className="w-2.5 h-2.5 rounded-sm inline-block" style={{ backgroundColor: color }} />
                                <span className="text-gray-200 font-semibold">{y}년</span>
                                <span className="text-[10px] text-gray-400">({sourceLabel(src)})</span>
                            </div>
                            <div className="text-right font-mono tabular-nums">
                                <span className="text-white font-bold">{fmtWon(val)}</span>
                                {yoy !== null && (
                                    <span className={`ml-1.5 text-[11px] font-bold ${yoy > 0 ? 'text-emerald-400' : yoy < 0 ? 'text-red-400' : 'text-gray-400'}`}>
                                        ({formatYoY(yoy)})
                                    </span>
                                )}
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
};

const SettlementAnnualAnalysisTab = ({ year, exchangeRate, exportRef }) => {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [selectedDivKey, setSelectedDivKey] = useState('ALL');
    const [enabledYears, setEnabledYears] = useState({});

    const fetchAnalysis = useCallback(async () => {
        setLoading(true);
        try {
            const res = await api.get('/settlement/annual-analysis', {
                params: { year, past_years: 3, exchange_rate: exchangeRate },
            });
            const payload = res.data || null;
            setData(payload);
            if (payload?.years) {
                const init = {};
                payload.years.forEach((y) => { init[y] = true; });
                setEnabledYears(init);
            }
        } catch (e) {
            console.error(e);
            setData(null);
        } finally {
            setLoading(false);
        }
    }, [year, exchangeRate]);

    useEffect(() => {
        fetchAnalysis();
    }, [fetchAnalysis]);

    const chartDivisions = data?.chart?.divisions || [];
    const chartYears = data?.chart?.years || [];

    useEffect(() => {
        if (chartDivisions.length > 0 && !chartDivisions.some((d) => d.key === selectedDivKey)) {
            setSelectedDivKey('ALL');
        }
    }, [chartDivisions, selectedDivKey]);

    const chartRows = useMemo(() => {
        const raw = data?.chart?.by_division?.[selectedDivKey] || [];
        return raw.map((item) => {
            const row = { label: item.label };
            chartYears.forEach((y) => {
                const k = String(y);
                row[k] = item.values?.[k] || 0;
                row[`_src_${k}`] = item.sources?.[k] || 'none';
            });
            return row;
        });
    }, [data, selectedDivKey, chartYears]);

    const chartAnnualTotals = data?.chart?.annual_totals?.[selectedDivKey] || {};

    const toggleYear = (y) => {
        setEnabledYears((prev) => {
            const next = { ...prev, [y]: !prev[y] };
            if (!Object.values(next).some(Boolean)) return prev;
            return next;
        });
    };

    useEffect(() => {
        if (!exportRef) return;
        exportRef.current = () => {
            if (!data) {
                alert('다운로드할 데이터가 없습니다.');
                return;
            }
            const wb = XLSX.utils.book_new();
            const months = Array.from({ length: 12 }, (_, i) => `${i + 1}월`);
            const header = ['사업부', ...months, `${data.year}년 합계`, `${data.prev_year}년 합계`, '전년대비(%)'];

            const buildSheet = (tableData, sheetTitle) => {
                const srcRow = ['데이터 출처', ...(tableData?.month_sources || []).map(sourceLabel), '', '', ''];
                const body = (tableData?.rows || []).map((r) => [
                    r.name,
                    ...r.monthly,
                    r.total,
                    r.prev_total,
                    formatYoY(r.yoy_pct),
                ]);
                const t = tableData?.totals || {};
                const totRow = [
                    `전체 합계 (${data.year}년)`,
                    ...(t.monthly || Array(12).fill(0)),
                    t.total || 0,
                    t.prev_total || 0,
                    formatYoY(t.yoy_pct),
                ];
                const prevRow = [
                    `전년 동월 (${data.prev_year}년)`,
                    ...(t.prev_monthly || Array(12).fill(0)),
                    '', '', '',
                ];
                const yoyRow = [
                    '전년대비 (%)',
                    ...(t.monthly_yoy_pct || []).map(formatYoY),
                    '', '', formatYoY(t.yoy_pct),
                ];
                const aoa = [[sheetTitle], [], srcRow, header, ...body, totRow, prevRow, yoyRow];
                const ws = XLSX.utils.aoa_to_sheet(aoa);
                applyNumberFormatToSheet(ws, { colIndices: Array.from({ length: 14 }, (_, i) => i + 1), startRow: 4 });
                ws['!cols'] = [{ wch: 20 }, ...Array(14).fill({ wch: 14 }), { wch: 12 }];
                return ws;
            };

            XLSX.utils.book_append_sheet(wb, buildSheet(data.sales_table, `${data.year}년 월별 매출실적 (사업부별)`), '월별_매출실적');
            XLSX.utils.book_append_sheet(wb, buildSheet(data.purchase_table, `${data.year}년 월별 매입실적 (사업부별)`), '월별_매입실적');

            const divName = chartDivisions.find((d) => d.key === selectedDivKey)?.name || '전체 사업부';
            const chartHeader = ['월', ...chartYears.map((y) => `${y}년`)];
            const chartBody = chartRows.map((r) => [r.label, ...chartYears.map((y) => r[String(y)] || 0)]);
            const wsChart = XLSX.utils.aoa_to_sheet([[`${divName} 다개년 월별 매출 비교 (${chartYears[0]}~${data.year})`], [], chartHeader, ...chartBody]);
            applyNumberFormatToSheet(wsChart, { colIndices: chartYears.map((_, i) => i + 1), startRow: 3 });
            wsChart['!cols'] = [{ wch: 10 }, ...chartYears.map(() => ({ wch: 16 }))];
            XLSX.utils.book_append_sheet(wb, wsChart, '다개년_월별매출');

            XLSX.writeFile(wb, `연간실적분석-${data.year}-${format(new Date(), 'yyyyMMdd')}.xlsx`);
        };
    }, [exportRef, data, chartRows, chartYears, chartDivisions, selectedDivKey]);

    if (loading && !data) {
        return (
            <div className="bg-gray-900 rounded-xl border border-gray-800 p-16 text-center text-gray-400 animate-pulse">
                연간 실적 및 과거 3개년 데이터를 분석하는 중...
            </div>
        );
    }

    if (!data) {
        return (
            <div className="bg-gray-900 rounded-xl border border-gray-800 p-16 text-center text-gray-500">
                연간실적분석 데이터를 불러오지 못했습니다.
            </div>
        );
    }

    const summary = data.summary || {};

    return (
        <div className="space-y-6">
            {/* 상단 안내 + 새로고침 */}
            <div className="flex flex-wrap items-center justify-between gap-3 bg-gray-900/70 border border-gray-800 rounded-xl px-4 py-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-gray-300">
                    <span className="px-2 py-0.5 rounded bg-blue-500/20 text-blue-300 border border-blue-500/40 font-bold">
                        기준 안내
                    </span>
                    <span>
                        각 월별로 <strong className="text-amber-300">회계자료</strong>가 입력된 경우 회계자료를 우선 적용하며, 미입력 월은 <strong className="text-blue-300">시스템자료</strong>를 자동 반영합니다.
                    </span>
                </div>
                <button
                    onClick={fetchAnalysis}
                    disabled={loading}
                    className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 border border-gray-700 rounded-lg text-xs text-gray-300 hover:text-white hover:bg-gray-700 transition-colors"
                >
                    <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                    새로고침
                </button>
            </div>

            {/* KPI 요약 카드 */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="bg-gray-900 border border-gray-800 rounded-xl p-4">
                    <div className="flex items-center justify-between text-xs text-gray-400">
                        <span>{data.year}년 누적 매출실적</span>
                        <span className={`font-mono font-bold ${getYoYColor(summary.sales_yoy_pct, 'sales')}`}>
                            전년대비 {formatYoY(summary.sales_yoy_pct)}
                        </span>
                    </div>
                    <div className="text-2xl font-extrabold text-blue-400 tabular-nums mt-1.5">
                        {fmtWon(summary.sales_total)}
                    </div>
                    <div className="text-xs text-gray-400 mt-1 tabular-nums">
                        전년({data.prev_year}년): {fmtWon(summary.prev_sales_total)}
                    </div>
                </div>

                <div className="bg-gray-900 border border-gray-800 rounded-xl p-4">
                    <div className="flex items-center justify-between text-xs text-gray-400">
                        <span>{data.year}년 누적 매입실적</span>
                        <span className={`font-mono font-bold ${getYoYColor(summary.purchase_yoy_pct, 'purchase')}`}>
                            전년대비 {formatYoY(summary.purchase_yoy_pct)}
                        </span>
                    </div>
                    <div className="text-2xl font-extrabold text-amber-300 tabular-nums mt-1.5">
                        {fmtWon(summary.purchase_total)}
                    </div>
                    <div className="text-xs text-gray-400 mt-1 tabular-nums">
                        전년({data.prev_year}년): {fmtWon(summary.prev_purchase_total)}
                    </div>
                </div>

                <div className="bg-gray-900 border border-gray-800 rounded-xl p-4">
                    <div className="flex items-center justify-between text-xs text-gray-400">
                        <span>{data.year}년 손익 (매출 - 매입)</span>
                        <span className={`inline-flex items-center gap-1 font-mono font-bold ${(summary.profit_diff || 0) >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                            {(summary.profit_diff || 0) >= 0 ? <TrendingUp className="w-3.5 h-3.5" /> : <TrendingDown className="w-3.5 h-3.5" />}
                            {summary.profit_diff > 0 ? '+' : ''}{fmtWon(summary.profit_diff)}
                        </span>
                    </div>
                    <div className={`text-2xl font-extrabold tabular-nums mt-1.5 ${(summary.profit_total || 0) >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                        {fmtWon(summary.profit_total)}
                    </div>
                    <div className="text-xs text-gray-400 mt-1 tabular-nums">
                        전년({data.prev_year}년): {fmtWon(summary.prev_profit_total)}
                        {summary.profit_yoy_pct !== null && summary.profit_yoy_pct !== undefined && (
                            <span className="ml-1.5">({formatYoY(summary.profit_yoy_pct)})</span>
                        )}
                    </div>
                </div>
            </div>

            {/* 상단 표 ①: 당해연도 월별 매출실적 (사업부별) */}
            <DivisionMonthlyTable
                title={`${data.year}년 월별 매출실적 (사업부별)`}
                accentClass="bg-blue-500"
                tableData={data.sales_table}
                year={data.year}
                prevYear={data.prev_year}
                mode="sales"
            />

            {/* 상단 표 ②: 당해연도 월별 매입실적 (사업부별) */}
            <DivisionMonthlyTable
                title={`${data.year}년 월별 매입실적 (사업부별)`}
                accentClass="bg-amber-400"
                tableData={data.purchase_table}
                year={data.year}
                prevYear={data.prev_year}
                mode="purchase"
            />

            {/* 하단 막대그래프: 당해연도 + 과거 3개년 월별 매출실적 비교 */}
            <div className="bg-gray-900 rounded-xl border border-gray-800 shadow-xl p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                        <BarChart3 className="w-5 h-5 text-blue-400" />
                        <h3 className="text-base font-bold text-white">
                            월별 매출실적 다개년 비교 ({chartYears[0]}년 ~ {data.year}년)
                        </h3>
                    </div>

                    {/* 사업부 필터 */}
                    <div className="flex flex-wrap items-center gap-1.5">
                        {chartDivisions.map((div) => (
                            <button
                                key={div.key}
                                onClick={() => setSelectedDivKey(div.key)}
                                className={`px-3 py-1 rounded-lg text-xs font-semibold transition-colors border ${
                                    selectedDivKey === div.key
                                        ? 'bg-blue-600 text-white border-blue-500'
                                        : 'bg-gray-800 text-gray-300 border-gray-700 hover:bg-gray-700'
                                }`}
                            >
                                {div.name}
                            </button>
                        ))}
                    </div>
                </div>

                {/* 연도별 연간 합계 & 토글 */}
                <div className="flex flex-wrap items-center gap-2">
                    {chartYears.map((y, idx) => {
                        const color = YEAR_COLORS[idx % YEAR_COLORS.length];
                        const active = !!enabledYears[y];
                        const yTot = chartAnnualTotals[String(y)] || 0;
                        const prevYTot = idx > 0 ? (chartAnnualTotals[String(chartYears[idx - 1])] || 0) : null;
                        const yoy = idx > 0 ? calcYoYPct(yTot, prevYTot) : null;
                        return (
                            <button
                                key={y}
                                onClick={() => toggleYear(y)}
                                className={`flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs transition-all ${
                                    active
                                        ? 'bg-gray-800/90 border-gray-600 text-white'
                                        : 'bg-gray-900/40 border-gray-800 text-gray-500 opacity-50'
                                }`}
                            >
                                <span className="w-3 h-3 rounded-sm inline-block" style={{ backgroundColor: color }} />
                                <span className="font-bold">{y}년</span>
                                <span className="font-mono tabular-nums text-gray-300">{fmtWon(yTot)}</span>
                                {yoy !== null && (
                                    <span className={`font-mono font-bold ${yoy > 0 ? 'text-emerald-400' : yoy < 0 ? 'text-red-400' : 'text-gray-400'}`}>
                                        ({formatYoY(yoy)})
                                    </span>
                                )}
                            </button>
                        );
                    })}
                </div>

                <div className="h-[360px] w-full">
                    <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={chartRows} margin={{ top: 16, right: 16, left: 10, bottom: 4 }}>
                            <CartesianGrid strokeDasharray="3 3" stroke="#334155" opacity={0.4} vertical={false} />
                            <XAxis dataKey="label" stroke="#94a3b8" tick={{ fontSize: 12 }} />
                            <YAxis stroke="#94a3b8" tick={{ fontSize: 11 }} tickFormatter={fmtAxis} width={60} />
                            <Tooltip
                                content={<MultiYearChartTooltip years={chartYears.filter((y) => enabledYears[y])} />}
                                cursor={{ fill: 'rgba(148, 163, 184, 0.08)' }}
                            />
                            <Legend
                                formatter={(val) => <span className="text-xs text-gray-300">{val}년</span>}
                            />
                            {chartYears.map((y, idx) =>
                                enabledYears[y] ? (
                                    <Bar
                                        key={y}
                                        dataKey={String(y)}
                                        name={String(y)}
                                        fill={YEAR_COLORS[idx % YEAR_COLORS.length]}
                                        radius={[4, 4, 0, 0]}
                                        maxBarSize={26}
                                    />
                                ) : null
                            )}
                        </BarChart>
                    </ResponsiveContainer>
                </div>
            </div>
        </div>
    );
};

export default SettlementAnnualAnalysisTab;
