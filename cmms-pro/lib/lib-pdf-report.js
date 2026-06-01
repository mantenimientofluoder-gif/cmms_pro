// ============================================================
//  CMMS Pro — Módulo Reportes PDF (lib/pdf-report.js)
//  Dependencia: jsPDF (cargado via CDN en el HTML)
//  CDN: <script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"></script>
//  Genera: Reporte completo de OT, reporte de alertas predictivas
// ============================================================

const PDF = window.jspdf?.jsPDF;

// ════════════════════════════════════════════════════════════
//  CONFIGURACIÓN VISUAL
// ════════════════════════════════════════════════════════════
const THEME = {
  // Colores (R,G,B)
  ink:       [12,  12,  14],
  surface:   [17,  24,  39],
  primary:   [0,   200, 255],
  green:     [16,  185, 129],
  yellow:    [245, 158, 11],
  red:       [239, 68,  68],
  muted:     [75,  94,  122],
  text:      [226, 235, 248],
  border:    [31,  45,  69],
  white:     [255, 255, 255],
  // Fuentes
  fontN: 'helvetica',
  // Márgenes
  ml: 15, mr: 195, mt: 15,
  // Ancho útil
  w:  180,
};

// ════════════════════════════════════════════════════════════
//  GENERADOR DE REPORTE DE OT
// ════════════════════════════════════════════════════════════
export async function generateOTReport(supabase, workOrderId) {
  if (!PDF) { alert('jsPDF no cargado. Agrega el CDN al HTML.'); return; }

  // ── 1. Cargar datos completos de la OT ──────────────────
  const [
    { data: wo },
    { data: exec },
    { data: responses },
    { data: readings },
    { data: alerts },
  ] = await Promise.all([
    supabase.from('work_orders').select(`
      *, assets(*, areas(name)),
      checklist_templates(name),
      creator:profiles!work_orders_created_by_fkey(full_name),
      technician:profiles!work_orders_assigned_to_fkey(full_name, phone)
    `).eq('id', workOrderId).single(),

    supabase.from('work_order_executions')
      .select('*, technician:profiles!work_order_executions_technician_id_fkey(full_name)')
      .eq('work_order_id', workOrderId)
      .order('started_at', { ascending: false })
      .limit(1).single(),

    supabase.from('checklist_responses').select(`
      *, checklist_items(description, item_type, unit, is_predictive, order_index)
    `).eq('execution_id', exec?.id ?? '').order('checklist_items(order_index)'),

    supabase.from('predictive_readings')
      .select('*')
      .eq('execution_id', exec?.id ?? '')
      .order('recorded_at'),

    supabase.from('predictive_alerts')
      .select('*')
      .eq('asset_id', wo?.asset_id ?? ''),
  ]);

  if (!wo) { alert('Orden de trabajo no encontrada'); return; }

  // ── 2. Crear documento PDF ───────────────────────────────
  const doc   = new PDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const state = { y: THEME.mt, page: 1 };

  // ── 3. PÁGINA 1: Portada + Info principal ────────────────
  drawBackground(doc);
  state.y = drawHeader(doc, wo, state.y);
  state.y = drawSectionTitle(doc, '1. INFORMACIÓN GENERAL', state.y);
  state.y = drawInfoGrid(doc, wo, exec, state.y);
  state.y = drawStatusRow(doc, wo, exec, state.y);

  // ── 4. Resumen visual de progreso ────────────────────────
  state.y = drawSectionTitle(doc, '2. RESUMEN DE EJECUCIÓN', state.y);
  state.y = drawExecutionSummary(doc, responses || [], exec, state.y);

  // ── 5. Tabla de respuestas del checklist ─────────────────
  state.y = drawSectionTitle(doc, '3. RESPUESTAS DEL CHECKLIST', state.y);
  state.y = await drawChecklistTable(doc, responses || [], state.y);

  // ── 6. Lecturas predictivas ──────────────────────────────
  if (readings && readings.length > 0) {
    state.y = checkPageBreak(doc, state.y, 60);
    state.y = drawSectionTitle(doc, '4. LECTURAS PREDICTIVAS', state.y);
    state.y = drawPredictiveTable(doc, readings, state.y);
  }

  // ── 7. Alertas generadas ─────────────────────────────────
  if (alerts && alerts.filter(a => !a.is_acknowledged).length > 0) {
    state.y = checkPageBreak(doc, state.y, 50);
    state.y = drawSectionTitle(doc, '5. ALERTAS GENERADAS', state.y);
    state.y = drawAlertsSection(doc, alerts.filter(a => !a.is_acknowledged), state.y);
  }

  // ── 8. Fotos adjuntas ────────────────────────────────────
  const photoResponses = (responses || []).filter(r => r.photo_url);
  if (photoResponses.length > 0) {
    doc.addPage();
    drawBackground(doc);
    let py = THEME.mt;
    py = drawPageHeader(doc, wo, py);
    py = drawSectionTitle(doc, `6. REGISTRO FOTOGRÁFICO (${photoResponses.length} imágenes)`, py);
    py = await drawPhotos(doc, photoResponses, py);
  }

  // ── 9. Observaciones + Firma ─────────────────────────────
  state.y = checkPageBreak(doc, state.y, 80);
  state.y = drawSectionTitle(doc, '7. OBSERVACIONES Y FIRMA', state.y);
  state.y = drawObservationsAndSignature(doc, exec, wo, state.y);

  // ── 10. Footer en todas las páginas ──────────────────────
  const totalPages = doc.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    drawFooter(doc, i, totalPages, wo);
  }

  // ── 11. Descargar ─────────────────────────────────────────
  const filename = `Reporte_${wo.code}_${new Date().toISOString().split('T')[0]}.pdf`;
  doc.save(filename);
  return filename;
}

