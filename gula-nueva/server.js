const express  = require('express');
const http     = require('http');
const WebSocket = require('ws');
const path     = require('path');
const fs       = require('fs');
const initSqlJs = require('sql.js');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app    = express();
const server = http.createServer(app);
const wss    = new WebSocket.Server({ server });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const DB_PATH = path.join(__dirname, 'finanzas.db');
let db;

// ── GEMINI ────────────────────────────────────────────────────────────────────
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
let geminiModel = null;
if (GEMINI_KEY) {
  const genAI = new GoogleGenerativeAI(GEMINI_KEY);
  geminiModel = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });
}

// ── DB HELPERS ────────────────────────────────────────────────────────────────
function saveDB() {
  fs.writeFileSync(DB_PATH, Buffer.from(db.export()));
}

function query(sql, params = []) {
  try {
    const res = db.exec(sql, params);
    if (!res.length) return [];
    return res[0].values.map(r =>
      Object.fromEntries(res[0].columns.map((c, i) => [c, r[i]]))
    );
  } catch { return []; }
}

function queryOne(sql, params = []) {
  const rows = query(sql, params);
  return rows[0] || null;
}

function run(sql, params = []) {
  db.run(sql, params);
}

function todayStr() {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,'0')}-${String(n.getDate()).padStart(2,'0')}`;
}

function lunesDe(fecha) {
  const d = new Date(fecha + 'T12:00:00');
  const dia = d.getDay();
  d.setDate(d.getDate() - (dia === 0 ? 6 : dia - 1));
  return d.toISOString().slice(0, 10);
}

function domingoDe(lunes) {
  const d = new Date(lunes + 'T12:00:00');
  d.setDate(d.getDate() + 6);
  return d.toISOString().slice(0, 10);
}

function broadcast(data) {
  const msg = JSON.stringify(data);
  wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(msg); });
}

// ── SEMANA ────────────────────────────────────────────────────────────────────
function getSemanaActiva() {
  return queryOne("SELECT * FROM semanas WHERE abierta=1 ORDER BY id DESC LIMIT 1");
}

function calcResumen(desde, hasta) {
  const c = queryOne(
    `SELECT COALESCE(SUM(total_caja),0) caja,
            COALESCE(SUM(total_gastos),0) gastos,
            COALESCE(SUM(total_sueldos),0) sueldos,
            COALESCE(SUM(ganancia_neta),0) ganancia,
            COUNT(*) jornadas,
            COALESCE(SUM(burgas_vendidas),0) burgas
     FROM cierres WHERE cerrado=1 AND fecha>=? AND fecha<=?`, [desde, hasta]
  );
  const gl = queryOne(
    `SELECT COALESCE(SUM(monto),0) total FROM gastos_libres WHERE fecha>=? AND fecha<=?`,
    [desde, hasta]
  );
  const cg = queryOne(
    `SELECT COALESCE(SUM(monto),0) total FROM gastos WHERE fecha>=? AND fecha<=? AND tipo='grande'`,
    [desde, hasta]
  ) || { total: 0 };
  const totalLibres = (gl?.total || 0) + (cg?.total || 0);
  return {
    desde, hasta,
    caja:       c?.caja || 0,
    gastos:     c?.gastos || 0,
    sueldos:    c?.sueldos || 0,
    ganancia:   c?.ganancia || 0,
    jornadas:   c?.jornadas || 0,
    burgas:     c?.burgas || 0,
    libres:     totalLibres,
    neto:       (c?.ganancia || 0) - totalLibres
  };
}

// ── CONTEXT FOR GEMINI ────────────────────────────────────────────────────────
function buildContexto() {
  const hoy = todayStr();
  const sem = getSemanaActiva();
  const desde = sem ? sem.desde : lunesDe(hoy);
  const hasta  = sem ? sem.hasta  : domingoDe(desde);
  const r = calcResumen(desde, hasta);

  const ultimos = query(
    `SELECT fecha, burgas_vendidas, total_caja, total_gastos, total_sueldos, ganancia_neta
     FROM cierres WHERE cerrado=1 ORDER BY fecha DESC LIMIT 10`
  );

  const topGastos = query(
    `SELECT nombre, SUM(monto) total FROM gastos WHERE fecha>=? AND fecha<=?
     GROUP BY nombre ORDER BY total DESC LIMIT 5`, [desde, hasta]
  );

  const gastoHoy = queryOne(
    `SELECT COALESCE(SUM(monto),0) total FROM gastos WHERE fecha=?`, [hoy]
  );
  const sueldoHoy = queryOne(
    `SELECT COALESCE(SUM(monto),0) total FROM sueldos WHERE fecha=?`, [hoy]
  );
  const cierreHoy = queryOne(
    `SELECT * FROM cierres WHERE fecha=?`, [hoy]
  );

  const META_BURGAS = 145;
  const BE = 54;
  const faltanBE = Math.max(0, BE - r.burgas);
  const faltanMeta = Math.max(0, META_BURGAS - r.burgas);

  return `
