from typing import List, Optional, Union
from fastapi import APIRouter, Depends, HTTPException, status, File, UploadFile, Response, Query
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import desc, or_, func
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload, joinedload, noload
from sqlalchemy import delete, update
from app.api import deps
from app.core.timezone import now_kst
from app.models.sales import (
    Estimate, EstimateItem, SalesOrder, SalesOrderItem, OrderStatus,
    DeliveryHistory, DeliveryHistoryItem
)
from app.schemas import sales as schemas
from app.models.product import Product, ProductProcess, BOM
from app.models.basics import Partner
from app.models.production import ProductionPlan, ProductionPlanItem, WorkOrder, WorkLogItem, ProductionStatus
from app.models.quality import InspectionResult, QualityDefect
from app.models.purchasing import PurchaseOrder, PurchaseStatus, PurchaseOrderItem, OutsourcingOrder, OutsourcingStatus, OutsourcingOrderItem, MaterialRequirement
from app.api.utils.status_cascade import complete_production_for_order
from app.utils.push import notify_production_manager
import asyncio

import uuid
from datetime import datetime, date
import os
import openpyxl
from openpyxl.styles import Font, Alignment, Border, Side
from app.core import config
import json
from app.api.utils.mrp import calculate_and_record_mrp

router = APIRouter()

# --- Estimates ---

@router.post("/estimates/", response_model=schemas.Estimate)
async def create_estimate(
    estimate_in: schemas.EstimateCreate,
    db: AsyncSession = Depends(deps.get_db)
):
    # offer_no 자동채번 (수출견적인 경우)
    offer_no = estimate_in.offer_no
    if estimate_in.is_export and not offer_no:
        date_str = now_kst().strftime("%Y%m%d")
        last_res = await db.execute(
            select(Estimate.offer_no)
            .where(Estimate.offer_no.like(f"DM{date_str}-%"))
            .order_by(desc(Estimate.offer_no))
            .limit(1)
        )
        last_no = last_res.scalar()
        if last_no:
            try:
                last_seq = int(last_no.split("-")[-1])
                new_seq = last_seq + 1
            except (ValueError, IndexError):
                new_seq = 1
        else:
            new_seq = 1
        offer_no = f"DM{date_str}-{new_seq:03d}"

    # 1. Create Estimate Header
    db_estimate = Estimate(
        partner_id=estimate_in.partner_id,
        estimate_date=estimate_in.estimate_date or now_kst().date(),
        valid_until=estimate_in.valid_until,
        total_amount=estimate_in.total_amount,
        note=estimate_in.note,
        attachment_file=estimate_in.attachment_file,
        is_export=estimate_in.is_export or False,
        offer_no=offer_no,
        messrs=estimate_in.messrs,
        freight=estimate_in.freight or 0.0,
        export_terms=estimate_in.export_terms,
    )
    db.add(db_estimate)
    await db.flush() # Get ID

    # 2. Create Items
    try:
        for item in estimate_in.items:
            db_item = EstimateItem(
                estimate_id=db_estimate.id,
                product_id=item.product_id,
                product_name=item.product_name,
                unit_price=item.unit_price,
                quantity=item.quantity,
                currency=item.currency or 'KRW',
                note=item.note
            )
            db.add(db_item)
        await db.commit()
    except Exception as e:
        if await deps.ensure_staff_columns(db, e): # Reusing the helper (it now checks SALES_ITEM_COLUMNS too)
            # Retry once
            await db.rollback()
            # We need to re-add everything... this is a bit complex in a single block.
            # But ensure_staff_columns commits the ALTER TABLE.
            # Let's just raise 500 and ask for retry if auto-fix happened.
            raise HTTPException(status_code=500, detail="Database schema was updated. Please try again.")
        raise e
    await db.refresh(db_estimate)
    
    # Eager load for response
    query = select(Estimate).options(
        selectinload(Estimate.items).selectinload(EstimateItem.product).options(
            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(Product.bom_items).selectinload(BOM.child_product)
        ),
        selectinload(Estimate.partner)
    ).where(Estimate.id == db_estimate.id)
    result = await db.execute(query)
    return result.scalars().first()

@router.get("/estimates/", response_model=List[schemas.Estimate])
async def read_estimates(
    skip: int = 0,
    limit: int = 5000,
    partner_id: Optional[int] = None,
    major_group_id: Optional[int] = None,
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
    product_name: Optional[str] = None,
    db: AsyncSession = Depends(deps.get_db)
):
    """
    Retrieve estimates with advanced filtering.
    """
    query = select(Estimate).options(
        selectinload(Estimate.items).selectinload(EstimateItem.product).options(
            noload(Product.standard_processes),
            noload(Product.bom_items),
            noload(Product.price_history)
        ),
        selectinload(Estimate.partner)
    )

    if partner_id:
        query = query.where(Estimate.partner_id == partner_id)
    
    if major_group_id:
        from app.models.product import ProductGroup
        subquery = select(EstimateItem.estimate_id).join(Product).join(ProductGroup, Product.group_id == ProductGroup.id)\
                           .where(or_(ProductGroup.id == major_group_id, ProductGroup.parent_id == major_group_id))
        query = query.where(Estimate.id.in_(subquery))

    if product_name:
        prod_subq = select(EstimateItem.estimate_id).join(Product).where(
            or_(Product.name.ilike(f"%{product_name}%"), Product.specification.ilike(f"%{product_name}%"))
        )
        partner_subq = select(Partner.id).where(Partner.name.ilike(f"%{product_name}%"))
        query = query.where(or_(
            Estimate.id.in_(prod_subq),
            Estimate.partner_id.in_(partner_subq),
        ))

    if start_date:
        query = query.where(Estimate.estimate_date >= start_date)
    if end_date:
        query = query.where(Estimate.estimate_date <= end_date)

    query = query.order_by(desc(Estimate.estimate_date), desc(Estimate.id)).offset(skip).limit(limit or 5000)

    result = await db.execute(query)
    estimates = result.scalars().all()
    for est in estimates:
        for item in est.items:
            if item.product:
                item.specification = item.product.specification
    return estimates

@router.get("/estimates/{estimate_id}", response_model=schemas.Estimate)
async def read_estimate(
    estimate_id: int,
    db: AsyncSession = Depends(deps.get_db)
):
    query = select(Estimate).options(
        selectinload(Estimate.items).selectinload(EstimateItem.product).options(
            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(Product.bom_items).selectinload(BOM.child_product)
        ),
        selectinload(Estimate.partner)
    ).where(Estimate.id == estimate_id)
    result = await db.execute(query)
    estimate = result.scalars().first()
    
    if not estimate:
        raise HTTPException(status_code=404, detail="Estimate not found")
    return estimate

