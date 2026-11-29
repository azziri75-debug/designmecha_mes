import asyncio
import json
import re
from datetime import date, timedelta
from typing import Any, Dict, List, Optional

import requests

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import and_, desc, func, or_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload

from app.api import deps
from app.core.config import settings
from app.core.timezone import now_kst
from app.models.approval import ApprovalDocument, ApprovalStatus, ApprovalStep
from app.models.basics import CommonDutyConfig, CommonDutySchedule, Company, EmployeeTimeRecord, Staff
from app.models.hr import EmployeeAnnualLeave
from app.models.inventory import Stock, StockProduction, StockProductionOrder, StockProductionStatus
from app.models.product import Product
from app.models.production import ProductionPlan, ProductionPlanItem, ProductionStatus, WorkLog, WorkLogItem
from app.models.sales import SalesOrder

router = APIRouter()

GEMINI_MODELS = [
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-flash-lite-latest",
]

NON_MES_OUT_OF_SCOPE_MSG = (
    "죄송합니다. 저는 사내 MES 시스템 DB 기반 업무 조회 전용 챗봇입니다. "
    "재고 현황, 현재 생산중인 품목, 남은 연차/근태, 작업일지 등 시스템에 등록된 업무 정보만 답변드릴 수 있습니다."
)

NON_MES_HELP_MSG = (
    "안녕하세요! 사내 MES 시스템 데이터 조회 전용 AI 도우미입니다.\n"
    "아래와 같은 시스템 등록 정보를 질문해 보세요.\n"
    "• 재고 문의 (예: '볼트 재고 몇 개야?', '생산제품 재고 현황 알려줘')\n"
    "• 현재 생산중인 품목 (예: '지금 생산중인 아이템 알려줘')\n"
    "• 남은 연차 및 근태 (예: '내 남은 연차 알려줘', '이번 달 내 근태 내역')\n"
    "• 작업일지 및 오늘 업무 요약 (예: '내 최근 작업일지 보여줘', '내 오늘 업무 요약해줘')"
)


class ChatHistoryItem(BaseModel):
    role: str  # "user" | "assistant" | "model"
    text: str


class ChatbotAskRequest(BaseModel):
    message: str
    history: Optional[List[ChatHistoryItem]] = []


class ChatbotApiKeyUpdate(BaseModel):
    api_key: str


def _is_admin_user(user: Staff) -> bool:
    return (getattr(user, "user_type", None) == "ADMIN") or bool(getattr(user, "is_sysadmin", False))


def _extract_clean_api_key(raw: Optional[str]) -> str:
    s = (raw or "").replace('"', "").replace("'", "").strip()
    if not s:
        return ""
    m = re.search(r"AIza[0-9A-Za-z_-]{20,}", s)
    if m:
        return m.group(0)
    return s


def _mask_api_key(key: Optional[str]) -> Optional[str]:
    if not key:
        return None
    if len(key) <= 12:
        return f"*** ({len(key)}자)"
    return f"{key[:6]}...{key[-4:]} ({len(key)}자)"


async def _resolve_gemini_api_key(db: AsyncSession) -> tuple[str, Optional[str]]:
    res = await db.execute(select(Company).order_by(Company.id.asc()).limit(1))
    comp = res.scalars().first()
    if comp and getattr(comp, "gemini_api_key", None):
        db_key = _extract_clean_api_key(str(comp.gemini_api_key))
        if db_key:
            return db_key, "db"
    env_key = _extract_clean_api_key(settings.GEMINI_API_KEY_STR)
    if env_key:
        return env_key, "env"
    return "", None