SEMANA ACTIVA: ${desde} al ${hasta}
Jornadas cerradas: ${r.jornadas}
Burgas vendidas: ${r.burgas} (punto equilibrio: ${BE}, meta: ${META_BURGAS})
Faltan para equilibrio: ${faltanBE} burgas
Faltan para meta $700k: ${faltanMeta} burgas
Facturación: $${r.caja.toLocaleString('es-AR')}
Gastos operativos: $${r.gastos.toLocaleString('es-AR')}
Sueldos: $${r.sueldos.toLocaleString('es-AR')}
Resultado neto semana: $${r.neto.toLocaleString('es-AR')}

HOY (${hoy}):
Gastos cargados hoy: $${(gastoHoy?.total||0).toLocaleString('es-AR')}
Sueldos cargados hoy: $${(sueldoHoy?.total||0).toLocaleString('es-AR')}
${cierreHoy ? `Jornada cerrada: ${cierreHoy.burgas_vendidas} burgas, caja $${cierreHoy.total_caja.toLocaleString('es-AR')}, ganancia $${cierreHoy.ganancia_neta.toLocaleString('es-AR')}` : 'Jornada abierta (sin cerrar todavía)'}

ÚLTIMAS JORNADAS:
${ultimos.map(u => `${u.fecha}: ${u.burgas_vendidas} brg, caja $${u.total_caja.toLocaleString('es-AR')}, ganancia $${u.ganancia_neta.toLocaleString('es-AR')}`).join('\n')}