@router.post("/estimates/{estimate_id}/export_excel", response_model=schemas.Estimate)
async def export_estimate_excel(
    estimate_id: int,
    db: AsyncSession = Depends(deps.get_db)
):
    query = select(Estimate).options(
        selectinload(Estimate.items).selectinload(EstimateItem.product).options(
            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(Product.bom_items).selectinload(BOM.child_product)
        ),
        selectinload(Estimate.partner)
    ).where(Estimate.id == estimate_id)
    result = await db.execute(query)
    estimate = result.scalars().first()

    if not estimate:
        raise HTTPException(status_code=404, detail="Estimate not found")

    try:
        from openpyxl.styles import PatternFill
        import urllib.parse
        
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "견적서"

        header_font = Font(name='Malgun Gothic', size=16, bold=True)
        bold_font = Font(name='Malgun Gothic', size=10, bold=True)
        normal_font = Font(name='Malgun Gothic', size=10)
        
        center_align = Alignment(horizontal='center', vertical='center', wrap_text=True)
        left_align = Alignment(horizontal='left', vertical='center', wrap_text=True)
        right_align = Alignment(horizontal='right', vertical='center')
        
        thin_border = Border(
            left=Side(style='thin'), right=Side(style='thin'),
            top=Side(style='thin'), bottom=Side(style='thin')
        )
        gray_fill = PatternFill(start_color="F3F4F6", end_color="F3F4F6", fill_type="solid")

        def style_range(ws, cell_range, border=thin_border, font=normal_font, alignment=center_align, fill=None):
            for row in ws[cell_range]:
                for cell in row:
                    cell.border = border
                    cell.font = font
                    cell.alignment = alignment
                    if fill:
                        cell.fill = fill

        col_widths = {'A': 5, 'B': 25, 'C': 15, 'D': 8, 'E': 8, 'F': 12, 'G': 12, 'H': 15}
        for col, width in col_widths.items():
            ws.column_dimensions[col].width = width

        ws.merge_cells('A1:H2')
        ws['A1'] = "견  적  서"
        ws['A1'].font = header_font
        ws['A1'].alignment = center_align

        ws.merge_cells('A4:D4')
        ws['A4'] = f"일자: {estimate.estimate_date}"
        ws['A4'].alignment = left_align
        
        ws.merge_cells('A5:D5')
        ws['A5'] = f"수신: {estimate.partner.name if estimate.partner else ''} 귀하"
        ws['A5'].alignment = left_align
        ws['A5'].font = bold_font
        
        ws.merge_cells('A6:D6')
        ws['A6'] = f"합계금액: {estimate.total_amount:,.0f} 원 (VAT 별도)"
        ws['A6'].alignment = left_align
        ws['A6'].font = bold_font
        
        ws.merge_cells('E4:E6')
        ws['E4'] = "공급자"
        ws['E4'].font = bold_font
        ws['E4'].alignment = center_align
        ws['E4'].fill = gray_fill
        ws['E4'].border = thin_border
        
        ws.merge_cells('F4:H4')
        ws['F4'] = "상호: (주)디자인메카"
        ws.merge_cells('F5:H5')
        ws['F5'] = "대표: 조인호"
        ws.merge_cells('F6:H6')
        ws['F6'] = "등록번호: xxx-xx-xxxxx" # placeholder if actual doesn't exist
        
        style_range(ws, 'F4:H6', alignment=left_align)
        
        ws['A8'] = "번호"
        ws['B8'] = "품명"
        ws['C8'] = "규격"
        ws['D8'] = "수량"
        ws['E8'] = "단위"
        ws['F8'] = "단가"
        ws['G8'] = "금액"
        ws['H8'] = "비고"
        style_range(ws, 'A8:H8', font=bold_font, fill=gray_fill)

        row_idx = 9
        for idx, item in enumerate(estimate.items):
            ws.cell(row=row_idx, column=1, value=idx+1)
            
            pname = item.product.name if item.product else "-"
            ws.cell(row=row_idx, column=2, value=pname).alignment = left_align
            
            spec = item.product.specification if item.product else "-"
            ws.cell(row=row_idx, column=3, value=spec)
            
            qty_cell = ws.cell(row=row_idx, column=4, value=item.quantity)
            qty_cell.number_format = "#,##0" if float(item.quantity or 0).is_integer() else "#,##0.##"
            ws.cell(row=row_idx, column=5, value="EA")
            
            price_val = item.unit_price or 0
            price_cell = ws.cell(row=row_idx, column=6, value=price_val)
            price_cell.alignment = right_align
            price_cell.number_format = "#,##0" if float(price_val).is_integer() else "#,##0.##"
            amt_val = (item.quantity or 0) * price_val
            amt_cell = ws.cell(row=row_idx, column=7, value=amt_val)
            amt_cell.alignment = right_align
            amt_cell.number_format = "#,##0" if float(amt_val).is_integer() else "#,##0.##"
            
            ws.cell(row=row_idx, column=8, value=item.note or "-").alignment = left_align
            
            style_range(ws, f'A{row_idx}:H{row_idx}')
            ws.cell(row=row_idx, column=2).alignment = left_align
            qty_cell.alignment = right_align
            price_cell.alignment = right_align
            amt_cell.alignment = right_align
            ws.cell(row=row_idx, column=8).alignment = left_align
            row_idx += 1

        ws.merge_cells(f'A{row_idx}:E{row_idx}')
        ws[f'A{row_idx}'] = "합계"
        ws.cell(row=row_idx, column=6, value="")
        total_val = estimate.total_amount or 0
        total_cell = ws.cell(row=row_idx, column=7, value=total_val)
        total_cell.number_format = "#,##0" if float(total_val).is_integer() else "#,##0.##"
        ws.cell(row=row_idx, column=8, value="")
        style_range(ws, f'A{row_idx}:H{row_idx}')
        ws[f'A{row_idx}'].font = bold_font
        ws[f'A{row_idx}'].fill = gray_fill
        ws[f'A{row_idx}'].alignment = center_align
        total_cell.alignment = right_align
        total_cell.font = bold_font
        
        row_idx += 2
        ws.merge_cells(f'A{row_idx}:A{row_idx+1}')
        ws.merge_cells(f'B{row_idx}:H{row_idx+1}')
        ws[f'A{row_idx}'] = "특기사항"
        ws[f'A{row_idx}'].font = bold_font
        ws[f'A{row_idx}'].fill = gray_fill
        ws[f'A{row_idx}'].alignment = center_align
        ws[f'B{row_idx}'] = estimate.note or ""
        ws[f'B{row_idx}'].alignment = left_align
        style_range(ws, f'A{row_idx}:H{row_idx+1}')

        filename = f"Estimate_{estimate.partner.name if estimate.partner else 'Unk'}_{estimate.estimate_date}_{now_kst().strftime('%Y%m%d_%H%M%S')}.xlsx"
        
        upload_dir = "uploads/estimates"
        os.makedirs(upload_dir, exist_ok=True)
        file_path = os.path.join(upload_dir, filename)
        
        wb.save(file_path)

        file_url = f"/uploads/estimates/{urllib.parse.quote(filename)}"
        new_file = {"name": filename, "url": file_url}
        
        current_files = []
        if estimate.attachment_file:
            if isinstance(estimate.attachment_file, list):
                current_files = estimate.attachment_file
            elif isinstance(estimate.attachment_file, str):
                try:
                    current_files = json.loads(estimate.attachment_file)
                except:
                    pass
        
        current_files.append(new_file)
        
        estimate.attachment_file = current_files
        
        from sqlalchemy.orm.attributes import flag_modified
        flag_modified(estimate, "attachment_file")

        db.add(estimate)
        await db.commit()
        await db.refresh(estimate)
        
        query = select(Estimate).options(
            selectinload(Estimate.items).selectinload(EstimateItem.product).options(
                selectinload(Product.standard_processes).selectinload(ProductProcess.process),
                selectinload(Product.bom_items).selectinload(BOM.child_product)
            ),
            selectinload(Estimate.partner)
        ).where(Estimate.id == estimate_id)
        result = await db.execute(query)
        return result.scalars().first()

    except Exception as e:
        print(f"Excel Export Error: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@router.put("/estimates/{estimate_id}", response_model=schemas.Estimate)
async def update_estimate(
    estimate_id: int,
    estimate_in: schemas.EstimateUpdate,
    db: AsyncSession = Depends(deps.get_db)
):
    # 1. Fetch existing
    query = select(Estimate).options(
        selectinload(Estimate.items),
        selectinload(Estimate.partner)
    ).where(Estimate.id == estimate_id)
    result = await db.execute(query)
    db_estimate = result.scalars().first()
    
    if not db_estimate:
        raise HTTPException(status_code=404, detail="Estimate not found")

    # 2. Update Header Fields
    update_data = estimate_in.model_dump(exclude_unset=True)
    items_data = update_data.pop("items", None)
    
    # 수출견적: offer_no 자동채번 (기존에 없을 때)
    if update_data.get("is_export") and not update_data.get("offer_no") and not db_estimate.offer_no:
        date_str = now_kst().strftime("%Y%m%d")
        last_res = await db.execute(
            select(Estimate.offer_no)
            .where(Estimate.offer_no.like(f"DM{date_str}-%"))
            .order_by(desc(Estimate.offer_no))
            .limit(1)
        )
        last_no = last_res.scalar()
        new_seq = int(last_no.split("-")[-1]) + 1 if last_no else 1
        update_data["offer_no"] = f"DM{date_str}-{new_seq:03d}"

    for field, value in update_data.items():
        setattr(db_estimate, field, value)

    # 3. Update Items (Full Replace Strategy)
    if items_data is not None:
        # Delete existing items
        # Note: If we had cascade delete on DB level, this might be easier, 
        # but explicit delete is safer for logic control
        for item in db_estimate.items:
            await db.delete(item)
        
        # Add new items
        for item_in in estimate_in.items:
            db_item = EstimateItem(
                estimate_id=db_estimate.id,
                product_id=item_in.product_id,
                product_name=item_in.product_name,
                unit_price=item_in.unit_price,
                quantity=item_in.quantity,
                currency=item_in.currency or 'KRW',
                note=item_in.note
            )
            db.add(db_item)

    await db.commit()
    await db.refresh(db_estimate)
    
    # Re-fetch with all eager loads for response
    query = select(Estimate).options(
        selectinload(Estimate.items).selectinload(EstimateItem.product).options(
            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(Product.bom_items).selectinload(BOM.child_product)
        ),
        selectinload(Estimate.partner)
    ).where(Estimate.id == estimate_id)
    result = await db.execute(query)
    return result.scalars().first()

@router.delete("/estimates/{estimate_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_estimate(
    estimate_id: int,
    db: AsyncSession = Depends(deps.get_db)
):
    query = select(Estimate).options(selectinload(Estimate.items)).where(Estimate.id == estimate_id)
    result = await db.execute(query)
    db_estimate = result.scalars().first()
    
    if not db_estimate:
        raise HTTPException(status_code=404, detail="Estimate not found")
        
    # Delete items first (if not cascading) - SQLAlchemy relationship usually handles this 
    # if cascade="all, delete-orphan" is set. Assuming it might not be, let's rely on DB FK cascade or manual.
    # Checking models... items = relationship("EstimateItem", back_populates="estimate", cascade="all, delete-orphan") is best practice.
    # Use manual delete just in case to be safe without checking model definition deep dive right now.
    for item in db_estimate.items:
        await db.delete(item)
        
    await db.delete(db_estimate)
    await db.commit()
    return None

# --- Orders ---

@router.post("/orders/", response_model=schemas.SalesOrder)
async def create_order(
    order_in: schemas.SalesOrderCreate,
    db: AsyncSession = Depends(deps.get_db)
):
    # Generate Order No
    date_str = now_kst().strftime("%Y%m%d")
    
    # Robust numbering: get the max order_no for today and increment its sequence
    query = select(SalesOrder.order_no).filter(SalesOrder.order_no.like(f"SO-{date_str}-%")).order_by(desc(SalesOrder.order_no)).limit(1)
    result = await db.execute(query)
    last_order_no = result.scalar()
    
    if last_order_no:
        try:
            last_seq = int(last_order_no.split("-")[-1])
            new_seq = last_seq + 1
        except (ValueError, IndexError):
            new_seq = 1
    else:
        new_seq = 1
        
    order_no = f"SO-{date_str}-{new_seq:03d}"

    db_order = SalesOrder(
        order_no=order_no,
        partner_id=order_in.partner_id,
        order_date=order_in.order_date or now_kst().date(),
        delivery_date=order_in.delivery_date,
        actual_delivery_date=order_in.actual_delivery_date,
        delivery_method=order_in.delivery_method,
        transaction_date=order_in.transaction_date,
        total_amount=order_in.total_amount,
        note=order_in.note,
        status=order_in.status,
        attachment_file=order_in.attachment_file
    )
    db.add(db_order)
    await db.flush()

    for item in order_in.items:
        db_item = SalesOrderItem(
            order_id=db_order.id,
            product_id=item.product_id,
            product_name=item.product_name,
            unit_price=item.unit_price,
            currency=item.currency or 'KRW',
            quantity=item.quantity,
            note=item.note,
            delivered_quantity=item.delivered_quantity
        )
        db.add(db_item)
    
    # MRP 계산 및 부족분 기록
    await calculate_and_record_mrp(db, db_order.id)
    
    await db.commit()
    await db.refresh(db_order)

    # 생산부 부장 알림 발송 (비동기)
    asyncio.create_task(notify_production_manager(
        title="[생산] 신규 수주 등록",
        body=f"신규 수주({db_order.order_no})가 등록되어 생산 대기 리스트에 추가되었습니다.",
        url="/production/waiting"
    ))
    
    # Re-fetch with full eager loading for response
    query = select(SalesOrder).options(
        selectinload(SalesOrder.items).selectinload(SalesOrderItem.product).options(
            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(Product.bom_items).selectinload(BOM.child_product)
        ),
        selectinload(SalesOrder.partner),
        selectinload(SalesOrder.delivery_histories).selectinload(DeliveryHistory.items)
    ).where(SalesOrder.id == db_order.id)
    result = await db.execute(query)
    
    return result.scalars().first()

async def _fetch_production_progress_by_order_product(db: AsyncSession, order_ids: List[int]):
    """수주 및 (수주, 품목) 단위 생산 공정 진행률/완료 여부 일괄 조회"""
    plan_rows_by_order = {}
    plan_rows_by_order_prod = {}
    if not order_ids:
        return plan_rows_by_order, plan_rows_by_order_prod

    pi_rows = (await db.execute(
        select(
            ProductionPlan.order_id,
            ProductionPlan.status.label("plan_status"),
            ProductionPlanItem.id.label("plan_item_id"),
            ProductionPlanItem.product_id,
            ProductionPlanItem.status.label("item_status"),
            ProductionPlanItem.quantity,
        )
        .join(ProductionPlan, ProductionPlanItem.plan_id == ProductionPlan.id)
        .where(
            ProductionPlan.order_id.in_(order_ids),
            ProductionPlan.status != ProductionStatus.CANCELED,
        )
    )).all()

    in_progress_ids = [
        r.plan_item_id for r in pi_rows
        if r.item_status != ProductionStatus.COMPLETED
        and r.plan_status != ProductionStatus.COMPLETED
        and (r.quantity or 0) > 0
    ]
    wl_good_map = {}
    po_rec_map = {}
    os_rec_map = {}
    if in_progress_ids:
        wl_rows = (await db.execute(
            select(
                WorkLogItem.plan_item_id,
                func.coalesce(func.sum(WorkLogItem.good_quantity), 0).label("good_sum"),
            )
            .where(WorkLogItem.plan_item_id.in_(in_progress_ids))
            .group_by(WorkLogItem.plan_item_id)
        )).all()
        wl_good_map = {r.plan_item_id: float(r.good_sum or 0) for r in wl_rows}

        po_rec_rows = (await db.execute(
            select(
                PurchaseOrderItem.production_plan_item_id,
                func.coalesce(func.sum(PurchaseOrderItem.received_quantity), 0).label("rec_sum"),
            )
            .join(PurchaseOrder, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
            .where(
                PurchaseOrderItem.production_plan_item_id.in_(in_progress_ids),
                PurchaseOrder.status != PurchaseStatus.CANCELED,
            )
            .group_by(PurchaseOrderItem.production_plan_item_id)
        )).all()
        po_rec_map = {r.production_plan_item_id: float(r.rec_sum or 0) for r in po_rec_rows}

        os_rec_rows = (await db.execute(
            select(
                OutsourcingOrderItem.production_plan_item_id,
                func.coalesce(func.sum(OutsourcingOrderItem.received_quantity), 0).label("rec_sum"),
            )
            .join(OutsourcingOrder, OutsourcingOrderItem.outsourcing_order_id == OutsourcingOrder.id)
            .where(
                OutsourcingOrderItem.production_plan_item_id.in_(in_progress_ids),
                OutsourcingOrder.status != OutsourcingStatus.CANCELED,
            )
            .group_by(OutsourcingOrderItem.production_plan_item_id)
        )).all()
        os_rec_map = {r.production_plan_item_id: float(r.rec_sum or 0) for r in os_rec_rows}

    for r in pi_rows:
        qty = float(r.quantity or 0)
        is_done = (
            r.item_status == ProductionStatus.COMPLETED
            or r.plan_status == ProductionStatus.COMPLETED
            or qty <= 0
        )
        if is_done:
            ratio = 1.0
        else:
            good = max(
                wl_good_map.get(r.plan_item_id, 0.0),
                po_rec_map.get(r.plan_item_id, 0.0),
                os_rec_map.get(r.plan_item_id, 0.0),
            )
            ratio = min(1.0, max(0.0, good / qty))
        entry = {"ratio": ratio, "is_done": is_done}
        plan_rows_by_order.setdefault(r.order_id, []).append(entry)
        plan_rows_by_order_prod.setdefault((r.order_id, r.product_id), []).append(entry)

    return plan_rows_by_order, plan_rows_by_order_prod


@router.get("/orders/", response_model=List[schemas.SalesOrder])
async def read_orders(
    skip: int = 0,
    limit: int = 5000,
    order_id: Optional[int] = None,
    partner_id: Optional[int] = None,
    major_group_id: Optional[int] = None,
    status: Optional[str] = None,
    date_type: Optional[str] = "order",
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
    product_name: Optional[str] = None,
    unplanned_only: bool = False,
    db: AsyncSession = Depends(deps.get_db)
):
    """
    Retrieve sales orders with advanced filtering.
    """
    if unplanned_only:
        query = select(SalesOrder).options(
            selectinload(SalesOrder.items).selectinload(SalesOrderItem.product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history),
            ),
            selectinload(SalesOrder.partner),
            noload(SalesOrder.delivery_histories),
        ).where(
            SalesOrder.status.in_([
                OrderStatus.PENDING,
                OrderStatus.CONFIRMED,
                OrderStatus.PARTIALLY_DELIVERED,
            ]),
            ~SalesOrder.id.in_(
                select(ProductionPlan.order_id).where(
                    ProductionPlan.order_id.is_not(None),
                    ProductionPlan.status != ProductionStatus.CANCELED,
                )
            ),
        )
    else:
        query = select(SalesOrder).options(
            selectinload(SalesOrder.items).selectinload(SalesOrderItem.product).selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(SalesOrder.items).selectinload(SalesOrderItem.product).selectinload(Product.bom_items).selectinload(BOM.child_product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history)
            ),
            selectinload(SalesOrder.partner),
            selectinload(SalesOrder.delivery_histories).selectinload(DeliveryHistory.items)
        )

    if order_id is not None:
        query = query.where(SalesOrder.id == order_id)

    if partner_id:
        query = query.where(SalesOrder.partner_id == partner_id)
    
    if major_group_id:
        from app.models.product import ProductGroup
        subquery = select(SalesOrderItem.order_id).join(Product).join(ProductGroup, Product.group_id == ProductGroup.id)\
                           .where(or_(ProductGroup.id == major_group_id, ProductGroup.parent_id == major_group_id))
        query = query.where(SalesOrder.id.in_(subquery))

    if product_name:
        prod_subq = select(SalesOrderItem.order_id).join(Product).where(
            or_(Product.name.ilike(f"%{product_name}%"), Product.specification.ilike(f"%{product_name}%"))
        )
        partner_subq = select(Partner.id).where(Partner.name.ilike(f"%{product_name}%"))
        query = query.where(or_(
            SalesOrder.id.in_(prod_subq),
            SalesOrder.order_no.ilike(f"%{product_name}%"),
            SalesOrder.partner_id.in_(partner_subq),
        ))

    if status:
        if status == OrderStatus.DELIVERED or status == "DELIVERED":
            query = query.where(SalesOrder.status.in_([OrderStatus.DELIVERED, OrderStatus.DELIVERY_COMPLETED]))
        else:
            query = query.where(SalesOrder.status == status)

    if start_date:
        if date_type == "delivery":
            query = query.where(SalesOrder.delivery_date >= start_date)
        else:
            query = query.where(SalesOrder.order_date >= start_date)
    if end_date:
        if date_type == "delivery":
            query = query.where(SalesOrder.delivery_date <= end_date)
        else:
            query = query.where(SalesOrder.order_date <= end_date)

    if date_type == "delivery":
        query = query.order_by(desc(SalesOrder.delivery_date), desc(SalesOrder.id)).offset(skip).limit(limit or 5000)
    else:
        query = query.order_by(desc(SalesOrder.order_date), desc(SalesOrder.id)).offset(skip).limit(limit or 5000)
    
    result = await db.execute(query)
    orders = result.scalars().all()

    if unplanned_only:
        for order in orders:
            order.has_production_plan = False
            order.production_progress = None
            for item in order.items:
                if item.product:
                    item.specification = item.product.specification
        return orders

    changed_delivery_dates = False

    # Restore missing actual_delivery_date on DELIVERED / DELIVERY_COMPLETED orders,
    # and clear stale actual_delivery_date on PENDING / CONFIRMED orders with no deliveries.
    missing_date_order_ids = [
        o.id for o in orders
        if o.actual_delivery_date is None
        and getattr(o.status, 'value', str(o.status)) in ("DELIVERED", "DELIVERY_COMPLETED")
    ]
    plan_comp_map = {}
    if missing_date_order_ids:
        plan_rows = (await db.execute(
            select(ProductionPlan.order_id, func.max(ProductionPlan.actual_completion_date))
            .where(ProductionPlan.order_id.in_(missing_date_order_ids))
            .group_by(ProductionPlan.order_id)
        )).all()
        for oid, max_cdate in plan_rows:
            if max_cdate:
                plan_comp_map[oid] = max_cdate

    for order in orders:
        st_val = getattr(order.status, 'value', str(order.status))
        if st_val in ("DELIVERED", "DELIVERY_COMPLETED"):
            if order.actual_delivery_date is None:
                dh_dates = [dh.delivery_date for dh in (order.delivery_histories or []) if dh.delivery_date]
                restored_date = (
                    (max(dh_dates) if dh_dates else None)
                    or plan_comp_map.get(order.id)
                    or order.transaction_date
                    or order.delivery_date
                )
                if restored_date:
                    order.actual_delivery_date = restored_date
                    db.add(order)
                    changed_delivery_dates = True
        elif st_val in ("PENDING", "CONFIRMED") and not order.delivery_histories and order.actual_delivery_date is not None:
            order.actual_delivery_date = None
            db.add(order)
            changed_delivery_dates = True

        for item in order.items:
            if item.product:
                item.specification = item.product.specification
    if changed_delivery_dates:
        await db.commit()
        # commit() 이후 ORM 속성 만료 방지: 다시 한 번 안전하게 로드하거나 기본 필드 재유지
        for order in orders:
            for item in order.items:
                if item.product:
                    item.specification = item.product.specification

    # ── 수주 및 품목별 생산 진행율/상태 일괄 계산 (commit 이후 설정하여 만료 방지) ──
    order_ids = [o.id for o in orders]
    plan_rows_by_order, plan_rows_by_order_prod = await _fetch_production_progress_by_order_product(db, order_ids)

    for order in orders:
        st_val = getattr(order.status, 'value', str(order.status))
        is_order_delivered = st_val in ("DELIVERED", "DELIVERY_COMPLETED")
        is_order_prod_done = st_val == "PRODUCTION_COMPLETED"
        is_order_cancelled = st_val == "CANCELLED"
        order.has_production_plan = len(plan_rows_by_order.get(order.id, [])) > 0

        item_progress_list = []
        for item in order.items:
            order_qty = float(item.quantity or 0)
            deliv_qty = float(item.delivered_quantity or 0)
            is_item_delivered = is_order_delivered or (order_qty > 0 and deliv_qty >= order_qty)
            p_rows = plan_rows_by_order_prod.get((order.id, item.product_id), [])
            total_steps = len(p_rows)
            completed_steps = sum(1 for r in p_rows if r["is_done"])
            has_item_plan = total_steps > 0

            if is_order_cancelled:
                item.production_status = "CANCELLED"
                item.production_progress = 0
            elif is_item_delivered:
                item.production_status = "DELIVERY_COMPLETED"
                item.production_progress = 100
            elif is_order_prod_done or (has_item_plan and completed_steps == total_steps):
                item.production_status = "PRODUCTION_COMPLETED"
                item.production_progress = 100
            elif has_item_plan:
                raw_pct = int(round((sum(r["ratio"] for r in p_rows) / total_steps) * 100))
                item.production_progress = min(99, max(0, raw_pct))
                item.production_status = "IN_PROGRESS"
            else:
                item.production_progress = 0
                item.production_status = "NO_PLAN"

            item.total_processes = total_steps
            item.completed_processes = completed_steps
            item_progress_list.append(item.production_progress)

        if is_order_cancelled:
            order.production_progress = 0
        elif is_order_delivered or is_order_prod_done:
            order.production_progress = 100
        elif item_progress_list:
            order.production_progress = int(round(sum(item_progress_list) / len(item_progress_list)))
        else:
            order.production_progress = 0

    return orders