// ════════════════════════════════════════════════════════════
//  GENERADOR DE REPORTE DE ALERTAS (para el Planner)
// ════════════════════════════════════════════════════════════
export async function generateAlertsReport(supabase, dateFrom, dateTo) {
  if (!PDF) { alert('jsPDF no cargado'); return; }

  const { data: alerts } = await supabase
    .from('predictive_alerts')
    .select('*, assets(name, code, areas(name))')
    .gte('created_at', dateFrom)
    .lte('created_at', dateTo + 'T23:59:59')
    .order('alert_type')
    .order('created_at', { ascending: false });

  const doc = new PDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  drawBackground(doc);

  let y = THEME.mt;

  // Encabezado
  doc.setFillColor(...THEME.primary);
  doc.rect(0, 0, 297, 20, 'F');
  doc.setTextColor(...THEME.ink);
  doc.setFontSize(14);
  doc.setFont(THEME.fontN, 'bold');
  doc.text('CMMS Pro — Reporte de Alertas Predictivas', 15, 13);
  doc.setFontSize(9);
  doc.setTextColor(20, 20, 40);
  doc.text(`Período: ${fmtDate(dateFrom)} — ${fmtDate(dateTo)}  ·  Generado: ${fmtDateTime(new Date())}`, 200, 13);

  y = 30;

  // KPIs
  const critical = (alerts || []).filter(a => a.alert_type === 'critical');
  const warnings = (alerts || []).filter(a => a.alert_type === 'warning');
  const acked    = (alerts || []).filter(a => a.is_acknowledged);

  drawKPIBox(doc, 15,  y, 60, 'Total Alertas',   (alerts || []).length, THEME.primary);
  drawKPIBox(doc, 80,  y, 60, 'Críticas',         critical.length,       THEME.red);
  drawKPIBox(doc, 145, y, 60, 'Advertencias',     warnings.length,       THEME.yellow);
  drawKPIBox(doc, 210, y, 60, 'Reconocidas',      acked.length,          THEME.green);
  y += 28;

  // Tabla de alertas
  y = drawSectionTitle(doc, 'DETALLE DE ALERTAS', y, true);
  const headers = ['Tipo', 'Activo', 'Código', 'Área', 'Parámetro', 'Valor', 'Umbral Máx', 'Estado', 'Fecha'];
  const colWidths = [20, 50, 25, 35, 40, 20, 25, 25, 35];
  y = drawTableHeader(doc, headers, colWidths, y, true);

  for (const alert of (alerts || [])) {
    if (y > 185) { doc.addPage(); drawBackground(doc); y = 20; y = drawTableHeader(doc, headers, colWidths, y, true); }
    const row = [
      alert.alert_type === 'critical' ? '🔴 CRÍTICO' : '🟡 AVISO',
      truncate(alert.assets?.name || '—', 22),
      alert.assets?.code || '—',
      truncate(alert.assets?.areas?.name || '—', 16),
      truncate(alert.parameter_name || '—', 18),
      String(alert.value ?? '—'),
      String(alert.threshold_max ?? '—'),
      alert.is_acknowledged ? '✓ OK' : '⚠ Activa',
      fmtDateTime(alert.created_at),
    ];
    y = drawTableRow(doc, row, colWidths, y, true, alert.alert_type === 'critical');
  }

  if (!alerts || alerts.length === 0) {
    doc.setTextColor(...THEME.green);
    doc.setFontSize(11);
    doc.text('✓ Sin alertas en el período seleccionado', 15, y + 10);
  }

  const filename = `Alertas_${dateFrom}_${dateTo}.pdf`;
  doc.save(filename);
  return filename;
}

