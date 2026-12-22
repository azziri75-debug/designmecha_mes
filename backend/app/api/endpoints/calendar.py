import asyncio
import calendar as py_calendar
from datetime import date, timedelta
from typing import List, Optional, Dict, Any

import holidays
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import or_, func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload, noload
from sqlalchemy.orm.attributes import flag_modified

from app.api import deps
from app.core.timezone import now_kst
from app.models.approval import ApprovalDocument, ApprovalStatus
from app.models.basics import (
    Staff,
    Partner,
    EmployeeTimeRecord,
    CommonDutyConfig,
    CommonDutySchedule,
)
from app.models.calendar import CalendarEvent, DeliverySchedule
from app.models.inventory import StockProduction, StockProductionOrder
from app.models.product import Product
from app.models.production import ProductionPlan, ProductionPlanItem, ProductionStatus
from app.models.purchasing import (
    PurchaseOrder,
    PurchaseOrderItem,
    PurchaseStatus,
    OutsourcingOrder,
    OutsourcingOrderItem,
    OutsourcingStatus,
)
from app.models.sales import SalesOrder, SalesOrderItem, OrderStatus

router = APIRouter()

_kr_holidays_cache: Dict[int, Any] = {}

EVENT_CATEGORY_META = {
    "MEETING": {"label": "회의", "color": "#3b82f6"},
    "BUSINESS_TRIP": {"label": "출장", "color": "#6366f1"},
    "TRAINING": {"label": "교육", "color": "#06b6d4"},
    "VISITOR": {"label": "외부방문", "color": "#ec4899"},
    "OTHER": {"label": "기타", "color": "#64748b"},
}

LEAVE_CATEGORY_LABELS = {
    "ANNUAL": "연차",
    "HALF_DAY": "반차",
    "SICK": "병가",
    "EARLY_LEAVE": "조퇴",
    "OUTING": "외출",
    "EVENT_LEAVE": "경조휴가",
    "OVERTIME": "야근/특근",
    "SPECIAL": "특근/기타",
    "VACATION": "휴가",
    "휴가": "휴가",
    "연차": "연차",
    "반차": "반차",
    "오전반차": "오전반차",
    "오후반차": "오후반차",
    "병가": "병가",
    "조퇴": "조퇴",
    "외출": "외출",
    "경조휴가": "경조휴가",
    "경조사": "경조휴가",
    "야근": "야근/특근",
    "특근": "특근/기타",
}

LEAVE_DISPLAY_CATS = list(LEAVE_CATEGORY_LABELS.keys())
LEAVE_RED_CATS = {
    "ANNUAL", "HALF_DAY", "SICK", "EVENT_LEAVE", "VACATION",
    "휴가", "연차", "반차", "오전반차", "오후반차", "병가", "경조휴가", "경조사",
}


def _resolve_leave_label(cnt: Dict[str, Any]) -> str:
    raw = str(cnt.get("vacation_type") or cnt.get("leave_type") or "휴가").strip()
    if "반차" in raw:
        hd = str(cnt.get("half_day_type") or "").strip()
        if "오전" in hd or "오전" in raw:
            return "오전반차"
        if "오후" in hd or "오후" in raw:
            return "오후반차"
        return "반차"
    return raw or "휴가"


def _get_holidays_in_range(start_dt: date, end_dt: date) -> Dict[str, str]:
    years = range(start_dt.year, end_dt.year + 1)
    result: Dict[str, str] = {}
    for yr in years:
        if yr not in _kr_holidays_cache:
            _kr_holidays_cache[yr] = holidays.KR(years=yr)
        for dt, name in _kr_holidays_cache[yr].items():
            if start_dt <= dt <= end_dt:
                result[dt.isoformat()] = name
    return result


def _is_calendar_admin(user: Staff) -> bool:
    return (getattr(user, "user_type", None) == "ADMIN") or bool(getattr(user, "is_sysadmin", False))


def _require_calendar_admin(current_user: Staff) -> None:
    if not _is_calendar_admin(current_user):
        raise HTTPException(status_code=403, detail="일정 등록 및 수정은 관리자만 가능합니다.")


async def _resolve_creator(db: AsyncSession, current_user: Staff):
    uid = getattr(current_user, "id", None)
    uname = getattr(current_user, "name", None) or "관리자"
    if not uid:
        return None, uname
    exists = (await db.execute(select(Staff.id).where(Staff.id == uid))).scalar_one_or_none()
    return (uid if exists is not None else None), uname


def _safe_parse_date(val: Any) -> Optional[date]:
    if not val:
        return None
    if isinstance(val, date):
        return val
    try:
        return date.fromisoformat(str(val).split("T")[0].strip())
    except Exception:
        return None


NOTIFY_MODES = {"NONE", "ON_DAY", "DAILY_UNTIL"}


def _normalize_notify_mode(val: Any) -> str:
    mode = str(val or "NONE").strip().upper()
    return mode if mode in NOTIFY_MODES else "NONE"


def _normalize_hhmm(val: Any, default: str = "08:30") -> str:
    raw = str(val or default).strip()
    parts = raw.split(":")
    try:
        h = int(parts[0])
        m = int(parts[1]) if len(parts) > 1 else 0
        if 0 <= h <= 23 and 0 <= m <= 59:
            return f"{h:02d}:{m:02d}"
    except (ValueError, IndexError):
        pass
    return default


def _safe_int_ids(raw_list: Any) -> List[int]:
    out: List[int] = []
    for item in (raw_list or []):
        try:
            out.append(int(item))
        except (TypeError, ValueError):
            continue
    return out


async def _broadcast_calendar_updated() -> None:
    try:
        from app.main import sse_broadcaster
        await sse_broadcaster.broadcast("calendar_updated", "{}")
    except Exception:
        pass


def _trigger_calendar_push_check() -> None:
    try:
        from app.core.scheduler import check_calendar_events_and_notify
        asyncio.create_task(check_calendar_events_and_notify())
    except Exception:
        pass


# --- Pydantic Schemas ---

