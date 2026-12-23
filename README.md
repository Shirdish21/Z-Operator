# Z-Operator

An autonomous browser agent console powered by **browser-use**, **Gemini 2.0 Flash**, **Playwright**, **FastAPI**, and **React 18 + Vite + Tailwind CSS**.

Z-Operator lets you type a natural-language task, watches a real Chromium browser execute multi-step actions, pauses for human approval before **consequential** actions (like form submission, confirm, delete, or pay), records every step with a screenshot, and generates a structured JSON report.

## Directory Structure

```text
z-operator/
├── backend/
│   ├── main.py              # FastAPI app, routes, WebSocket, static mounts
│   ├── agent.py             # browser-use agent wrapper + step emitter + approval gate
│   ├── db.py                # SQLite schema + CRUD helpers
│   ├── models.py            # Pydantic models
│   ├── .env.example         # GOOGLE_API_KEY=your_key_here
│   └── requirements.txt
├── frontend/
│   ├── index.html
│   ├── package.json
│   ├── vite.config.js
│   ├── tailwind.config.js
│   ├── postcss.config.js
│   └── src/
│       ├── main.jsx
│       ├── App.jsx
│       ├── index.css
│       └── components/
│           ├── TaskInput.jsx
│           ├── Timeline.jsx
│           ├── StepCard.jsx
│           ├── ApprovalModal.jsx
│           ├── TaskHistory.jsx
│           ├── ReportPanel.jsx
│           └── GlowCard.jsx
├── demo/
│   └── crm.html             # Self-contained local CRM test page
└── README.md
```

## Setup & Run Instructions

### 1. Backend

```bash
cd backend && python -m venv venv && source venv/bin/activate && pip install -r requirements.txt && playwright install chromium
```

On Windows PowerShell:

```powershell
cd backend
py -3.11 -m venv venv
.\venv\Scripts\Activate.ps1
pip install -r requirements.txt
playwright install chromium
```

### 2. Configure API Key

```bash
cp .env.example .env
# Edit backend/.env and add your Gemini 2.0 Flash free-tier key:
# GOOGLE_API_KEY=your_actual_key_here
```

### 3. Start Backend Server

```bash
uvicorn main:app --reload --port 8000
```

- API: `http://localhost:8000/api/tasks`
- Demo CRM page: `http://localhost:8000/demo/crm.html`
- Screenshots: `http://localhost:8000/screenshots/...`

### 4. Start Frontend Dev Server

```bash
cd frontend && npm install && npm run dev
```

### 5. Open Console

Open `http://localhost:5173` in your browser.

### 6. Demo Task to Try

Click **Load CRM Demo Prompt** or paste:

> Open http://localhost:8000/demo/crm.html, fill the form with Name=Test User, Email=test@example.com, Enquiry=Need pricing info, submit it, then extract all records from the table and generate a JSON report.

## Approval Gate Behavior

- **readonly** (green): navigate, extract, scroll, read
- **write** (yellow): fill, type, select
- **consequential** (red): submit, confirm, delete, pay, form submission

Before any consequential action executes, the agent calls `request_human_approval`, pauses the task, and opens the **Approval Modal** with the action description and screenshot preview.
- **Approve**: unblocks execution and continues the task.
- **Reject**: passes your optional reason back to the agent so it re-plans safely without performing the rejected action.
