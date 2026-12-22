# DESIGNMECHA MES (DM MES) 디자인 시스템 & 스타일 통일 가이드 (`design.md`)

> **문서 목적**: `https://dmmes.synology.me/` 운영 화면 점검(데스크탑 다크/라이트 17개 메뉴·모달 + 모바일 `390×844` 7개 뷰)과 프론트엔드 코드베이스(`frontend/src/*`) 정밀 분석 결과를 기반으로, **Apple 디자인 언어(절제된 무채색 캔버스 · 단일 Action Blue · 장식 배제)**의 색상과 분위기를 고밀도 제조 MES에 맞게 조율한 **단일 UI 표준 명세**입니다.
>
> **작성/조율일**: 2026-12-22 · **기준 스택**: React 19, Vite 7, Tailwind CSS v4, `@mui/material` v7, `react-select` v5, `recharts` v3, `lucide-react`

---

## 1. 개요 및 디자인 원칙

### 1.1 시각 방향: Quiet Chrome · Single Action Blue · Neutral Canvas
- **UI는 뒤로 물러나고 데이터만 선명하게**: 장식적 그라데이션·카드 그림자·원색 배너를 제거하고, 미세한 표면 명도 단계(라이트: `#f5f5f7` ↔ `#ffffff` / 다크: `#161618` ↔ `#252527` ↔ `#2a2a2c`)와 1px 헤어라인으로 구획을 나눕니다.
- **단일 인터랙티브 액센트**: 모든 "클릭 가능/활성" 신호는 **Action Blue (`#0066cc` 라이트 · `#0071e3` 포커스/다크 버튼 · `#2997ff` 다크 링크)** 하나로 통일합니다. (상태 구분용 시맨틱 색상은 뱃지·차트·경고에만 절제해 사용)
- **고밀도 MES 실용성 유지**: 폰트 크기(H1 `18px`, 본문·테이블 `13~14px`, 컨트롤 `38px`)와 정보 밀도, 사이드바/탭/테이블/모바일 구성은 기존 업무 동선을 그대로 유지합니다.

### 1.2 적용 범위
| 환경 | 기본 테마 | 대상 해상도 | 핵심 사용자 |
| --- | --- | --- | --- |
| **Desktop Web** | **Dark-first** (Light 모드 토글 지원) | `1280×720` ~ `1920×1080` (기준 `1440×900`) | 영업·생산·구매·품질·결산·관리자 |
| **Mobile Web** | **Light-first** (현장 야외/조명 시인성 우선) | `360px` ~ `430px` (안드로이드 10~20% 확대 대응) | 현장 작업자·관리자 |
| **Print / PDF (A4)** | **Pure White / Black 고정** (테마 무관) | `210mm × 297mm` (세로) / `297mm × 210mm` (가로) | 거래명세서·견적서·발주서·결재 문서 |

### 1.3 5대 핵심 디자인 원칙
1. **고밀도 업무 가독성**: 제조 ERP/MES 특성상 한 화면에 많은 정보를 다루므로, 장식보다 대비(WCAG AA ≥ 4.5:1), 정렬, 명확한 상태 신호를 우선한다.
2. **단일 시맨틱 토큰 & 무장식 표면**: Tailwind CSS v4, MUI(`ThemeProvider`), `react-select`가 **동일한 무채색·Action Blue CSS 변수**를 참조하고, 장식 그라데이션과 카드 그림자 없이 표면 명도 차이와 헤어라인으로 위계를 표현한다.
3. **단일 액센트 · 패턴 수렴**: 인터랙티브 강조는 Action Blue 1종으로 고정하고, 중복 UI 패턴(탭 5종, 셀렉트 4종, 아이콘 4종, 모달 3종)을 최소 표준으로 통합한다.
4. **수치·식별자 정렬 무결성**: 날짜, 수주/발주번호, 수량, 금액, 뱃지는 `white-space: nowrap`과 `tabular-nums`를 기본 적용해 중간 줄바꿈을 금지한다.
5. **인쇄 양식 완전 격리**: `.a4-wrapper`, `.a4-paper-root`, `.tsm-form-paper`, `.is-capturing` 영역은 다크/라이트 오버라이드·행 포커스·리사이저에서 완전히 분리한다.

---

## 2. 현황 진단 및 스타일 불일치 목록

운영 화면 검토 및 코드베이스 스캔으로 확인된 핵심 불일치 사항과 근본 원인입니다.