PRINCIPALES GASTOS DE LA SEMANA:
${topGastos.map(g => `${g.nombre}: $${g.total.toLocaleString('es-AR')}`).join('\n')}
`;
}

// ── INIT DB ───────────────────────────────────────────────────────────────────
async function initDB() {
  const SQL = await initSqlJs();
  if (fs.existsSync(DB_PATH)) {
    db = new SQL.Database(fs.readFileSync(DB_PATH));
  } else {
    db = new SQL.Database();
  }

  run(`CREATE TABLE IF NOT EXISTS gastos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fecha TEXT NOT NULL, nombre TEXT NOT NULL, monto REAL NOT NULL,
    categoria TEXT DEFAULT 'general', tipo TEXT DEFAULT 'operativo',
    created_at TEXT DEFAULT (datetime('now','localtime')))`);

  run(`CREATE TABLE IF NOT EXISTS cierres (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fecha TEXT NOT NULL UNIQUE,
    burgas_vendidas INTEGER DEFAULT 0, total_caja REAL DEFAULT 0,
    total_gastos REAL DEFAULT 0, total_sueldos REAL DEFAULT 0,
    ganancia_neta REAL DEFAULT 0, cerrado INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')))`);

  run(`CREATE TABLE IF NOT EXISTS sueldos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fecha TEXT NOT NULL, trabajador TEXT NOT NULL,
    rol TEXT NOT NULL, monto REAL NOT NULL)`);

  run(`CREATE TABLE IF NOT EXISTS trabajadores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT NOT NULL, rol TEXT NOT NULL, activo INTEGER DEFAULT 1)`);

  run(`CREATE TABLE IF NOT EXISTS gastos_libres (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fecha TEXT NOT NULL, nombre TEXT NOT NULL,
    monto REAL NOT NULL, categoria TEXT DEFAULT 'varios',
    created_at TEXT DEFAULT (datetime('now','localtime')))`);

  run(`CREATE TABLE IF NOT EXISTS semanas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    desde TEXT NOT NULL UNIQUE, hasta TEXT NOT NULL,
    abierta INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now','localtime')))`);

  run(`CREATE TABLE IF NOT EXISTS metas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    burgas_semana INTEGER DEFAULT 145,
    retiro_semanal REAL DEFAULT 200000,
    fondo_objetivo REAL DEFAULT 250000,
    fondo_actual REAL DEFAULT 0,
    updated_at TEXT DEFAULT (datetime('now','localtime')))`);

  const meta = queryOne("SELECT COUNT(*) cnt FROM metas");
  if (!meta || meta.cnt === 0) {
    run("INSERT INTO metas (burgas_semana, retiro_semanal, fondo_objetivo, fondo_actual) VALUES (145, 200000, 250000, 0)");
  }

  const tw = queryOne("SELECT COUNT(*) cnt FROM trabajadores");
  if (!tw || tw.cnt === 0) {
    run("INSERT INTO trabajadores (nombre,rol) VALUES ('Agus','delivery')");
    run("INSERT INTO trabajadores (nombre,rol) VALUES ('Diego','delivery')");
    run("INSERT INTO trabajadores (nombre,rol) VALUES ('Rafa','pedidos')");
  }

  saveDB();
  console.log('✅ DB lista');
}

// ── WEBSOCKET ─────────────────────────────────────────────────────────────────
wss.on('connection', ws => {
  const sem = getSemanaActiva();
  const hoy = todayStr();
  const desde = sem ? sem.desde : lunesDe(hoy);
  const hasta  = sem ? sem.hasta  : domingoDe(desde);
  ws.send(JSON.stringify({ type: 'init', resumen: calcResumen(desde, hasta), semana: sem }));
});

// ── API: DASHBOARD ────────────────────────────────────────────────────────────
app.get('/api/dashboard', (req, res) => {
  const hoy = todayStr();
  const sem = getSemanaActiva();
  const desde = sem ? sem.desde : lunesDe(hoy);
  const hasta  = sem ? sem.hasta  : domingoDe(desde);
  const resumen = calcResumen(desde, hasta);
  const meta    = queryOne("SELECT * FROM metas ORDER BY id DESC LIMIT 1");
  const cierreHoy = queryOne("SELECT * FROM cierres WHERE fecha=?", [hoy]);
  const gastosHoy = query("SELECT * FROM gastos WHERE fecha=? ORDER BY id DESC", [hoy]);
  const sueldosHoy = query("SELECT * FROM sueldos WHERE fecha=? ORDER BY id", [hoy]);
  const ultimos = query("SELECT * FROM cierres WHERE cerrado=1 ORDER BY fecha DESC LIMIT 7");
  const trabajadores = query("SELECT * FROM trabajadores WHERE activo=1 ORDER BY id");

  const META_BURGAS = meta?.burgas_semana || 145;
  const BE = 54;
  const pctMeta = Math.min(100, Math.round((resumen.burgas / META_BURGAS) * 100));
  const pctBE   = Math.min(100, Math.round((resumen.burgas / BE) * 100));

  // Alerts
  const alertas = [];
  const diaSemana = new Date().getDay(); // 0=dom, 4=jue, 5=vie
  if (diaSemana === 4 && resumen.burgas < 30) {
    alertas.push({ tipo: 'warn', msg: 'Mañana llegan las papas (~$124k). Asegurate de tener esa plata disponible.' });
  }
  if (diaSemana === 5 && resumen.burgas < 50) {
    alertas.push({ tipo: 'warn', msg: 'Hoy llega el cheddar (~$125k). Revisá la caja antes de pagar.' });
  }
  if (resumen.burgas < BE && resumen.jornadas >= 3) {
    alertas.push({ tipo: 'danger', msg: `Van ${resumen.burgas} burgas. Necesitás ${BE - resumen.burgas} más para cubrir costos fijos.` });
  }
  if (resumen.burgas >= META_BURGAS) {
    alertas.push({ tipo: 'ok', msg: `¡Meta de la semana alcanzada! (${resumen.burgas}/${META_BURGAS} burgas) 🎉` });
  }

  res.json({
    resumen, meta, cierreHoy, gastosHoy, sueldosHoy,
    ultimos, trabajadores, alertas, pctMeta, pctBE,
    semana: sem, hoy, META_BURGAS, BE
  });
});

