const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const cookieParser = require("cookie-parser");
const bcrypt = require("bcryptjs");
const nodemailer = require("nodemailer");

const PORT = Number(process.env.PORT || 3000);
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "admin@catalogo.local").toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin123";
const APP_URL = process.env.APP_URL || "";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATABASE_URL = process.env.DATABASE_URL || "";
const isPg = Boolean(DATABASE_URL);
const MIN_PASSWORD = 8;
const FREE_MAX_CATALOGS = 1;
const FREE_MAX_PRODUCTS = 12;
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

fs.mkdirSync(DATA_DIR, { recursive: true });
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, "app.db");
let db;

function wrapSqlJs(raw) {
  function persist() {
    fs.writeFileSync(DB_FILE, Buffer.from(raw.export()));
  }
  return {
    async exec(sql) {
      raw.exec(sql);
      persist();
    },
    prepare(sql) {
      return {
        async get(...params) {
          const stmt = raw.prepare(sql);
          if (params.length) stmt.bind(params);
          const row = stmt.step() ? stmt.getAsObject() : undefined;
          stmt.free();
          return row;
        },
        async all(...params) {
          const stmt = raw.prepare(sql);
          if (params.length) stmt.bind(params);
          const rows = [];
          while (stmt.step()) rows.push(stmt.getAsObject());
          stmt.free();
          return rows;
        },
        async run(...params) {
          raw.run(sql, params);
          const r = raw.exec("SELECT last_insert_rowid() AS id");
          const lastInsertRowid = r.length && r[0].values.length ? r[0].values[0][0] : 0;
          persist();
          return { lastInsertRowid };
        }
      };
    }
  };
}

function wrapPg(pool) {
  function toPg(sql) {
    let n = 0;
    return sql.replace(/\?/g, () => "$" + (++n));
  }
  return {
    async exec(sql) {
      await pool.query(sql);
    },
    prepare(sql) {
      return {
        async get(...params) {
          const r = await pool.query(toPg(sql), params);
          return r.rows[0];
        },
        async all(...params) {
          const r = await pool.query(toPg(sql), params);
          return r.rows;
        },
        async run(...params) {
          let q = toPg(sql);
          if (/^\s*insert/i.test(sql) && !/returning/i.test(sql) && /into\s+(users|catalog_docs)\b/i.test(sql)) q += " RETURNING id";
          const r = await pool.query(q, params);
          return { lastInsertRowid: r.rows[0] && r.rows[0].id };
        }
      };
    }
  };
}

