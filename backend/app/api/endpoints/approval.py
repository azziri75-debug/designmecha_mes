from fastapi import APIRouter, Depends, HTTPException, Query, BackgroundTasks
from app.api.utils.email import send_approval_email, send_accounting_completion_email
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload, noload, defer
from sqlalchemy import func, update, delete
from typing import List, Optional
from datetime import datetime, date, timedelta, time

import traceback
import logging

logger = logging.getLogger(__name__)

# SSE 브로드캐스터 임포트 (실시간 업데이트용)
try:
    from app.main import sse_broadcaster
except ImportError:
    sse_broadcaster = None

from app.api import deps
from app.core.timezone import now_kst
from app.models.approval import ApprovalDocument, ApprovalLine, ApprovalStep, ApprovalStatus, ApprovalAttachment
from app.models.basics import Staff, EmployeeTimeRecord, Company, Department
from app.models.purchasing import (
    ConsumablePurchaseWait, PurchaseOrder, PurchaseOrderItem, PurchaseStatus, 
    MaterialRequirement, OutsourcingOrder, OutsourcingStatus
)
from app.models.product import Product
from app.schemas.approval import (
    ApprovalDocumentCreate, ApprovalDocumentResponse,
    ApprovalLineCreate, ApprovalLineResponse,
    ApprovalAction, ApprovalStats,
    ApprovalAttachmentCreate, ApprovalAttachmentBase,
    AdminResetStepsRequest,
)
from app.api.endpoints.hr import get_or_create_annual_leave, _business_days_between, sync_annual_leave_usage, _extract_doc_years

router = APIRouter()

ROLE_RANKING = {
    "연구원": 1,
    "사원": 1,
    "대리": 2,
    "과장": 3,
    "차장": 4,
    "공장장": 5,   # 공장장 기안 시 → 부장 결재 필수
    "부장": 6,     # 부장 기안 시 → 공장장 결재 자동 스킵
    "이사": 7,
    "대표이사": 8,
    "대표": 8
}

def get_staff_rank(role: str) -> int:
    if not role:
        return 0
    return ROLE_RANKING.get(role.strip(), 0)


def _parse_hhmm_to_minutes(time_str: Optional[str]) -> Optional[int]:
    """'HH:MM' 또는 'HH:MM:SS' 문자열을 분(0~1439) 단위로 변환"""
    if time_str is None:
        return None
    s = str(time_str).strip()
    if not s:
        return None
    parts = s.split(":")
    if len(parts) not in (2, 3):
        return None
    try:
        h = int(parts[0])
        m = int(parts[1])
        sec = int(parts[2]) if len(parts) == 3 else 0
    except ValueError:
        return None
    if not (0 <= h <= 23 and 0 <= m <= 59 and 0 <= sec <= 59):
        return None
    return h * 60 + m


def _normalize_company_time(val, default: str) -> str:
    """Company 근무시간 필드(str 또는 datetime.time)를 'HH:MM'으로 정규화"""
    if isinstance(val, time):
        return val.strftime("%H:%M")
    mins = _parse_hhmm_to_minutes(val) if isinstance(val, str) else None
    if mins is not None:
        h, m = divmod(mins, 60)
        return f"{h:02d}:{m:02d}"
    return default


async def _validate_attendance_time_rules(db: AsyncSession, doc_type: str, content: dict) -> None:
    """조퇴/외출 및 야근/특근 기안 시 30분 단위 및 근무시간 범위 검증"""
    if doc_type not in ("EARLY_LEAVE", "OVERTIME"):
        return

    content = content or {}
    if doc_type == "EARLY_LEAVE":
        comp_res = await db.execute(select(Company))
        comp = comp_res.scalars().first()
        ws_str = _normalize_company_time(comp.work_start_time if comp else None, "08:30")
        we_str = _normalize_company_time(comp.work_end_time if comp else None, "17:30")
        ws_min = _parse_hhmm_to_minutes(ws_str)
        we_min = _parse_hhmm_to_minutes(we_str)

        e_type_raw = str(content.get("leave_type") or content.get("type") or "조퇴")
        e_type = "외출" if "외출" in e_type_raw else "조퇴"

        t1 = content.get("leave_time") or content.get("time")
        m1 = _parse_hhmm_to_minutes(t1)
        if m1 is None:
            raise HTTPException(status_code=400, detail=f"{e_type} 시간을 올바른 형식(HH:MM)으로 선택해주세요.")
        if m1 % 30 != 0:
            raise HTTPException(status_code=400, detail="시간은 30분 단위로만 선택할 수 있습니다.")
        if ws_min is not None and we_min is not None and (m1 < ws_min or m1 >= we_min):
            raise HTTPException(
                status_code=400,
                detail=f"{e_type} 시간은 근무시간({ws_str}~{we_str}) 내 30분 단위로 선택해주세요."
            )

        if e_type == "외출":
            t2 = content.get("return_time") or content.get("end_time")
            m2 = _parse_hhmm_to_minutes(t2)
            if m2 is None:
                raise HTTPException(status_code=400, detail="외출 종료(복귀) 시간을 선택해주세요.")
            if m2 % 30 != 0:
                raise HTTPException(status_code=400, detail="시간은 30분 단위로만 선택할 수 있습니다.")
            if ws_min is not None and we_min is not None and (m2 <= ws_min or m2 > we_min):
                raise HTTPException(
                    status_code=400,
                    detail=f"외출 종료 시간은 근무시간({ws_str}~{we_str}) 내 30분 단위로 선택해주세요."
                )
            if m2 <= m1:
                raise HTTPException(status_code=400, detail="외출 종료 시간은 시작 시간보다 이후여야 합니다.")

    elif doc_type == "OVERTIME":
        s_t = content.get("start_time") or content.get("time")
        e_t = content.get("end_time")
        m_start = _parse_hhmm_to_minutes(s_t)
        m_end = _parse_hhmm_to_minutes(e_t)
        if m_start is None or m_end is None:
            raise HTTPException(status_code=400, detail="야근/특근 시작 시간과 종료 시간을 선택해주세요.")
        if m_start % 30 != 0 or m_end % 30 != 0:
            raise HTTPException(status_code=400, detail="시간은 30분 단위로만 선택할 수 있습니다.")
        if m_start == m_end:
            raise HTTPException(status_code=400, detail="시작 시간과 종료 시간은 같을 수 없습니다.")

@router.get("/team-schedule")
async def get_team_schedule(
    year: int = Query(...),
    month: int = Query(...),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
):
    """전 직원 승인 완료된 일정 조회 (연차/병가/조퇴/외출/야근/특근) - 월별 캘린더용"""
    from datetime import date as _date, timedelta as _timedelta
    from app.models.basics import CommonDutySchedule
    import calendar as _calendar

    _, _last_day = _calendar.monthrange(year, month)
    _start_d = _date(year, month, 1)
    _end_d = _date(year, month, _last_day)
    _win_start = datetime.combine(_start_d - _timedelta(days=180), time.min)
    _win_end = datetime.combine(_end_d + _timedelta(days=90), time.max)

    result = await db.execute(
        select(ApprovalDocument)
        .options(selectinload(ApprovalDocument.author))
        .where(
            ApprovalDocument.deleted_at.is_(None),
            ApprovalDocument.status == ApprovalStatus.COMPLETED,
            ApprovalDocument.doc_type.in_(["LEAVE_REQUEST", "EARLY_LEAVE", "OVERTIME"]),
            ApprovalDocument.created_at >= _win_start,
            ApprovalDocument.created_at <= _win_end,
        )
    )
    docs = result.scalars().all()

    events = []
    for doc in docs:
        content = doc.content or {}
        author = doc.author.name if doc.author else "?"

        if doc.doc_type == "LEAVE_REQUEST":
            start_str = (content.get("start_date") or "")[:10]
            end_str   = (content.get("end_date")   or start_str)[:10]
            leave_type = content.get("leave_type") or "휴가"
            if not start_str:
                continue
            try:
                cur = _date.fromisoformat(start_str)
                end = _date.fromisoformat(end_str)
                while cur <= end:
                    if cur.year == year and cur.month == month:
                        events.append({"date": cur.isoformat(), "name": author,
                                       "type": leave_type, "category": "LEAVE"})
                    cur += _timedelta(days=1)
            except Exception:
                pass

        elif doc.doc_type == "EARLY_LEAVE":
            date_str   = (content.get("date") or "")[:10]
            leave_type = content.get("leave_type") or content.get("type") or "조퇴"
            if not date_str:
                continue
            try:
                ev = _date.fromisoformat(date_str)
                if ev.year == year and ev.month == month:
                    events.append({"date": date_str, "name": author,
                                   "type": leave_type, "category": "EARLY_LEAVE"})
            except Exception:
                pass

        elif doc.doc_type == "OVERTIME":
            date_str    = (content.get("date") or "")[:10]
            work_type   = content.get("work_type") or "야근"
            if not date_str:
                continue
            try:
                ev = _date.fromisoformat(date_str)
                if ev.year == year and ev.month == month:
                    events.append({"date": date_str, "name": author,
                                   "type": work_type, "category": "OVERTIME"})
            except Exception:
                pass

    # 공용관리 당번 일정 포함
    duty_res = await db.execute(
        select(CommonDutySchedule)
        .options(selectinload(CommonDutySchedule.config), selectinload(CommonDutySchedule.staff))
        .where(
            CommonDutySchedule.duty_date >= _start_d,
            CommonDutySchedule.duty_date <= _end_d,
            CommonDutySchedule.status != "SKIPPED",
        )
    )
    for ds in duty_res.scalars().all():
        events.append({
            "date": ds.duty_date.isoformat(),
            "name": ds.staff.name if ds.staff else "?",
            "type": ds.config.name if ds.config else "공용관리",
            "category": "DUTY",
            "color": ds.config.color if ds.config else "#10b981",
            "status": ds.status,
        })

    return events

@router.get("/stats", response_model=ApprovalStats)
async def get_approval_stats(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
):
    """대시보드 통계 조회 (관리용 전역 통계 + 나의 대기 건수)"""
    # 1. 시스템 전체의 결제 진행 상황 (Dashboard는 관리용이므로 전역 수치 표시)
    # 기안 대기 (작성 중 또는 결재 진행 중인 모든 문서)
    pending = await db.execute(select(func.count(ApprovalDocument.id)).where(
        ApprovalDocument.status.in_([ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]),
        ApprovalDocument.deleted_at.is_(None)
    ))
    
    # 결재 완료 (전체)
    completed = await db.execute(select(func.count(ApprovalDocument.id)).where(
        ApprovalDocument.status == ApprovalStatus.COMPLETED,
        ApprovalDocument.deleted_at.is_(None)
    ))
    
    # 반려 문서 (전체)
    rejected = await db.execute(select(func.count(ApprovalDocument.id)).where(
        ApprovalDocument.status == ApprovalStatus.REJECTED,
        ApprovalDocument.deleted_at.is_(None)
    ))
    
    # 2. 내가 결재해야 할 대기 건수 (개인화된 수치)
    waiting = await db.execute(select(func.count(ApprovalDocument.id)).join(ApprovalStep).where(
        ApprovalStep.approver_id == current_user.id,
        ApprovalStep.status == "PENDING",
        ApprovalDocument.current_sequence == ApprovalStep.sequence,
        ApprovalDocument.status.in_([ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]),
        ApprovalDocument.deleted_at.is_(None)
    ))

    # 3. 내가 기안한 대기/반려 건수
    my_pending = await db.execute(select(func.count(ApprovalDocument.id)).where(
        ApprovalDocument.author_id == current_user.id,
        ApprovalDocument.status.in_([ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]),
        ApprovalDocument.deleted_at.is_(None)
    ))
    my_rejected = await db.execute(select(func.count(ApprovalDocument.id)).where(
        ApprovalDocument.author_id == current_user.id,
        ApprovalDocument.status == ApprovalStatus.REJECTED,
        ApprovalDocument.deleted_at.is_(None)
    ))

    return {
        "pending_count": pending.scalar() or 0,
        "completed_count": completed.scalar() or 0,
        "rejected_count": rejected.scalar() or 0,
        "waiting_for_me_count": waiting.scalar() or 0,
        "my_pending_count": my_pending.scalar() or 0,
        "my_rejected_count": my_rejected.scalar() or 0,
    }

def _normalize_doc_type(doc_type: str) -> str:
    clean = (doc_type or "").strip().upper()
    if clean == "SUPPLIES":
        return "CONSUMABLES_PURCHASE"
    if clean == "VACATION":
        return "LEAVE_REQUEST"
    return clean


