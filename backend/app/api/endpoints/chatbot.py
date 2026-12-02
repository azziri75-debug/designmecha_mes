import asyncio
import calendar
import json
import re
from datetime import date, timedelta
from typing import Any, Dict, List, Optional

import requests

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import String, and_, cast, desc, extract, func, or_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload

from app.api import deps
from app.core.config import settings
from app.core.timezone import now_kst
from app.models.approval import ApprovalDocument, ApprovalStatus, ApprovalStep
from app.models.basics import (
    CommonDutyConfig,
    CommonDutySchedule,
    Company,
    Contact,
    Department,
    EmployeeTimeRecord,
    Equipment,
    MeasuringInstrument,
    Partner,
    Staff,
)
from app.models.hr import EmployeeAnnualLeave
from app.models.inventory import (
    Stock,
    StockProduction,
    StockProductionOrder,
    StockProductionStatus,
    StockTransaction,
)
from app.models.product import (
    BOM,
    Process,
    Product,
    ProductPriceHistory,
    ProductProcess,
)
from app.models.production import (
    ProductionPlan,
    ProductionPlanItem,
    ProductionStatus,
    WorkLog,
    WorkLogItem,
    WorkOrder,
)
from app.models.purchasing import (
    ConsumablePurchaseWait,
    MaterialRequirement,
    OutsourcingOrder,
    OutsourcingOrderItem,
    OutsourcingStatus,
    PurchaseOrder,
    PurchaseOrderItem,
    PurchaseStatus,
)
from app.models.quality import (
    ComplaintStatus,
    CustomerComplaint,
    InspectionProcess,
    InspectionResult,
    QualityDefect,
)
from app.models.sales import (
    DeliveryHistory,
    DeliveryHistoryItem,
    Estimate,
    EstimateItem,
    OrderStatus,
    SalesOrder,
    SalesOrderItem,
)

router = APIRouter()

GEMINI_MODELS = [
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-flash-lite-latest",
]

NON_MES_OUT_OF_SCOPE_MSG = (
    "죄송합니다. 저는 사내 MES 시스템 DB 기반 업무 조회 전용 챗봇입니다. "
    "거래처, 품목/BOM, 견적·수주, 납품, 생산현황, 구매·외주, 재고·수불, 품질·고객불만, "
    "결산·통계, 전자결재, 장비·측정기, 연차·근태, 작업일지 등 시스템에 등록된 업무 정보만 답변드릴 수 있습니다."
)

