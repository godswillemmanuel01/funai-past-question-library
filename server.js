"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

const ROOT = __dirname;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_MULTIPART_BYTES = MAX_FILE_BYTES + 128 * 1024;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LIMIT = 5;
const DEPARTMENTS = new Set(["CSC", "GLY", "GPY", "PHY", "MTH", "STA", "CHM"]);
const EXAM_TYPES = new Set(["main", "mid"]);

function loadEnvFile() {
  const envPath = path.join(ROOT, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || Object.prototype.hasOwnProperty.call(process.env, match[1])) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, value, headers) {
  const body = JSON.stringify(value);
  res.writeHead(status, Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  }, headers || {}));
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    req.on("data", chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        reject(new HttpError(413, "Request body is too large."));
        req.resume();
      } else if (!failed) {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on("error", error => {
      if (!failed) reject(error);
    });
  });
}

async function readJson(req, maxBytes = 1024 * 1024) {
  const body = await readBody(req, maxBytes);
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }
}

function parseMultipart(buffer, contentType) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  const boundary = boundaryMatch && (boundaryMatch[1] || boundaryMatch[2]).trim();
  if (!boundary || boundary.length > 200) throw new HttpError(400, "Invalid multipart upload.");
  const delimiter = Buffer.from("--" + boundary);
  const separator = Buffer.from("\r\n\r\n");
  const fields = Object.create(null);
  let file = null;
  let cursor = 0;

  while (true) {
    const start = buffer.indexOf(delimiter, cursor);
    if (start < 0) break;
    let partStart = start + delimiter.length;
    if (buffer.subarray(partStart, partStart + 2).toString() === "--") break;
    if (buffer.subarray(partStart, partStart + 2).toString() === "\r\n") partStart += 2;
    const headerEnd = buffer.indexOf(separator, partStart);
    if (headerEnd < 0) throw new HttpError(400, "Invalid multipart upload.");
    const next = buffer.indexOf(Buffer.concat([Buffer.from("\r\n"), delimiter]), headerEnd + separator.length);
    if (next < 0) throw new HttpError(400, "Invalid multipart upload.");
    const headers = buffer.subarray(partStart, headerEnd).toString("utf8");
    const disposition = /content-disposition:\s*form-data;([^\r\n]+)/i.exec(headers);
    const nameMatch = disposition && /\bname="([^"]*)"/i.exec(disposition[1]);
    if (!nameMatch) throw new HttpError(400, "Invalid multipart field.");
    const name = nameMatch[1];
    const filenameMatch = disposition && /\bfilename="([^"]*)"/i.exec(disposition[1]);
    const content = buffer.subarray(headerEnd + separator.length, next);
    if (filenameMatch) {
      if (file) throw new HttpError(400, "Only one PDF file can be uploaded.");
      file = { filename: path.basename(filenameMatch[1]), content };
    } else {
      if (content.length > 16 * 1024) throw new HttpError(400, "A form field is too long.");
      fields[name] = content.toString("utf8");
    }
    cursor = next + 2;
  }
  return { fields, file };
}