class CalendarEventCreate(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    category: str = "MEETING"
    start_date: date
    end_date: Optional[date] = None
    is_all_day: bool = True
    start_time: Optional[str] = None
    end_time: Optional[str] = None
    location: Optional[str] = None
    description: Optional[str] = None
    participant_ids: List[int] = Field(default_factory=list)
    is_all_staff: bool = False
    recurrence_type: str = "NONE"  # NONE, WEEKLY, MONTHLY, YEARLY
    recurrence_weekdays: List[int] = Field(default_factory=list)
    recurrence_day: Optional[int] = None
    recurrence_end_date: Optional[date] = None
    notify_mode: str = "NONE"  # NONE, ON_DAY, DAILY_UNTIL
    notify_time: Optional[str] = "08:30"


class CalendarEventUpdate(BaseModel):
    title: Optional[str] = None
    category: Optional[str] = None
    start_date: Optional[date] = None
    end_date: Optional[date] = None
    is_all_day: Optional[bool] = None
    start_time: Optional[str] = None
    end_time: Optional[str] = None
    location: Optional[str] = None
    description: Optional[str] = None
    participant_ids: Optional[List[int]] = None
    is_all_staff: Optional[bool] = None
    recurrence_type: Optional[str] = None
    recurrence_weekdays: Optional[List[int]] = None
    recurrence_day: Optional[int] = None
    recurrence_end_date: Optional[date] = None
    excluded_dates: Optional[List[str]] = None
    notify_mode: Optional[str] = None
    notify_time: Optional[str] = None


class DeliveryScheduleItemIn(BaseModel):
    order_id: int
    order_item_id: Optional[int] = None
    planned_date: date
    planned_quantity: int = Field(0, ge=0)
    note: Optional[str] = None


class DeliveryScheduleBatchCreate(BaseModel):
    items: List[DeliveryScheduleItemIn] = Field(..., min_length=1)


class DeliveryScheduleUpdate(BaseModel):
    planned_date: Optional[date] = None
    planned_quantity: Optional[int] = Field(None, ge=0)
    note: Optional[str] = None
    status: Optional[str] = None


def _expand_event_occurrences(
    ev: CalendarEvent,
    grid_start: date,
    grid_end: date,
) -> List[date]:
    excluded = set(ev.excluded_dates or [])
    rec_type = (ev.recurrence_type or "NONE").upper()
    s_dt = ev.start_date
    e_dt = ev.end_date or s_dt
    if e_dt < s_dt:
        e_dt = s_dt

    dates_out: List[date] = []
    if rec_type == "NONE":
        cur = max(s_dt, grid_start)
        last = min(e_dt, grid_end)
        while cur <= last:
            if cur.isoformat() not in excluded:
                dates_out.append(cur)
            cur += timedelta(days=1)
        return dates_out

    rec_start = max(s_dt, grid_start)
    rec_end = min(ev.recurrence_end_date, grid_end) if ev.recurrence_end_date else grid_end
    if rec_end < rec_start:
        return []

    if rec_type == "WEEKLY":
        w_set = set(int(w) for w in (ev.recurrence_weekdays or []))
        if not w_set:
            w_set = {s_dt.weekday()}
        cur = rec_start
        while cur <= rec_end:
            if cur.weekday() in w_set and cur.isoformat() not in excluded:
                dates_out.append(cur)
            cur += timedelta(days=1)
    elif rec_type == "MONTHLY":
        target_day = ev.recurrence_day if ev.recurrence_day is not None else s_dt.day
        cur_ym = (rec_start.year, rec_start.month)
        end_ym = (rec_end.year, rec_end.month)
        y, m = cur_ym
        while (y, m) <= end_ym:
            _, last_day = py_calendar.monthrange(y, m)
            d_num = last_day if (target_day == -1 or target_day > last_day) else max(1, target_day)
            cand = date(y, m, d_num)
            if rec_start <= cand <= rec_end and cand.isoformat() not in excluded:
                dates_out.append(cand)
            if m == 12:
                y, m = y + 1, 1
            else:
                m += 1
    elif rec_type == "YEARLY":
        t_m, t_d = s_dt.month, s_dt.day
        for yr in range(rec_start.year, rec_end.year + 1):
            _, last_day = py_calendar.monthrange(yr, t_m)
            cand = date(yr, t_m, min(t_d, last_day))
            if rec_start <= cand <= rec_end and cand.isoformat() not in excluded:
                dates_out.append(cand)
    return dates_out


def resolve_event_alert_for_date(ev: CalendarEvent, target_date: date) -> Optional[Dict[str, Any]]:
    """
    주어진 날짜(target_date)에 해당 일정의 알림을 표시/발송해야 하는지 판별합니다.
    반환: {"occurrence_date": date, "d_day": int, "is_event_day": bool} 또는 None
    """
    mode = _normalize_notify_mode(getattr(ev, "notify_mode", "NONE"))
    if mode == "NONE":
        return None

    rec_type = (ev.recurrence_type or "NONE").upper()
    if mode == "ON_DAY":
        occs = _expand_event_occurrences(ev, target_date, target_date)
        if not occs:
            return None
        return {
            "occurrence_date": occs[0],
            "d_day": 0,
            "is_event_day": True,
        }

    # DAILY_UNTIL: 등록일(created_at.date)부터 당일(종료일/다음 발생일)까지 매일
    created_date = ev.created_at.date() if getattr(ev, "created_at", None) else ev.start_date
    active_start = min(created_date, ev.start_date)
    if target_date < active_start:
        return None

    if rec_type == "NONE":
        end_dt = ev.end_date or ev.start_date
        if end_dt < ev.start_date:
            end_dt = ev.start_date
        if target_date > end_dt:
            return None
        if target_date.isoformat() in set(ev.excluded_dates or []):
            return None
        if target_date >= ev.start_date:
            return {
                "occurrence_date": target_date,
                "d_day": 0,
                "is_event_day": True,
            }
        return {
            "occurrence_date": ev.start_date,
            "d_day": (ev.start_date - target_date).days,
            "is_event_day": False,
        }

    # 반복 일정인 경우: 등록일 이후 다음 예정 발생일까지 매일 알림
    if ev.recurrence_end_date and target_date > ev.recurrence_end_date:
        return None
    lookahead_end = target_date + timedelta(days=370)
    if ev.recurrence_end_date and ev.recurrence_end_date < lookahead_end:
        lookahead_end = ev.recurrence_end_date
    occs = _expand_event_occurrences(ev, target_date, lookahead_end)
    if not occs:
        return None
    next_occ = occs[0]
    d_day = (next_occ - target_date).days
    return {
        "occurrence_date": next_occ,
        "d_day": d_day,
        "is_event_day": d_day == 0,
    }


@router.get("/month")
async def get_calendar_month(
    year: int = Query(..., ge=2000, le=2100),
    month: int = Query(..., ge=1, le=12),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """공유 캘린더 월간 통합 조회 (일정/근태/당번/납품계획/입고예정/생산완료예정 + 공휴일)"""
    today_kst = now_kst().date()
    first_of_month = date(year, month, 1)
    _, last_day = py_calendar.monthrange(year, month)
    end_of_month = date(year, month, last_day)

    # 일요일 시작 ~ 토요일 종료 캘린더 그리드 계산 (Python weekday: 월=0..일=6)
    days_since_sunday = (first_of_month.weekday() + 1) % 7
    grid_start = first_of_month - timedelta(days=days_since_sunday)
    days_until_saturday = (5 - end_of_month.weekday()) % 7
    grid_end = end_of_month + timedelta(days=days_until_saturday)

    # 직원 이름 매핑
    staff_rows = (await db.execute(select(Staff.id, Staff.name, Staff.department, Staff.role))).all()
    staff_map = {
        sid: {"id": sid, "name": sname, "department": sdept or "", "role": srole or ""}
        for sid, sname, sdept, srole in staff_rows
    }

    items: List[Dict[str, Any]] = []

    # ── 1. 일반/정기 공유 일정 (CalendarEvent) ──
    is_admin = _is_calendar_admin(current_user)
    uid = getattr(current_user, "id", None)

    ev_stmt = select(CalendarEvent).where(
        CalendarEvent.start_date <= grid_end,
        or_(
            CalendarEvent.recurrence_type != "NONE",
            func.coalesce(CalendarEvent.end_date, CalendarEvent.start_date) >= grid_start,
        ),
    )
    events = (await db.execute(ev_stmt)).scalars().all()
    for ev in events:
        if ev.recurrence_type != "NONE" and ev.recurrence_end_date and ev.recurrence_end_date < grid_start:
            continue
        raw_pids = _safe_int_ids(ev.participant_ids)
        if not is_admin:
            is_target = (
                bool(ev.is_all_staff)
                or (uid is not None and uid in raw_pids)
                or (uid is not None and ev.created_by_id == uid)
            )
            if not is_target:
                continue

        cat_meta = EVENT_CATEGORY_META.get(ev.category, EVENT_CATEGORY_META["OTHER"])
        pids = [pid for pid in raw_pids if pid in staff_map]
        participant_names = ["전직원"] if ev.is_all_staff else [staff_map[pid]["name"] for pid in pids]

        time_prefix = ""
        if not ev.is_all_day and ev.start_time:
            time_prefix = f"{ev.start_time} "

        subtitle_parts = []
        if participant_names:
            if len(participant_names) <= 3:
                subtitle_parts.append(", ".join(participant_names))
            else:
                subtitle_parts.append(f"{participant_names[0]} 외 {len(participant_names) - 1}명")
        if ev.location:
            subtitle_parts.append(ev.location)

        occ_dates = _expand_event_occurrences(ev, grid_start, grid_end)
        for dt in occ_dates:
            items.append({
                "uid": f"ev-{ev.id}-{dt.isoformat()}",
                "layer": "EVENT",
                "sub_type": ev.category,
                "sub_label": cat_meta["label"],
                "date": dt.isoformat(),
                "title": f"[{cat_meta['label']}] {time_prefix}{ev.title}",
                "raw_title": ev.title,
                "subtitle": " · ".join(subtitle_parts),
                "color": cat_meta["color"],
                "is_overdue": False,
                "meta": {
                    "event_id": ev.id,
                    "category": ev.category,
                    "start_date": ev.start_date.isoformat(),
                    "end_date": (ev.end_date or ev.start_date).isoformat(),
                    "is_all_day": ev.is_all_day,
                    "start_time": ev.start_time,
                    "end_time": ev.end_time,
                    "location": ev.location or "",
                    "description": ev.description or "",
                    "participant_ids": pids,
                    "participant_names": participant_names,
                    "is_all_staff": ev.is_all_staff,
                    "recurrence_type": ev.recurrence_type,
                    "recurrence_weekdays": ev.recurrence_weekdays or [],
                    "recurrence_day": ev.recurrence_day,
                    "recurrence_end_date": ev.recurrence_end_date.isoformat() if ev.recurrence_end_date else None,
                    "excluded_dates": ev.excluded_dates or [],
                    "notify_mode": _normalize_notify_mode(getattr(ev, "notify_mode", "NONE")),
                    "notify_time": _normalize_hhmm(getattr(ev, "notify_time", "08:30")),
                    "created_by_name": ev.created_by_name or "",
                    "occurrence_date": dt.isoformat(),
                },
            })

    # ── 2. 근태/휴가/조퇴/외출 (EmployeeTimeRecord + 완료/결재중 결재문서 보완) ──
    APPROVAL_CATEGORIES = {
        "ANNUAL", "HALF_DAY", "SICK", "EARLY_LEAVE", "OUTING", "EVENT_LEAVE", "VACATION",
        "휴가", "연차", "반차", "오전반차", "오후반차", "병가", "조퇴", "외출", "경조휴가", "경조사",
    }

    etr_stmt = (
        select(EmployeeTimeRecord)
        .options(
            selectinload(EmployeeTimeRecord.staff),
            selectinload(EmployeeTimeRecord.approval_doc),
        )
        .where(
            EmployeeTimeRecord.record_date >= grid_start,
            EmployeeTimeRecord.record_date <= grid_end,
            EmployeeTimeRecord.category.in_(LEAVE_DISPLAY_CATS),
        )
        .order_by(EmployeeTimeRecord.record_date.asc(), EmployeeTimeRecord.id.asc())
    )
    etr_rows = (await db.execute(etr_stmt)).scalars().all()
    seen_approval_dates = set()

    for rec in etr_rows:
        if rec.status in ("REJECTED", "CANCELLED"):
            continue
        if rec.category in APPROVAL_CATEGORIES:
            if not rec.approval_id:
                continue
            doc = rec.approval_doc
            if not doc or doc.deleted_at is not None or doc.status in (ApprovalStatus.REJECTED, ApprovalStatus.CANCELLED):
                continue
        if rec.approval_id:
            seen_approval_dates.add((rec.approval_id, rec.record_date.isoformat()))

        staff_name = rec.staff.name if rec.staff else staff_map.get(rec.staff_id, {}).get("name", "-")
        cat_label = LEAVE_CATEGORY_LABELS.get(rec.category, rec.category)
        if rec.category in ("HALF_DAY", "반차") and rec.content:
            if "오전" in rec.content:
                cat_label = "오전반차"
            elif "오후" in rec.content:
                cat_label = "오후반차"

        items.append({
            "uid": f"etr-{rec.id}",
            "layer": "LEAVE",
            "sub_type": rec.category,
            "sub_label": cat_label,
            "date": rec.record_date.isoformat(),
            "title": f"[{cat_label}] {staff_name}",
            "subtitle": rec.content or "",
            "color": "#ef4444" if rec.category in LEAVE_RED_CATS else "#f97316",
            "is_overdue": False,
            "meta": {
                "staff_name": staff_name,
                "category_label": cat_label,
                "content": rec.content or "",
                "hours": rec.hours or 0,
                "status": rec.status or "APPROVED",
                "approval_id": rec.approval_id,
            },
        })

    # 결재 완료되었으나 근태 기록이 누락된 문서(레거시 VACATION 등) + 결재 진행 중 문서 모두 표시
    leave_docs_stmt = (
        select(ApprovalDocument)
        .options(selectinload(ApprovalDocument.author))
        .where(
            ApprovalDocument.doc_type.in_(["LEAVE_REQUEST", "VACATION", "EARLY_LEAVE", "OVERTIME"]),
            ApprovalDocument.status.in_([ApprovalStatus.COMPLETED, ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]),
            ApprovalDocument.deleted_at.is_(None),
        )
    )
    leave_docs = (await db.execute(leave_docs_stmt)).scalars().all()
    for doc in leave_docs:
        cnt = doc.content or {}
        author_name = doc.author.name if doc.author else staff_map.get(doc.author_id, {}).get("name", "-")
        is_completed = str(getattr(doc.status, "value", doc.status)).upper() == "COMPLETED"

        if doc.doc_type in ("LEAVE_REQUEST", "VACATION"):
            s_dt = _safe_parse_date(cnt.get("start_date") or cnt.get("date"))
            e_dt = _safe_parse_date(cnt.get("end_date")) or s_dt
            if not s_dt:
                continue
            if e_dt < s_dt:
                e_dt = s_dt
            v_label = _resolve_leave_label(cnt)
            reason = cnt.get("reason") or cnt.get("vacation_reason") or ""
            is_multi_day = e_dt > s_dt
            cur = max(s_dt, grid_start)
            last = min(e_dt, grid_end)
            while cur <= last:
                cur_iso = cur.isoformat()
                if (is_multi_day and cur.weekday() >= 5) or ((doc.id, cur_iso) in seen_approval_dates):
                    cur += timedelta(days=1)
                    continue
                seen_approval_dates.add((doc.id, cur_iso))
                items.append({
                    "uid": f"app-{doc.id}-{cur_iso}",
                    "layer": "LEAVE",
                    "sub_type": "ANNUAL" if is_completed else "PENDING_LEAVE",
                    "sub_label": v_label if is_completed else f"{v_label}(결재중)",
                    "date": cur_iso,
                    "title": f"[{v_label}] {author_name}" if is_completed else f"[{v_label}·결재중] {author_name}",
                    "subtitle": reason,
                    "color": "#ef4444" if is_completed else "#fb7185",
                    "is_overdue": False,
                    "meta": {
                        "staff_name": author_name,
                        "category_label": v_label if is_completed else f"{v_label} (결재대기)",
                        "content": reason,
                        "status": "APPROVED" if is_completed else "PENDING",
                        "approval_id": doc.id,
                    },
                })
                cur += timedelta(days=1)
        elif doc.doc_type == "EARLY_LEAVE":
            d_dt = _safe_parse_date(cnt.get("date"))
            if d_dt and grid_start <= d_dt <= grid_end:
                d_iso = d_dt.isoformat()
                if (doc.id, d_iso) in seen_approval_dates:
                    continue
                seen_approval_dates.add((doc.id, d_iso))
                l_type = cnt.get("leave_type") or cnt.get("type") or "조퇴/외출"
                t1 = cnt.get("leave_time") or cnt.get("time") or ""
                t2 = cnt.get("return_time") or cnt.get("end_time") or ""
                time_txt = f"{t1}~{t2}" if t2 else t1
                reason_txt = f"{time_txt} {cnt.get('reason') or ''}".strip()
                items.append({
                    "uid": f"app-{doc.id}-{d_iso}",
                    "layer": "LEAVE",
                    "sub_type": "EARLY_LEAVE" if is_completed else "PENDING_EARLY",
                    "sub_label": l_type if is_completed else f"{l_type}(결재중)",
                    "date": d_iso,
                    "title": f"[{l_type}] {author_name}" if is_completed else f"[{l_type}·결재중] {author_name}",
                    "subtitle": reason_txt,
                    "color": "#f97316" if is_completed else "#fb923c",
                    "is_overdue": False,
                    "meta": {
                        "staff_name": author_name,
                        "category_label": l_type if is_completed else f"{l_type} (결재대기)",
                        "content": reason_txt,
                        "status": "APPROVED" if is_completed else "PENDING",
                        "approval_id": doc.id,
                    },
                })
        elif doc.doc_type == "OVERTIME":
            d_dt = _safe_parse_date(cnt.get("date"))
            if d_dt and grid_start <= d_dt <= grid_end:
                d_iso = d_dt.isoformat()
                if (doc.id, d_iso) in seen_approval_dates:
                    continue
                seen_approval_dates.add((doc.id, d_iso))
                t1 = cnt.get("start_time") or ""
                t2 = cnt.get("end_time") or ""
                reason_txt = f"{t1}~{t2} {cnt.get('reason') or ''}".strip()
                items.append({
                    "uid": f"app-{doc.id}-{d_iso}",
                    "layer": "LEAVE",
                    "sub_type": "OVERTIME" if is_completed else "PENDING_OVERTIME",
                    "sub_label": "야근/특근" if is_completed else "야근/특근(결재중)",
                    "date": d_iso,
                    "title": f"[야근/특근] {author_name}" if is_completed else f"[야근·결재중] {author_name}",
                    "subtitle": reason_txt,
                    "color": "#f97316" if is_completed else "#f59e0b",
                    "is_overdue": False,
                    "meta": {
                        "staff_name": author_name,
                        "category_label": "야근/특근" if is_completed else "야근/특근 (결재대기)",
                        "content": reason_txt,
                        "status": "APPROVED" if is_completed else "PENDING",
                        "approval_id": doc.id,
                    },
                })

    # ── 3. 공용관리 당번 (CommonDutySchedule) ──
    duty_stmt = (
        select(CommonDutySchedule)
        .options(
            selectinload(CommonDutySchedule.config),
            selectinload(CommonDutySchedule.staff),
        )
        .where(
            CommonDutySchedule.duty_date >= grid_start,
            CommonDutySchedule.duty_date <= grid_end,
            CommonDutySchedule.status != "SKIPPED",
        )
        .order_by(CommonDutySchedule.duty_date.asc(), CommonDutySchedule.id.asc())
    )
    duty_rows = (await db.execute(duty_stmt)).scalars().all()
    for ds in duty_rows:
        cfg_name = ds.config.name if ds.config else "당번"
        cfg_color = ds.config.color if (ds.config and ds.config.color) else "#10b981"
        sname = ds.staff.name if ds.staff else staff_map.get(ds.staff_id, {}).get("name", "-")
        items.append({
            "uid": f"duty-{ds.id}",
            "layer": "DUTY",
            "sub_type": ds.status or "ASSIGNED",
            "sub_label": cfg_name,
            "date": ds.duty_date.isoformat(),
            "title": f"[{cfg_name}] {sname}",
            "subtitle": "완료" if ds.status == "DONE" else (ds.note or ""),
            "color": cfg_color,
            "is_overdue": False,
            "meta": {
                "duty_name": cfg_name,
                "staff_name": sname,
                "status": ds.status,
                "note": ds.note or "",
            },
        })

    # ── 4. 영업 납품계획 (DeliverySchedule) ──
    ds_stmt = (
        select(DeliverySchedule)
        .options(
            selectinload(DeliverySchedule.order).options(
                selectinload(SalesOrder.partner).options(noload(Partner.contacts))
            ),
            selectinload(DeliverySchedule.order_item).selectinload(SalesOrderItem.product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history),
            ),
        )
        .where(
            DeliverySchedule.planned_date >= grid_start,
            DeliverySchedule.planned_date <= grid_end,
        )
        .order_by(DeliverySchedule.planned_date.asc(), DeliverySchedule.id.asc())
    )
    deliv_plans = (await db.execute(ds_stmt)).scalars().all()
    for dp in deliv_plans:
        ord_obj = dp.order
        ord_item = dp.order_item
        partner_name = ord_obj.partner.name if (ord_obj and ord_obj.partner) else "-"
        prod_name = (
            ord_item.product.name
            if (ord_item and ord_item.product)
            else (ord_item.product_name if ord_item else "수주 전체")
        )
        spec = ord_item.product.specification if (ord_item and ord_item.product) else ""
        ord_qty = int(ord_item.quantity or 0) if ord_item else 0
        deliv_qty = int(ord_item.delivered_quantity or 0) if ord_item else 0
        rem_qty = max(0, ord_qty - deliv_qty) if ord_item else 0
        ord_status = getattr(ord_obj.status, "value", str(ord_obj.status)) if ord_obj else ""
        is_completed = ord_status in ("DELIVERY_COMPLETED", "DELIVERED") or (ord_item is not None and rem_qty <= 0)
        is_overdue = (not is_completed) and (dp.planned_date < today_kst)

        qty_str = f" ({dp.planned_quantity:,}EA)" if dp.planned_quantity else ""
        items.append({
            "uid": f"dp-{dp.id}",
            "layer": "DELIVERY_PLAN",
            "sub_type": "DELIVERY_PLAN",
            "sub_label": "납품완료" if is_completed else "납품계획",
            "date": dp.planned_date.isoformat(),
            "title": f"[납품{'완료' if is_completed else '계획'}] {partner_name} - {prod_name}{qty_str}",
            "subtitle": ord_obj.order_no if ord_obj else "",
            "color": "#10b981" if is_completed else "#0ea5e9",
            "is_overdue": is_overdue,
            "meta": {
                "schedule_id": dp.id,
                "order_id": dp.order_id,
                "order_item_id": dp.order_item_id,
                "order_no": ord_obj.order_no if ord_obj else "",
                "order_date": ord_obj.order_date.isoformat() if (ord_obj and ord_obj.order_date) else None,
                "due_date": ord_obj.delivery_date.isoformat() if (ord_obj and ord_obj.delivery_date) else None,
                "planned_date": dp.planned_date.isoformat(),
                "partner_name": partner_name,
                "product_name": prod_name,
                "specification": spec or "",
                "planned_quantity": dp.planned_quantity,
                "remaining_quantity": rem_qty,
                "is_completed": is_completed,
                "note": dp.note or "",
                "created_by_name": dp.created_by_name or "",
            },
        })

    # ── 5. 자재구매 / 외주발주 미입고 입고예정일 (PurchaseOrder & OutsourcingOrder) ──
    po_stmt = (
        select(PurchaseOrder)
        .options(
            selectinload(PurchaseOrder.partner).options(noload(Partner.contacts)),
            selectinload(PurchaseOrder.items).selectinload(PurchaseOrderItem.product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history),
            ),
        )
        .where(
            PurchaseOrder.status.in_([PurchaseStatus.PENDING, PurchaseStatus.ORDERED, PurchaseStatus.PARTIAL]),
            PurchaseOrder.delivery_date.is_not(None),
            PurchaseOrder.delivery_date >= grid_start,
            PurchaseOrder.delivery_date <= grid_end,
        )
    )
    po_rows = (await db.execute(po_stmt)).scalars().all()
    for po in po_rows:
        p_name = po.partner.name if po.partner else "-"
        po_items = po.items or []
        first_item = po_items[0].product.name if (po_items and po_items[0].product) else "품목"
        item_desc = f"{first_item} 외 {len(po_items) - 1}건" if len(po_items) > 1 else first_item
        is_cons = po.purchase_type == "CONSUMABLE"
        tag = "소모품입고" if is_cons else "자재입고"
        is_overdue = po.delivery_date < today_kst
        items.append({
            "uid": f"po-{po.id}",
            "layer": "INBOUND",
            "sub_type": "PURCHASE",
            "sub_label": tag,
            "date": po.delivery_date.isoformat(),
            "title": f"[{tag}] {p_name} - {item_desc}",
            "subtitle": po.order_no or "",
            "color": "#f59e0b",
            "is_overdue": is_overdue,
            "meta": {
                "kind": "PURCHASE",
                "is_consumable": is_cons,
                "order_no": po.order_no,
                "partner_name": p_name,
                "order_date": po.order_date.isoformat() if po.order_date else None,
                "delivery_date": po.delivery_date.isoformat(),
                "status": getattr(po.status, "value", str(po.status)),
                "item_summary": item_desc,
                "items": [
                    {
                        "product_name": it.product.name if it.product else "-",
                        "specification": it.product.specification if it.product else "",
                        "quantity": it.quantity or 0,
                        "received_quantity": it.received_quantity or 0,
                    }
                    for it in po_items
                ],
                "note": po.note or "",
            },
        })

    oo_stmt = (
        select(OutsourcingOrder)
        .options(
            selectinload(OutsourcingOrder.partner).options(noload(Partner.contacts)),
            selectinload(OutsourcingOrder.items).selectinload(OutsourcingOrderItem.product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history),
            ),
        )
        .where(
            OutsourcingOrder.status.in_([OutsourcingStatus.PENDING, OutsourcingStatus.ORDERED, OutsourcingStatus.PARTIAL]),
            OutsourcingOrder.delivery_date.is_not(None),
            OutsourcingOrder.delivery_date >= grid_start,
            OutsourcingOrder.delivery_date <= grid_end,
        )
    )
    oo_rows = (await db.execute(oo_stmt)).scalars().all()
    for oo in oo_rows:
        p_name = oo.partner.name if oo.partner else "-"
        oo_items = oo.items or []
        first_item = oo_items[0].product.name if (oo_items and oo_items[0].product) else "외주가공"
        item_desc = f"{first_item} 외 {len(oo_items) - 1}건" if len(oo_items) > 1 else first_item
        is_overdue = oo.delivery_date < today_kst
        items.append({
            "uid": f"oo-{oo.id}",
            "layer": "INBOUND",
            "sub_type": "OUTSOURCING",
            "sub_label": "외주입고",
            "date": oo.delivery_date.isoformat(),
            "title": f"[외주입고] {p_name} - {item_desc}",
            "subtitle": oo.order_no or "",
            "color": "#ea580c",
            "is_overdue": is_overdue,
            "meta": {
                "kind": "OUTSOURCING",
                "order_no": oo.order_no,
                "partner_name": p_name,
                "order_date": oo.order_date.isoformat() if oo.order_date else None,
                "delivery_date": oo.delivery_date.isoformat(),
                "status": getattr(oo.status, "value", str(oo.status)),
                "item_summary": item_desc,
                "items": [
                    {
                        "product_name": it.product.name if it.product else "-",
                        "specification": it.product.specification if it.product else "",
                        "quantity": it.quantity or 0,
                        "received_quantity": it.received_quantity or 0,
                    }
                    for it in oo_items
                ],
                "note": oo.note or "",
            },
        })

    # ── 6. 생산계획 완료예정일 (ProductionPlan: 미완료 건) ──
    plan_stmt = (
        select(ProductionPlan)
        .options(
            selectinload(ProductionPlan.order).options(
                selectinload(SalesOrder.partner).options(noload(Partner.contacts))
            ),
            selectinload(ProductionPlan.stock_production).options(
                selectinload(StockProduction.partner).options(noload(Partner.contacts)),
                selectinload(StockProduction.product).options(
                    noload(Product.standard_processes),
                    noload(Product.bom_items),
                    noload(Product.price_history),
                ),
            ),
            selectinload(ProductionPlan.stock_production_order).options(
                selectinload(StockProductionOrder.partner).options(noload(Partner.contacts))
            ),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history),
            ),
        )
        .where(ProductionPlan.status.not_in([ProductionStatus.COMPLETED, ProductionStatus.CANCELED]))
    )
    plan_rows = (await db.execute(plan_stmt)).scalars().all()
    for plan in plan_rows:
        p_items = plan.items or []
        end_dates = [it.end_date for it in p_items if it.end_date is not None]
        due_dt: Optional[date] = max(end_dates) if end_dates else None
        due_source = "공정종료일"
        if not due_dt and plan.order and plan.order.delivery_date:
            due_dt = plan.order.delivery_date
            due_source = "수주납기일"
        if not due_dt and plan.stock_production and plan.stock_production.target_date:
            due_dt = plan.stock_production.target_date
            due_source = "목표완료일"
        if not due_dt or not (grid_start <= due_dt <= grid_end):
            continue

        if plan.order:
            partner_name = plan.order.partner.name if plan.order.partner else "-"
            ref_no = plan.order.order_no
        elif plan.stock_production_order:
            partner_name = plan.stock_production_order.partner.name if plan.stock_production_order.partner else "사내 재고"
            ref_no = plan.stock_production_order.order_no
        elif plan.stock_production:
            partner_name = plan.stock_production.partner.name if plan.stock_production.partner else "사내 재고"
            ref_no = plan.stock_production.production_no or f"Plan#{plan.id}"
        else:
            partner_name = "사내 재고"
            ref_no = f"Plan#{plan.id}"

        prod_names = []
        seen_pids = set()
        for it in p_items:
            if it.product_id not in seen_pids and it.product:
                seen_pids.add(it.product_id)
                prod_names.append(it.product.name)
        prod_summary = (
            f"{prod_names[0]} 외 {len(prod_names) - 1}건"
            if len(prod_names) > 1
            else (prod_names[0] if prod_names else "생산품목")
        )

        total_steps = len(p_items)
        done_steps = sum(1 for it in p_items if it.status == ProductionStatus.COMPLETED)
        pct = int(round((done_steps / total_steps) * 100)) if total_steps > 0 else 0
        is_overdue = due_dt < today_kst

        items.append({
            "uid": f"plan-{plan.id}",
            "layer": "PRODUCTION_DUE",
            "sub_type": getattr(plan.status, "value", str(plan.status)),
            "sub_label": "생산완료예정",
            "date": due_dt.isoformat(),
            "title": f"[생산완료예정] {partner_name} - {prod_summary} ({pct}%)",
            "subtitle": f"{ref_no} · {done_steps}/{total_steps} 공정",
            "color": "#8b5cf6",
            "is_overdue": is_overdue,
            "meta": {
                "plan_id": plan.id,
                "ref_no": ref_no,
                "partner_name": partner_name,
                "product_summary": prod_summary,
                "due_date": due_dt.isoformat(),
                "due_source": due_source,
                "plan_date": plan.plan_date.isoformat() if plan.plan_date else None,
                "status": getattr(plan.status, "value", str(plan.status)),
                "completed_steps": done_steps,
                "total_steps": total_steps,
                "progress_pct": pct,
            },
        })

    items.sort(key=lambda x: (x["date"], x["layer"], x["title"]))

    return {
        "year": year,
        "month": month,
        "today": today_kst.isoformat(),
        "grid_start": grid_start.isoformat(),
        "grid_end": grid_end.isoformat(),
        "holidays": _get_holidays_in_range(grid_start, grid_end),
        "items": items,
    }