@router.get("/status")
async def get_chatbot_status(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    key, source = await _resolve_gemini_api_key(db)
    return {
        "configured": bool(key),
        "is_admin": _is_admin_user(current_user),
        "key_source": source,
        "masked_key": _mask_api_key(key),
    }


@router.put("/api-key")
async def update_chatbot_api_key(
    payload: ChatbotApiKeyUpdate,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    if not _is_admin_user(current_user):
        raise HTTPException(status_code=403, detail="관리자만 API 키를 설정할 수 있습니다.")
    cleaned = _extract_clean_api_key(payload.api_key)
    if cleaned:
        try:
            resp = await asyncio.to_thread(
                requests.get,
                f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODELS[0]}",
                params={"key": cleaned},
                timeout=(5, 10),
            )
            if resp.status_code >= 400 and resp.status_code not in (429, 500, 502, 503, 504):
                raise HTTPException(
                    status_code=400,
                    detail=_format_gemini_http_error(
                        RuntimeError(f"HTTP {resp.status_code}: {resp.text[:400]}"),
                        masked_key=_mask_api_key(cleaned),
                    ),
                )
        except HTTPException:
            raise
        except Exception as exc:
            print(f"[CHATBOT] API key validation skipped due to network warning: {exc}")

    res = await db.execute(select(Company).order_by(Company.id.asc()).limit(1))
    comp = res.scalars().first()
    if not comp:
        comp = Company(name="DESIGNMECHA", gemini_api_key=cleaned or None)
        db.add(comp)
    else:
        comp.gemini_api_key = cleaned or None
    await db.commit()

    active_key, active_source = await _resolve_gemini_api_key(db)
    return {
        "status": "ok",
        "configured": bool(active_key),
        "masked_key": _mask_api_key(active_key),
        "key_source": active_source,
    }


# ---------------------------------------------------------------------
# MES DB 조회 Tool 구현 (비관리자 권한 차단 포함)
# ---------------------------------------------------------------------

async def _tool_query_inventory(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    keyword = str(args.get("keyword") or "").strip()
    item_type = str(args.get("item_type") or "").strip().upper()

    stmt = select(Product, Stock).outerjoin(Stock, Stock.product_id == Product.id)
    if item_type in ("PRODUCED", "PART", "CONSUMABLE"):
        stmt = stmt.where(Product.item_type == item_type)

    if keyword:
        tokens = [t.strip() for t in keyword.split() if t.strip()]
        for tok in tokens:
            stmt = stmt.where(
                or_(
                    Product.name.ilike(f"%{tok}%"),
                    Product.specification.ilike(f"%{tok}%"),
                )
            )
    else:
        stmt = stmt.where(
            or_(
                Stock.current_quantity > 0,
                Stock.in_production_quantity > 0,
            )
        )

    stmt = stmt.order_by(desc(func.coalesce(Stock.current_quantity, 0)), Product.name.asc()).limit(25)
    rows = (await db.execute(stmt)).all()

    items = []
    for prod, stk in rows:
        items.append({
            "product_id": prod.id,
            "name": prod.name,
            "specification": prod.specification or "",
            "item_type": prod.item_type or "PRODUCED",
            "unit": prod.unit or "EA",
            "current_quantity": int(stk.current_quantity or 0) if stk else 0,
            "in_production_quantity": int(stk.in_production_quantity or 0) if stk else 0,
            "location": (stk.location or "") if stk else "",
        })

    return {
        "keyword": keyword,
        "item_type": item_type or "ALL",
        "count": len(items),
        "items": items,
    }


async def _tool_query_in_production(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    keyword = str(args.get("keyword") or "").strip().lower()
    active_statuses = [
        ProductionStatus.PENDING,
        ProductionStatus.PLANNED,
        ProductionStatus.CONFIRMED,
        ProductionStatus.IN_PROGRESS,
    ]

    plan_stmt = (
        select(ProductionPlan)
        .options(
            selectinload(ProductionPlan.order).selectinload(SalesOrder.partner),
            selectinload(ProductionPlan.stock_production).selectinload(StockProduction.partner),
            selectinload(ProductionPlan.stock_production_order).selectinload(StockProductionOrder.partner),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.product),
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.worker),
        )
        .where(ProductionPlan.status.in_(active_statuses))
        .order_by(desc(ProductionPlan.plan_date), desc(ProductionPlan.id))
        .limit(40)
    )
    plans = (await db.execute(plan_stmt)).scalars().all()

    production_entries = []
    linked_sp_ids = set()

    for plan in plans:
        if plan.stock_production_id:
            linked_sp_ids.add(plan.stock_production_id)

        if plan.order:
            source_type = "수주생산"
            ref_no = plan.order.order_no or f"SO#{plan.order.id}"
            partner_name = plan.order.partner.name if plan.order.partner else "-"
            delivery_date = plan.order.delivery_date.isoformat() if plan.order.delivery_date else None
        else:
            source_type = "재고생산"
            spo = plan.stock_production_order
            sp = plan.stock_production
            ref_no = (spo.order_no if spo else None) or (sp.production_no if sp else None) or f"PLAN#{plan.id}"
            partner_obj = (spo.partner if spo else None) or (sp.partner if sp else None)
            partner_name = partner_obj.name if partner_obj else "사내 재고"
            delivery_date = sp.target_date.isoformat() if (sp and sp.target_date) else None

        by_product: Dict[int, Dict[str, Any]] = {}
        for item in sorted(plan.items or [], key=lambda x: x.sequence):
            pid = item.product_id
            prod = item.product
            pname = prod.name if prod else f"품목#{pid}"
            pspec = prod.specification if prod else ""
            if keyword and (
                keyword not in pname.lower()
                and keyword not in (pspec or "").lower()
                and keyword not in ref_no.lower()
                and keyword not in partner_name.lower()
            ):
                continue

            entry = by_product.setdefault(pid, {
                "source_type": source_type,
                "ref_no": ref_no,
                "partner_name": partner_name,
                "plan_date": plan.plan_date.isoformat() if plan.plan_date else None,
                "delivery_date": delivery_date,
                "plan_status": getattr(plan.status, "value", str(plan.status)),
                "product_name": pname,
                "specification": pspec or "",
                "quantity": int(item.quantity or item.gross_quantity or 0),
                "total_steps": 0,
                "completed_steps": 0,
                "active_processes": [],
            })
            entry["total_steps"] += 1
            st_val = getattr(item.status, "value", str(item.status))
            if st_val == "COMPLETED":
                entry["completed_steps"] += 1
            else:
                worker_name = item.worker.name if item.worker else (item.partner_name or "미배정")
                entry["active_processes"].append({
                    "process_name": item.process_name,
                    "course_type": item.course_type,
                    "status": st_val,
                    "worker_or_partner": worker_name,
                })

        for entry in by_product.values():
            entry["active_processes"] = entry["active_processes"][:5]
            production_entries.append(entry)

    # 생산계획 수립 전 대기중인 재고생산 요청도 포함
    sp_stmt = (
        select(StockProduction)
        .options(selectinload(StockProduction.product), selectinload(StockProduction.partner))
        .where(StockProduction.status.in_([StockProductionStatus.PENDING, StockProductionStatus.IN_PROGRESS]))
        .order_by(desc(StockProduction.request_date))
        .limit(20)
    )
    for sp in (await db.execute(sp_stmt)).scalars().all():
        if sp.id in linked_sp_ids:
            continue
        pname = sp.product.name if sp.product else f"품목#{sp.product_id}"
        pspec = sp.product.specification if sp.product else ""
        ref_no = sp.production_no or f"SP#{sp.id}"
        if keyword and (keyword not in pname.lower() and keyword not in (pspec or "").lower() and keyword not in ref_no.lower()):
            continue
        production_entries.append({
            "source_type": "재고생산(계획대기)",
            "ref_no": ref_no,
            "partner_name": sp.partner.name if sp.partner else "사내 재고",
            "plan_date": sp.request_date.isoformat() if sp.request_date else None,
            "delivery_date": sp.target_date.isoformat() if sp.target_date else None,
            "plan_status": getattr(sp.status, "value", str(sp.status)),
            "product_name": pname,
            "specification": pspec or "",
            "quantity": int(sp.quantity or 0),
            "total_steps": 0,
            "completed_steps": 0,
            "active_processes": [],
        })

    return {
        "keyword": keyword,
        "count": len(production_entries),
        "items": production_entries[:25],
    }


def _calc_leave_summary(staff: Staff, leave: Optional[EmployeeAnnualLeave], year: int) -> Dict[str, Any]:
    if not leave:
        return {
            "staff_name": staff.name,
            "year": year,
            "base_days": 0.0,
            "adjustment_days": 0.0,
            "used_days": 0.0,
            "remaining_days": 0.0,
            "sick_leave_days": 0.0,
            "event_leave_days": 0.0,
            "note": "해당 연도 연차 데이터가 아직 초기화되지 않았습니다.",
        }
    total_granted = float(leave.base_days or 0.0) + float(leave.adjustment_days or 0.0)
    used_hours = float(leave.prior_used_hours or 0.0) + float(leave.used_leave_hours or 0.0)
    used_days = round(used_hours / 8.0, 2)
    remaining = round(total_granted - used_days, 2)
    return {
        "staff_name": staff.name,
        "year": year,
        "base_days": float(leave.base_days or 0.0),
        "adjustment_days": float(leave.adjustment_days or 0.0),
        "used_days": used_days,
        "remaining_days": remaining,
        "sick_leave_days": float(leave.sick_leave_days or 0.0),
        "event_leave_days": float(leave.event_leave_days or 0.0),
    }


async def _tool_query_leave_and_attendance(
    db: AsyncSession, current_user: Staff, args: Dict[str, Any]
) -> Dict[str, Any]:
    is_admin = _is_admin_user(current_user)
    target_name = str(args.get("target_staff_name") or "").strip()
    now = now_kst()
    year = int(args.get("year") or now.year)
    month = int(args.get("month") or now.month)

    # RBAC: 비관리자는 타인의 연차/근태 조회 원천 차단
    if not is_admin:
        if target_name and target_name not in (current_user.name, "나", "본인", "내"):
            return {
                "access_denied": True,
                "message": "권한이 제한되어 있습니다. 일반 직원은 본인의 연차 및 근태 기록만 조회할 수 있습니다.",
            }
        target_staffs = [current_user]
    else:
        if not target_name or target_name in ("나", "본인", "내"):
            target_staffs = [current_user]
        elif target_name in ("전체", "전직원", "모두"):
            res = await db.execute(select(Staff).where(Staff.is_active == True).order_by(Staff.name.asc()))  # noqa: E712
            target_staffs = res.scalars().all()
        else:
            res = await db.execute(
                select(Staff).where(Staff.is_active == True, Staff.name.ilike(f"%{target_name}%"))  # noqa: E712
            )
            target_staffs = res.scalars().all()
            if not target_staffs:
                return {"found": False, "message": f"'{target_name}' 직원을 찾을 수 없습니다."}

    # 전직원 요약 요청 (관리자 전용)
    if len(target_staffs) > 1:
        staff_ids = [s.id for s in target_staffs]
        leave_res = await db.execute(
            select(EmployeeAnnualLeave).where(
                EmployeeAnnualLeave.staff_id.in_(staff_ids),
                EmployeeAnnualLeave.year == year,
            )
        )
        leave_map = {lv.staff_id: lv for lv in leave_res.scalars().all()}
        return {
            "mode": "multi_staff_leave_summary",
            "year": year,
            "count": len(target_staffs),
            "employees": [_calc_leave_summary(s, leave_map.get(s.id), year) for s in target_staffs[:30]],
        }

    staff = target_staffs[0]
    leave_res = await db.execute(
        select(EmployeeAnnualLeave).where(
            EmployeeAnnualLeave.staff_id == staff.id,
            EmployeeAnnualLeave.year == year,
        )
    )
    leave = leave_res.scalars().first()
    leave_summary = _calc_leave_summary(staff, leave, year)

    import calendar
    _, last_day = calendar.monthrange(year, month)
    start_d = date(year, month, 1)
    end_d = date(year, month, last_day)
    rec_res = await db.execute(
        select(EmployeeTimeRecord)
        .where(
            EmployeeTimeRecord.staff_id == staff.id,
            EmployeeTimeRecord.record_date >= start_d,
            EmployeeTimeRecord.record_date <= end_d,
        )
        .order_by(desc(EmployeeTimeRecord.record_date))
        .limit(20)
    )
    records = []
    for r in rec_res.scalars().all():
        records.append({
            "date": r.record_date.isoformat(),
            "category": r.category,
            "content": r.content or "",
            "status": r.status,
            "hours": float(r.hours or 0),
            "clock_in": r.clock_in_time.strftime("%H:%M") if r.clock_in_time else None,
            "clock_out": r.clock_out_time.strftime("%H:%M") if r.clock_out_time else None,
            "attendance_status": getattr(r.attendance_status, "value", str(r.attendance_status)) if r.attendance_status else None,
        })

    return {
        "leave_summary": leave_summary,
        "attendance_month": f"{year}-{month:02d}",
        "attendance_records": records,
    }


async def _tool_query_work_logs(
    db: AsyncSession, current_user: Staff, args: Dict[str, Any]
) -> Dict[str, Any]:
    is_admin = _is_admin_user(current_user)
    target_name = str(args.get("target_staff_name") or "").strip()
    keyword = str(args.get("keyword") or "").strip()

    # RBAC: 비관리자는 타인의 작업일지 조회 원천 차단
    if not is_admin:
        if target_name and target_name not in (current_user.name, "나", "본인", "내"):
            return {
                "access_denied": True,
                "message": "권한이 제한되어 있습니다. 일반 직원은 본인의 작업일지 및 작업실적만 조회할 수 있습니다.",
            }
        target_staff_id = current_user.id
    else:
        target_staff_id = None
        if target_name and target_name not in ("나", "본인", "내", "전체", "전직원", "모두"):
            st_res = await db.execute(select(Staff).where(Staff.name.ilike(f"%{target_name}%")))
            st = st_res.scalars().first()
            if not st:
                return {"found": False, "message": f"'{target_name}' 직원을 찾을 수 없습니다."}
            target_staff_id = st.id
        elif target_name in ("나", "본인", "내"):
            target_staff_id = current_user.id

    today = now_kst().date()
    try:
        start_d = date.fromisoformat(str(args.get("start_date"))[:10]) if args.get("start_date") else (today - timedelta(days=30))
    except Exception:
        start_d = today - timedelta(days=30)
    try:
        end_d = date.fromisoformat(str(args.get("end_date"))[:10]) if args.get("end_date") else today
    except Exception:
        end_d = today

    stmt = (
        select(WorkLogItem)
        .join(WorkLog, WorkLog.id == WorkLogItem.work_log_id)
        .options(
            selectinload(WorkLogItem.work_log).selectinload(WorkLog.worker),
            selectinload(WorkLogItem.worker),
            selectinload(WorkLogItem.plan_item).selectinload(ProductionPlanItem.product),
        )
        .where(
            WorkLog.work_date >= start_d,
            WorkLog.work_date <= end_d,
        )
    )

    if target_staff_id is not None:
        stmt = stmt.where(
            or_(
                WorkLogItem.worker_id == target_staff_id,
                and_(WorkLogItem.worker_id.is_(None), WorkLog.worker_id == target_staff_id),
            )
        )

    stmt = stmt.order_by(desc(WorkLog.work_date), desc(WorkLogItem.id)).limit(40)
    rows = (await db.execute(stmt)).scalars().all()

    results = []
    kw_low = keyword.lower()
    for wli in rows:
        wl = wli.work_log
        worker_obj = wli.worker or (wl.worker if wl else None)
        worker_name = worker_obj.name if worker_obj else "-"
        prod_name = wli.plan_item.product.name if (wli.plan_item and wli.plan_item.product) else "사내 일반작업"
        proc_name = wli.plan_item.process_name if wli.plan_item else "-"
        note_text = wli.note or (wl.note if wl else "") or ""

        if kw_low and (
            kw_low not in prod_name.lower()
            and kw_low not in proc_name.lower()
            and kw_low not in note_text.lower()
        ):
            continue

        results.append({
            "work_date": wl.work_date.isoformat() if (wl and wl.work_date) else None,
            "worker_name": worker_name,
            "product_name": prod_name,
            "process_name": proc_name,
            "good_quantity": int(wli.good_quantity or 0),
            "bad_quantity": int(wli.bad_quantity or 0),
            "note": note_text,
        })
        if len(results) >= 25:
            break

    return {
        "period": f"{start_d.isoformat()} ~ {end_d.isoformat()}",
        "count": len(results),
        "items": results,
    }


async def _tool_query_my_today_summary(db: AsyncSession, current_user: Staff) -> Dict[str, Any]:
    now = now_kst()
    today_d = now.date()

    # 1. 남은 연차
    lv_res = await db.execute(
        select(EmployeeAnnualLeave).where(
            EmployeeAnnualLeave.staff_id == current_user.id,
            EmployeeAnnualLeave.year == today_d.year,
        )
    )
    leave_summary = _calc_leave_summary(current_user, lv_res.scalars().first(), today_d.year)

    # 2. 오늘 출퇴근 기록
    att_res = await db.execute(
        select(EmployeeTimeRecord).where(
            EmployeeTimeRecord.staff_id == current_user.id,
            EmployeeTimeRecord.record_date == today_d,
        )
    )
    today_att = [
        {
            "category": r.category,
            "clock_in": r.clock_in_time.strftime("%H:%M") if r.clock_in_time else None,
            "clock_out": r.clock_out_time.strftime("%H:%M") if r.clock_out_time else None,
            "content": r.content or "",
        }
        for r in att_res.scalars().all()
    ]

    # 3. 오늘 + 향후 7일 내 공용관리 당번
    duty_res = await db.execute(
        select(CommonDutySchedule)
        .join(CommonDutyConfig, CommonDutyConfig.id == CommonDutySchedule.config_id)
        .options(selectinload(CommonDutySchedule.config))
        .where(
            CommonDutySchedule.staff_id == current_user.id,
            CommonDutySchedule.duty_date >= today_d,
            CommonDutySchedule.duty_date <= today_d + timedelta(days=7),
            CommonDutySchedule.status.in_(["ASSIGNED", "DONE"]),
            CommonDutyConfig.is_active == True,  # noqa: E712
        )
        .order_by(CommonDutySchedule.duty_date.asc())
    )
    upcoming_duties = [
        {
            "duty_date": d.duty_date.isoformat(),
            "duty_name": d.config.name if d.config else "공용관리",
            "status": d.status,
        }
        for d in duty_res.scalars().all()
    ]

    # 4. 내가 결재해야 할 대기 문서 건수
    pending_cnt_res = await db.execute(
        select(func.count(ApprovalStep.id))
        .join(ApprovalDocument, ApprovalDocument.id == ApprovalStep.document_id)
        .where(
            ApprovalStep.approver_id == current_user.id,
            ApprovalStep.status == "PENDING",
            ApprovalDocument.status.in_([ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]),
            ApprovalDocument.current_sequence == ApprovalStep.sequence,
            ApprovalDocument.deleted_at.is_(None),
        )
    )
    pending_approvals_count = int(pending_cnt_res.scalar() or 0)

    return {
        "staff_name": current_user.name,
        "today": today_d.isoformat(),
        "leave_summary": leave_summary,
        "today_attendance": today_att,
        "upcoming_common_duties": upcoming_duties,
        "pending_approvals_for_me": pending_approvals_count,
    }


GEMINI_TOOLS_DECLARATION = [
    {
        "functionDeclarations": [
            {
                "name": "query_inventory",
                "description": "사내 MES DB에서 제품, 부품, 소모품의 현재고 수량, 생산중 수량, 규격, 보관 위치를 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "keyword": {
                            "type": "STRING",
                            "description": "검색할 품명 또는 규격 키워드. 전체 재고 요약 시 빈 문자열.",
                        },
                        "item_type": {
                            "type": "STRING",
                            "description": "품목 구분 필터: PRODUCED(생산제품), PART(부품), CONSUMABLE(소모품). 미지정 시 빈 문자열.",
                        },
                    },
                },
            },
            {
                "name": "query_in_production",
                "description": "사내 MES DB에서 현재 생산 진행 중이거나 대기/계획 중인 품목, 수주번호, 납기일, 공정 진행 현황을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "keyword": {
                            "type": "STRING",
                            "description": "검색할 품명, 규격, 수주번호 또는 고객사 키워드. 전체 조회 시 빈 문자열.",
                        },
                    },
                },
            },
            {
                "name": "query_leave_and_attendance",
                "description": "사내 MES DB에서 남은 연차 일수, 사용 연차, 근태(출퇴근, 휴가, 조퇴, 특근) 내역을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "target_staff_name": {
                            "type": "STRING",
                            "description": "조회할 직원 이름. 본인 조회 시 빈 문자열. 전체 조회(관리자 전용) 시 '전체'.",
                        },
                        "year": {
                            "type": "INTEGER",
                            "description": "조회 연도(예: 2026). 미지정 시 올해.",
                        },
                        "month": {
                            "type": "INTEGER",
                            "description": "근태 내역 조회 월(1~12). 미지정 시 이번 달.",
                        },
                    },
                },
            },
            {
                "name": "query_work_logs",
                "description": "사내 MES DB에서 작업일지 및 작업실적(양품/불량 수량, 공정명, 작업일자)을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "target_staff_name": {
                            "type": "STRING",
                            "description": "조회할 작업자 이름. 본인 조회 시 빈 문자열.",
                        },
                        "start_date": {
                            "type": "STRING",
                            "description": "조회 시작일 YYYY-MM-DD (선택)",
                        },
                        "end_date": {
                            "type": "STRING",
                            "description": "조회 종료일 YYYY-MM-DD (선택)",
                        },
                        "keyword": {
                            "type": "STRING",
                            "description": "품명, 공정명 또는 비고 검색 키워드 (선택)",
                        },
                    },
                },
            },
            {
                "name": "query_my_today_summary",
                "description": "로그인 사용자의 오늘 기준 남은 연차, 오늘 출퇴근 여부, 향후 7일간 공용관리 당번, 나에게 온 결재 대기 건수를 한 번에 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {},
                },
            },
            {
                "name": "handle_non_mes_query",
                "description": "인사/사용법 질문이거나, 날씨·뉴스·일반상식·번역·코딩·잡담 등 사내 MES DB와 무관한 범용 질문일 때 호출합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "category": {
                            "type": "STRING",
                            "description": "'GREETING_OR_HELP' (인사 또는 사용 가능한 기능 문의) 또는 'OUT_OF_SCOPE' (MES 업무/DB와 무관한 일반/범용 질문)",
                        },
                    },
                    "required": ["category"],
                },
            },
        ]
    }
]