const idCol = isPg ? "SERIAL PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT";
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id ${idCol},
  "user" TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  pass TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  plan TEXT NOT NULL DEFAULT 'free',
  stripe_customer TEXT,
  stripe_subscription TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  exp ${isPg ? "BIGINT" : "INTEGER"} NOT NULL
);
CREATE TABLE IF NOT EXISTS resets (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  exp ${isPg ? "BIGINT" : "INTEGER"} NOT NULL
);
CREATE TABLE IF NOT EXISTS catalog_docs (
  id ${idCol},
  user_id INTEGER NOT NULL,
  name TEXT,
  title TEXT,
  period TEXT,
  layout TEXT,
  products TEXT,
  updated_at TEXT
);
`;

function hashPass(pass) {
  return bcrypt.hashSync(String(pass), 10);
}
function checkPass(pass, hash) {
  return bcrypt.compareSync(String(pass), String(hash || ""));
}
function normEmail(v) {
  return String(v || "").trim().toLowerCase();
}
function emailOk(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail(v));
}
function isPro(user) {
  return !!user && (user.plan === "pro" || user.role === "admin");
}
function normalizeLayout(v) {
  const raw = String(v || "semana:3x3");
  const grade = raw.split(":")[1];
  const ok = grade === "2x2" || grade === "1x1" || grade === "3x3" ? grade : "3x3";
  return "semana:" + ok;
}
function planLimits(user) {
  if (isPro(user)) {
    return { plan: "pro", maxCatalogs: 0, maxProducts: 0 };
  }
  return { plan: "free", maxCatalogs: FREE_MAX_CATALOGS, maxProducts: FREE_MAX_PRODUCTS };
}
function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    user: row.user,
    email: row.email,
    role: row.role,
    plan: isPro(row) ? "pro" : (row.plan || "free")
  };
}
function mailReady() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}
function compactProducts(products) {
  return (Array.isArray(products) ? products : []).map(p => {
    const img = String(p.imagem || "");
    const keep = img.startsWith("http") || img.startsWith("/uploads/");
    return {
      id: p.id,
      codigo: p.codigo || "000",
      descricao: p.descricao || "",
      embalagem: p.embalagem || "",
      preco: p.preco || "",
      imagem: keep ? img : "",
      estado: p.estado || "aguardando",
      observacao: p.observacao || ""
    };
  });
}
function parseProducts(raw) {
  try { return JSON.parse(raw || "[]"); } catch (e) { return []; }
}
function docPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name || row.title || "Catalogo",
    title: row.title || "OFERTAS DA SEMANA",
    period: row.period || "",
    layout: normalizeLayout(row.layout),
    products: parseProducts(row.products),
    updated_at: row.updated_at || ""
  };
}

async function seedAdmin() {
  const existingAdmin = await db.prepare('SELECT id FROM users WHERE "user" = ? OR email = ?').get(ADMIN_USER, ADMIN_EMAIL);
  if (!existingAdmin) {
    await db.prepare('INSERT INTO users ("user",email,pass,role,plan,created_at) VALUES (?,?,?,?,?,?)').run(
      ADMIN_USER,
      ADMIN_EMAIL,
      hashPass(ADMIN_PASSWORD),
      "admin",
      "pro",
      new Date().toISOString()
    );
  } else {
    await db.prepare("UPDATE users SET role='admin', plan='pro' WHERE id=?").run(existingAdmin.id);
  }
}

async function migrateOldCatalogs() {
  try {
    const old = await db.prepare("SELECT user_id,title,period,layout,products,updated_at FROM catalogs").all();
    for (const row of old) {
      const exists = await db.prepare("SELECT id FROM catalog_docs WHERE user_id=?").get(row.user_id);
      if (!exists) {
        await db.prepare("INSERT INTO catalog_docs (user_id,name,title,period,layout,products,updated_at) VALUES (?,?,?,?,?,?,?)").run(
          row.user_id,
          row.title || "Meu catalogo",
          row.title || "OFERTAS",
          row.period || "",
          row.layout || "",
          row.products || "[]",
          row.updated_at || new Date().toISOString()
        );
      }
    }
  } catch (e) {}
}

async function initDb() {
  if (isPg) {
    const { Pool } = require("pg");
    const pool = new Pool({
      connectionString: DATABASE_URL,
      ssl: process.env.PGSSL === "0" ? false : { rejectUnauthorized: false }
    });
    db = wrapPg(pool);
  } else {
    const initSqlJs = require("sql.js");
    const SQL = await initSqlJs();
    const raw = fs.existsSync(DB_FILE) ? new SQL.Database(fs.readFileSync(DB_FILE)) : new SQL.Database();
    db = wrapSqlJs(raw);
  }
  await db.exec(SCHEMA);
  await migrateOldCatalogs();
  await seedAdmin();
}

function mailer() {
  if (!mailReady()) return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: String(process.env.SMTP_PORT || "587") === "465",
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
}

function originFrom(req) {
  if (APP_URL) return APP_URL.replace(/\/$/, "");
  const proto = req.headers["x-forwarded-proto"] || req.protocol;
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  return proto + "://" + host;
}

function cookieSecure(req) {
  if (process.env.NODE_ENV === "production") return true;
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "");
  return proto === "https";
}

const app = express();
app.set("trust proxy", 1);
app.use("/api/stripe/webhook", express.raw({ type: "application/json" }));
app.use(express.json({ limit: "12mb" }));
app.use(cookieParser(SESSION_SECRET));
app.use("/uploads", express.static(UPLOAD_DIR));

function setSession(res, token, req) {
  res.cookie("sid", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: cookieSecure(req),
    maxAge: SESSION_MS,
    path: "/"
  });
}
function clearSession(res) {
  res.clearCookie("sid", { path: "/" });
}
async function createSession(res, req, userId) {
  const token = crypto.randomBytes(24).toString("hex");
  await db.prepare("INSERT INTO sessions (token,user_id,exp) VALUES (?,?,?)").run(token, userId, Date.now() + SESSION_MS);
  setSession(res, token, req);
  return token;
}
async function getUser(req) {
  const token = req.cookies.sid;
  if (!token) return null;
  const sess = await db.prepare("SELECT user_id, exp FROM sessions WHERE token=?").get(token);
  if (!sess || Number(sess.exp) < Date.now()) {
    if (sess) await db.prepare("DELETE FROM sessions WHERE token=?").run(token);
    return null;
  }
  return await db.prepare("SELECT * FROM users WHERE id=?").get(sess.user_id);
}
async function auth(req, res, next) {
  try {
    req.user = await getUser(req);
    if (!req.user) return res.status(401).json({ error: "Nao autenticado" });
    next();
  } catch (e) {
    res.status(500).json({ error: "Erro de sessao" });
  }
}
function adminOnly(req, res, next) {
  if (!req.user || req.user.role !== "admin") return res.status(403).json({ error: "Acesso admin" });
  next();
}
async function ownedDoc(req, res) {
  const id = Number(req.params.id);
  const row = await db.prepare("SELECT * FROM catalog_docs WHERE id=? AND user_id=?").get(id, req.user.id);
  if (!row) {
    res.status(404).json({ error: "Catalogo nao encontrado." });
    return null;
  }
  return row;
}
function assertPassword(pass, res) {
  if (String(pass || "").length < MIN_PASSWORD) {
    res.status(400).json({ error: "A senha precisa ter no minimo " + MIN_PASSWORD + " caracteres." });
    return false;
  }
  return true;
}

app.get("/api/status", (req, res) => {
  res.json({ mailReady: mailReady() });
});

app.post("/api/register", async (req, res) => {
  try {
    const user = String(req.body.user || "").trim();
    const email = normEmail(req.body.email);
    const pass = String(req.body.pass || req.body.password || "");
    if (!user || !email || !pass) return res.status(400).json({ error: "Informe usuario, e-mail e senha." });
    if (/\s/.test(user)) return res.status(400).json({ error: "Usuario sem espacos." });
    if (!emailOk(email)) return res.status(400).json({ error: "E-mail invalido." });
    if (!assertPassword(pass, res)) return;
    const exists = await db.prepare('SELECT id FROM users WHERE lower("user")=? OR email=?').get(user.toLowerCase(), email);
    if (exists) return res.status(409).json({ error: "Usuario ou e-mail ja cadastrado." });
    const info = await db.prepare('INSERT INTO users ("user",email,pass,role,plan,created_at) VALUES (?,?,?,?,?,?)').run(
      user, email, hashPass(pass), "user", "free", new Date().toISOString()
    );
    await createSession(res, req, info.lastInsertRowid);
    const row = await db.prepare("SELECT * FROM users WHERE id=?").get(info.lastInsertRowid);
    res.json({ user: publicUser(row), limits: planLimits(row) });
  } catch (e) {
    res.status(500).json({ error: "Falha ao cadastrar." });
  }
});

app.post("/api/login", async (req, res) => {
  const login = String(req.body.login || req.body.user || "").trim().toLowerCase();
  const pass = String(req.body.pass || req.body.password || "");
  const row = await db.prepare('SELECT * FROM users WHERE lower("user")=? OR email=?').get(login, login);
  if (!row || !checkPass(pass, row.pass)) return res.status(401).json({ error: "Usuario, e-mail ou senha invalidos." });
  await createSession(res, req, row.id);
  res.json({ user: publicUser(row), limits: planLimits(row) });
});

app.post("/api/logout", auth, async (req, res) => {
  const token = req.cookies.sid;
  if (token) await db.prepare("DELETE FROM sessions WHERE token=?").run(token);
  clearSession(res);
  res.json({ ok: true });
});

app.get("/api/me", auth, (req, res) => {
  res.json({
    user: publicUser(req.user),
    billingReady: Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PRICE_ID),
    mailReady: mailReady(),
    limits: planLimits(req.user)
  });
});

app.post("/api/password", auth, async (req, res) => {
  const atual = String(req.body.atual || "");
  const nova = String(req.body.nova || "");
  if (!checkPass(atual, req.user.pass)) return res.status(400).json({ error: "Senha atual incorreta." });
  if (!assertPassword(nova, res)) return;
  await db.prepare("UPDATE users SET pass=? WHERE id=?").run(hashPass(nova), req.user.id);
  await db.prepare("DELETE FROM sessions WHERE user_id=?").run(req.user.id);
  await createSession(res, req, req.user.id);
  res.json({ ok: true });
});

app.post("/api/forgot", async (req, res) => {
  const email = normEmail(req.body.email);
  if (!emailOk(email)) return res.status(400).json({ error: "Informe um e-mail valido." });
  if (!mailReady()) {
    return res.json({
      ok: true,
      mailReady: false,
      message: "O envio de e-mail ainda nao foi configurado. Peca ao administrador para redefinir sua senha."
    });
  }
  const row = await db.prepare("SELECT * FROM users WHERE email=?").get(email);
  if (row) {
    const token = crypto.randomBytes(18).toString("hex");
    await db.prepare("INSERT INTO resets (token,user_id,exp) VALUES (?,?,?)").run(token, row.id, Date.now() + 36e5);
    const link = originFrom(req) + "/#reset=" + token;
    const transport = mailer();
    try {
      await transport.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: email,
        subject: "Redefinicao de senha - Catalogo Ofertas",
        text: "Use este link para redefinir sua senha:\n\n" + link + "\n\nO link expira em 1 hora."
      });
    } catch (e) {
      console.error("Falha ao enviar e-mail de recuperacao:", e.message || e);
      return res.status(500).json({ error: "Nao foi possivel enviar o e-mail. Verifique SMTP_HOST, SMTP_USER e SMTP_PASS." });
    }
  }
  res.json({ ok: true, mailReady: true, message: "Se o e-mail estiver cadastrado, o link de renovacao foi enviado." });
});

app.post("/api/reset", async (req, res) => {
  const token = String(req.body.token || "");
  const nova = String(req.body.pass || req.body.nova || "");
  const item = await db.prepare("SELECT * FROM resets WHERE token=?").get(token);
  if (!item || Number(item.exp) < Date.now()) return res.status(400).json({ error: "Link invalido ou expirado." });
  if (!assertPassword(nova, res)) return;
  await db.prepare("UPDATE users SET pass=? WHERE id=?").run(hashPass(nova), item.user_id);
  await db.prepare("DELETE FROM resets WHERE token=?").run(token);
  await db.prepare("DELETE FROM sessions WHERE user_id=?").run(item.user_id);
  res.json({ ok: true });
});

app.get("/api/users", auth, adminOnly, async (req, res) => {
  const rows = await db.prepare('SELECT id,"user",email,role,plan,created_at FROM users ORDER BY id').all();
  res.json({ users: rows });
});

app.post("/api/users", auth, adminOnly, async (req, res) => {
  const user = String(req.body.user || "").trim();
  const email = normEmail(req.body.email);
  const pass = String(req.body.pass || "");
  const plan = req.body.plan === "pro" ? "pro" : "free";
  if (!user || !email || !pass) return res.status(400).json({ error: "Informe usuario, e-mail e senha." });
  if (!emailOk(email)) return res.status(400).json({ error: "E-mail invalido." });
  if (!assertPassword(pass, res)) return;
  const exists = await db.prepare('SELECT id FROM users WHERE lower("user")=? OR email=?').get(user.toLowerCase(), email);
  if (exists) return res.status(409).json({ error: "Usuario ou e-mail ja cadastrado." });
  await db.prepare('INSERT INTO users ("user",email,pass,role,plan,created_at) VALUES (?,?,?,?,?,?)').run(
    user, email, hashPass(pass), "user", plan, new Date().toISOString()
  );
  res.json({ ok: true });
});

app.post("/api/users/:id/plan", auth, adminOnly, async (req, res) => {
  const id = Number(req.params.id);
  const plan = req.body.plan === "pro" ? "pro" : "free";
  const row = await db.prepare("SELECT * FROM users WHERE id=?").get(id);
  if (!row) return res.status(404).json({ error: "Usuario nao encontrado." });
  if (row.role === "admin") return res.status(400).json({ error: "O admin permanece no plano Pro." });
  await db.prepare("UPDATE users SET plan=? WHERE id=?").run(plan, id);
  res.json({ ok: true, plan });
});

app.post("/api/users/:id/password", auth, adminOnly, async (req, res) => {
  const id = Number(req.params.id);
  const nova = String(req.body.nova || req.body.pass || "");
  if (!assertPassword(nova, res)) return;
  const row = await db.prepare("SELECT * FROM users WHERE id=?").get(id);
  if (!row) return res.status(404).json({ error: "Usuario nao encontrado." });
  await db.prepare("UPDATE users SET pass=? WHERE id=?").run(hashPass(nova), id);
  await db.prepare("DELETE FROM sessions WHERE user_id=?").run(id);
  res.json({ ok: true });
});

app.delete("/api/users/:id", auth, adminOnly, async (req, res) => {
  const id = Number(req.params.id);
  const row = await db.prepare("SELECT * FROM users WHERE id=?").get(id);
  if (!row) return res.status(404).json({ error: "Usuario nao encontrado." });
  if (row.role === "admin") return res.status(400).json({ error: "Admin nao pode ser removido." });
  await db.prepare("DELETE FROM sessions WHERE user_id=?").run(id);
  await db.prepare("DELETE FROM catalog_docs WHERE user_id=?").run(id);
  await db.prepare("DELETE FROM resets WHERE user_id=?").run(id);
  await db.prepare("DELETE FROM users WHERE id=?").run(id);
  res.json({ ok: true });
});

app.get("/api/catalogs", auth, async (req, res) => {
  const rows = await db.prepare("SELECT id,name,title,period,layout,updated_at FROM catalog_docs WHERE user_id=? ORDER BY id").all(req.user.id);
  res.json({
    catalogs: rows.map(r => ({ id: r.id, name: r.name || r.title || "Catalogo", title: r.title, period: r.period, layout: r.layout, updated_at: r.updated_at })),
    limits: planLimits(req.user)
  });
});

app.post("/api/catalogs", auth, async (req, res) => {
  const limits = planLimits(req.user);
  if (limits.maxCatalogs) {
    const count = await db.prepare("SELECT COUNT(*) AS n FROM catalog_docs WHERE user_id=?").get(req.user.id);
    if (Number(count && count.n) >= limits.maxCatalogs) {
      return res.status(403).json({ error: "Plano gratuito permite 1 catalogo. Assine o Pro para criar mais." });
    }
  }
  const productsArr = compactProducts(req.body.products || []);
  if (limits.maxProducts && productsArr.length > limits.maxProducts) {
    return res.status(403).json({ error: "Plano gratuito permite ate " + limits.maxProducts + " produtos. Assine o Pro." });
  }
  const name = String(req.body.name || "Novo catalogo").trim() || "Novo catalogo";
  const title = String(req.body.title || "OFERTAS DA SEMANA");
  const period = String(req.body.period || "");
  const layout = normalizeLayout(req.body.layout);
  const products = JSON.stringify(productsArr);
  const info = await db.prepare("INSERT INTO catalog_docs (user_id,name,title,period,layout,products,updated_at) VALUES (?,?,?,?,?,?,?)").run(
    req.user.id, name, title, period, layout, products, new Date().toISOString()
  );
  const row = await db.prepare("SELECT * FROM catalog_docs WHERE id=?").get(info.lastInsertRowid);
  res.json(docPublic(row));
});

app.post("/api/catalogs/:id/duplicate", auth, async (req, res) => {
  const limits = planLimits(req.user);
  if (limits.maxCatalogs) {
    const count = await db.prepare("SELECT COUNT(*) AS n FROM catalog_docs WHERE user_id=?").get(req.user.id);
    if (Number(count && count.n) >= limits.maxCatalogs) {
      return res.status(403).json({ error: "Plano gratuito permite 1 catalogo. Assine o Pro para duplicar." });
    }
  }
  const src = await ownedDoc(req, res);
  if (!src) return;
  const info = await db.prepare("INSERT INTO catalog_docs (user_id,name,title,period,layout,products,updated_at) VALUES (?,?,?,?,?,?,?)").run(
    req.user.id,
    (src.name || src.title || "Catalogo") + " (copia)",
    src.title,
    src.period,
    src.layout,
    src.products,
    new Date().toISOString()
  );
  const row = await db.prepare("SELECT * FROM catalog_docs WHERE id=?").get(info.lastInsertRowid);
  res.json(docPublic(row));
});

app.get("/api/catalogs/:id", auth, async (req, res) => {
  const row = await ownedDoc(req, res);
  if (!row) return;
  res.json(docPublic(row));
});

app.put("/api/catalogs/:id", auth, async (req, res) => {
  const row = await ownedDoc(req, res);
  if (!row) return;
  const limits = planLimits(req.user);
  const productsArr = compactProducts(req.body.products);
  if (limits.maxProducts && productsArr.length > limits.maxProducts) {
    return res.status(403).json({ error: "Plano gratuito permite ate " + limits.maxProducts + " produtos. Assine o Pro." });
  }
  const name = String(req.body.name || row.name || row.title || "Catalogo");
  const title = String(req.body.title || "OFERTAS DA SEMANA");
  const period = String(req.body.period || "");
  const layout = normalizeLayout(req.body.layout);
  const products = JSON.stringify(productsArr);
  await db.prepare("UPDATE catalog_docs SET name=?, title=?, period=?, layout=?, products=?, updated_at=? WHERE id=?").run(
    name, title, period, layout, products, new Date().toISOString(), row.id
  );
  res.json({ ok: true });
});

app.delete("/api/catalogs/:id", auth, async (req, res) => {
  const row = await ownedDoc(req, res);
  if (!row) return;
  const count = await db.prepare("SELECT COUNT(*) AS n FROM catalog_docs WHERE user_id=?").get(req.user.id);
  if (Number(count && count.n) <= 1) return res.status(400).json({ error: "Mantenha pelo menos um catalogo." });
  await db.prepare("DELETE FROM catalog_docs WHERE id=?").run(row.id);
  res.json({ ok: true });
});

app.get("/api/catalog", auth, async (req, res) => {
  let row = await db.prepare("SELECT * FROM catalog_docs WHERE user_id=? ORDER BY id LIMIT 1").get(req.user.id);
  if (!row) {
    const info = await db.prepare("INSERT INTO catalog_docs (user_id,name,title,period,layout,products,updated_at) VALUES (?,?,?,?,?,?,?)").run(
      req.user.id, "Meu catalogo", "OFERTAS DA SEMANA", "", "semana:3x3", "[]", new Date().toISOString()
    );
    row = await db.prepare("SELECT * FROM catalog_docs WHERE id=?").get(info.lastInsertRowid);
  }
  res.json(docPublic(row));
});

app.put("/api/catalog", auth, async (req, res) => {
  let row = await db.prepare("SELECT * FROM catalog_docs WHERE user_id=? ORDER BY id LIMIT 1").get(req.user.id);
  const limits = planLimits(req.user);
  const productsArr = compactProducts(req.body.products);
  if (limits.maxProducts && productsArr.length > limits.maxProducts) {
    return res.status(403).json({ error: "Plano gratuito permite ate " + limits.maxProducts + " produtos. Assine o Pro." });
  }
  const name = String(req.body.name || (row && row.name) || req.body.title || "Meu catalogo");
  const title = String(req.body.title || "OFERTAS DA SEMANA");
  const period = String(req.body.period || "");
  const layout = normalizeLayout(req.body.layout);
  const products = JSON.stringify(productsArr);
  if (!row) {
    await db.prepare("INSERT INTO catalog_docs (user_id,name,title,period,layout,products,updated_at) VALUES (?,?,?,?,?,?,?)").run(
      req.user.id, name, title, period, layout, products, new Date().toISOString()
    );
  } else {
    await db.prepare("UPDATE catalog_docs SET name=?, title=?, period=?, layout=?, products=?, updated_at=? WHERE id=?").run(
      name, title, period, layout, products, new Date().toISOString(), row.id
    );
  }
  res.json({ ok: true });
});

function saveImageBuffer(buf, ext) {
  const name = Date.now() + "-" + crypto.randomBytes(6).toString("hex") + "." + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return "/uploads/" + name;
}

app.post("/api/upload", auth, (req, res) => {
  try {
    const dataUrl = String(req.body.image || req.body.dataUrl || "");
    const m = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,(.+)$/i);
    if (!m) return res.status(400).json({ error: "Imagem invalida." });
    const ext = m[1].toLowerCase().includes("png") ? "png" : m[1].toLowerCase().includes("webp") ? "webp" : "jpg";
    const buf = Buffer.from(m[2], "base64");
    if (buf.length > 6 * 1024 * 1024) return res.status(400).json({ error: "Imagem muito grande." });
    res.json({ url: saveImageBuffer(buf, ext) });
  } catch (e) {
    res.status(400).json({ error: "Falha ao salvar imagem." });
  }
});

function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 12000);
  return fetch(url, Object.assign({ signal: ctrl.signal, redirect: "follow" }, opts || {})).finally(() => clearTimeout(t));
}

const IMG_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

function normalizarResultados(itens) {
  return (itens || []).map(item => ({
    url: item.url,
    thumb: item.thumb || item.url,
    title: item.title || ""
  })).filter(item => item.url && /^https?:/i.test(item.url));
}

async function searchBing(query) {
  const headers = {
    "User-Agent": IMG_UA,
    Accept: "text/html,application/xhtml+xml",
    "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8"
  };
  const url = "https://www.bing.com/images/async?q=" + encodeURIComponent(query) + "&first=0&count=35&mmasync=1";
  const r = await fetchWithTimeout(url, { headers }, 10000);
  if (!r.ok) return [];
  const html = await r.text();
  const out = [];
  for (const m of html.matchAll(/\bm="(\{[^"]*\})"/g)) {
    const raw = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    let o;
    try { o = JSON.parse(raw); } catch (e) { continue; }
    const full = o.murl || o.mediaurl || "";
    const thumb = o.turl || full;
    if (full) out.push({ url: full, thumb, title: o.t || "" });
  }
  return normalizarResultados(out);
}

async function searchBingComRetry(query) {
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    try {
      const r = await searchBing(query);
      if (r.length) return r;
    } catch (e) {}
    await new Promise(res => setTimeout(res, 400 * (tentativa + 1)));
  }
  return [];
}

async function searchDuckDuckGo(query) {
  const headers = {
    "User-Agent": IMG_UA,
    Accept: "text/html,application/json",
    "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8"
  };
  const home = await fetchWithTimeout("https://duckduckgo.com/?q=" + encodeURIComponent(query) + "&iax=images&ia=images", { headers }, 10000);
  const html = await home.text();
  const vqd = (html.match(/vqd=['"]([^'"]+)['"]/) || html.match(/vqd=([\d-]+)/) || [])[1];
  if (!vqd) return [];
  const api = "https://duckduckgo.com/i.js?l=br-pt&o=json&q=" + encodeURIComponent(query) + "&vqd=" + encodeURIComponent(vqd) + "&f=,,,,,&p=1";
  const r = await fetchWithTimeout(api, { headers: Object.assign({}, headers, { Referer: "https://duckduckgo.com/", Accept: "application/json" }) }, 10000);
  if (!r.ok) return [];
  const data = await r.json().catch(() => null);
  if (!data || data.challenge) return [];
  return normalizarResultados((data.results || []).map(item => ({
    url: item.image,
    thumb: item.thumbnail,
    title: item.title
  })));
}

const IMG_PROVIDERS = [searchBingComRetry, searchDuckDuckGo];
const IMG_STOP = new Set(["DE", "DA", "DO", "DAS", "DOS", "COM", "SEM", "PARA", "EM", "E", "UN", "UND", "ML", "G", "KG", "LT", "L", "TIPO", "NUMERO", "NO", "NA"]);
const imgCache = new Map();
const IMG_CACHE_MS = 10 * 60 * 1000;

function termosBusca(q) {
  return (String(q || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().match(/[A-Z0-9]+/g) || [])
    .filter(x => x.length > 1 && !IMG_STOP.has(x));
}
function relevancia(titulo, termos) {
  if (!termos.length) return 0;
  const t = String(titulo || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  let hit = 0;
  for (const termo of termos) if (t.includes(termo)) hit++;
  return hit / termos.length;
}

app.post("/api/search-images", auth, async (req, res) => {
  const q = String(req.body.q || req.body.query || "").trim();
  if (q.length < 2) return res.status(400).json({ error: "Informe o nome do produto." });
  const chave = q.toLowerCase();
  const cached = imgCache.get(chave);
  if (cached && Date.now() - cached.em < IMG_CACHE_MS) {
    return res.json({ images: cached.images });
  }
  const termos = termosBusca(q);
  const vistos = new Set();
  const relevantes = [];
  const genericas = [];
  const falhas = [];
  for (const provider of IMG_PROVIDERS) {
    if (relevantes.length >= 12) break;
    try {
      const images = await provider(q);
      for (const img of images) {
        if (vistos.has(img.url)) continue;
        vistos.add(img.url);
        const score = relevancia(img.title, termos);
        if (score >= 0.5) relevantes.push({ img, score });
        else genericas.push({ img, score });
      }
    } catch (e) {
      falhas.push(provider.name + ": " + (e.message || e));
    }
  }
  if (!relevantes.length && !genericas.length && falhas.length === IMG_PROVIDERS.length) {
    return res.status(502).json({ error: "Falha ao buscar imagens. Tente novamente em instantes." });
  }
  relevantes.sort((a, b) => b.score - a.score);
  const uniq = relevantes.slice(0, 12).map(x => x.img);
  imgCache.set(chave, { images: uniq, em: Date.now() });
  if (imgCache.size > 200) {
    const agora = Date.now();
    for (const [k, v] of imgCache) if (agora - v.em > IMG_CACHE_MS) imgCache.delete(k);
  }
  res.json({ images: uniq });
});

app.get("/api/thumb", async (req, res) => {
  try {
    const src = String(req.query.url || "").trim();
    let parsed;
    try { parsed = new URL(src); } catch (e) { return res.status(400).end(); }
    if (!/^https?:$/i.test(parsed.protocol)) return res.status(400).end();
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host.endsWith(".local") || host === "127.0.0.1" || host === "::1") {
      return res.status(400).end();
    }
    const r = await fetchWithTimeout(src, {
      headers: {
        Accept: "image/*,*/*;q=0.8",
        "User-Agent": IMG_UA,
        "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8"
      }
    }, 12000);
    if (!r.ok) return res.status(400).end();
    const ctype = String(r.headers.get("content-type") || "").toLowerCase();
    if (ctype && !ctype.startsWith("image/") && !ctype.includes("octet-stream")) {
      return res.status(400).end();
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length || buf.length > 8 * 1024 * 1024) return res.status(400).end();
    res.set("Content-Type", ctype || "image/jpeg");
    res.set("Cache-Control", "public, max-age=86400");
    res.set("Access-Control-Allow-Origin", "*");
    res.end(buf);
  } catch (e) {
    res.status(400).end();
  }
});

app.post("/api/fetch-image", auth, async (req, res) => {
  try {
    const src = String(req.body.url || "").trim();
    let parsed;
    try { parsed = new URL(src); } catch (e) { return res.status(400).json({ error: "URL invalida." }); }
    if (!/^https?:$/i.test(parsed.protocol)) return res.status(400).json({ error: "URL invalida." });
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host.endsWith(".local") || host === "127.0.0.1" || host === "::1") {
      return res.status(400).json({ error: "URL nao permitida." });
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 12000);
    const r = await fetch(src, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: { Accept: "image/*,*/*;q=0.8", "User-Agent": "CatalogoOfertas/1.0" }
    });
    clearTimeout(t);
    if (!r.ok) return res.status(400).json({ error: "Nao foi possivel baixar a imagem." });
    const ctype = String(r.headers.get("content-type") || "").toLowerCase();
    if (ctype && !ctype.startsWith("image/") && !ctype.includes("octet-stream")) {
      return res.status(400).json({ error: "Arquivo nao e imagem." });
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length || buf.length > 6 * 1024 * 1024) return res.status(400).json({ error: "Imagem invalida ou muito grande." });
    let ext = "jpg";
    if (ctype.includes("png") || src.toLowerCase().includes(".png")) ext = "png";
    else if (ctype.includes("webp") || src.toLowerCase().includes(".webp")) ext = "webp";
    else if (ctype.includes("jpeg") || ctype.includes("jpg")) ext = "jpg";
    res.json({ url: saveImageBuffer(buf, ext) });
  } catch (e) {
    res.status(400).json({ error: "Falha ao copiar imagem." });
  }
});

app.post("/api/checkout", auth, async (req, res) => {
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_PRICE_ID) {
    return res.status(400).json({
      error: "Pagamento ainda nao configurado. Defina STRIPE_SECRET_KEY e STRIPE_PRICE_ID no Render."
    });
  }
  const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
  const origin = originFrom(req);
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer_email: req.user.email,
    client_reference_id: String(req.user.id),
    line_items: [{ price: process.env.STRIPE_PRICE_ID, quantity: 1 }],
    success_url: origin + "/?paid=1",
    cancel_url: origin + "/?canceled=1",
    metadata: { userId: String(req.user.id) }
  });
  res.json({ url: session.url });
});

app.post("/api/stripe/webhook", async (req, res) => {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const whsec = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripeKey || !whsec) return res.status(400).send("webhook nao configurado");
  const stripe = require("stripe")(stripeKey);
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], whsec);
  } catch (err) {
    return res.status(400).send("assinatura invalida");
  }
  if (event.type === "checkout.session.completed") {
    const sess = event.data.object;
    const userId = Number(sess.client_reference_id || (sess.metadata && sess.metadata.userId) || 0);
    if (userId) {
      await db.prepare("UPDATE users SET plan='pro', stripe_customer=?, stripe_subscription=? WHERE id=?").run(
        sess.customer || null,
        sess.subscription || null,
        userId
      );
    }
  }
  if (event.type === "customer.subscription.deleted") {
    const sub = event.data.object;
    await db.prepare("UPDATE users SET plan='free' WHERE stripe_subscription=?").run(sub.id);
  }
  res.json({ received: true });
});

app.use(express.static(__dirname, { extensions: ["html"] }));
app.get("*", (req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "Nao encontrado" });
  res.sendFile(path.join(__dirname, "index.html"));
});

initDb().then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log("Listening on port " + PORT);
  });
}).catch(err => {
  console.error(err);
  process.exit(1);
});