// ── API: SEMANA ───────────────────────────────────────────────────────────────
app.get('/api/semana', (req, res) => res.json(getSemanaActiva()));

app.post('/api/semana/abrir', (req, res) => {
  const hoy  = todayStr();
  const desde = lunesDe(hoy);
  const hasta  = domingoDe(desde);
  run("UPDATE semanas SET abierta=0");
  run("INSERT OR REPLACE INTO semanas (desde,hasta,abierta) VALUES (?,?,1)", [desde, hasta]);
  saveDB();
  broadcast({ type: 'update' });
  res.json({ ok: true });
});

app.post('/api/semana/cerrar', (req, res) => {
  run("UPDATE semanas SET abierta=0");
  saveDB();
  broadcast({ type: 'update' });
  res.json({ ok: true });
});

// ── API: GASTOS ───────────────────────────────────────────────────────────────
app.get('/api/gastos', (req, res) => {
  const fecha = req.query.fecha || todayStr();
  res.json(query("SELECT * FROM gastos WHERE fecha=? ORDER BY id DESC", [fecha]));
});

app.post('/api/gastos', (req, res) => {
  const { nombre, monto, categoria, tipo, fecha } = req.body;
  if (!nombre || !monto) return res.status(400).json({ error: 'Faltan datos' });
  const f = fecha || todayStr();
  run("INSERT INTO gastos (fecha,nombre,monto,categoria,tipo) VALUES (?,?,?,?,?)",
    [f, nombre, parseFloat(monto), categoria || 'general', tipo || 'operativo']);
  saveDB();
  broadcast({ type: 'update' });
  res.json({ ok: true });
});

app.delete('/api/gastos/:id', (req, res) => {
  run("DELETE FROM gastos WHERE id=?", [req.params.id]);
  saveDB();
  broadcast({ type: 'update' });
  res.json({ ok: true });
});

// ── API: SUELDOS ──────────────────────────────────────────────────────────────
app.get('/api/sueldos', (req, res) => {
  const fecha = req.query.fecha || todayStr();
  res.json(query("SELECT * FROM sueldos WHERE fecha=? ORDER BY id", [fecha]));
});

app.post('/api/sueldos', (req, res) => {
  const { trabajador_id, monto, fecha } = req.body;
  const f = fecha || todayStr();
  const tw = queryOne("SELECT * FROM trabajadores WHERE id=?", [trabajador_id]);
  if (!tw) return res.status(404).json({ error: 'No encontrado' });
  run("DELETE FROM sueldos WHERE fecha=? AND trabajador=?", [f, tw.nombre]);
  run("INSERT INTO sueldos (fecha,trabajador,rol,monto) VALUES (?,?,?,?)",
    [f, tw.nombre, tw.rol, parseFloat(monto)]);
  saveDB();
  broadcast({ type: 'update' });
  res.json({ ok: true });
});