| 영역 | 현재 문제점 | 확인된 원인 / 관련 파일 | 우선순위 |
| --- | --- | --- | --- |
| **UI 라이브러리 혼재** | 순수 Tailwind 페이지, MUI 과다 페이지(`WorkLogPage`·`PurchasePage`·`OutsourcingPage`), shadcn 스타일 혼용 페이지(`InventoryPage`) 공존 | `@mui/material` **33개 파일** import / `components/ui/*` **5개 페이지**만 사용 / `components/Card.jsx`와 `components/ui/card.jsx` 중복 | P1 |
| **MUI 테마 미연동** | 데스크탑 다크모드에서도 `생산 계획 수립` 다이얼로그 등이 **완전 백색(`#ffffff`)** 라이트 모드로 열림 | `frontend/src/main.jsx`, `ThemeContext.jsx`에 MUI `ThemeProvider` 브리지 미연결 (`ProductionPlanModal.jsx` 등) | **P0** |
| **`react-select` 라이트모드 깨짐** | 라이트모드 전환 시 `/sales`, `/production` 등 드롭다운이 어두운 배경(`#1f2937`)·흰 글씨로 남아 대비 파괴. 2줄 placeholder로 높이 불일치 | 11개 파일이 `react-select`를 사용하나 `classNamePrefix="mes-select"`가 `PurchasePage.jsx` **단 1개 파일**에만 적용 | **P0** |
| **라이트모드 배너·뱃지 대비 저하** | 상단 일정 배너(`일정 알림:`), `D-7` 뱃지, 우상단 `알림 설정` 버튼, 대시보드 `1 USD = ...` 뱃지가 라이트모드에서 탁한 암갈/청회색으로 보임 | `CalendarAlertBanner.jsx`(`bg-blue-950/35`), `TodayDutyBanner.jsx`(`bg-amber-950/40`), `Layout.jsx`(`bg-amber-950/50`) 등에 라이트모드 오버라이드 누락 | **P0** |
| **장식 그라데이션·원색 과다** | `/login`의 블러 원형 오브, `/` 대시보드 KPI 반투명 그라데이션 카드, `/attendance`의 원색 그라데이션 연차 카드가 차분한 무채색 분위기와 충돌 | `LoginPage.jsx`, `Dashboard.jsx`, `AttendancePage.jsx` 등 개별 하드코딩 스타일 | P1 |
| **테마 토글 라벨 모호성** | 라이트모드일 때 `다크 모드`, 다크모드일 때 `라이트 모드`로 표기되어 현재 활성 상태가 혼동됨 | `Layout.jsx` 240~241행 | P1 |
| **아이콘 4종 혼재** | `lucide-react`, `@mui/icons-material`, `@heroicons/react`, 이모지/유니코드(`🔄`, `↔`, `↻`, `‹`, `›`) 혼용 | `@heroicons/react`가 `AttendancePage.jsx`, `MobileAttendancePage.jsx`에 잔존; `ResizableTable.jsx`의 `↔` 버튼 | P1 |
| **탭 패턴 5종 난립** | ① 언더라인(`/products`), ② 아이콘 혼용 언더라인(`/sales`·`/production`·`/purchasing/*`·`/work-logs`), ③ 레드 활성 언더라인(`/quality`), ④ 세그먼트 필(`/basics`·`/approval`·`/complaints`·`/attendance`), ⑤ 대형 카드 탭(`/db-management`). `/settlement` 10개 탭 2줄(6+4) 줄바꿈 | 공통 `Tabs` 컴포넌트 부재 | P1 |
| **페이지 헤더·CTA 배치 불일치** | 우측 인라인 CTA(`/products`·`/sales`), 상단 설명+4버튼(`/inventory`), 빈 상단 행 우측 버튼(`/complaints`), 2줄 래핑 제어카드(`/calendar`) | 페이지별 개별 레이아웃 작성 | P1 |
| **테이블 압축·중간 줄바꿈** | `견적...`, `공...`, `규...` 등 과도한 헤더 말줄임과 `₩\n20,800,00\n0`, `2026-\n12-08`, `SO-\n202604\n22-003` 줄바꿈. 헤더 배경(`bg-gray-800/80` vs `bg-gray-900/50` vs `bg-gray-800`) 및 패딩(`py-2`~`py-4`) 불일치 | `index.css`의 `overflow-wrap: anywhere` 전역 규칙 + 과소한 `minWidth` | P1 |
| **모바일 라이트 셸 내부 다크 UI 혼재** | 흰색 `MobileLayout` 안에 `MobileInventoryPage`는 다크 카드·다크 `EditDrawer`(`#1e293b`), `MobileTeamCalendar`는 다크 툴바+흰 달력, `MobileWorkLogPage` 내 실적 탭은 다크 네이비 카드 노출 | 모바일 페이지별 하드코딩 컬러 (`#1e293b`, `#0f172a`) | **P0** |
| **모바일 클리핑 & FAB 겹침** | `/mobile/work-logs?tab=3`의 `나의결재대기` 필터 칩 우측 잘림. `ChatbotWidget` 플로팅 버튼이 모바일 우하단 카드와 데스크탑 우하단 테이블 액션 가림 | 필터 칩 `overflow-x-auto` 미흡, 하단/우하단 안전 여백 부족 | P2 |
| **모바일 과도한 MUI DOM** | `/mobile/work-logs?tab=2` 초기 마운트 시 MUI 노드 2,418개, `/mobile/inventory` 570개 생성으로 체감 반응성 저하 | MUI 컴포넌트 중첩 + 페이지네이션/가상화 미적용 구간 | P2 |

---

## 3. 디자인 토큰 (Design Tokens)

푸른 기운의 기존 Tailwind Slate(`#0f172a`/`#1e293b`) 대신 Apple `design.md`의 **뉴트럴 그라파이트(Dark) · 파치먼트/화이트(Light) · 단일 Action Blue** 체계를 적용합니다. 모든 컴포넌트는 아래 **시맨틱 CSS 변수**만 참조합니다.

### 3.1 시맨틱 컬러 토큰 (`frontend/src/index.css`)

