from typing import List, Optional, Any, Union
from pydantic import BaseModel
from datetime import date, datetime
from app.schemas.basics import PartnerResponse as Partner
from app.schemas.product import ProductResponse as Product, ProductSimple

# --- Estimate Schemas ---

class EstimateItemBase(BaseModel):
    product_id: Optional[int] = None
    product_name: Optional[str] = None
    unit_price: float
    quantity: float
    currency: str = 'KRW' # 통화 (KRW/USD)
    note: Optional[str] = None
    specification: Optional[str] = None

class EstimateItemCreate(EstimateItemBase):
    pass

class EstimateItem(EstimateItemBase):
    id: int
    estimate_id: int
    product: Optional[ProductSimple] = None

    class Config:
        from_attributes = True

class EstimateBase(BaseModel):
    partner_id: int
    estimate_date: Optional[date] = None
    valid_until: Optional[date] = None
    total_amount: float
    note: Optional[str] = None
    attachment_file: Optional[Union[List[Any], str]] = None # JSON list or stringified JSON
    sheet_metadata: Optional[dict] = None # 견적서 편집 상태 저장 (JSON)
    # 수출 견적 전용
    is_export: Optional[bool] = False
    offer_no: Optional[str] = None
    messrs: Optional[str] = None
    freight: Optional[float] = 0.0
    export_terms: Optional[dict] = None


class EstimateCreate(EstimateBase):
    items: List[EstimateItemCreate]

class EstimateUpdate(BaseModel):
    partner_id: Optional[int] = None
    estimate_date: Optional[date] = None
    valid_until: Optional[date] = None
    total_amount: Optional[float] = None
    note: Optional[str] = None
    attachment_file: Optional[Union[List[Any], str]] = None
    sheet_metadata: Optional[dict] = None
    items: Optional[List[EstimateItemCreate]] = None
    # 수출 견적 전용
    is_export: Optional[bool] = None
    offer_no: Optional[str] = None
    messrs: Optional[str] = None
    freight: Optional[float] = None
    export_terms: Optional[dict] = None

class Estimate(EstimateBase):
    id: int
    created_at: datetime
    partner: Optional[Partner] = None
    items: List[EstimateItem] = []

    class Config:
        from_attributes = True

# --- Sales Order Schemas ---

class SalesOrderItemBase(BaseModel):
    product_id: Optional[int] = None
    product_name: Optional[str] = None
    unit_price: float
    quantity: float
    currency: str = 'KRW' # 통화 (KRW/USD)
    delivered_quantity: float = 0
    note: Optional[str] = None
    specification: Optional[str] = None

class SalesOrderItemCreate(SalesOrderItemBase):
    pass

class SalesOrderItemUpdate(BaseModel):
    id: Optional[int] = None # existing item ID
    product_id: Optional[int] = None
    product_name: Optional[str] = None
    unit_price: Optional[float] = None
    quantity: Optional[float] = None
    currency: Optional[str] = None
    delivered_quantity: Optional[float] = 0
    note: Optional[str] = None

class SalesOrderItemSimple(SalesOrderItemBase):
    id: int
    order_id: int
    delivered_quantity: float = 0
    status: str
    product: Optional[ProductSimple] = None

    class Config:
        from_attributes = True

class SalesOrderItem(SalesOrderItemBase):
    id: int
    order_id: int
    delivered_quantity: float = 0
    status: str
    product: Optional[Product] = None
    production_progress: Optional[int] = None
    production_status: Optional[str] = None  # "DELIVERY_COMPLETED" | "PRODUCTION_COMPLETED" | "CANCELLED" | "IN_PROGRESS" | "NO_PLAN"
    total_processes: Optional[int] = None
    completed_processes: Optional[int] = None

    class Config:
        from_attributes = True

class SalesOrderBase(BaseModel):
    partner_id: int
    order_date: Optional[date] = None
    delivery_date: Optional[date] = None
    actual_delivery_date: Optional[date] = None
    delivery_method: Optional[str] = None
    transaction_date: Optional[date] = None
    total_amount: float
    note: Optional[str] = None
    status: Optional[str] = "PENDING"
    attachment_file: Optional[Union[List[Any], str]] = None # JSON list or stringified JSON

class SalesOrderCreate(SalesOrderBase):
    items: List[SalesOrderItemCreate]
    # Optional: create directly from estimate
    from_estimate_id: Optional[int] = None 

class SalesOrderUpdate(BaseModel):
    partner_id: Optional[int] = None
    order_date: Optional[date] = None
    delivery_date: Optional[date] = None
    actual_delivery_date: Optional[date] = None
    delivery_method: Optional[str] = None
    transaction_date: Optional[date] = None
    total_amount: Optional[float] = None
    note: Optional[str] = None
    status: Optional[str] = None
    attachment_file: Optional[Union[List[Any], str]] = None
    items: Optional[List[SalesOrderItemUpdate]] = None

from app.schemas.basics import PartnerResponse as Partner, PartnerSimple

class SalesOrderSimple(SalesOrderBase):
    id: int
    order_no: Optional[str] = None
    created_at: datetime
    partner: Optional[PartnerSimple] = None
    # items removed to prevent deep recursion in ProductionPlan

    class Config:
        from_attributes = True

class SalesOrder(SalesOrderBase):
    id: int
    order_no: Optional[str] = None
    created_at: datetime
    partner: Optional[Partner] = None
    items: List[SalesOrderItem] = []
    delivery_histories: List["DeliveryHistory"] = []
    production_progress: Optional[int] = None
    has_production_plan: Optional[bool] = None

    class Config:
        from_attributes = True


# --- Delivery History Schemas ---

class DeliveryHistoryItemBase(BaseModel):
    order_item_id: int
    quantity: int