def _call_gemini_sync(api_key: str, model: str, body_dict: Dict[str, Any]) -> Dict[str, Any]:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    resp = requests.post(
        url,
        params={"key": api_key},
        data=json.dumps(body_dict, default=str),
        headers={"Content-Type": "application/json"},
        timeout=(5, 15),
    )
    if resp.status_code >= 400:
        raise RuntimeError(f"HTTP {resp.status_code}: {resp.text[:500]}")
    return resp.json()


def _sanitize_model_content_for_fallback(model_content: Dict[str, Any]) -> Dict[str, Any]:
    cleaned_parts = []
    for p in model_content.get("parts") or []:
        if not isinstance(p, dict) or p.get("thought"):
            continue
        cp = {k: v for k, v in p.items() if k != "thoughtSignature"}
        cleaned_parts.append(cp)
    return {"role": model_content.get("role", "model"), "parts": cleaned_parts}


async def _call_gemini_with_fallback(
    api_key: str,
    body_dict: Dict[str, Any],
    preferred_model: Optional[str] = None,
    fallback_body_dict: Optional[Dict[str, Any]] = None,
) -> tuple[Dict[str, Any], str]:
    models_to_try = list(GEMINI_MODELS)
    if preferred_model and preferred_model in models_to_try:
        models_to_try = [preferred_model] + [m for m in models_to_try if m != preferred_model]

    last_err = None
    for idx, model in enumerate(models_to_try):
        payload_for_model = body_dict
        if idx > 0 and fallback_body_dict is not None:
            payload_for_model = fallback_body_dict
        try:
            resp = await asyncio.to_thread(_call_gemini_sync, api_key, model, payload_for_model)
            return resp, model
        except Exception as e:
            last_err = e
            err_str = str(e)
            print(f"[CHATBOT] Gemini model {model} failed: {err_str[:300]}")
            # 키 자체가 잘못되었거나 권한이 없는 경우 다른 모델 재시도 불필요
            if "API_KEY_INVALID" in err_str or "HTTP 403" in err_str:
                break
            continue
    raise RuntimeError(f"Gemini API 호출 실패: {last_err}")