// ════════════════════════════════════════════════════════════
//  FUNCIONES DE DIBUJO
// ════════════════════════════════════════════════════════════

function drawBackground(doc) {
  doc.setFillColor(11, 15, 25);
  doc.rect(0, 0, 210, 297, 'F');
}

function drawHeader(doc, wo, y) {
  // Banda superior con degradado simulado
  doc.setFillColor(...THEME.primary);
  doc.rect(0, 0, 210, 28, 'F');

  // Logo / nombre sistema
  doc.setFillColor(0, 0, 0);
  doc.roundedRect(12, 6, 16, 16, 2, 2, 'F');
  doc.setTextColor(0, 200, 255);
  doc.setFontSize(14);
  doc.setFont(THEME.fontN, 'bold');
  doc.text('⚙', 16, 17);

  doc.setTextColor(...THEME.ink);
  doc.setFontSize(16);
  doc.setFont(THEME.fontN, 'bold');
  doc.text('CMMS Pro', 32, 12);
  doc.setFontSize(8);
  doc.setFont(THEME.fontN, 'normal');
  doc.text('Reporte de Orden de Trabajo', 32, 18);

  // Código de OT en esquina superior derecha
  doc.setFontSize(18);
  doc.setFont(THEME.fontN, 'bold');
  doc.text(wo.code || '—', 195, 14, { align: 'right' });
  doc.setFontSize(8);
  doc.text(`Fecha: ${fmtDate(new Date())}`, 195, 21, { align: 'right' });

  return 35;
}

function drawPageHeader(doc, wo, y) {
  doc.setFillColor(...THEME.surface);
  doc.rect(0, 0, 210, 14, 'F');
  doc.setTextColor(...THEME.primary);
  doc.setFontSize(9);
  doc.setFont(THEME.fontN, 'bold');
  doc.text(`CMMS Pro — ${wo.code}`, THEME.ml, 9);
  doc.setTextColor(...THEME.muted);
  doc.setFont(THEME.fontN, 'normal');
  doc.text(fmtDate(new Date()), 195, 9, { align: 'right' });
  return 20;
}

function drawSectionTitle(doc, title, y, landscape = false) {
  const maxW = landscape ? 265 : 195;
  doc.setFillColor(...THEME.surface);
  doc.rect(THEME.ml - 2, y, (landscape ? 267 : 197), 8, 'F');
  doc.setFillColor(...THEME.primary);
  doc.rect(THEME.ml - 2, y, 3, 8, 'F');
  doc.setTextColor(...THEME.primary);
  doc.setFontSize(8);
  doc.setFont(THEME.fontN, 'bold');
  doc.text(title, THEME.ml + 3, y + 5.5);
  return y + 13;
}

function drawInfoGrid(doc, wo, exec, y) {
  const fields = [
    ['Activo / Equipo',    wo.assets?.name || '—'],
    ['Código de Activo',   wo.assets?.code || '—'],
    ['Área / Zona',        wo.assets?.areas?.name || '—'],
    ['Tipo de Activo',     wo.assets?.asset_type || '—'],
    ['Plantilla',          wo.checklist_templates?.name || '—'],
    ['Técnico Asignado',   wo.technician?.full_name || '—'],
    ['Criticidad',         (wo.assets?.criticality || '—').toUpperCase()],
    ['Prioridad',          `P${wo.priority}/5`],
    ['Fecha Programada',   fmtDate(wo.scheduled_date)],
    ['Creado por',         wo.creator?.full_name || '—'],
  ];

  const colW = 90;
  let col    = 0;
  let rowY   = y;

  fields.forEach(([label, value], i) => {
    const x = THEME.ml + (col * colW);
    doc.setFillColor(22, 32, 48);
    doc.rect(x, rowY, colW - 2, 9, 'F');
    doc.setTextColor(...THEME.muted);
    doc.setFontSize(6.5);
    doc.setFont(THEME.fontN, 'bold');
    doc.text(label.toUpperCase(), x + 3, rowY + 4);
    doc.setTextColor(...THEME.text);
    doc.setFontSize(8.5);
    doc.setFont(THEME.fontN, 'normal');
    doc.text(truncate(String(value), 28), x + 3, rowY + 8.5);

    col++;
    if (col >= 2) { col = 0; rowY += 12; }
  });

  return (col === 0 ? rowY : rowY + 12) + 4;
}