async def _resolve_default_approval_lines(
    db: AsyncSession,
    doc_type: str,
    staff: Optional[Staff] = None,
    department_id: Optional[int] = None,
    strict: bool = False,
    scope: Optional[str] = None,
) -> List[ApprovalLine]:
    """부서 전용 결재선 우선 조회 -> 공통(department_id IS NULL) 결재선 폴백."""
    doc_type_clean = _normalize_doc_type(doc_type)

    async def _query_lines(dtype: str, dept_id: Optional[int]) -> List[ApprovalLine]:
        stmt = (
            select(ApprovalLine)
            .options(selectinload(ApprovalLine.approver))
            .where(func.upper(ApprovalLine.doc_type) == dtype)
        )
        if dept_id is not None:
            stmt = stmt.where(ApprovalLine.department_id == dept_id)
        else:
            stmt = stmt.where(ApprovalLine.department_id.is_(None))
        res = await db.execute(stmt.order_by(ApprovalLine.sequence))
        return list(res.scalars().all())

    if scope == "global":
        return await _query_lines(doc_type_clean, None)

    eff_dept_id = department_id
    if eff_dept_id is None and staff is not None:
        eff_dept_id = staff.department_id
        if eff_dept_id is None and getattr(staff, "department", None):
            dept_name = staff.department.strip()
            if dept_name:
                dept_res = await db.execute(
                    select(Department.id).where(
                        func.lower(func.trim(Department.name)) == dept_name.lower()
                    )
                )
                eff_dept_id = dept_res.scalar()

    if strict:
        if eff_dept_id is None:
            return []
        return await _query_lines(doc_type_clean, eff_dept_id)

    # 1순위: 부서 전용 결재선
    if eff_dept_id is not None:
        dept_lines = await _query_lines(doc_type_clean, eff_dept_id)
        if dept_lines:
            return dept_lines

    # IMPORT_PURCHASE_ORDER 전용 추가 폴백
    if doc_type_clean == "IMPORT_PURCHASE_ORDER":
        if eff_dept_id is not None:
            dept_po = await _query_lines("PURCHASE_ORDER", eff_dept_id)
            if dept_po:
                return dept_po
        global_imp = await _query_lines("IMPORT_PURCHASE_ORDER", None)
        if global_imp:
            return global_imp
        global_po = await _query_lines("PURCHASE_ORDER", None)
        if global_po:
            return global_po
        return []

    # 2순위: 공통(department_id IS NULL) 결재선 폴백
    return await _query_lines(doc_type_clean, None)