function parseCookies(header) {
  const cookies = Object.create(null);
  for (const part of (header || "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

function validString(value, label, maxLength, required = true) {
  if (typeof value !== "string") {
    if (!required && (value === undefined || value === null)) return "";
    throw new HttpError(400, label + " is required.");
  }
  const result = value.trim();
  if ((!result && required) || result.length > maxLength) {
    throw new HttpError(400, label + (result ? " is too long." : " is required."));
  }
  return result;
}

function validateQuestion(fields) {
  const department = validString(fields.department, "Department", 3);
  const examType = validString(fields.examType, "Exam type", 8);
  const courseCode = validString(fields.courseCode, "Course code", 40);
  const courseTitle = validString(fields.courseTitle, "Course title", 200);
  const year = Number(fields.year);
  const currentYear = new Date().getFullYear();
  if (!DEPARTMENTS.has(department)) throw new HttpError(400, "Choose a valid department.");
  if (!EXAM_TYPES.has(examType)) throw new HttpError(400, "Choose a valid exam type.");
  if (!Number.isInteger(year) || year < 2016 || year > currentYear) throw new HttpError(400, "Choose a valid year.");
  return { department, examType, year, courseCode, courseTitle };
}

function validateBook(fields) {
  const title = validString(fields.title, "Title", 200);
  const author = validString(fields.author, "Author", 160);
  const department = validString(fields.department, "Department", 7);
  const description = validString(fields.description || "", "Description", 1000, false);
  if (department !== "General" && !DEPARTMENTS.has(department)) throw new HttpError(400, "Choose a valid department.");
  return { title, author, department, description };
}

function createServer(options = {}) {
  const adminPassword = options.adminPassword || process.env.ADMIN_PASSWORD;
  if (typeof adminPassword !== "string" || adminPassword.length < 12) {
    throw new Error("Set ADMIN_PASSWORD to a password of at least 12 characters in .env or the environment.");
  }

  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(ROOT, "data");
  const uploadDir = options.uploadDir || process.env.UPLOAD_DIR || path.join(ROOT, "uploads");
  const dataFile = path.join(dataDir, "library.json");
  const sessions = new Map();
  const loginAttempts = new Map();
  let library = { questions: [], books: [] };
  let writeQueue = Promise.resolve();
  let mutationQueue = Promise.resolve();

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });
  if (fs.existsSync(dataFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(dataFile, "utf8"));
      if (!saved || !Array.isArray(saved.questions) || !Array.isArray(saved.books)) {
        throw new Error("Unexpected data format.");
      }
      library = saved;
    } catch (error) {
      throw new Error("Could not read " + dataFile + ": " + error.message);
    }
  }

  function persist() {
    const snapshot = JSON.stringify(library, null, 2);
    writeQueue = writeQueue.then(async () => {
      const temporary = dataFile + "." + crypto.randomUUID() + ".tmp";
      try {
        await fs.promises.writeFile(temporary, snapshot, { encoding: "utf8", flag: "wx" });
        await fs.promises.rename(temporary, dataFile);
      } catch (error) {
        await fs.promises.rm(temporary, { force: true });
        throw error;
      }
    });
    return writeQueue;
  }

  function serializeMutation(operation) {
    const result = mutationQueue.then(operation);
    mutationQueue = result.catch(() => {});
    return result;
  }

  function findSession(req) {
    const token = parseCookies(req.headers.cookie).admin_session;
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      sessions.delete(token);
      return null;
    }
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    return token;
  }

  function requireAdmin(req) {
    const token = findSession(req);
    if (!token) throw new HttpError(401, "Please sign in as an administrator.");
    return token;
  }

  function checkSameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return;
    const requestOrigin = new URL(req.url, "http://" + (req.headers.host || "localhost")).origin;
    if (origin !== requestOrigin) throw new HttpError(403, "Cross-origin requests are not allowed.");
  }

  async function saveUpload(file) {
    if (!file || !file.content.length) throw new HttpError(400, "Choose a PDF file.");
    if (file.content.length > MAX_FILE_BYTES) throw new HttpError(413, "PDF files must be 32 MB or smaller.");
    if (!file.filename.toLowerCase().endsWith(".pdf") ||
        file.content.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw new HttpError(400, "Only valid PDF files are supported.");
    }
    const id = crypto.randomUUID();
    const filename = id + ".pdf";
    await fs.promises.writeFile(path.join(uploadDir, filename), file.content, { flag: "wx" });
    return { fileUrl: "/uploads/" + filename, fileSize: file.content.length };
  }

  async function removeUpload(url) {
    if (!url || !/^\/uploads\/[0-9a-f-]+\.pdf$/i.test(url)) return;
    await fs.promises.rm(path.join(uploadDir, path.basename(url)), { force: true });
  }

  async function saveRecord(kind, id, fields, file) {
    const records = library[kind];
    const existingIndex = id ? records.findIndex(record => record.id === id) : -1;
    if (id && existingIndex < 0) throw new HttpError(404, "Library item not found.");
    const metadata = kind === "questions" ? validateQuestion(fields) : validateBook(fields);
    const previous = existingIndex < 0 ? null : records[existingIndex];
    const uploaded = file ? await saveUpload(file) : null;
    if (!previous && !uploaded) throw new HttpError(400, "Choose a PDF file.");
    const record = Object.assign({}, previous || {}, metadata, uploaded || {}, {
      id: previous ? previous.id : crypto.randomUUID(),
      uploadedAt: previous ? previous.uploadedAt : new Date().toISOString()
    });
    const updated = records.slice();
    if (existingIndex < 0) updated.push(record);
    else updated[existingIndex] = record;
    library[kind] = updated;
    try {
      await persist();
    } catch (error) {
      library[kind] = records;
      if (uploaded) await removeUpload(uploaded.fileUrl);
      throw error;
    }
    if (uploaded && previous) await removeUpload(previous.fileUrl);
    return record;
  }

  async function deleteRecord(kind, id) {
    const records = library[kind];
    const record = records.find(item => item.id === id);
    if (!record) throw new HttpError(404, "Library item not found.");
    library[kind] = records.filter(item => item.id !== id);
    try {
      await persist();
    } catch (error) {
      library[kind] = records;
      throw error;
    }
    await removeUpload(record.fileUrl);
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
    const method = req.method || "GET";
    const route = url.pathname;
    try {
      if (route.startsWith("/api/") && method !== "GET") checkSameOrigin(req);

      if (route === "/api/library" && method === "GET") {
        sendJson(res, 200, library, { "Cache-Control": "no-cache" });
        return;
      }
      if (route === "/api/admin/session" && method === "GET") {
        sendJson(res, 200, { authenticated: !!findSession(req) });
        return;
      }
      if (route === "/api/admin/login" && method === "POST") {
        const address = req.socket.remoteAddress || "unknown";
        const attempt = loginAttempts.get(address) || { count: 0, resetAt: Date.now() + LOGIN_WINDOW_MS };
        if (attempt.resetAt <= Date.now()) {
          attempt.count = 0;
          attempt.resetAt = Date.now() + LOGIN_WINDOW_MS;
        }
        if (attempt.count >= LOGIN_LIMIT) throw new HttpError(429, "Too many sign-in attempts. Try again in 15 minutes.");
        const body = await readJson(req);
        const supplied = typeof body.password === "string" ? body.password : "";
        const actualBuffer = Buffer.from(adminPassword);
        const suppliedBuffer = Buffer.from(supplied);
        const matches = actualBuffer.length === suppliedBuffer.length &&
          crypto.timingSafeEqual(actualBuffer, suppliedBuffer);
        if (!matches) {
          attempt.count += 1;
          loginAttempts.set(address, attempt);
          throw new HttpError(401, "Incorrect admin password.");
        }
        loginAttempts.delete(address);
        const token = crypto.randomBytes(32).toString("hex");
        sessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS });
        const secure = req.socket.encrypted ? "; Secure" : "";
        sendJson(res, 200, { authenticated: true }, {
          "Set-Cookie": "admin_session=" + token + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" +
            Math.floor(SESSION_TTL_MS / 1000) + secure
        });
        return;
      }
      if (route === "/api/admin/logout" && method === "POST") {
        const token = parseCookies(req.headers.cookie).admin_session;
        if (token) sessions.delete(token);
        sendJson(res, 200, { authenticated: false }, {
          "Set-Cookie": "admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
        });
        return;
      }
      if (route === "/api/admin/questions" && method === "POST") {
        requireAdmin(req);
        const form = parseMultipart(await readBody(req, MAX_MULTIPART_BYTES), req.headers["content-type"]);
        sendJson(res, 201, await serializeMutation(() => saveRecord("questions", null, form.fields, form.file)));
        return;
      }
      if (route === "/api/admin/books" && method === "POST") {
        requireAdmin(req);
        const form = parseMultipart(await readBody(req, MAX_MULTIPART_BYTES), req.headers["content-type"]);
        sendJson(res, 201, await serializeMutation(() => saveRecord("books", null, form.fields, form.file)));
        return;
      }

      const itemMatch = route.match(/^\/api\/admin\/(questions|books)\/([0-9a-f-]+)$/i);
      if (itemMatch) {
        const kind = itemMatch[1].toLowerCase();
        const id = itemMatch[2];
        requireAdmin(req);
        if (method === "PATCH") {
          const form = parseMultipart(await readBody(req, MAX_MULTIPART_BYTES), req.headers["content-type"]);
          sendJson(res, 200, await serializeMutation(() => saveRecord(kind, id, form.fields, form.file)));
          return;
        }
        if (method === "DELETE") {
          await serializeMutation(() => deleteRecord(kind, id));
          sendJson(res, 200, { deleted: true });
          return;
        }
      }

      if (route.startsWith("/api/")) throw new HttpError(404, "API route not found.");
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed.");
      await serveStatic(route, method, res, uploadDir);
    } catch (error) {
      if (res.headersSent) {
        res.destroy(error);
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error("Request failed:", error);
      sendJson(res, status, { error: status === 500 ? "An unexpected server error occurred." : error.message });
    }
  }

  return http.createServer((req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    handle(req, res);
  });
}