function drawStatusRow(doc, wo, exec, y) {
  const statusColors = {
    pending:     THEME.yellow,
    in_progress: [59, 130, 246],
    done:        THEME.green,
    cancelled:   THEME.muted,
  };
  const statusLabels = { pending:'PENDIENTE', in_progress:'EN CURSO', done:'COMPLETADA', cancelled:'CANCELADA' };

  const color = statusColors[wo.status] || THEME.muted;
  doc.setFillColor(...color);
  doc.roundedRect(THEME.ml, y, 45, 10, 2, 2, 'F');
  doc.setTextColor(...THEME.ink);
  doc.setFontSize(9);
  doc.setFont(THEME.fontN, 'bold');
  doc.text(statusLabels[wo.status] || wo.status.toUpperCase(), THEME.ml + 22.5, y + 6.8, { align: 'center' });

  if (exec?.started_at) {
    doc.setTextColor(...THEME.text2);
    doc.setFontSize(8);
    doc.setFont(THEME.fontN, 'normal');
    doc.text(`Inicio: ${fmtDateTime(exec.started_at)}`, THEME.ml + 50, y + 4);
    if (exec.completed_at) {
      doc.text(`Cierre: ${fmtDateTime(exec.completed_at)}`, THEME.ml + 50, y + 9);
      doc.setTextColor(...THEME.primary);
      doc.text(`Duración: ${exec.duration_min ?? '—'} min`, THEME.ml + 110, y + 6.5);
    }
  }
  return y + 16;
}

function drawExecutionSummary(doc, responses, exec, y) {
  const total    = responses.length;
  const checks   = responses.filter(r => r.checklist_items?.item_type === 'check');
  const numerics = responses.filter(r => r.checklist_items?.item_type === 'numeric');
  const photos   = responses.filter(r => r.photo_url);
  const outRange = responses.filter(r => r.out_of_threshold);
  const ok       = checks.filter(r => r.value_bool === true);

  const boxes = [
    { label: 'Ítems Totales',    value: total,           color: THEME.primary },
    { label: 'Conformes ✓',      value: ok.length,       color: THEME.green   },
    { label: 'Mediciones',       value: numerics.length, color: [139, 92, 246] },
    { label: 'Fotos',            value: photos.length,   color: [59, 130, 246] },
    { label: 'Fuera de Umbral',  value: outRange.length, color: outRange.length > 0 ? THEME.red : THEME.green },
  ];

  const bw = 32;
  boxes.forEach((b, i) => {
    const x = THEME.ml + i * (bw + 4);
    doc.setFillColor(22, 32, 48);
    doc.roundedRect(x, y, bw, 18, 2, 2, 'F');
    doc.setFillColor(...b.color);
    doc.rect(x, y, bw, 2, 'F');
    doc.setTextColor(...b.color);
    doc.setFontSize(16);
    doc.setFont(THEME.fontN, 'bold');
    doc.text(String(b.value), x + bw/2, y + 13, { align: 'center' });
    doc.setTextColor(...THEME.muted);
    doc.setFontSize(6);
    doc.setFont(THEME.fontN, 'normal');
    doc.text(b.label.toUpperCase(), x + bw/2, y + 17, { align: 'center' });
  });

  return y + 26;
}