@router.get("/lines", response_model=List[ApprovalLineResponse])
async def get_approval_lines(
    doc_type: str = Query(...),
    department_id: Optional[int] = Query(None),
    author_id: Optional[int] = Query(None),
    strict: bool = Query(False),
    scope: Optional[str] = Query(None),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """문서 종류별 결재선 조회 (부서 전용 우선 -> 공통 폴백, strict/scope로 관리자 편집 분리)"""
    target_staff = current_user
    if author_id is not None and (current_user.user_type == "ADMIN" or getattr(current_user, "is_sysadmin", False)):
        res = await db.execute(select(Staff).where(Staff.id == author_id))
        fetched = res.scalars().first()
        if fetched:
            target_staff = fetched

    return await _resolve_default_approval_lines(
        db,
        doc_type=doc_type,
        staff=target_staff,
        department_id=department_id,
        strict=strict,
        scope=scope,
    )


@router.post("/lines", response_model=List[ApprovalLineResponse])
async def set_approval_lines(
    doc_type: str,
    lines: List[ApprovalLineCreate],
    department_id: Optional[int] = None,  # [NEW] None=공통, 값=부서전용
    db: AsyncSession = Depends(deps.get_db)
):
    """문서 종류별 결재선 템플릿 설정 (부서별 분리 지원)"""
    # 해당 doc_type + department_id 조합만 삭제
    del_query = delete(ApprovalLine).where(ApprovalLine.doc_type == doc_type)
    if department_id is not None:
        del_query = del_query.where(ApprovalLine.department_id == department_id)
    else:
        del_query = del_query.where(ApprovalLine.department_id.is_(None))
    await db.execute(del_query)

    for line in lines:
        data = line.model_dump()
        # department_id 쿼리 파라미터 우선 사용 (body보다)
        data['department_id'] = department_id
        db_line = ApprovalLine(**data)
        db.add(db_line)

    await db.commit()

    # 다시 조회 (관계형 객체 approver 로드 포함)
    result_query = (
        select(ApprovalLine)
        .options(selectinload(ApprovalLine.approver))
        .where(ApprovalLine.doc_type == doc_type)
        .order_by(ApprovalLine.sequence)
    )
    if department_id is not None:
        result_query = result_query.where(ApprovalLine.department_id == department_id)
    else:
        result_query = result_query.where(ApprovalLine.department_id.is_(None))
    result = await db.execute(result_query)
    return result.scalars().all()

def _normalize_role_slot(role: Optional[str]) -> str:
    r = (role or "").strip()
    if "대표" in r:
        return "대표이사"
    if "이사" in r:
        return "이사"
    if "공장장" in r:
        return "공장장"
    if "부장" in r:
        return "부장"
    return r


async def _compute_line_issues_map(
    db: AsyncSession, docs: List[ApprovalDocument]
) -> dict:
    """결재 문서 목록의 결재선 이상(누락, 후순위 누락, 진행불가, 비활성 결재자) 일괄 진단."""
    issues = {}
    checkable = [
        d for d in (docs or [])
        if d.status not in (ApprovalStatus.REJECTED, ApprovalStatus.CANCELLED)
    ]
    if not checkable:
        return issues

    checkable_ids = [d.id for d in checkable]

    step_rows = (await db.execute(
        select(
            ApprovalStep.document_id,
            ApprovalStep.approver_id,
            ApprovalStep.sequence,
            ApprovalStep.status,
            Staff.role,
            Staff.name,
            Staff.is_active,
        )
        .outerjoin(Staff, ApprovalStep.approver_id == Staff.id)
        .where(ApprovalStep.document_id.in_(checkable_ids))
        .order_by(ApprovalStep.sequence.asc())
    )).all()
    steps_by_doc = {}
    for row in step_rows:
        steps_by_doc.setdefault(row.document_id, []).append(row)

    tmpl_rows = (await db.execute(
        select(
            ApprovalLine.doc_type,
            ApprovalLine.department_id,
            ApprovalLine.approver_id,
            ApprovalLine.sequence,
            Staff.role,
            Staff.name,
            Staff.is_active,
        )
        .outerjoin(Staff, ApprovalLine.approver_id == Staff.id)
        .order_by(ApprovalLine.sequence.asc())
    )).all()
    tmpl_by_key = {}
    for row in tmpl_rows:
        key = (_normalize_doc_type(row.doc_type), row.department_id)
        tmpl_by_key.setdefault(key, []).append(row)

    dept_rows = (await db.execute(select(Department.id, Department.name))).all()
    dept_name_to_id = {
        (name or "").strip().lower(): did
        for did, name in dept_rows
        if name and name.strip()
    }

    def _expected_lines_for(doc_type: str, author: Optional[Staff]):
        dt_clean = _normalize_doc_type(doc_type)
        eff_dept_id = None
        if author is not None:
            eff_dept_id = author.department_id
            if eff_dept_id is None and getattr(author, "department", None):
                eff_dept_id = dept_name_to_id.get(author.department.strip().lower())

        if eff_dept_id is not None:
            dept_lines = tmpl_by_key.get((dt_clean, eff_dept_id))
            if dept_lines:
                return dept_lines

        if dt_clean == "IMPORT_PURCHASE_ORDER":
            if eff_dept_id is not None and tmpl_by_key.get(("PURCHASE_ORDER", eff_dept_id)):
                return tmpl_by_key[("PURCHASE_ORDER", eff_dept_id)]
            if tmpl_by_key.get(("IMPORT_PURCHASE_ORDER", None)):
                return tmpl_by_key[("IMPORT_PURCHASE_ORDER", None)]
            if tmpl_by_key.get(("PURCHASE_ORDER", None)):
                return tmpl_by_key[("PURCHASE_ORDER", None)]
            return []

        return tmpl_by_key.get((dt_clean, None), [])

    for doc in checkable:
        steps = steps_by_doc.get(doc.id, [])
        if not steps:
            issues[doc.id] = "결재선 누락 (0명)"
            continue

        expected = _expected_lines_for(doc.doc_type, doc.author)
        author_rank = get_staff_rank(doc.author.role if doc.author else "")

        if expected:
            remaining_actual = list(steps)
            unmatched_expected = []

            # Pass A: exact approver_id match
            for exp in expected:
                match_idx = next(
                    (i for i, act in enumerate(remaining_actual) if act.approver_id == exp.approver_id),
                    None,
                )
                if match_idx is not None:
                    remaining_actual.pop(match_idx)
                else:
                    unmatched_expected.append(exp)

            # Pass B: normalized role slot match
            still_missing = []
            for exp in unmatched_expected:
                exp_slot = _normalize_role_slot(exp.role)
                match_idx = None
                if exp_slot:
                    match_idx = next(
                        (i for i, act in enumerate(remaining_actual) if _normalize_role_slot(act.role) == exp_slot),
                        None,
                    )
                if match_idx is not None:
                    remaining_actual.pop(match_idx)
                else:
                    still_missing.append(exp)

            missing_required = []
            for exp in still_missing:
                if exp.approver_id == doc.author_id:
                    continue
                if exp.is_active is False or exp.name is None:
                    continue
                exp_rank = get_staff_rank(exp.role or "")
                if exp_rank > 0 and author_rank >= exp_rank:
                    continue
                missing_required.append(exp)

            if missing_required:
                labels = []
                for m in missing_required:
                    lbl = (m.role or "").strip() or (m.name or "미지정")
                    if lbl not in labels:
                        labels.append(lbl)
                max_actual_seq = max((s.sequence or 0) for s in steps)
                max_actual_rank = max((get_staff_rank(s.role or "") for s in steps), default=0)
                is_later_missing = any(
                    (m.sequence or 0) > max_actual_seq or get_staff_rank(m.role or "") > max_actual_rank
                    for m in missing_required
                )
                if doc.status == ApprovalStatus.COMPLETED and is_later_missing:
                    issues[doc.id] = f"후순위 결재 누락 ({', '.join(labels)})"
                else:
                    issues[doc.id] = f"결재선 누락 ({', '.join(labels)})"
                continue

        if doc.status in (ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS):
            pending_steps = [s for s in steps if s.status == "PENDING"]
            if not pending_steps:
                issues[doc.id] = "결재 진행 불가 (대기자 없음)"
            else:
                next_step = min(pending_steps, key=lambda s: s.sequence or 0)
                if next_step.is_active is False or next_step.name is None:
                    issues[doc.id] = f"비활성 결재자 ({next_step.name or '미확인'})"
                elif not any(s.sequence == doc.current_sequence for s in pending_steps):
                    issues[doc.id] = "결재 순번 불일치"

    return issues


@router.get("/documents", response_model=List[ApprovalDocumentResponse])
async def list_documents(
    view_mode: str = "ALL", # ALL, MY_DRAFTS, MY_WAITING, MY_COMPLETED, MY_REJECTED, WAITING_FOR_ME, ALL_PENDING, ALL_COMPLETED, ALL_REJECTED
    doc_type: Optional[str] = None,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    author_id: Optional[int] = None,
    skip: int = 0,
    limit: Optional[int] = None,
    lite: bool = False,
    only_line_issues: bool = False,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
):
    """결재 문서 목록 조회"""
    if lite:
        query = select(ApprovalDocument).options(
            defer(ApprovalDocument.content),
            defer(ApprovalDocument.attachment_file),
            selectinload(ApprovalDocument.author),
            noload(ApprovalDocument.steps),
            noload(ApprovalDocument.attachments),
        ).where(ApprovalDocument.deleted_at.is_(None))
    else:
        query = select(ApprovalDocument).options(
            selectinload(ApprovalDocument.author),
            selectinload(ApprovalDocument.steps).selectinload(ApprovalStep.approver),
            selectinload(ApprovalDocument.attachments),
        ).where(ApprovalDocument.deleted_at.is_(None))

    if doc_type:
        query = query.where(ApprovalDocument.doc_type == doc_type)
    if start_date:
        query = query.where(func.date(ApprovalDocument.created_at) >= start_date)
    if end_date:
        query = query.where(func.date(ApprovalDocument.created_at) <= end_date)
    if author_id:
        query = query.where(ApprovalDocument.author_id == author_id)

    query = query.order_by(ApprovalDocument.created_at.desc(), ApprovalDocument.id.desc())
    
    # 일반 사용자의 경우 본인이 작성자이거나 결재자인 문서만 조회 가능하도록 가시성 제한
    if current_user.user_type != "ADMIN":
        if view_mode in ["ALL", "ALL_PENDING", "ALL_COMPLETED", "ALL_REJECTED"]:
            query = query.where(ApprovalDocument.author_id == current_user.id)
    
    if view_mode == "MY_DRAFTS":
        query = query.where(ApprovalDocument.author_id == current_user.id)
    elif view_mode == "MY_WAITING":
        query = query.where(
            ApprovalDocument.author_id == current_user.id,
            ApprovalDocument.status.in_([ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS])
        )
    elif view_mode == "MY_COMPLETED":
        query = query.where(
            ApprovalDocument.author_id == current_user.id,
            ApprovalDocument.status == ApprovalStatus.COMPLETED
        )
    elif view_mode == "MY_REJECTED":
        query = query.where(
            ApprovalDocument.author_id == current_user.id,
            ApprovalDocument.status == ApprovalStatus.REJECTED
        )
    elif view_mode == "WAITING_FOR_ME" or view_mode == "MY_APPROVALS":
        query = query.join(ApprovalStep).where(
            ApprovalStep.approver_id == current_user.id,
            ApprovalStep.status == "PENDING",
            ApprovalStep.sequence == ApprovalDocument.current_sequence,
            ApprovalDocument.status.in_([ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS])
        )
    elif view_mode == "ALL_PENDING":
        query = query.where(ApprovalDocument.status.in_([ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]))
    elif view_mode == "ALL_COMPLETED":
        query = query.where(ApprovalDocument.status == ApprovalStatus.COMPLETED)
    elif view_mode == "ALL_REJECTED":
        query = query.where(ApprovalDocument.status == ApprovalStatus.REJECTED)

    if only_line_issues:
        result = await db.execute(query.limit(2000))
        all_docs = result.scalars().all()
        issue_map = await _compute_line_issues_map(db, all_docs)
        docs = [d for d in all_docs if issue_map.get(d.id)]
        if skip > 0:
            docs = docs[skip:]
        if limit is not None:
            docs = docs[:limit]
    else:
        if skip > 0:
            query = query.offset(skip)
        if limit is not None:
            query = query.limit(limit)
        result = await db.execute(query)
        docs = result.scalars().all()
        issue_map = await _compute_line_issues_map(db, docs)

    if lite:
        att_count_map = {}
        if docs:
            doc_ids = [d.id for d in docs]
            att_rows = (await db.execute(
                select(ApprovalAttachment.document_id, func.count(ApprovalAttachment.id))
                .where(ApprovalAttachment.document_id.in_(doc_ids))
                .group_by(ApprovalAttachment.document_id)
            )).all()
            att_count_map = {did: int(cnt or 0) for did, cnt in att_rows}
        serialized = []
        for doc in docs:
            author = doc.author
            serialized.append({
                "id": doc.id,
                "author_id": doc.author_id,
                "author": {
                    "id": author.id,
                    "name": author.name,
                    "role": author.role,
                    "main_duty": author.main_duty,
                    "phone": author.phone,
                    "is_active": author.is_active if author.is_active is not None else True,
                    "user_type": author.user_type or "USER",
                    "login_id": author.login_id,
                    "department": author.department,
                    "email": author.email,
                    "join_date": author.join_date,
                    "menu_permissions": author.menu_permissions if author.menu_permissions is not None else [],
                    "stamp_image": None,
                    "is_sysadmin": author.is_sysadmin or False,
                    "can_access_external": author.can_access_external or False,
                    "can_view_others": author.can_view_others or False,
                    "staff_no": author.staff_no,
                    "is_accounting": author.is_accounting or False,
                    "department_id": author.department_id,
                    "extension": author.extension,
                } if author else None,
                "doc_type": doc.doc_type,
                "title": doc.title,
                "content": {},
                "attachment_file": None,
                "reference_id": doc.reference_id,
                "reference_type": doc.reference_type,
                "status": doc.status,
                "current_sequence": doc.current_sequence,
                "rejection_reason": doc.rejection_reason,
                "created_at": doc.created_at,
                "updated_at": doc.updated_at,
                "steps": [],
                "attachments": [],
                "attachment_count": att_count_map.get(doc.id, 0),
                "line_issue": issue_map.get(doc.id),
            })
        return serialized
    for doc in docs:
        setattr(doc, "line_issue", issue_map.get(doc.id))
    return docs

@router.get("/debug_pending")
async def debug_pending_approvals(db: AsyncSession = Depends(deps.get_db)):
    """현재 스케줄러가 '대기중'으로 인식하는 모든 결재 건들을 정확히 덤프합니다 (문제 원인 분석용)"""
    stmt = select(
        ApprovalDocument.id.label('doc_id'),
        ApprovalDocument.title,
        ApprovalDocument.status.label('doc_status'),
        ApprovalDocument.current_sequence,
        ApprovalStep.id.label('step_id'),
        ApprovalStep.status.label('step_status'),
        ApprovalStep.sequence.label('step_sequence'),
        ApprovalStep.approver_id,
        Staff.name.label('approver_name')
    ).join(
        ApprovalStep, ApprovalDocument.id == ApprovalStep.document_id
    ).join(
        Staff, Staff.id == ApprovalStep.approver_id
    ).where(
        ApprovalStep.status == "PENDING",
        ApprovalDocument.status.in_(["PENDING", "IN_PROGRESS"]),
        ApprovalStep.sequence == ApprovalDocument.current_sequence,
        ApprovalDocument.current_sequence > 0,
        ApprovalDocument.deleted_at.is_(None)
    )
    
    res = await db.execute(stmt)
    return [dict(r._mapping) for r in res]

@router.get("/documents/by-reference", response_model=Optional[ApprovalDocumentResponse])
async def get_document_by_reference(
    reference_id: int,
    reference_type: str,
    db: AsyncSession = Depends(deps.get_db)
):
    """레퍼런스(PO ID 등)로 연결된 결재 문서 조회"""
    query = select(ApprovalDocument).options(
        selectinload(ApprovalDocument.author),
        selectinload(ApprovalDocument.steps).selectinload(ApprovalStep.approver),
        selectinload(ApprovalDocument.attachments)
    ).where(
        ApprovalDocument.reference_id == reference_id,
        ApprovalDocument.reference_type == reference_type,
        ApprovalDocument.deleted_at.is_(None)
    ).order_by(ApprovalDocument.created_at.desc()).limit(1)

    result = await db.execute(query)
    return result.scalars().first()

@router.post("/documents", response_model=ApprovalDocumentResponse)
async def create_document(
    doc_in: ApprovalDocumentCreate,
    background_tasks: BackgroundTasks,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
):
    """새 결재 문서 생성 (기안)"""
    try:
        # 0. Log Payload for Debugging
        # 1. Uniform Doc Type (SUPPLIES -> CONSUMABLES_PURCHASE, VACATION -> LEAVE_REQUEST)
        if doc_in.doc_type == "SUPPLIES":
            doc_in.doc_type = "CONSUMABLES_PURCHASE"
        elif doc_in.doc_type == "VACATION":
            doc_in.doc_type = "LEAVE_REQUEST"

        await _validate_attendance_time_rules(db, doc_in.doc_type, doc_in.content or {})

        # 2. Duplicate Check for Attendance
        from datetime import datetime, timedelta
        if doc_in.doc_type in ["LEAVE_REQUEST", "EARLY_LEAVE", "OVERTIME"]:
            content = doc_in.content or {}
            target_dates_set = set()

            if doc_in.doc_type == "LEAVE_REQUEST":
                s_date_str = content.get("start_date")
                e_date_str = content.get("end_date") or s_date_str
                if s_date_str and e_date_str:
                    try:
                        s_dt = datetime.strptime(s_date_str[:10], "%Y-%m-%d").date()
                        e_dt = datetime.strptime(e_date_str[:10], "%Y-%m-%d").date()
                        curr = s_dt
                        while curr <= e_dt:
                            target_dates_set.add(curr.strftime("%Y-%m-%d"))
                            curr += timedelta(days=1)
                    except ValueError:
                        pass
            else:
                t_date = content.get("date")
                if t_date: 
                    target_dates_set.add(t_date[:10])
            
            if target_dates_set:
                recent_limit = now_kst() - timedelta(days=60)
                stmt = select(ApprovalDocument).where(
                    ApprovalDocument.author_id == current_user.id,
                    ApprovalDocument.doc_type.in_(["VACATION", "LEAVE_REQUEST", "EARLY_LEAVE", "OVERTIME"]),
                    ApprovalDocument.status.notin_([ApprovalStatus.REJECTED, ApprovalStatus.CANCELLED]),
                    ApprovalDocument.deleted_at.is_(None),
                    ApprovalDocument.created_at >= recent_limit
                )
                result = await db.execute(stmt)
                existing_docs = result.scalars().all()
                
                for edoc in existing_docs:
                    ec = edoc.content or {}
                    edoc_dates = set()
                    
                    if edoc.doc_type in ["VACATION", "LEAVE_REQUEST"]:
                        es_str = ec.get("start_date")
                        ee_str = ec.get("end_date") or es_str
                        if es_str and ee_str:
                            try:
                                es_dt = datetime.strptime(es_str[:10], "%Y-%m-%d").date()
                                ee_dt = datetime.strptime(ee_str[:10], "%Y-%m-%d").date()
                                curr = es_dt
                                while curr <= ee_dt:
                                    edoc_dates.add(curr.strftime("%Y-%m-%d"))
                                    curr += timedelta(days=1)
                            except ValueError:
                                pass
                    else:
                        et_date = ec.get("date")
                        if et_date:
                            edoc_dates.add(et_date[:10])
                    
                    if target_dates_set.intersection(edoc_dates):
                        raise HTTPException(status_code=400, detail="해당 일자에 이미 등록된 근태 내역이 있습니다. 다른 날짜를 선택해 주세요.")

        # 1.5 Duplicate Check for Linked Documents (Purchase Order, etc.)
        if doc_in.reference_id and doc_in.reference_type:
            stmt = select(ApprovalDocument).where(
                ApprovalDocument.reference_id == doc_in.reference_id,
                ApprovalDocument.reference_type == doc_in.reference_type,
                ApprovalDocument.status.in_([ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS, ApprovalStatus.COMPLETED]),
                ApprovalDocument.deleted_at.is_(None)
            )
            existing_res = await db.execute(stmt)
            if existing_res.scalars().first():
                raise HTTPException(
                    status_code=400, 
                    detail="이미 해당 건에 대해 진행 중이거나 완료된 결재 문서가 존재합니다."
                )

        # 2. 문서 저장
        db_doc = ApprovalDocument(
            author_id=current_user.id,
            doc_type=doc_in.doc_type,
            title=doc_in.title,
            content=doc_in.content,
            attachment_file=doc_in.attachment_file,
            status=ApprovalStatus.PENDING,
            current_sequence=1,
            reference_id=doc_in.reference_id,
            reference_type=doc_in.reference_type
        )
        db.add(db_doc)
        await db.flush()
        
        # 3. 첨부파일 저장
        if doc_in.attachments_to_add:
            for att in doc_in.attachments_to_add:
                db_att = ApprovalAttachment(
                    document_id=db_doc.id,
                    filename=att.filename,
                    url=att.url
                )
                db.add(db_att)
        
        # [NEW] 원본 데이터(PO/OO)와 첨부파일 동기화
        await db.flush()
        await db.refresh(db_doc, ["attachments"])
        await sync_attachments_to_reference(db, db_doc)
        
        # 4. 결재 단계(Steps) 생성 (지정된 결재자 우선, 없으면 템플릿 사용)
        lines_to_process = []
        if doc_in.custom_approvers:
            for ca in doc_in.custom_approvers:
                s_res = await db.execute(select(Staff).where(Staff.id == ca.staff_id))
                target_s = s_res.scalars().first()
                if target_s:
                    lines_to_process.append({"approver_id": ca.staff_id, "sequence": ca.sequence, "role": target_s.role})
        else:
            lines = await _resolve_default_approval_lines(
                db, doc_type=doc_in.doc_type, staff=current_user
            )
            for line in lines:
                if line.approver:
                    lines_to_process.append({"approver_id": line.approver_id, "sequence": line.sequence, "role": line.approver.role})
                else:
                    logger.warning(f"[APPROVAL] ApprovalLine ID {line.id} has no approver")

        # Validate approval lines: block 0-approver submission
        if not lines_to_process:
            raise HTTPException(
                status_code=400,
                detail="결재선이 설정되지 않아 기안할 수 없습니다. 결재자를 직접 지정하거나 관리자에게 부서/공통 결재선 설정을 요청해 주세요."
            )
        
        author_rank = get_staff_rank(current_user.role)
        # [FIX] 하드코딩된 1 대신 결재선의 최소 순번부터 시작하도록 수정
        current_seq = min([l["sequence"] for l in lines_to_process]) if lines_to_process else 1
        all_auto_approved = True
        
        if lines_to_process:
            for lp in lines_to_process:
                approver_role = lp.get("role", "")
                approver_rank = get_staff_rank(approver_role)
                is_auto = (lp["approver_id"] == current_user.id) or (author_rank >= approver_rank)
                
                step = ApprovalStep(
                    document_id=db_doc.id,
                    approver_id=lp["approver_id"],
                    sequence=lp["sequence"],
                    status="APPROVED" if is_auto else "PENDING",
                    processed_at=now_kst() if is_auto else None,
                    comment="기안자 자동 승인" if (lp["approver_id"] == current_user.id) else ("기안자 직급에 따른 자동 승인" if is_auto else None)
                )
                db.add(step)
                
                if is_auto:
                    if current_seq == lp["sequence"]:
                        current_seq += 1
                else:
                    all_auto_approved = False
        else:
            all_auto_approved = False

        db_doc.current_sequence = current_seq
        if all_auto_approved:
            db_doc.status = ApprovalStatus.COMPLETED
            print(f"[DEBUG] Document {db_doc.id} auto-completed. Type: {db_doc.doc_type}")
            # [NEW] 회계 담당자 알림
            await notify_accounting_managers(db, db_doc, background_tasks)
            if db_doc.doc_type in ["EARLY_LEAVE", "OVERTIME", "LEAVE_REQUEST"]:
                await create_attendance_record(db, db_doc)
            elif db_doc.doc_type == "CONSUMABLES_PURCHASE":
                print(f"[DEBUG] Triggering process_consumables for auto-approved doc {db_doc.id}")
                await process_consumables(db, db_doc)
            
            if db_doc.doc_type == "PURCHASE_ORDER" or db_doc.reference_id:
                await sync_reference_status(db, db_doc)
        elif current_seq > 1:
            db_doc.status = ApprovalStatus.IN_PROGRESS

        await db.commit()

        # 🚨 신규 로직: 1차(또는 다음) 결재권자 이메일 & 푸시 발송
        if db_doc.status in [ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]:
            next_step_res = await db.execute(
                select(ApprovalStep)
                .options(selectinload(ApprovalStep.approver))
                .where(
                    ApprovalStep.document_id == db_doc.id,
                    ApprovalStep.status == "PENDING"
                ).order_by(ApprovalStep.sequence.asc())
            )
            next_step = next_step_res.scalars().first()
            if next_step and getattr(next_step, "approver", None):
                approver_email = next_step.approver.email
                if approver_email:
                    background_tasks.add_task(
                        send_approval_email,
                        to_email=approver_email,
                        doc_title=db_doc.title,
                        drafter_name=current_user.name,
                        reference_id=str(db_doc.id)
                    )
                # 푸시 알림 발송
                from app.utils.push import send_push_notification
                background_tasks.add_task(
                    send_push_notification,
                    user_id=next_step.approver_id,
                    title="[결재 요청] 새로운 문서가 도착했습니다",
                    body=f"{current_user.name}님이 기안한 '{db_doc.title}' 건이 도착했습니다.",
                    url="/approval",
                    ttl=43200,
                    topic=f"approval-{db_doc.id}",
                    tag=f"approval-{db_doc.id}",
                )

    except HTTPException:
        await db.rollback()
        raise
    except Exception as e:
        error_msg = traceback.format_exc()
        logger.error(f"[APPROVAL_ERROR] Failed to create document: {error_msg}")
        await db.rollback()
        
        # Provide more specific error if possible
        detail_msg = f"결재 문서 생성 중 서버 오류 발생: {str(e)}"
        if "id" in str(e).lower() and "null" in str(e).lower():
            detail_msg = "결재선 데이터(결재자 ID)가 올바르지 않거나 누락되었습니다."
        elif "enum" in str(e).lower():
            detail_msg = "유효하지 않은 상태 또는 구분 값이 포함되었습니다."
            
        raise HTTPException(status_code=400, detail=detail_msg)
    
    # 다시 조회 (500 오류 방지 - 관계형 객체 로드)
    result = await db.execute(
        select(ApprovalDocument)
        .options(
            selectinload(ApprovalDocument.author),
            selectinload(ApprovalDocument.steps).selectinload(ApprovalStep.approver),
            selectinload(ApprovalDocument.attachments)
        )
        .where(ApprovalDocument.id == db_doc.id)
    )
    created_doc = result.scalars().first()

    # SSE 브로드캐스트: 새 문서 기안 수신
    if sse_broadcaster:
        import json
        await sse_broadcaster.broadcast(
            "approval_updated",
            json.dumps({"type": "document_created", "doc_id": db_doc.id, "status": str(db_doc.status)})
        )

    return created_doc

@router.get("/documents/{doc_id}", response_model=ApprovalDocumentResponse)
async def get_document(
    doc_id: int,
    db: AsyncSession = Depends(deps.get_db)
):
    result = await db.execute(
        select(ApprovalDocument)
        .options(
            selectinload(ApprovalDocument.author),
            selectinload(ApprovalDocument.steps).selectinload(ApprovalStep.approver),
            selectinload(ApprovalDocument.attachments)
        )
        .where(ApprovalDocument.id == doc_id, ApprovalDocument.deleted_at.is_(None))
    )
    doc = result.scalars().first()
    if not doc:
        raise HTTPException(status_code=404, detail="문서를 찾을 수 없습니다.")
    issue_map = await _compute_line_issues_map(db, [doc])
    setattr(doc, "line_issue", issue_map.get(doc.id))
    return doc

@router.put("/documents/{doc_id}/cancel")
async def cancel_document(
    doc_id: int,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
):
    """결재 문서를 CANCELLED 상태로 변경 (재결재 전 기존 문서 취소용)"""
    result = await db.execute(
        select(ApprovalDocument).where(ApprovalDocument.id == doc_id, ApprovalDocument.deleted_at.is_(None))
    )
    doc = result.scalars().first()
    if not doc:
        raise HTTPException(status_code=404, detail="문서를 찾을 수 없습니다.")
    # 기안자 또는 ADMIN만 취소 가능
    if doc.author_id != current_user.id and current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="취소 권한이 없습니다.")
    doc.status = ApprovalStatus.CANCELLED
    await db.commit()
    return {"message": "결재 문서가 취소되었습니다.", "doc_id": doc_id}