// ── API: CIERRE ───────────────────────────────────────────────────────────────
app.post('/api/cierre', (req, res) => {
  const { burgas_vendidas, total_caja, fecha } = req.body;
  const f = fecha || todayStr();
  const tg = queryOne("SELECT COALESCE(SUM(monto),0) total FROM gastos WHERE fecha=?", [f])?.total || 0;
  const ts = queryOne("SELECT COALESCE(SUM(monto),0) total FROM sueldos WHERE fecha=?", [f])?.total || 0;
  const gn = parseFloat(total_caja) - tg - ts;
  run(`INSERT INTO cierres (fecha,burgas_vendidas,total_caja,total_gastos,total_sueldos,ganancia_neta,cerrado)
    VALUES (?,?,?,?,?,?,1) ON CONFLICT(fecha) DO UPDATE SET
    burgas_vendidas=excluded.burgas_vendidas, total_caja=excluded.total_caja,
    total_gastos=excluded.total_gastos, total_sueldos=excluded.total_sueldos,
    ganancia_neta=excluded.ganancia_neta, cerrado=1`,
    [f, parseInt(burgas_vendidas), parseFloat(total_caja), tg, ts, gn]);
  saveDB();
  broadcast({ type: 'update' });
  res.json({ ok: true, ganancia_neta: gn, total_gastos: tg, total_sueldos: ts });
});

app.delete('/api/cierre/:fecha', (req, res) => {
  run("DELETE FROM cierres WHERE fecha=?", [req.params.fecha]);
  run("DELETE FROM gastos WHERE fecha=?", [req.params.fecha]);
  run("DELETE FROM sueldos WHERE fecha=?", [req.params.fecha]);
  saveDB();
  broadcast({ type: 'update' });
  res.json({ ok: true });
});

app.put('/api/cierre/:fecha', (req, res) => {
  const { burgas_vendidas, total_caja } = req.body;
  const f = req.params.fecha;
  const tg = queryOne("SELECT COALESCE(SUM(monto),0) total FROM gastos WHERE fecha=?", [f])?.total || 0;
  const ts = queryOne("SELECT COALESCE(SUM(monto),0) total FROM sueldos WHERE fecha=?", [f])?.total || 0;
  const gn = parseFloat(total_caja) - tg - ts;
  run("UPDATE cierres SET burgas_vendidas=?,total_caja=?,total_gastos=?,total_sueldos=?,ganancia_neta=? WHERE fecha=?",
    [parseInt(burgas_vendidas), parseFloat(total_caja), tg, ts, gn, f]);
  saveDB();
  broadcast({ type: 'update' });
  res.json({ ok: true, ganancia_neta: gn });
});

// ── API: GASTOS LIBRES ────────────────────────────────────────────────────────
app.get('/api/gastos-libres', (req, res) => {
  const { desde, hasta } = req.query;
  if (desde && hasta) {
    res.json(query("SELECT * FROM gastos_libres WHERE fecha>=? AND fecha<=? ORDER BY fecha DESC", [desde, hasta]));
  } else {
    res.json(query("SELECT * FROM gastos_libres ORDER BY fecha DESC LIMIT 30"));
  }
});

app.post('/api/gastos-libres', (req, res) => {
  const { nombre, monto, fecha, categoria } = req.body;
  run("INSERT INTO gastos_libres (fecha,nombre,monto,categoria) VALUES (?,?,?,?)",
    [fecha || todayStr(), nombre, parseFloat(monto), categoria || 'varios']);
  saveDB();
  broadcast({ type: 'update' });
  res.json({ ok: true });
});

app.delete('/api/gastos-libres/:id', (req, res) => {
  run("DELETE FROM gastos_libres WHERE id=?", [req.params.id]);
  saveDB();
  broadcast({ type: 'update' });
  res.json({ ok: true });
});

// ── API: HISTORIAL ────────────────────────────────────────────────────────────
app.get('/api/historial', (req, res) => {
  const rows = query("SELECT * FROM cierres WHERE cerrado=1 ORDER BY fecha DESC LIMIT 60");
  res.json(rows);
});

app.get('/api/resumen', (req, res) => {
  const { desde, hasta } = req.query;
  res.json(calcResumen(desde, hasta));
});

// ── API: TRABAJADORES ─────────────────────────────────────────────────────────
app.get('/api/trabajadores', (req, res) => {
  res.json(query("SELECT * FROM trabajadores WHERE activo=1 ORDER BY id"));
});