```css
/* 기본: Dark Mode (Apple Neutral Graphite + Action Blue) */
:root,
html.dark {
  /* Surfaces — 남색 기운 제거, 미세 명도 차로 구획 분리 */
  --bg-sidebar:   #000000; /* Apple surface-black / 좌측 내비 앵커 */
  --bg-canvas:    #161618; /* 깊은 뉴트럴 차콜 / 메인 작업 배경 */
  --bg-surface:   #252527; /* Apple surface-tile-3 / 카드·테이블·패널 */
  --bg-elevated:  #2a2a2c; /* Apple surface-tile-2 / 모달·드롭다운·팝오버 */
  --bg-subtle:    #1d1d1f; /* Apple ink / 테이블 헤더·필터 인셋 영역 */
  --bg-hover:     rgba(41, 151, 255, 0.12);
  --bg-selected:  rgba(41, 151, 255, 0.22);

  /* Frosted Chrome */
  --bg-chrome:    rgba(22, 22, 24, 0.78);

  /* Borders — Hairline */
  --border-subtle:  rgba(255, 255, 255, 0.08); /* ≈ #2f2f32 */
  --border-default: rgba(255, 255, 255, 0.14); /* ≈ #3a3a3d */
  --border-strong:  rgba(255, 255, 255, 0.22); /* ≈ #4d4d52 */
  --border-focus:   #0071e3;                   /* Apple primary-focus */

  /* Text */
  --text-primary:   #ffffff; /* Apple body-on-dark */
  --text-secondary: #cccccc; /* Apple body-muted */
  --text-muted:     #8e8e93; /* Apple HIG secondary label dark */
  --text-disabled:  #636366;
  --text-inverse:   #1d1d1f;

  /* Single Interactive Brand Accent (Action Blue) */
  --color-primary:        #0071e3;
  --color-primary-hover:  #0077ed;
  --color-primary-focus:  #0071e3;
  --color-primary-soft:   rgba(41, 151, 255, 0.15);
  --color-primary-border: rgba(41, 151, 255, 0.38);
  --color-primary-text:   #2997ff; /* Apple primary-on-dark (Sky Link Blue) */

  /* Semantic Status (Apple HIG Dark — 뱃지·경고·차트 전용) */
  --color-success:        #30d158;
  --color-success-soft:   rgba(48, 209, 88, 0.14);
  --color-success-border: rgba(48, 209, 88, 0.36);
  --color-success-text:   #30d158;

  --color-warning:        #ff9f0a;
  --color-warning-soft:   rgba(255, 159, 10, 0.14);
  --color-warning-border: rgba(255, 159, 10, 0.36);
  --color-warning-text:   #ffd60a;

  --color-danger:         #ff453a;
  --color-danger-soft:    rgba(255, 69, 58, 0.14);
  --color-danger-border:  rgba(255, 69, 58, 0.36);
  --color-danger-text:    #ff6961;

  --color-info:           #64d2ff;
  --color-info-soft:      rgba(100, 210, 255, 0.14);
  --color-info-border:    rgba(100, 210, 255, 0.36);
  --color-info-text:      #64d2ff;

  --color-accent:         #bf5af2; /* 태그·구분 전용 (보조 CTA로 사용 금지) */
  --color-accent-soft:    rgba(191, 90, 242, 0.14);
  --color-accent-border:  rgba(191, 90, 242, 0.36);
  --color-accent-text:    #da8fff;
}

/* Light Mode (데스크탑 라이트 토글 + 모바일 기본: Apple Parchment & White) */
html.light-mode,
.mes-mobile-shell {
  /* Surfaces */
  --bg-canvas:    #f5f5f7; /* Apple canvas-parchment / 갤러리풍 오프화이트 */
  --bg-sidebar:   #fafafc; /* Apple surface-pearl */
  --bg-surface:   #ffffff; /* Apple canvas / 순백 카드·테이블이 캔버스에서 분리됨 */
  --bg-elevated:  #ffffff;
  --bg-subtle:    #f0f0f0; /* Apple divider-soft / 테이블 헤더·세그먼트 트랙 */
  --bg-hover:     rgba(0, 102, 204, 0.06);
  --bg-selected:  rgba(0, 102, 204, 0.12);

  /* Frosted Chrome */
  --bg-chrome:    rgba(245, 245, 247, 0.82);

  /* Borders — Hairline */
  --border-subtle:  #f0f0f0; /* Apple divider-soft */
  --border-default: #e0e0e0; /* Apple hairline */
  --border-strong:  #d2d2d7; /* Apple surface-chip-translucent */
  --border-focus:   #0071e3; /* Apple primary-focus */

  /* Text */
  --text-primary:   #1d1d1f; /* Apple ink */
  --text-secondary: #333333; /* Apple ink-muted-80 */
  --text-muted:     #7a7a7a; /* Apple ink-muted-48 */
  --text-disabled:  #aeaeb2;
  --text-inverse:   #ffffff;

  /* Single Interactive Brand Accent (Action Blue) */
  --color-primary:        #0066cc; /* Apple primary */
  --color-primary-hover:  #0071e3;
  --color-primary-focus:  #0071e3;
  --color-primary-soft:   rgba(0, 102, 204, 0.08);
  --color-primary-border: rgba(0, 102, 204, 0.28);
  --color-primary-text:   #0066cc;

  /* Semantic Status (Apple HIG Light — WCAG AA 대비 확보) */
  --color-success:        #1d8a3c;
  --color-success-soft:   #edf9f0;
  --color-success-border: #b6e3c2;
  --color-success-text:   #1d8a3c;

  --color-warning:        #b25000;
  --color-warning-soft:   #fff7e6;
  --color-warning-border: #f5d093;
  --color-warning-text:   #b25000;

  --color-danger:         #d70015;
  --color-danger-soft:    #fff0f0;
  --color-danger-border:  #f5b5b9;
  --color-danger-text:    #d70015;

  --color-info:           #0066cc;
  --color-info-soft:      #eef6ff;
  --color-info-border:    #b3d4fc;
  --color-info-text:      #0066cc;

  --color-accent:         #8944ab; /* 태그·구분 전용 (보조 CTA로 사용 금지) */
  --color-accent-soft:    #f7efff;
  --color-accent-border:  #dec2f0;
  --color-accent-text:    #8944ab;
}
```

> **주의**: 기존 `html.light-mode .text-white { color: #0f172a !important; }` 같은 광역 `!important` 오버라이드는 solid 버튼·배너·챗봇의 텍스트까지 훼손합니다. 단계적으로 위 시맨틱 변수(`bg-[var(--bg-surface)]`, `text-[var(--text-primary)]` 등)로 치환하고, `!important` 오버라이드는 최소화합니다.
>
> **다크/라이트 블루 구분**: `#2997ff` (Sky Link Blue)는 **다크 표면 전용** 텍스트·링크 컬러이며, 라이트 표면에서는 반드시 `#0066cc` (Action Blue)를 사용합니다.

### 3.2 차트(Recharts) 표준 팔레트
| 시리즈 순서 | 용도 | Dark / Light Hex |
| --- | --- | --- |
| 1 | 당해연도 / 주요 실적 (Primary) | `#2997ff` (Dark) / `#0071e3` (Light) |
| 2 | 전년 실적 / 비교군 (Green) | `#30d158` (Dark) / `#248a3d` (Light) |
| 3 | 2년 전 / 보조 계열 (Orange) | `#ff9f0a` |
| 4 | 3년 전 / 추가 계열 (Purple) | `#af52de` |
| 5 | 수출 / 특수 구분 (Teal) | `#32ade6` |
| 6 | 불량 / 매입 / 경고 (Red) | `#ff453a` |

- 축 라벨(`tick`): Dark `#8e8e93` / Light `#7a7a7a`, `fontSize: 12`
- 그리드(`CartesianGrid`): Dark `rgba(255, 255, 255, 0.08)` / Light `#e0e0e0` (`strokeDasharray="3 3"`)
- 툴팁(`Tooltip`): `background: var(--bg-elevated)`, `border: 1px solid var(--border-default)`, `color: var(--text-primary)`, `borderRadius: 11px`, `boxShadow: 0 12px 32px rgba(0, 0, 0, 0.22)`

