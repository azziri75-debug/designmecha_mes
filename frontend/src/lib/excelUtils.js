import * as XLSX from 'xlsx';

const QTY_AMOUNT_HEADER_RE = /(수량|금액|단가|비용|합계|누적|총액|재고|잔량|매출|매입|원가|손익|환율|^[0-9]{1,2}월$)/;
const EXCLUDE_HEADER_RE = /(번호|코드|일자|날짜|전화|팩스|연도|주기|비율|원가율|%|^No$|^NO$)/i;

/**
 * Format value as display string for column-width estimation,
 * including thousands-separator commas on numeric values.
 */
export function formatDisplayWidth(val) {
    if (val === null || val === undefined) return '';
    if (typeof val === 'number' && Number.isFinite(val)) {
        return val.toLocaleString('ko-KR');
    }
    return String(val);
}

/**
 * Apply Excel thousands-separator number format (`#,##0` / `#,##0.##`) to numeric cells
 * in quantity/amount columns without converting numbers into strings.
 */
export function applyNumberFormatToSheet(ws, options = {}) {
    if (!ws || !ws['!ref']) return ws;

    const {
        colIndices = null,
        headerRow = 0,
        startRow = 1,
        intFormat = '#,##0',
        decFormat = '#,##0.##',
    } = options;

    const range = XLSX.utils.decode_range(ws['!ref']);
    let targetCols;

    if (Array.isArray(colIndices) && colIndices.length > 0) {
        targetCols = new Set(colIndices);
    } else {
        targetCols = new Set();
        for (let c = range.s.c; c <= range.e.c; c++) {
            const addr = XLSX.utils.encode_cell({ r: headerRow, c });
            const hText = String(ws[addr]?.v ?? '').trim();
            if (!hText) continue;
            if (QTY_AMOUNT_HEADER_RE.test(hText) && !EXCLUDE_HEADER_RE.test(hText)) {
                targetCols.add(c);
            }
        }
    }

    for (let r = Math.max(startRow, range.s.r); r <= range.e.r; r++) {
        for (const c of targetCols) {
            if (c < range.s.c || c > range.e.c) continue;
            const addr = XLSX.utils.encode_cell({ r, c });
            const cell = ws[addr];
            if (!cell || cell.t !== 'n' || !Number.isFinite(cell.v)) continue;
            cell.z = Number.isInteger(cell.v) ? intFormat : decFormat;
        }
    }

    return ws;
}