class DeliveryHistoryItemCreate(DeliveryHistoryItemBase):
    pass

class DeliveryHistoryItem(DeliveryHistoryItemBase):
    id: int
    delivery_id: int
    order_item: Optional[SalesOrderItemSimple] = None
    delivery_amount: float = 0.0

    class Config:
        from_attributes = True

class DeliveryHistoryBase(BaseModel):
    order_id: int
    delivery_date: Optional[date] = None
    tax_invoice_date: Optional[date] = None
    delivery_no: Optional[str] = None
    note: Optional[str] = None
    attachment_files: Optional[List[Any]] = None
    statement_json: Optional[dict] = None
    supplier_info: Optional[dict] = None
    is_export: Optional[bool] = False
    invoice_no: Optional[str] = None
    override_partner_id: Optional[int] = None  # 납품처 오버라이드 (수주 거래처와 다를 때)

class DeliveryBomDeductionItem(BaseModel):
    child_product_id: int
    quantity: int
    parent_product_id: Optional[int] = None
    substitute_product_id: Optional[int] = None

class DeliveryBomPreviewRequest(BaseModel):
    items: List[DeliveryHistoryItemCreate]

class DeliveryBomComponentPreview(BaseModel):
    parent_product_id: int
    parent_product_name: str
    parent_specification: Optional[str] = None
    delivery_quantity: int
    plan_case: str  # "UNCOMPLETED_PLAN" | "NO_PLAN"
    child_product_id: int
    child_name: str
    child_spec: Optional[str] = None
    unit: str = "EA"
    unit_required_qty: float
    total_required_qty: int
    current_stock: int
    after_stock: int
    substitute_product_id: Optional[int] = None
    substitute_name: Optional[str] = None
    substitute_spec: Optional[str] = None
    substitute_stock: Optional[int] = None

class DeliveryBomPreviewResponse(BaseModel):
    order_id: int
    has_deductible_bom: bool
    plan_cases: List[str] = []
    already_deducted_products: List[str] = []
    components: List[DeliveryBomComponentPreview] = []

class DeliveryHistoryCreate(DeliveryHistoryBase):
    items: List[DeliveryHistoryItemCreate]
    # 생산계획 없는 수주 납품 시 재고 처리 방식 (하위 호환)
    no_plan_source: Optional[str] = None  # "STOCK" | "PRODUCE" | None
    # 납품 시 현재고 차감 여부 (True: 현재고에서 차감, False: 재고 미차감 - 재연마/UNSM/당회생산 직납 등)
    deduct_stock: Optional[bool] = True
    # 납품 시 BOM 하위 부품 재고 차감 여부 및 선택 목록
    deduct_bom: Optional[bool] = False
    bom_deductions: Optional[List[DeliveryBomDeductionItem]] = None


class DeliveryHistoryUpdate(BaseModel):
    delivery_date: Optional[date] = None
    tax_invoice_date: Optional[date] = None
    note: Optional[str] = None
    statement_json: Optional[dict] = None
    supplier_info: Optional[dict] = None
    invoice_no: Optional[str] = None
    override_partner_id: Optional[int] = None  # 납품처 오버라이드 수정 가능
    items: Optional[List[DeliveryHistoryItemCreate]] = None

class DeliveryHistory(DeliveryHistoryBase):
    id: int
    items: List[DeliveryHistoryItem] = []
    delivery_amount: float = 0.0
    override_partner_name: Optional[str] = None  # 모델 property에서 자동 읽힘

    class Config:
        from_attributes = True


# --- Delivery Status (lean list view) ---

class DeliveryHistoryForStatus(BaseModel):
    """납품 현황 목록 전용 슬림 스키마 - 깊은 중첩 없이 기본 필드만 포함"""
    id: int
    order_id: int
    delivery_date: Optional[date] = None
    tax_invoice_date: Optional[date] = None
    delivery_no: Optional[str] = None
    note: Optional[str] = None
    attachment_files: Optional[List[Any]] = None
    statement_json: Optional[dict] = None
    supplier_info: Optional[dict] = None
    is_export: Optional[bool] = False
    invoice_no: Optional[str] = None
    delivery_amount: float = 0.0
    override_partner_name: Optional[str] = None  # 모델 property에서 자동 읽힘
    items: List[DeliveryHistoryItem] = []

    class Config:
        from_attributes = True


class SalesOrderItemForStatus(BaseModel):
    """납품 현황 목록 전용 수주 항목 슬림 스키마"""
    id: int
    order_id: int
    product_id: Optional[int] = None
    product_name: Optional[str] = None
    unit_price: float
    currency: str = 'KRW'
    quantity: float
    delivered_quantity: float = 0
    status: str
    note: Optional[str] = None
    product: Optional[ProductSimple] = None
    specification: Optional[str] = None

    class Config:
        from_attributes = True


class DeliveryStatusResponse(BaseModel):
    """납품 현황 목록 전용 응답 스키마 - 직렬화 오류 방지를 위한 슬림 버전"""
    id: int
    order_no: Optional[str] = None
    partner_id: int
    order_date: Optional[date] = None
    delivery_date: Optional[date] = None
    actual_delivery_date: Optional[date] = None
    delivery_method: Optional[str] = None
    transaction_date: Optional[date] = None
    total_amount: float
    total_delivered_amount: float = 0.0
    note: Optional[str] = None
    attachment_file: Optional[Union[List[Any], str]] = None
    status: Optional[str] = None
    created_at: datetime
    partner: Optional[PartnerSimple] = None
    items: List[SalesOrderItemForStatus] = []
    delivery_histories: List[DeliveryHistoryForStatus] = []

    class Config:
        from_attributes = True