### 3.3 타이포그래피 (Typography)
```css
--font-sans: 'SF Pro Display', 'SF Pro Text', -apple-system, BlinkMacSystemFont,
             'Pretendard Variable', 'Pretendard', 'Noto Sans KR', 'Malgun Gothic',
             system-ui, sans-serif;
--font-mono: ui-monospace, 'SFMono-Regular', 'JetBrains Mono', Menlo, monospace;
```

- **Apple 웨이트/트래킹 리듬 적용 (MES 밀도 유지)**:
  - **제목·강조는 `600` (Semibold), 본문은 `400` (Regular)**을 기본으로 하며, `500`은 지양하고 `800/900`은 로그인·KPI 숫자에만 제한적으로 허용합니다.
  - **`14px` 이상 제목·KPI**에는 미세한 음수 자간(`-0.22px` ~ `-0.32px`)을 주어 단단한 인상을 유지하되, **`12px` 이하** 라벨/뱃지에는 음수 자간을 주지 않습니다.

| 역할 | 크기 / 행간 | 굵기 | 자간 / 추가 규칙 |
| --- | --- | --- | --- |
| Login 타이틀 | `24px / 30px` | `600` | `-0.32px` |
| Page H1 (상단 헤더 전용) | `18px / 24px` | `600` | `-0.28px` · **페이지 내부 중복 H1 금지** |
| Modal / Section H2 | `16px / 22px` | `600` | `-0.24px` · 모달 헤더 및 주요 섹션 제목 |
| Card Title H3 | `14px / 20px` | `600` | `-0.22px` · KPI 라벨·카드 헤더 |
| Body / Table Cell | `13px~14px / 20px` | `400` (`600` 강조) | 수치/날짜/코드는 `tabular-nums` |
| Form Control / Button | `13px~14px / 20px` | `400~600` | 데스크탑 `h-[38px]`, 모바일 `h-[44px]` |
| Table Head / Badge | `12px / 16px` | `600` | `0px` · `whitespace-nowrap` |
| Micro (모바일 하단 네비·메타) | `10px~11px / 14px` | `400~600` | **10px 미만 금지** (`clamp(10px, 2.7vw, 11px)`) |

### 3.4 간격 · 라운드 · 엘리베이션 · Z-Index
- **Spacing** (8px 기본 리듬, MES 고밀도 유지):
  - 데스크탑 메인 패딩: `p-6` (`24px`), 섹션 수직 간격: `space-y-5` (`20px`)
  - 카드 내부 패딩: 일반 `p-4` (`16px`) / KPI·대시보드 `p-5` (`20px`) / 모달 바디 `p-5`~`p-6` (`20~24px`)
  - 필터 바 요소 간격: `gap-2.5` (`10px`) ~ `gap-3` (`12px`)
  - 모바일 콘텐츠 패딩: `px-3.5 py-3`, 하단 안전 여백: **`pb-24` (`96px`)** (BottomNav `62px` + FAB 여유)
- **Border Radius (Apple 스케일 정합 5단계)**:
  - `xs` (`5px`): 인라인 코드·소형 메타 태그 (`D-7`, 환율, 출처)
  - `sm` (`8px`): 고밀도 유틸리티 버튼, 인풋, 셀렉트, 드롭다운 메뉴
  - `md` (`11px~12px`, `rounded-xl`): 일반 카드, 필터 패널, 테이블 래퍼, 알림 배너, Pearl 보조 버튼
  - `lg` (`18px`, `rounded-[18px]`): 로그인 카드, 데스크탑 모달, KPI 강조 카드, 모바일 바텀시트 상단
  - `pill / full` (`9999px`): 상태/구분 뱃지, 단독 주요 CTA(선택), 토글, 아바타, 카운트 배지
- **Elevation & Frosted Glass 정책 (장식 그림자 금지)**:
  | 레벨 | 처리 방식 | 적용 대상 |
  | --- | --- | --- |
  | **Flat** | 그림자 없음 (`box-shadow: none`) | 배경 캔버스, 사이드바, 일반 본문 |
  | **Hairline** | `1px solid var(--border-default)` (그림자 없음) | 카드, 테이블 래퍼, 필터 패널, 모달 내부 구획 |
  | **Frosted Glass** | `var(--bg-chrome)` + `backdrop-filter: saturate(180%) blur(20px)` | 데스크탑 Sticky Top Header, 모바일 AppBar / BottomNav |
  | **Ambient Shadow** | `0 12px 32px rgba(0, 0, 0, 0.22)` (**단일 그림자**) | 모달, 드롭다운 메뉴, 팝오버, `ChatbotWidget` FAB 전용 |
- **Z-Index 표준 계층**:
  | 레이어 | Z-Index | 대상 |
  | --- | --- | --- |
  | 본문 스티키 셀 | `5` | `mes-sticky-actions` 좌우 고정 `td` |
  | 테이블 헤더 / 리사이저 | `10` ~ `15` | `thead`, `mes-sticky-action-col`, `mes-autofit-btn` |
  | 고정 상단/하단 바 | `20` | Desktop `<header>`, Mobile `AppBar` / `BottomNavigation` |
  | 플로팅 유틸리티 | `30` | `ChatbotWidget` FAB, 모바일 `상단 이동` 버튼 |
  | 팝오버 / 드롭다운 메뉴 | `40` | `react-select` 메뉴(`menuPortalTarget`), 알림 메뉴 |
  | 모달 / 드로어 | `50` | 모든 Dialog, Modal, Mobile Drawer |
  | 토스트 / 스낵바 | `60` | 완료/오류/뒤로가기 종료 토스트 |

---

## 4. 레이아웃 및 네비게이션 규격

### 4.1 Desktop Shell (`Layout.jsx`)
- **사이드바**: 너비 `256px` (`w-64`), `bg-[var(--bg-sidebar)]` (Dark: 순흑 `#000000` / Light: Pearl `#fafafc`), 우측 `1px solid var(--border-subtle)`.
  - 활성 메뉴는 `bg-[var(--color-primary)] text-white` (단일 Action Blue), 비활성은 `text-[var(--text-muted)] hover:text-[var(--text-primary)]`.
  - 메뉴 17개 스크롤 영역 + 하단 고정 유틸리티(`테마 토글`, `중량 계산기`, `NC Generator`, `CRB Designer`, `로그아웃`).
  - **테마 토글 라벨 규칙**: 전환 대상이 아닌 **현재 모드 + 스위치 상태**로 명확히 표기합니다(예: `다크 모드 ON` / `라이트 모드 ON`, 또는 좌측 `라이트`–우측 `다크` 라벨 배치).