async function serveStatic(route, method, res, uploadDir) {
  let decoded;
  try {
    decoded = decodeURIComponent(route);
  } catch {
    throw new HttpError(400, "Invalid path.");
  }
  const isUpload = decoded.startsWith("/uploads/");
  let filePath;
  if (isUpload) {
    const name = decoded.slice("/uploads/".length);
    if (!/^[0-9a-f-]+\.pdf$/i.test(name)) throw new HttpError(404, "File not found.");
    filePath = path.join(uploadDir, name);
  } else {
    const relative = decoded === "/" ? "AE-FUNAI Past Questions.html" : decoded.slice(1);
    filePath = path.resolve(ROOT, relative);
    if (!filePath.startsWith(path.resolve(ROOT) + path.sep)) throw new HttpError(404, "File not found.");
  }
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    throw new HttpError(404, "File not found.");
  }
  if (!stat.isFile()) throw new HttpError(404, "File not found.");
  const extension = path.extname(filePath).toLowerCase();
  const contentTypes = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".pdf": "application/pdf"
  };
  res.writeHead(200, {
    "Content-Type": contentTypes[extension] || "application/octet-stream",
    "Content-Length": stat.size,
    "Cache-Control": isUpload ? "public, max-age=3600" : "no-cache",
    ...(extension === ".pdf" ? { "Content-Disposition": "inline" } : {})
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    res.on("finish", resolve);
    stream.pipe(res);
  });
}

if (require.main === module) {
  loadEnvFile();
  const server = createServer();
  const port = Number(process.env.PORT || 3000);
  server.listen(port, process.env.HOST || "127.0.0.1", () => {
    console.log("AE-FUNAI library running at http://" + (process.env.HOST || "127.0.0.1") + ":" + port);
  });
}

module.exports = { createServer, loadEnvFile };
