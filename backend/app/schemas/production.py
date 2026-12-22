from typing import Optional, List, Union, Any
from datetime import date, datetime
from pydantic import BaseModel, ConfigDict
from enum import Enum

from app.schemas.sales import SalesOrder, SalesOrderSimple
from app.schemas.product import ProductResponse, ProductSimple
from app.schemas.inventory import StockProductionResponse
from app.schemas.basics import EquipmentSimple, StaffSimple

class ProductionStatus(str, Enum):
    PENDING = "PENDING"
    PLANNED = "PLANNED"
    CONFIRMED = "CONFIRMED"
    IN_PROGRESS = "IN_PROGRESS"
    COMPLETED = "COMPLETED"
    CANCELED = "CANCELED"

# --- Item Schemas ---
class ProductionPlanItemBase(BaseModel):
    product_id: int
    process_name: str
    sequence: int
    course_type: str = "INTERNAL"
    quantity: int = 1
    gross_quantity: int = 0
    stock_use_quantity: int = 0
    stock_deducted: bool = False
    
    partner_name: Optional[str] = None
    work_center: Optional[str] = None
    estimated_time: Optional[float] = None
    
    start_date: Optional[date] = None
    end_date: Optional[date] = None
    worker_id: Optional[int] = None
    equipment_id: Optional[int] = None
    note: Optional[str] = None
    status: ProductionStatus = ProductionStatus.PLANNED
    cost: Optional[float] = 0.0
    unit_price: Optional[float] = 0.0  # 공정 단위 단가 (발주 자동기입용)
    attachment_file: Optional[Union[List[Any], str]] = None

class ProductionPlanItemCreate(ProductionPlanItemBase):
    id: Optional[int] = None

class ProductionPlanItemUpdate(BaseModel):
    partner_name: Optional[str] = None
    work_center: Optional[str] = None
    estimated_time: Optional[float] = None
    start_date: Optional[date] = None
    end_date: Optional[date] = None
    worker_id: Optional[int] = None
    equipment_id: Optional[int] = None
    note: Optional[str] = None
    status: Optional[ProductionStatus] = None
    cost: Optional[float] = None
    attachment_file: Optional[Union[List[Any], str]] = None
    quantity: Optional[int] = None
    gross_quantity: Optional[int] = None
    stock_use_quantity: Optional[int] = None
    stock_deducted: Optional[bool] = None

# --- Plan Schemas (Base) ---
class ProductionPlanBase(BaseModel):
    plan_date: Optional[date] = None
    status: Optional[ProductionStatus] = ProductionStatus.PLANNED
    actual_completion_date: Optional[date] = None  # 생산 완료일
    note: Optional[str] = None
    attachment_file: Optional[Union[List[Any], str]] = None
    sheet_metadata: Optional[dict] = None

# Forward refs for Purchasing
from app.schemas.purchasing import PurchaseOrderItemSimple, OutsourcingOrderItemSimple
from app.schemas.inventory import StockProductionResponse, StockProductionSimple, StockProductionOrderSimple

# --- Plan Schemas (Forward Declaration for Item) ---
class ProductionPlanSimple(ProductionPlanBase):
    id: int
    order_id: Optional[int] = None
    stock_production_id: Optional[int] = None
    stock_production_order_id: Optional[int] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    order: Optional[SalesOrderSimple] = None
    stock_production: Optional[StockProductionResponse] = None
    stock_production_order: Optional[StockProductionOrderSimple] = None

    model_config = ConfigDict(from_attributes=True)

class ProductionPlanItemSimple(ProductionPlanItemBase):
    id: int
    plan_id: int
    product: Optional[ProductResponse] = None
    plan: Optional[ProductionPlanSimple] = None
    equipment: Optional[EquipmentSimple] = None
    worker: Optional[StaffSimple] = None
    
    purchase_items: List[PurchaseOrderItemSimple] = []
    outsourcing_items: List[OutsourcingOrderItemSimple] = []
    completed_quantity: int = 0
    
    # [NEW] Fields for list display
    client_name: Optional[str] = None
    product_name_of_plan: Optional[str] = None
    original_quantity: Optional[int] = None
    ordered_quantity: Optional[int] = None

    model_config = ConfigDict(from_attributes=True)