- **Top Header**: 높이 `64px` (`h-16`), `sticky top-0`, **Frosted Glass (`bg-[var(--bg-chrome)] backdrop-blur-[20px] backdrop-saturate-[180%]`)** + 하단 `1px solid var(--border-subtle)`.
  - 좌측: **현재 메뉴 단일 `<h1>` (`18px font-semibold -tracking-[0.28px]`)**. 페이지 컴포넌트 내부에 동일 제목을 중복 렌더링하지 않는다.
  - 우측: `알림 ON` / `알림 설정` 버튼 — 반드시 시맨틱 변수(`--color-success-soft`/`--color-warning-soft`)를 사용해 라이트모드 가독성 확보.
- **표준 페이지 수직 구조**:
  1. 전역 알림 배너 (`TodayDutyBanner`, `CalendarAlertBanner`) — 무장식 시맨틱 soft 표면 + 헤어라인 보더
  2. **탭 바 + 우측 주요 액션(CTA)** — 한 줄 배치 (예외적으로 보조 설명이 꼭 필요한 `/inventory`만 상단에 압축 1줄)
  3. **필터/검색 카드** (`bg-[var(--bg-surface)] border border-[var(--border-default)] rounded-xl p-3.5`, 그림자 없음)
  4. **콘텐츠(테이블 / 캘린더 / 차트 / 카드 그리드)**
  5. **`LoadMoreFooter`** (누적 리스트 표준)

### 4.2 Mobile Shell (`MobileLayout.jsx`)
- **단일 라이트 표면 원칙 (P0)**: 모바일 셸은 현장 작업자의 밝은 조도·반사광 환경과 일관성을 위해 **모든 탭·카드·드로어·툴바를 Light Mode(`--bg-canvas: #f5f5f7`, `--bg-surface: #ffffff`, `--text-primary: #1d1d1f`, 활성 `#0066cc`)로 통일**합니다.
  - 정비 대상: `MobileInventoryPage.jsx`(다크 카드·다크 `EditDrawer` `#1e293b`), `MobileTeamCalendar.jsx`(다크 상단 툴바), `MobileWorkLogPage.jsx` 내 실적 탭(다크 네이비 카드).
- **상단 AppBar**: `48px` (`variant="dense"`), Frosted Parchment(`rgba(245,245,247,0.85)` + blur), 하단 `1px solid #e0e0e0`, 우측 아이콘(`팀 일정`, `푸시 알림`, `아바타`). 아바타는 한글 1글자(`관`)보다 **이름 뒤 2글자 또는 전체 성+아이콘**(예: `관리자`는 `Admin` 또는 User 아이콘)으로 표시한다.
- **하단 BottomNavigation**: `62px`, Frosted Parchment, 상단 `1px solid #e0e0e0`, 6개 탭, 활성 `#0066cc`, `clamp(9.5px, 2.7vw, 10.5px)`, `minWidth: 0`.
- **Android 10~20% 화면 확대 대응 규칙 (유지 필수)**:
  - 모든 7열 달력 및 다열 그리드는 `grid-template-columns: repeat(N, minmax(0, 1fr))` 사용.
  - 셀/카드/플렉스 자식은 반드시 `min-width: 0` 적용.
  - 상단 가로 필터 칩 행(`/mobile/work-logs?tab=3` 등)은 `display: flex; overflow-x: auto; flex-wrap: nowrap; scrollbar-width: none; padding: 0 12px;`로 구성해 `나의결재대기` 같은 끝 칩이 잘리지 않도록 한다.
- **플로팅 버튼(FAB) 안전 영역**:
  - `ChatbotWidget` FAB는 모바일에서 BottomNavigation 위(`bottom: 76px; right: 16px;`)에 배치하되, 크기 `44px`로 축소하고 모든 모바일 목록 컨테이너에 `pb-24`를 부여해 카드 액션을 가리지 않는다.
  - 데스크탑에서는 `bottom: 20px; right: 20px;`에 배치하고, 테이블 하단 및 사이드바/콘텐츠에 충분한 여백(`pb-20`)을 둔다.

---

## 5. 컴포넌트 표준 규격

### 5.1 Buttons (`components/ui/button.jsx` 단일화)
Apple의 두 가지 버튼 문법(**단독 주요 CTA는 Pill / 툴바·테이블 유틸리티는 `rounded-lg`**)과 전역 클릭 피드백(`active:scale-[0.97]`)을 적용합니다.

| Variant | 용도 | 스타일 기준 |
| --- | --- | --- |
| `primary` | 등록, 저장, 확인, `+ 신규` | `bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-white` (그림자 없음, 단독 CTA는 `rounded-full` 가능) |
| `secondary` (Pearl) | 취소, 닫기, 초기화, 보조 액션 | Light: `bg-[#fafafc] border border-[#e0e0e0] text-[#333333] hover:bg-[#f0f0f0]` / Dark: `bg-[var(--bg-elevated)] border border-[var(--border-default)] text-[var(--text-primary)]` |
| `success` | 엑셀 다운로드, 완료 처리 | `bg-[var(--color-success-soft)] border border-[var(--color-success-border)] text-[var(--color-success-text)]` (액션 강조가 꼭 필요할 때만 solid) |
| `danger` | 삭제, 반려, 중지 | `bg-[var(--color-danger)] text-white` (인라인 테이블은 ghost red) |
| `ghost` | 테이블 행 수정/첨부/도면 아이콘 | `bg-transparent hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)]` |

- **공통 인터랙션**: `focus-visible:outline-2 focus-visible:outline-[#0071e3] focus-visible:outline-offset-2 active:scale-[0.97] transition-transform`
- **크기 규격**: `sm`: `h-8 px-2.5 text-xs` / `md`(기본): `h-[38px] px-3.5 text-sm` / `lg`: `h-[42px] px-5 text-sm` / `icon`: `h-8 w-8` (모바일 터치 타깃 최소 `44×44px`).
- **아이콘 규칙**: 버튼 내 아이콘 `w-4 h-4 shrink-0`, 텍스트 간격 `gap-1.5`. **이모지(`🔄`, `➕`) 금지**.