@router.put("/documents/{doc_id}/admin-steps", response_model=ApprovalDocumentResponse)
async def admin_reset_document_steps(
    doc_id: int,
    payload: AdminResetStepsRequest,
    background_tasks: BackgroundTasks,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """관리자 전용: 결재선 누락/오류 문서의 결재선 복구 및 재지정"""
    if current_user.user_type != "ADMIN" and not getattr(current_user, "is_sysadmin", False):
        raise HTTPException(status_code=403, detail="관리자만 결재선을 복구/재지정할 수 있습니다.")

    try:
        result = await db.execute(
            select(ApprovalDocument)
            .options(
                selectinload(ApprovalDocument.author),
                selectinload(ApprovalDocument.steps).selectinload(ApprovalStep.approver),
                selectinload(ApprovalDocument.attachments),
            )
            .where(ApprovalDocument.id == doc_id, ApprovalDocument.deleted_at.is_(None))
        )
        doc = result.scalars().first()
        if not doc:
            raise HTTPException(status_code=404, detail="문서를 찾을 수 없습니다.")

        was_completed = (doc.status == ApprovalStatus.COMPLETED)

        lines_to_process = []
        if payload.use_default:
            lines = await _resolve_default_approval_lines(db, doc_type=doc.doc_type, staff=doc.author)
            for line in lines:
                if line.approver:
                    lines_to_process.append({
                        "approver_id": line.approver_id,
                        "sequence": line.sequence,
                        "role": line.approver.role,
                    })
        elif payload.approvers:
            seen_ids = set()
            for ca in sorted(payload.approvers, key=lambda x: x.sequence):
                if ca.staff_id in seen_ids:
                    continue
                s_res = await db.execute(select(Staff).where(Staff.id == ca.staff_id))
                target_s = s_res.scalars().first()
                if target_s:
                    seen_ids.add(ca.staff_id)
                    lines_to_process.append({
                        "approver_id": ca.staff_id,
                        "sequence": ca.sequence,
                        "role": target_s.role,
                    })

        if not lines_to_process:
            raise HTTPException(
                status_code=400,
                detail="결재선을 1명 이상 지정하거나 기안자 부서/공통 기본 결재선을 먼저 설정해 주세요."
            )

        approved_map = {
            s.approver_id: s
            for s in (doc.steps or [])
            if s.status == "APPROVED"
        }

        await db.execute(delete(ApprovalStep).where(ApprovalStep.document_id == doc_id))

        author_rank = get_staff_rank(doc.author.role if doc.author else "")
        created_steps = []
        for lp in sorted(lines_to_process, key=lambda x: x["sequence"]):
            if payload.preserve_approved and lp["approver_id"] in approved_map:
                prev = approved_map[lp["approver_id"]]
                step = ApprovalStep(
                    document_id=doc.id,
                    approver_id=lp["approver_id"],
                    sequence=lp["sequence"],
                    status="APPROVED",
                    processed_at=prev.processed_at or now_kst(),
                    comment=prev.comment,
                )
            else:
                approver_rank = get_staff_rank(lp.get("role", ""))
                is_auto = (lp["approver_id"] == doc.author_id) or (author_rank >= approver_rank)
                step = ApprovalStep(
                    document_id=doc.id,
                    approver_id=lp["approver_id"],
                    sequence=lp["sequence"],
                    status="APPROVED" if is_auto else "PENDING",
                    processed_at=now_kst() if is_auto else None,
                    comment=(
                        "기안자 자동 승인"
                        if lp["approver_id"] == doc.author_id
                        else ("기안자 직급에 따른 자동 승인" if is_auto else None)
                    ),
                )
            db.add(step)
            created_steps.append(step)

        pending_steps = [s for s in created_steps if s.status == "PENDING"]
        approved_steps = [s for s in created_steps if s.status == "APPROVED"]

        if not pending_steps:
            doc.status = ApprovalStatus.COMPLETED
            doc.current_sequence = max(s.sequence for s in created_steps) + 1
            if not was_completed:
                await notify_accounting_managers(db, doc, background_tasks)
                if doc.doc_type in ["VACATION", "EARLY_LEAVE", "OVERTIME", "LEAVE_REQUEST"]:
                    await create_attendance_record(db, doc)
                elif doc.doc_type in ["SUPPLIES", "CONSUMABLES_PURCHASE"]:
                    await process_consumables(db, doc)
                if doc.doc_type == "PURCHASE_ORDER" or doc.reference_id:
                    await sync_reference_status(db, doc)
        else:
            doc.current_sequence = min(s.sequence for s in pending_steps)
            doc.status = ApprovalStatus.IN_PROGRESS if approved_steps else ApprovalStatus.PENDING
            doc.rejection_reason = None

        await db.commit()

        if doc.status in [ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]:
            next_step_res = await db.execute(
                select(ApprovalStep)
                .options(selectinload(ApprovalStep.approver))
                .where(
                    ApprovalStep.document_id == doc.id,
                    ApprovalStep.status == "PENDING",
                )
                .order_by(ApprovalStep.sequence.asc())
            )
            next_step = next_step_res.scalars().first()
            if next_step and getattr(next_step, "approver", None):
                approver_email = next_step.approver.email
                author_name = doc.author.name if doc.author else ""
                if approver_email:
                    background_tasks.add_task(
                        send_approval_email,
                        to_email=approver_email,
                        doc_title=doc.title,
                        drafter_name=author_name,
                        reference_id=str(doc.id),
                    )
                from app.utils.push import send_push_notification
                background_tasks.add_task(
                    send_push_notification,
                    user_id=next_step.approver_id,
                    title="[결재 요청] 결재선이 복구된 문서가 도착했습니다",
                    body=f"{author_name}님의 '{doc.title}' 건 결재를 진행해 주세요.",
                    url="/approval",
                    ttl=43200,
                    topic=f"approval-{doc.id}",
                    tag=f"approval-{doc.id}",
                )
    except HTTPException:
        await db.rollback()
        raise
    except Exception as e:
        logger.error(f"[APPROVAL_ERROR] Failed to reset steps for doc {doc_id}: {traceback.format_exc()}")
        await db.rollback()
        raise HTTPException(status_code=400, detail=f"결재선 복구 중 오류 발생: {str(e)}")

    refreshed_res = await db.execute(
        select(ApprovalDocument)
        .options(
            selectinload(ApprovalDocument.author),
            selectinload(ApprovalDocument.steps).selectinload(ApprovalStep.approver),
            selectinload(ApprovalDocument.attachments),
        )
        .where(ApprovalDocument.id == doc_id)
    )
    updated_doc = refreshed_res.scalars().first()
    if updated_doc:
        issue_map = await _compute_line_issues_map(db, [updated_doc])
        setattr(updated_doc, "line_issue", issue_map.get(updated_doc.id))

    if sse_broadcaster:
        import json
        await sse_broadcaster.broadcast(
            "approval_updated",
            json.dumps({"type": "steps_reset", "doc_id": doc.id, "status": str(doc.status)}),
        )

    return updated_doc


@router.patch("/documents/{doc_id}/title")
async def update_document_title(
    doc_id: int,
    payload: dict,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
):
    """결재 문서 제목 수정 (시스템 관리자 전용)"""
    if current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="시스템 관리자만 제목을 수정할 수 있습니다.")
    
    new_title = payload.get("title", "").strip()
    if not new_title:
        raise HTTPException(status_code=400, detail="제목을 입력해주세요.")
    
    result = await db.execute(
        select(ApprovalDocument).where(ApprovalDocument.id == doc_id, ApprovalDocument.deleted_at.is_(None))
    )
    doc = result.scalars().first()
    if not doc:
        raise HTTPException(status_code=404, detail="문서를 찾을 수 없습니다.")
    
    doc.title = new_title
    await db.commit()
    return {"message": "제목이 수정되었습니다.", "doc_id": doc_id, "title": new_title}