NON_MES_HELP_MSG = (
    "안녕하세요! DESIGNMECHA 사내 MES 시스템 전체 DB 조회 전용 AI 도우미입니다.\n"
    "아래와 같은 시스템 등록 정보를 질문해 보세요.\n"
    "• 거래처·기초정보: '거래처 목록 알려줘', 'A업체 담당자 연락처', '사내 내선번호/공정/당번'\n"
    "• 품목·BOM·단가: '볼트 품목 정보와 BOM', '소모품 목록'\n"
    "• 견적·수주·납품: '이번 달 수주 현황', '미납 수주 알려줘', '최근 납품 내역'\n"
    "• 생산·작업일지: '현재 생산중인 품목', '내 최근 작업일지'\n"
    "• 구매·외주·MRP: '미입고 자재 발주 현황', '진행중인 외주 발주', '자재 부족분(MRP)'\n"
    "• 재고·품질·설비: '재고 현황 및 입출고 이력', '품질 불량/고객불만', '장비/측정기 교정일'\n"
    "• 결산·결재·근태: '이번 달 매출·매입 요약', '나에게 온 결재 대기 문서', '내 남은 연차'"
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


def _parse_date_opt(val: Any, default: Optional[date] = None) -> Optional[date]:
    if not val:
        return default
    try:
        return date.fromisoformat(str(val).strip()[:10])
    except Exception:
        return default


def _enum_val(v: Any) -> str:
    if v is None:
        return ""
    return getattr(v, "value", str(v))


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
# MES DB 조회 Tool 구현 (비관리자 권한 차단 및 민감정보 제외)
# ---------------------------------------------------------------------

async def _tool_query_partners(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    keyword = str(args.get("keyword") or "").strip()
    partner_type = str(args.get("partner_type") or "").strip().upper()

    stmt = select(Partner).options(selectinload(Partner.contacts))
    if partner_type in ("CUSTOMER", "SUPPLIER", "SUBCONTRACTOR"):
        stmt = stmt.where(
            or_(
                cast(Partner.partner_type, String).ilike(f"%{partner_type}%"),
                cast(Partner.partner_type, String).ilike("%BOTH%"),
            )
        )

    if keyword:
        tokens = [t.strip() for t in keyword.split() if t.strip()]
        for tok in tokens:
            like = f"%{tok}%"
            stmt = stmt.where(
                or_(
                    Partner.name.ilike(like),
                    Partner.registration_number.ilike(like),
                    Partner.representative.ilike(like),
                    Partner.phone.ilike(like),
                    Partner.address.ilike(like),
                    Partner.description.ilike(like),
                    Partner.contacts.any(
                        or_(
                            Contact.name.ilike(like),
                            Contact.phone.ilike(like),
                            Contact.mobile.ilike(like),
                            Contact.email.ilike(like),
                        )
                    ),
                )
            )

    count_stmt = select(func.count()).select_from(stmt.subquery())
    total_matched = int((await db.execute(count_stmt)).scalar() or 0)

    partners = (await db.execute(stmt.order_by(Partner.name.asc()).limit(25))).scalars().all()
    items = []
    for p in partners:
        items.append({
            "id": p.id,
            "name": p.name,
            "partner_type": p.partner_type,
            "registration_number": p.registration_number or "",
            "representative": p.representative or "",
            "phone": p.phone or "",
            "fax": p.fax or "",
            "email": p.email or "",
            "address": p.address or "",
            "description": p.description or "",
            "contacts": [
                {
                    "name": c.name,
                    "position": c.position or "",
                    "phone": c.phone or "",
                    "mobile": c.mobile or "",
                    "email": c.email or "",
                }
                for c in (p.contacts or [])
            ],
        })

    return {
        "keyword": keyword,
        "partner_type": partner_type or "ALL",
        "total_matched": total_matched,
        "shown_count": len(items),
        "items": items,
    }


async def _tool_query_basics_info(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    category = str(args.get("category") or "STAFF").strip().upper()
    keyword = str(args.get("keyword") or "").strip()
    today = now_kst().date()

    if category == "COMPANY":
        comp = (await db.execute(select(Company).order_by(Company.id.asc()).limit(1))).scalars().first()
        if not comp:
            return {"category": "COMPANY", "found": False}
        return {
            "category": "COMPANY",
            "company": {
                "name": comp.name,
                "owner_name": comp.owner_name or "",
                "registration_number": comp.registration_number or "",
                "address": comp.address or "",
                "phone": comp.phone or "",
                "fax": comp.fax or "",
                "email": comp.email or "",
                "work_start_time": comp.work_start_time.strftime("%H:%M") if comp.work_start_time else None,
                "work_end_time": comp.work_end_time.strftime("%H:%M") if comp.work_end_time else None,
            },
        }

    if category == "DEPARTMENTS":
        depts = (
            await db.execute(
                select(Department).options(selectinload(Department.members)).order_by(Department.name.asc())
            )
        ).scalars().all()
        kw_low = keyword.lower()
        items = []
        for d in depts:
            active_members = [m.name for m in (d.members or []) if getattr(m, "is_active", True)]
            if kw_low and kw_low not in d.name.lower() and not any(kw_low in mn.lower() for mn in active_members):
                continue
            items.append({
                "name": d.name,
                "description": d.description or "",
                "member_count": len(active_members),
                "members": active_members,
            })
        return {"category": "DEPARTMENTS", "count": len(items), "items": items}

    if category == "PROCESSES":
        stmt = select(Process).options(selectinload(Process.group)).order_by(Process.name.asc())
        if keyword:
            like = f"%{keyword}%"
            stmt = stmt.where(or_(Process.name.ilike(like), Process.description.ilike(like)))
        procs = (await db.execute(stmt.limit(40))).scalars().all()
        return {
            "category": "PROCESSES",
            "count": len(procs),
            "items": [
                {
                    "name": p.name,
                    "course_type": p.course_type or "INTERNAL",
                    "group_name": p.group.name if p.group else "",
                    "description": p.description or "",
                }
                for p in procs
            ],
        }

    if category == "COMMON_DUTY":
        start_d = _parse_date_opt(args.get("start_date"), today - timedelta(days=3))
        end_d = _parse_date_opt(args.get("end_date"), today + timedelta(days=14))
        stmt = (
            select(CommonDutySchedule)
            .join(CommonDutyConfig, CommonDutyConfig.id == CommonDutySchedule.config_id)
            .options(selectinload(CommonDutySchedule.config), selectinload(CommonDutySchedule.staff))
            .where(
                CommonDutySchedule.duty_date >= start_d,
                CommonDutySchedule.duty_date <= end_d,
                CommonDutyConfig.is_active == True,  # noqa: E712
            )
            .order_by(CommonDutySchedule.duty_date.asc(), CommonDutySchedule.id.asc())
        )
        rows = (await db.execute(stmt.limit(60))).scalars().all()
        kw_low = keyword.lower()
        items = []
        for s in rows:
            dname = s.config.name if s.config else "공용관리"
            sname = s.staff.name if s.staff else "-"
            if kw_low and kw_low not in dname.lower() and kw_low not in sname.lower():
                continue
            items.append({
                "duty_date": s.duty_date.isoformat(),
                "duty_name": dname,
                "staff_name": sname,
                "status": s.status,
                "note": s.note or "",
            })
        return {
            "category": "COMMON_DUTY",
            "period": f"{start_d.isoformat()} ~ {end_d.isoformat()}",
            "count": len(items),
            "items": items[:30],
        }

    # Default: STAFF (직원/사원 명단 및 연락처)
    stmt = (
        select(Staff)
        .options(selectinload(Staff.dept))
        .where(Staff.is_active == True)  # noqa: E712
        .order_by(Staff.name.asc())
    )
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where(
            or_(
                Staff.name.ilike(like),
                Staff.role.ilike(like),
                Staff.main_duty.ilike(like),
                Staff.department.ilike(like),
                Staff.extension.ilike(like),
                Staff.phone.ilike(like),
                Staff.email.ilike(like),
            )
        )
    staff_list = (await db.execute(stmt.limit(40))).scalars().all()
    return {
        "category": "STAFF",
        "count": len(staff_list),
        "items": [
            {
                "name": st.name,
                "staff_no": st.staff_no or "",
                "department": (st.dept.name if st.dept else st.department) or "",
                "role": st.role or "",
                "main_duty": st.main_duty or "",
                "extension": st.extension or "",
                "phone": st.phone or "",
                "email": st.email or "",
                "join_date": st.join_date.isoformat() if st.join_date else None,
            }
            for st in staff_list
        ],
    }


async def _tool_query_equipments_and_instruments(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    category = str(args.get("category") or "ALL").strip().upper()
    keyword = str(args.get("keyword") or "").strip()
    include_history = bool(args.get("include_history", False)) or bool(keyword)
    today = now_kst().date()
    soon_cutoff = today + timedelta(days=30)
    result: Dict[str, Any] = {"category": category, "keyword": keyword}

    if category in ("ALL", "EQUIPMENT"):
        eq_stmt = select(Equipment).options(selectinload(Equipment.history)).where(Equipment.is_active == True)  # noqa: E712
        if keyword:
            like = f"%{keyword}%"
            eq_stmt = eq_stmt.where(
                or_(
                    Equipment.name.ilike(like),
                    Equipment.code.ilike(like),
                    Equipment.spec.ilike(like),
                    Equipment.location.ilike(like),
                    Equipment.status.ilike(like),
                )
            )
        eq_rows = (await db.execute(eq_stmt.order_by(Equipment.name.asc()).limit(25))).scalars().all()
        eq_list = []
        for eq in eq_rows:
            entry: Dict[str, Any] = {
                "name": eq.name,
                "code": eq.code or "",
                "spec": eq.spec or "",
                "status": eq.status or "IDLE",
                "location": eq.location or "",
                "purchase_date": eq.purchase_date.isoformat() if eq.purchase_date else None,
            }
            if include_history:
                hist = sorted(eq.history or [], key=lambda h: (h.history_date or date.min, h.id), reverse=True)[:5]
                entry["recent_history"] = [
                    {
                        "date": h.history_date.isoformat() if h.history_date else None,
                        "type": h.history_type,
                        "description": h.description,
                        "cost": float(h.cost or 0),
                        "worker_name": h.worker_name or "",
                    }
                    for h in hist
                ]
            eq_list.append(entry)
        result["equipments"] = eq_list

    if category in ("ALL", "INSTRUMENT"):
        inst_stmt = (
            select(MeasuringInstrument)
            .options(selectinload(MeasuringInstrument.history))
            .where(MeasuringInstrument.is_active == True)  # noqa: E712
        )
        if keyword:
            like = f"%{keyword}%"
            inst_stmt = inst_stmt.where(
                or_(
                    MeasuringInstrument.name.ilike(like),
                    MeasuringInstrument.code.ilike(like),
                    MeasuringInstrument.spec.ilike(like),
                    MeasuringInstrument.serial_number.ilike(like),
                )
            )
        inst_rows = (await db.execute(inst_stmt.order_by(MeasuringInstrument.name.asc()).limit(25))).scalars().all()
        inst_list = []
        for inst in inst_rows:
            due_soon = bool(inst.next_calibration_date and inst.next_calibration_date <= soon_cutoff)
            entry = {
                "name": inst.name,
                "code": inst.code or "",
                "spec": inst.spec or "",
                "serial_number": inst.serial_number or "",
                "calibration_cycle_months": inst.calibration_cycle_months,
                "next_calibration_date": inst.next_calibration_date.isoformat() if inst.next_calibration_date else None,
                "is_calibration_due_soon": due_soon,
            }
            if include_history:
                hist = sorted(inst.history or [], key=lambda h: (h.history_date or date.min, h.id), reverse=True)[:5]
                entry["recent_history"] = [
                    {
                        "date": h.history_date.isoformat() if h.history_date else None,
                        "type": h.history_type,
                        "description": h.description,
                        "cost": float(h.cost or 0),
                        "worker_name": h.worker_name or "",
                    }
                    for h in hist
                ]
            inst_list.append(entry)
        result["measuring_instruments"] = inst_list

    return result


async def _tool_query_products_and_bom(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    keyword = str(args.get("keyword") or "").strip()
    item_type = str(args.get("item_type") or "").strip().upper()

    stmt = (
        select(Product, Stock)
        .outerjoin(Stock, Stock.product_id == Product.id)
        .options(
            selectinload(Product.group),
            selectinload(Product.partner),
            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(Product.bom_items).selectinload(BOM.child_product),
            selectinload(Product.price_history),
        )
    )
    if item_type in ("PRODUCED", "PART", "CONSUMABLE"):
        stmt = stmt.where(Product.item_type == item_type)
    if keyword:
        for tok in [t.strip() for t in keyword.split() if t.strip()]:
            like = f"%{tok}%"
            stmt = stmt.where(
                or_(
                    Product.name.ilike(like),
                    Product.specification.ilike(like),
                    Product.material.ilike(like),
                    Product.note.ilike(like),
                )
            )

    rows = (await db.execute(stmt.order_by(Product.name.asc()).limit(20))).all()
    matched_ids = [prod.id for prod, _ in rows]

    # 역방향 BOM (이 품목이 어느 완제품/반제품의 자재로 쓰이는지)
    reverse_bom_map: Dict[int, List[Dict[str, Any]]] = {}
    if matched_ids and keyword:
        rbom_rows = (
            await db.execute(
                select(BOM)
                .options(selectinload(BOM.parent_product))
                .where(BOM.child_product_id.in_(matched_ids))
            )
        ).scalars().all()
        for b in rbom_rows:
            if b.parent_product:
                reverse_bom_map.setdefault(b.child_product_id, []).append({
                    "parent_product": b.parent_product.name,
                    "required_quantity": float(b.required_quantity or 0),
                })

    # 전체 품목 유형별 집계
    type_counts_res = (
        await db.execute(select(Product.item_type, func.count(Product.id)).group_by(Product.item_type))
    ).all()
    type_counts = {str(t or "UNKNOWN"): int(c or 0) for t, c in type_counts_res}

    items = []
    for idx, (prod, stk) in enumerate(rows):
        entry: Dict[str, Any] = {
            "product_id": prod.id,
            "name": prod.name,
            "specification": prod.specification or "",
            "material": prod.material or "",
            "unit": prod.unit or "EA",
            "item_type": prod.item_type or "PRODUCED",
            "group_name": prod.group.name if prod.group else "",
            "partner_name": prod.partner.name if prod.partner else "",
            "recent_price": float(prod.recent_price or 0),
            "price_currency": prod.price_currency or "KRW",
            "current_stock": int(stk.current_quantity or 0) if stk else 0,
            "note": prod.note or "",
        }
        if keyword and idx < 8:
            entry["standard_processes"] = [
                {
                    "sequence": sp.sequence,
                    "process_name": sp.process.name if sp.process else "-",
                    "course_type": sp.course_type or (sp.process.course_type if sp.process else "INTERNAL"),
                    "partner_name": sp.partner_name or "",
                    "equipment_name": sp.equipment_name or "",
                    "cost": float(sp.cost or 0),
                }
                for sp in sorted(prod.standard_processes or [], key=lambda x: x.sequence)
            ]
            entry["bom_children"] = [
                {
                    "child_name": b.child_product.name if b.child_product else f"품목#{b.child_product_id}",
                    "specification": b.child_product.specification if b.child_product else "",
                    "required_quantity": float(b.required_quantity or 0),
                    "unit": b.child_product.unit if b.child_product else "EA",
                }
                for b in (prod.bom_items or [])
            ]
            entry["used_in_parents"] = reverse_bom_map.get(prod.id, [])[:10]
            entry["recent_price_history"] = [
                {
                    "date": ph.date.date().isoformat() if ph.date else None,
                    "price": float(ph.price or 0),
                    "currency": ph.currency or "KRW",
                    "type": ph.type or "MANUAL",
                    "note": ph.note or "",
                }
                for ph in (prod.price_history or [])[:5]
            ]
        items.append(entry)

    return {
        "keyword": keyword,
        "item_type": item_type or "ALL",
        "system_type_counts": type_counts,
        "shown_count": len(items),
        "items": items,
    }


async def _tool_query_estimates(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    keyword = str(args.get("keyword") or "").strip().lower()
    start_d = _parse_date_opt(args.get("start_date"))
    end_d = _parse_date_opt(args.get("end_date"))
    export_only = bool(args.get("export_only", False))

    stmt = (
        select(Estimate)
        .options(
            selectinload(Estimate.partner),
            selectinload(Estimate.items).selectinload(EstimateItem.product),
        )
        .order_by(desc(Estimate.estimate_date), desc(Estimate.id))
    )
    if start_d:
        stmt = stmt.where(Estimate.estimate_date >= start_d)
    if end_d:
        stmt = stmt.where(Estimate.estimate_date <= end_d)
    if export_only:
        stmt = stmt.where(Estimate.is_export == True)  # noqa: E712

    rows = (await db.execute(stmt.limit(80))).scalars().all()
    matched = []
    for est in rows:
        partner_name = est.partner.name if est.partner else (est.messrs or "-")
        item_dicts = []
        item_text_parts = []
        for it in (est.items or []):
            pname = it.product.name if it.product else (it.product_name or "-")
            spec = it.product.specification if it.product else ""
            item_text_parts.append(f"{pname} {spec}".lower())
            item_dicts.append({
                "product_name": pname,
                "specification": spec or "",
                "quantity": int(it.quantity or 0),
                "unit_price": float(it.unit_price or 0),
                "currency": it.currency or "KRW",
            })

        if keyword:
            haystack = " ".join([
                partner_name.lower(),
                (est.offer_no or "").lower(),
                (est.messrs or "").lower(),
                (est.note or "").lower(),
                " ".join(item_text_parts),
            ])
            if not all(tok in haystack for tok in keyword.split()):
                continue

        matched.append({
            "id": est.id,
            "estimate_date": est.estimate_date.isoformat() if est.estimate_date else None,
            "valid_until": est.valid_until.isoformat() if est.valid_until else None,
            "partner_name": partner_name,
            "is_export": bool(est.is_export),
            "offer_no": est.offer_no or "",
            "total_amount": float(est.total_amount or 0),
            "note": est.note or "",
            "items": item_dicts[:10],
        })

    return {
        "keyword": keyword,
        "matched_count": len(matched),
        "items": matched[:20],
    }


async def _tool_query_sales_orders(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    keyword = str(args.get("keyword") or "").strip().lower()
    status_filter = str(args.get("status_filter") or "ALL").strip().upper()
    start_d = _parse_date_opt(args.get("start_date"))
    end_d = _parse_date_opt(args.get("end_date"))

    status_map = {
        "UNCOMPLETED": [
            OrderStatus.PENDING,
            OrderStatus.CONFIRMED,
            OrderStatus.PRODUCTION_COMPLETED,
            OrderStatus.PARTIALLY_DELIVERED,
        ],
        "PENDING": [OrderStatus.PENDING],
        "CONFIRMED": [OrderStatus.CONFIRMED],
        "PRODUCTION_COMPLETED": [OrderStatus.PRODUCTION_COMPLETED],
        "PARTIALLY_DELIVERED": [OrderStatus.PARTIALLY_DELIVERED],
        "DELIVERY_COMPLETED": [OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED],
        "DELIVERED": [OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED],
        "CANCELLED": [OrderStatus.CANCELLED],
    }

    stmt = (
        select(SalesOrder)
        .options(
            selectinload(SalesOrder.partner),
            selectinload(SalesOrder.items).selectinload(SalesOrderItem.product),
        )
        .order_by(desc(SalesOrder.order_date), desc(SalesOrder.id))
    )
    if status_filter in status_map:
        stmt = stmt.where(SalesOrder.status.in_(status_map[status_filter]))
    if start_d:
        stmt = stmt.where(SalesOrder.order_date >= start_d)
    if end_d:
        stmt = stmt.where(SalesOrder.order_date <= end_d)

    rows = (await db.execute(stmt.limit(150))).scalars().all()
    matched = []
    totals_by_currency: Dict[str, float] = {}

    for so in rows:
        partner_name = so.partner.name if so.partner else "-"
        item_dicts = []
        item_haystack_parts = []
        for it in (so.items or []):
            pname = it.product.name if it.product else (it.product_name or "-")
            spec = it.product.specification if it.product else ""
            curr = it.currency or "KRW"
            qty = int(it.quantity or 0)
            deliv = int(it.delivered_quantity or 0)
            item_haystack_parts.append(f"{pname} {spec}".lower())
            item_dicts.append({
                "product_name": pname,
                "specification": spec or "",
                "quantity": qty,
                "delivered_quantity": deliv,
                "remaining_quantity": max(0, qty - deliv),
                "unit_price": float(it.unit_price or 0),
                "currency": curr,
                "status": _enum_val(it.status),
            })

        if keyword:
            haystack = " ".join([
                (so.order_no or "").lower(),
                partner_name.lower(),
                (so.note or "").lower(),
                " ".join(item_haystack_parts),
            ])
            if not all(tok in haystack for tok in keyword.split()):
                continue

        if so.status != OrderStatus.CANCELLED:
            for it in (so.items or []):
                curr = it.currency or "KRW"
                totals_by_currency[curr] = totals_by_currency.get(curr, 0.0) + float((it.quantity or 0) * (it.unit_price or 0))

        matched.append({
            "order_no": so.order_no or f"SO#{so.id}",
            "partner_name": partner_name,
            "order_date": so.order_date.isoformat() if so.order_date else None,
            "delivery_date": so.delivery_date.isoformat() if so.delivery_date else None,
            "actual_delivery_date": so.actual_delivery_date.isoformat() if so.actual_delivery_date else None,
            "status": _enum_val(so.status),
            "total_amount": float(so.total_amount or 0),
            "note": so.note or "",
            "items": item_dicts[:10],
        })

    return {
        "keyword": keyword,
        "status_filter": status_filter,
        "matched_count": len(matched),
        "amount_totals_by_currency": {k: round(v, 2) for k, v in totals_by_currency.items()},
        "items": matched[:25],
    }


async def _tool_query_deliveries(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    keyword = str(args.get("keyword") or "").strip().lower()
    start_d = _parse_date_opt(args.get("start_date"))
    end_d = _parse_date_opt(args.get("end_date"))

    stmt = (
        select(DeliveryHistory)
        .options(
            selectinload(DeliveryHistory.order).selectinload(SalesOrder.partner),
            selectinload(DeliveryHistory.override_partner),
            selectinload(DeliveryHistory.items)
            .selectinload(DeliveryHistoryItem.order_item)
            .selectinload(SalesOrderItem.product),
        )
        .order_by(desc(DeliveryHistory.delivery_date), desc(DeliveryHistory.id))
    )
    if start_d:
        stmt = stmt.where(DeliveryHistory.delivery_date >= start_d)
    if end_d:
        stmt = stmt.where(DeliveryHistory.delivery_date <= end_d)

    rows = (await db.execute(stmt.limit(150))).scalars().all()
    matched = []
    totals_by_currency: Dict[str, float] = {}

    for dh in rows:
        order_no = dh.order.order_no if dh.order else "-"
        partner_name = dh.order.partner.name if (dh.order and dh.order.partner) else "-"
        override_name = dh.override_partner.name if dh.override_partner else None
        item_dicts = []
        item_haystack = []
        dh_amount = 0.0
        for dhi in (dh.items or []):
            oi = dhi.order_item
            pname = (oi.product.name if (oi and oi.product) else (oi.product_name if oi else "-"))
            spec = (oi.product.specification if (oi and oi.product) else "") or ""
            uprice = float(oi.unit_price or 0) if oi else 0.0
            curr = (oi.currency if oi else None) or "KRW"
            amt = float(dhi.quantity or 0) * uprice
            dh_amount += amt
            item_haystack.append(f"{pname} {spec}".lower())
            item_dicts.append({
                "product_name": pname,
                "specification": spec,
                "quantity": int(dhi.quantity or 0),
                "unit_price": uprice,
                "amount": amt,
                "currency": curr,
            })

        if keyword:
            haystack = " ".join([
                (dh.delivery_no or "").lower(),
                (dh.invoice_no or "").lower(),
                order_no.lower(),
                partner_name.lower(),
                (override_name or "").lower(),
                (dh.note or "").lower(),
                " ".join(item_haystack),
            ])
            if not all(tok in haystack for tok in keyword.split()):
                continue

        for it in item_dicts:
            curr = it["currency"]
            totals_by_currency[curr] = totals_by_currency.get(curr, 0.0) + it["amount"]

        matched.append({
            "delivery_no": dh.delivery_no or f"DLV#{dh.id}",
            "delivery_date": dh.delivery_date.isoformat() if dh.delivery_date else None,
            "tax_invoice_date": dh.tax_invoice_date.isoformat() if dh.tax_invoice_date else None,
            "order_no": order_no,
            "partner_name": partner_name,
            "override_partner_name": override_name,
            "is_export": bool(dh.is_export),
            "invoice_no": dh.invoice_no or "",
            "statement_issued": bool(dh.statement_json),
            "delivery_amount": round(dh_amount, 2),
            "note": dh.note or "",
            "items": item_dicts[:10],
        })

    return {
        "keyword": keyword,
        "matched_count": len(matched),
        "total_delivery_amount_by_currency": {k: round(v, 2) for k, v in totals_by_currency.items()},
        "items": matched[:25],
    }


async def _tool_query_production(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    keyword = str(args.get("keyword") or "").strip().lower()
    status_filter = str(args.get("status_filter") or "ACTIVE").strip().upper()
    start_d = _parse_date_opt(args.get("start_date"))
    end_d = _parse_date_opt(args.get("end_date"))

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
            selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.equipment),
        )
        .order_by(desc(ProductionPlan.plan_date), desc(ProductionPlan.id))
    )
    if status_filter == "COMPLETED":
        plan_stmt = plan_stmt.where(ProductionPlan.status == ProductionStatus.COMPLETED)
    elif status_filter == "CANCELED":
        plan_stmt = plan_stmt.where(ProductionPlan.status == ProductionStatus.CANCELED)
    elif status_filter != "ALL":
        plan_stmt = plan_stmt.where(ProductionPlan.status.in_(active_statuses))

    if start_d:
        plan_stmt = plan_stmt.where(ProductionPlan.plan_date >= start_d)
    if end_d:
        plan_stmt = plan_stmt.where(ProductionPlan.plan_date <= end_d)

    plans = (await db.execute(plan_stmt.limit(60))).scalars().all()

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
            worker_name = item.worker.name if item.worker else (item.partner_name or "미배정")
            eq_name = item.equipment.name if item.equipment else (item.work_center or "")

            entry = by_product.setdefault(pid, {
                "source_type": source_type,
                "ref_no": ref_no,
                "partner_name": partner_name,
                "plan_date": plan.plan_date.isoformat() if plan.plan_date else None,
                "actual_completion_date": plan.actual_completion_date.isoformat() if plan.actual_completion_date else None,
                "delivery_date": delivery_date,
                "plan_status": _enum_val(plan.status),
                "product_name": pname,
                "specification": pspec or "",
                "quantity": int(item.quantity or item.gross_quantity or 0),
                "total_steps": 0,
                "completed_steps": 0,
                "active_processes": [],
                "_search_text": f"{pname} {pspec} {ref_no} {partner_name}".lower(),
            })
            entry["_search_text"] += f" {item.process_name} {worker_name} {eq_name}".lower()
            entry["total_steps"] += 1
            st_val = _enum_val(item.status)
            if st_val == "COMPLETED":
                entry["completed_steps"] += 1
            else:
                entry["active_processes"].append({
                    "process_name": item.process_name,
                    "course_type": item.course_type,
                    "status": st_val,
                    "worker_or_partner": worker_name,
                    "equipment": eq_name,
                })

        for entry in by_product.values():
            hay = entry.pop("_search_text", "")
            if keyword and not all(tok in hay for tok in keyword.split()):
                continue
            entry["active_processes"] = entry["active_processes"][:5]
            production_entries.append(entry)

    # 생산계획 수립 전 대기중인 재고생산 요청도 포함
    if status_filter in ("ACTIVE", "ALL"):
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
            partner_name = sp.partner.name if sp.partner else "사내 재고"
            hay = f"{pname} {pspec} {ref_no} {partner_name}".lower()
            if keyword and not all(tok in hay for tok in keyword.split()):
                continue
            production_entries.append({
                "source_type": "재고생산(계획대기)",
                "ref_no": ref_no,
                "partner_name": partner_name,
                "plan_date": sp.request_date.isoformat() if sp.request_date else None,
                "delivery_date": sp.target_date.isoformat() if sp.target_date else None,
                "plan_status": _enum_val(sp.status),
                "product_name": pname,
                "specification": pspec or "",
                "quantity": int(sp.quantity or 0),
                "total_steps": 0,
                "completed_steps": 0,
                "active_processes": [],
            })

    return {
        "keyword": keyword,
        "status_filter": status_filter,
        "count": len(production_entries),
        "items": production_entries[:25],
    }


async def _tool_query_purchasing(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    keyword = str(args.get("keyword") or "").strip().lower()
    purchase_type = str(args.get("purchase_type") or "ALL").strip().upper()
    status_filter = str(args.get("status_filter") or "ALL").strip().upper()
    start_d = _parse_date_opt(args.get("start_date"))
    end_d = _parse_date_opt(args.get("end_date"))
    include_mrp = bool(args.get("include_mrp_and_waits", False)) or status_filter in ("UNRECEIVED", "PENDING")

    status_map = {
        "UNRECEIVED": [PurchaseStatus.PENDING, PurchaseStatus.ORDERED, PurchaseStatus.PARTIAL],
        "PENDING": [PurchaseStatus.PENDING],
        "ORDERED": [PurchaseStatus.ORDERED],
        "PARTIAL": [PurchaseStatus.PARTIAL],
        "COMPLETED": [PurchaseStatus.COMPLETED],
        "CANCELED": [PurchaseStatus.CANCELED],
    }

    stmt = (
        select(PurchaseOrder)
        .options(
            selectinload(PurchaseOrder.partner),
            selectinload(PurchaseOrder.order),
            selectinload(PurchaseOrder.items).selectinload(PurchaseOrderItem.product),
        )
        .order_by(desc(PurchaseOrder.order_date), desc(PurchaseOrder.id))
    )
    if purchase_type in ("PART", "CONSUMABLE"):
        stmt = stmt.where(PurchaseOrder.purchase_type == purchase_type)
    if status_filter in status_map:
        stmt = stmt.where(PurchaseOrder.status.in_(status_map[status_filter]))
    if start_d:
        stmt = stmt.where(PurchaseOrder.order_date >= start_d)
    if end_d:
        stmt = stmt.where(PurchaseOrder.order_date <= end_d)

    rows = (await db.execute(stmt.limit(120))).scalars().all()
    matched = []
    totals_by_currency: Dict[str, float] = {}

    for po in rows:
        partner_name = po.partner.name if po.partner else "-"
        related_so = po.order.order_no if po.order else ""
        item_dicts = []
        item_hay = []
        for it in (po.items or []):
            pname = it.product.name if it.product else f"품목#{it.product_id}"
            spec = (it.product.specification if it.product else "") or (it.order_size or "")
            curr = it.currency or "KRW"
            qty = int(it.quantity or 0)
            recv = int(it.received_quantity or 0)
            item_hay.append(f"{pname} {spec} {it.material or ''}".lower())
            item_dicts.append({
                "product_name": pname,
                "specification": spec,
                "quantity": qty,
                "received_quantity": recv,
                "remaining_quantity": max(0, qty - recv),
                "unit_price": float(it.unit_price or 0),
                "currency": curr,
            })

        if keyword:
            hay = " ".join([
                (po.order_no or "").lower(),
                partner_name.lower(),
                related_so.lower(),
                (po.note or "").lower(),
                " ".join(item_hay),
            ])
            if not all(tok in hay for tok in keyword.split()):
                continue

        if po.status != PurchaseStatus.CANCELED:
            for it in (po.items or []):
                curr = it.currency or "KRW"
                totals_by_currency[curr] = totals_by_currency.get(curr, 0.0) + float((it.quantity or 0) * (it.unit_price or 0))

        matched.append({
            "order_no": po.order_no or f"PO#{po.id}",
            "purchase_type": po.purchase_type or "PART",
            "is_import": bool(po.is_import),
            "partner_name": partner_name,
            "order_date": po.order_date.isoformat() if po.order_date else None,
            "delivery_date": po.delivery_date.isoformat() if po.delivery_date else None,
            "actual_delivery_date": po.actual_delivery_date.isoformat() if po.actual_delivery_date else None,
            "status": _enum_val(po.status),
            "total_amount": float(po.total_amount or 0),
            "related_sales_order_no": related_so,
            "items": item_dicts[:10],
        })

    result: Dict[str, Any] = {
        "keyword": keyword,
        "purchase_type": purchase_type,
        "status_filter": status_filter,
        "matched_count": len(matched),
        "amount_totals_by_currency": {k: round(v, 2) for k, v in totals_by_currency.items()},
        "items": matched[:25],
    }

    if include_mrp:
        mrp_rows = (
            await db.execute(
                select(MaterialRequirement)
                .options(selectinload(MaterialRequirement.product), selectinload(MaterialRequirement.order))
                .where(MaterialRequirement.status == "PENDING", MaterialRequirement.shortage_quantity > 0)
                .order_by(desc(MaterialRequirement.created_at))
                .limit(20)
            )
        ).scalars().all()
        mrp_list = []
        for mr in mrp_rows:
            pname = mr.product.name if mr.product else f"품목#{mr.product_id}"
            if keyword and keyword not in pname.lower():
                continue
            mrp_list.append({
                "product_name": pname,
                "specification": mr.product.specification if mr.product else "",
                "order_no": mr.order.order_no if mr.order else "",
                "required_quantity": int(mr.required_quantity or 0),
                "current_stock": int(mr.current_stock or 0),
                "shortage_quantity": int(mr.shortage_quantity or 0),
            })
        result["pending_mrp_shortages"] = mrp_list[:15]

        wait_rows = (
            await db.execute(
                select(ConsumablePurchaseWait)
                .options(selectinload(ConsumablePurchaseWait.product))
                .where(ConsumablePurchaseWait.status == "PENDING")
                .order_by(desc(ConsumablePurchaseWait.created_at))
                .limit(20)
            )
        ).scalars().all()
        result["pending_consumable_waits"] = [
            {
                "item_name": w.product.name if w.product else (w.requested_item_name or "-"),
                "spec": (w.product.specification if w.product else w.requested_spec) or "",
                "quantity": int(w.quantity or 0),
                "requester_name": w.requester_name or "",
                "remarks": w.remarks or "",
            }
            for w in wait_rows[:15]
        ]

    return result


async def _tool_query_outsourcing(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    keyword = str(args.get("keyword") or "").strip().lower()
    status_filter = str(args.get("status_filter") or "ALL").strip().upper()
    start_d = _parse_date_opt(args.get("start_date"))
    end_d = _parse_date_opt(args.get("end_date"))

    status_map = {
        "ACTIVE": [
            OutsourcingStatus.QUOTATION,
            OutsourcingStatus.QUOTATION_COMPLETE,
            OutsourcingStatus.PENDING,
            OutsourcingStatus.ORDERED,
        ],
        "QUOTATION": [OutsourcingStatus.QUOTATION, OutsourcingStatus.QUOTATION_COMPLETE],
        "PENDING": [OutsourcingStatus.PENDING],
        "ORDERED": [OutsourcingStatus.ORDERED],
        "COMPLETED": [OutsourcingStatus.COMPLETED],
        "CANCELED": [OutsourcingStatus.CANCELED],
    }

    stmt = (
        select(OutsourcingOrder)
        .options(
            selectinload(OutsourcingOrder.partner),
            selectinload(OutsourcingOrder.order),
            selectinload(OutsourcingOrder.items).selectinload(OutsourcingOrderItem.product),
            selectinload(OutsourcingOrder.items).selectinload(OutsourcingOrderItem.production_plan_item),
        )
        .order_by(desc(OutsourcingOrder.order_date), desc(OutsourcingOrder.id))
    )
    if status_filter in status_map:
        stmt = stmt.where(OutsourcingOrder.status.in_(status_map[status_filter]))
    if start_d:
        stmt = stmt.where(OutsourcingOrder.order_date >= start_d)
    if end_d:
        stmt = stmt.where(OutsourcingOrder.order_date <= end_d)

    rows = (await db.execute(stmt.limit(120))).scalars().all()
    matched = []
    total_amount = 0.0

    for oo in rows:
        partner_name = oo.partner.name if oo.partner else "-"
        related_so = oo.order.order_no if oo.order else ""
        item_dicts = []
        item_hay = []
        for it in (oo.items or []):
            pname = it.product.name if it.product else "-"
            proc = it.production_plan_item.process_name if it.production_plan_item else ""
            item_hay.append(f"{pname} {proc}".lower())
            item_dicts.append({
                "product_name": pname,
                "process_name": proc,
                "quantity": int(it.quantity or 0),
                "unit_price": float(it.unit_price or 0),
                "status": _enum_val(it.status),
            })

        if keyword:
            hay = " ".join([
                (oo.order_no or "").lower(),
                partner_name.lower(),
                related_so.lower(),
                (oo.note or "").lower(),
                " ".join(item_hay),
            ])
            if not all(tok in hay for tok in keyword.split()):
                continue

        if oo.status != OutsourcingStatus.CANCELED:
            total_amount += float(oo.total_amount or 0)

        matched.append({
            "order_no": oo.order_no or f"OS#{oo.id}",
            "partner_name": partner_name,
            "order_date": oo.order_date.isoformat() if oo.order_date else None,
            "delivery_date": oo.delivery_date.isoformat() if oo.delivery_date else None,
            "actual_delivery_date": oo.actual_delivery_date.isoformat() if oo.actual_delivery_date else None,
            "status": _enum_val(oo.status),
            "total_amount": float(oo.total_amount or 0),
            "related_sales_order_no": related_so,
            "items": item_dicts[:10],
        })

    return {
        "keyword": keyword,
        "status_filter": status_filter,
        "matched_count": len(matched),
        "total_amount": round(total_amount, 2),
        "items": matched[:25],
    }


async def _tool_query_inventory(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    keyword = str(args.get("keyword") or "").strip()
    item_type = str(args.get("item_type") or "").strip().upper()
    include_transactions = bool(args.get("include_transactions", False))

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

    res: Dict[str, Any] = {
        "keyword": keyword,
        "item_type": item_type or "ALL",
        "count": len(items),
        "items": items,
    }

    if include_transactions:
        tx_stmt = (
            select(StockTransaction)
            .options(selectinload(StockTransaction.stock).selectinload(Stock.product))
            .order_by(desc(StockTransaction.created_at), desc(StockTransaction.id))
            .limit(60)
        )
        tx_rows = (await db.execute(tx_stmt)).scalars().all()
        kw_low = keyword.lower()
        tx_list = []
        for tx in tx_rows:
            prod = tx.stock.product if tx.stock else None
            pname = prod.name if prod else "-"
            spec = prod.specification if prod else ""
            ref = tx.reference or ""
            if kw_low and kw_low not in pname.lower() and kw_low not in (spec or "").lower() and kw_low not in ref.lower():
                continue
            tx_list.append({
                "date": tx.created_at.strftime("%Y-%m-%d %H:%M") if tx.created_at else None,
                "product_name": pname,
                "specification": spec or "",
                "transaction_type": _enum_val(tx.transaction_type),
                "quantity": int(tx.quantity or 0),
                "reference": ref,
            })
            if len(tx_list) >= 25:
                break
        res["recent_transactions"] = tx_list

    return res


async def _tool_query_quality_and_complaints(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    category = str(args.get("category") or "ALL").strip().upper()
    keyword = str(args.get("keyword") or "").strip().lower()
    status_filter = str(args.get("status_filter") or "ALL").strip().upper()
    start_d = _parse_date_opt(args.get("start_date"))
    end_d = _parse_date_opt(args.get("end_date"))

    result: Dict[str, Any] = {"category": category, "keyword": keyword, "status_filter": status_filter}

    if category in ("ALL", "DEFECT"):
        d_stmt = (
            select(QualityDefect)
            .options(
                selectinload(QualityDefect.order).selectinload(SalesOrder.partner),
                selectinload(QualityDefect.plan_item).selectinload(ProductionPlanItem.product),
            )
            .order_by(desc(QualityDefect.defect_date), desc(QualityDefect.id))
        )
        if status_filter == "OPEN":
            d_stmt = d_stmt.where(QualityDefect.status == "OCCURRED")
        elif status_filter == "RESOLVED":
            d_stmt = d_stmt.where(QualityDefect.status == "RESOLVED")
        rows = (await db.execute(d_stmt.limit(60))).scalars().all()
        defects = []
        for d in rows:
            ddate = d.defect_date.date() if d.defect_date else None
            if start_d and ddate and ddate < start_d:
                continue
            if end_d and ddate and ddate > end_d:
                continue
            order_no = d.order.order_no if d.order else ""
            partner_name = d.order.partner.name if (d.order and d.order.partner) else "-"
            pname = d.plan_item.product.name if (d.plan_item and d.plan_item.product) else "-"
            proc = d.plan_item.process_name if d.plan_item else "-"
            hay = f"{order_no} {partner_name} {pname} {proc} {d.defect_reason or ''}".lower()
            if keyword and not all(tok in hay for tok in keyword.split()):
                continue
            defects.append({
                "defect_date": ddate.isoformat() if ddate else None,
                "order_no": order_no,
                "partner_name": partner_name,
                "product_name": pname,
                "process_name": proc,
                "defect_reason": d.defect_reason,
                "quantity": int(d.quantity or 0),
                "amount": float(d.amount or 0),
                "status": _enum_val(d.status),
                "resolution_note": d.resolution_note or "",
            })
        result["defects"] = defects[:20]

    if category in ("ALL", "COMPLAINT"):
        c_stmt = (
            select(CustomerComplaint)
            .options(
                selectinload(CustomerComplaint.partner),
                selectinload(CustomerComplaint.order),
                selectinload(CustomerComplaint.delivery_history),
            )
            .order_by(desc(CustomerComplaint.receipt_date), desc(CustomerComplaint.id))
        )
        if status_filter == "OPEN":
            c_stmt = c_stmt.where(CustomerComplaint.status.in_([ComplaintStatus.RECEIVED, ComplaintStatus.IN_PROGRESS]))
        elif status_filter == "RESOLVED":
            c_stmt = c_stmt.where(CustomerComplaint.status == ComplaintStatus.COMPLETED)
        if start_d:
            c_stmt = c_stmt.where(CustomerComplaint.receipt_date >= start_d)
        if end_d:
            c_stmt = c_stmt.where(CustomerComplaint.receipt_date <= end_d)
        c_rows = (await db.execute(c_stmt.limit(60))).scalars().all()
        complaints = []
        for c in c_rows:
            partner_name = c.partner.name if c.partner else "-"
            order_no = c.order.order_no if c.order else ""
            deliv_no = c.delivery_history.delivery_no if c.delivery_history else ""
            hay = f"{partner_name} {order_no} {deliv_no} {c.content or ''} {c.action_note or ''}".lower()
            if keyword and not all(tok in hay for tok in keyword.split()):
                continue
            complaints.append({
                "receipt_date": c.receipt_date.isoformat() if c.receipt_date else None,
                "partner_name": partner_name,
                "order_no": order_no,
                "delivery_no": deliv_no,
                "content": c.content,
                "action_note": c.action_note or "",
                "status": _enum_val(c.status),
            })
        result["complaints"] = complaints[:20]

    if category == "INSPECTION":
        ir_stmt = (
            select(InspectionResult)
            .options(
                selectinload(InspectionResult.work_order)
                .selectinload(WorkOrder.plan_item)
                .selectinload(ProductionPlanItem.product)
            )
            .order_by(desc(InspectionResult.inspection_date), desc(InspectionResult.id))
            .limit(30)
        )
        ir_rows = (await db.execute(ir_stmt)).scalars().all()
        inspections = []
        for ir in ir_rows:
            wo = ir.work_order
            pname = wo.plan_item.product.name if (wo and wo.plan_item and wo.plan_item.product) else "-"
            proc = wo.process_name if wo else "-"
            if keyword and keyword not in pname.lower() and keyword not in proc.lower():
                continue
            inspections.append({
                "inspection_date": ir.inspection_date.isoformat() if ir.inspection_date else None,
                "product_name": pname,
                "process_name": proc,
                "inspector_name": ir.inspector_name or "",
                "is_passed": bool(ir.is_passed),
                "result_data": ir.result_data or "",
            })
        ip_rows = (await db.execute(select(InspectionProcess).limit(30))).scalars().all()
        result["inspection_results"] = inspections[:20]
        result["inspection_standards"] = [
            {
                "check_item": ip.check_item,
                "spec_min": ip.spec_min,
                "spec_max": ip.spec_max,
                "unit": ip.unit or "",
            }
            for ip in ip_rows
        ]

    return result


async def _tool_query_approvals(
    db: AsyncSession, current_user: Staff, args: Dict[str, Any]
) -> Dict[str, Any]:
    is_admin = _is_admin_user(current_user)
    doc_type = str(args.get("doc_type") or "").strip().upper()
    status_filter = str(args.get("status_filter") or "ALL").strip().upper()
    author_name = str(args.get("author_name") or "").strip()
    keyword = str(args.get("keyword") or "").strip().lower()

    # RBAC: 비관리자는 본인 기안 또는 본인이 결재선에 포함된 문서만 조회 가능
    if not is_admin:
        if author_name and author_name not in (current_user.name, "나", "본인", "내"):
            return {
                "access_denied": True,
                "message": "권한이 제한되어 있습니다. 일반 직원은 본인이 기안하거나 결재선에 포함된 전자결재 문서만 조회할 수 있습니다.",
            }

    stmt = (
        select(ApprovalDocument)
        .options(
            selectinload(ApprovalDocument.author),
            selectinload(ApprovalDocument.steps).selectinload(ApprovalStep.approver),
        )
        .where(ApprovalDocument.deleted_at.is_(None))
        .order_by(desc(ApprovalDocument.created_at), desc(ApprovalDocument.id))
    )

    if not is_admin:
        my_step_doc_ids = select(ApprovalStep.document_id).where(ApprovalStep.approver_id == current_user.id)
        stmt = stmt.where(
            or_(
                ApprovalDocument.author_id == current_user.id,
                ApprovalDocument.id.in_(my_step_doc_ids),
            )
        )
    elif author_name and author_name not in ("전체", "모두"):
        if author_name in ("나", "본인", "내"):
            stmt = stmt.where(ApprovalDocument.author_id == current_user.id)
        else:
            st_ids = select(Staff.id).where(Staff.name.ilike(f"%{author_name}%"))
            stmt = stmt.where(ApprovalDocument.author_id.in_(st_ids))

    if doc_type:
        stmt = stmt.where(ApprovalDocument.doc_type == doc_type)
    if status_filter == "PENDING" or status_filter == "MY_TURN":
        stmt = stmt.where(ApprovalDocument.status.in_([ApprovalStatus.PENDING, ApprovalStatus.IN_PROGRESS]))
    elif status_filter in ("COMPLETED", "REJECTED", "CANCELLED"):
        stmt = stmt.where(ApprovalDocument.status == status_filter)

    rows = (await db.execute(stmt.limit(100))).scalars().all()
    items = []
    for doc in rows:
        if status_filter == "MY_TURN":
            is_my_turn = any(
                st.approver_id == current_user.id
                and st.sequence == doc.current_sequence
                and st.status == "PENDING"
                for st in (doc.steps or [])
            )
            if not is_my_turn:
                continue

        aname = doc.author.name if doc.author else "-"
        if keyword and keyword not in (doc.title or "").lower() and keyword not in aname.lower() and keyword not in (doc.doc_type or "").lower():
            continue

        items.append({
            "id": doc.id,
            "doc_type": doc.doc_type,
            "title": doc.title,
            "author_name": aname,
            "status": _enum_val(doc.status),
            "current_sequence": doc.current_sequence,
            "created_at": doc.created_at.strftime("%Y-%m-%d") if doc.created_at else None,
            "rejection_reason": doc.rejection_reason or "",
            "steps": [
                {
                    "sequence": st.sequence,
                    "approver_name": st.approver.name if st.approver else "-",
                    "status": st.status,
                    "processed_at": st.processed_at.strftime("%Y-%m-%d %H:%M") if st.processed_at else None,
                }
                for st in sorted(doc.steps or [], key=lambda x: x.sequence)
            ],
        })

    return {
        "status_filter": status_filter,
        "matched_count": len(items),
        "items": items[:25],
    }


async def _tool_query_settlement_and_dashboard(db: AsyncSession, args: Dict[str, Any]) -> Dict[str, Any]:
    now = now_kst()
    year = int(args.get("year") or now.year)
    month_raw = args.get("month")
    month = int(month_raw) if month_raw not in (None, "", 0) else None
    if month is not None and not (1 <= month <= 12):
        month = None

    # 1. 마스터 현황 카운트
    partner_cnt = int((await db.execute(select(func.count(Partner.id)))).scalar() or 0)
    product_cnt = int((await db.execute(select(func.count(Product.id)))).scalar() or 0)
    staff_cnt = int((await db.execute(select(func.count(Staff.id)).where(Staff.is_active == True))).scalar() or 0)  # noqa: E712

    # 2. 수주 집계 (취소 제외)
    so_q = (
        select(
            SalesOrder.order_date,
            SalesOrderItem.quantity,
            SalesOrderItem.unit_price,
            SalesOrderItem.currency,
            Partner.name.label("partner_name"),
        )
        .select_from(SalesOrder)
        .join(SalesOrderItem, SalesOrder.id == SalesOrderItem.order_id)
        .outerjoin(Partner, SalesOrder.partner_id == Partner.id)
        .where(
            SalesOrder.status != OrderStatus.CANCELLED,
            extract("year", SalesOrder.order_date) == year,
        )
    )
    if month:
        so_q = so_q.where(extract("month", SalesOrder.order_date) == month)
    so_rows = (await db.execute(so_q)).all()

    orders_by_currency: Dict[str, float] = {}
    orders_by_partner: Dict[str, float] = {}
    orders_by_month: Dict[int, float] = {}
    for r in so_rows:
        amt = float((r.quantity or 0) * (r.unit_price or 0))
        curr = r.currency or "KRW"
        orders_by_currency[curr] = orders_by_currency.get(curr, 0.0) + amt
        if curr == "KRW":
            pname = r.partner_name or "-"
            orders_by_partner[pname] = orders_by_partner.get(pname, 0.0) + amt
            if r.order_date:
                orders_by_month[r.order_date.month] = orders_by_month.get(r.order_date.month, 0.0) + amt

    # 3. 매출 집계 (납품 완료 + 거래명세서 발행된 부분납품, 계산서 발행일 우선 기준)
    eff_sales_date = func.coalesce(DeliveryHistory.tax_invoice_date, DeliveryHistory.delivery_date)
    dlv_q = (
        select(
            DeliveryHistory.delivery_date,
            DeliveryHistory.tax_invoice_date,
            DeliveryHistory.statement_json,
            SalesOrder.status.label("so_status"),
            DeliveryHistoryItem.quantity,
            SalesOrderItem.unit_price,
            SalesOrderItem.currency,
            Partner.name.label("partner_name"),
        )
        .select_from(DeliveryHistory)
        .join(DeliveryHistoryItem, DeliveryHistory.id == DeliveryHistoryItem.delivery_id)
        .join(SalesOrderItem, DeliveryHistoryItem.order_item_id == SalesOrderItem.id)
        .join(SalesOrder, DeliveryHistory.order_id == SalesOrder.id)
        .outerjoin(Partner, SalesOrder.partner_id == Partner.id)
        .where(
            extract("year", eff_sales_date) == year,
            or_(
                SalesOrder.status.in_([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED]),
                and_(
                    SalesOrder.status == OrderStatus.PARTIALLY_DELIVERED,
                    DeliveryHistory.statement_json.isnot(None),
                ),
            ),
        )
    )
    if month:
        dlv_q = dlv_q.where(extract("month", eff_sales_date) == month)
    dlv_rows = (await db.execute(dlv_q)).all()

    sales_by_currency: Dict[str, float] = {}
    sales_by_partner: Dict[str, float] = {}
    sales_by_month: Dict[int, float] = {}
    for r in dlv_rows:
        if r.so_status == OrderStatus.PARTIALLY_DELIVERED and isinstance(r.statement_json, dict) and set(r.statement_json.keys()) == {"extra_statements"}:
            continue
        amt = float((r.quantity or 0) * (r.unit_price or 0))
        curr = r.currency or "KRW"
        sales_by_currency[curr] = sales_by_currency.get(curr, 0.0) + amt
        if curr == "KRW":
            pname = r.partner_name or "-"
            sales_by_partner[pname] = sales_by_partner.get(pname, 0.0) + amt
            eff_d = r.tax_invoice_date or r.delivery_date
            if eff_d:
                sales_by_month[eff_d.month] = sales_by_month.get(eff_d.month, 0.0) + amt

    # 4. 매입 집계 (구매입고 + 외주완료)
    po_q = (
        select(
            PurchaseOrder.purchase_type,
            PurchaseOrder.actual_delivery_date,
            PurchaseOrderItem.quantity,
            PurchaseOrderItem.unit_price,
            PurchaseOrderItem.currency,
            Partner.name.label("partner_name"),
        )
        .select_from(PurchaseOrder)
        .join(PurchaseOrderItem, PurchaseOrder.id == PurchaseOrderItem.purchase_order_id)
        .outerjoin(Partner, PurchaseOrder.partner_id == Partner.id)
        .where(
            PurchaseOrder.status == PurchaseStatus.COMPLETED,
            PurchaseOrder.actual_delivery_date.isnot(None),
            extract("year", PurchaseOrder.actual_delivery_date) == year,
        )
    )
    if month:
        po_q = po_q.where(extract("month", PurchaseOrder.actual_delivery_date) == month)
    po_rows = (await db.execute(po_q)).all()

    purchases_by_currency: Dict[str, float] = {}
    purchases_by_category_krw: Dict[str, float] = {"PART": 0.0, "CONSUMABLE": 0.0, "OUTSOURCING": 0.0}
    for r in po_rows:
        amt = float((r.quantity or 0) * (r.unit_price or 0))
        curr = r.currency or "KRW"
        cat = r.purchase_type or "PART"
        purchases_by_currency[curr] = purchases_by_currency.get(curr, 0.0) + amt
        if curr == "KRW":
            purchases_by_category_krw[cat] = purchases_by_category_krw.get(cat, 0.0) + amt

    oo_q = (
        select(
            OutsourcingOrder.actual_delivery_date,
            OutsourcingOrderItem.quantity,
            OutsourcingOrderItem.unit_price,
        )
        .select_from(OutsourcingOrder)
        .join(OutsourcingOrderItem, OutsourcingOrder.id == OutsourcingOrderItem.outsourcing_order_id)
        .where(
            OutsourcingOrder.status == OutsourcingStatus.COMPLETED,
            OutsourcingOrder.actual_delivery_date.isnot(None),
            extract("year", OutsourcingOrder.actual_delivery_date) == year,
        )
    )
    if month:
        oo_q = oo_q.where(extract("month", OutsourcingOrder.actual_delivery_date) == month)
    oo_rows = (await db.execute(oo_q)).all()
    for r in oo_rows:
        amt = float((r.quantity or 0) * (r.unit_price or 0))
        purchases_by_currency["KRW"] = purchases_by_currency.get("KRW", 0.0) + amt
        purchases_by_category_krw["OUTSOURCING"] = purchases_by_category_krw.get("OUTSOURCING", 0.0) + amt

    top_order_partners = sorted(orders_by_partner.items(), key=lambda x: x[1], reverse=True)[:10]
    top_sales_partners = sorted(sales_by_partner.items(), key=lambda x: x[1], reverse=True)[:10]

    return {
        "period": f"{year}-{month:02d}" if month else f"{year}년 전체",
        "master_counts": {
            "partners": partner_cnt,
            "products": product_cnt,
            "active_staff": staff_cnt,
        },
        "orders_summary": {
            "totals_by_currency": {k: round(v, 2) for k, v in orders_by_currency.items()},
            "top_partners_krw": [{"partner": k, "amount": round(v, 2)} for k, v in top_order_partners],
            "monthly_krw": {f"{m:02d}월": round(orders_by_month[m], 2) for m in sorted(orders_by_month)},
        },
        "sales_summary": {
            "totals_by_currency": {k: round(v, 2) for k, v in sales_by_currency.items()},
            "top_partners_krw": [{"partner": k, "amount": round(v, 2)} for k, v in top_sales_partners],
            "monthly_krw": {f"{m:02d}월": round(sales_by_month[m], 2) for m in sorted(sales_by_month)},
        },
        "purchases_summary": {
            "totals_by_currency": {k: round(v, 2) for k, v in purchases_by_currency.items()},
            "by_category_krw": {k: round(v, 2) for k, v in purchases_by_category_krw.items()},
        },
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
            "attendance_status": _enum_val(r.attendance_status) if r.attendance_status else None,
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
    start_d = _parse_date_opt(args.get("start_date"), today - timedelta(days=30))
    end_d = _parse_date_opt(args.get("end_date"), today)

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
                "name": "query_partners",
                "description": "사내 MES DB에서 거래처(매출처·매입처·외주처) 정보, 사업자번호, 대표자, 연락처, 주소, 담당자 명단을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "keyword": {"type": "STRING", "description": "거래처명, 담당자명, 전화번호, 사업자번호 키워드. 전체 조회 시 빈 문자열."},
                        "partner_type": {"type": "STRING", "description": "거래처 구분: CUSTOMER(매출처), SUPPLIER(매입처), SUBCONTRACTOR(외주처), 전체 시 빈 문자열."},
                    },
                },
            },
            {
                "name": "query_basics_info",
                "description": "기초정보(자사 회사정보 COMPANY, 사원 명단 및 내선/연락처 STAFF, 부서 조직도 DEPARTMENTS, 공정 마스터 PROCESSES, 공용관리 당번표 COMMON_DUTY)를 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "category": {"type": "STRING", "description": "COMPANY | STAFF | DEPARTMENTS | PROCESSES | COMMON_DUTY 중 선택"},
                        "keyword": {"type": "STRING", "description": "검색 키워드 (이름, 부서, 공정명, 당번명 등). 전체 시 빈 문자열."},
                        "start_date": {"type": "STRING", "description": "COMMON_DUTY 조회 시작일 YYYY-MM-DD (선택)"},
                        "end_date": {"type": "STRING", "description": "COMMON_DUTY 조회 종료일 YYYY-MM-DD (선택)"},
                    },
                    "required": ["category"],
                },
            },
            {
                "name": "query_equipments_and_instruments",
                "description": "공정 장비(설비) 현황 및 고장/수리 이력, 측정기(계측기) 목록 및 교정 예정일/이력을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "category": {"type": "STRING", "description": "ALL | EQUIPMENT | INSTRUMENT"},
                        "keyword": {"type": "STRING", "description": "장비명, 측정기명, 코드, 위치, 시리얼번호 키워드 (선택)"},
                        "include_history": {"type": "BOOLEAN", "description": "고장/수리/교정 이력 포함 여부"},
                    },
                },
            },
            {
                "name": "query_products_and_bom",
                "description": "등록된 생산제품·부품·소모품 마스터 정보(규격, 재질, 단가, 거래처, 표준공정 라우팅, BOM 자재구성, 역전개 사용처, 단가변동 이력)를 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "keyword": {"type": "STRING", "description": "품명, 규격, 재질 키워드. 전체 조회 시 빈 문자열."},
                        "item_type": {"type": "STRING", "description": "PRODUCED(생산제품), PART(부품), CONSUMABLE(소모품). 전체 시 빈 문자열."},
                    },
                },
            },
            {
                "name": "query_estimates",
                "description": "견적서 목록, 수출 견적(Offer No.), 견적 거래처, 품목 및 견적 금액을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "keyword": {"type": "STRING", "description": "거래처명, Offer No., 품명, 비고 키워드 (선택)"},
                        "start_date": {"type": "STRING", "description": "견적일 시작 YYYY-MM-DD (선택)"},
                        "end_date": {"type": "STRING", "description": "견적일 종료 YYYY-MM-DD (선택)"},
                        "export_only": {"type": "BOOLEAN", "description": "수출 견적만 조회 시 true"},
                    },
                },
            },
            {
                "name": "query_sales_orders",
                "description": "수주관리 내역(수주번호, 고객사, 수주일, 납기일, 수주 상태, 품목별 수주/납품/잔여 수량 및 금액)을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "keyword": {"type": "STRING", "description": "수주번호, 거래처명, 품명, 규격 키워드 (선택)"},
                        "status_filter": {"type": "STRING", "description": "ALL | UNCOMPLETED(미납/진행중) | PENDING | CONFIRMED | PRODUCTION_COMPLETED | PARTIALLY_DELIVERED | DELIVERY_COMPLETED | CANCELLED"},
                        "start_date": {"type": "STRING", "description": "수주일 시작 YYYY-MM-DD (선택)"},
                        "end_date": {"type": "STRING", "description": "수주일 종료 YYYY-MM-DD (선택)"},
                    },
                },
            },
            {
                "name": "query_deliveries",
                "description": "납품관리 이력(납품번호, 납품일, 관련 수주번호, 납품처, 거래명세서 발행 여부, 수출 Invoice 번호, 납품 품목 및 금액)을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "keyword": {"type": "STRING", "description": "납품번호, 수주번호, 거래처명, Invoice No., 품명 키워드 (선택)"},
                        "start_date": {"type": "STRING", "description": "납품일 시작 YYYY-MM-DD (선택)"},
                        "end_date": {"type": "STRING", "description": "납품일 종료 YYYY-MM-DD (선택)"},
                    },
                },
            },
            {
                "name": "query_production",
                "description": "생산관리(생산계획, 현재 생산 진행/대기중인 품목, 완료된 생산계획, 공정별 진행현황, 작업자/배정설비, 재고생산 요청)를 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "keyword": {"type": "STRING", "description": "품명, 규격, 수주번호, 거래처, 공정명, 작업자 키워드 (선택)"},
                        "status_filter": {"type": "STRING", "description": "ACTIVE(생산중/대기 기본) | COMPLETED(완료) | ALL | CANCELED"},
                        "start_date": {"type": "STRING", "description": "계획일 시작 YYYY-MM-DD (선택)"},
                        "end_date": {"type": "STRING", "description": "계획일 종료 YYYY-MM-DD (선택)"},
                    },
                },
            },
            {
                "name": "query_purchasing",
                "description": "자재구매·소모품발주(발주번호, 매입처, 입고 상태, 미입고 잔량, 금액) 및 자재소요 부족분(MRP)·소모품 발주대기 목록을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "keyword": {"type": "STRING", "description": "발주번호, 매입처명, 품명, 수주번호 키워드 (선택)"},
                        "purchase_type": {"type": "STRING", "description": "ALL | PART(부품/자재) | CONSUMABLE(소모품)"},
                        "status_filter": {"type": "STRING", "description": "ALL | UNRECEIVED(미입고) | PENDING | ORDERED | PARTIAL | COMPLETED | CANCELED"},
                        "start_date": {"type": "STRING", "description": "발주일 시작 YYYY-MM-DD (선택)"},
                        "end_date": {"type": "STRING", "description": "발주일 종료 YYYY-MM-DD (선택)"},
                        "include_mrp_and_waits": {"type": "BOOLEAN", "description": "자재 부족분(MRP) 및 소모품 발주대기 포함 여부"},
                    },
                },
            },
            {
                "name": "query_outsourcing",
                "description": "외주발주관리(외주 발주번호, 외주처, 공정명, 견적/발주/완료 상태, 금액)를 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "keyword": {"type": "STRING", "description": "외주발주번호, 외주처명, 품명, 공정명, 수주번호 키워드 (선택)"},
                        "status_filter": {"type": "STRING", "description": "ALL | ACTIVE(진행중/견적/발주) | QUOTATION | PENDING | ORDERED | COMPLETED | CANCELED"},
                        "start_date": {"type": "STRING", "description": "발주일 시작 YYYY-MM-DD (선택)"},
                        "end_date": {"type": "STRING", "description": "발주일 종료 YYYY-MM-DD (선택)"},
                    },
                },
            },
            {
                "name": "query_inventory",
                "description": "사내 MES DB에서 제품, 부품, 소모품의 현재고 수량, 생산중 수량, 규격, 보관 위치 및 재고 입출고(수불) 이력을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "keyword": {"type": "STRING", "description": "검색할 품명 또는 규격 키워드. 전체 재고 요약 시 빈 문자열."},
                        "item_type": {"type": "STRING", "description": "품목 구분 필터: PRODUCED(생산제품), PART(부품), CONSUMABLE(소모품). 미지정 시 빈 문자열."},
                        "include_transactions": {"type": "BOOLEAN", "description": "최근 재고 입출고/조정 수불 이력을 함께 조회할지 여부"},
                    },
                },
            },
            {
                "name": "query_quality_and_complaints",
                "description": "품질 불량 발생/조치 현황, 고객 불만 접수/조치 내역, 공정 검사 결과 및 검사 기준을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "category": {"type": "STRING", "description": "ALL | DEFECT(품질불량) | COMPLAINT(고객불만) | INSPECTION(검사이력)"},
                        "keyword": {"type": "STRING", "description": "거래처, 수주번호, 품명, 사유 키워드 (선택)"},
                        "status_filter": {"type": "STRING", "description": "ALL | OPEN(미처리/진행중) | RESOLVED(처리완료)"},
                        "start_date": {"type": "STRING", "description": "조회 시작일 YYYY-MM-DD (선택)"},
                        "end_date": {"type": "STRING", "description": "조회 종료일 YYYY-MM-DD (선택)"},
                    },
                },
            },
            {
                "name": "query_approvals",
                "description": "전자결재 문서 현황(휴가원, 조퇴원, 소모품신청, 내부기안, 지출결의서, 구매발주서, 출장여비 등)과 결재 진행 단계를 조회합니다. (일반직원은 본인 관련 문서만 조회 가능)",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "doc_type": {"type": "STRING", "description": "문서 유형 코드(선택): VACATION, LEAVE_REQUEST, EARLY_LEAVE, OVERTIME, INTERNAL_DRAFT, EXPENSE_REPORT, CONSUMABLES_PURCHASE, PURCHASE_ORDER, BUSINESS_TRIP 등"},
                        "status_filter": {"type": "STRING", "description": "ALL | MY_TURN(내가 결재할 문서) | PENDING(진행중) | COMPLETED(완료) | REJECTED(반려)"},
                        "author_name": {"type": "STRING", "description": "기안자 이름 (선택)"},
                        "keyword": {"type": "STRING", "description": "문서 제목 검색 키워드 (선택)"},
                    },
                },
            },
            {
                "name": "query_settlement_and_dashboard",
                "description": "연도별/월별 결산자료 및 대시보드 요약 통계(수주 총액, 매출 총액, 매입 총액, 거래처별 실적, 마스터 등록 건수)를 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "year": {"type": "INTEGER", "description": "조회 연도(예: 2026). 미지정 시 올해."},
                        "month": {"type": "INTEGER", "description": "조회 월(1~12). 연간 전체 및 월별 추이 조회 시 생략 또는 0."},
                    },
                },
            },
            {
                "name": "query_leave_and_attendance",
                "description": "사내 MES DB에서 남은 연차 일수, 사용 연차, 근태(출퇴근, 휴가, 조퇴, 특근) 내역을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "target_staff_name": {"type": "STRING", "description": "조회할 직원 이름. 본인 조회 시 빈 문자열. 전체 조회(관리자 전용) 시 '전체'."},
                        "year": {"type": "INTEGER", "description": "조회 연도(예: 2026). 미지정 시 올해."},
                        "month": {"type": "INTEGER", "description": "근태 내역 조회 월(1~12). 미지정 시 이번 달."},
                    },
                },
            },
            {
                "name": "query_work_logs",
                "description": "사내 MES DB에서 작업일지 및 작업실적(양품/불량 수량, 공정명, 작업일자)을 조회합니다.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "target_staff_name": {"type": "STRING", "description": "조회할 작업자 이름. 본인 조회 시 빈 문자열."},
                        "start_date": {"type": "STRING", "description": "조회 시작일 YYYY-MM-DD (선택)"},
                        "end_date": {"type": "STRING", "description": "조회 종료일 YYYY-MM-DD (선택)"},
                        "keyword": {"type": "STRING", "description": "품명, 공정명 또는 비고 검색 키워드 (선택)"},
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
        timeout=(5, 25),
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


async def _dispatch_tool_call(
    fn_name: str,
    fn_args: Dict[str, Any],
    db: AsyncSession,
    current_user: Staff,
) -> Dict[str, Any]:
    if fn_name == "query_partners":
        return await _tool_query_partners(db, fn_args)
    if fn_name == "query_basics_info":
        return await _tool_query_basics_info(db, fn_args)
    if fn_name == "query_equipments_and_instruments":
        return await _tool_query_equipments_and_instruments(db, fn_args)
    if fn_name == "query_products_and_bom":
        return await _tool_query_products_and_bom(db, fn_args)
    if fn_name == "query_estimates":
        return await _tool_query_estimates(db, fn_args)
    if fn_name == "query_sales_orders":
        return await _tool_query_sales_orders(db, fn_args)
    if fn_name == "query_deliveries":
        return await _tool_query_deliveries(db, fn_args)
    if fn_name == "query_production":
        return await _tool_query_production(db, fn_args)
    if fn_name == "query_purchasing":
        return await _tool_query_purchasing(db, fn_args)
    if fn_name == "query_outsourcing":
        return await _tool_query_outsourcing(db, fn_args)
    if fn_name == "query_inventory":
        return await _tool_query_inventory(db, fn_args)
    if fn_name == "query_quality_and_complaints":
        return await _tool_query_quality_and_complaints(db, fn_args)
    if fn_name == "query_approvals":
        return await _tool_query_approvals(db, current_user, fn_args)
    if fn_name == "query_settlement_and_dashboard":
        return await _tool_query_settlement_and_dashboard(db, fn_args)
    if fn_name == "query_leave_and_attendance":
        return await _tool_query_leave_and_attendance(db, current_user, fn_args)
    if fn_name == "query_work_logs":
        return await _tool_query_work_logs(db, current_user, fn_args)
    if fn_name == "query_my_today_summary":
        return await _tool_query_my_today_summary(db, current_user)
    if fn_name == "handle_non_mes_query":
        return {"message": NON_MES_OUT_OF_SCOPE_MSG}
    return {"error": f"알 수 없는 도구: {fn_name}"}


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
        f"너는 DESIGNMECHA 사내 MES 시스템 전체 DB 조회 전용 AI 도우미다.\n"
        f"현재 날짜: {today_str}\n"
        f"로그인 사용자: {current_user.name} (권한: {'관리자(ADMIN)' if is_admin else '일반직원(USER)'})\n\n"
        "지원하는 사내 MES DB 범위:\n"
        "- 거래처(query_partners), 기초정보/사원연락망/부서/공정/당번(query_basics_info), 장비/측정기(query_equipments_and_instruments)\n"
        "- 품목/BOM/표준공정/단가(query_products_and_bom), 견적(query_estimates), 수주(query_sales_orders), 납품(query_deliveries)\n"
        "- 생산계획/생산현황(query_production), 자재구매/소모품발주/MRP(query_purchasing), 외주발주(query_outsourcing)\n"
        "- 재고/수불이력(query_inventory), 품질불량/고객불만/검사(query_quality_and_complaints)\n"
        "- 전자결재(query_approvals), 결산/매출·매입·대시보드통계(query_settlement_and_dashboard)\n"
        "- 연차/근태(query_leave_and_attendance), 작업일지(query_work_logs), 내 오늘 업무요약(query_my_today_summary)\n\n"
        "엄격한 규칙:\n"
        "1. 반드시 제공된 Function Calling 도구만 사용해 MES DB를 조회한 뒤, 조회된 결과에 근거해서만 한국어로 간결하고 정확하게 답변하라. 복합 질문은 여러 도구를 동시에 호출할 수 있다.\n"
        "2. 날씨, 뉴스, 일반 상식, 역사, 코딩, 번역, 요리, 잡담 등 사내 MES DB와 무관한 모든 질문은 예외 없이 handle_non_mes_query(category='OUT_OF_SCOPE')를 호출하라.\n"
        "3. 단순 인사나 '무엇을 물어볼 수 있어?' 같은 사용법 문의는 handle_non_mes_query(category='GREETING_OR_HELP')를 호출하라.\n"
        "4. 로그인 사용자가 일반직원(USER)인 경우, 다른 직원의 연차/근태·작업일지 또는 타인 전용 전자결재 문서를 묻더라도 절대 임의로 추정하지 말고 해당 도구를 호출해 권한 제한을 적용하라.\n"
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
        fn_name = str(fc.get("name") or "")
        fn_args = fc.get("args") or {}
        try:
            tool_res = await _dispatch_tool_call(fn_name, fn_args, db, current_user)
        except Exception as tool_exc:
            print(f"[CHATBOT] Tool '{fn_name}' error: {tool_exc}")
            try:
                await db.rollback()
            except Exception:
                pass
            tool_res = {"error": f"DB 조회 중 오류가 발생했습니다: {str(tool_exc)[:180]}"}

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
        "generationConfig": {"temperature": 0.1, "maxOutputTokens": 1800},
    }
    step2_fallback_payload = {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": contents + [
            _sanitize_model_content_for_fallback(model_content),
            {"role": "user", "parts": tool_response_parts},
        ],
        "tools": GEMINI_TOOLS_DECLARATION,
        "toolConfig": {"functionCallingConfig": {"mode": "NONE"}},
        "generationConfig": {"temperature": 0.1, "maxOutputTokens": 1800},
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