### 5.2 Tabs (기존 5종 → **2종으로 통합**)
1. **Page Underline Tabs** (페이지 최상위 메뉴 전환 — `/products`, `/sales`, `/production`, `/purchasing/*`, `/outsourcing`, `/work-logs`, `/quality`, `/settlement`):
   - 컨테이너: `flex items-center gap-1 border-b border-[var(--border-default)] overflow-x-auto no-scrollbar`
   - 활성 탭: `border-b-2 border-[var(--color-primary-text)] text-[var(--color-primary-text)] font-semibold` (단, `/quality` 포함 **모든 메뉴에서 Action Blue 통일**; 경고 건수 배지로만 danger 사용)
   - 비활성 탭: `text-[var(--text-muted)] hover:text-[var(--text-primary)] border-b-2 border-transparent`
   - 아이콘 규칙: 같은 탭 바 안에서 **텍스트 전용과 아이콘+텍스트 혼합 금지**.
   - 다수 탭 대응(`/settlement` 10개 탭): 2줄 줄바꿈 대신 `overflow-x-auto whitespace-nowrap` 단일 행 스크롤 또는 2개 그룹으로 분리.
2. **In-Card Segmented Control** (하위 보기 전환 — `/basics` 서브탭, `/approval` 필터, `/complaints` 상태, `/attendance` 달력/리스트):
   - 외곽 트랙: `inline-flex p-1 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)]`
   - 활성 항목: Light `bg-white text-[#1d1d1f] border border-[#e0e0e0]` / Dark `bg-[var(--bg-elevated)] text-white border border-[var(--border-strong)]` (`rounded-md text-xs font-semibold px-3 py-1.5`, 또는 강조형은 `bg-[var(--color-primary)] text-white`)
   - 비활성 항목: `text-[var(--text-muted)] hover:text-[var(--text-primary)] text-xs font-normal px-3 py-1.5`

### 5.3 Form Controls & Filter Bars
- **단일 높이**: 데스크탑 **`h-[38px]`**, 모바일 **`h-[44px]`** (input, native select, date input, `react-select`, 검색 버튼 모두 동일).
- **공통 스타일**: `rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] text-sm focus:border-[#0071e3] focus:outline-none`.
- **`react-select` 단일 줄 규칙**: placeholder는 `white-space: nowrap; overflow: hidden; text-overflow: ellipsis;` 처리해 2줄 래핑으로 높이가 튀지 않도록 한다.
- **권장 Placeholder 길이**: 14자 이내 간결한 문구(예: `거래처 검색...` — `거래처 선택 또는 타이핑 검색...` 지양).

### 5.4 Data Tables (`ResizableTable.jsx`)
- **테이블 래퍼**: `rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] overflow-x-auto` (그림자 없음)
- **헤더(`thead`)**: `bg-[var(--bg-subtle)] text-[var(--text-muted)] text-xs font-semibold border-b border-[var(--border-default)]` (패딩 `px-3.5 py-2.5`).
- **본문 셀(`td`)**: `px-3.5 py-2.5 text-[13px] border-b border-[var(--border-subtle)]`.
- **행 호버 / 선택**: `hover:bg-[var(--bg-hover)]`, 선택 행 `bg-[var(--bg-selected)]` + 좌측 3px `var(--color-primary)` 인셋 바.
- **정렬 규칙**:
  - 좌측 정렬: 텍스트(품명, 거래처명, 제목, 비고)
  - 중앙 정렬: 구분/상태 뱃지, 날짜, 번호, 관리 액션
  - 우측 정렬: 수량, 단가, 공급가액, 합계 (`tabular-nums whitespace-nowrap`)
- **중간 줄바꿈 금지 클래스**: 날짜·수주번호·금액·수량·단가 셀에 반드시 `whitespace-nowrap tabular-nums` 부여.
  - 기존 `index.css`의 `.overflow-x-auto table td { overflow-wrap: anywhere; }`는 **긴 텍스트 설명 셀에만 한정**하고, 데이터 식별자/숫자 셀이 깨지지 않도록 `minWidth` 예산을 확보한다.
- **컬럼 최소 너비 예산 (예시)**:
  | 컬럼 유형 | 최소 `minWidth` | 예시 |
  | --- | --- | --- |
  | 체크박스 / 순번 | `48px` | `12` |
  | 날짜 (`YYYY-MM-DD`) | `102px` | `2026-12-22` |
  | 수주/발주번호 | `135px` | `SO-20260422-003` |
  | 상태/구분 뱃지 | `80px` | `진행중`, `입고완료` |
  | 수량 | `72px` | `1,250` |
  | 금액/단가 | `110px` | `₩20,800,000` |
  | 관리(스티키 액션) | `96px` ~ `120px` | 아이콘 2~4개 |
- **우측 관리 컬럼 표준**: 텍스트 링크(`수정`/`삭제`)와 MUI 버튼 혼용을 중단하고, **`lucide-react` 아이콘 버튼(`w-7 h-7 rounded-md`) + `title` 툴팁**으로 통일한다(예: `Pencil` 수정, `Paperclip` 첨부, `FileImage` 도면, `Trash2` 삭제).
- **자동맞춤 버튼(`mes-autofit-btn`)**: 유니코드 `↔` 대신 `lucide-react`의 `ArrowLeftRight` (`w-3 h-3`) 사용.
- **빈 상태 / 로딩 / 추가 로드**:
  - 빈 상태: 중앙 정렬 아이콘 + 1줄 안내(`등록된 내역이 없습니다.`) + 필터 해제 또는 등록 버튼.
  - 누적 리스트 하단: `LoadMoreFooter.jsx` 공통 사용.

### 5.5 Badges & Status Semantics
- **형태 구분**:
  - **`rounded-full` (Pill)**: 상태(대기/진행/완료/지연/반려), 업무 구분(수주/재고/제품/부품/소모품)
  - **`rounded-[5px]` (`xs` Tag)**: 메타 정보(`D-7`, `오늘`, `1 USD = 1,333원`, `회계`/`시스템`)