def _format_gemini_http_error(err: Exception, masked_key: Optional[str] = None) -> str:
    s = re.sub(r"AIza[0-9A-Za-z_-]+", "***", str(err))
    key_info = f" [적용 키: {masked_key}]" if masked_key else ""
    if "API_KEY_INVALID" in s or "API key not valid" in s or "API key expired" in s:
        return f"Gemini API 키가 유효하지 않거나 만료되었습니다.{key_info} API 키를 다시 확인해 주세요."
    if (
        "HTTP 403" in s
        or "PERMISSION_DENIED" in s
        or "API_KEY_HTTP_REFERRER_BLOCKED" in s
        or "API_KEY_IP_ADDRESS_BLOCKED" in s
        or "referer" in s.lower()
    ):
        return (
            f"Gemini API 키 권한/도메인(리퍼러)·IP 제한 오류입니다.{key_info} "
            "Google Cloud에서 키 제한을 '없음'으로 설정해 주세요."
        )
    if "FAILED_PRECONDITION" in s:
        return f"Gemini API 사용 지역 또는 프로젝트 설정 제한 오류입니다.{key_info}"
    if "HTTP 400" in s or "INVALID_ARGUMENT" in s:
        return f"AI 요청 형식 오류가 발생했습니다. 대화 초기화를 누른 후 다시 시도해 주세요. ({s[:120]})"
    if "HTTP 429" in s or "RESOURCE_EXHAUSTED" in s:
        return "무료 등급 분당 요청 한도(Quota)를 초과했습니다. 약 1분 후 다시 시도해 주세요."
    if "CERTIFICATE_VERIFY_FAILED" in s or "SSLError" in s:
        return f"서버 SSL 인증서 검증 오류가 발생했습니다. ({s[:120]})"
    if "ReadTimeout" in s or "ConnectTimeout" in s or "timed out" in s:
        return "AI 서버 응답 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요."
    return f"AI 서비스 연결 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요. ({s[:120]})"


