# RELIEFX — Centralized Real-Time Disaster Relief Logistics & Management System

RELIEFX is a full-stack Database Management System (DBMS) web application engineered for coordinating disaster relief logistics, citizen emergency requests, and administrative operations.

---

## 1. System Requirements

- **Node.js:** v18.0.0 or higher (v24.x recommended)
- **MySQL Server:** 8.0 or higher (InnoDB storage engine)
- **Operating System:** Windows, Linux, or macOS

---

## 2. Environment Configuration

1. In the `Disaster-Relief-Assistance/` directory, create a `.env` file from `.env.example`:
   ```powershell
   copy .env.example .env
   ```
2. Configure your local database credentials in `.env`:
   ```env
   PORT=3000
   DB_HOST=localhost
   DB_USER=root
   DB_PASSWORD=your_actual_mysql_root_password
   DB_NAME=reliefx_db
   SESSION_SECRET=a_strong_and_random_session_secret_key_here
   ```

---

## 3. Database Setup

1. Launch your local MySQL service (port 3306).
2. Import the canonical 3NF schema:
   ```powershell
   mysql -u root -p < database/schema.sql
   ```
3. (Optional) Load sample academic seed data:
   ```powershell
   mysql -u root -p reliefx_db < database/seeds/sample_data.sql
   ```

---

## 4. Running the Application

1. Install dependencies (if not already installed):
   ```powershell
   npm install
   ```
2. Start the Express backend server:
   ```powershell
   npm start
   ```
3. Open your browser at `http://localhost:3000/`.

---

## 5. Running Automated Tests

Run the complete 19-test automated security and core workflow test suite:
```powershell
npm test
```
The test suite validates:
- User registration and bcrypt password hashing
- Session issuance, HttpOnly/SameSite cookies, and session fixation defense
- Role-based authorization and administrative route guarding
- Broken Object Level Authorization (BOLA) remediation
- End-to-end 5-step workflow (Registration &rarr; Login &rarr; Resource Selection &rarr; Request Submission &rarr; 3-table SQL JOIN &rarr; Admin Dashboard)

---

## 6. Project Workflow Demonstration

1. **User Registration:** Navigate to `/signup` and create a citizen account.
2. **User Login:** Log in at `/login`.
3. **Submit Request:** Visit `/requesthelp` to choose a dynamically loaded resource type and submit an emergency request.
4. **Admin Dashboard:** Log in as an administrator (`role: 'Admin'`) and visit `/dashboard` to view live submitted requests retrieved through the 3-table SQL JOIN (`users` + `requests` + `resource_types`).
