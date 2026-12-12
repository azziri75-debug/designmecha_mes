export const normalizeTimeHHMM = (val, fallback = '') => {
    if (!val && val !== 0) return fallback;
    const str = String(val).trim();
    const match = str.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
    if (!match) return fallback;
    const h = Number(match[1]);
    const m = Number(match[2]);
    if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
        return fallback;
    }
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

export const timeToMinutes = (timeStr) => {
    const normalized = normalizeTimeHHMM(timeStr, '');
    if (!normalized) return null;
    const [h, m] = normalized.split(':').map(Number);
    return h * 60 + m;
};

export const minutesToTime = (totalMin) => {
    if (!Number.isFinite(totalMin) || totalMin < 0 || totalMin > 1439) return '';
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

export const isHalfHourStep = (timeStr) => {
    const mins = timeToMinutes(timeStr);
    return mins !== null && mins % 30 === 0;
};

export const generateHalfHourOptions = ({
    startTime = '00:00',
    endTime = '23:30',
    includeStart = true,
    includeEnd = true,
} = {}) => {
    const startMin = timeToMinutes(startTime);
    const endMin = timeToMinutes(endTime);
    if (startMin === null || endMin === null) return [];

    const first = includeStart
        ? Math.ceil(startMin / 30) * 30
        : Math.floor(startMin / 30) * 30 + 30;
    const last = includeEnd
        ? Math.floor(endMin / 30) * 30
        : Math.ceil(endMin / 30) * 30 - 30;

    if (first > last) return [];

    const options = [];
    for (let m = first; m <= last; m += 30) {
        if (m >= 0 && m <= 1439) {
            options.push(minutesToTime(m));
        }
    }
    return options;
};

export const validateEarlyLeaveTimes = ({
    leaveType,
    leaveTime,
    returnTime,
    workStartTime = '08:30',
    workEndTime = '17:30',
} = {}) => {
    const type = (leaveType || '조퇴').includes('외출') ? '외출' : '조퇴';
    const ws = normalizeTimeHHMM(workStartTime, '08:30');
    const we = normalizeTimeHHMM(workEndTime, '17:30');
    const wsMin = timeToMinutes(ws);
    const weMin = timeToMinutes(we);

    const startNormalized = normalizeTimeHHMM(leaveTime, '');
    if (!startNormalized) {
        return {
            valid: false,
            message: type === '외출' ? '외출 시작 시간을 선택해주세요.' : '조퇴 퇴근 시간을 선택해주세요.',
        };
    }

    const startMin = timeToMinutes(startNormalized);
    if (startMin === null || startMin % 30 !== 0) {
        return { valid: false, message: '시간은 30분 단위로만 선택할 수 있습니다.' };
    }

    if (wsMin !== null && weMin !== null && (startMin < wsMin || startMin >= weMin)) {
        return {
            valid: false,
            message: `${type} 시간은 근무시간(${ws}~${we}) 내 30분 단위로 선택해주세요.`,
        };
    }

    if (type === '외출') {
        const endNormalized = normalizeTimeHHMM(returnTime, '');
        if (!endNormalized) {
            return { valid: false, message: '외출 종료(복귀) 시간을 선택해주세요.' };
        }
        const endMin = timeToMinutes(endNormalized);
        if (endMin === null || endMin % 30 !== 0) {
            return { valid: false, message: '시간은 30분 단위로만 선택할 수 있습니다.' };
        }
        if (wsMin !== null && weMin !== null && (endMin <= wsMin || endMin > weMin)) {
            return {
                valid: false,
                message: `외출 종료 시간은 근무시간(${ws}~${we}) 내 30분 단위로 선택해주세요.`,
            };
        }
        if (endMin <= startMin) {
            return { valid: false, message: '외출 종료 시간은 시작 시간보다 이후여야 합니다.' };
        }
    }

    return { valid: true };
};

export const validateOvertimeTimes = ({ startTime, endTime } = {}) => {
    const startNormalized = normalizeTimeHHMM(startTime, '');
    const endNormalized = normalizeTimeHHMM(endTime, '');

    if (!startNormalized) {
        return { valid: false, message: '야근/특근 시작 시간을 선택해주세요.' };
    }
    if (!endNormalized) {
        return { valid: false, message: '야근/특근 종료 시간을 선택해주세요.' };
    }
    if (!isHalfHourStep(startNormalized) || !isHalfHourStep(endNormalized)) {
        return { valid: false, message: '시간은 30분 단위로만 선택할 수 있습니다.' };
    }
    if (startNormalized === endNormalized) {
        return { valid: false, message: '시작 시간과 종료 시간은 같을 수 없습니다.' };
    }

    return { valid: true };
};
