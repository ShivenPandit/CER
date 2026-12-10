# Capital Expenditure Request (CER) Management System

SharePoint Framework (SPFx) web part for managing capital expenditure proposals, multi-level SBU approvals, audit history, and financial reporting for **Vedanta Limited / Cairn Oil & Gas**.

---

## What It Does

- **Proposal Intake & Revisions (`#create`, `#change`):** Structured CER form covering project details, financial metrics, 3-period Indian FY phasing (Production / Capex / Opex), cost breakdown, corporate budget, joint venture splits, remarks, and supporting attachments. Editing an approved proposal archives the prior snapshot to `CERProposalsHistory` and restarts the approval cycle cleanly.
- **6-Level SBU Approval Workflow:** Sequential sign-off across:
  1. `L1` — Finance
  2. `L2` — Project Owner (automatically routed to the proposal's CER Owner)
  3. `L3` — BU CFO
  4. `L4` — BU Director
  5. `L5` — VOGL CFO
  6. `L6` — VOGL CEO
- **SBU-Isolated Role Matrix (`CERRoleMatrix`):** Stores one unique SharePoint record per employee, with independent approval tiers per SBU managed via JSON in `sbuApprovalMap`.
- **Dynamic SBU Registry (`SBUMaster`):** Administrators can add new SBUs directly from the Admin Console (`+ Add SBU`), automatically updating proposal dropdowns, Approval Role Matrix rows, and report filters/charts.
- **Security & Validation:** Object-level proposal access control (`canViewCER`), file magic-byte signature and double-extension validation on attachments, stateless XSS/script sanitization, and formula-injection protection on Excel exports.
- **Notifications & Exports:** Pre-rendered HTML workflow emails queued via `CERMailTrigger` (for Power Automate dispatch) with live pending approver names, plus vector PDF generation (`jspdf`) and multi-sheet Excel exports (`xlsx`).

---

## Documentation

| Guide | Purpose |
| --- | --- |
| [Project Details](docs/PROJECT_DETAILS.md) | Architecture, service abstractions, RBAC governance, and SharePoint security hardening notes |
| [SharePoint Lists & Columns Setup](docs/SHAREPOINT_LISTS_AND_COLUMNS_SETUP.md) | Complete schema reference for all 7 SharePoint lists/libraries (`CERProposals`, `CERProposalsHistory`, `CERApprovalDecisions`, `CERAttachments`, `CERRoleMatrix`, `CERMailTrigger`, `SBUMaster`) |
| [Power Automate Email Integration](docs/POWER_AUTOMATE_EMAIL_INTEGRATION_GUIDE.md) | Flow setup guide for dispatching queued `CERMailTrigger` email notifications |

---

## Local Setup & Commands

### Prerequisites

- **Node.js:** `>= 22.14.0`
- **npm:** `>= 10.0.0`

### Install Dependencies

```powershell
git clone https://github.com/Vedanta-Limited-Cairn-Oil-Gas/CERManagementSystem.git
cd CERManagementSystem
npm install
```

### Run Locally

```powershell
# Start local SPFx fast-serve workbench
npm run serve

# Rebuild Tailwind CSS if modifying utility classes
npm run tailwind:build
```

### Tests & Verification

```powershell
# Run full Jest test suite via Heft
npm test

# Run standalone business logic & security regression suite
npx tsx src/webparts/cer/tests/CERBusinessLogic.test.ts

# Run individual verification scripts
npm run test:security
npm run test:workflow
npm run test:reports
```

### Production SharePoint Package

```powershell
npm run build
```

This compiles Tailwind CSS, runs TypeScript, ESLint, Webpack, and Jest in production mode, and outputs the deployable SharePoint package at `sharepoint/solution/cer.sppkg`.

---

## Project Structure

```text
src/webparts/cer/
├── assets/       # Local fallback logos and static assets
├── components/   # React views (Home, CreateCER, ChangeCER, DisplayCER, PendingApprovals, Admin, Reports, Audit)
├── constants/    # SharePoint list names, navigation views, and workflow tier constants
├── hooks/        # Data fetching, SharePoint request helpers, pagination, and modal hooks
├── loc/          # SPFx localization resources
├── models/       # TypeScript domain models (CER, User/RoleMatrix, Workflow, Audit, Attachment)
├── services/     # SharePoint REST & LocalMock data services, AuthService, PermissionService, Email/PDF/Excel exports
├── tests/        # Automated Jest/tsx tests and security/workflow verification scripts
└── utils/        # Validation, sanitization, magic-byte file checks, SBU mapping, date & session helpers
```