async function drawChecklistTable(doc, responses, y) {
  const headers  = ['#', 'Descripción', 'Tipo', 'Respuesta', 'Predictivo', 'Estado'];
  const colWidths = [8, 72, 18, 45, 18, 19];

  y = drawTableHeader(doc, headers, colWidths, y);

  for (const resp of responses) {
    const item    = resp.checklist_items;
    if (!item) continue;

    const isOut   = resp.out_of_threshold;
    y = checkPageBreak(doc, y, 12);

    // Fondo de fila
    doc.setFillColor(isOut ? 28 : 17, isOut ? 8 : 24, isOut ? 8 : 39);
    doc.rect(THEME.ml, y, THEME.w, 9, 'F');

    // Borde izquierdo de color
    doc.setFillColor(...(isOut ? THEME.red : THEME.green));
    doc.rect(THEME.ml, y, 1.5, 9, 'F');

    const valueStr = formatResponseValue(resp);

    const rowData = [
      String(item.order_index || '—'),
      item.description,
      item.item_type.toUpperCase(),
      valueStr,
      item.is_predictive ? '✓' : '—',
      isOut ? '⚠ ALERTA' : resp.value_bool === false ? '✗ NO OK' : '✓ OK',
    ];

    let cx = THEME.ml + 2;
    rowData.forEach((cell, ci) => {
      const isAlert = ci === 5 && isOut;
      const isNOK   = ci === 5 && cell === '✗ NO OK';
      doc.setTextColor(
        isAlert ? ...THEME.red
        : isNOK ? ...THEME.yellow
        : ci === 0 ? ...THEME.muted
        : ci === 4 && cell === '✓' ? ...THEME.green
        : ...THEME.text
      );
      doc.setFontSize(7.5);
      doc.setFont(THEME.fontN, isAlert ? 'bold' : 'normal');
      doc.text(truncate(cell, colWidths[ci] * 1.4), cx, y + 5.8);
      cx += colWidths[ci];
    });

    // Línea separadora
    doc.setDrawColor(...THEME.border);
    doc.setLineWidth(0.1);
    doc.line(THEME.ml, y + 9, THEME.mr, y + 9);
    y += 9;
  }
  return y + 4;
}

function drawPredictiveTable(doc, readings, y) {
  const headers   = ['Parámetro', 'Valor', 'Unidad', 'Fecha / Hora'];
  const colWidths = [80, 35, 30, 35];
  y = drawTableHeader(doc, headers, colWidths, y);

  for (const r of readings) {
    y = checkPageBreak(doc, y, 10);
    doc.setFillColor(17, 24, 39);
    doc.rect(THEME.ml, y, THEME.w, 8, 'F');

    const row = [r.parameter_name, String(r.value), r.unit || '—', fmtDateTime(r.recorded_at)];
    let cx = THEME.ml + 2;
    row.forEach((cell, ci) => {
      doc.setTextColor(ci === 1 ? ...THEME.primary : ...THEME.text);
      doc.setFontSize(7.5);
      doc.setFont(THEME.fontN, ci === 1 ? 'bold' : 'normal');
      doc.text(cell, cx, y + 5.5);
      cx += colWidths[ci];
    });
    doc.setDrawColor(...THEME.border);
    doc.line(THEME.ml, y + 8, THEME.mr, y + 8);
    y += 8;
  }
  return y + 4;
}

function drawAlertsSection(doc, alerts, y) {
  for (const alert of alerts) {
    y = checkPageBreak(doc, y, 16);
    const isCrit = alert.alert_type === 'critical';
    doc.setFillColor(isCrit ? 28 : 28, isCrit ? 8 : 24, isCrit ? 8 : 8);
    doc.roundedRect(THEME.ml, y, THEME.w, 14, 2, 2, 'F');
    doc.setFillColor(...(isCrit ? THEME.red : THEME.yellow));
    doc.roundedRect(THEME.ml, y, 2, 14, 1, 1, 'F');
    doc.setTextColor(...(isCrit ? THEME.red : THEME.yellow));
    doc.setFontSize(8);
    doc.setFont(THEME.fontN, 'bold');
    doc.text(isCrit ? '🔴 CRÍTICO' : '🟡 AVISO', THEME.ml + 4, y + 5.5);
    doc.setTextColor(...THEME.text);
    doc.setFont(THEME.fontN, 'normal');
    doc.text(`${alert.parameter_name}: ${alert.value} (Umbral: [${alert.threshold_min ?? '—'}, ${alert.threshold_max ?? '—'}])`, THEME.ml + 30, y + 5.5);
    doc.setTextColor(...THEME.muted);
    doc.setFontSize(7);
    doc.text(fmtDateTime(alert.created_at), THEME.ml + 4, y + 11);
    y += 18;
  }
  return y;
}