@router.post("/admin/retitle-documents")
async def retitle_all_documents(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
):
    """기존 결재 문서 제목을 새 형식으로 일괄 업데이트 (시스템 관리자 전용)"""
    if current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="시스템 관리자만 실행할 수 있습니다.")

    DOC_TYPE_LABELS = {
        "INTERNAL_DRAFT": "내부기안",
        "EXPENSE_REPORT": "지출결의서",
        "BUSINESS_TRIP": "출장여비정산서",
        "LEAVE_REQUEST": "휴가원",
        "EARLY_LEAVE": "조퇴/외출원",
        "CONSUMABLES_PURCHASE": "소모품 구매신청서",
        "OVERTIME": "야근/특근신청서",
        "PURCHASE_ORDER": "구매발주서",
    }

    result = await db.execute(
        select(ApprovalDocument)
        .options(selectinload(ApprovalDocument.author))
        .where(ApprovalDocument.deleted_at.is_(None))
    )
    docs = result.scalars().all()

    updated = 0
    skipped = 0
    log = []

    import re as _re
    from zoneinfo import ZoneInfo

    def fmt_date_str(d):
        """YYYY-MM-DD 또는 YYYY.MM.DD 형식 → YYYY.MM.DD"""
        if not d:
            return ""
        return d[:10].replace("-", ".")

    for doc in docs:
        author_name = doc.author.name if doc.author else "미확인"
        created_kst = doc.created_at.astimezone(ZoneInfo("Asia/Seoul")) if doc.created_at else None
        date_str = created_kst.strftime("%Y.%m.%d") if created_kst else "날짜미상"
        label = DOC_TYPE_LABELS.get(doc.doc_type, doc.doc_type)
        content = doc.content or {}
        old_title = doc.title or ""
        new_title = old_title

        # ── 내부기안 ──────────────────────────────────────────────────────────
        if doc.doc_type == "INTERNAL_DRAFT":
            form_title = content.get("title", "").strip()
            draft_type = content.get("draft_type", "GENERAL")
            if draft_type == "PAYMENT" and form_title:
                partner_for_title = content.get("partner_for_title", "")
                if partner_for_title and not form_title.startswith("["):
                    form_title = f"[{partner_for_title}]-{content.get('title_body', form_title)}"
                elif not partner_for_title:
                    m = _re.match(r'^\[(.+?)\]-(.*)$', form_title)
                    if not m:
                        pass
            new_title = f"[내부기안] {form_title} - {author_name}" if form_title else f"[내부기안] - {author_name}"

        # ── 휴가원: 대상 기간 ─────────────────────────────────────────────────
        elif doc.doc_type == "LEAVE_REQUEST":
            start = fmt_date_str(content.get("start_date", ""))
            end   = fmt_date_str(content.get("end_date", ""))
            period = f"{start}~{end}" if (start and end and start != end) else (start or date_str)
            new_title = f"[휴가원] {author_name} - {period}"

        # ── 조퇴/외출원: 대상 일자 ───────────────────────────────────────────
        elif doc.doc_type == "EARLY_LEAVE":
            target = fmt_date_str(content.get("date", "")) or date_str
            leave_type = content.get("leave_type", "")
            type_suffix = f"({leave_type})" if leave_type else ""
            new_title = f"[조퇴/외출원] {author_name}{type_suffix} - {target}"

        # ── 야근/특근신청서: 대상 일자 ───────────────────────────────────────
        elif doc.doc_type == "OVERTIME":
            target = fmt_date_str(content.get("date", "")) or date_str
            new_title = f"[야근/특근신청서] {author_name} - {target}"

        # ── 소모품 구매신청서: 첫 품명 + 건수 ───────────────────────────────
        elif doc.doc_type == "CONSUMABLES_PURCHASE":
            items_list = content.get("items", [])
            first_name = (items_list[0].get("product_name", "") if items_list else "").strip()
            extra_count = len(items_list) - 1
            item_part = (f"{first_name} 외 {extra_count}건" if extra_count > 0 else first_name) if first_name else ""
            new_title = (
                f"[소모품 구매신청서] {author_name} - {item_part}"
                if item_part else
                f"[소모품 구매신청서] {author_name} - {date_str}"
            )

        # ── 구매발주서 / 외주발주서 / 소모품발주서 ───────────────────────────
        elif doc.doc_type == "PURCHASE_ORDER" and doc.reference_type in ("PURCHASE", "OUTSOURCING"):
            partner = content.get("partner_name", "")
            items_list = content.get("items", [])
            purchase_type_flag = content.get("purchase_type", "")

            import re as _re2
            def parse_item_name(name):
                m = _re2.match(r'^(.+?)\s*\[(.+?)\]\s*$', name or '')
                if m:
                    return m.group(1).strip(), m.group(2).strip()
                return (name or '').strip(), ''

            first_name_raw = items_list[0].get("name", "") if items_list else ""
            first_product, first_process = parse_item_name(first_name_raw)
            extra_count = len(items_list) - 1
            product_part = f"{first_product} 외 {extra_count}건" if extra_count > 0 else first_product

            if purchase_type_flag == "CONSUMABLE":
                # 소모품발주서: [소모품발주서] (거래처) - 품명 (재고용 없음)
                if partner:
                    new_title = f"[소모품발주서] ({partner}) - {product_part}"
                else:
                    new_title = old_title if old_title.startswith("[") else f"[소모품발주서] {old_title}"
            else:
                doc_prefix = "외주발주서" if doc.reference_type == "OUTSOURCING" else "구매발주서"

                customer_base = content.get("related_customer_names", "") or content.get("customer_name", "")
                is_stock = content.get("is_stock", False)

                # 레거시: 기존 제목에서 고객사/재고용 추출
                if not customer_base and not is_stock:
                    m = _re2.search(r'-\s*([^-]+)\s*$', old_title)
                    last_part = m.group(1).strip() if m else ""
                    if "재고용" in last_part:
                        is_stock = True
                        customer_base = last_part.replace("-재고용", "").replace("재고용", "").strip()
                    else:
                        customer_base = last_part

                # 수주건: 고객사명만 표시 (없으면 '고객사미지정')
                # 재고용: 고객사와 무관하게 '재고용' 고정 (ABC-재고용 형태 방지)
                if is_stock:
                    customer_part = "-재고용"
                elif customer_base:
                    customer_part = f"-{customer_base}"
                else:
                    customer_part = "-고객사미지정"
                process_part = f"-{first_process}" if first_process else ""

                if partner:
                    new_title = f"[{doc_prefix}] ({partner})-{product_part}{process_part}{customer_part}"
                else:
                    new_title = old_title if old_title.startswith("[") else f"[{doc_prefix}] {old_title}"

        # ── 그 외 일반 문서 ─────────────────────────────────────────────────
        else:
            if not old_title.startswith(f"[{label}]"):
                new_title = f"[{label}] {author_name} - {date_str}"

        if new_title != old_title:
            doc.title = new_title
            log.append({"id": doc.id, "old": old_title, "new": new_title})
            updated += 1
        else:
            skipped += 1

    await db.commit()
    return {"updated": updated, "skipped": skipped, "log": log[:50]}

@router.post("/documents/{doc_id}/process")
async def process_approval(
    doc_id: int,
    action: ApprovalAction,
    background_tasks: BackgroundTasks,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
):
    """승인 또는 반려 처리"""
    # 1. 문서 및 내 단계 찾기
    result = await db.execute(
        select(ApprovalDocument)
        .options(selectinload(ApprovalDocument.author))
        .where(ApprovalDocument.id == doc_id)
    )
    doc = result.scalars().first()
    if not doc:
        raise HTTPException(status_code=404, detail="문서를 찾을 수 없습니다.")
    
    # [HOTFIX] 현재 진행되어야 할 실제 결재 단계(Sequence) 찾기
    pending_steps_res = await db.execute(
        select(ApprovalStep)
        .where(ApprovalStep.document_id == doc_id, ApprovalStep.status == "PENDING")
        .order_by(ApprovalStep.sequence.asc())
    )
    all_pending = pending_steps_res.scalars().all()
    if not all_pending:
        raise HTTPException(status_code=400, detail="이미 결재가 완료된 문서입니다.")
    
    true_current_seq = all_pending[0].sequence
    
    # 문서의 current_sequence가 어긋나 있다면 동기화 (기존 데이터 복구용)
    if doc.current_sequence != true_current_seq:
        print(f"[APPROVAL_FIX] Syncing Doc {doc.id} sequence from {doc.current_sequence} to {true_current_seq}")
        doc.current_sequence = true_current_seq

    # 현재 내 순서의 단계인지 확인
    my_step = next((s for s in all_pending if s.approver_id == current_user.id and s.sequence == true_current_seq), None)
    
    if not my_step:
        raise HTTPException(status_code=403, detail="결재 권한이 없거나 현재 결재 순서가 아닙니다.")

    # 2. 상태 업데이트
    my_step.status = action.status # APPROVED or REJECTED
    my_step.comment = action.comment
    my_step.processed_at = now_kst()
    
    if action.status == "REJECTED":
        doc.status = ApprovalStatus.REJECTED
        doc.rejection_reason = action.comment
        # [Rollback] 근태 기록 및 소모품 대기열 파기
        await db.execute(delete(EmployeeTimeRecord).where(EmployeeTimeRecord.approval_id == doc.id))
        await db.execute(delete(ConsumablePurchaseWait).where(ConsumablePurchaseWait.approval_id == doc.id))
        
        # 연차 동기화 (차감된 것 복구)
        if doc.doc_type in ["VACATION", "EARLY_LEAVE", "LEAVE_REQUEST"]:
            target_years = _extract_doc_years(doc.doc_type, doc.content or {})
            if not target_years and doc.created_at:
                target_years = {doc.created_at.year}
            await db.flush() # Ensure doc status is REJECTED in session
            for target_year in sorted(target_years):
                await sync_annual_leave_usage(db, doc.author_id, target_year)
        
        # 구매발주/외주발주 상태 동기화 (반려 시 롤백)
        if doc.doc_type == "PURCHASE_ORDER" or doc.reference_id:
            await sync_reference_status(db, doc)
            
        # 기안자에게 푸시 알림 (반려)
        from app.utils.push import send_push_notification
        background_tasks.add_task(
            send_push_notification,
            user_id=doc.author_id,
            title="[결재 반려] 기안하신 문서가 반려되었습니다",
            body=f"기안하신 '{doc.title}' 건이 반려되었습니다.",
            url="/approval",
            ttl=43200,
            topic=f"approval-{doc.id}",
            tag=f"approval-{doc.id}",
        )
    else:
        # 다음 단계가 있는지 확인
        next_step_res = await db.execute(
            select(ApprovalStep)
            .where(ApprovalStep.document_id == doc_id, ApprovalStep.sequence == doc.current_sequence + 1)
        )
        next_step = next_step_res.scalars().first()
        
        if next_step:
            doc.current_sequence += 1
            doc.status = ApprovalStatus.IN_PROGRESS
            
            # 🚨 신규 로직: 다음 결재권자 이메일 & 푸시 발송
            next_step_approver_res = await db.execute(
                select(Staff).where(Staff.id == next_step.approver_id)
            )
            next_approver = next_step_approver_res.scalars().first()
            if next_approver:
                if next_approver.email:
                    background_tasks.add_task(
                        send_approval_email,
                        to_email=next_approver.email,
                        doc_title=doc.title,
                        drafter_name=doc.author.name if doc.author else "기안자",
                        reference_id=str(doc.id)
                    )
                # 다음 결재자에게 푸시
                from app.utils.push import send_push_notification
                background_tasks.add_task(
                    send_push_notification,
                    user_id=next_approver.id,
                    title="[결재 요청] 결재 차례입니다",
                    body=f"'{doc.title}' 결재 차례입니다.",
                    url="/approval",
                    ttl=43200,
                    topic=f"approval-{doc.id}",
                    tag=f"approval-{doc.id}",
                )
        else:
            doc.status = ApprovalStatus.COMPLETED
            print(f"[DEBUG] Document {doc.id} completed via process_approval. Type: {doc.doc_type}")
            # [NEW] 회계 담당자 알림
            await notify_accounting_managers(db, doc, background_tasks)
            # 최종 승인 시 처리 (Attendance, Consumables 등)
            if doc.doc_type in ["EARLY_LEAVE", "OVERTIME", "LEAVE_REQUEST"]:
                await create_attendance_record(db, doc)
            elif doc.doc_type == "CONSUMABLES_PURCHASE":
                print(f"[DEBUG] Triggering process_consumables for approved doc {doc.id}")
                await process_consumables(db, doc)
            
            # 구매발주/외주발주 상태 동기화 (최종 승인 시)
            if doc.doc_type == "PURCHASE_ORDER" or doc.reference_id:
                await sync_reference_status(db, doc)
                
            # 기안자에게 푸시 알림 (최종 승인)
            from app.utils.push import send_push_notification
            background_tasks.add_task(
                send_push_notification,
                user_id=doc.author_id,
                title="[결재 완료] 기안하신 문서가 승인되었습니다",
                body=f"기안하신 '{doc.title}' 건이 최종 승인되었습니다.",
                url="/approval",
                ttl=43200,
                topic=f"approval-{doc.id}",
                tag=f"approval-{doc.id}",
            )
            
    await db.commit()

    # SSE 브로드캐스트: 결재 처리(승인/반려/개인) 완료 후 연결된 모든 클라이언트에 알림
    if sse_broadcaster:
        import json
        await sse_broadcaster.broadcast(
            "approval_updated",
            json.dumps({"type": "process", "doc_id": doc_id, "status": str(doc.status)})
        )

    return {"message": "처리되었습니다.", "status": doc.status}

