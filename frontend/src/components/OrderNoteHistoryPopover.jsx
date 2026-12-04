import React, { useState, useEffect } from 'react';
import { Popover, Box, Typography, Divider, Button, Chip } from '@mui/material';
import { History as HistoryIcon } from '@mui/icons-material';

/**
 * 동일 품목·동일 공정 기존 발주 비고 이력을 조회하여 선택/추가 기입하는 공통 Popover
 */
const OrderNoteHistoryPopover = ({
    anchorEl,
    onClose,
    loading = false,
    notes = [],
    targetProcess = '',
    hasExistingText = false,
    onSelectNote,
}) => {
    const [showAllProc, setShowAllProc] = useState(false);

    useEffect(() => {
        if (!anchorEl) return;
        const hasSame = notes.some((n) => n.is_same_process);
        setShowAllProc(targetProcess ? !hasSame : true);
    }, [anchorEl, notes, targetProcess]);

    const hasOtherProc = notes.some((n) => !n.is_same_process);
    const visibleNotes = showAllProc ? notes : notes.filter((n) => n.is_same_process);

    return (
        <Popover
            open={Boolean(anchorEl)}
            anchorEl={anchorEl}
            onClose={onClose}
            anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
            transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        >
            <Box sx={{ p: 2, width: 420, maxWidth: '92vw', maxHeight: 440, display: 'flex', flexDirection: 'column' }}>
                <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap' }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
                        <HistoryIcon fontSize="small" color="primary" />
                        <Typography variant="subtitle2" sx={{ fontWeight: 'bold' }}>
                            기존 비고 이력
                        </Typography>
                        {targetProcess && (
                            <Chip
                                label={`공정: ${targetProcess}`}
                                size="small"
                                color="primary"
                                variant="outlined"
                                sx={{ height: 20, fontSize: '0.7rem', fontWeight: 'bold' }}
                            />
                        )}
                    </Box>
                    {targetProcess && hasOtherProc && (
                        <Button
                            size="small"
                            onClick={() => setShowAllProc((prev) => !prev)}
                            sx={{ fontSize: '0.7rem', minWidth: 'auto', px: 1, py: 0.25 }}
                        >
                            {showAllProc ? '동일공정만' : `전체공정 (${notes.length})`}
                        </Button>
                    )}
                </Box>

                <Divider sx={{ my: 1 }} />

                <Box sx={{ overflowY: 'auto', flex: 1, pr: 0.5 }}>
                    {loading ? (
                        <Typography variant="body2" sx={{ p: 2, textAlign: 'center', color: 'text.secondary' }}>
                            비고 이력 불러오는 중...
                        </Typography>
                    ) : visibleNotes.length === 0 ? (
                        <Typography variant="body2" sx={{ p: 2, textAlign: 'center', color: 'text.secondary' }}>
                            {notes.length > 0
                                ? '동일 공정의 기존 비고가 없습니다. 상단 [전체공정]을 눌러 확인해 보세요.'
                                : '동일 품목의 기존 비고 이력이 없습니다.'}
                        </Typography>
                    ) : (
                        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                            {visibleNotes.map((h, i) => (
                                <Box
                                    key={i}
                                    onClick={() => {
                                        onSelectNote(h.note, 'replace');
                                        onClose();
                                    }}
                                    sx={{
                                        p: 1.25,
                                        borderRadius: 1.5,
                                        border: '1px solid',
                                        borderColor: h.is_same_process ? '#e0e7ff' : '#e5e7eb',
                                        bgcolor: h.is_same_process ? '#f8faff' : '#fafafa',
                                        cursor: 'pointer',
                                        transition: 'background-color 0.15s',
                                        '&:hover': { bgcolor: '#eff6ff', borderColor: '#93c5fd' },
                                    }}
                                >
                                    <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 1, mb: 0.5 }}>
                                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flexWrap: 'wrap' }}>
                                            <Chip
                                                label={h.source || '발주비고'}
                                                size="small"
                                                sx={{
                                                    height: 18,
                                                    fontSize: '0.65rem',
                                                    fontWeight: 'bold',
                                                    bgcolor: h.source === '표준공정 비고' ? '#fef3c7' : '#e0e7ff',
                                                    color: h.source === '표준공정 비고' ? '#92400e' : '#1e40af',
                                                }}
                                            />
                                            {h.process_name && (
                                                <Chip
                                                    label={h.process_name}
                                                    size="small"
                                                    sx={{ height: 18, fontSize: '0.65rem', bgcolor: '#ecfdf5', color: '#065f46' }}
                                                />
                                            )}
                                            <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.7rem' }}>
                                                {h.order_date} · {h.partner_name}
                                            </Typography>
                                        </Box>
                                        <Box sx={{ display: 'flex', gap: 0.5, shrink: 0 }}>
                                            {hasExistingText && (
                                                <Button
                                                    size="small"
                                                    variant="outlined"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        onSelectNote(h.note, 'append');
                                                        onClose();
                                                    }}
                                                    sx={{ minWidth: 'auto', px: 0.8, py: 0.1, fontSize: '0.68rem', lineHeight: 1.4 }}
                                                >
                                                    +추가
                                                </Button>
                                            )}
                                            <Button
                                                size="small"
                                                variant="contained"
                                                disableElevation
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    onSelectNote(h.note, 'replace');
                                                    onClose();
                                                }}
                                                sx={{ minWidth: 'auto', px: 0.9, py: 0.1, fontSize: '0.68rem', lineHeight: 1.4 }}
                                            >
                                                선택
                                            </Button>
                                        </Box>
                                    </Box>
                                    <Typography
                                        variant="body2"
                                        sx={{
                                            fontWeight: 500,
                                            fontSize: '0.82rem',
                                            whiteSpace: 'pre-wrap',
                                            wordBreak: 'break-word',
                                            color: '#111827',
                                        }}
                                    >
                                        {h.note}
                                    </Typography>
                                    {(h.product_name || h.order_no) && (
                                        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.4, fontSize: '0.68rem' }}>
                                            {h.product_name}{h.product_name && h.order_no ? ' · ' : ''}{h.order_no}
                                        </Typography>
                                    )}
                                </Box>
                            ))}
                        </Box>
                    )}
                </Box>
            </Box>
        </Popover>
    );
};

export default OrderNoteHistoryPopover;