class ProductionPlanItem(ProductionPlanItemSimple):
    work_log_items: List["WorkLogItemSimple"] = []

# --- Plan Schemas ---

class ProductionPlanCreate(BaseModel):
    order_id: Optional[int] = None
    stock_production_id: Optional[int] = None
    stock_production_order_id: Optional[int] = None
    plan_date: date
    note: Optional[str] = None
    items: Optional[List[ProductionPlanItemCreate]] = None

class ProductionPlanUpdate(BaseModel):
    order_id: Optional[int] = None
    stock_production_id: Optional[int] = None
    stock_production_order_id: Optional[int] = None
    plan_date: Optional[date] = None
    status: Optional[ProductionStatus] = None
    note: Optional[str] = None
    attachment_file: Optional[Union[List[Any], str]] = None
    sheet_metadata: Optional[dict] = None
    items: Optional[List[ProductionPlanItemCreate]] = None

class ProductionPlan(ProductionPlanBase):
    id: int
    order_id: Optional[int] = None
    stock_production_id: Optional[int] = None
    stock_production_order_id: Optional[int] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    order: Optional[SalesOrderSimple] = None
    stock_production: Optional[StockProductionResponse] = None
    stock_production_order: Optional[StockProductionOrderSimple] = None
    items: List[ProductionPlanItem] = []

    model_config = ConfigDict(from_attributes=True)



# --- Work Log Schemas ---

class WorkLogItemBase(BaseModel):
    plan_item_id: Optional[int] = None   # None이면 내부작업 실적
    worker_id: Optional[int] = None
    start_time: Optional[datetime] = None
    end_time: Optional[datetime] = None
    good_quantity: int = 0
    bad_quantity: int = 0
    unit_price: float = 0.0
    note: Optional[str] = None
    attachment_file: Optional[Union[List[Any], str]] = None  # 공정별 첨부사진

class WorkLogItemCreate(WorkLogItemBase):
    pass

class WorkLogItemPatch(BaseModel):
    """PATCH 전용: 모든 필드 선택적 (공정단가/양품수량 수정 시 사용)"""
    good_quantity: Optional[int] = None
    bad_quantity: Optional[int] = None
    unit_price: Optional[float] = None
    worker_id: Optional[int] = None
    start_time: Optional[datetime] = None
    end_time: Optional[datetime] = None
    note: Optional[str] = None

class WorkLogSimple(BaseModel):
    id: int
    work_date: date
    attachment_file: Optional[Union[List[Any], str]] = None
    model_config = ConfigDict(from_attributes=True)

class WorkLogItemSimple(WorkLogItemBase):
    id: int
    work_log_id: int
    work_log: Optional[WorkLogSimple] = None
    worker: Optional[StaffSimple] = None

    model_config = ConfigDict(from_attributes=True)

class WorkLogItem(WorkLogItemSimple):
    plan_item: Optional[ProductionPlanItemSimple] = None

class WorkLogBase(BaseModel):
    work_date: date
    worker_id: Optional[int] = None
    note: Optional[str] = None
    attachment_file: Optional[Union[List[Any], str]] = None

class WorkLogCreate(WorkLogBase):
    items: List[WorkLogItemCreate]
    mode: Optional[str] = "CREATE" # CREATE, MERGE, REPLACE

class WorkLogUpdate(WorkLogBase):
    items: Optional[List[WorkLogItemCreate]] = None
    work_date: Optional[date] = None

class WorkLog(WorkLogBase):
    id: int
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    worker: Optional[StaffSimple] = None
    items: List[WorkLogItem] = []
    item_count: Optional[int] = None

    model_config = ConfigDict(from_attributes=True)

# Rebuild models for forward references (Pydantic v2)
WorkLog.model_rebuild()
WorkLogItem.model_rebuild()
ProductionPlan.model_rebuild()
ProductionPlanItem.model_rebuild()
ProductionPlanSimple.model_rebuild()