app.put('/api/trabajadores/:id', (req, res) => {
  const { nombre, rol } = req.body;
  run("UPDATE trabajadores SET nombre=?,rol=? WHERE id=?", [nombre, rol, req.params.id]);
  saveDB();
  res.json({ ok: true });
});

// ── API: METAS ────────────────────────────────────────────────────────────────
app.get('/api/metas', (req, res) => {
  res.json(queryOne("SELECT * FROM metas ORDER BY id DESC LIMIT 1"));
});

app.put('/api/metas', (req, res) => {
  const { burgas_semana, retiro_semanal, fondo_objetivo, fondo_actual } = req.body;
  run("UPDATE metas SET burgas_semana=?,retiro_semanal=?,fondo_objetivo=?,fondo_actual=?,updated_at=datetime('now','localtime')",
    [burgas_semana, retiro_semanal, fondo_objetivo, fondo_actual]);
  saveDB();
  broadcast({ type: 'update' });
  res.json({ ok: true });
});

// ── API: IA GEMINI ────────────────────────────────────────────────────────────
app.post('/api/ia', async (req, res) => {
  const { mensaje, historial = [] } = req.body;

  if (!geminiModel) {
    return res.json({ respuesta: 'La IA no está configurada. Agregá GEMINI_API_KEY en las variables de entorno de Glitch (.env).' });
  }

  const contexto = buildContexto();

  const systemPrompt = `Sos el asesor financiero de Gula, una dark kitchen de smash burgers en Curuzú Cuatiá, Corrientes, Argentina.

SOBRE EL NEGOCIO:
- Dark kitchen, solo delivery por WhatsApp
- Abiertos miércoles a domingo, 20:30 a 00:00
- 2 dueños que cocinan (no se pagan sueldo fijo todavía)
- 3 empleados: Agus y Diego (delivery), Rafa (toma pedidos)
- Hacen pan artesanal propio
- Venden smash burgers: Cheese Gula, Cheese Bacon (S/D/T), Americana (S/D/T), Americana Savage, Tradicional

ESTRUCTURA DE COSTOS SEMANAL FIJA:
- Papas simplot: ~$124.000 (llegan el jueves)
- Cheddar: ~$125.000 (llegan el viernes)
- Gas: ~$26.000
- Sueldos empleados: ~$131.000
- Restock diario mínimo: ~$100.000
- Punto de equilibrio: 54 burgas/semana
- Meta actual: 145 burgas/semana = ~$700.000 de ganancia
- Ingreso promedio por burga: ~$10.400
- Cada burga extra genera ~$6.600 de ganancia marginal

PROBLEMA DE TIMING:
Los jueves pagan papas ($124k) y los viernes pagan cheddar ($125k) ANTES de que entre la plata del finde.
Están construyendo un fondo de $250k para romper ese ciclo.
Tienen ~$600k en ahorros actualmente.

DATOS EN TIEMPO REAL:
${contexto}

Respondé siempre en español rioplatense, directo y concreto. Usá los números reales que tenés. Máximo 4-5 oraciones salvo que te pidan más detalle. Si te preguntan cuánto pueden gastar o retirar, calculalo con los datos reales de la semana.`;

  try {
    const chatHistory = historial.map(m => ({
      role: m.rol === 'usuario' ? 'user' : 'model',
      parts: [{ text: m.texto }]
    }));

    const chat = geminiModel.startChat({
      history: chatHistory,
      systemInstruction: { parts: [{ text: systemPrompt }] }
    });

    const result = await chat.sendMessage(mensaje);
    const respuesta = result.response.text();
    res.json({ respuesta });
  } catch (err) {
    console.error('Gemini error:', err.message);
    res.json({ respuesta: 'Error al consultar la IA. Verificá la API key de Gemini en las variables de entorno.' });
  }
});

// ── START ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3002;
initDB().then(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`🍔 Gula Finanzas v2 corriendo en http://localhost:${PORT}`);
    console.log(`🤖 Gemini: ${geminiModel ? 'ACTIVO' : 'SIN CONFIGURAR (agregá GEMINI_API_KEY)'}`);
  });
});