- **MES 전 도메인 상태 색상 매핑** (절제된 soft 배경 + hairline 보더 + 고대비 텍스트):
  | 상태 그룹 | 예시 값 | 시맨틱 토큰 |
  | --- | --- | --- |
  | 대기 / 임시 | 대기, 임시저장, 미입고, 접수 | `neutral` (`--bg-subtle` / `--text-secondary`) |
  | 진행 / 예정 | 진행중, 제작중, 결재대기, 계획, 납품예정 | `primary` (`--color-primary-*`) |
  | 완료 / 승인 | 완료, 입고완료, 납품완료, 승인, 정상 | `success` (`--color-success-*`) |
  | 주의 / 일부 | 부분납품, 부분입고, 보류, 수정요청, 당번 | `warning` (`--color-warning-*`) |
  | 지연 / 긴급 / 오류 | 지연, 긴급, 불량, 반려, 취소, 클레임 | `danger` (`--color-danger-*`) |
  | 특수 / 연동 | 외주, 수출, 회계확정, 재고생산 | `accent` (`--color-accent-*`) / `info` (`--color-info-*`) |

### 5.6 Cards & KPI Widgets
- `frontend/src/components/Card.jsx`는 `frontend/src/components/ui/card.jsx`로 **통합 후 폐기**합니다.
- **장식 그라데이션 & 그림자 금지**: `/` 대시보드 KPI 그라데이션, `/attendance` 원색 그라데이션 카드, `/login` 블러 오브를 제거하고 순수 표면 대비로 교체합니다.
- **일반 카드**: `rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]` (그림자 없음)
- **KPI 카드** (대시보드·결산·근태): `rounded-[18px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-5` — **단색 표면 + 상단/좌측 미세 시맨틱 인디케이터 또는 작은 아이콘 칩**만 사용.
  - 수치: `text-2xl font-semibold tabular-nums tracking-[-0.32px] text-[var(--text-primary)]`
  - 증감률: `+20%` (`--color-success-text`) / `-12%` (`--color-danger-text`)

### 5.7 Modals & Drawers
- **데스크탑 모달 4단계 너비**:
  - `sm` (`max-w-md` 448px): 단순 확인·단건 입력
  - `md` (`max-w-2xl` 672px): 일정·거래처·단순 등록
  - `lg` (`max-w-4xl` 896px): 견적·수주·발주 등록
  - `xl` (`max-w-6xl` 1152px): 생산계획 수립·상세 편집
- **표준 구조**: `rounded-[18px] border border-[var(--border-default)] bg-[var(--bg-elevated)] shadow-[0_12px_32px_rgba(0,0,0,0.22)]`
  - **Header** (고정): `px-6 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between` + `h2 text-base font-semibold tracking-[-0.24px]` + 닫기 `X` 버튼
  - **Body** (내부 스크롤): `p-6 overflow-y-auto max-h-[calc(85vh-136px)]`
  - **Footer** (고정): `px-6 py-3.5 border-t border-[var(--border-subtle)] flex justify-end gap-2` (보조 Pearl `취소` → 주요 Action Blue `저장/등록` 순서)
- **MUI `Dialog` 규칙**: `ThemeProvider` 연동 완료 전까지 하드코딩 `bgcolor: '#ffffff'`, `#9c27b0` 보라색 버튼 사용 금지.
- **모바일 Bottom `Drawer`**: 흰색 배경(`#ffffff`), 상단 핸들(`w-10 h-1 bg-[#d2d2d7] rounded-full`), 상단 라운드 `20px 20px 0 0`.

### 5.8 Iconography
- **표준**: `lucide-react` 단독 사용 (`strokeWidth={1.75}` 또는 `2`).
- **제거 대상**: `@heroicons/react` (`AttendancePage.jsx`, `MobileAttendancePage.jsx`), 버튼/헤더 내 이모지(`🔄`, `➕`), 원시 유니코드 기호(`↔`, `↻`).
- **크기**: 사이드바 `20px` / 버튼·인라인 `16px` / 테이블 아이콘 버튼 `15px` / 뱃지·마이크로 `12px`.

### 5.9 Print / A4 문서 격리 규칙
- 인쇄/캡처 루트(`.a4-wrapper`, `.a4-paper-root`, `.tsm-form-paper`, `.print-safe-area`, `.is-capturing`)는 **테마와 무관하게 순백(`#ffffff`) 배경·흑색(`#000000`) 텍스트** 유지.
- 화면 전용 컨트롤(리사이저, 자동맞춤 버튼, 수정/삭제 버튼)은 반드시 `no-print` 클래스 부여.

---

## 6. 기술 통합 아키텍처

### 6.1 `ThemeContext.jsx` ↔ MUI `ThemeProvider` 브리지 및 사용자별 테마 유지
`frontend/src/contexts/ThemeContext.jsx`에서 `isDark` 상태에 맞춰 Apple 조율 팔레트의 MUI 테마를 함께 생성·제공하여, **33개 MUI 파일의 다크/라이트 불일치(특히 `ProductionPlanModal.jsx`)를 해소**합니다. 또한 `MobileLayout.jsx`는 데스크탑 테마와 무관하게 **독립 Light `MuiThemeProvider`**로 감싸 현장 라이트 시인성을 보장합니다.

- **사용자별 테마 유지(영속화) 파이프라인**:
  1. `frontend/index.html` 인라인 스크립트: 렌더링 전 `localStorage.getItem('mes_theme')`을 읽어 깜빡임(FOUC) 없이 즉시 `.dark` / `.light-mode` 적용.
  2. `ThemeContext.jsx`: `localStorage`(`mes_theme`, `mes_theme_user_${user.id}`) 즉시 복원 + 로그인 시 `GET /basics/me/theme`로 DB 최신 설정 동기화 + 전환 시 `PUT /basics/me/theme`으로 백엔드 저장 (`Staff.theme_mode`).
  3. 로그아웃 시에도 마지막 선택 모드를 로컬에 유지해 로그인 화면에서도 사용자 선호 모드가 이어짐.