def calculate_ot_details(record_date, start_time_str, end_time_str):
    """
    Calculate hours breakdown for Extension, Night, Holiday, Holiday-Night.
    Night window: 22:00 ~ 06:00
    """
    
    def parse_time_flexible(t_str):
        if not t_str: return None
        for fmt in ("%H:%M", "%H:%M:%S", "%H:%M:%S.%f"):
            try:
                return datetime.strptime(t_str, fmt).time()
            except ValueError:
                continue
        return None

    try:
        # Standardizing times
        start_t = parse_time_flexible(start_time_str)
        end_t = parse_time_flexible(end_time_str)
        
        if not start_t or not end_t: return None
        
        start_dt = datetime.combine(record_date, start_t)
        end_dt = datetime.combine(record_date, end_t)
        if end_dt <= start_dt:
            end_dt += timedelta(days=1)
            
        is_holiday = record_date.weekday() >= 5 # Simplified: Sat=5, Sun=6
        
        total_hours = (end_dt - start_dt).total_seconds() / 3600.0
        details = {
            "hours": total_hours,
            "extension_hours": 0.0,
            "night_hours": 0.0,
            "holiday_hours": 0.0,
            "holiday_night_hours": 0.0
        }
        
        # Iterate in 15-min intervals for simplicity and accuracy
        curr = start_dt
        step = timedelta(minutes=15)
        while curr < end_dt:
            # Check if current time is holiday or not
            # If it crossed midnight, the 'holiday' status might change
            step_is_holiday = curr.date().weekday() >= 5
            
            # Check if night (22:00 - 06:00)
            h = curr.hour
            is_night = (h >= 22 or h < 6)
            
            val = 0.25 # 15 mins
            if step_is_holiday:
                if is_night: details["holiday_night_hours"] += val
                else: details["holiday_hours"] += val
            else:
                if is_night: details["night_hours"] += val
                else: details["extension_hours"] += val
            
            curr += step
            
        return details
    except Exception as e:
        print(f"OT Calculation Error: {e}")
        return None

async def process_consumables(db: AsyncSession, doc: ApprovalDocument):
    """결재 완료된 소모품 신청서를 기반으로 발주 대기 생성 (멱등성 보장)"""
    print(f"[DEBUG] process_consumables called for Doc ID: {doc.id}, Type: {doc.doc_type}")
    try:
        # 이미 해당 결재문서로 생성된 발주대기가 있으면 중복 생성하지 않음
        existing_res = await db.execute(
            select(ConsumablePurchaseWait.id)
            .where(ConsumablePurchaseWait.approval_id == doc.id)
            .limit(1)
        )
        if existing_res.scalar_one_or_none() is not None:
            print(f"[DEBUG] ConsumablePurchaseWait already exists for Doc ID: {doc.id}. Skipping.")
            return

        content = doc.content or {}
        items = content.get("items")
        print(f"[DEBUG] Items in doc {doc.id}: {items}")

        # 만약 과거 데이터라서 문자열(Textarea)로 들어왔다면 무시 (하위 호환)
        if not items or not isinstance(items, list):
            print(f"[DEBUG] No items list found in doc {doc.id}. Skipping.")
            return

        # AsyncSession에서 doc.author 지연 로드 시 MissingGreenlet 방지를 위해 명시적으로 조회
        requester_name = None
        department = (content.get("dept") or "").strip() or None
        if doc.author_id:
            author_res = await db.execute(
                select(Staff)
                .options(selectinload(Staff.dept))
                .where(Staff.id == doc.author_id)
            )
            author = author_res.scalars().first()
            if author:
                requester_name = author.name
                dept_name = (author.dept.name if author.dept else None) or author.department
                if dept_name:
                    department = dept_name

        for item in items:
            # Handle potential non-dict items (legacy or malformed data)
            if not isinstance(item, dict):
                print(f"[DEBUG] Skipping non-dict item in consumables: {item}")
                continue

            name = str(item.get("product_name") or item.get("name") or "").strip()
            qty_val = item.get("quantity", 1)
            try:
                qty = max(1, int(float(qty_val))) if qty_val not in (None, "") else 1
            except (ValueError, TypeError):
                qty = 1
            remarks = str(item.get("remarks") or "").strip() or None
            spec = str(item.get("spec") or "").strip() or None
            manufacturer = str(item.get("manufacturer") or "").strip() or None
            # 신청서 폼에서 직접 입력한 거래처명 사용
            partner_name = str(item.get("partner_name") or item.get("supplier") or "").strip() or None

            if not name:
                print("[DEBUG] Skipping item with no product_name")
                continue

            print(f"[DEBUG] Adding to ConsumablePurchaseWait (No Master Create): {name}, Qty: {qty}, Spec: {spec}")

            # 대기열 등록 (품목 마스터 없이 기안 텍스트 그대로 저장)
            wait_record = ConsumablePurchaseWait(
                approval_id=doc.id,
                product_id=None,
                requested_item_name=name,
                requested_spec=spec,
                requested_manufacturer=manufacturer,
                requested_partner_name=partner_name,
                quantity=qty,
                remarks=remarks,
                requester_name=requester_name,
                department=department,
                status="PENDING"  # Explicitly set
            )
            db.add(wait_record)

        await db.flush()
        print(f"[DEBUG] process_consumables completed for Doc ID: {doc.id}")
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"Error processing consumables: {e}")

async def create_attendance_record(db: AsyncSession, doc: ApprovalDocument):
    """결재 완료된 문서 기반 근태 기록 자동 생성 및 연차 차감"""
    try:
        if doc.doc_type not in ["EARLY_LEAVE", "OVERTIME", "LEAVE_REQUEST", "VACATION"]:
            return

        content = doc.content or {}
        
        if doc.doc_type in ["LEAVE_REQUEST", "VACATION"]:
            start_date_str = content.get("start_date") or content.get("date")
            end_date_str = content.get("end_date") or start_date_str
            if not start_date_str: return
            
            # 🚨 수정: 시간/타임존 찌꺼기가 묻어와도 무조건 YYYY-MM-DD만 파싱하도록 방어
            start_date = date.fromisoformat(str(start_date_str).split('T')[0])
            end_date = date.fromisoformat(str(end_date_str).split('T')[0]) if end_date_str else start_date
            if end_date < start_date:
                end_date = start_date
            v_type = content.get("vacation_type") or content.get("leave_type") or "연차"
            is_half_day = ("반차" in v_type) or (v_type == "반차(Half-day)")

            # 연도별 연차 레코드 업데이트 (연도 경계 휴가는 각 연도에 분할 가산)
            if is_half_day:
                year_allocations = [(start_date.year, 0.5)]
            else:
                year_allocations = [
                    (
                        y,
                        float(_business_days_between(
                            max(start_date, date(y, 1, 1)),
                            min(end_date, date(y, 12, 31)),
                        )),
                    )
                    for y in range(start_date.year, end_date.year + 1)
                ]

            for target_year, applied_days in year_allocations:
                leave_record = await get_or_create_annual_leave(db, doc.author_id, target_year)
                if v_type in ["병가", "SICK"]:
                    leave_record.sick_leave_days += applied_days
                elif v_type in ["경조사", "경조휴가", "EVENT"]:
                    leave_record.event_leave_days += applied_days
                else: # 연차, 반차 등
                    leave_record.used_leave_hours += applied_days * 8.0
            
            # 개별 근태 기록 생성
            curr = start_date
            while curr <= end_date:
                if curr.weekday() < 5:
                    record = EmployeeTimeRecord(
                        staff_id=doc.author_id,
                        record_date=curr,
                        category="HALF_DAY" if "반차" in v_type else ("SICK" if "병가" in v_type else ("EVENT_LEAVE" if "경조" in v_type else "ANNUAL")),
                        content=f"{v_type} ({content.get('half_day_type', '')}) - {content.get('reason', '') or content.get('vacation_reason', '')}",
                        author_id=doc.author_id,
                        status="APPROVED",
                        approval_id=doc.id
                    )
                    db.add(record)
                curr += timedelta(days=1)
                
        elif doc.doc_type == "EARLY_LEAVE":
            date_str = content.get("date")
            if not date_str: return
            # 🚨 수정: 날짜 찌꺼기 방어
            record_date = date.fromisoformat(str(date_str).split('T')[0])
            e_type = content.get("type", content.get("leave_type", "조퇴"))
            
            # 연차 레코드 조회/생성
            leave_record = await get_or_create_annual_leave(db, doc.author_id, record_date.year)
            
            # 시간 계산
            hours = 0.0
            try:
                t1_str = content.get("leave_time") or content.get("time")
                t2_str = content.get("return_time") or content.get("end_time")
                
                if t1_str:
                    def to_minutes(t_s):
                        if not t_s: return 0
                        parts = t_s.split(':')
                        h = int(parts[0])
                        m = int(parts[1]) if len(parts) > 1 else 0
                        return h * 60 + m
                    
                    m1 = to_minutes(t1_str)
                    
                    if t2_str:
                        m2 = to_minutes(t2_str)
                        delta = m2 - m1
                        if delta < 0: delta += 1440
                        hours = round(delta / 60.0, 2)
                    else:
                        comp_res = await db.execute(select(Company))
                        comp = comp_res.scalars().first()
                        work_end_str = "17:30"
                        if comp:
                            if isinstance(comp.work_end_time, str):
                                work_end_str = comp.work_end_time
                            elif comp.work_end_time:
                                work_end_str = comp.work_end_time.strftime("%H:%M")
                        
                        m_end = to_minutes(work_end_str)
                        delta = m_end - m1
                        if delta > 0:
                            hours = round(delta / 60.0, 2)
            except Exception as e:
                print(f"Error calculating duration: {e}")
            
            # [FIX] content.get("hours") is used ONLY as fallback when time-based calculation yields 0
            # Previously this block overwrote the time-calculation, causing 0h deduction when content["hours"] was absent
            if hours <= 0.0:
                raw_hours = content.get("hours", 0)
                try:
                    fallback = float(raw_hours) if raw_hours else 0.0
                    if fallback > 0:
                        hours = fallback
                except (ValueError, TypeError):
                    pass

                
            leave_record.used_leave_hours += hours
            
            from app.models.basics import EmployeeTimeRecord
            record = EmployeeTimeRecord(
                staff_id=doc.author_id,
                record_date=record_date,
                category="EARLY_LEAVE" if "조퇴" in e_type else "OUTING",
                content=f"{e_type}: {t1_str} ~ {t2_str or ''} - {content.get('reason', '') or content.get('leave_reason', '')}",
                author_id=doc.author_id,
                status="APPROVED",
                hours=hours,
                approval_id=doc.id
            )
            db.add(record)
            
        elif doc.doc_type == "OVERTIME":
            date_str = content.get("date")
            if not date_str: return
            record_date = date.fromisoformat(str(date_str).split('T')[0])
            
            start_t = content.get("start_time")
            end_t = content.get("end_time")
            ot_details = calculate_ot_details(record_date, start_t, end_t) if start_t and end_t else None
            
            record = EmployeeTimeRecord(
                staff_id=doc.author_id,
                record_date=record_date,
                category="OVERTIME",
                content=f"특근: {start_t} ~ {end_t} - {content.get('reason', '')}",
                author_id=doc.author_id,
                status="APPROVED",
                approval_id=doc.id
            )
            
            if ot_details:
                record.hours = ot_details["hours"]
                record.extension_hours = ot_details["extension_hours"]
                record.night_hours = ot_details["night_hours"]
                record.holiday_hours = ot_details["holiday_hours"]
                record.holiday_night_hours = ot_details["holiday_night_hours"]
                
            db.add(record)
            
        await db.flush()
    except Exception as e:
        # 에러 로그를 명확히 남겨서 추적 가능하게 함
        import logging
        logging.error(f"[ATTENDANCE ERROR] Failed to create attendance for Doc {doc.id}: {str(e)}")

