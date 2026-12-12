import React, { useEffect, useState, useCallback, useMemo } from 'react';
import api from '../lib/api';
import { Save, RotateCcw, Calendar, Calculator, CheckCircle2 } from 'lucide-react';

const EXPENSE_FIELDS_FALLBACK = [
    { key: 'salary', label: '급여및수당' },
    { key: 'raw_material', label: '원재료비' },
    { key: 'outsourcing', label: '외주비' },
    { key: 'welfare', label: '복리후생비' },
    { key: 'travel', label: '여비교통비' },
    { key: 'freight', label: '운반비' },
    { key: 'consumables', label: '소모품비' },
    { key: 'commission', label: '지급수수료' },
    { key: 'other_expense', label: '기타' },
    { key: 'depreciation', label: '감가상각비' },
];

const fmtNum = (val) => {
    const n = Number(val || 0);
    if (!Number.isFinite(n) || n === 0) return '-';
    return Math.round(n).toLocaleString('ko-KR');
};

const fmtSigned = (val) => {
    const n = Math.round(Number(val || 0));
    if (!Number.isFinite(n) || n === 0) return '-';
    if (n < 0) return `- ${Math.abs(n).toLocaleString('ko-KR')}`;
    return n.toLocaleString('ko-KR');
};

const fmtRate = (num, denom) => {
    if (!denom || denom === 0) return '-';
    return `${((num / denom) * 100).toFixed(1)}%`;
};

const parseNumericInput = (raw) => {
    const cleaned = String(raw ?? '').replace(/[^0-9.-]/g, '');
    if (!cleaned || cleaned === '-') return 0;
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : 0;
};

const MoneyInputCell = ({ value, onChange, highlight = false }) => {
    const [focused, setFocused] = useState(false);
    const [draft, setDraft] = useState('');

    useEffect(() => {
        if (!focused) {
            setDraft(value ? Math.round(value).toLocaleString('ko-KR') : '');
        }
    }, [value, focused]);

    return (
        <input
            type="text"
            inputMode="numeric"
            value={focused ? draft : (value ? Math.round(value).toLocaleString('ko-KR') : '')}
            placeholder="-"
            onFocus={() => {
                setFocused(true);
                setDraft(value ? String(Math.round(value)) : '');
            }}
            onChange={(e) => {
                const raw = e.target.value;
                setDraft(raw);
                onChange(parseNumericInput(raw));
            }}
            onBlur={() => {
                setFocused(false);
            }}
            className={`w-full text-right px-2 py-1.5 text-sm font-mono rounded border transition-colors outline-none
                ${highlight
                    ? 'bg-blue-950/30 border-blue-700/50 focus:border-blue-400 text-amber-300 font-bold'
                    : 'bg-gray-900/60 border-gray-700/60 focus:border-blue-500 text-gray-100'
                } placeholder-gray-600`}
        />
    );
};