async function drawPhotos(doc, photoResponses, y) {
  let col = 0;
  const pw = 82, ph = 55, gap = 6;

  for (const resp of photoResponses) {
    if (y + ph > 275) { doc.addPage(); drawBackground(doc); y = 20; col = 0; }

    const x = THEME.ml + col * (pw + gap);

    // Intentar cargar imagen desde Cloudinary con thumbnail
    try {
      const thumbUrl = resp.photo_url.replace('/upload/', '/upload/w_300,h_200,c_fill,q_70/');
      const imgData  = await fetchImageAsBase64(thumbUrl);
      if (imgData) {
        doc.setFillColor(22, 32, 48);
        doc.roundedRect(x, y, pw, ph + 8, 2, 2, 'F');
        doc.addImage(imgData, 'JPEG', x + 1, y + 1, pw - 2, ph - 2);
        doc.setTextColor(...THEME.muted);
        doc.setFontSize(6);
        doc.text(truncate(resp.checklist_items?.description || '', 30), x + 2, y + ph + 4);
        doc.setTextColor(...THEME.primary);
        doc.text(fmtDateTime(resp.recorded_at), x + pw - 2, y + ph + 4, { align: 'right' });
      }
    } catch {
      // Si falla la imagen, dibujar placeholder
      doc.setFillColor(22, 32, 48);
      doc.roundedRect(x, y, pw, ph, 2, 2, 'F');
      doc.setTextColor(...THEME.muted);
      doc.setFontSize(9);
      doc.text('📷 Imagen no disponible', x + pw/2, y + ph/2, { align: 'center' });
    }

    col++;
    if (col >= 2) { col = 0; y += ph + 16; }
  }
  return col > 0 ? y + ph + 16 : y;
}

function drawObservationsAndSignature(doc, exec, wo, y) {
  // Caja de observaciones
  doc.setFillColor(17, 24, 39);
  doc.roundedRect(THEME.ml, y, THEME.w, 28, 2, 2, 'F');
  doc.setTextColor(...THEME.muted);
  doc.setFontSize(7);
  doc.setFont(THEME.fontN, 'bold');
  doc.text('OBSERVACIONES DEL TÉCNICO', THEME.ml + 3, y + 5);
  doc.setTextColor(...THEME.text);
  doc.setFont(THEME.fontN, 'normal');
  doc.setFontSize(8.5);
  const obsLines = doc.splitTextToSize(exec?.observations || '(Sin observaciones registradas)', THEME.w - 6);
  doc.text(obsLines, THEME.ml + 3, y + 11);
  y += 34;

  // Bloques de firma
  const sigW = 55, sigH = 22;
  const sigs = ['Técnico Ejecutor', 'Supervisor / Planner', 'Aprobación'];
  sigs.forEach((label, i) => {
    const sx = THEME.ml + i * (sigW + 7.5);
    doc.setFillColor(17, 24, 39);
    doc.roundedRect(sx, y, sigW, sigH, 2, 2, 'F');
    doc.setDrawColor(...THEME.border);
    doc.setLineWidth(0.3);
    doc.line(sx + 4, y + 14, sx + sigW - 4, y + 14); // línea de firma
    doc.setTextColor(...THEME.muted);
    doc.setFontSize(6.5);
    doc.setFont(THEME.fontN, 'bold');
    doc.text(label.toUpperCase(), sx + sigW/2, y + sigH - 3, { align: 'center' });
    // Nombre del técnico en el primer bloque
    if (i === 0 && exec?.technician?.full_name) {
      doc.setTextColor(...THEME.text);
      doc.setFontSize(7);
      doc.text(exec.technician.full_name, sx + sigW/2, y + 18, { align: 'center' });
    }
  });
  return y + sigH + 4;
}

function drawFooter(doc, page, total, wo) {
  const py = 290;
  doc.setFillColor(17, 24, 39);
  doc.rect(0, 285, 210, 12, 'F');
  doc.setFillColor(...THEME.primary);
  doc.rect(0, 285, 210, 0.5, 'F');
  doc.setTextColor(...THEME.muted);
  doc.setFontSize(6.5);
  doc.setFont(THEME.fontN, 'normal');
  doc.text(`CMMS Pro — ${wo.code} — ${wo.assets?.name || ''}`, THEME.ml, py);
  doc.text(`Página ${page} de ${total}`, 195, py, { align: 'right' });
  doc.text(`Generado: ${fmtDateTime(new Date())} — Confidencial`, 105, py, { align: 'center' });
}