WEEKDAY_KR = ["월", "화", "수", "목", "금", "토", "일"]


@router.get("/my-upcoming")
async def get_my_upcoming_schedule(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """로그인한 사용자의 이번 주(월~일) / 다음 주(월~일) 일정 조회"""
    today_kst = now_kst().date()
    this_week_start = today_kst - timedelta(days=today_kst.weekday())
    this_week_end = this_week_start + timedelta(days=6)
    next_week_start = this_week_start + timedelta(days=7)
    next_week_end = this_week_start + timedelta(days=13)

    holidays_map = _get_holidays_in_range(this_week_start, next_week_end)
    uid = getattr(current_user, "id", None)
    user_name = getattr(current_user, "name", "") or ""

    all_items: List[Dict[str, Any]] = []

    def _make_item(
        item_uid: str,
        dt: date,
        layer: str,
        sub_label: str,
        title: str,
        subtitle: str = "",
        time_text: str = "",
        location: str = "",
        color: str = "#3b82f6",
        sort_time: str = "",
    ) -> Dict[str, Any]:
        return {
            "uid": item_uid,
            "date": dt.isoformat(),
            "weekday": dt.weekday(),
            "weekday_label": WEEKDAY_KR[dt.weekday()],
            "is_today": dt == today_kst,
            "is_past": dt < today_kst,
            "holiday_name": holidays_map.get(dt.isoformat()),
            "layer": layer,
            "sub_label": sub_label,
            "title": title,
            "subtitle": subtitle,
            "time_text": time_text,
            "location": location,
            "color": color,
            "_sort_time": sort_time,
        }

    # ── 1. 본인 관련 공유/정기 일정 (CalendarEvent) ──
    ev_stmt = select(CalendarEvent).where(
        CalendarEvent.start_date <= next_week_end,
        or_(
            CalendarEvent.recurrence_type != "NONE",
            func.coalesce(CalendarEvent.end_date, CalendarEvent.start_date) >= this_week_start,
        ),
    )
    events = (await db.execute(ev_stmt)).scalars().all()
    for ev in events:
        if ev.recurrence_type != "NONE" and ev.recurrence_end_date and ev.recurrence_end_date < this_week_start:
            continue

        pids = set()
        for raw_pid in (ev.participant_ids or []):
            try:
                pids.add(int(raw_pid))
            except (TypeError, ValueError):
                continue

        is_mine = (
            bool(ev.is_all_staff)
            or (uid is not None and uid in pids)
            or (uid is not None and ev.created_by_id == uid)
            or (
                uid == 9999
                and ev.created_by_id is None
                and bool(user_name.strip())
                and (ev.created_by_name or "").strip() == user_name.strip()
            )
        )
        if not is_mine:
            continue

        cat_meta = EVENT_CATEGORY_META.get(ev.category, EVENT_CATEGORY_META["OTHER"])
        if ev.is_all_day or not ev.start_time:
            time_text = "종일"
            sort_time = "00:00"
        else:
            time_text = f"{ev.start_time}~{ev.end_time}" if ev.end_time else ev.start_time
            sort_time = ev.start_time

        subtitle_parts = []
        if ev.is_all_staff:
            subtitle_parts.append("전직원")
        elif len(pids) > 1:
            subtitle_parts.append(f"참여 {len(pids)}명")
        if ev.description:
            desc_line = ev.description.strip().splitlines()[0]
            subtitle_parts.append(desc_line[:60])

        occ_dates = _expand_event_occurrences(ev, this_week_start, next_week_end)
        for dt in occ_dates:
            all_items.append(
                _make_item(
                    item_uid=f"my-ev-{ev.id}-{dt.isoformat()}",
                    dt=dt,
                    layer="EVENT",
                    sub_label=cat_meta["label"],
                    title=ev.title,
                    subtitle=" · ".join(subtitle_parts),
                    time_text=time_text,
                    location=ev.location or "",
                    color=cat_meta["color"],
                    sort_time=sort_time,
                )
            )

    # ── 2. 본인 근태/휴가/조퇴/외출/야근 (EmployeeTimeRecord + 완료/결재중 ApprovalDocument 보완) ──
    APPROVAL_CATEGORIES = {
        "ANNUAL", "HALF_DAY", "SICK", "EARLY_LEAVE", "OUTING", "EVENT_LEAVE", "VACATION",
        "휴가", "연차", "반차", "오전반차", "오후반차", "병가", "조퇴", "외출", "경조휴가", "경조사",
    }
    seen_approval_dates = set()

    if uid is not None and uid != 9999:
        etr_stmt = (
            select(EmployeeTimeRecord)
            .options(selectinload(EmployeeTimeRecord.approval_doc))
            .where(
                EmployeeTimeRecord.staff_id == uid,
                EmployeeTimeRecord.record_date >= this_week_start,
                EmployeeTimeRecord.record_date <= next_week_end,
                EmployeeTimeRecord.category.in_(LEAVE_DISPLAY_CATS),
            )
            .order_by(EmployeeTimeRecord.record_date.asc(), EmployeeTimeRecord.id.asc())
        )
        etr_rows = (await db.execute(etr_stmt)).scalars().all()

        for rec in etr_rows:
            if rec.status in ("REJECTED", "CANCELLED"):
                continue
            if rec.category in APPROVAL_CATEGORIES:
                if not rec.approval_id:
                    continue
                doc = rec.approval_doc
                if not doc or doc.deleted_at is not None or doc.status in (ApprovalStatus.REJECTED, ApprovalStatus.CANCELLED):
                    continue
            if rec.approval_id:
                seen_approval_dates.add((rec.approval_id, rec.record_date.isoformat()))

            cat_label = LEAVE_CATEGORY_LABELS.get(rec.category, rec.category)
            if rec.category in ("HALF_DAY", "반차") and rec.content:
                if "오전" in rec.content:
                    cat_label = "오전반차"
                elif "오후" in rec.content:
                    cat_label = "오후반차"

            time_text = ""
            if rec.category in ("EARLY_LEAVE", "OUTING", "OVERTIME", "조퇴", "외출", "야근", "특근") and rec.approval_doc:
                cnt = rec.approval_doc.content or {}
                if rec.category in ("OVERTIME", "야근", "특근"):
                    t1, t2 = cnt.get("start_time") or "", cnt.get("end_time") or ""
                else:
                    t1 = cnt.get("leave_time") or cnt.get("time") or ""
                    t2 = cnt.get("return_time") or cnt.get("end_time") or ""
                if t1:
                    time_text = f"{t1}~{t2}" if t2 else t1

            all_items.append(
                _make_item(
                    item_uid=f"my-etr-{rec.id}",
                    dt=rec.record_date,
                    layer="LEAVE",
                    sub_label="근태",
                    title=cat_label,
                    subtitle=rec.content or "",
                    time_text=time_text,
                    color="#ef4444" if rec.category in LEAVE_RED_CATS else "#f97316",
                    sort_time="00:00",
                )
            )

        # 결재 완료되었으나 근태 기록이 누락된 본인 문서 + 결재 진행 중 본인 문서
        leave_docs_stmt = select(ApprovalDocument).where(
            ApprovalDocument.author_id == uid,
            ApprovalDocument.doc_type.in_(["LEAVE_REQUEST", "VACATION", "EARLY_LEAVE", "OVERTIME"]),
            ApprovalDocument.status.in_([ApprovalStatus.COMPLETED, ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]),
            ApprovalDocument.deleted_at.is_(None),
        )
        leave_docs = (await db.execute(leave_docs_stmt)).scalars().all()
        for doc in leave_docs:
            cnt = doc.content or {}
            is_completed = str(getattr(doc.status, "value", doc.status)).upper() == "COMPLETED"
            if doc.doc_type in ("LEAVE_REQUEST", "VACATION"):
                s_dt = _safe_parse_date(cnt.get("start_date") or cnt.get("date"))
                e_dt = _safe_parse_date(cnt.get("end_date")) or s_dt
                if not s_dt:
                    continue
                if e_dt < s_dt:
                    e_dt = s_dt
                v_label = _resolve_leave_label(cnt)
                reason = cnt.get("reason") or cnt.get("vacation_reason") or ""
                is_multi_day = e_dt > s_dt
                cur = max(s_dt, this_week_start)
                last = min(e_dt, next_week_end)
                while cur <= last:
                    cur_iso = cur.isoformat()
                    if (is_multi_day and cur.weekday() >= 5) or ((doc.id, cur_iso) in seen_approval_dates):
                        cur += timedelta(days=1)
                        continue
                    seen_approval_dates.add((doc.id, cur_iso))
                    all_items.append(
                        _make_item(
                            item_uid=f"my-app-{doc.id}-{cur_iso}",
                            dt=cur,
                            layer="LEAVE",
                            sub_label="근태" if is_completed else "근태(결재중)",
                            title=v_label if is_completed else f"{v_label} (결재중)",
                            subtitle=reason,
                            color="#ef4444" if is_completed else "#fb7185",
                            sort_time="00:00",
                        )
                    )
                    cur += timedelta(days=1)
            elif doc.doc_type == "EARLY_LEAVE":
                d_dt = _safe_parse_date(cnt.get("date"))
                if d_dt and this_week_start <= d_dt <= next_week_end:
                    d_iso = d_dt.isoformat()
                    if (doc.id, d_iso) in seen_approval_dates:
                        continue
                    seen_approval_dates.add((doc.id, d_iso))
                    l_type = cnt.get("leave_type") or cnt.get("type") or "조퇴/외출"
                    t1 = cnt.get("leave_time") or cnt.get("time") or ""
                    t2 = cnt.get("return_time") or cnt.get("end_time") or ""
                    time_txt = f"{t1}~{t2}" if t2 else t1
                    all_items.append(
                        _make_item(
                            item_uid=f"my-app-{doc.id}-{d_iso}",
                            dt=d_dt,
                            layer="LEAVE",
                            sub_label="근태" if is_completed else "근태(결재중)",
                            title=l_type if is_completed else f"{l_type} (결재중)",
                            subtitle=cnt.get("reason") or "",
                            time_text=time_txt,
                            color="#f97316" if is_completed else "#fb923c",
                            sort_time=t1 or "00:00",
                        )
                    )
            elif doc.doc_type == "OVERTIME":
                d_dt = _safe_parse_date(cnt.get("date"))
                if d_dt and this_week_start <= d_dt <= next_week_end:
                    d_iso = d_dt.isoformat()
                    if (doc.id, d_iso) in seen_approval_dates:
                        continue
                    seen_approval_dates.add((doc.id, d_iso))
                    t1 = cnt.get("start_time") or ""
                    t2 = cnt.get("end_time") or ""
                    time_txt = f"{t1}~{t2}" if t2 else t1
                    all_items.append(
                        _make_item(
                            item_uid=f"my-app-{doc.id}-{d_iso}",
                            dt=d_dt,
                            layer="LEAVE",
                            sub_label="근태" if is_completed else "근태(결재중)",
                            title="야근/특근" if is_completed else "야근/특근 (결재중)",
                            subtitle=cnt.get("reason") or "",
                            time_text=time_txt,
                            color="#f97316" if is_completed else "#f59e0b",
                            sort_time=t1 or "18:00",
                        )
                    )

        # ── 3. 본인 공용관리 당번 (CommonDutySchedule) ──
        duty_stmt = (
            select(CommonDutySchedule)
            .options(selectinload(CommonDutySchedule.config))
            .where(
                CommonDutySchedule.staff_id == uid,
                CommonDutySchedule.duty_date >= this_week_start,
                CommonDutySchedule.duty_date <= next_week_end,
                CommonDutySchedule.status != "SKIPPED",
            )
            .order_by(CommonDutySchedule.duty_date.asc(), CommonDutySchedule.id.asc())
        )
        duty_rows = (await db.execute(duty_stmt)).scalars().all()
        for ds in duty_rows:
            cfg_name = ds.config.name if ds.config else "당번"
            cfg_color = ds.config.color if (ds.config and ds.config.color) else "#10b981"
            all_items.append(
                _make_item(
                    item_uid=f"my-duty-{ds.id}",
                    dt=ds.duty_date,
                    layer="DUTY",
                    sub_label="당번",
                    title=cfg_name,
                    subtitle="완료" if ds.status == "DONE" else (ds.note or ""),
                    color=cfg_color,
                    sort_time="00:00",
                )
            )

    layer_order = {"LEAVE": 0, "DUTY": 1, "EVENT": 2}
    all_items.sort(key=lambda x: (x["date"], layer_order.get(x["layer"], 3), x.get("_sort_time", ""), x["title"]))
    for item in all_items:
        item.pop("_sort_time", None)

    tw_s, tw_e = this_week_start.isoformat(), this_week_end.isoformat()
    nw_s, nw_e = next_week_start.isoformat(), next_week_end.isoformat()

    return {
        "today": today_kst.isoformat(),
        "user_name": user_name,
        "holidays": holidays_map,
        "this_week": {
            "start": tw_s,
            "end": tw_e,
            "items": [x for x in all_items if tw_s <= x["date"] <= tw_e],
        },
        "next_week": {
            "start": nw_s,
            "end": nw_e,
            "items": [x for x in all_items if nw_s <= x["date"] <= nw_e],
        },
    }


@router.get("/my-alerts")
async def get_my_calendar_alerts(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """오늘 인앱 배너에 표시할 로그인 사용자 대상 공유 일정 알림 목록"""
    today_kst = now_kst().date()
    uid = getattr(current_user, "id", None)

    stmt = select(CalendarEvent).where(
        CalendarEvent.notify_mode.in_(["ON_DAY", "DAILY_UNTIL"])
    )
    events = (await db.execute(stmt)).scalars().all()

    alerts: List[Dict[str, Any]] = []
    for ev in events:
        raw_pids = _safe_int_ids(ev.participant_ids)
        is_target = bool(ev.is_all_staff) or (uid is not None and uid in raw_pids)
        if not is_target:
            continue

        alert_info = resolve_event_alert_for_date(ev, today_kst)
        if not alert_info:
            continue

        cat_meta = EVENT_CATEGORY_META.get(ev.category, EVENT_CATEGORY_META["OTHER"])
        if ev.is_all_day or not ev.start_time:
            time_text = "종일"
            sort_time = "00:00"
        else:
            time_text = f"{ev.start_time}~{ev.end_time}" if ev.end_time else ev.start_time
            sort_time = ev.start_time

        occ_dt = alert_info["occurrence_date"]
        alerts.append({
            "uid": f"cal-alert-{ev.id}-{today_kst.isoformat()}-{occ_dt.isoformat()}",
            "event_id": ev.id,
            "title": ev.title,
            "category": ev.category,
            "category_label": cat_meta["label"],
            "color": cat_meta["color"],
            "occurrence_date": occ_dt.isoformat(),
            "d_day": alert_info["d_day"],
            "is_event_day": alert_info["is_event_day"],
            "notify_mode": _normalize_notify_mode(ev.notify_mode),
            "time_text": time_text,
            "location": ev.location or "",
            "_sort_time": sort_time,
        })

    alerts.sort(key=lambda x: (x["d_day"], x["_sort_time"], x["title"]))
    for a in alerts:
        a.pop("_sort_time", None)

    return {
        "today": today_kst.isoformat(),
        "items": alerts,
    }


@router.post("/events")
async def create_calendar_event(
    payload: CalendarEventCreate,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    _require_calendar_admin(current_user)
    creator_id, creator_name = await _resolve_creator(db, current_user)
    end_dt = payload.end_date or payload.start_date
    if end_dt < payload.start_date:
        end_dt = payload.start_date
    notify_mode = _normalize_notify_mode(payload.notify_mode)
    notify_time = _normalize_hhmm(payload.notify_time)

    ev = CalendarEvent(
        title=payload.title.strip(),
        category=payload.category or "MEETING",
        start_date=payload.start_date,
        end_date=end_dt,
        is_all_day=payload.is_all_day,
        start_time=None if payload.is_all_day else payload.start_time,
        end_time=None if payload.is_all_day else payload.end_time,
        location=(payload.location or "").strip() or None,
        description=(payload.description or "").strip() or None,
        participant_ids=[] if payload.is_all_staff else list(dict.fromkeys(payload.participant_ids or [])),
        is_all_staff=payload.is_all_staff,
        recurrence_type=(payload.recurrence_type or "NONE").upper(),
        recurrence_weekdays=payload.recurrence_weekdays or [],
        recurrence_day=payload.recurrence_day,
        recurrence_end_date=payload.recurrence_end_date,
        excluded_dates=[],
        notify_mode=notify_mode,
        notify_time=notify_time,
        created_by_id=creator_id,
        created_by_name=creator_name,
    )
    db.add(ev)
    await db.commit()
    await db.refresh(ev)
    await _broadcast_calendar_updated()
    if notify_mode in ("ON_DAY", "DAILY_UNTIL"):
        _trigger_calendar_push_check()
    return {"id": ev.id, "status": "created"}


@router.put("/events/{event_id}")
async def update_calendar_event(
    event_id: int,
    payload: CalendarEventUpdate,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    _require_calendar_admin(current_user)
    ev = (await db.execute(select(CalendarEvent).where(CalendarEvent.id == event_id))).scalar_one_or_none()
    if not ev:
        raise HTTPException(status_code=404, detail="일정을 찾을 수 없습니다.")

    data = payload.model_dump(exclude_unset=True)
    for k, v in data.items():
        if k == "title" and v is not None:
            v = v.strip()
        elif k in ("location", "description") and v is not None:
            v = v.strip() or None
        elif k == "notify_mode":
            v = _normalize_notify_mode(v)
        elif k == "notify_time":
            v = _normalize_hhmm(v)
        setattr(ev, k, v)
        if k in ("participant_ids", "recurrence_weekdays", "excluded_dates"):
            flag_modified(ev, k)

    if ev.end_date and ev.end_date < ev.start_date:
        ev.end_date = ev.start_date
    if ev.is_all_staff:
        ev.participant_ids = []
        flag_modified(ev, "participant_ids")

    db.add(ev)
    await db.commit()
    await _broadcast_calendar_updated()
    if _normalize_notify_mode(ev.notify_mode) in ("ON_DAY", "DAILY_UNTIL"):
        _trigger_calendar_push_check()
    return {"id": ev.id, "status": "updated"}


@router.delete("/events/{event_id}")
async def delete_calendar_event(
    event_id: int,
    exclude_date: Optional[date] = Query(None),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    _require_calendar_admin(current_user)
    ev = (await db.execute(select(CalendarEvent).where(CalendarEvent.id == event_id))).scalar_one_or_none()
    if not ev:
        raise HTTPException(status_code=404, detail="일정을 찾을 수 없습니다.")

    if exclude_date and (ev.recurrence_type or "NONE").upper() != "NONE":
        ex_list = list(ev.excluded_dates or [])
        d_str = exclude_date.isoformat()
        if d_str not in ex_list:
            ex_list.append(d_str)
            ev.excluded_dates = ex_list
            flag_modified(ev, "excluded_dates")
            db.add(ev)
            await db.commit()
            await _broadcast_calendar_updated()
        return {"id": ev.id, "status": "excluded", "excluded_date": d_str}

    await db.delete(ev)
    await db.commit()
    await _broadcast_calendar_updated()
    return {"id": event_id, "status": "deleted"}


@router.post("/delivery-schedules")
async def create_delivery_schedules(
    payload: DeliveryScheduleBatchCreate,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    _require_calendar_admin(current_user)
    creator_id, creator_name = await _resolve_creator(db, current_user)
    created_ids = []
    for item in payload.items:
        ds = DeliverySchedule(
            planned_date=item.planned_date,
            order_id=item.order_id,
            order_item_id=item.order_item_id,
            planned_quantity=item.planned_quantity,
            note=(item.note or "").strip() or None,
            status="PLANNED",
            created_by_id=creator_id,
            created_by_name=creator_name,
        )
        db.add(ds)
        await db.flush()
        created_ids.append(ds.id)
    await db.commit()
    await _broadcast_calendar_updated()
    return {"created_ids": created_ids, "count": len(created_ids)}


@router.put("/delivery-schedules/{schedule_id}")
async def update_delivery_schedule(
    schedule_id: int,
    payload: DeliveryScheduleUpdate,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    _require_calendar_admin(current_user)
    ds = (await db.execute(select(DeliverySchedule).where(DeliverySchedule.id == schedule_id))).scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="납품계획을 찾을 수 없습니다.")

    for k, v in payload.model_dump(exclude_unset=True).items():
        if k == "note" and v is not None:
            v = v.strip() or None
        setattr(ds, k, v)
    db.add(ds)
    await db.commit()
    await _broadcast_calendar_updated()
    return {"id": ds.id, "status": "updated"}


@router.delete("/delivery-schedules/{schedule_id}")
async def delete_delivery_schedule(
    schedule_id: int,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    _require_calendar_admin(current_user)
    ds = (await db.execute(select(DeliverySchedule).where(DeliverySchedule.id == schedule_id))).scalar_one_or_none()
    if not ds:
        raise HTTPException(status_code=404, detail="납품계획을 찾을 수 없습니다.")
    await db.delete(ds)
    await db.commit()
    await _broadcast_calendar_updated()
    return {"id": schedule_id, "status": "deleted"}