@router.put("/orders/{order_id}", response_model=schemas.SalesOrder)
async def update_order(
    order_id: int,
    order_in: schemas.SalesOrderUpdate, # Use Update schema
    db: AsyncSession = Depends(deps.get_db)
):
    query = select(SalesOrder).options(
        selectinload(SalesOrder.items).selectinload(SalesOrderItem.product)
    ).where(SalesOrder.id == order_id)
    result = await db.execute(query)
    db_order = result.scalars().first()
    
    if not db_order:
        raise HTTPException(status_code=404, detail="Order not found")
    
    # Update Header
    if order_in.partner_id is not None: db_order.partner_id = order_in.partner_id
    if order_in.order_date is not None: db_order.order_date = order_in.order_date
    if order_in.delivery_date is not None: db_order.delivery_date = order_in.delivery_date
    if order_in.actual_delivery_date is not None: db_order.actual_delivery_date = order_in.actual_delivery_date
    if order_in.delivery_method is not None: db_order.delivery_method = order_in.delivery_method
    if order_in.transaction_date is not None: db_order.transaction_date = order_in.transaction_date
    if order_in.total_amount is not None: db_order.total_amount = order_in.total_amount
    if order_in.note is not None: db_order.note = order_in.note
    if order_in.status is not None:
        db_order.status = order_in.status
        new_st_val = getattr(order_in.status, 'value', str(order_in.status))
        if new_st_val not in ("DELIVERED", "DELIVERY_COMPLETED") and order_in.actual_delivery_date is None:
            db_order.actual_delivery_date = None
        if new_st_val in ("CONFIRMED", "PENDING"):
            c_plans = (await db.execute(
                select(ProductionPlan).where(
                    ProductionPlan.order_id == order_id,
                    ProductionPlan.status == ProductionStatus.COMPLETED
                )
            )).scalars().all()
            for cp in c_plans:
                cp.status = ProductionStatus.IN_PROGRESS
                cp.actual_completion_date = None
                db.add(cp)
    if order_in.attachment_file is not None: db_order.attachment_file = order_in.attachment_file
    
    # Update Items
    if order_in.items is not None:
        from sqlalchemy import func
        
        existing_items = {item.id: item for item in db_order.items}
        incoming_items = order_in.items
        kept_item_ids = set()
        
        for item_in in incoming_items:
            if item_in.id and item_in.id in existing_items:
                # 1. Update existing item
                db_item = existing_items[item_in.id]

                # Check if product_id or quantity is being changed
                if db_item.product_id != item_in.product_id or db_item.quantity != item_in.quantity:
                    plan_check = await db.execute(
                        select(func.count(ProductionPlanItem.id))
                        .join(ProductionPlan, ProductionPlanItem.plan_id == ProductionPlan.id)
                        .where(ProductionPlan.order_id == db_order.id)
                        .where(ProductionPlanItem.product_id == db_item.product_id)
                        .where(ProductionPlan.status != ProductionStatus.CANCELED)  # [FIX] 취소된 계획 제외
                    )
                    if plan_check.scalar() > 0:
                        raise HTTPException(
                            status_code=400,
                            detail=f"이미 진행 중인 생산 계획이 있는 품목의 규격(품목)이나 수량은 직접 수정할 수 없습니다."
                        )

                db_item.product_id = item_in.product_id
                db_item.product_name = item_in.product_name
                db_item.unit_price = item_in.unit_price
                db_item.currency = item_in.currency or 'KRW'
                db_item.quantity = item_in.quantity
                db_item.note = item_in.note
                db_item.delivered_quantity = item_in.delivered_quantity or 0
                kept_item_ids.add(db_item.id)
            else:
                # 2. Add new item
                new_db_item = SalesOrderItem(
                    order_id=db_order.id,
                    product_id=item_in.product_id,
                    product_name=item_in.product_name,
                    unit_price=item_in.unit_price,
                    currency=item_in.currency or 'KRW',
                    quantity=item_in.quantity,
                    note=item_in.note,
                    delivered_quantity=item_in.delivered_quantity or 0
                )
                db.add(new_db_item)
        
        # 3. Handle deletions for items not in the request
        for item_id, item in existing_items.items():
            if item_id not in kept_item_ids:
                # 🚨 ERP Safeguard: Block deletion if delivery history or work logs exist
                
                # Check Delivery History
                hist_check = await db.execute(
                    select(func.count(DeliveryHistoryItem.id))
                    .where(DeliveryHistoryItem.order_item_id == item_id)
                )
                if hist_check.scalar() > 0:
                    raise HTTPException(
                        status_code=400, 
                        detail=f"품목({item.product.name if item.product else item_id})은(는) 이미 납품 이력이 존재하여 삭제할 수 없습니다. 납품 내역을 먼저 취소해 주세요."
                    )
                
                # Check Production Plan (CANCELED 상태 제외)
                plan_check = await db.execute(
                    select(func.count(ProductionPlanItem.id))
                    .join(ProductionPlan, ProductionPlanItem.plan_id == ProductionPlan.id)
                    .where(ProductionPlan.order_id == db_order.id)
                    .where(ProductionPlanItem.product_id == item.product_id)
                    .where(ProductionPlan.status != ProductionStatus.CANCELED)  # [FIX] 취소된 계획 제외
                )
                if plan_check.scalar() > 0:
                    raise HTTPException(
                        status_code=400, 
                        detail=f"품목({item.product.name if item.product else item_id})은(는) 이미 진행 중인 생산 계획이 존재하여 삭제할 수 없습니다. 관련 생산 계획을 먼저 취소해 주세요."
                    )
                
                await db.delete(item)
        
    await db.commit()
    await db.refresh(db_order)

    # 생산부 부장 알림 발송 (수정 시 알림 추가)
    asyncio.create_task(notify_production_manager(
        title="[생산] 수주 정보 수정",
        body=f"수주 정보({db_order.order_no})가 수정되었습니다. 생산 대기 리스트를 확인해 주세요.",
        url="/production/waiting"
    ))
    
    # Re-fetch with full eager loading (including delivery_histories)
    query = select(SalesOrder).options(
        selectinload(SalesOrder.items).selectinload(SalesOrderItem.product).options(
            selectinload(Product.standard_processes).selectinload(ProductProcess.process),
            selectinload(Product.bom_items).selectinload(BOM.child_product)
        ),
        selectinload(SalesOrder.partner),
        selectinload(SalesOrder.delivery_histories).selectinload(DeliveryHistory.items)
    ).where(SalesOrder.id == order_id)
    
    result = await db.execute(query)
    return result.scalars().first()

@router.patch("/orders/{order_id}/status")
async def patch_order_status(
    order_id: int,
    body: dict,
    db: AsyncSession = Depends(deps.get_db)
):
    """상태만 변경하는 경량 PATCH 엔드포인트 (e.g. 부분납품 → 납품완료 강제처리)."""
    new_status = body.get("status")
    if not new_status:
        raise HTTPException(status_code=400, detail="status field is required")

    allowed = {"DELIVERY_COMPLETED", "DELIVERED", "CONFIRMED", "PARTIALLY_DELIVERED", "CANCELED"}
    if new_status not in allowed:
        raise HTTPException(status_code=400, detail=f"Invalid status: {new_status}")

    result = await db.execute(select(SalesOrder).where(SalesOrder.id == order_id))
    db_order = result.scalars().first()
    if not db_order:
        raise HTTPException(status_code=404, detail="Order not found")

    db_order.status = new_status
    if str(new_status) not in ("DELIVERED", "DELIVERY_COMPLETED"):
        db_order.actual_delivery_date = None
    if str(new_status) in ("CONFIRMED", "PENDING"):
        c_plans = (await db.execute(
            select(ProductionPlan).where(
                ProductionPlan.order_id == order_id,
                ProductionPlan.status == ProductionStatus.COMPLETED
            )
        )).scalars().all()
        for cp in c_plans:
            cp.status = ProductionStatus.IN_PROGRESS
            cp.actual_completion_date = None
            db.add(cp)
    await db.commit()
    return {"id": order_id, "status": new_status}


