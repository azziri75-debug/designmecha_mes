import React, { useEffect, useState, useCallback, useMemo } from 'react';
import api from '../lib/api';
import { Save, RotateCcw, Calendar, Calculator, CheckCircle2, Layers, Columns3, FileSpreadsheet } from 'lucide-react';
import * as XLSX from 'xlsx';
import { applyNumberFormatToSheet } from '../lib/excelUtils';

const sanitizeSheetName = (rawName, usedNames) => {
    const cleaned = String(rawName || 'Sheet').replace(/[\\/?*[\]:]/g, '_').trim() || 'Sheet';
    let base = cleaned.slice(0, 31);
    let candidate = base;
    let counter = 2;
    while (usedNames.has(candidate)) {
        const suffix = `_${counter}`;
        candidate = `${base.slice(0, 31 - suffix.length)}${suffix}`;
        counter += 1;
    }
    usedNames.add(candidate);
    return candidate;
};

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

const MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);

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

const createEmptyValues = (fields = EXPENSE_FIELDS_FALLBACK) => {
    const obj = { sales_amount: 0 };
    fields.forEach(f => { obj[f.key] = 0; });
    return obj;
};

const MoneyInputCell = ({ value, onChange, highlight = false, compact = false }) => {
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
            className={`w-full text-right font-mono rounded border transition-colors outline-none
                ${compact ? 'px-1.5 py-1 text-xs' : 'px-2 py-1.5 text-sm'}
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
    const [viewMode, setViewMode] = useState('division'); // 'division' (1~12월 전체 입력) | 'month' (월별 사업부 비교)
    const [selectedDivisionKey, setSelectedDivisionKey] = useState(''); // division key | 'ALL'
    const [selectedMonth, setSelectedMonth] = useState(now.getMonth() + 1); // 1..12 | 'ALL'

    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [dirty, setDirty] = useState(false);

    const [divisions, setDivisions] = useState([]);
    const [expenseFields, setExpenseFields] = useState(EXPENSE_FIELDS_FALLBACK);
    const [enteredMonths, setEnteredMonths] = useState([]);
    const [availableYears, setAvailableYears] = useState([now.getFullYear()]);
    const [yearRecords, setYearRecords] = useState([]);

    // 2D store: recordMatrix[divKey][month] = { sales_amount, salary, ... }
    const [recordMatrix, setRecordMatrix] = useState({});

    const buildMatrixFromRecords = useCallback((divs, fields, recs) => {
        const matrix = {};
        divs.forEach(d => {
            matrix[d.key] = {};
            MONTHS.forEach(m => {
                matrix[d.key][m] = createEmptyValues(fields);
            });
        });
        recs.forEach(r => {
            const m = Number(r.month);
            if (!matrix[r.division_key]) {
                matrix[r.division_key] = {};
                MONTHS.forEach(mm => { matrix[r.division_key][mm] = createEmptyValues(fields); });
            }
            if (m >= 1 && m <= 12) {
                const entry = createEmptyValues(fields);
                entry.sales_amount = Number(r.sales_amount || 0);
                fields.forEach(f => { entry[f.key] = Number(r[f.key] || 0); });
                matrix[r.division_key][m] = entry;
            }
        });
        return matrix;
    }, []);

    const applyPayload = useCallback((payload) => {
        const divs = payload.divisions || [];
        const fields = payload.expense_fields?.length ? payload.expense_fields : EXPENSE_FIELDS_FALLBACK;
        const recs = payload.records || [];

        setDivisions(divs);
        setExpenseFields(fields);
        setEnteredMonths(payload.entered_months || []);
        if (payload.available_years?.length) setAvailableYears(payload.available_years);
        setYearRecords(recs);
        setRecordMatrix(buildMatrixFromRecords(divs, fields, recs));
        setSelectedDivisionKey(prev => {
            if (prev === 'ALL') return 'ALL';
            if (prev && divs.some(d => d.key === prev)) return prev;
            return divs[0]?.key || '';
        });
        setDirty(false);
    }, [buildMatrixFromRecords]);

    const loadAccountingYear = useCallback(async (yr) => {
        setLoading(true);
        try {
            const res = await api.get('/basics/accounting-records', { params: { year: yr } });
            applyPayload(res.data || {});
        } catch (err) {
            console.error('Failed to fetch accounting records:', err);
        } finally {
            setLoading(false);
        }
    }, [applyPayload]);

    useEffect(() => {
        loadAccountingYear(year);
    }, [year, loadAccountingYear]);

    const handleCellChange = (divKey, monthNum, fieldKey, numericValue) => {
        setRecordMatrix(prev => ({
            ...prev,
            [divKey]: {
                ...(prev[divKey] || {}),
                [monthNum]: {
                    ...(prev[divKey]?.[monthNum] || createEmptyValues(expenseFields)),
                    [fieldKey]: numericValue,
                },
            },
        }));
        setDirty(true);
    };

    const confirmDiscardIfDirty = () => {
        if (!dirty) return true;
        return window.confirm('저장하지 않은 수정 내역이 있습니다. 이동하면 변경 내용이 사라집니다. 계속하시겠습니까?');
    };

    const handleSwitchYear = (newYear) => {
        if (newYear === year) return;
        if (!confirmDiscardIfDirty()) return;
        setYear(newYear);
    };

    const handleSwitchViewMode = (nextMode) => {
        if (nextMode === viewMode) return;
        if (!confirmDiscardIfDirty()) return;
        setViewMode(nextMode);
    };

    const handleSwitchDivision = (divKey) => {
        if (divKey === selectedDivisionKey) return;
        if (!confirmDiscardIfDirty()) return;
        setSelectedDivisionKey(divKey);
    };

    const handleSwitchMonth = (nextMonth) => {
        if (nextMonth === selectedMonth) return;
        if (!confirmDiscardIfDirty()) return;
        setSelectedMonth(nextMonth);
    };

    // Save handlers
    const handleSaveDivisionYear = async () => {
        const div = divisions.find(d => d.key === selectedDivisionKey);
        if (!div) return;
        setSaving(true);
        try {
            const monthsPayload = MONTHS.map(m => {
                const cell = recordMatrix[div.key]?.[m] || createEmptyValues(expenseFields);
                return {
                    month: m,
                    sales_amount: Number(cell.sales_amount || 0),
                    ...Object.fromEntries(expenseFields.map(f => [f.key, Number(cell[f.key] || 0)])),
                };
            });
            const res = await api.put('/basics/accounting-records/by-division', {
                year,
                division_key: div.key,
                major_group_id: div.major_group_id ?? null,
                division_name: div.name,
                months: monthsPayload,
            });
            applyPayload(res.data || {});
            alert(`${year}년 [${div.name}] 전체 월 회계자료가 저장되었습니다.`);
        } catch (err) {
            console.error(err);
            alert('저장 실패: ' + (err.response?.data?.detail || err.message));
        } finally {
            setSaving(false);
        }
    };

    const handleResetDivisionYear = async () => {
        const div = divisions.find(d => d.key === selectedDivisionKey);
        if (!div) return;
        if (!window.confirm(`${year}년 [${div.name}] 1~12월 회계자료를 모두 초기화(삭제)하시겠습니까?`)) return;
        setSaving(true);
        try {
            await api.delete('/basics/accounting-records/by-division', { params: { year, division_key: div.key } });
            await loadAccountingYear(year);
            alert('초기화되었습니다.');
        } catch (err) {
            alert('삭제 실패: ' + (err.response?.data?.detail || err.message));
        } finally {
            setSaving(false);
        }
    };

    const handleSaveMonth = async () => {
        if (selectedMonth === 'ALL') return;
        setSaving(true);
        try {
            const rows = divisions.map(d => {
                const cell = recordMatrix[d.key]?.[selectedMonth] || createEmptyValues(expenseFields);
                return {
                    division_key: d.key,
                    major_group_id: d.major_group_id ?? null,
                    division_name: d.name,
                    sales_amount: Number(cell.sales_amount || 0),
                    ...Object.fromEntries(expenseFields.map(f => [f.key, Number(cell[f.key] || 0)])),
                };
            });
            await api.put('/basics/accounting-records', {
                year,
                month: selectedMonth,
                rows,
            });
            await loadAccountingYear(year);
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
            await loadAccountingYear(year);
            alert('초기화되었습니다.');
        } catch (err) {
            alert('삭제 실패: ' + (err.response?.data?.detail || err.message));
        } finally {
            setSaving(false);
        }
    };

    // Divisions that have entered data in this year
    const enteredDivisionsSet = useMemo(() => {
        const s = new Set();
        yearRecords.forEach(r => s.add(r.division_key));
        return s;
    }, [yearRecords]);

    // ── Computation for Division 12-Month Mode ─────────────────────────────
    const divisionYearData = useMemo(() => {
        const isAllDivs = selectedDivisionKey === 'ALL';
        const byMonth = {};
        MONTHS.forEach(m => {
            const vals = createEmptyValues(expenseFields);
            const targetDivs = isAllDivs ? divisions : divisions.filter(d => d.key === selectedDivisionKey);
            targetDivs.forEach(d => {
                const c = recordMatrix[d.key]?.[m];
                if (!c) return;
                vals.sales_amount += Number(c.sales_amount || 0);
                expenseFields.forEach(f => { vals[f.key] += Number(c[f.key] || 0); });
            });
            const pur = expenseFields.reduce((acc, f) => acc + vals[f.key], 0);
            byMonth[m] = { ...vals, purchase_total: pur, profit: vals.sales_amount - pur };
        });

        const annual = createEmptyValues(expenseFields);
        let annualPur = 0;
        MONTHS.forEach(m => {
            annual.sales_amount += byMonth[m].sales_amount;
            expenseFields.forEach(f => { annual[f.key] += byMonth[m][f.key]; });
            annualPur += byMonth[m].purchase_total;
        });

        return {
            isAllDivs,
            byMonth,
            annual: { ...annual, purchase_total: annualPur, profit: annual.sales_amount - annualPur },
        };
    }, [selectedDivisionKey, divisions, expenseFields, recordMatrix]);

    // ── Computation for Month Cross-Division Mode ──────────────────────────
    const monthViewData = useMemo(() => {
        const isAnnual = selectedMonth === 'ALL';
        const byDiv = {};
        divisions.forEach(d => {
            const vals = createEmptyValues(expenseFields);
            const monthsToSum = isAnnual ? MONTHS : [selectedMonth];
            monthsToSum.forEach(m => {
                const c = recordMatrix[d.key]?.[m];
                if (!c) return;
                vals.sales_amount += Number(c.sales_amount || 0);
                expenseFields.forEach(f => { vals[f.key] += Number(c[f.key] || 0); });
            });
            const pur = expenseFields.reduce((acc, f) => acc + vals[f.key], 0);
            byDiv[d.key] = { ...vals, purchase_total: pur, profit: vals.sales_amount - pur };
        });

        let totalSales = 0;
        let totalPurchase = 0;
        const rowTotals = {};
        expenseFields.forEach(f => { rowTotals[f.key] = 0; });

        divisions.forEach(d => {
            totalSales += byDiv[d.key].sales_amount;
            totalPurchase += byDiv[d.key].purchase_total;
            expenseFields.forEach(f => { rowTotals[f.key] += byDiv[d.key][f.key]; });
        });

        const monthlyOverview = MONTHS.map(m => {
            let s = 0;
            let p = 0;
            divisions.forEach(d => {
                const c = recordMatrix[d.key]?.[m];
                if (!c) return;
                s += Number(c.sales_amount || 0);
                p += expenseFields.reduce((acc, f) => acc + Number(c[f.key] || 0), 0);
            });
            return { month: m, sales: s, purchase: p, profit: s - p };
        });

        return {
            isAnnual,
            byDiv,
            totalSales,
            totalPurchase,
            totalProfit: totalSales - totalPurchase,
            rowTotals,
            monthlyOverview,
        };
    }, [selectedMonth, divisions, expenseFields, recordMatrix]);

    const activeDivision = divisions.find(d => d.key === selectedDivisionKey);

    const handleExportExcel = () => {
        if (!divisions.length) {
            alert('출력할 회계자료가 없습니다.');
            return;
        }
        const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const wb = XLSX.utils.book_new();
        const usedSheetNames = new Set();

        const buildCrossDivisionAoa = (title, monthList) => {
            const byDiv = {};
            divisions.forEach(d => {
                const vals = createEmptyValues(expenseFields);
                monthList.forEach(m => {
                    const c = recordMatrix[d.key]?.[m];
                    if (!c) return;
                    vals.sales_amount += Number(c.sales_amount || 0);
                    expenseFields.forEach(f => { vals[f.key] += Number(c[f.key] || 0); });
                });
                const pur = expenseFields.reduce((acc, f) => acc + vals[f.key], 0);
                byDiv[d.key] = { ...vals, purchase_total: pur, profit: vals.sales_amount - pur };
            });

            let totalSales = 0;
            let totalPurchase = 0;
            divisions.forEach(d => {
                totalSales += byDiv[d.key].sales_amount;
                totalPurchase += byDiv[d.key].purchase_total;
            });
            const totalProfit = totalSales - totalPurchase;

            const header = ['구분', '항목', ...divisions.map(d => d.name), '합계', '원가율'];
            const salesRow = ['매출(A)', '', ...divisions.map(d => Math.round(byDiv[d.key].sales_amount)), Math.round(totalSales), ''];
            const expenseRows = expenseFields.map((f, idx) => {
                const rowSum = divisions.reduce((s, d) => s + byDiv[d.key][f.key], 0);
                return [
                    idx === 0 ? '매입(B)' : '',
                    f.label,
                    ...divisions.map(d => Math.round(byDiv[d.key][f.key])),
                    Math.round(rowSum),
                    fmtRate(rowSum, totalSales),
                ];
            });
            const purchaseRow = ['매입(B)', '계', ...divisions.map(d => Math.round(byDiv[d.key].purchase_total)), Math.round(totalPurchase), fmtRate(totalPurchase, totalSales)];
            const profitRow = ['손익(A-B)', '', ...divisions.map(d => Math.round(byDiv[d.key].profit)), Math.round(totalProfit), fmtRate(totalProfit, totalSales)];

            const ws = XLSX.utils.aoa_to_sheet([[title], [], header, salesRow, ...expenseRows, purchaseRow, profitRow]);
            const numCols = [...divisions.map((_, i) => i + 2), divisions.length + 2];
            applyNumberFormatToSheet(ws, { colIndices: numCols, startRow: 3 });
            ws['!cols'] = [{ wch: 12 }, { wch: 16 }, ...divisions.map(() => ({ wch: 16 })), { wch: 16 }, { wch: 10 }];
            return ws;
        };

        const buildDivisionMonthlyAoa = (title, targetDivs) => {
            const byMonth = {};
            MONTHS.forEach(m => {
                const vals = createEmptyValues(expenseFields);
                targetDivs.forEach(d => {
                    const c = recordMatrix[d.key]?.[m];
                    if (!c) return;
                    vals.sales_amount += Number(c.sales_amount || 0);
                    expenseFields.forEach(f => { vals[f.key] += Number(c[f.key] || 0); });
                });
                const pur = expenseFields.reduce((acc, f) => acc + vals[f.key], 0);
                byMonth[m] = { ...vals, purchase_total: pur, profit: vals.sales_amount - pur };
            });

            const annualSales = MONTHS.reduce((s, m) => s + byMonth[m].sales_amount, 0);
            const annualPur = MONTHS.reduce((s, m) => s + byMonth[m].purchase_total, 0);
            const annualProfit = annualSales - annualPur;

            const header = ['구분', '항목', ...MONTHS.map(m => `${m}월`), '연간합계', '원가율'];
            const salesRow = ['매출(A)', '', ...MONTHS.map(m => Math.round(byMonth[m].sales_amount)), Math.round(annualSales), ''];
            const expenseRows = expenseFields.map((f, idx) => {
                const rowSum = MONTHS.reduce((s, m) => s + byMonth[m][f.key], 0);
                return [
                    idx === 0 ? '매입(B)' : '',
                    f.label,
                    ...MONTHS.map(m => Math.round(byMonth[m][f.key])),
                    Math.round(rowSum),
                    fmtRate(rowSum, annualSales),
                ];
            });
            const purchaseRow = ['매입(B)', '계', ...MONTHS.map(m => Math.round(byMonth[m].purchase_total)), Math.round(annualPur), fmtRate(annualPur, annualSales)];
            const profitRow = ['손익(A-B)', '', ...MONTHS.map(m => Math.round(byMonth[m].profit)), Math.round(annualProfit), fmtRate(annualProfit, annualSales)];

            const ws = XLSX.utils.aoa_to_sheet([[title], [], header, salesRow, ...expenseRows, purchaseRow, profitRow]);
            const monthNumCols = Array.from({ length: 13 }, (_, i) => i + 2);
            applyNumberFormatToSheet(ws, { colIndices: monthNumCols, startRow: 3 });
            ws['!cols'] = [{ wch: 12 }, { wch: 16 }, ...MONTHS.map(() => ({ wch: 14 })), { wch: 16 }, { wch: 10 }];
            return ws;
        };

        if (viewMode === 'month' && selectedMonth !== 'ALL') {
            XLSX.utils.book_append_sheet(
                wb,
                buildCrossDivisionAoa(`${year}년 ${selectedMonth}월 사업부별 회계자료`, [selectedMonth]),
                sanitizeSheetName(`${year}년_${selectedMonth}월`, usedSheetNames)
            );
        }

        XLSX.utils.book_append_sheet(
            wb,
            buildCrossDivisionAoa(`${year}년 연간 사업부별 회계자료 요약`, MONTHS),
            sanitizeSheetName('연간_사업부별_요약', usedSheetNames)
        );
        XLSX.utils.book_append_sheet(
            wb,
            buildDivisionMonthlyAoa(`${year}년 전체 합계 월별 회계자료`, divisions),
            sanitizeSheetName('전체합계_월별', usedSheetNames)
        );
        divisions.forEach(div => {
            XLSX.utils.book_append_sheet(
                wb,
                buildDivisionMonthlyAoa(`${year}년 [${div.name}] 월별 회계자료`, [div]),
                sanitizeSheetName(`${div.name}_월별`, usedSheetNames)
            );
        });

        XLSX.writeFile(wb, `회계자료_${year}년_${dateStr}.xlsx`);
    };

    return (
        <div className="space-y-4" data-no-auto-fit="true">
            {/* 상단 컨트롤 바 */}
            <div className="bg-gray-800/70 border border-gray-700 rounded-xl p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-3">
                        {/* 연도 선택 */}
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

                        {/* 입력 방식 전환 */}
                        <div className="flex items-center gap-1 bg-gray-900/90 p-1 rounded-lg border border-gray-700">
                            <button
                                type="button"
                                onClick={() => handleSwitchViewMode('division')}
                                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${
                                    viewMode === 'division'
                                        ? 'bg-blue-600 text-white shadow'
                                        : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800'
                                }`}
                            >
                                <Layers className="w-3.5 h-3.5" />
                                사업부별 연간 입력 (1~12월)
                            </button>
                            <button
                                type="button"
                                onClick={() => handleSwitchViewMode('month')}
                                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${
                                    viewMode === 'month'
                                        ? 'bg-cyan-600 text-white shadow'
                                        : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800'
                                }`}
                            >
                                <Columns3 className="w-3.5 h-3.5" />
                                월별 사업부 비교
                            </button>
                        </div>
                    </div>

                    {/* 저장 / 초기화 / 엑셀 버튼 */}
                    <div className="flex items-center gap-2">
                        {dirty && (
                            <span className="text-xs text-amber-400 font-medium">미저장 변경사항 있음</span>
                        )}
                        <button
                            type="button"
                            onClick={handleExportExcel}
                            disabled={loading}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold rounded-lg shadow-lg shadow-emerald-900/20 transition-colors"
                        >
                            <FileSpreadsheet className="w-3.5 h-3.5" />
                            엑셀 다운로드
                        </button>
                        {viewMode === 'division' && selectedDivisionKey !== 'ALL' && activeDivision && (
                            <>
                                <button
                                    type="button"
                                    onClick={handleResetDivisionYear}
                                    disabled={saving || loading}
                                    className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-700 hover:bg-gray-600 disabled:opacity-50 text-gray-200 text-xs font-semibold rounded-lg border border-gray-600 transition-colors"
                                >
                                    <RotateCcw className="w-3.5 h-3.5" />
                                    {activeDivision.name} 초기화
                                </button>
                                <button
                                    type="button"
                                    onClick={handleSaveDivisionYear}
                                    disabled={saving || loading}
                                    className="flex items-center gap-1.5 px-4 py-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-bold rounded-lg shadow-lg shadow-blue-900/30 transition-colors"
                                >
                                    <Save className="w-3.5 h-3.5" />
                                    {saving ? '저장 중...' : `${year}년 ${activeDivision.name} 저장`}
                                </button>
                            </>
                        )}
                        {viewMode === 'month' && !monthViewData.isAnnual && (
                            <>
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
                                    onClick={handleSaveMonth}
                                    disabled={saving || loading}
                                    className="flex items-center gap-1.5 px-4 py-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-bold rounded-lg shadow-lg shadow-blue-900/30 transition-colors"
                                >
                                    <Save className="w-3.5 h-3.5" />
                                    {saving ? '저장 중...' : `${year}년 ${selectedMonth}월 저장`}
                                </button>
                            </>
                        )}
                    </div>
                </div>

                {/* 2차 선택 바: 사업부 선택 (division 모드) 또는 월 선택 (month 모드) */}
                {viewMode === 'division' ? (
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-gray-700/60">
                        <span className="text-xs font-semibold text-gray-400 mr-1">사업부 선택</span>
                        <div className="flex flex-wrap items-center gap-1.5 bg-gray-900/80 p-1 rounded-lg border border-gray-700">
                            {divisions.map(d => {
                                const active = selectedDivisionKey === d.key;
                                const hasSaved = enteredDivisionsSet.has(d.key);
                                return (
                                    <button
                                        key={d.key}
                                        type="button"
                                        onClick={() => handleSwitchDivision(d.key)}
                                        className={`px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${
                                            active
                                                ? 'bg-blue-600 text-white shadow'
                                                : hasSaved
                                                    ? 'text-emerald-300 hover:bg-gray-800'
                                                    : 'text-gray-400 hover:bg-gray-800 hover:text-gray-200'
                                        }`}
                                    >
                                        {d.name}
                                        {hasSaved && (
                                            <span className={`inline-block w-1.5 h-1.5 rounded-full ml-1.5 align-middle ${active ? 'bg-white' : 'bg-emerald-400'}`} />
                                        )}
                                    </button>
                                );
                            })}
                            <button
                                type="button"
                                onClick={() => handleSwitchDivision('ALL')}
                                className={`px-3 py-1.5 rounded-md text-xs font-bold transition-colors ${
                                    selectedDivisionKey === 'ALL'
                                        ? 'bg-amber-600 text-white shadow'
                                        : 'text-amber-400 hover:bg-gray-800'
                                }`}
                            >
                                전체 사업부 합계 (조회)
                            </button>
                        </div>
                    </div>
                ) : (
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-gray-700/60">
                        <span className="text-xs font-semibold text-gray-400 mr-1">조회 월</span>
                        <div className="flex flex-wrap items-center gap-1 bg-gray-900/80 p-1 rounded-lg border border-gray-700">
                            {MONTHS.map(m => {
                                const hasData = enteredMonths.includes(m);
                                const active = selectedMonth === m;
                                return (
                                    <button
                                        key={m}
                                        type="button"
                                        onClick={() => handleSwitchMonth(m)}
                                        className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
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
                                    monthViewData.isAnnual
                                        ? 'bg-amber-600 text-white shadow'
                                        : 'text-amber-400 hover:bg-gray-800'
                                }`}
                            >
                                연간 합계
                            </button>
                        </div>
                    </div>
                )}
            </div>

            {/* 안내 배너 */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-blue-950/30 border border-blue-800/40 rounded-lg text-xs text-blue-200">
                <div className="flex items-center gap-2">
                    <Calculator className="w-4 h-4 text-blue-400 shrink-0" />
                    <span>
                        <strong>연구소</strong>는 회계상 베어링에 통합되어 있어 제외하고 입력합니다. 시스템에 연구소 매출이 있는 월은 대시보드·결산에서 <strong>베어링 회계 매출에서 연구소 매출을 자동 차감하여 분리 표시</strong>합니다.
                    </span>
                </div>
                <div className="flex items-center gap-1.5 text-emerald-300">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>입력 완료: {enteredMonths.length}개월 ({enteredMonths.length > 0 ? enteredMonths.map(m => `${m}월`).join(', ') : '없음'})</span>
                </div>
            </div>

            {/* ── VIEW 1: 사업부별 연간 1~12월 테이블 ── */}
            {viewMode === 'division' && (
                <div className="bg-gray-900 border border-gray-700 rounded-xl overflow-hidden shadow-xl">
                    <div className="overflow-x-auto">
                        <table className="w-full text-xs border-collapse">
                            <thead>
                                <tr className="bg-gray-800 text-gray-200 border-b border-gray-600">
                                    <th className="sticky left-0 z-20 bg-gray-800 px-2.5 py-3 text-center border-r border-gray-700 w-[72px] min-w-[72px]">
                                        구분
                                    </th>
                                    <th className="sticky left-[72px] z-20 bg-gray-800 px-2.5 py-3 text-center border-r border-gray-600 w-[108px] min-w-[108px]">
                                        항목
                                    </th>
                                    {MONTHS.map(m => (
                                        <th key={m} className="px-2 py-3 text-center border-r border-gray-700 min-w-[116px]">
                                            {m}월
                                        </th>
                                    ))}
                                    <th className="px-3 py-3 text-center border-r border-gray-700 min-w-[130px] bg-gray-800/95 text-white">
                                        연간 합계
                                    </th>
                                    <th className="px-2.5 py-3 text-center min-w-[70px] bg-gray-800/95 text-gray-300">
                                        원가율
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                {loading ? (
                                    <tr>
                                        <td colSpan={16} className="py-16 text-center text-gray-400 text-sm animate-pulse">
                                            회계자료를 불러오는 중...
                                        </td>
                                    </tr>
                                ) : (
                                    <>
                                        {/* 매출(A) */}
                                        <tr className="bg-gray-800/40 border-b-2 border-gray-600">
                                            <td className="sticky left-0 z-10 bg-gray-800 px-2.5 py-2.5 text-center font-bold text-amber-300 border-r border-gray-700">
                                                매출(A)
                                            </td>
                                            <td className="sticky left-[72px] z-10 bg-gray-800 px-2.5 py-2.5 text-center text-gray-500 border-r border-gray-600">
                                                -
                                            </td>
                                            {MONTHS.map(m => (
                                                <td key={m} className="px-1.5 py-1.5 border-r border-gray-700 text-right">
                                                    {divisionYearData.isAllDivs ? (
                                                        <span className="font-mono font-bold text-amber-300 px-1.5">
                                                            {fmtNum(divisionYearData.byMonth[m].sales_amount)}
                                                        </span>
                                                    ) : (
                                                        <MoneyInputCell
                                                            value={recordMatrix[selectedDivisionKey]?.[m]?.sales_amount || 0}
                                                            onChange={(val) => handleCellChange(selectedDivisionKey, m, 'sales_amount', val)}
                                                            highlight={true}
                                                            compact={true}
                                                        />
                                                    )}
                                                </td>
                                            ))}
                                            <td className="px-3 py-2.5 text-right font-mono font-extrabold text-amber-300 border-r border-gray-700 bg-gray-800/30">
                                                {fmtNum(divisionYearData.annual.sales_amount)}
                                            </td>
                                            <td className="px-2.5 py-2.5 text-center text-gray-500 bg-gray-800/30">-</td>
                                        </tr>

                                        {/* 매입(B) 10개 항목 */}
                                        {expenseFields.map((field, fIdx) => {
                                            const rowTotal = divisionYearData.annual[field.key] || 0;
                                            return (
                                                <tr key={field.key} className="border-b border-gray-800 hover:bg-gray-800/20">
                                                    {fIdx === 0 && (
                                                        <td
                                                            rowSpan={expenseFields.length + 1}
                                                            className="sticky left-0 z-10 bg-gray-900 px-2.5 py-3 text-center font-bold text-gray-200 border-r border-gray-700 align-middle"
                                                        >
                                                            매입(B)
                                                        </td>
                                                    )}
                                                    <td className="sticky left-[72px] z-10 bg-gray-900 px-2.5 py-2 text-center text-gray-300 font-medium border-r border-gray-600">
                                                        {field.label}
                                                    </td>
                                                    {MONTHS.map(m => (
                                                        <td key={m} className="px-1.5 py-1 border-r border-gray-800 text-right">
                                                            {divisionYearData.isAllDivs ? (
                                                                <span className="font-mono text-gray-200 px-1.5">
                                                                    {fmtNum(divisionYearData.byMonth[m][field.key])}
                                                                </span>
                                                            ) : (
                                                                <MoneyInputCell
                                                                    value={recordMatrix[selectedDivisionKey]?.[m]?.[field.key] || 0}
                                                                    onChange={(val) => handleCellChange(selectedDivisionKey, m, field.key, val)}
                                                                    compact={true}
                                                                />
                                                            )}
                                                        </td>
                                                    ))}
                                                    <td className="px-3 py-2 text-right font-mono text-gray-200 border-r border-gray-700 bg-gray-800/20">
                                                        {fmtNum(rowTotal)}
                                                    </td>
                                                    <td className="px-2.5 py-2 text-right font-mono text-gray-400 bg-gray-800/20">
                                                        {fmtRate(rowTotal, divisionYearData.annual.sales_amount)}
                                                    </td>
                                                </tr>
                                            );
                                        })}

                                        {/* 계 (월별 매입 합계) */}
                                        <tr className="bg-gray-800/60 border-b-2 border-gray-600 font-bold">
                                            <td className="sticky left-[72px] z-10 bg-gray-800 px-2.5 py-2.5 text-center text-white border-r border-gray-600">
                                                계
                                            </td>
                                            {MONTHS.map(m => (
                                                <td key={m} className="px-2 py-2.5 text-right font-mono text-white border-r border-gray-700">
                                                    {fmtNum(divisionYearData.byMonth[m].purchase_total)}
                                                </td>
                                            ))}
                                            <td className="px-3 py-2.5 text-right font-mono text-white border-r border-gray-700">
                                                {fmtNum(divisionYearData.annual.purchase_total)}
                                            </td>
                                            <td className="px-2.5 py-2.5 text-right font-mono text-amber-300">
                                                {fmtRate(divisionYearData.annual.purchase_total, divisionYearData.annual.sales_amount)}
                                            </td>
                                        </tr>

                                        {/* 월별 원가율 요약 */}
                                        <tr className="bg-gray-900/80 border-b border-gray-700 text-[11px] text-gray-400">
                                            <td colSpan={2} className="sticky left-0 z-10 bg-gray-900 px-2.5 py-2 text-center border-r border-gray-600">
                                                월 원가율 (B/A)
                                            </td>
                                            {MONTHS.map(m => (
                                                <td key={m} className="px-2 py-2 text-right font-mono border-r border-gray-800">
                                                    {fmtRate(divisionYearData.byMonth[m].purchase_total, divisionYearData.byMonth[m].sales_amount)}
                                                </td>
                                            ))}
                                            <td className="px-3 py-2 text-right font-mono border-r border-gray-700">-</td>
                                            <td className="px-2.5 py-2 text-right font-mono text-amber-300">
                                                {fmtRate(divisionYearData.annual.purchase_total, divisionYearData.annual.sales_amount)}
                                            </td>
                                        </tr>

                                        {/* 손 익(A-B) */}
                                        <tr className="bg-amber-400/95 text-gray-950 font-extrabold border-t-2 border-amber-500">
                                            <td colSpan={2} className="sticky left-0 z-10 bg-amber-400 px-2.5 py-3 text-center border-r border-amber-600/40 tracking-wide">
                                                손 익(A-B)
                                            </td>
                                            {MONTHS.map(m => {
                                                const p = divisionYearData.byMonth[m].profit;
                                                return (
                                                    <td key={m} className={`px-2 py-3 text-right font-mono border-r border-amber-600/40 ${p < 0 ? 'text-red-800' : 'text-gray-950'}`}>
                                                        {fmtSigned(p)}
                                                    </td>
                                                );
                                            })}
                                            <td className={`px-3 py-3 text-right font-mono border-r border-amber-600/40 ${divisionYearData.annual.profit < 0 ? 'text-red-800' : 'text-gray-950'}`}>
                                                {fmtSigned(divisionYearData.annual.profit)}
                                            </td>
                                            <td className={`px-2.5 py-3 text-right font-mono ${divisionYearData.annual.profit < 0 ? 'text-red-800' : 'text-gray-950'}`}>
                                                {fmtRate(divisionYearData.annual.profit, divisionYearData.annual.sales_amount)}
                                            </td>
                                        </tr>
                                    </>
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {/* ── VIEW 2: 월별 사업부 비교 테이블 ── */}
            {viewMode === 'month' && (
                <>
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
                                                        {monthViewData.isAnnual ? (
                                                            <span className="font-mono font-bold text-amber-300 px-2">
                                                                {fmtNum(monthViewData.byDiv[d.key]?.sales_amount)}
                                                            </span>
                                                        ) : (
                                                            <MoneyInputCell
                                                                value={recordMatrix[d.key]?.[selectedMonth]?.sales_amount || 0}
                                                                onChange={(val) => handleCellChange(d.key, selectedMonth, 'sales_amount', val)}
                                                                highlight={true}
                                                            />
                                                        )}
                                                    </td>
                                                ))}
                                                <td className="px-3 py-3 text-right font-mono font-extrabold text-amber-300 border-r border-gray-700 bg-gray-800/30">
                                                    {fmtNum(monthViewData.totalSales)}
                                                </td>
                                                <td className="px-3 py-3 text-center text-gray-500 bg-gray-800/30">-</td>
                                            </tr>

                                            {/* 매입(B) 10개 항목 */}
                                            {expenseFields.map((field, fIdx) => {
                                                const rowTotal = monthViewData.rowTotals[field.key] || 0;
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
                                                                {monthViewData.isAnnual ? (
                                                                    <span className="font-mono text-gray-200 px-2">
                                                                        {fmtNum(monthViewData.byDiv[d.key]?.[field.key] || 0)}
                                                                    </span>
                                                                ) : (
                                                                    <MoneyInputCell
                                                                        value={recordMatrix[d.key]?.[selectedMonth]?.[field.key] || 0}
                                                                        onChange={(val) => handleCellChange(d.key, selectedMonth, field.key, val)}
                                                                    />
                                                                )}
                                                            </td>
                                                        ))}
                                                        <td className="px-3 py-2 text-right font-mono text-gray-200 border-r border-gray-700 bg-gray-800/20">
                                                            {fmtNum(rowTotal)}
                                                        </td>
                                                        <td className="px-3 py-2 text-right font-mono text-gray-400 bg-gray-800/20">
                                                            {fmtRate(rowTotal, monthViewData.totalSales)}
                                                        </td>
                                                    </tr>
                                                );
                                            })}

                                            {/* 계 */}
                                            <tr className="bg-gray-800/60 border-b-2 border-gray-600 font-bold">
                                                <td className="px-3 py-2.5 text-center text-white border-r border-gray-700">계</td>
                                                {divisions.map(d => (
                                                    <td key={d.key} className="px-3 py-2.5 text-right font-mono text-white border-r border-gray-700">
                                                        {fmtNum(monthViewData.byDiv[d.key]?.purchase_total)}
                                                    </td>
                                                ))}
                                                <td className="px-3 py-2.5 text-right font-mono text-white border-r border-gray-700">
                                                    {fmtNum(monthViewData.totalPurchase)}
                                                </td>
                                                <td className="px-3 py-2.5 text-right font-mono text-amber-300">
                                                    {fmtRate(monthViewData.totalPurchase, monthViewData.totalSales)}
                                                </td>
                                            </tr>

                                            {/* 손 익(A-B) */}
                                            <tr className="bg-amber-400/95 text-gray-950 font-extrabold border-t-2 border-amber-500">
                                                <td colSpan={2} className="px-3 py-3 text-center border-r border-amber-600/40 tracking-wide">
                                                    손 익(A-B)
                                                </td>
                                                {divisions.map(d => {
                                                    const p = monthViewData.byDiv[d.key]?.profit || 0;
                                                    return (
                                                        <td key={d.key} className={`px-3 py-3 text-right font-mono border-r border-amber-600/40 ${p < 0 ? 'text-red-800' : 'text-gray-950'}`}>
                                                            {fmtSigned(p)}
                                                        </td>
                                                    );
                                                })}
                                                <td className={`px-3 py-3 text-right font-mono border-r border-amber-600/40 ${monthViewData.totalProfit < 0 ? 'text-red-800' : 'text-gray-950'}`}>
                                                    {fmtSigned(monthViewData.totalProfit)}
                                                </td>
                                                <td className={`px-3 py-3 text-right font-mono ${monthViewData.totalProfit < 0 ? 'text-red-800' : 'text-gray-950'}`}>
                                                    {fmtRate(monthViewData.totalProfit, monthViewData.totalSales)}
                                                </td>
                                            </tr>
                                        </>
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>

                    {monthViewData.isAnnual && !loading && (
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
                                        {monthViewData.monthlyOverview.map(m => (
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
                </>
            )}
        </div>
    );
};

export default AccountingDataTab;