@router.post("/ask")
async def ask_chatbot(
    req: ChatbotAskRequest,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    message = (req.message or "").strip()
    if not message:
        raise HTTPException(status_code=400, detail="질문 내용을 입력해 주세요.")

    api_key, _ = await _resolve_gemini_api_key(db)
    if not api_key:
        raise HTTPException(
            status_code=503,
            detail="Gemini API 키가 설정되지 않았습니다. 관리자에게 API 키 등록을 요청해 주세요.",
        )

    is_admin = _is_admin_user(current_user)
    today_str = now_kst().date().isoformat()
    system_prompt = (
        f"너는 DESIGNMECHA 사내 MES 시스템 DB 조회 전용 AI 도우미다.\n"
        f"현재 날짜: {today_str}\n"
        f"로그인 사용자: {current_user.name} (권한: {'관리자(ADMIN)' if is_admin else '일반직원(USER)'})\n\n"
        "엄격한 규칙:\n"
        "1. 반드시 제공된 Function Calling 도구만 사용해 MES DB를 조회한 뒤, 조회된 결과에 근거해서만 한국어로 간결하고 정확하게 답변하라.\n"
        "2. 날씨, 뉴스, 일반 상식, 역사, 코딩, 번역, 요리, 잡담 등 사내 MES DB와 무관한 모든 질문은 예외 없이 handle_non_mes_query(category='OUT_OF_SCOPE')를 호출하라.\n"
        "3. 단순 인사나 '무엇을 물어볼 수 있어?' 같은 사용법 문의는 handle_non_mes_query(category='GREETING_OR_HELP')를 호출하라.\n"
        "4. 로그인 사용자가 일반직원(USER)인 경우, 다른 직원의 연차/근태 또는 작업일지를 묻더라도 절대 임의로 추정하지 말고 도구를 호출해 권한 제한을 적용하라.\n"
        "5. DB에 없는 정보는 절대 지어내지 말고 '시스템에 등록된 데이터가 없습니다'라고 답하라."
    )

    contents: List[Dict[str, Any]] = []
    for h in (req.history or [])[-8:]:
        txt = (h.text or "").strip()
        if not txt or txt.startswith("⚠️"):
            continue
        r = "model" if h.role in ("assistant", "model") else "user"
        if not contents and r == "model":
            continue
        if contents and contents[-1]["role"] == r:
            contents[-1]["parts"][0]["text"] += f"\n{txt}"
        else:
            contents.append({"role": r, "parts": [{"text": txt}]})
    if contents and contents[-1]["role"] == "user":
        contents[-1]["parts"][0]["text"] += f"\n{message}"
    else:
        contents.append({"role": "user", "parts": [{"text": message}]})

    step1_payload = {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": contents,
        "tools": GEMINI_TOOLS_DECLARATION,
        "toolConfig": {"functionCallingConfig": {"mode": "ANY"}},
        "generationConfig": {"temperature": 0.1, "maxOutputTokens": 1024},
    }

    try:
        resp1, used_model = await _call_gemini_with_fallback(api_key, step1_payload)
    except Exception as e:
        print(f"[CHATBOT] Step 1 error: {e}")
        raise HTTPException(
            status_code=502,
            detail=_format_gemini_http_error(e, masked_key=_mask_api_key(api_key)),
        )

    candidates = resp1.get("candidates") or []
    if not candidates:
        return {"reply": NON_MES_OUT_OF_SCOPE_MSG}

    model_content = candidates[0].get("content") or {}
    parts = model_content.get("parts") or []
    fn_calls = [p["functionCall"] for p in parts if isinstance(p, dict) and "functionCall" in p]

    if not fn_calls:
        return {"reply": NON_MES_OUT_OF_SCOPE_MSG}

    # handle_non_mes_query 단독 호출 시 LLM 2차 호출 없이 고정 문구 즉시 반환
    if all(fc.get("name") == "handle_non_mes_query" for fc in fn_calls):
        cat = str((fn_calls[0].get("args") or {}).get("category") or "OUT_OF_SCOPE").upper()
        if cat == "GREETING_OR_HELP":
            return {"reply": NON_MES_HELP_MSG}
        return {"reply": NON_MES_OUT_OF_SCOPE_MSG}

    # DB 조회 Tool 실행
    tool_response_parts = []
    for fc in fn_calls:
        fn_name = fc.get("name")
        fn_args = fc.get("args") or {}
        if fn_name == "query_inventory":
            tool_res = await _tool_query_inventory(db, fn_args)
        elif fn_name == "query_in_production":
            tool_res = await _tool_query_in_production(db, fn_args)
        elif fn_name == "query_leave_and_attendance":
            tool_res = await _tool_query_leave_and_attendance(db, current_user, fn_args)
        elif fn_name == "query_work_logs":
            tool_res = await _tool_query_work_logs(db, current_user, fn_args)
        elif fn_name == "query_my_today_summary":
            tool_res = await _tool_query_my_today_summary(db, current_user)
        elif fn_name == "handle_non_mes_query":
            tool_res = {"message": NON_MES_OUT_OF_SCOPE_MSG}
        else:
            tool_res = {"error": f"알 수 없는 도구: {fn_name}"}

        tool_response_parts.append({
            "functionResponse": {
                "name": fn_name,
                "response": {"result": tool_res},
            }
        })

    # 동일 모델 우선 시 model_content 원본(thoughtSignature 포함) 유지, 타 모델 폴백 시 thought/signature 제거
    step2_payload = {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": contents + [
            model_content,
            {"role": "user", "parts": tool_response_parts},
        ],
        "tools": GEMINI_TOOLS_DECLARATION,
        "toolConfig": {"functionCallingConfig": {"mode": "NONE"}},
        "generationConfig": {"temperature": 0.1, "maxOutputTokens": 1200},
    }
    step2_fallback_payload = {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": contents + [
            _sanitize_model_content_for_fallback(model_content),
            {"role": "user", "parts": tool_response_parts},
        ],
        "tools": GEMINI_TOOLS_DECLARATION,
        "toolConfig": {"functionCallingConfig": {"mode": "NONE"}},
        "generationConfig": {"temperature": 0.1, "maxOutputTokens": 1200},
    }

    try:
        resp2, _ = await _call_gemini_with_fallback(
            api_key,
            step2_payload,
            preferred_model=used_model,
            fallback_body_dict=step2_fallback_payload,
        )
    except Exception as e:
        print(f"[CHATBOT] Step 2 error: {e}")
        raise HTTPException(
            status_code=502,
            detail=_format_gemini_http_error(e, masked_key=_mask_api_key(api_key)),
        )

    cands2 = resp2.get("candidates") or []
    reply_texts = []
    if cands2:
        for p in (cands2[0].get("content") or {}).get("parts") or []:
            if isinstance(p, dict) and p.get("text") and not p.get("thought"):
                reply_texts.append(p["text"])

    final_reply = "\n".join(reply_texts).strip() or "조회된 결과를 바탕으로 답변을 생성하지 못했습니다."
    return {"reply": final_reply}