@router.delete("/orders/{order_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_order(
    order_id: int,
    db: AsyncSession = Depends(deps.get_db)
):
    query = select(SalesOrder).options(selectinload(SalesOrder.items)).where(SalesOrder.id == order_id)
    result = await db.execute(query)
    db_order = result.scalars().first()
    
    if not db_order:
        raise HTTPException(status_code=404, detail="Order not found")

    # Bug 4 Safety Check: Block if already delivered or status is COMPLETED
    if db_order.status == OrderStatus.DELIVERY_COMPLETED or db_order.actual_delivery_date:
        if db_order.status != OrderStatus.PENDING:
            raise HTTPException(status_code=400, detail="이미 납품이 완료된 수주 건은 삭제할 수 없습니다.")
    
    # Cascade delete 연관 데이터 (의존 관계 역순 및 명시적 삭제)
    # 1. 연관된 생산 계획 ID들 가져오기
    plans_query = select(ProductionPlan.id).where(ProductionPlan.order_id == order_id)
    plans_result = await db.execute(plans_query)
    plan_ids = plans_result.scalars().all()

    # [안전 장치] 이미 발주/외주가 진행된 연관 데이터가 있는지 확인 (PENDING 상태 제외)
    # 1) 직결된 MRP(자재소요량) 기반 발주 확인
    mrp_po_check = await db.execute(
        select(PurchaseOrder.id)
        .join(PurchaseOrderItem, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
        .join(MaterialRequirement, MaterialRequirement.id == PurchaseOrderItem.material_requirement_id)
        .where(MaterialRequirement.order_id == order_id)
        .where(PurchaseOrder.status != PurchaseStatus.PENDING)
    )
    if mrp_po_check.scalars().first():
        raise HTTPException(status_code=400, detail="이미 자재 발주가 진행된 수주 건은 삭제할 수 없습니다.")

    if plan_ids:
        # 생산 계획에 엮인 공정 아이템들 식별
        items_query = select(ProductionPlanItem.id).where(ProductionPlanItem.plan_id.in_(plan_ids))
        items_res = await db.execute(items_query)
        item_ids = items_res.scalars().all()

        if item_ids:
            # 2) 생산 계획 공차/부품 발주 확인
            po_check = await db.execute(
                select(PurchaseOrder.id)
                .join(PurchaseOrderItem, PurchaseOrderItem.purchase_order_id == PurchaseOrder.id)
                .where(PurchaseOrderItem.production_plan_item_id.in_(item_ids))
                .where(PurchaseOrder.status != PurchaseStatus.PENDING)
            )
            if po_check.scalars().first():
                raise HTTPException(status_code=400, detail="이미 자재 발주가 진행된 수주 건은 삭제할 수 없습니다.")

            # 3) 외주 발주 확인
            os_check = await db.execute(
                select(OutsourcingOrder.id)
                .join(OutsourcingOrderItem, OutsourcingOrderItem.outsourcing_order_id == OutsourcingOrder.id)
                .where(OutsourcingOrderItem.production_plan_item_id.in_(item_ids))
                .where(OutsourcingOrder.status != OutsourcingStatus.PENDING)
            )
            if os_check.scalars().first():
                raise HTTPException(status_code=400, detail="이미 외주 발주가 진행된 수주 건은 삭제할 수 없습니다.")


    if plan_ids:
        # 2. 연관된 생산 공정(Item) ID들 가져오기
        items_query = select(ProductionPlanItem.id).where(ProductionPlanItem.plan_id.in_(plan_ids))
        items_result = await db.execute(items_query)
        item_ids = items_result.scalars().all()

        if item_ids:
            # 3. 작업 지시 및 검사 결과 삭제
            wo_query = select(WorkOrder.id).where(WorkOrder.plan_item_id.in_(item_ids))
            wo_result = await db.execute(wo_query)
            wo_ids = wo_result.scalars().all()
            
            if wo_ids:
                await db.execute(delete(InspectionResult).where(InspectionResult.work_order_id.in_(wo_ids)))
                await db.execute(delete(WorkOrder).where(WorkOrder.id.in_(wo_ids)))

            # 4. 발주 품목 삭제 (ProductionPlanItem 참조)
            await db.execute(delete(PurchaseOrderItem).where(PurchaseOrderItem.production_plan_item_id.in_(item_ids)))
            await db.execute(delete(OutsourcingOrderItem).where(OutsourcingOrderItem.production_plan_item_id.in_(item_ids)))

            # 5. 불량 내역 삭제 (계획 아이템 기준)
            await db.execute(delete(QualityDefect).where(QualityDefect.plan_item_id.in_(item_ids)))
            
            # 6. 생산 공정 아이템 삭제
            await db.execute(delete(ProductionPlanItem).where(ProductionPlanItem.id.in_(item_ids)))
        
        # 7. 불량 내역 삭제 (계획 기준 - 아이템이 없는 경우 대비)
        await db.execute(delete(QualityDefect).where(QualityDefect.plan_id.in_(plan_ids)))

        # 8. 생산 계획 삭제
        await db.execute(delete(ProductionPlan).where(ProductionPlan.id.in_(plan_ids)))
    
    # 9. 불량 내역 삭제 (수주 기준 직접 링크된 것들)
    await db.execute(delete(QualityDefect).where(QualityDefect.order_id == order_id))
    
    # 10. 수주 품목 삭제
    await db.execute(delete(SalesOrderItem).where(SalesOrderItem.order_id == order_id))
    
    # Bug 4 Fix: Explicitly delete MaterialRequirement for this Order
    await db.execute(delete(MaterialRequirement).where(MaterialRequirement.order_id == order_id))
        
    # 11. 수주 헤더 삭제
    await db.delete(db_order)
    await db.commit()
    return None

# --- History & Helper Endpoints ---

@router.get("/history/price")
async def get_recent_price(
    product_id: int,
    partner_id: int,
    db: AsyncSession = Depends(deps.get_db)
):
    """
    Get the most recent unit price for a product and partner.
    Priority: 1) Last SalesOrder → 2) Last Estimate → 3) Product.recent_price (등록 단가)
    """
    # Check last order
    # Joined eager load or just join? We just need unit_price and date.
    # Joining gives us filtered rows.
    query = select(SalesOrderItem).join(SalesOrder)\
        .options(selectinload(SalesOrderItem.order))\
        .where(SalesOrderItem.product_id == product_id)\
        .where(SalesOrder.partner_id == partner_id)\
        .order_by(desc(SalesOrder.order_date))\
        .limit(1)
        
    result = await db.execute(query)
    last_order_item = result.scalars().first()
    
    if last_order_item:
        return {"price": last_order_item.unit_price, "source": "order", "date": last_order_item.order.order_date}
    
    # Check last estimate
    query = select(EstimateItem).join(Estimate)\
        .options(selectinload(EstimateItem.estimate))\
        .where(EstimateItem.product_id == product_id)\
        .where(Estimate.partner_id == partner_id)\
        .order_by(desc(Estimate.estimate_date))\
        .limit(1)
        
    result = await db.execute(query)
    last_estimate_item = result.scalars().first()
        
    if last_estimate_item:
        return {"price": last_estimate_item.unit_price, "source": "estimate", "date": last_estimate_item.estimate.estimate_date}

    # 거래 이력 없음 → 제품에 등록된 표준단가(recent_price) 폴백
    prod_result = await db.execute(select(Product).where(Product.id == product_id))
    product = prod_result.scalars().first()
    if product and product.recent_price and product.recent_price > 0:
        return {"price": product.recent_price, "source": "product_default", "date": None}

    return {"price": 0, "source": None}

@router.get("/history/product/{product_id}")
async def get_product_sales_history(
    product_id: int,
    db: AsyncSession = Depends(deps.get_db)
):
    """Get all sales history (Estimates and Orders) for a product"""
    # Estimates
    query_est = select(EstimateItem).join(Estimate)\
        .options(selectinload(EstimateItem.estimate).selectinload(Estimate.partner))\
        .where(EstimateItem.product_id == product_id)\
        .order_by(desc(Estimate.estimate_date))
    result_est = await db.execute(query_est)
    estimates = result_est.scalars().all()

    # Orders
    query_ord = select(SalesOrderItem).join(SalesOrder)\
        .options(selectinload(SalesOrderItem.order).selectinload(SalesOrder.partner))\
        .where(SalesOrderItem.product_id == product_id)\
        .order_by(desc(SalesOrder.order_date))
    result_ord = await db.execute(query_ord)
    orders = result_ord.scalars().all()
    
    history = []
    for e in estimates:
        history.append({
            "type": "ESTIMATE",
            "date": e.estimate.estimate_date,
            "partner_name": e.estimate.partner.name if e.estimate.partner else "Unknown",
            "quantity": e.quantity,
            "unit_price": e.unit_price
        })
    for o in orders:
        history.append({
            "type": "ORDER",
            "date": o.order.order_date,
            "partner_name": o.order.partner.name if o.order.partner else "Unknown",
            "quantity": o.quantity,
            "unit_price": o.unit_price
        })
        
    # Sort by date
    history.sort(key=lambda x: x['date'], reverse=True)
    return history


# --- Delivery History Endpoints ---

@router.get("/invoice/next-number")
async def get_next_invoice_number(db: AsyncSession = Depends(deps.get_db)):
    """Generate next Commercial Invoice number: DMyyyy### (e.g. DM2026001)"""
    year_str = now_kst().strftime("%Y")
    prefix = f"DM{year_str}"
    res = await db.execute(
        select(DeliveryHistory.invoice_no)
        .where(DeliveryHistory.invoice_no.like(f"{prefix}%"))
        .order_by(desc(DeliveryHistory.invoice_no))
        .limit(1)
    )
    last_no = res.scalar()
    if last_no:
        try:
            seq = int(last_no[len(prefix):]) + 1
        except (ValueError, IndexError):
            seq = 1
    else:
        seq = 1
    return {"invoice_no": f"{prefix}{seq:03d}"}

@router.post("/orders/{order_id}/delivery/bom-preview", response_model=schemas.DeliveryBomPreviewResponse)
async def preview_delivery_bom(
    order_id: int,
    preview_in: schemas.DeliveryBomPreviewRequest,
    db: AsyncSession = Depends(deps.get_db)
):
    """
    납품 등록 전, 수주 품목별 생산계획 완료 여부(미완료/생산계획 없음)를 판별하고
    아직 백플러시되지 않은 BOM 하위 부품 목록과 현재고를 미리 조회합니다.
    """
    from app.models.inventory import Stock

    order_query = (
        select(SalesOrder)
        .options(selectinload(SalesOrder.items).selectinload(SalesOrderItem.product))
        .where(SalesOrder.id == order_id)
    )
    db_order = (await db.execute(order_query)).scalars().first()
    if not db_order:
        raise HTTPException(status_code=404, detail="Order not found")

    product_qty_map = {}
    product_meta = {}
    for item_in in preview_in.items:
        if item_in.quantity <= 0:
            continue
        order_item = next((oi for oi in db_order.items if oi.id == item_in.order_item_id), None)
        if not order_item or not order_item.product_id:
            continue
        pid = order_item.product_id
        product_qty_map[pid] = product_qty_map.get(pid, 0) + int(item_in.quantity)
        if pid not in product_meta and order_item.product:
            product_meta[pid] = order_item.product

    if not product_qty_map:
        return schemas.DeliveryBomPreviewResponse(
            order_id=order_id,
            has_deductible_bom=False,
            plan_cases=[],
            already_deducted_products=[],
            components=[],
        )

    # 수주에 연결된 미취소 생산계획 조회
    plans_res = await db.execute(
        select(ProductionPlan)
        .options(selectinload(ProductionPlan.items))
        .where(
            ProductionPlan.order_id == order_id,
            ProductionPlan.status != ProductionStatus.CANCELED,
        )
    )
    order_plans = plans_res.scalars().all()

    plan_case_by_pid = {}
    for pid in product_qty_map:
        matching_plans = []
        for o_plan in order_plans:
            p_items = [pi for pi in (o_plan.items or []) if pi.product_id == pid]
            if p_items:
                matching_plans.append((o_plan, p_items))

        if not matching_plans:
            plan_case_by_pid[pid] = "NO_PLAN"
        else:
            all_completed = True
            for o_plan, p_items in matching_plans:
                last_item = max(p_items, key=lambda x: x.sequence or 0)
                if not (
                    o_plan.status == ProductionStatus.COMPLETED
                    or last_item.status == ProductionStatus.COMPLETED
                ):
                    all_completed = False
                    break
            plan_case_by_pid[pid] = "COMPLETED" if all_completed else "UNCOMPLETED_PLAN"

    # BOM 일괄 조회 (대체재 포함, 소모품 제외)
    bom_res = await db.execute(
        select(BOM)
        .options(selectinload(BOM.child_product), selectinload(BOM.substitute_product))
        .where(BOM.parent_product_id.in_(list(product_qty_map.keys())))
    )
    bom_by_parent = {}
    child_and_sub_ids = set()
    for bi in bom_res.scalars().all():
        child = bi.child_product
        if not child or child.item_type == "CONSUMABLE":
            continue
        bom_by_parent.setdefault(bi.parent_product_id, []).append(bi)
        child_and_sub_ids.add(child.id)
        if bi.substitute_product and bi.substitute_product.item_type != "CONSUMABLE":
            child_and_sub_ids.add(bi.substitute_product.id)

    stock_map = {}
    if child_and_sub_ids:
        stock_rows = (
            await db.execute(
                select(Stock.product_id, Stock.current_quantity)
                .where(Stock.product_id.in_(list(child_and_sub_ids)))
            )
        ).all()
        stock_map = {r.product_id: int(r.current_quantity or 0) for r in stock_rows}

    components = []
    plan_cases_set = set()
    already_deducted_products = []

    for pid, delivery_qty in product_qty_map.items():
        boms = bom_by_parent.get(pid, [])
        if not boms:
            continue

        parent_prod = product_meta.get(pid)
        parent_name = parent_prod.name if parent_prod else f"품목 #{pid}"
        parent_spec = parent_prod.specification if parent_prod else None
        p_case = plan_case_by_pid.get(pid, "NO_PLAN")

        if p_case == "COMPLETED":
            if parent_name not in already_deducted_products:
                already_deducted_products.append(parent_name)
            continue

        plan_cases_set.add(p_case)
        for bi in boms:
            total_req = int((bi.required_quantity or 0) * delivery_qty)
            if total_req <= 0:
                continue
            child = bi.child_product
            cur_stock = int(stock_map.get(child.id, 0) or 0)
            sub = (
                bi.substitute_product
                if (bi.substitute_product and bi.substitute_product.item_type != "CONSUMABLE")
                else None
            )
            sub_stock = int(stock_map.get(sub.id, 0) or 0) if sub else None

            components.append(
                schemas.DeliveryBomComponentPreview(
                    parent_product_id=pid,
                    parent_product_name=parent_name,
                    parent_specification=parent_spec,
                    delivery_quantity=delivery_qty,
                    plan_case=p_case,
                    child_product_id=child.id,
                    child_name=child.name,
                    child_spec=child.specification,
                    unit=child.unit or "EA",
                    unit_required_qty=float(bi.required_quantity or 0),
                    total_required_qty=total_req,
                    current_stock=cur_stock,
                    after_stock=cur_stock - total_req,
                    substitute_product_id=sub.id if sub else None,
                    substitute_name=sub.name if sub else None,
                    substitute_spec=sub.specification if sub else None,
                    substitute_stock=sub_stock,
                )
            )

    return schemas.DeliveryBomPreviewResponse(
        order_id=order_id,
        has_deductible_bom=len(components) > 0,
        plan_cases=sorted(plan_cases_set),
        already_deducted_products=already_deducted_products,
        components=components,
    )


@router.post("/orders/{order_id}/delivery", response_model=schemas.DeliveryHistory)
async def create_delivery(
    order_id: int,
    delivery_in: schemas.DeliveryHistoryCreate,
    db: AsyncSession = Depends(deps.get_db)
):
    """
    부분 납품 처리:
    1. SalesOrderItem의 delivered_quantity 업데이트
    2. SalesOrder 상태를 PARTIALLY_DELIVERED 또는 DELIVERED로 변경
    3. DeliveryHistory 및 품목 생성

    [no_plan_source 처리]
    - "PRODUCE": 생산계획 없는 생산 완료 납품 → 생산계획 자동 생성·완료 후 재고 IN 기록
                 납품 OUT과 상쇄되어 기존 재고 수준 유지 (기존 재고 차감 없음)
    - "STOCK"  : 기존 재고에서 직접 차감 (기존 동작과 동일)
    - None     : 생산계획이 있거나 이미 선택된 경우 → 기존 동작
    """
    order_query = select(SalesOrder).options(selectinload(SalesOrder.items)).where(SalesOrder.id == order_id)
    order_res = await db.execute(order_query)
    db_order = order_res.scalars().first()
    if not db_order:
        raise HTTPException(status_code=404, detail="Order not found")

    # Generate Delivery No
    date_str = now_kst().strftime("%Y%m%d")
    dh_query = select(DeliveryHistory.delivery_no).where(DeliveryHistory.delivery_no.like(f"DH-{date_str}-%")).order_by(desc(DeliveryHistory.delivery_no)).limit(1)
    dh_res = await db.execute(dh_query)
    last_dh_no = dh_res.scalar()
    new_seq = 1
    if last_dh_no:
        try: new_seq = int(last_dh_no.split("-")[-1]) + 1
        except: pass
    delivery_no = f"DH-{date_str}-{new_seq:03d}"

    # ─────────────────────────────────────────────────────────────
    # [no_plan_source == "PRODUCE"] 생산계획 자동 생성 및 완료 처리
    #   납품 수량만큼 생산계획 IN(+qty) 기록 → 이후 납품 OUT(-qty)과 상쇄
    #   결과: 기존 재고는 변동 없음 (새로 생산하여 납품한 것으로 기록)
    # ─────────────────────────────────────────────────────────────
    if delivery_in.no_plan_source == "PRODUCE":
        # ProductionPlan, ProductionPlanItem, ProductionStatus imported at top level
        from app.api.utils.inventory import handle_stock_movement, handle_backflush
        from app.models.inventory import TransactionType

        # 생산 계획 번호 생성
        pp_prefix = f"PP-AUTO-{date_str}-"
        pp_last = (await db.execute(
            select(ProductionPlan.plan_no).where(ProductionPlan.plan_no.like(f"{pp_prefix}%"))
            .order_by(desc(ProductionPlan.plan_no)).limit(1)
        )).scalar()
        pp_seq = (int(pp_last.split("-")[-1]) + 1) if pp_last else 1
        auto_plan_no = f"{pp_prefix}{pp_seq:03d}"

        # 생산 계획 헤더 생성 (COMPLETED 상태로 직접 확정)
        auto_plan = ProductionPlan(
            plan_no=auto_plan_no,
            order_id=order_id,
            status=ProductionStatus.COMPLETED,
            actual_completion_date=delivery_in.delivery_date or now_kst().date(),
            note=f"생산계획 없음 납품 처리에 의한 자동 생성 ({delivery_no})"
        )
        db.add(auto_plan)
        await db.flush()  # plan.id 확보

        # 납품 품목별 공정 아이템 + 재고 입고(IN) 처리
        product_qty_map = {}
        for item_in in delivery_in.items:
            order_item = next((oi for oi in db_order.items if oi.id == item_in.order_item_id), None)
            if not order_item or item_in.quantity <= 0:
                continue
            pid = order_item.product_id
            product_qty_map[pid] = product_qty_map.get(pid, 0) + item_in.quantity

        for seq_idx, (pid, qty) in enumerate(product_qty_map.items(), start=1):
            # 생산 공정 아이템 (간단히 INTERNAL 단일 공정)
            auto_item = ProductionPlanItem(
                plan_id=auto_plan.id,
                product_id=pid,
                quantity=qty,
                sequence=seq_idx,
                course_type="INTERNAL",
                status=ProductionStatus.COMPLETED,
                stock_deducted=True,
            )

            db.add(auto_item)
            # 완제품 재고 입고 기록 (Production IN → 이후 납품 OUT과 상쇄)
            await handle_stock_movement(
                db=db, product_id=pid, quantity=qty,
                transaction_type=TransactionType.IN,
                reference=f"Auto-Produce ({auto_plan_no})"
            )
            # BOM 부품 백플러시 (실제 생산 시 부품 소모로 간주)
            await handle_backflush(db=db, parent_product_id=pid, produced_quantity=qty,
                                   reference=auto_plan_no)

        await db.flush()
        print(f"[create_delivery] Auto production plan created: {auto_plan_no} for order {order_id}")

    # Create Delivery History Header
    db_delivery = DeliveryHistory(
        order_id=order_id,
        delivery_date=delivery_in.delivery_date or now_kst().date(),
        tax_invoice_date=delivery_in.tax_invoice_date,
        delivery_no=delivery_no,
        note=delivery_in.note,
        attachment_files=delivery_in.attachment_files,
        statement_json=delivery_in.statement_json,
        supplier_info=delivery_in.supplier_info,
        is_export=delivery_in.is_export or False,
        invoice_no=delivery_in.invoice_no,
        override_partner_id=delivery_in.override_partner_id,  # 납품처 오버라이드
    )
    db.add(db_delivery)
    await db.flush()

    # Process Items and Update Order Items
    all_completed = True
    for item_in in delivery_in.items:
        # Find order item
        order_item = next((oi for oi in db_order.items if oi.id == item_in.order_item_id), None)
        if not order_item: continue
        
        # Create History Item
        db_item = DeliveryHistoryItem(
            delivery_id=db_delivery.id,
            order_item_id=item_in.order_item_id,
            quantity=item_in.quantity
        )
        db.add(db_item)
        
        prev_delivered = order_item.delivered_quantity or 0
        # Update delivered_quantity
        order_item.delivered_quantity = prev_delivered + item_in.quantity
        
        from app.api.utils.inventory import handle_stock_movement
        from app.models.inventory import TransactionType

        if delivery_in.deduct_stock is not False:
            # 1) "재고에서 소진" 선택 시: 납품 수량 전액을 현재고에서 차감
            await handle_stock_movement(
                db=db,
                product_id=order_item.product_id,
                quantity=-item_in.quantity,
                transaction_type=TransactionType.OUT,
                reference=delivery_no
            )
        else:
            # 2) "재고 소진 안 함" 선택 시 (재연마·UNSM·임가공 등):
            # 만약 이 수주의 생산계획이 먼저 완료되어 이미 +수량이 재고로 입고(stock_deducted=True)되었다면,
            # 입고된 수량 한도 내에서 상쇄 출고(-수량)하여 재고가 계속 쌓이는 현상을 방지합니다.
            # 아직 생산완료 입고가 안 된 상태라면 차감하지 않고 아래에서 stock_deducted=True로 마킹하여
            # 이후 자동 완료 시에도 +입고가 일어나지 않게(순변동 0) 처리합니다.
            already_stocked_qty = 0
            order_plans_res = await db.execute(
                select(ProductionPlan).options(selectinload(ProductionPlan.items)).where(
                    ProductionPlan.order_id == order_id,
                    ProductionPlan.status != ProductionStatus.CANCELED
                )
            )
            for o_plan in order_plans_res.scalars().all():
                p_items = [pi for pi in (o_plan.items or []) if pi.product_id == order_item.product_id]
                if p_items:
                    last_p_item = max(p_items, key=lambda x: x.sequence)
                    if last_p_item.stock_deducted:
                        already_stocked_qty += (last_p_item.quantity or 0)

            remaining_to_offset = max(0, already_stocked_qty - prev_delivered)
            offset_qty = min(item_in.quantity, remaining_to_offset)
            if offset_qty > 0:
                await handle_stock_movement(
                    db=db,
                    product_id=order_item.product_id,
                    quantity=-offset_qty,
                    transaction_type=TransactionType.OUT,
                    reference=f"{delivery_no} (생산입고분 상쇄)"
                )
        
        # Check if this item is fulfilled
        if order_item.delivered_quantity < order_item.quantity:
            all_completed = False

    # ─────────────────────────────────────────────────────────────
    # [BOM 부품 재고 차감] 미완료 생산계획(Case 2) 또는 생산계획 없음(Case 3) 납품 시
    # 사용자가 선택한 BOM 하위 부품을 차감합니다. (no_plan_source == "PRODUCE"는 위에서 이미 handle_backflush 처리)
    # ─────────────────────────────────────────────────────────────
    if delivery_in.deduct_bom and delivery_in.no_plan_source != "PRODUCE":
        from app.api.utils.inventory import deduct_bom_component

        if delivery_in.bom_deductions is not None:
            deduct_child_ids = list({
                b.child_product_id for b in delivery_in.bom_deductions if (b.quantity or 0) > 0
            })
            child_name_map = {}
            if deduct_child_ids:
                cn_res = await db.execute(
                    select(Product.id, Product.name).where(Product.id.in_(deduct_child_ids))
                )
                child_name_map = {r.id: r.name for r in cn_res.all()}

            for b_item in delivery_in.bom_deductions:
                if (b_item.quantity or 0) <= 0:
                    continue
                await deduct_bom_component(
                    db=db,
                    child_product_id=b_item.child_product_id,
                    required_qty=int(b_item.quantity),
                    substitute_product_id=b_item.substitute_product_id,
                    child_name=child_name_map.get(b_item.child_product_id),
                    reference=delivery_no,
                    ref_prefix="Delivery BOM",
                )
        else:
            # API 직접 호출(bom_deductions 미전달) 시: 미완료/무계획 품목의 비소모품 BOM 전체 차감
            fb_qty_map = {}
            for item_in in delivery_in.items:
                order_item = next((oi for oi in db_order.items if oi.id == item_in.order_item_id), None)
                if not order_item or not order_item.product_id or item_in.quantity <= 0:
                    continue
                fb_qty_map[order_item.product_id] = fb_qty_map.get(order_item.product_id, 0) + int(item_in.quantity)

            if fb_qty_map:
                fb_plans_res = await db.execute(
                    select(ProductionPlan)
                    .options(selectinload(ProductionPlan.items))
                    .where(
                        ProductionPlan.order_id == order_id,
                        ProductionPlan.status != ProductionStatus.CANCELED,
                    )
                )
                fb_plans = fb_plans_res.scalars().all()
                target_pids = []
                for pid in fb_qty_map:
                    matched = []
                    for o_plan in fb_plans:
                        p_items = [pi for pi in (o_plan.items or []) if pi.product_id == pid]
                        if p_items:
                            matched.append((o_plan, p_items))
                    if not matched:
                        target_pids.append(pid)
                    else:
                        is_all_done = all(
                            o_plan.status == ProductionStatus.COMPLETED
                            or max(p_items, key=lambda x: x.sequence or 0).status == ProductionStatus.COMPLETED
                            for o_plan, p_items in matched
                        )
                        if not is_all_done:
                            target_pids.append(pid)

                if target_pids:
                    fb_bom_res = await db.execute(
                        select(BOM)
                        .options(selectinload(BOM.child_product), selectinload(BOM.substitute_product))
                        .where(BOM.parent_product_id.in_(target_pids))
                    )
                    for bi in fb_bom_res.scalars().all():
                        if not bi.child_product or bi.child_product.item_type == "CONSUMABLE":
                            continue
                        req_qty = int((bi.required_quantity or 0) * fb_qty_map.get(bi.parent_product_id, 0))
                        if req_qty <= 0:
                            continue
                        sub_id = (
                            bi.substitute_product_id
                            if (bi.substitute_product and bi.substitute_product.item_type != "CONSUMABLE")
                            else None
                        )
                        await deduct_bom_component(
                            db=db,
                            child_product_id=bi.child_product_id,
                            required_qty=req_qty,
                            substitute_product_id=sub_id,
                            child_name=bi.child_product.name,
                            reference=delivery_no,
                            ref_prefix="Delivery BOM",
                        )

    # 납품 시점에 사용자가 재고 차감 여부(deduct_stock)를 명시적으로 결정했으므로,
    # 아직 미완료인 생산계획이 자동 완료(complete_production_for_order)될 때 완제품 재고가 임의로 추가 입고되지 않도록 stock_deducted 플래그를 선처리합니다.
    if delivery_in.no_plan_source != "PRODUCE":
        uncompleted_plans_res = await db.execute(
            select(ProductionPlan).options(selectinload(ProductionPlan.items)).where(
                ProductionPlan.order_id == order_id,
                ProductionPlan.status != ProductionStatus.COMPLETED
            )
        )
        for u_plan in uncompleted_plans_res.scalars().all():
            for u_item in (u_plan.items or []):
                if not u_item.stock_deducted:
                    u_item.stock_deducted = True
                    db.add(u_item)


    # 모든 in-memory 변경사항을 DB에 flush (delivered_quantity 포함)
    await db.flush()

    # DB에서 직접 합계 조회 (가장 신뢰할 수 있는 방법)
    from sqlalchemy import func as _sfunc
    qty_stmt = select(
        _sfunc.sum(SalesOrderItem.quantity).label('total'),
        _sfunc.sum(SalesOrderItem.delivered_quantity).label('delivered')
    ).where(SalesOrderItem.order_id == order_id)
    qty_res = await db.execute(qty_stmt)
    qty_row = qty_res.first()
    total_qty = int(qty_row.total or 0)
    delivered_qty = int(qty_row.delivered or 0)

    all_completed = (total_qty > 0 and delivered_qty >= total_qty)
    if all_completed:
        db_order.status = OrderStatus.DELIVERY_COMPLETED
        db_order.actual_delivery_date = db_delivery.delivery_date
    elif delivered_qty > 0:
        db_order.status = OrderStatus.PARTIALLY_DELIVERED
    # else: 납품 수량이 0이면 상태 유지 (비정상 케이스)

    # 납품 + 상태 먼저 확정 commit (부수효과와 분리)
    await db.commit()

    # [Fix] 납품 완료 시 연관 생산계획 자동 완료 처리 (non-fatal)
    if all_completed:
        try:
            await complete_production_for_order(db, order_id=order_id, reference=delivery_no)
            # [Fix] 수주 직접 연결 MRP 소요량 자동 완결 처리
            await db.execute(
                update(MaterialRequirement)
                .where(MaterialRequirement.order_id == order_id)
                .where(MaterialRequirement.status != "COMPLETED")
                .values(status="COMPLETED")
            )
            await db.commit()
        except Exception as e:
            print(f'[create_delivery] Auto-complete production plan failed (non-fatal): {e}')
            try:
                await db.rollback()
            except Exception:
                pass

    await db.refresh(db_delivery)
    
    # Eager load for response
    query = select(DeliveryHistory).options(
        selectinload(DeliveryHistory.items).selectinload(DeliveryHistoryItem.order_item).selectinload(SalesOrderItem.product)
    ).where(DeliveryHistory.id == db_delivery.id)
    res = await db.execute(query)
    return res.scalars().first()

@router.get("/orders/{order_id}/delivery", response_model=List[schemas.DeliveryHistory])
async def get_delivery_histories(
    order_id: int,
    db: AsyncSession = Depends(deps.get_db)
):
    query = select(DeliveryHistory).options(
        selectinload(DeliveryHistory.items).selectinload(DeliveryHistoryItem.order_item).selectinload(SalesOrderItem.product),
        joinedload(DeliveryHistory.override_partner)
    ).where(DeliveryHistory.order_id == order_id).order_by(desc(DeliveryHistory.delivery_date))
    res = await db.execute(query)
    return res.unique().scalars().all()

@router.put("/orders/{order_id}/delivery/{delivery_id}", response_model=schemas.DeliveryHistory)
async def update_order_delivery(
    order_id: int,
    delivery_id: int,
    delivery_update: schemas.DeliveryHistoryUpdate,
    db: AsyncSession = Depends(deps.get_db)
):
    query = select(DeliveryHistory).where(
        DeliveryHistory.id == delivery_id,
        DeliveryHistory.order_id == order_id
    )
    res = await db.execute(query)
    db_delivery = res.scalars().first()
    if not db_delivery:
        raise HTTPException(status_code=404, detail="Delivery history not found")

    if delivery_update.statement_json is not None:
        existing_stmt = db_delivery.statement_json or {}
        if isinstance(existing_stmt, str):
            import json as _json
            try:
                existing_stmt = _json.loads(existing_stmt)
            except Exception:
                existing_stmt = {}
        if isinstance(existing_stmt, dict) and isinstance(delivery_update.statement_json, dict):
            merged_stmt = {**existing_stmt, **delivery_update.statement_json}
        else:
            merged_stmt = delivery_update.statement_json
        db_delivery.statement_json = merged_stmt
        from sqlalchemy.orm.attributes import flag_modified
        flag_modified(db_delivery, "statement_json")
    if delivery_update.supplier_info is not None:
        db_delivery.supplier_info = delivery_update.supplier_info
    if delivery_update.invoice_no is not None:
        db_delivery.invoice_no = delivery_update.invoice_no
    if "tax_invoice_date" in delivery_update.model_fields_set:
        db_delivery.tax_invoice_date = delivery_update.tax_invoice_date
    
    await db.commit()
    await db.refresh(db_delivery)
    
    # Eager load for response to avoid MissingGreenlet
    query = select(DeliveryHistory).options(
        selectinload(DeliveryHistory.items).selectinload(DeliveryHistoryItem.order_item).selectinload(SalesOrderItem.product),
        selectinload(DeliveryHistory.order).selectinload(SalesOrder.items).selectinload(SalesOrderItem.product),
        selectinload(DeliveryHistory.order).selectinload(SalesOrder.partner)
    ).where(DeliveryHistory.id == delivery_id)
    res = await db.execute(query)
    return res.scalars().first()

@router.post("/orders/delivery/{delivery_id}/attach-statement")
async def attach_delivery_statement(
    delivery_id: int,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(deps.get_db)
):
    """
    거래명세서 PDF를 납품 이력에 첨부파일로 저장
    """
    query = select(DeliveryHistory).where(DeliveryHistory.id == delivery_id)
    res = await db.execute(query)
    db_delivery = res.scalars().first()
    
    if not db_delivery:
        raise HTTPException(status_code=404, detail="Delivery history not found")

    # Ensure uploads directory exists
    upload_dir = os.path.join("uploads", "statements")
    if not os.path.exists(upload_dir):
        os.makedirs(upload_dir, exist_ok=True)

    # Save File
    file_ext = os.path.splitext(file.filename)[1]
    file_name = f"stmt_{delivery_id}_{uuid.uuid4().hex[:8]}{file_ext}"
    file_path = os.path.join(upload_dir, file_name)
    
    with open(file_path, "wb") as buffer:
        content = await file.read()
        buffer.write(content)

    # Update attachment_files (JSON list)
    current_files = db_delivery.attachment_files or []
    new_file_url = f"/uploads/statements/{file_name}"
    if new_file_url not in current_files:
        current_files.append(new_file_url)
        db_delivery.attachment_files = current_files
        from sqlalchemy.orm.attributes import flag_modified
        flag_modified(db_delivery, "attachment_files")

    await db.commit()
    return {"status": "success", "file_url": new_file_url}

@router.post("/orders/{order_id}/batch-complete")
async def batch_complete_order(
    order_id: int,
    db: AsyncSession = Depends(deps.get_db)
):
    """
    납품 완결 시 후방 공정(생산계획, 발주) 일괄 완료 처리
    """
    # 1. 생산 계획 COMPLETED
    plans_query = select(ProductionPlan).where(ProductionPlan.order_id == order_id)
    plans_res = await db.execute(plans_query)
    plans = plans_res.scalars().all()
    plan_ids = [p.id for p in plans]
    
    for plan in plans:
        plan.status = "COMPLETED"
        db.add(plan)

    # 2. 관련 생산 공정(ProductionPlanItem) COMPLETED
    if plan_ids:
        items_query = select(ProductionPlanItem).where(ProductionPlanItem.plan_id.in_(plan_ids))
        items_res = await db.execute(items_query)
        plan_items = items_res.scalars().all()
        plan_item_ids = [pi.id for pi in plan_items]
        for pi in plan_items:
            pi.status = "COMPLETED"
            db.add(pi)

    # 3. 관련 자재 발주(PurchaseOrder) COMPLETED (PENDING/ORDERED 건)
    # 직접 연결된 PO
    po_query = select(PurchaseOrder).where(
        PurchaseOrder.order_id == order_id,
        PurchaseOrder.status.in_(["PENDING", "ORDERED", "PARTIAL"])
    )
    po_res = await db.execute(po_query)
    for po in po_res.scalars().all():
        po.status = PurchaseStatus.COMPLETED
        db.add(po)

    # 생산계획(PlanItem)을 통해 연결된 PO
    if plan_ids:
        subquery = select(PurchaseOrderItem.id).where(
            PurchaseOrderItem.production_plan_item_id.in_(plan_item_ids)
        )
        sub_po_query = select(PurchaseOrder).join(PurchaseOrderItem).where(
            PurchaseOrderItem.id.in_(subquery),
            PurchaseOrder.status.in_(["PENDING", "ORDERED", "PARTIAL"])
        )
        sub_po_res = await db.execute(sub_po_query)
        for po in sub_po_res.scalars().all():
            po.status = PurchaseStatus.COMPLETED
            db.add(po)

    # 4. 관련 외주 발주(OutsourcingOrder) COMPLETED
    if plan_ids:
        subquery = select(OutsourcingOrderItem.id).where(
            OutsourcingOrderItem.production_plan_item_id.in_(plan_item_ids)
        )
        os_query = select(OutsourcingOrder).join(OutsourcingOrderItem).where(
            OutsourcingOrderItem.id.in_(subquery),
            OutsourcingOrder.status.in_(["PENDING", "ORDERED"])
        )
        os_res = await db.execute(os_query)
        for os_card in os_res.scalars().all():
            os_card.status = OutsourcingStatus.COMPLETED
            db.add(os_card)

    # 5. MRP(MaterialRequirement) COMPLETED
    mrp_query = select(MaterialRequirement).where(MaterialRequirement.order_id == order_id)
    mrp_res = await db.execute(mrp_query)
    for mrp in mrp_res.scalars().all():
        mrp.status = "COMPLETED"
        db.add(mrp)

    await db.commit()
    return {"message": "Success", "plan_count": len(plans)}

@router.get("/delivery-status", response_model=List[schemas.DeliveryStatusResponse])
@router.get("/delivery-status/", response_model=List[schemas.DeliveryStatusResponse], include_in_schema=False)
async def read_delivery_status(
    response: Response,
    order_id: Optional[int] = None,
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
    partner_name: Optional[str] = None,
    major_group_id: Optional[int] = None,
    status: Optional[str] = None,
    date_type: Optional[str] = "order", # order or delivery
    hide_completed: bool = False,
    skip: int = 0,
    limit: Optional[int] = None,
    db: AsyncSession = Depends(deps.get_db)
):
    """
    납품 현황 조회를 위한 수주 목록 (배송 이력 포함)
    """
    base_query = select(SalesOrder)

    if order_id is not None:
        base_query = base_query.where(SalesOrder.id == order_id)

    # 1. Date Type Filtering
    if date_type == "delivery":
        if start_date or end_date:
            dh_subq = select(DeliveryHistory.order_id)
            if start_date:
                dh_subq = dh_subq.where(DeliveryHistory.delivery_date >= start_date)
            if end_date:
                dh_subq = dh_subq.where(DeliveryHistory.delivery_date <= end_date)
            base_query = base_query.where(SalesOrder.id.in_(dh_subq))
    else:
        if start_date:
            base_query = base_query.where(SalesOrder.order_date >= start_date)
        if end_date:
            base_query = base_query.where(SalesOrder.order_date <= end_date)

    if partner_name:
        partner_subq = select(Partner.id).where(Partner.name.ilike(f"%{partner_name}%"))
        base_query = base_query.where(SalesOrder.partner_id.in_(partner_subq))
    if major_group_id:
        from app.models.product import ProductGroup
        subquery = select(SalesOrderItem.order_id).join(Product).join(ProductGroup, Product.group_id == ProductGroup.id)\
                     .where(or_(ProductGroup.id == major_group_id, ProductGroup.parent_id == major_group_id))
        base_query = base_query.where(SalesOrder.id.in_(subquery))
    if status and status != 'ALL':
        if status == OrderStatus.DELIVERED or status == "DELIVERED":
            base_query = base_query.where(SalesOrder.status.in_([OrderStatus.DELIVERED, OrderStatus.DELIVERY_COMPLETED]))
        else:
            base_query = base_query.where(SalesOrder.status == status)
    if hide_completed:
        base_query = base_query.where(SalesOrder.status.not_in([OrderStatus.DELIVERY_COMPLETED, OrderStatus.DELIVERED]))

    # Total count header for paginated UI
    count_subq = base_query.with_only_columns(SalesOrder.id).subquery()
    total_count = int((await db.execute(select(func.count()).select_from(count_subq))).scalar() or 0)
    response.headers["X-Total-Count"] = str(total_count)

    query = base_query.options(
        # partner (required by SalesOrder schema)
        selectinload(SalesOrder.partner).options(noload(Partner.contacts)),
        # items -> product (required by SalesOrderItem schema)
        selectinload(SalesOrder.items).selectinload(SalesOrderItem.product).options(
            noload(Product.standard_processes),
            noload(Product.bom_items),
            noload(Product.price_history),
        ),
        # delivery_histories -> items -> order_item -> product + override_partner
        selectinload(SalesOrder.delivery_histories).options(
            selectinload(DeliveryHistory.items).selectinload(
                DeliveryHistoryItem.order_item
            ).selectinload(SalesOrderItem.product).options(
                noload(Product.standard_processes),
                noload(Product.bom_items),
                noload(Product.price_history),
            ),
            joinedload(DeliveryHistory.override_partner).options(noload(Partner.contacts)),
        ),
    ).order_by(desc(SalesOrder.order_date), desc(SalesOrder.id))

    if skip > 0:
        query = query.offset(skip)
    if limit is not None:
        query = query.limit(limit)

    result = await db.execute(query)
    orders = result.scalars().unique().all()
    for order in orders:
        for item in order.items:
            if item.product:
                item.specification = item.product.specification
        for dh in (order.delivery_histories or []):
            for dhi in (dh.items or []):
                if dhi.order_item and dhi.order_item.product:
                    dhi.order_item.specification = dhi.order_item.product.specification
    return orders


@router.get("/undelivered-items")
async def read_undelivered_items(
    major_group_id: Optional[int] = None,
    partner_name: Optional[str] = None,
    product_query: Optional[str] = None,
    date_type: str = Query(default="order"),  # "order" or "due"
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
    overdue_only: bool = False,
    db: AsyncSession = Depends(deps.get_db),
):
    """
    업체별·품목별 미납현황 조회 (발주건 기준 수주일, 납기요청일, 미납수량, 생산진행현황 포함)
    """
    from app.models.product import ProductGroup

    today_kst = now_kst().date()
    delivered_col = func.coalesce(SalesOrderItem.delivered_quantity, 0)
    remaining_col = SalesOrderItem.quantity - delivered_col

    prod_name_col = func.coalesce(Product.name, SalesOrderItem.product_name, "-")
    spec_col = func.coalesce(Product.specification, "")

    stmt = (
        select(
            SalesOrderItem.id.label("order_item_id"),
            SalesOrder.id.label("order_id"),
            SalesOrder.order_no.label("order_no"),
            SalesOrder.order_date.label("order_date"),
            SalesOrder.delivery_date.label("delivery_date"),
            SalesOrder.status.label("order_status"),
            SalesOrder.note.label("order_note"),
            Partner.id.label("partner_id"),
            func.coalesce(Partner.name, "-").label("partner_name"),
            SalesOrderItem.product_id.label("product_id"),
            prod_name_col.label("product_name"),
            spec_col.label("specification"),
            SalesOrderItem.quantity.label("order_quantity"),
            delivered_col.label("delivered_quantity"),
            remaining_col.label("remaining_quantity"),
            SalesOrderItem.unit_price.label("unit_price"),
            SalesOrderItem.currency.label("currency"),
            SalesOrderItem.note.label("item_note"),
        )
        .select_from(SalesOrderItem)
        .join(SalesOrder, SalesOrderItem.order_id == SalesOrder.id)
        .outerjoin(Partner, SalesOrder.partner_id == Partner.id)
        .outerjoin(Product, SalesOrderItem.product_id == Product.id)
        .where(
            SalesOrder.status.not_in([
                OrderStatus.DELIVERY_COMPLETED,
                OrderStatus.DELIVERED,
                OrderStatus.CANCELLED,
            ]),
            remaining_col > 0,
        )
    )

    if major_group_id is not None:
        sub_grp = select(ProductGroup.id).where(ProductGroup.parent_id == major_group_id)
        stmt = stmt.where(
            or_(Product.group_id == major_group_id, Product.group_id.in_(sub_grp))
        )

    if partner_name:
        stmt = stmt.where(Partner.name.ilike(f"%{partner_name.strip()}%"))

    if product_query:
        pq = f"%{product_query.strip()}%"
        stmt = stmt.where(
            or_(
                Product.name.ilike(pq),
                Product.specification.ilike(pq),
                SalesOrderItem.product_name.ilike(pq),
            )
        )

    date_col = SalesOrder.delivery_date if date_type == "due" else SalesOrder.order_date
    if start_date:
        stmt = stmt.where(date_col.is_not(None), date_col >= start_date)
    if end_date:
        stmt = stmt.where(date_col.is_not(None), date_col <= end_date)

    if overdue_only:
        stmt = stmt.where(
            SalesOrder.delivery_date.is_not(None),
            SalesOrder.delivery_date < today_kst,
        )

    stmt = stmt.order_by(
        Partner.name.asc().nullslast(),
        prod_name_col.asc(),
        spec_col.asc(),
        SalesOrder.delivery_date.asc().nullslast(),
        SalesOrder.order_date.asc(),
        SalesOrder.id.asc(),
        SalesOrderItem.id.asc(),
    )

    rows = (await db.execute(stmt)).all()
    unique_order_ids = list({r.order_id for r in rows})
    _, plan_rows_by_order_prod = await _fetch_production_progress_by_order_product(db, unique_order_ids)

    items = []
    partner_keys = set()
    product_keys = set()
    total_remaining_qty = 0
    overdue_count = 0

    for r in rows:
        order_status_val = getattr(r.order_status, "value", str(r.order_status))
        is_order_prod_done = order_status_val == "PRODUCTION_COMPLETED"

        p_rows = plan_rows_by_order_prod.get((r.order_id, r.product_id), []) if r.product_id else []
        total_steps = len(p_rows)
        completed_steps = sum(1 for pr in p_rows if pr["is_done"])
        has_item_plan = total_steps > 0

        if is_order_prod_done or (has_item_plan and completed_steps == total_steps):
            prod_status = "PRODUCTION_COMPLETED"
            prod_progress = 100
        elif has_item_plan:
            raw_pct = int(round((sum(pr["ratio"] for pr in p_rows) / total_steps) * 100))
            prod_progress = min(99, max(0, raw_pct))
            prod_status = "IN_PROGRESS"
        else:
            prod_status = "NO_PLAN"
            prod_progress = 0

        due_date = r.delivery_date
        days_diff = (due_date - today_kst).days if due_date else None
        is_overdue = days_diff is not None and days_diff < 0

        rem_qty = int(r.remaining_quantity or 0)
        unit_price = float(r.unit_price or 0.0)
        cur = r.currency or "KRW"

        partner_keys.add(r.partner_id if r.partner_id is not None else r.partner_name)
        product_keys.add(
            r.product_id if r.product_id is not None else f"{r.product_name}::{r.specification}"
        )
        total_remaining_qty += rem_qty
        if is_overdue:
            overdue_count += 1

        items.append({
            "order_item_id": r.order_item_id,
            "order_id": r.order_id,
            "order_no": r.order_no,
            "order_date": r.order_date.isoformat() if r.order_date else None,
            "delivery_date": due_date.isoformat() if due_date else None,
            "order_status": order_status_val,
            "partner_id": r.partner_id,
            "partner_name": r.partner_name or "-",
            "product_id": r.product_id,
            "product_name": r.product_name or "-",
            "specification": r.specification or "",
            "order_quantity": int(r.order_quantity or 0),
            "delivered_quantity": int(r.delivered_quantity or 0),
            "remaining_quantity": rem_qty,
            "unit_price": unit_price,
            "currency": cur,
            "remaining_amount": round(rem_qty * unit_price, 2),
            "note": r.item_note or r.order_note or "",
            "production_status": prod_status,
            "production_progress": prod_progress,
            "completed_processes": completed_steps,
            "total_processes": total_steps,
            "days_diff": days_diff,
            "is_overdue": is_overdue,
        })

    return {
        "today": today_kst.isoformat(),
        "summary": {
            "partner_count": len(partner_keys),
            "product_count": len(product_keys),
            "item_count": len(items),
            "total_remaining_qty": total_remaining_qty,
            "overdue_count": overdue_count,
        },
        "items": items,
    }


# ─────────────────────────────────────────────────────────────
# 거래명세서 PDF 첨부 (납품 이력 → statement_json 업데이트)
# ─────────────────────────────────────────────────────────────
@router.post("/delivery-histories/{history_id}/attach-statement")
async def attach_statement_to_delivery_history(
    history_id: int,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(deps.get_db),
    current_user=Depends(deps.get_current_user),
):
    """거래명세서 PDF를 저장하고 해당 DeliveryHistory에 링크를 저장합니다."""
    # 1. Fetch delivery history
    result = await db.execute(select(DeliveryHistory).where(DeliveryHistory.id == history_id))
    history = result.scalars().first()
    if not history:
        raise HTTPException(status_code=404, detail="DeliveryHistory not found")

    # 2. Save PDF file to disk
    _BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    save_dir = os.path.join(_BASE_DIR, "uploads", "statements")
    os.makedirs(save_dir, exist_ok=True)

    filename = f"statement_{history_id}_{now_kst().strftime('%Y%m%d%H%M%S')}.pdf"
    file_path = os.path.join(save_dir, filename)
    content = await file.read()
    with open(file_path, "wb") as f:
        f.write(content)

    # 3. Build public URL
    file_url = f"/static/statements/{filename}"

    # 4. Update statement_json on the history record
    existing = history.statement_json or {}
    if isinstance(existing, str):
        import json as _json
        try:
            existing = _json.loads(existing)
        except Exception:
            existing = {}
    existing["pdf_url"] = file_url
    existing["attached_at"] = now_kst().isoformat()
    history.statement_json = dict(existing)
    from sqlalchemy.orm.attributes import flag_modified
    flag_modified(history, "statement_json")

    await db.commit()
    await db.refresh(history)

    return {"status": "ok", "pdf_url": file_url, "history_id": history_id}


# ─────────────────────────────────────────────────────────────
# 납품 이력 수정 (PUT)
# ─────────────────────────────────────────────────────────────
@router.put("/delivery-histories/{history_id}", response_model=schemas.DeliveryHistory)
async def update_delivery_history(
    history_id: int,
    delivery_update: schemas.DeliveryHistoryUpdate,
    db: AsyncSession = Depends(deps.get_db),
    current_user=Depends(deps.get_current_user),
):
    """납품 이력 수정 API (수량 변경 시 수주 잔량 및 상태 동기화 포함)"""
    result = await db.execute(
        select(DeliveryHistory)
        .options(
            selectinload(DeliveryHistory.items).selectinload(DeliveryHistoryItem.order_item),
            selectinload(DeliveryHistory.order).selectinload(SalesOrder.items)
        )
        .where(DeliveryHistory.id == history_id)
    )
    history = result.scalars().first()
    if not history:
        raise HTTPException(status_code=404, detail="DeliveryHistory not found")

    # 1) 기본 정보 수정
    if delivery_update.note is not None:
        history.note = delivery_update.note
    if delivery_update.delivery_date is not None:
        history.delivery_date = delivery_update.delivery_date
    if "tax_invoice_date" in delivery_update.model_fields_set:
        history.tax_invoice_date = delivery_update.tax_invoice_date
    if delivery_update.statement_json is not None:
        existing_stmt = history.statement_json or {}
        if isinstance(existing_stmt, str):
            import json as _json
            try:
                existing_stmt = _json.loads(existing_stmt)
            except Exception:
                existing_stmt = {}
        if isinstance(existing_stmt, dict) and isinstance(delivery_update.statement_json, dict):
            merged_stmt = {**existing_stmt, **delivery_update.statement_json}
        else:
            merged_stmt = delivery_update.statement_json
        history.statement_json = merged_stmt
        from sqlalchemy.orm.attributes import flag_modified
        flag_modified(history, "statement_json")
    if delivery_update.supplier_info is not None:
        history.supplier_info = delivery_update.supplier_info
    if delivery_update.invoice_no is not None:
        history.invoice_no = delivery_update.invoice_no
    if delivery_update.override_partner_id is not None:
        history.override_partner_id = delivery_update.override_partner_id
    elif "override_partner_id" in delivery_update.model_fields_set and delivery_update.override_partner_id is None:
        history.override_partner_id = None  # 명시적으로 None 전달 시 원복

    # 2) 품목 수량 수정 및 수주 데이터 동기화
    if delivery_update.items is not None:
        for item_in in delivery_update.items:
            # 기존 납품 내역 아이템 찾기
            dh_item = next((it for it in history.items if it.order_item_id == item_in.order_item_id), None)
            if not dh_item:
                continue # 혹은 새로 추가하는 로직이 필요할 수 있으나 여기선 수정만 처리
            
            old_qty = dh_item.quantity
            new_qty = item_in.quantity
            diff = new_qty - old_qty
            
            if diff != 0:
                # 납품 이력 아이템 수량 업데이트
                dh_item.quantity = new_qty
                # 수주 품목의 누적 납품 수량 업데이트
                if dh_item.order_item:
                    dh_item.order_item.delivered_quantity = max(0, (dh_item.order_item.delivered_quantity or 0) + diff)
                    
                    # Update Inventory (Deduct stock by diff)
                    from app.api.utils.inventory import handle_stock_movement
                    from app.models.inventory import TransactionType
                    await handle_stock_movement(
                        db=db,
                        product_id=dh_item.order_item.product_id,
                        quantity=-diff,
                        transaction_type=TransactionType.OUT if diff > 0 else TransactionType.ADJUSTMENT,
                        reference=history.delivery_no
                    )

        # 3) 수주 상태 재계산 — flush 후 DB 최신값으로 직접 재조회 (selectinload stale 캐시 문제 방지)
        # !! 이 블록은 if delivery_update.items 밖으로 이동 !!

    # 수주 상태 재계산 (항상 실행, items 제공 여부와 무관)
    order_id = history.order_id
    if order_id:
        await db.flush()  # pending delivered_quantity 변경을 DB에 먼저 반영

        # 최신 수주 품목 수량을 DB에서 직접 재조회
        fresh_items_res = await db.execute(
            select(SalesOrderItem).where(SalesOrderItem.order_id == order_id)
        )
        fresh_items = fresh_items_res.scalars().all()
        total_qty = sum(it.quantity for it in fresh_items)
        delivered_qty = sum(it.delivered_quantity or 0 for it in fresh_items)

        # SalesOrder 직접 재조회 (세션에 제대로 트래킹되도록)
        ord_res = await db.execute(select(SalesOrder).where(SalesOrder.id == order_id))
        order = ord_res.scalars().first()

        if order and total_qty > 0:
            if delivered_qty >= total_qty:
                order.status = OrderStatus.DELIVERY_COMPLETED
                if not order.actual_delivery_date and history.delivery_date:
                    order.actual_delivery_date = history.delivery_date
                try:
                    await complete_production_for_order(db, order_id=order.id, reference=history.delivery_no)
                    await db.execute(
                        update(MaterialRequirement)
                        .where(MaterialRequirement.order_id == order.id)
                        .where(MaterialRequirement.status != "COMPLETED")
                        .values(status="COMPLETED")
                    )
                except Exception as e:
                    print(f'[update_delivery_history] Auto-complete production plan failed: {e}')
            elif delivered_qty > 0:
                order.status = OrderStatus.PARTIALLY_DELIVERED
            # delivered_qty == 0: 상태 변경 안 함 (CONFIRMED 강제 복귀 방지)

    await db.commit()
    await db.refresh(history)
    
    # Re-fetch with options after refresh to avoid MissingGreenlet
    result = await db.execute(
        select(DeliveryHistory)
        .options(
            selectinload(DeliveryHistory.items).selectinload(DeliveryHistoryItem.order_item).selectinload(SalesOrderItem.product),
            selectinload(DeliveryHistory.order).selectinload(SalesOrder.items).selectinload(SalesOrderItem.product),
            selectinload(DeliveryHistory.order).selectinload(SalesOrder.partner)
        )
        .where(DeliveryHistory.id == history_id)
    )
    return result.scalars().first()


# ─────────────────────────────────────────────────────────────
# 납품 이력 삭제/취소 (DELETE) - 수주 잔량 복원 포함
# ─────────────────────────────────────────────────────────────
@router.delete("/delivery-histories/{history_id}")
async def delete_delivery_history(
    history_id: int,
    db: AsyncSession = Depends(deps.get_db),
    current_user=Depends(deps.get_current_user),
):
    """납품 이력 삭제 API (삭제 시 수주 잔량 원복 포함)"""
    result = await db.execute(
        select(DeliveryHistory)
        .options(selectinload(DeliveryHistory.items).selectinload(DeliveryHistoryItem.order_item))
        .where(DeliveryHistory.id == history_id)
    )
    history = result.scalars().first()
    if not history:
        raise HTTPException(status_code=404, detail="DeliveryHistory not found")

    order_id = history.order_id

    # 1) 납품된 수량을 수주 품목의 delivered_quantity에서 차감 (원복)
    for dh_item in history.items:
        order_item = dh_item.order_item
        if order_item:
            order_item.delivered_quantity = max(0, (order_item.delivered_quantity or 0) - dh_item.quantity)
            
            # Update Inventory (Revert stock: Add back)
            from app.api.utils.inventory import handle_stock_movement
            from app.models.inventory import TransactionType
            await handle_stock_movement(
                db=db,
                product_id=order_item.product_id,
                quantity=dh_item.quantity,
                transaction_type=TransactionType.IN,
                reference=f"Delete DH ({history.delivery_no})"
            )

    # 1-B) 납품 시 차감했던 BOM 하위 부품 재고 복원 (Delivery BOM 이력 기준)
    reverted_delivery_bom = False
    if history.delivery_no:
        from app.models.inventory import StockTransaction, TransactionType
        from app.api.utils.inventory import handle_stock_movement
        bom_tx_res = await db.execute(
            select(StockTransaction)
            .options(selectinload(StockTransaction.stock))
            .where(
                StockTransaction.reference.like(f"Delivery BOM%({history.delivery_no})"),
                StockTransaction.quantity < 0,
            )
        )
        for bom_tx in bom_tx_res.scalars().all():
            if bom_tx.stock and bom_tx.stock.product_id:
                await handle_stock_movement(
                    db=db,
                    product_id=bom_tx.stock.product_id,
                    quantity=-bom_tx.quantity,
                    transaction_type=TransactionType.IN,
                    reference=f"Delete DH BOM ({history.delivery_no})",
                )
                reverted_delivery_bom = True

    # 2) 납품 이력 삭제
    await db.delete(history)
    await db.flush()

    # 3) 해당 수주의 상태 재계산
    order_result = await db.execute(
        select(SalesOrder)
        .options(selectinload(SalesOrder.items))
        .where(SalesOrder.id == order_id)
    )
    order = order_result.scalars().first()
    if order:
        remaining_histories = await db.execute(
            select(DeliveryHistory).where(DeliveryHistory.order_id == order_id)
        )
        has_deliveries = remaining_histories.scalars().first() is not None

        if not has_deliveries:
            # 전체 납품 이력이 삭제될 때: 납품 완료로 인해 강제 완료되었던 미진행 공정/발주(AOS/APO 등)는 다시 진행중/계획으로 복원
            from app.api.utils.status_cascade import revert_production_item_completed
            order_plans = (await db.execute(
                select(ProductionPlan)
                .options(
                    selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.work_log_items),
                    selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.purchase_items).selectinload(PurchaseOrderItem.purchase_order),
                    selectinload(ProductionPlan.items).selectinload(ProductionPlanItem.outsourcing_items).selectinload(OutsourcingOrderItem.outsourcing_order),
                )
                .where(
                    ProductionPlan.order_id == order_id,
                    ProductionPlan.status != ProductionStatus.CANCELED
                )
            )).scalars().all()

            any_plan_in_progress = False
            for o_plan in order_plans:
                for p_item in (o_plan.items or []):
                    if p_item.status != ProductionStatus.COMPLETED:
                        any_plan_in_progress = True
                        continue
                    ctype = (p_item.course_type or "").upper()
                    should_revert_item = False
                    if "OUTSOURCING" in ctype or "외주" in ctype:
                        active_ois = [oi for oi in (p_item.outsourcing_items or []) if oi.outsourcing_order and str(oi.outsourcing_order.status) != "CANCELED"]
                        if not active_ois or any((oi.outsourcing_order.order_no or "").startswith("AOS-") or "SO#" in (oi.outsourcing_order.note or "") for oi in active_ois):
                            should_revert_item = True
                    elif "PURCHASE" in ctype or "구매" in ctype:
                        active_pis = [pi for pi in (p_item.purchase_items or []) if pi.purchase_order and str(pi.purchase_order.status) != "CANCELED"]
                        if not active_pis or any((pi.purchase_order.order_no or "").startswith("APO-") or "SO#" in (pi.purchase_order.note or "") for pi in active_pis):
                            should_revert_item = True
                    else:
                        good_sum = sum(int(wl.good_quantity or 0) for wl in (p_item.work_log_items or []))
                        if good_sum < int(p_item.quantity or 0):
                            should_revert_item = True

                    if should_revert_item:
                        await revert_production_item_completed(
                            db,
                            p_item,
                            reference=f"Delete DH ({history.delivery_no})",
                            skip_bom_revert=reverted_delivery_bom,
                        )
                        p_item.status = ProductionStatus.PLANNED
                        db.add(p_item)
                        any_plan_in_progress = True

                if any_plan_in_progress and o_plan.status == ProductionStatus.COMPLETED:
                    o_plan.status = ProductionStatus.IN_PROGRESS
                    o_plan.actual_completion_date = None
                    db.add(o_plan)

            order.actual_delivery_date = None
            if any_plan_in_progress or not order_plans:
                order.status = OrderStatus.CONFIRMED
            else:
                order.status = OrderStatus.PRODUCTION_COMPLETED
            db.add(order)
        else:
            total_qty = sum(it.quantity for it in order.items)
            delivered_qty = sum(it.delivered_quantity or 0 for it in order.items)
            if delivered_qty >= total_qty:
                order.status = OrderStatus.DELIVERY_COMPLETED
            elif delivered_qty > 0:
                order.status = OrderStatus.PARTIALLY_DELIVERED
                order.actual_delivery_date = None
            else:
                order.status = OrderStatus.PRODUCTION_COMPLETED
                order.actual_delivery_date = None
            db.add(order)

    await db.commit()
    return {"status": "ok", "message": f"DeliveryHistory {history_id} deleted and quantities reverted"}

