# AE-FUNAI Past Questions

This project includes a Node.js backend for the public library and lecturer/admin dashboard. It stores library records in `data/library.json` and uploaded PDFs in `uploads/`.

## Requirements

- Node.js 18 or newer
- No npm packages are required

## Run locally

1. Copy `.env.example` to `.env`.
2. Replace `ADMIN_PASSWORD` in `.env` with a private password at least 12 characters long. Do not publish or commit `.env`.
3. In PowerShell, from this project directory, run:

   ```powershell
   npm start
   ```

4. Open [http://localhost:3000](http://localhost:3000), choose **Admin**, and sign in with the password you set.

The backend serves the HTML page and API from the same origin. Use this server URL instead of opening the HTML file directly or using VS Code Live Server. The same-origin setup is needed for admin session cookies and API requests to work.

## Admin dashboard

After signing in, use the **Past Questions** and **Academic Books** tabs to add, edit, or delete entries. Upload PDF files up to 32 MB. Visitors can browse, preview, and download library PDFs without signing in.

The admin session is held in an HTTP-only, same-site cookie and expires after eight hours. Sign out with **Lock dashboard**. Login attempts are rate limited.

## Configuration and deployment

- `PORT` sets the listening port (default `3000`).
- `HOST` sets the network interface (default `127.0.0.1`). Set it to `0.0.0.0` only when the server must accept connections from outside the local machine; use HTTPS in production.
- `DATA_DIR` and `UPLOAD_DIR` can point to persistent storage locations. Back up both the `data` and `uploads` directories together.
- Set `ADMIN_PASSWORD` in the hosting provider's environment configuration for deployment. Do not expose the admin password in browser code.

The host must provide persistent writable storage for both directories. Deploy behind HTTPS and configure the host's firewall/reverse proxy appropriately before making the site public.

## API

- `GET /api/library` — public questions and books
- `GET /api/admin/session` — current admin sign-in state
- `POST /api/admin/login` and `POST /api/admin/logout`
- `POST /api/admin/questions` and `POST /api/admin/books` — create with multipart form data and a PDF file
- `PATCH /api/admin/questions/:id` and `PATCH /api/admin/books/:id` — update metadata and optionally replace the PDF
- `DELETE /api/admin/questions/:id` and `DELETE /api/admin/books/:id`

Admin create, update, and delete endpoints require an authenticated session.

## Tests

Run the backend integration tests with:

```powershell
npm test
```