// ─── TABLA HELPERS ───────────────────────────────────────────────
function drawTableHeader(doc, headers, colWidths, y, landscape = false) {
  doc.setFillColor(22, 32, 48);
  const totalW = colWidths.reduce((a, b) => a + b, 0);
  doc.rect(THEME.ml, y, totalW, 8, 'F');
  doc.setFillColor(...THEME.primary);
  doc.rect(THEME.ml, y, totalW, 0.8, 'F');
  let cx = THEME.ml + 2;
  headers.forEach((h, i) => {
    doc.setTextColor(...THEME.primary);
    doc.setFontSize(6.5);
    doc.setFont(THEME.fontN, 'bold');
    doc.text(h.toUpperCase(), cx, y + 5.5);
    cx += colWidths[i];
  });
  return y + 9;
}

function drawTableRow(doc, row, colWidths, y, landscape = false, isAlert = false) {
  doc.setFillColor(isAlert ? 28 : 17, isAlert ? 8 : 24, isAlert ? 8 : 39);
  const totalW = colWidths.reduce((a, b) => a + b, 0);
  doc.rect(THEME.ml, y, totalW, 8, 'F');
  let cx = THEME.ml + 2;
  row.forEach((cell, ci) => {
    doc.setTextColor(isAlert && ci === 0 ? ...THEME.red : ...THEME.text);
    doc.setFontSize(7);
    doc.setFont(THEME.fontN, isAlert ? 'bold' : 'normal');
    doc.text(truncate(String(cell), colWidths[ci] * 1.3), cx, y + 5.5);
    cx += colWidths[ci];
  });
  doc.setDrawColor(...THEME.border);
  doc.line(THEME.ml, y + 8, THEME.ml + totalW, y + 8);
  return y + 8;
}

function drawKPIBox(doc, x, y, w, label, value, color) {
  doc.setFillColor(22, 32, 48);
  doc.roundedRect(x, y, w, 22, 2, 2, 'F');
  doc.setFillColor(...color);
  doc.rect(x, y, w, 2, 'F');
  doc.setTextColor(...color);
  doc.setFontSize(20);
  doc.setFont(THEME.fontN, 'bold');
  doc.text(String(value), x + w/2, y + 15, { align: 'center' });
  doc.setTextColor(...THEME.muted);
  doc.setFontSize(7);
  doc.setFont(THEME.fontN, 'normal');
  doc.text(label.toUpperCase(), x + w/2, y + 21, { align: 'center' });
}

// ─── UTILIDADES ──────────────────────────────────────────────────
function checkPageBreak(doc, y, needed) {
  if (y + needed > 275) { doc.addPage(); drawBackground(doc); return THEME.mt + 6; }
  return y;
}

function formatResponseValue(resp) {
  const type = resp.checklist_items?.item_type;
  if (type === 'check')   return resp.value_bool === true ? '✓ CONFORME' : resp.value_bool === false ? '✗ NO CONFORME' : '—';
  if (type === 'numeric') return resp.value_numeric !== null ? `${resp.value_numeric} ${resp.checklist_items?.unit || ''}` : '—';
  if (type === 'photo')   return resp.photo_url ? '📷 Foto adjunta' : '—';
  if (type === 'text')    return truncate(resp.value_text || '—', 30);
  return '—';
}

async function fetchImageAsBase64(url) {
  try {
    const response = await fetch(url);
    const blob     = await response.blob();
    return new Promise(resolve => {
      const reader = new FileReader();
      reader.onload  = e => resolve(e.target.result);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch { return null; }
}

function fmtDate(d) {
  if (!d) return '—';
  return new Date(typeof d === 'string' ? d + (d.includes('T') ? '' : 'T12:00:00') : d)
    .toLocaleDateString('es', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function fmtDateTime(d) {
  if (!d) return '—';
  return new Date(d).toLocaleString('es', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' });
}

function truncate(str, max) {
  str = String(str || '');
  return str.length > max ? str.slice(0, max - 1) + '…' : str;
}