# --- TEMPORARY FIX ENDPOINT ---
@router.get("/fix-mismatched-plans")
async def fix_mismatched_plans_in_db(db: AsyncSession = Depends(deps.get_db)):
    """
    TEMPORARY ENDPOINT to auto-fix data corruption.
    """
    from sqlalchemy import text
    try:
        query = text("""
        UPDATE production_plan_items
        SET 
            product_id = (
                SELECT soi.product_id 
                FROM sales_orders so 
                JOIN sales_order_items soi ON so.id = soi.order_id 
                JOIN production_plans pp ON so.id = pp.order_id 
                WHERE pp.id = production_plan_items.plan_id
                LIMIT 1
            ),
            quantity = (
                SELECT soi.quantity 
                FROM sales_orders so 
                JOIN sales_order_items soi ON so.id = soi.order_id 
                JOIN production_plans pp ON so.id = pp.order_id 
                WHERE pp.id = production_plan_items.plan_id
                LIMIT 1
            )
        WHERE id IN (
            SELECT ppi.id
            FROM sales_orders so
            JOIN sales_order_items soi ON so.id = soi.order_id
            JOIN production_plans pp ON so.id = pp.order_id
            JOIN production_plan_items ppi ON pp.id = ppi.plan_id
            WHERE soi.product_id != ppi.product_id OR soi.quantity != ppi.quantity
        );
        """)
        await db.execute(query)
        await db.commit()
        return {"status": "success", "message": "어긋난 생산계획 품목 및 수량 데이터가 수주 데이터에 맞춰 정상적으로 동기화되었습니다. 새로고침해 주세요."}
    except Exception as e:
        await db.rollback()
        raise HTTPException(status_code=500, detail=str(e))