```jsx
import { createTheme, ThemeProvider as MuiThemeProvider } from '@mui/material/styles';

const muiTheme = useMemo(() => createTheme({
  palette: {
    mode: isDark ? 'dark' : 'light',
    primary: { main: isDark ? '#0071e3' : '#0066cc' },
    success: { main: isDark ? '#30d158' : '#1d8a3c' },
    warning: { main: isDark ? '#ff9f0a' : '#b25000' },
    error:   { main: isDark ? '#ff453a' : '#d70015' },
    background: {
      default: isDark ? '#161618' : '#f5f5f7',
      paper:   isDark ? '#252527' : '#ffffff',
    },
    text: {
      primary:   isDark ? '#ffffff' : '#1d1d1f',
      secondary: isDark ? '#8e8e93' : '#7a7a7a',
    },
    divider: isDark ? 'rgba(255, 255, 255, 0.08)' : '#e0e0e0',
  },
  shape: { borderRadius: 8 },
  typography: {
    fontFamily: "'SF Pro Display', 'SF Pro Text', -apple-system, BlinkMacSystemFont, 'Pretendard Variable', 'Pretendard', 'Noto Sans KR', 'Malgun Gothic', sans-serif",
  },
}), [isDark]);
```

### 6.2 공통 `MesSelect` 래퍼 (`react-select` 통합)
`classNamePrefix="mes-select"` + `menuPortalTarget={document.body}` + `h-[38px]` 단일 높이 + 단일 줄 placeholder 스타일 + `#0071e3` 포커스 링을 내장한 공통 컴포넌트 `frontend/src/components/ui/select.jsx`를 도입하고 아래 11개 파일에 일괄 적용합니다.

- **대상 파일**: `CustomerComplaintPage.jsx`, `InventoryPage.jsx`, `ProductionPage.jsx`, `ProductsPage.jsx`, `PurchasePage.jsx`, `SalesPage.jsx`, `EstimateModal.jsx`, `OrderModal.jsx`, `ProductModal.jsx`, `PurchaseOrderModal.jsx`, `StockProductionModal.jsx`

### 6.3 `components/ui/` 정비 대상
- 유지·확장: `button.jsx`, `badge.jsx`, `card.jsx`, `input.jsx`
- 신규 추가 권장: `select.jsx`(`MesSelect`), `tabs.jsx`(Underline / Segmented 2종), `modal.jsx`(표준 4단계 모달 셸), `status-badge.jsx`(도메인 상태→시맨틱 색상 매핑)
- 중복 폐기: `frontend/src/components/Card.jsx` (기존 import를 `components/ui/card.jsx`로 이관)

---

## 7. 단계별 리팩토링 로드맵

| 단계 | 목표 | 주요 대상 파일 | 완료 기준 | 상태 |
| --- | --- | --- | --- | --- |
| **P0 (즉시)** | 뉴트럴·Action Blue 토큰 적용 · MUI 테마 연동 · 대비 결함 · 모바일 톤 통일 · 사용자별 테마 영속화 | `ThemeContext.jsx`, `index.html`, `main.jsx`, `index.css`, `CalendarAlertBanner.jsx`, `TodayDutyBanner.jsx`, `Layout.jsx`, `Dashboard.jsx`(환율 뱃지), `ProductionPlanModal.jsx`, `MobileLayout.jsx`, `MobileInventoryPage.jsx`, `MobileTeamCalendar.jsx`, `MobileWorkLogPage.jsx`, `react-select` 11개 파일 | 다크/라이트/모바일 전 화면에서 테마 깨짐·저대비 요소 0건 + 재접속 테마 유지 | **완료** |
| **P1 (핵심)** | 장식 그라데이션 제거 · 탭/버튼/테이블/아이콘/카드 표준 수렴 | `components/ui/*`, `ResizableTable.jsx`, `globalTableEnhancer.js`, `LoginPage.jsx`, `Dashboard.jsx`, `QualityPage.jsx`, `SalesPage.jsx`, `SettlementPage.jsx`, `AttendancePage.jsx`, `MobileAttendancePage.jsx`, `ProductsPage.jsx`, `ApprovalPage.jsx`, `BasicsPage.jsx` | 그라데이션/카드 그림자 제거, 탭 블루 통일, `lucide-react` 단독(`@heroicons`·`🔄`·`↔` 제거), `Card.jsx` 통합 | **완료** |
| **P2 (고도화)** | 모바일 클리핑 · FAB 안전 영역 · 성능 경량화 | `ChatbotWidget.jsx`, `Layout.jsx`, `MobileLayout.jsx`, `MobileWorkLogPage.jsx`(tab=2/3), `MobileInventoryPage.jsx` | 우측 칩 잘림 0건, FAB 가림 0건(`pb-24`/`pb-96px`), Tab 2 `unmountOnExit` + 20건 단위 페이지네이션 | **완료** |

---

## 8. PR / UI 수정 셀프 체크리스트

새 화면을 추가하거나 기존 UI를 수정할 때 아래 10항목을 확인합니다.

- [ ] 하드코딩 색상(`#1e293b`, `bg-gray-900`, `bg-blue-950/35` 등) 대신 시맨틱 변수(`--bg-*`, `--border-*`, `--text-*`, `--color-*`)를 사용했는가?
- [ ] **장식 그라데이션 및 카드/버튼 그림자**를 추가하지 않았는가? (그림자는 모달·드롭다운·팝오버·FAB 전용)
- [ ] 인터랙티브 강조는 **단일 Action Blue** (`#0066cc` 라이트 · `#0071e3` 버튼/포커스 · `#2997ff` 다크 링크)만 사용했는가?
- [ ] 버튼에 `active:scale-[0.97]`과 `#0071e3` 포커스 링이 적용되어 있고, Sticky 헤더/바에 Frosted Glass 효과가 일관되게 들어갔는가?
- [ ] **모바일 화면**은 Parchment(`#f5f5f7`) + Pure White(`#ffffff`) **Light Mode 표면**만 사용했는가? (`360px` + 확대 시 좌우 잘림 없음 확인)
- [ ] 페이지 내부에 상단 헤더 `<h1>`과 **중복되는 제목**을 넣지 않았는가?
- [ ] 필터 바의 모든 인풋·셀렉트·버튼 높이가 `38px`(모바일 `44px`)로 맞춰지고 placeholder가 1줄인가?
- [ ] 탭은 `Underline Tabs` 또는 `Segmented Control` 2종 중 하나를 사용했는가?
- [ ] 테이블의 날짜·식별자·수량·금액·뱃지에 `whitespace-nowrap tabular-nums`와 적절한 `minWidth`를 부여했는가?
- [ ] 아이콘은 `lucide-react`만 사용했는가? (이모지·`@heroicons`·원시 유니코드 `↔` 금지) 및 인쇄/PDF 영역의 `no-print`/순백 출력이 유지되는가?