async def is_editable(doc: ApprovalDocument, user: Staff = None) -> bool:
    """문서가 수정/삭제 가능한 상태인지 확인 (PENDING, REJECTED 또는 자동 승인만 된 IN_PROGRESS)"""
    if not doc:
        return False
        
    if user and user.user_type == "ADMIN":
        return True
        
    # [보안 강화] '진행 중'이거나 '완료'된 문서는 수정 불가 (사용자 요구사항 반영)
    if doc.status in [ApprovalStatus.IN_PROGRESS, ApprovalStatus.COMPLETED]:
        # '진행 중'인 경우 중, 지금까지 완료된 모든 단계가 '자동 승인'인 경우만 예외적으로 허용 (기안 직후 상태)
        # 하지만 요구사항에 따라 더 보수적으로 'PENDING'과 'REJECTED'(재기안용)만 허용하는 것이 안전함.
        for step in doc.steps:
            if step.status == "APPROVED" and "자동 승인" not in (step.comment or ""):
                return False
                
    # [사용자 요구사항] 결제가 완료되기 전에는 수정이 가능하도록 변경
    if doc.status in [ApprovalStatus.PENDING, ApprovalStatus.REJECTED, ApprovalStatus.IN_PROGRESS]:
        return True
    
    return False

async def notify_accounting_managers(db: AsyncSession, doc: ApprovalDocument, background_tasks: BackgroundTasks):
    try:
        # 회계 담당자(is_accounting=True)이면서 활성 상태인 사원 조회
        from app.api.deps import ensure_staff_columns
        managers = []
        for _ in range(15):
            try:
                stmt = select(Staff).where(Staff.is_accounting == True, Staff.is_active == True)
                res = await db.execute(stmt)
                managers = res.scalars().all()
                break
            except Exception as e:
                error_str = str(e).lower()
                # [PG FIX] If transaction is aborted, rollback and retry
                if "current transaction is aborted" in error_str or "infailedsqltransactionerror" in error_str:
                    await db.rollback()
                    continue

                if not await ensure_staff_columns(db, e):
                    logger.error(f"[NOTIFY] Database error retrieving accounting managers: {e}")
                    return # Exit if we can't fix it
        
        if not managers:
            logger.info(f"[NOTIFY] 회계 담당자가 지정되지 않아 알림을 건너뜁니다. (Doc ID: {doc.id})")
            return

        # 기안자 정보 확인
        drafter_name = "기안자"
        if doc.author:
            drafter_name = doc.author.name
        else:
             author_res = await db.get(Staff, doc.author_id)
             if author_res:
                 drafter_name = author_res.name

        for manager in managers:
            if manager.email:
                background_tasks.add_task(
                    send_accounting_completion_email,
                    to_email=manager.email,
                    doc_title=doc.title,
                    drafter_name=drafter_name,
                    doc_id=doc.id
                )
                logger.info(f"[NOTIFY] 회계 담당자({manager.name})에게 완료 알림 메일 등록 (Doc ID: {doc.id})")
    except Exception as e:
        logger.error(f"[NOTIFY ERROR] 회계 담당자 알림 실패: {str(e)}")

async def sync_attachments_to_reference(db: AsyncSession, doc: ApprovalDocument):
    """결재 문서의 첨부파일을 연동된 원본 객체(PO/OO)의 attachment_file 필드에 동기화 (1:N 대응)"""
    if not doc.reference_id or not doc.reference_type:
        return

    # 최신 첨부파일 리스트 준비 (JSON 배열 형태)
    attachments_json = []
    if doc.attachments:
        attachments_json = [{"name": a.filename, "url": a.url} for a in doc.attachments]
    
    try:
        if doc.reference_type == "PURCHASE":
            stmt = select(PurchaseOrder).where(PurchaseOrder.id == doc.reference_id)
            res = await db.execute(stmt)
            order = res.scalars().first()
            if order:
                import json
                # 기존 파일과 합치거나 덮어쓰기 (결재 시점의 파일이 최종본이 되도록 덮어쓰기 권장)
                order.attachment_file = json.dumps(attachments_json, ensure_ascii=False)
                from sqlalchemy.orm.attributes import flag_modified
                flag_modified(order, "attachment_file")
                print(f"[DEBUG] Synced {len(attachments_json)} attachments to PurchaseOrder {order.id}")
        
        elif doc.reference_type == "OUTSOURCING":
            stmt = select(OutsourcingOrder).where(OutsourcingOrder.id == doc.reference_id)
            res = await db.execute(stmt)
            order = res.scalars().first()
            if order:
                import json
                order.attachment_file = json.dumps(attachments_json, ensure_ascii=False)
                from sqlalchemy.orm.attributes import flag_modified
                flag_modified(order, "attachment_file")
                print(f"[DEBUG] Synced {len(attachments_json)} attachments to OutsourcingOrder {order.id}")

        await db.flush()
    except Exception as e:
        print(f"[ERROR] sync_attachments_to_reference failed: {e}")

@router.put("/documents/{doc_id}", response_model=ApprovalDocumentResponse)
async def update_document(
    doc_id: int,
    doc_in: ApprovalDocumentCreate,
    background_tasks: BackgroundTasks,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
):
    try:
        logger.info(f"[APPROVAL] Updating document {doc_id} by user {current_user.id}")
        
        result = await db.execute(select(ApprovalDocument).where(ApprovalDocument.id == doc_id))
        doc = result.scalars().first()
        if not doc:
            raise HTTPException(status_code=404, detail="문서를 찾을 수 없습니다.")
        
        if doc.author_id != current_user.id and current_user.user_type != "ADMIN":
            raise HTTPException(status_code=403, detail="수정 권한이 없습니다.")
    
        # 관계형 데이터 로드 (is_editable에서 필요)
        result = await db.execute(
            select(ApprovalDocument)
            .options(selectinload(ApprovalDocument.steps), selectinload(ApprovalDocument.author))
            .where(ApprovalDocument.id == doc_id)
        )
        doc = result.scalars().first()
        
        if not await is_editable(doc, current_user):
            raise HTTPException(status_code=400, detail="결재가 이미 진행되어 수정할 수 없습니다.")

        await _validate_attendance_time_rules(db, doc.doc_type, doc_in.content or {})

        old_content = dict(doc.content or {})
        doc.title = doc_in.title
        doc.content = doc_in.content
        doc.attachment_file = doc_in.attachment_file

        # 2. Duplicate Check for Attendance (update version)
        from datetime import datetime, timedelta
        if doc.doc_type in ["LEAVE_REQUEST", "EARLY_LEAVE", "OVERTIME", "VACATION"]:
            # doc_in.doc_type may not be correctly passed on PUT sometimes, use doc.doc_type
            content = doc_in.content or {}
            target_dates_set = set()

            if doc.doc_type in ["LEAVE_REQUEST", "VACATION"]:
                s_date_str = content.get("start_date")
                e_date_str = content.get("end_date") or s_date_str
                if s_date_str and e_date_str:
                    try:
                        s_dt = datetime.strptime(s_date_str[:10], "%Y-%m-%d").date()
                        e_dt = datetime.strptime(e_date_str[:10], "%Y-%m-%d").date()
                        curr = s_dt
                        while curr <= e_dt:
                            target_dates_set.add(curr.strftime("%Y-%m-%d"))
                            curr += timedelta(days=1)
                    except ValueError:
                        pass
            else:
                t_date = content.get("date")
                if t_date: 
                    target_dates_set.add(t_date[:10])
            
            if target_dates_set:
                recent_limit = now_kst() - timedelta(days=60)
                stmt = select(ApprovalDocument).where(
                    ApprovalDocument.id != doc.id,  # Exclude self
                    ApprovalDocument.author_id == current_user.id,
                    ApprovalDocument.doc_type.in_(["VACATION", "LEAVE_REQUEST", "EARLY_LEAVE", "OVERTIME"]),
                    ApprovalDocument.status.notin_([ApprovalStatus.REJECTED, ApprovalStatus.CANCELLED]),
                    ApprovalDocument.deleted_at.is_(None),
                    ApprovalDocument.created_at >= recent_limit
                )
                result = await db.execute(stmt)
                existing_docs = result.scalars().all()
                
                for edoc in existing_docs:
                    ec = edoc.content or {}
                    edoc_dates = set()
                    
                    if edoc.doc_type in ["VACATION", "LEAVE_REQUEST"]:
                        es_str = ec.get("start_date")
                        ee_str = ec.get("end_date") or es_str
                        if es_str and ee_str:
                            try:
                                es_dt = datetime.strptime(es_str[:10], "%Y-%m-%d").date()
                                ee_dt = datetime.strptime(ee_str[:10], "%Y-%m-%d").date()
                                curr = es_dt
                                while curr <= ee_dt:
                                    edoc_dates.add(curr.strftime("%Y-%m-%d"))
                                    curr += timedelta(days=1)
                            except ValueError:
                                pass
                    else:
                        et_date = ec.get("date")
                        if et_date:
                            edoc_dates.add(et_date[:10])
                    
                    if target_dates_set.intersection(edoc_dates):
                        raise HTTPException(status_code=400, detail="해당 일자(들)에 이미 작성된/제출된 다른 근태 내역이 겹칩니다. 다른 날짜를 선택해 주세요.")
        
        # Update attachments
        if doc_in.attachments_to_add is not None:
            # For simplicity, we replace attachments if provided
            await db.execute(delete(ApprovalAttachment).where(ApprovalAttachment.document_id == doc_id))
            for att in doc_in.attachments_to_add:
                db_att = ApprovalAttachment(
                    document_id=doc_id,
                    filename=att.filename,
                    url=att.url
                )
                db.add(db_att)
        
        # [NEW] 원본 데이터(PO/OO)와 첨부파일 동기화
        await db.flush()
        await db.refresh(doc, ["attachments"])
        await sync_attachments_to_reference(db, doc)
    
        # 수정 시 상태가 반려였다면 대기로 변경하고 결재 단계 초기화 가능
        # ADMIN이 수정하는 경우 상태를 유지하거나 필요시 변경함
        was_completed = doc.status == ApprovalStatus.COMPLETED
    
        # [FIX] 반려된 상태에서 수정하는 경우 무조건 상태 초기화 (관리자도 재청구 가능해야 함)
        is_rejected = doc.status == ApprovalStatus.REJECTED
        should_reset_status = (current_user.user_type != "ADMIN") or is_rejected
    
        if should_reset_status:
            # 기존 결재 단계를 먼저 조회 (재생성 전 검증 및 보존용)
            existing_steps_res = await db.execute(
                select(ApprovalStep)
                .options(selectinload(ApprovalStep.approver))
                .where(ApprovalStep.document_id == doc_id)
                .order_by(ApprovalStep.sequence)
            )
            existing_steps = list(existing_steps_res.scalars().all())

            lines_to_process = []
            if doc_in.custom_approvers:
                for ca in doc_in.custom_approvers:
                    s_res = await db.execute(select(Staff).where(Staff.id == ca.staff_id))
                    target_s = s_res.scalars().first()
                    if target_s:
                        lines_to_process.append({"approver_id": ca.staff_id, "sequence": ca.sequence, "role": target_s.role})
            else:
                author_staff = current_user
                if doc.author_id and doc.author_id != current_user.id:
                    author_res = await db.execute(select(Staff).where(Staff.id == doc.author_id))
                    fetched_author = author_res.scalars().first()
                    if fetched_author:
                        author_staff = fetched_author

                lines = await _resolve_default_approval_lines(
                    db, doc_type=doc.doc_type, staff=author_staff
                )
                for line in lines:
                    if line.approver:
                        lines_to_process.append({"approver_id": line.approver_id, "sequence": line.sequence, "role": line.approver.role})
                    else:
                        logger.warning(f"[APPROVAL] update_document: ApprovalLine ID {line.id} has no approver")

            # 템플릿/커스텀 결재선이 비어 있으면 기존 유효 결재선 유지
            if not lines_to_process and existing_steps:
                lines_to_process = [
                    {"approver_id": s.approver_id, "sequence": s.sequence, "role": s.approver.role}
                    for s in existing_steps
                    if s.approver
                ]

            if not lines_to_process:
                raise HTTPException(
                    status_code=400,
                    detail="결재선이 설정되지 않아 문서를 제출할 수 없습니다. 결재자를 직접 지정하거나 관리자에게 결재선 설정을 요청해 주세요."
                )

            doc.status = ApprovalStatus.PENDING
            doc.rejection_reason = None

            # Delete existing steps only after verifying replacement lines are non-empty
            await db.execute(delete(ApprovalStep).where(ApprovalStep.document_id == doc_id))
            
            author_rank = get_staff_rank(current_user.role)
            # [FIX] 하드코딩된 1 대신 결재선의 최소 순번부터 시작하도록 수정 (순번 어긋남 방지)
            current_seq = min([l["sequence"] for l in lines_to_process]) if lines_to_process else 1
            all_auto_approved = True
            
            if lines_to_process:
                for lp in lines_to_process:
                    approver_role = lp.get("role", "")
                    approver_rank = get_staff_rank(approver_role)
                    is_auto = (lp["approver_id"] == current_user.id) or (author_rank >= approver_rank)
                    
                    step = ApprovalStep(
                        document_id=doc.id,
                        approver_id=lp["approver_id"],
                        sequence=lp["sequence"],
                        status="APPROVED" if is_auto else "PENDING",
                        processed_at=now_kst() if is_auto else None,
                        comment="기안자 자동 승인" if (lp["approver_id"] == current_user.id) else ("기안자 직급에 따른 자동 승인" if is_auto else None)
                    )
                    db.add(step)
                    
                    if is_auto:
                        if current_seq == lp["sequence"]:
                            current_seq += 1
                    else:
                        all_auto_approved = False
            else:
                all_auto_approved = False

            doc.current_sequence = current_seq
            if all_auto_approved:
                doc.status = ApprovalStatus.COMPLETED
                print(f"[DEBUG] Document {doc.id} auto-completed after update. Type: {doc.doc_type}")
                # [NEW] 회계 담당자 알림
                await notify_accounting_managers(db, doc, background_tasks)
                if doc.doc_type in ["VACATION", "EARLY_LEAVE", "OVERTIME", "LEAVE_REQUEST"]:
                    await create_attendance_record(db, doc)
                elif doc.doc_type in ["SUPPLIES", "CONSUMABLES_PURCHASE"]:
                    print(f"[DEBUG] Triggering process_consumables for updated/auto-approved doc {doc.id}")
                    await process_consumables(db, doc)
            elif current_seq > 1:
                doc.status = ApprovalStatus.IN_PROGRESS
            else:
                doc.status = ApprovalStatus.PENDING
        else:
            # ADMIN: status is preserved, but sync records if completed
            if was_completed:
                if doc.doc_type in ["VACATION", "EARLY_LEAVE", "OVERTIME", "LEAVE_REQUEST"]:
                    await db.execute(delete(EmployeeTimeRecord).where(EmployeeTimeRecord.approval_id == doc.id))
                    await create_attendance_record(db, doc)
                    if doc.doc_type in ["VACATION", "EARLY_LEAVE", "LEAVE_REQUEST"]:
                        affected_years = _extract_doc_years(doc.doc_type, old_content) | _extract_doc_years(doc.doc_type, doc.content or {})
                        if not affected_years and doc.created_at:
                            affected_years = {doc.created_at.year}
                        await db.flush()
                        for target_year in sorted(affected_years):
                            await sync_annual_leave_usage(db, doc.author_id, target_year)
                elif doc.doc_type in ["SUPPLIES", "CONSUMABLES_PURCHASE"]:
                    await process_consumables(db, doc)
    
        # 🚨 추가 로직: 업데이트 후 결재 대기/진행 중인 경우 다음 결재권자에게 이메일 & 푸시 발송
        if should_reset_status and doc.status in [ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]:
            next_step_res = await db.execute(
                select(ApprovalStep)
                .options(selectinload(ApprovalStep.approver))
                .where(
                    ApprovalStep.document_id == doc.id,
                    ApprovalStep.status == "PENDING"
                ).order_by(ApprovalStep.sequence.asc())
            )
            next_step = next_step_res.scalars().first()
            if next_step and getattr(next_step, "approver", None):
                approver_email = next_step.approver.email
                if approver_email:
                    background_tasks.add_task(
                        send_approval_email,
                        to_email=approver_email,
                        doc_title=doc.title,
                        drafter_name=current_user.name,
                        reference_id=str(doc.id)
                    )
                # 푸시 알림 발송
                from app.utils.push import send_push_notification
                background_tasks.add_task(
                    send_push_notification,
                    user_id=next_step.approver_id,
                    title="[결재 요청] 새로운 문서가 도착했습니다",
                    body=f"{current_user.name}님이 기안한 '{doc.title}' 건이 도착했습니다.",
                    url="/approval",
                    ttl=43200,
                    topic=f"approval-{doc.id}",
                    tag=f"approval-{doc.id}",
                )

        await db.commit()

    except HTTPException:
        await db.rollback()
        raise
    except Exception as e:
        error_msg = traceback.format_exc()
        logger.error(f"[APPROVAL_ERROR] Failed to update document: {error_msg}")
        await db.rollback()
        detail_msg = f"결재 문서 수정 중 서버 오류 발생: {str(e)}"
        if "id" in str(e).lower() and "null" in str(e).lower():
            detail_msg = "결재선 데이터(결재자 ID)가 올바르지 않거나 누락되었습니다."
        raise HTTPException(status_code=400, detail=detail_msg)
    
    # 다시 조회 (관계형 객체 로드)
    result = await db.execute(
        select(ApprovalDocument)
        .options(
            selectinload(ApprovalDocument.author),
            selectinload(ApprovalDocument.steps).selectinload(ApprovalStep.approver),
            selectinload(ApprovalDocument.attachments)
        )
        .where(ApprovalDocument.id == doc_id)
    )
    return result.scalars().first()