@router.get("/fix-completed-status-cascades")
async def fix_completed_status_cascades(db: AsyncSession = Depends(deps.get_db)):
    """
    과거 완료된 데이터(수주/생산)를 전수 조사하여 상태 연계 로직을 소급 적용합니다.
    """
    from app.api.utils.status_cascade import complete_production_for_order, on_production_item_completed
    from app.models.sales import SalesOrder, OrderStatus
    
    try:
        # 1. 납품 완료된 수주 조사
        so_stmt = select(SalesOrder.id).where(SalesOrder.status == OrderStatus.DELIVERY_COMPLETED)
        so_res = await db.execute(so_stmt)
        for so_id in so_res.scalars().all():
            await complete_production_for_order(db, order_id=so_id, reference="Migration-SO")
            
        # 2. 생산 완료된 계획 조사
        plan_stmt = select(ProductionPlan).where(ProductionPlan.status == ProductionStatus.COMPLETED)
        plan_res = await db.execute(plan_stmt)
        for plan in plan_res.scalars().all():
            # 하위 모든 공정 완료 처리 및 발주 연계
            ppi_stmt = select(ProductionPlanItem).where(
                ProductionPlanItem.plan_id == plan.id,
                ProductionPlanItem.status == ProductionStatus.COMPLETED
            )
            ppi_res = await db.execute(ppi_stmt)
            for item in ppi_res.scalars().all():
                # 이미 완료된 건이라도 발주 연계가 안 된 경우를 위해 재호출 (이미 완료 시 로직 건너뜀)
                await on_production_item_completed(db, item, reference="Migration-Plan")
        
        await db.commit()
        return {"status": "success", "message": "과거 완료된 데이터의 상태 동기화가 완료되었습니다."}
    except Exception as e:
        await db.rollback()
        import traceback
        return {"status": "error", "message": str(e), "trace": traceback.format_exc()}