const AccountingDataTab = () => {
    const now = new Date();
    const [year, setYear] = useState(now.getFullYear());
    const [selectedMonth, setSelectedMonth] = useState(now.getMonth() + 1); // 1..12 | 'ALL'
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [dirty, setDirty] = useState(false);

    const [divisions, setDivisions] = useState([]);
    const [expenseFields, setExpenseFields] = useState(EXPENSE_FIELDS_FALLBACK);
    const [enteredMonths, setEnteredMonths] = useState([]);
    const [availableYears, setAvailableYears] = useState([now.getFullYear()]);
    // gridMap: { [division_key]: { division_key, major_group_id, division_name, sales_amount, salary, ... } }
    const [gridMap, setGridMap] = useState({});
    // annualRecords: all records in year (used when selectedMonth === 'ALL')
    const [yearRecords, setYearRecords] = useState([]);

    const createEmptyRow = useCallback((div) => {
        const row = {
            division_key: div.key,
            major_group_id: div.major_group_id ?? null,
            division_name: div.name,
            sales_amount: 0,
        };
        EXPENSE_FIELDS_FALLBACK.forEach(f => { row[f.key] = 0; });
        return row;
    }, []);

    const loadAccounting = useCallback(async (yr, mMode) => {
        setLoading(true);
        try {
            const params = { year: yr };
            if (mMode !== 'ALL') params.month = mMode;
            const res = await api.get('/basics/accounting-records', { params });
            const payload = res.data || {};
            const divs = payload.divisions || [];
            const fields = payload.expense_fields?.length ? payload.expense_fields : EXPENSE_FIELDS_FALLBACK;
            const recs = payload.records || [];

            setDivisions(divs);
            setExpenseFields(fields);
            setEnteredMonths(payload.entered_months || []);
            if (payload.available_years?.length) setAvailableYears(payload.available_years);

            if (mMode === 'ALL') {
                setYearRecords(recs);
                const aggMap = {};
                divs.forEach(d => { aggMap[d.key] = createEmptyRow(d); });
                recs.forEach(r => {
                    if (!aggMap[r.division_key]) {
                        aggMap[r.division_key] = createEmptyRow({
                            key: r.division_key,
                            major_group_id: r.major_group_id,
                            name: r.division_name,
                        });
                    }
                    aggMap[r.division_key].sales_amount += Number(r.sales_amount || 0);
                    fields.forEach(f => {
                        aggMap[r.division_key][f.key] += Number(r[f.key] || 0);
                    });
                });
                setGridMap(aggMap);
            } else {
                const map = {};
                divs.forEach(d => { map[d.key] = createEmptyRow(d); });
                recs.forEach(r => {
                    map[r.division_key] = {
                        ...createEmptyRow({ key: r.division_key, major_group_id: r.major_group_id, name: r.division_name }),
                        ...r,
                    };
                });
                setGridMap(map);
            }
            setDirty(false);
        } catch (err) {
            console.error('Failed to fetch accounting records:', err);
        } finally {
            setLoading(false);
        }
    }, [createEmptyRow]);

    useEffect(() => {
        loadAccounting(year, selectedMonth);
    }, [year, selectedMonth, loadAccounting]);

    const handleCellChange = (divKey, fieldKey, numericValue) => {
        setGridMap(prev => ({
            ...prev,
            [divKey]: {
                ...(prev[divKey] || {}),
                [fieldKey]: numericValue,
            },
        }));
        setDirty(true);
    };

    const handleSwitchYear = (newYear) => {
        if (dirty && !window.confirm('저장하지 않은 수정 내역이 있습니다. 연도를 변경하시겠습니까?')) return;
        setYear(newYear);
    };

    const handleSwitchMonth = (newMonth) => {
        if (newMonth === selectedMonth) return;
        if (dirty && !window.confirm('저장하지 않은 수정 내역이 있습니다. 월을 변경하시겠습니까?')) return;
        setSelectedMonth(newMonth);
    };

    const handleSave = async () => {
        if (selectedMonth === 'ALL') return;
        setSaving(true);
        try {
            const rows = divisions.map(d => {
                const row = gridMap[d.key] || createEmptyRow(d);
                return {
                    division_key: d.key,
                    major_group_id: d.major_group_id ?? null,
                    division_name: d.name,
                    sales_amount: Number(row.sales_amount || 0),
                    ...Object.fromEntries(expenseFields.map(f => [f.key, Number(row[f.key] || 0)])),
                };
            });
            const res = await api.put('/basics/accounting-records', {
                year,
                month: selectedMonth,
                rows,
            });
            const payload = res.data || {};
            setEnteredMonths(payload.entered_months || []);
            if (payload.available_years?.length) setAvailableYears(payload.available_years);
            setDirty(false);
            alert(`${year}년 ${selectedMonth}월 회계자료가 저장되었습니다.`);
        } catch (err) {
            console.error(err);
            alert('저장 실패: ' + (err.response?.data?.detail || err.message));
        } finally {
            setSaving(false);
        }
    };

    const handleResetMonth = async () => {
        if (selectedMonth === 'ALL') return;
        if (!window.confirm(`${year}년 ${selectedMonth}월 회계자료를 모두 초기화(삭제)하시겠습니까?`)) return;
        setSaving(true);
        try {
            await api.delete('/basics/accounting-records', { params: { year, month: selectedMonth } });
            await loadAccounting(year, selectedMonth);
            alert('초기화되었습니다.');
        } catch (err) {
            alert('삭제 실패: ' + (err.response?.data?.detail || err.message));
        } finally {
            setSaving(false);
        }
    };

    // Computed summaries across divisions & rows
    const computed = useMemo(() => {
        const salesByDiv = {};
        const purByDiv = {};
        const profitByDiv = {};
        let totalSales = 0;
        let totalPurchase = 0;

        divisions.forEach(d => {
            const r = gridMap[d.key] || {};
            const s = Number(r.sales_amount || 0);
            const p = expenseFields.reduce((acc, f) => acc + Number(r[f.key] || 0), 0);
            salesByDiv[d.key] = s;
            purByDiv[d.key] = p;
            profitByDiv[d.key] = s - p;
            totalSales += s;
            totalPurchase += p;
        });

        const rowTotals = {};
        expenseFields.forEach(f => {
            rowTotals[f.key] = divisions.reduce((acc, d) => acc + Number(gridMap[d.key]?.[f.key] || 0), 0);
        });

        return {
            salesByDiv,
            purByDiv,
            profitByDiv,
            totalSales,
            totalPurchase,
            totalProfit: totalSales - totalPurchase,
            rowTotals,
        };
    }, [divisions, expenseFields, gridMap]);

    // Monthly overview table when selectedMonth === 'ALL'
    const monthlyOverview = useMemo(() => {
        if (selectedMonth !== 'ALL') return [];
        const list = Array.from({ length: 12 }, (_, idx) => ({
            month: idx + 1,
            sales: 0,
            purchase: 0,
        }));
        yearRecords.forEach(r => {
            const mIdx = Number(r.month) - 1;
            if (mIdx < 0 || mIdx > 11) return;
            list[mIdx].sales += Number(r.sales_amount || 0);
            list[mIdx].purchase += expenseFields.reduce((acc, f) => acc + Number(r[f.key] || 0), 0);
        });
        return list.map(m => ({ ...m, profit: m.sales - m.purchase }));
    }, [selectedMonth, yearRecords, expenseFields]);

    const isAnnualView = selectedMonth === 'ALL';

    return (
        <div className="space-y-4">
            {/* 상단 컨트롤 바 */}
            <div className="bg-gray-800/70 border border-gray-700 rounded-xl p-4 flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-3">
                    <div className="flex items-center gap-2">
                        <Calendar className="w-4 h-4 text-blue-400" />
                        <span className="text-xs font-semibold text-gray-400">회계연도</span>
                        <select
                            value={year}
                            onChange={(e) => handleSwitchYear(Number(e.target.value))}
                            className="bg-gray-900 border border-gray-700 text-white text-sm font-bold rounded-lg px-3 py-1.5 focus:outline-none focus:border-blue-500"
                        >
                            {availableYears.map(y => (
                                <option key={y} value={y}>{y}년</option>
                            ))}
                        </select>
                    </div>

                    <div className="flex flex-wrap items-center gap-1 bg-gray-900/80 p-1 rounded-lg border border-gray-700">
                        {Array.from({ length: 12 }, (_, i) => i + 1).map(m => {
                            const hasData = enteredMonths.includes(m);
                            const active = selectedMonth === m;
                            return (
                                <button
                                    key={m}
                                    type="button"
                                    onClick={() => handleSwitchMonth(m)}
                                    className={`relative px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                                        active
                                            ? 'bg-blue-600 text-white shadow'
                                            : hasData
                                                ? 'text-emerald-300 hover:bg-gray-800'
                                                : 'text-gray-400 hover:bg-gray-800 hover:text-gray-200'
                                    }`}
                                >
                                    {m}월
                                    {hasData && (
                                        <span className={`inline-block w-1.5 h-1.5 rounded-full ml-1 align-middle ${active ? 'bg-white' : 'bg-emerald-400'}`} />
                                    )}
                                </button>
                            );
                        })}
                        <button
                            type="button"
                            onClick={() => handleSwitchMonth('ALL')}
                            className={`px-3 py-1 rounded-md text-xs font-bold transition-colors ml-1 ${
                                isAnnualView
                                    ? 'bg-amber-600 text-white shadow'
                                    : 'text-amber-400 hover:bg-gray-800'
                            }`}
                        >
                            연간 합계
                        </button>
                    </div>
                </div>

                {!isAnnualView && (
                    <div className="flex items-center gap-2">
                        {dirty && (
                            <span className="text-xs text-amber-400 font-medium">미저장 변경사항 있음</span>
                        )}
                        <button
                            type="button"
                            onClick={handleResetMonth}
                            disabled={saving || loading}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-700 hover:bg-gray-600 disabled:opacity-50 text-gray-200 text-xs font-semibold rounded-lg border border-gray-600 transition-colors"
                        >
                            <RotateCcw className="w-3.5 h-3.5" />
                            월 초기화
                        </button>
                        <button
                            type="button"
                            onClick={handleSave}
                            disabled={saving || loading}
                            className="flex items-center gap-1.5 px-4 py-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-bold rounded-lg shadow-lg shadow-blue-900/30 transition-colors"
                        >
                            <Save className="w-3.5 h-3.5" />
                            {saving ? '저장 중...' : `${year}년 ${selectedMonth}월 저장`}
                        </button>
                    </div>
                )}
            </div>

            {/* 안내 배너 */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-blue-950/30 border border-blue-800/40 rounded-lg text-xs text-blue-200">
                <div className="flex items-center gap-2">
                    <Calculator className="w-4 h-4 text-blue-400 shrink-0" />
                    <span>
                        입력된 월의 <strong>매출(A)</strong>은 대시보드 매출액에 우선 반영되며, 결산관리(매출내역 · 차트분석)에서는 별도 회계자료 섹션으로 함께 표시됩니다.
                    </span>
                </div>
                <div className="flex items-center gap-1.5 text-emerald-300">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>입력 완료: {enteredMonths.length}개월 ({enteredMonths.length > 0 ? enteredMonths.map(m => `${m}월`).join(', ') : '없음'})</span>
                </div>
            </div>

            {/* 메인 표 (첨부 양식 기반) */}
            <div className="bg-gray-900 border border-gray-700 rounded-xl overflow-hidden shadow-xl">
                <div className="overflow-x-auto">
                    <table className="w-full text-sm border-collapse">
                        <thead>
                            <tr className="bg-gray-800 text-gray-200 border-b border-gray-600">
                                <th className="px-3 py-3 text-center border-r border-gray-700 w-24">구분</th>
                                <th className="px-3 py-3 text-center border-r border-gray-700 w-32">항목</th>
                                {divisions.map(d => (
                                    <th key={d.key} className="px-3 py-3 text-center border-r border-gray-700 min-w-[140px]">
                                        {d.name}
                                    </th>
                                ))}
                                <th className="px-3 py-3 text-center border-r border-gray-700 min-w-[140px] bg-gray-800/90 text-white">
                                    합계
                                </th>
                                <th className="px-3 py-3 text-center w-24 bg-gray-800/90 text-gray-300">
                                    원가율
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {loading ? (
                                <tr>
                                    <td colSpan={divisions.length + 4} className="py-16 text-center text-gray-400 animate-pulse">
                                        회계자료를 불러오는 중...
                                    </td>
                                </tr>
                            ) : (
                                <>
                                    {/* 매출(A) */}
                                    <tr className="bg-gray-800/40 border-b-2 border-gray-600">
                                        <td className="px-3 py-3 text-center font-bold text-amber-300 border-r border-gray-700">
                                            매출(A)
                                        </td>
                                        <td className="px-3 py-3 text-center text-gray-500 border-r border-gray-700">-</td>
                                        {divisions.map(d => (
                                            <td key={d.key} className="px-2 py-2 border-r border-gray-700 text-right">
                                                {isAnnualView ? (
                                                    <span className="font-mono font-bold text-amber-300 px-2">
                                                        {fmtNum(computed.salesByDiv[d.key])}
                                                    </span>
                                                ) : (
                                                    <MoneyInputCell
                                                        value={gridMap[d.key]?.sales_amount || 0}
                                                        onChange={(val) => handleCellChange(d.key, 'sales_amount', val)}
                                                        highlight={true}
                                                    />
                                                )}
                                            </td>
                                        ))}
                                        <td className="px-3 py-3 text-right font-mono font-extrabold text-amber-300 border-r border-gray-700 bg-gray-800/30">
                                            {fmtNum(computed.totalSales)}
                                        </td>
                                        <td className="px-3 py-3 text-center text-gray-500 bg-gray-800/30">-</td>
                                    </tr>

                                    {/* 매입(B) 10개 항목 */}
                                    {expenseFields.map((field, fIdx) => {
                                        const rowTotal = computed.rowTotals[field.key] || 0;
                                        return (
                                            <tr key={field.key} className="border-b border-gray-800 hover:bg-gray-800/20">
                                                {fIdx === 0 && (
                                                    <td
                                                        rowSpan={expenseFields.length + 1}
                                                        className="px-3 py-3 text-center font-bold text-gray-200 border-r border-gray-700 bg-gray-900 align-middle"
                                                    >
                                                        매입(B)
                                                    </td>
                                                )}
                                                <td className="px-3 py-2 text-center text-gray-300 font-medium border-r border-gray-700">
                                                    {field.label}
                                                </td>
                                                {divisions.map(d => (
                                                    <td key={d.key} className="px-2 py-1.5 border-r border-gray-700 text-right">
                                                        {isAnnualView ? (
                                                            <span className="font-mono text-gray-200 px-2">
                                                                {fmtNum(gridMap[d.key]?.[field.key] || 0)}
                                                            </span>
                                                        ) : (
                                                            <MoneyInputCell
                                                                value={gridMap[d.key]?.[field.key] || 0}
                                                                onChange={(val) => handleCellChange(d.key, field.key, val)}
                                                            />
                                                        )}
                                                    </td>
                                                ))}
                                                <td className="px-3 py-2 text-right font-mono text-gray-200 border-r border-gray-700 bg-gray-800/20">
                                                    {fmtNum(rowTotal)}
                                                </td>
                                                <td className="px-3 py-2 text-right font-mono text-gray-400 bg-gray-800/20">
                                                    {fmtRate(rowTotal, computed.totalSales)}
                                                </td>
                                            </tr>
                                        );
                                    })}

                                    {/* 계 (매입 합계) */}
                                    <tr className="bg-gray-800/60 border-b-2 border-gray-600 font-bold">
                                        <td className="px-3 py-2.5 text-center text-white border-r border-gray-700">계</td>
                                        {divisions.map(d => (
                                            <td key={d.key} className="px-3 py-2.5 text-right font-mono text-white border-r border-gray-700">
                                                {fmtNum(computed.purByDiv[d.key])}
                                            </td>
                                        ))}
                                        <td className="px-3 py-2.5 text-right font-mono text-white border-r border-gray-700">
                                            {fmtNum(computed.totalPurchase)}
                                        </td>
                                        <td className="px-3 py-2.5 text-right font-mono text-amber-300">
                                            {fmtRate(computed.totalPurchase, computed.totalSales)}
                                        </td>
                                    </tr>

                                    {/* 손 익(A-B) */}
                                    <tr className="bg-amber-400/95 text-gray-950 font-extrabold border-t-2 border-amber-500">
                                        <td colSpan={2} className="px-3 py-3 text-center border-r border-amber-600/40 tracking-wide">
                                            손 익(A-B)
                                        </td>
                                        {divisions.map(d => {
                                            const p = computed.profitByDiv[d.key] || 0;
                                            return (
                                                <td key={d.key} className={`px-3 py-3 text-right font-mono border-r border-amber-600/40 ${p < 0 ? 'text-red-800' : 'text-gray-950'}`}>
                                                    {fmtSigned(p)}
                                                </td>
                                            );
                                        })}
                                        <td className={`px-3 py-3 text-right font-mono border-r border-amber-600/40 ${computed.totalProfit < 0 ? 'text-red-800' : 'text-gray-950'}`}>
                                            {fmtSigned(computed.totalProfit)}
                                        </td>
                                        <td className={`px-3 py-3 text-right font-mono ${computed.totalProfit < 0 ? 'text-red-800' : 'text-gray-950'}`}>
                                            {fmtRate(computed.totalProfit, computed.totalSales)}
                                        </td>
                                    </tr>
                                </>
                            )}
                        </tbody>
                    </table>
                </div>
            </div>

            {/* 연간 합계 보기 시 월별 요약 테이블 */}
            {isAnnualView && !loading && (
                <div className="bg-gray-900 border border-gray-700 rounded-xl overflow-hidden shadow-lg">
                    <div className="px-4 py-3 bg-gray-800/80 border-b border-gray-700 flex items-center justify-between">
                        <span className="text-sm font-bold text-white">{year}년 월별 회계 요약</span>
                        <span className="text-xs text-gray-400">월 행을 클릭하면 해당 월 입력 화면으로 이동합니다</span>
                    </div>
                    <div className="overflow-x-auto">
                        <table className="w-full text-xs text-left">
                            <thead className="bg-gray-800/50 text-gray-400 border-b border-gray-700">
                                <tr>
                                    <th className="px-4 py-2.5">월</th>
                                    <th className="px-4 py-2.5 text-right">매출(A)</th>
                                    <th className="px-4 py-2.5 text-right">매입(B)</th>
                                    <th className="px-4 py-2.5 text-right">손익(A-B)</th>
                                    <th className="px-4 py-2.5 text-right">원가율</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-800 text-gray-200">
                                {monthlyOverview.map(m => (
                                    <tr
                                        key={m.month}
                                        onClick={() => handleSwitchMonth(m.month)}
                                        className="hover:bg-gray-800/50 cursor-pointer transition-colors"
                                    >
                                        <td className="px-4 py-2 font-semibold text-blue-300">{m.month}월</td>
                                        <td className="px-4 py-2 text-right font-mono text-amber-300">{fmtNum(m.sales)}</td>
                                        <td className="px-4 py-2 text-right font-mono">{fmtNum(m.purchase)}</td>
                                        <td className={`px-4 py-2 text-right font-mono font-bold ${m.profit < 0 ? 'text-red-400' : 'text-emerald-400'}`}>
                                            {fmtSigned(m.profit)}
                                        </td>
                                        <td className="px-4 py-2 text-right font-mono text-gray-400">{fmtRate(m.purchase, m.sales)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}
        </div>
    );
};

export default AccountingDataTab;