@router.delete("/documents/{doc_id}")
async def delete_document(
    doc_id: int,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
):
    """문서 삭제 (작성자이며 대기/반려 상태일 때만 가능)"""
    result = await db.execute(select(ApprovalDocument).where(ApprovalDocument.id == doc_id))
    doc = result.scalars().first()
    if not doc:
        raise HTTPException(status_code=404, detail="문서를 찾을 수 없습니다.")
    
    if doc.author_id != current_user.id and current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="삭제 권한이 없습니다.")
    
    # 관계형 데이터 로드 (is_editable에서 필요)
    result = await db.execute(
        select(ApprovalDocument)
        .options(selectinload(ApprovalDocument.steps))
        .where(ApprovalDocument.id == doc_id)
    )
    doc = result.scalars().first()
    
    if not await is_editable(doc, current_user):
        raise HTTPException(status_code=400, detail="결재가 이미 진행되어 삭제할 수 없습니다.")
    
    # 소모품 신청 기안(SUPPLIES 레거시 + CONSUMABLES_PURCHASE)인 경우의 비즈니스 로직 처리
    if doc.doc_type in ["SUPPLIES", "CONSUMABLES_PURCHASE"]:
        from app.models.purchasing import ConsumablePurchaseWait, PurchaseOrder, PurchaseOrderItem, PurchaseStatus
        
        # 1. 연결된 소모품 발주 대기 데이터 조회
        stmt = select(ConsumablePurchaseWait).where(ConsumablePurchaseWait.approval_id == doc_id)
        res = await db.execute(stmt)
        waits = res.scalars().all()
        wait_ids = [w.id for w in waits]
        
        # 2. 발주 진행 여부 확인 (PENDING이 아닌 항목이 있는지)
        has_active_order = any(w.status != "PENDING" for w in waits)
        
        if not has_active_order:
            # 2-1. 전부 대기 상태인 경우: 자식 데이터부터 강제 연쇄 삭제 (고아 데이터 방지)
            if waits:
                await db.execute(delete(ConsumablePurchaseWait).where(ConsumablePurchaseWait.approval_id == doc_id))
            # Bug 3 Fix: Use Soft Delete
            doc.deleted_at = now_kst()
            
            # Trigger leave sync if relevant
            if doc.doc_type in ["VACATION", "EARLY_LEAVE"]:
                await sync_annual_leave_usage(db, doc.author_id, doc.created_at.year)
                
            await db.commit()
            return {"message": "기안이 삭제되었으며, 연관된 발주 대기 항목도 모두 정리되었습니다."}
        else:
            # 2-2. 이미 발주가 진행된 경우: 삭제 대신 '취소(CANCELLED)' 상태로 전환 (비즈니스 우회 로직)
            doc.status = ApprovalStatus.CANCELLED
            
            # 연결된 발주 대기 항목들도 모두 취소 처리
            for w in waits:
                w.status = "CANCELLED"
            
            # 발주서(PurchaseOrder)가 생성되어 있다면 해당 발주서도 취소 검토
            if wait_ids:
                po_stmt = select(PurchaseOrder).join(PurchaseOrderItem).where(
                    PurchaseOrderItem.consumable_purchase_wait_id.in_(wait_ids)
                )
                po_res = await db.execute(po_stmt)
                linked_pos = po_res.scalars().all()
                for po in linked_pos:
                    # 입고가 이미 완료된 건이 아니라면 취소 상태로 변경
                    if po.status not in [PurchaseStatus.COMPLETED, PurchaseStatus.PARTIAL]:
                        po.status = PurchaseStatus.CANCELED
            
            await db.commit()
            return {"message": "이미 발주가 진행된 항목이 있어 삭제 대신 기안과 발주 상태를 '취소'로 변경했습니다."}

    # 일반 문서(휴가 등)의 경우 Soft Delete 처리 및 연계 기록 삭제
    doc.deleted_at = now_kst()
    
    # [Fix] 전자결재 문서와 연계된 Attendance 기록 물리적 삭제 (찌꺼기 제거)
    # EmployeeTimeRecord is imported at top of file from app.models.basics
    if doc.doc_type in ["VACATION", "LEAVE_REQUEST", "EARLY_LEAVE", "OVERTIME"]:
        await db.execute(delete(EmployeeTimeRecord).where(EmployeeTimeRecord.approval_id == doc_id))
        print(f"Deleted related EmployeeTimeRecord entries for document {doc_id}")

    await db.commit()
    
    # [Fix] 잔여 연차 동기화 (commit 직후 호출)
    if doc.doc_type in ["VACATION", "LEAVE_REQUEST", "EARLY_LEAVE"]:
        target_years = _extract_doc_years(doc.doc_type, doc.content or {})
        if not target_years and doc.created_at:
            target_years = {doc.created_at.year}
        for target_year in sorted(target_years):
            await sync_annual_leave_usage(db, doc.author_id, target_year)
        
    return {"message": "삭제되었습니다."}
async def sync_reference_status(db: AsyncSession, doc: ApprovalDocument):
    """
    결재 문서의 상태 변화를 연동된 기존 업무 DB(구매/외주/소모품)에 동기화.
    - COMPLETED: PENDING -> ORDERED
    - REJECTED: ORDERED -> PENDING (또는 반려 상태 유지)
    """
    if not doc.reference_id or not doc.reference_type:
        return
    
    print(f"[DEBUG] sync_reference_status called for Doc {doc.id}, Ref: {doc.reference_type} {doc.reference_id}, Status: {doc.status}")
    
    try:
        if doc.reference_type == "PURCHASE":
            stmt = select(PurchaseOrder).where(PurchaseOrder.id == doc.reference_id)
            res = await db.execute(stmt)
            order = res.scalars().first()
            if order:
                if doc.status == ApprovalStatus.COMPLETED:
                    order.status = PurchaseStatus.ORDERED
                    print(f"[DEBUG] PurchaseOrder {order.id} status updated to ORDERED")
                elif doc.status == ApprovalStatus.REJECTED:
                    order.status = PurchaseStatus.PENDING
                    print(f"[DEBUG] PurchaseOrder {order.id} status rolled back to PENDING (Rejected)")
        
        elif doc.reference_type == "OUTSOURCING":
            stmt = select(OutsourcingOrder).where(OutsourcingOrder.id == doc.reference_id)
            res = await db.execute(stmt)
            order = res.scalars().first()
            if order:
                if doc.status == ApprovalStatus.COMPLETED:
                    order.status = OutsourcingStatus.ORDERED
                    print(f"[DEBUG] OutsourcingOrder {order.id} status updated to ORDERED")
                elif doc.status == ApprovalStatus.REJECTED:
                    order.status = OutsourcingStatus.PENDING
                    print(f"[DEBUG] OutsourcingOrder {order.id} status rolled back to PENDING (Rejected)")

        await db.flush()
    except Exception as e:
        print(f"Error in sync_reference_status: {e}")
